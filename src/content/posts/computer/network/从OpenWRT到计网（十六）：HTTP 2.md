---
title: "从OpenWRT到计网（十六）：HTTP 2"
published: 2026-12-07
section: learning
description: "从 ALPN 的 h2 开始，看两条响应怎样交错、HPACK 怎样共享字段表，以及为什么 TCP 丢包仍能拖住多条流。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, HTTP, HTTP/2, TCP]
category: "计算机网络"
draft: false
lang: "zh-CN"
series:
  id: "openwrt-network"
  order: 16
  title: "HTTP 2"
---

## ALPN 选了 `h2`，握手后先发什么

访问 `https://demo.test/hello` 时，TLS 握手会顺便通过 ALPN 协商应用层协议。客户端可以把 `h2` 和 `http/1.1` 都报给服务端，由服务端挑一个。只有两边谈定了 `h2`，后续才按 HTTP/2 收发数据。光看抓包里的 TCP 443 端口或者 TLS 记录类型，根本分不出里面跑的是 HTTP/1.1 还是 HTTP/2。[^alpn] [^start]

连上之后，客户端先发一段固定的连接前言（共 24 bytes），紧跟着发一帧 `SETTINGS`——哪怕里面一条配置都不改，这帧也得发。服务端那头省事些，直接发自己的 `SETTINGS` 当开头就行。收到对方发来的设置并处理好之后，回一帧带 `ACK` 标志的空 `SETTINGS` 表示确认。客户端不用等这轮确认来回走完，发完连接前言就能接着发请求；等真正拿到对端的 `SETTINGS`，再按新参数行事。[^start] [^settings]

```text
PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n
```

这里的 `\r\n` 是真正的回车换行符。它长得有点像请求行，其实不是 HTTP/1.1 请求，就是个固定暗号。明文 HTTP/2 也能直接发这段前言，前提是客户端事先确定服务端支持 HTTP/2；旧资料里写的那套 `Upgrade: h2c` 已经被现行规范弃用了。[^start]

`SETTINGS` 里的参数是发给对端执行的。例如，服务端限制的是客户端能同时开启多少条流，客户端通告的初始流窗口则影响服务端能往每条流上发多少正文。[^settings]

| 参数 | 对端收到后要遵守什么 | 协议初始值 |
| --- | --- | --- |
| `SETTINGS_HEADER_TABLE_SIZE` | HPACK 编码器的动态表上限 | 4096 bytes |
| `SETTINGS_MAX_CONCURRENT_STREAMS` | 自己发起的并发活动流上限 | 无协议上限 |
| `SETTINGS_INITIAL_WINDOW_SIZE` | 发送 `DATA` 时使用的初始流窗口 | 65535 bytes |
| `SETTINGS_MAX_FRAME_SIZE` | 单帧载荷的最大长度 | 16384 bytes |
| `SETTINGS_MAX_HEADER_LIST_SIZE` | 发送首部时，解压后的大小建议不超过这个值 | 无协议上限 |
| `SETTINGS_ENABLE_PUSH` | 客户端是否允许服务端推送 | `1`；客户端可通告 `0` |

表里的初始值是双方还没交换设置前的默认值，任意一端在第一帧 `SETTINGS` 里就能直接改掉。写着「无协议上限」的项，只是标准里没写死数字，真跑起来服务端还是会有自己的限制。[^settings]

## 一帧怎么找到自己的流

![HTTP/2 的 9 bytes 固定帧首部包含长度、类型、标志、保留位和流 ID，后面是载荷](./images/openwrt/http2/frame-layout.svg)

每帧开头固定 9 bytes。前 3 bytes 写的是后面载荷的长度（不算这 9 bytes 首部本身）；第 4 byte 是帧类型，第 5 byte 是标志位；最后 4 bytes 里最高位保留（发送时填 0，收到直接忽略），剩下的 31 bits 才是流 ID。普通请求不能用 `0` 号流，流 `0` 专供整条连接用的控制帧，比如 `SETTINGS`、`PING`、`GOAWAY`。`WINDOW_UPDATE` 比较特别，两边都能用：写流 `0` 就是给整条连接加额度，写具体的非零流 ID 就是给那一条流加额度。[^frames] [^flow]

| 帧 | 用途 |
| --- | --- |
| `HEADERS` / `CONTINUATION` | 携带并拼接压缩后的首部字段块 |
| `DATA` | 携带正文；只有这类帧受 HTTP/2 流控 |
| `SETTINGS` / `PING` | 通告参数或检查对端是否响应，作用于连接 |
| `WINDOW_UPDATE` | 增加连接或单条流可发送的额度 |
| `RST_STREAM` | 立刻结束一条流 |
| `GOAWAY` | 停止接收新的流，也可报告连接错误 |

一帧和底下的 TCP 段或者 TLS 读取次数并不是一一对应的。收到包后得先攒齐 9 bytes 首部，再按里面的 `Length` 去读够对应的载荷；有时候一次读取还会顺带把下一帧的开头也拿进来，所以解析器必须自己从连续数据流里按 `9 bytes + Length` 切出每一帧的边界。[^frames] [^tcp]

### 请求行搬进了 `HEADERS`

发普通请求时，`HEADERS` 帧经 HPACK 解码后会得到下面这组字段。前面带冒号的 `:method`、`:scheme`、`:authority` 和 `:path` 叫伪首部，分别对应请求方法、协议、目标站点和路径；响应那边也是靠 `:status: 200` 报状态码，不再发 `HTTP/1.1 200 OK` 那样的文本状态行了。[^messages]

```text title="GET /hello 的解码结果"
:method: GET
:scheme: https
:authority: demo.test
:path: /hello
x-demo: alpha
```

伪首部必须写在普通字段前面，所有字段名一律小写。以前 HTTP/1.1 里管连接状态的 `Connection`、`Transfer-Encoding` 这些字段不能原样搬过来，`TE` 也只允许写 `trailers`。正文全由 `DATA` 帧承载，发完自己这一侧后挂上 `END_STREAM` 标志就行；`Content-Length` 仍可声明正文长度，但分帧边界全靠帧首部里的 `Length`，不靠它。如果最后还要跟一组尾部字段，最后一帧 `HEADERS` 也可以带上 `END_STREAM`。[^messages]

`END_HEADERS` 和 `END_STREAM` 是两回事，前者只管「首部字段块到这为止」。要是首部太长一帧装不下，`HEADERS` 就不挂 `END_HEADERS`，后面紧跟着同一条流的 `CONTINUATION` 帧继续拼，直到把首部送完。注意拼首部期间必须一气呵成：中间不能插进其他流的帧，连同一条流的 `DATA` 也不行——多路复用能穿插的是完整的帧序列，不能把一个字段块从中间拦腰劈开。[^frames]

## `/fast` 为什么可以先完成

在一条连接里，流 ID 用过就不能重用，开新流只能往上递增。客户端发起的流用奇数，服务端发起的用偶数，回响应就沿用对应请求的流 ID。拿流 `1` 举例：客户端发请求的 `HEADERS` 上直接带 `END_STREAM`，意思是我这边没请求正文了，流 `1` 从此刻进入半关闭状态；接下来服务端照常在流 `1` 回 `HEADERS` 和 `DATA`，等服务端也发完，这条流才算彻底关掉。[^streams] [^settings]

![同一连接上的 HTTP/1.1 先完整发完 slow 再发 fast；HTTP/2 把流 3 的 fast 放在流 1 的两段数据之间](./images/openwrt/http2/multiplexed-streams.svg)

拿同一服务上的 `/slow` 和 `/fast` 做个对比最直观：走 HTTP/1.1 时，把两条 `GET` 连着写入同一条 TLS 连接，读到的正文顺序死死卡在 `slow-1 → slow-2 → fast`；换成 HTTP/2，先开流 `1` 请求 `/slow`，收到第一帧正文后再开流 `3` 请求 `/fast`，读到的非空 `DATA` 就成了 `1: slow-1 → 3: fast → 1: slow-2`，快响应直接插队先回来了。[^http1] [^streams]

多条流一起跑的时候，到底先发谁的帧，一看哪条流的数据先备齐，二看两端的调度策略。以前旧规范里的依赖树式优先级已经在 RFC 9113 里弃用了；RFC 9218 定义的 `Priority` 首部和 `PRIORITY_UPDATE` 帧可以告诉对端请求的紧急程度以及适不适合增量处理。刚才 `/slow` 和 `/fast` 都没带优先级提示，`/fast` 能先完成，是因为它的正文先准备好了。[^priority]

多路复用和服务器推送不是一回事。服务器推送靠的是 `PUSH_PROMISE` 帧，由服务端提前承诺主动发另一份资源。在 Node.js 里服务端确实提供 `pushStream()`，但只要客户端通告了 `SETTINGS_ENABLE_PUSH=0`，服务端读到的 `pushAllowed` 就是 `false`。[^push]

## HPACK 怎么把重复首部缩短

同一个方向上，连续发出去的请求往往带着大量重复字段。HTTP/2 用 HPACK 来压这些首部，手头有两张表：一张是固定的静态表，常用字段直接给了固定编号，比如索引 `2` 就是 `:method: GET`；另一张是动态表，跟着这条连接新出现的字段实时往里添。同一条连接的收、发两个方向各管各的索引表，所以流 `3` 可以直接引用同方向上流 `1` 刚塞进去的条目。。[^hpack] [^semantics]

![流 1 把 x-demo: alpha 插进同一方向的 HPACK 动态表，流 3 随后用索引 62 引用它](./images/openwrt/http2/hpack-index.svg)

连发两个 `/hello` 请求对比一下：第一次发送 `x-demo: alpha` 时，写成带增量索引的字面量，对端解码后顺手把它记进动态表；发第二次请求时，直接传一个 byte `0xbe` 表示索引 `62`（静态表占了 1 到 61 项，62 就是动态表最新的一项）。整组首部字段块就从 35 bytes 缩到了 22 bytes。除了查表引用索引，HPACK 在传字面量时也能叠一层 Huffman 编码来压缩文本。[^hpack]

动态表按字段名和值的**原始长度**计账，每项再加 32 bytes 开销。比如 `x-demo` 长 6 bytes，`alpha` 长 5 bytes，这项就算占了 43 bytes，跟后来引用它只占 1 byte 没关系。表满了要塞新项前，先把最旧的删掉；要是新项本身就比容量上限还大，干脆清空旧表，新项也不插入了。容量上限由接收端通过 `SETTINGS_HEADER_TABLE_SIZE` 指定，编码端调完大小后，会在字段块开头附上一条动态表大小更新，这样动态表就不会一直涨到关连接才收拾。[^hpack] [^settings]

正因为整条连接共用同一份动态表，如果流 `3` 用到了流 `1` 写入的条目，解码器就得按顺序先处理流 `1` 的首部。哪怕应用层已经取消了某条流，后续收到它的字段块还是得解码，不然连接的动态表状态就错位了；真遇到解不出来的字段块，直接按连接级的 `COMPRESSION_ERROR` 处理。[^frames] [^errors]

## 为什么有两扇流控窗口

![流 1 的窗口已归零，流 3 还有 16 bytes，且两条流共用的连接窗口仍有额度](./images/openwrt/http2/two-flow-windows.svg)

往流 `1` 发一帧 `DATA` 前，发送端得同时看两扇窗口：流 `1` 自己还剩多少额度、整条连接还剩多少额度，取小的那个，同时也不能超过对端允许的最大帧长度。每发一帧 `DATA`，两扇窗口都扣掉这帧的载荷长度（填充算进去，9 bytes 帧首部不算）。只要有一扇窗口用光了，带正长度数据的 `DATA` 就得停下来等；不过 0 bytes、只用来挂 `END_STREAM` 结束发送的空 `DATA` 帧照样能发。[^flow]

两扇窗口刚连上时默认都是 65535 bytes。接收方可以通过 `SETTINGS_INITIAL_WINDOW_SIZE` 调整流的初始大小，已经打开的流也会按新旧差值跟着加减——如果调得比之前已发出去的还小，现有窗口甚至可能暂时扣成负数。想给哪扇窗口补额度，就看 `WINDOW_UPDATE` 的流 ID：写具体的流 ID 就补那条流，想补连接窗口只能发给流 `0`。收发两个方向的额度也是各算各的。[^flow]

把客户端通告的初始流窗口故意设小到 16 bytes，连接窗口保持默认的 65535 bytes，依次请求 `/bulk`、`/fast` 和 `/hello`，就能把两扇窗口各自卡住的过程看得很清楚：[^flow]

| 客户端操作 | 收到的结果 |
| --- | --- |
| 在流 `1` 请求 `/bulk`，正文共 70000 bytes | 先收到 16 bytes，流 `1` 的窗口耗尽 |
| 流 `1` 等待时在流 `3` 请求 `/fast` | 流 `3` 的 5 bytes 正常收完 |
| 只增加流 `1` 的窗口 | 流 `1` 累计收到 65530 bytes，加上流 `3` 的 5 bytes，连接窗口耗尽 |
| 在流 `5` 请求 `/hello`，同时发 `PING` | 收到响应 `HEADERS` 和 `PING` 的确认，流 `5` 暂时没有正文 |
| 给流 `0` 发送 `WINDOW_UPDATE` | 流 `1` 收完 70000 bytes，流 `5` 收到 6 bytes |

连接窗口归零时，流 `5` 的 `HEADERS` 和 `PING` 确认照样过得来，因为 HTTP/2 这套流控只卡 `DATA` 帧。当然，所有帧底下还是走 TCP，所以 TCP 自己的接收窗口、拥塞控制和重传该卡还是会卡——HTTP/2 的流窗口回答的是「对端还愿意给这个请求收多少正文」，管不着底层 TCP 网络上还能放多少数据。[^flow] [^tcp]

## 取消一条流，和关闭连接有什么区别

想单独掐断一条流，发一帧 `RST_STREAM` 就行。比如客户端把流 `7` 上正挂着的请求取消掉，发个带 `CANCEL` 错误码的 `RST_STREAM`，服务端读到错误码就结束了这条流；同一条连接不受影响，后面的流 `9` 照常收到 `/hello`。所以单条流出了错，拿 `RST_STREAM` 局部结束就好；只有像字段块解码失败这种会影响整条连接状态的错误，才需要按连接错误把整个连接关掉。[^errors]

真要关闭整个会话时，服务端会发一帧 `GOAWAY`，比如 `GOAWAY(last_stream_id=9, NO_ERROR)`。这个 `9` 划了一条界线，表示服务端最多处理到对端发起的流 `9`。客户端看到后就不会再在旧连接上开新流了；已经发出且编号大于 `9` 的请求，可以当成还没处理过，换条连接重试；至于编号小于等于 `9` 又没拿到完整响应的请求，可能已经在服务端生效了，能不能重试要看请求方法和业务语义。想优雅关闭的话，服务端也可以先发一个带最大流 ID 的 `GOAWAY` 预告别再开新流，等在途请求走完，再发第二个带实际边界 ID 的 `GOAWAY`。[^goaway] [^semantics]

## 从 Linux 的 socket 读到 nghttp2 的流

![Linux 从 TCP socket 读出有序数据，TLS 解密后由 nghttp2 解析帧，再按类型解码首部或交付正文](./images/openwrt/http2/receive-path.svg)

在终结 HTTPS 的端点上，Linux 先由 `tcp_recvmsg()` 从 socket 里交付有序数据，TLS 层验证解密后，应用再把数据流喂给 HTTP/2 协议库。拿常用的 nghttp2 来说，数据送进 `nghttp2_session_mem_recv2()` 后，内部状态机一边分段攒齐帧首部和载荷，一边用 `nghttp2_frame_unpack_frame_hd()` 拆出长度、类型、标志和流 ID。遇到 `HEADERS` 帧，就用 `nghttp2_hd_inflate_hd_nv()` 还原字段，要记进动态表的交给 `add_hd_table_incremental()`，空间不够就先把最旧的移掉。[^ng-session] [^ng-frame] [^ng-hpack] [^linux-tcp]

发包这边，nghttp2 用 `session_prep_frame()` 准备队列里的帧；轮到 `DATA` 帧时，靠 `nghttp2_session_enforce_flow_control_limits()` 把对端的最大帧大小、流窗口和连接窗口一起算进去。收到对端发来的 `WINDOW_UPDATE` 后，`nghttp2_session_on_window_update_received()` 按流 ID 选择去补连接窗口还是单条流。对照前面 `/bulk` 的例子：给流 `1` 补了额度后按理能继续写，可只要连接窗口降到了零，准备下一批带载荷的 `DATA` 还是过不了这道窗口检查。[^ng-session]

落回 OpenWrt 排障视角：如果路由器只做路由或 NAT，它转发的是加密后的连接包，既不会解开 TLS，也不会替两端维护 HTTP/2 流。路由器上抓包主要用来看 TCP 通没通、方向对不对、有没有重传；真要判断一帧属于哪条流、流控窗口还剩多少，得去 HTTPS 端点看协议日志，或者在自己控制的这一侧把流量解密出来看。要是路由器自己的反向代理终结了 TLS，那就把代理前后两段连接分开查。[^tcp] [^frames] [^alpn]

## TCP 丢了前一段，后一条流也得等

前面 `/fast` 能插到 `/slow` 的两段正文之间，说的是应用层发送排队的本事——只要底层 TCP 是顺畅的，两条流确实互不耽误。可一旦底下 TCP 丢了包，局面就全变了。接收端连有序的 TCP 数据都拿不到，上层帧解码器根本无从按流 ID 分发。Linux 收到序列号靠后的乱序段，只能先用 `tcp_data_queue_ofo()` 把它压在乱序队列里干等；等前面缺口重传补齐了，`tcp_ofo_queue()` 才能把连续数据一起接回可读队列。[^tcp] [^linux-queue]

![丢失的前段属于流 1，流 3 所在的后段先抵达接收端，补齐缺口后应用仍按流 1、流 3 的顺序读出](./images/openwrt/http2/tcp-gap.svg)

拿两个最简单的明文 HTTP/2 帧来验证：把流 `1` 的 `aaa` 和流 `3` 的 `bbb` 各自装进一个 `DATA` 帧，两帧各有 9 bytes 首部和 4 bytes 正文，共 13 bytes，所以后一段的 TCP 相对序列号比前一段大 13。故意让流 `1` 所在的前一段丢包一次，接收端抓包和应用读出来的顺序就完全不一样了：[^start] [^frames] [^tcp]

| 传输条件 | 接收侧抓包看到的正文次序 | 应用读到的流顺序 |
| --- | --- | --- |
| 无丢包 | `aaa → bbb` | `1 → 3` |
| 流 `1` 所在的段丢失 | `bbb → aaa`，后收到的是重传补上的前段 | `1 → 3` |

第二行里，装了流 `3` 的段明明先到了，应用读 `bbb` 却还是得陪着流 `1` 等那个 TCP 缺口补上——这就是常说的 TCP 队头阻塞，跟前面流控窗口用光只等 `WINDOW_UPDATE` 是两回事。[^tcp]

[^semantics]: [RFC 9110：HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110.html)，参见方法、状态码和内容编码。
[^http1]: [RFC 9112 §9.3.2：HTTP/1.1 流水线](https://www.rfc-editor.org/rfc/rfc9112.html#section-9.3.2)。
[^alpn]: [RFC 7301 §3：ALPN 协商过程](https://www.rfc-editor.org/rfc/rfc7301.html#section-3)。
[^start]: [RFC 9113 §3：启动 HTTP/2](https://www.rfc-editor.org/rfc/rfc9113.html#section-3)。
[^settings]: [RFC 9113 §6.5：SETTINGS](https://www.rfc-editor.org/rfc/rfc9113.html#section-6.5)。
[^streams]: [RFC 9113 §5.1：流状态、流标识与并发上限](https://www.rfc-editor.org/rfc/rfc9113.html#section-5.1)。
[^frames]: [RFC 9113 §4：帧、大小与字段块](https://www.rfc-editor.org/rfc/rfc9113.html#section-4)。
[^messages]: [RFC 9113 §8.1、§8.2、§8.3：消息、字段及伪首部](https://www.rfc-editor.org/rfc/rfc9113.html#section-8)。
[^priority]: [RFC 9113 §5.3：旧优先级机制](https://www.rfc-editor.org/rfc/rfc9113.html#section-5.3)，[RFC 9218：Extensible Prioritization Scheme for HTTP](https://www.rfc-editor.org/rfc/rfc9218.html)。
[^push]: [RFC 9113 §8.4：服务端推送](https://www.rfc-editor.org/rfc/rfc9113.html#section-8.4)，[Node.js：`ServerHttp2Stream` 的推送接口](https://nodejs.org/api/http2.html#class-serverhttp2stream)。
[^hpack]: [RFC 7541：HPACK](https://www.rfc-editor.org/rfc/rfc7541.html)，参见 §2.3、§4、§5、§6 以及附录 A。
[^flow]: [RFC 9113 §5.2：流控](https://www.rfc-editor.org/rfc/rfc9113.html#section-5.2)，以及 [§6.9：WINDOW_UPDATE](https://www.rfc-editor.org/rfc/rfc9113.html#section-6.9)。
[^errors]: [RFC 9113 §5.4：错误处理](https://www.rfc-editor.org/rfc/rfc9113.html#section-5.4)，以及 [§6.4：RST_STREAM](https://www.rfc-editor.org/rfc/rfc9113.html#section-6.4)。
[^goaway]: [RFC 9113 §6.8：GOAWAY](https://www.rfc-editor.org/rfc/rfc9113.html#section-6.8)，以及 [§8.7：请求可靠性与重试](https://www.rfc-editor.org/rfc/rfc9113.html#section-8.7)。
[^ng-session]: [nghttp2：会话接收状态机、发送队列与窗口处理](https://github.com/nghttp2/nghttp2/blob/master/lib/nghttp2_session.c)。
[^ng-frame]: [nghttp2：帧首部的打包与拆包](https://github.com/nghttp2/nghttp2/blob/master/lib/nghttp2_frame.c)。
[^ng-hpack]: [nghttp2：HPACK 编解码与动态表](https://github.com/nghttp2/nghttp2/blob/master/lib/nghttp2_hd.c)。
[^linux-tcp]: [Linux：`tcp_recvmsg()` 与 `tcp_recvmsg_locked()`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp.c)。
[^linux-queue]: [Linux：`tcp_data_queue_ofo()` 与 `tcp_ofo_queue()`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_input.c)。
[^tcp]: [RFC 9293：Transmission Control Protocol](https://www.rfc-editor.org/rfc/rfc9293.html)，参见 §2.2、§3.4、§3.8。
