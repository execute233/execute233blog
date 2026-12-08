---
title: "从OpenWRT到计网（十七）：HTTP 3与QUIC"
published: 2026-12-07
section: learning
description: "用同一组请求对照 HTTP/2 和 HTTP/3，看 QUIC 怎样在 UDP 上恢复丢失的流数据，以及 QPACK 和路径变化会带来哪些等待。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, HTTP, HTTP/3, QUIC, UDP]
category: "计算机网络"
draft: false
lang: "zh-CN"
series:
  id: "openwrt-network"
  order: 17
  title: "HTTP 3与QUIC"
---

## 从 UDP 数据报里拆出 QUIC 包和帧

![一个 UDP 数据报可携带多个 QUIC 包；QUIC 包内的 STREAM 帧可携带 HTTP/3 流数据](./images/openwrt/http3-quic/quic-encapsulation.svg)

最外层包着的还是 UDP。一个 UDP 数据报里可以塞进一个或多个 QUIC 包，每个 QUIC 包里又装着各种 QUIC 帧：`ACK` 用来确认收到了哪些包，`CRYPTO` 用来传 TLS 握手消息，`STREAM` 用来带某条流的一段数据。同一个 QUIC 包里还能同时塞进几条不同流的 `STREAM` 帧——当然，要是这个包半路丢了，里面捎着的那几段流数据也会一起丢。[^packets] [^quic-frames]

上层的 HTTP/3 则把自己的 `HEADERS`、`DATA` 这些帧写进 QUIC 流里。对 QUIC 来说，这些全是一串普通的流数据，一个包里能顺手带上好几个 HTTP/3 帧，也能把一个大帧拆成几段发。收到后，QUIC 先按流 ID 和流内偏移把数据拼完整，HTTP/3 再从流里切出自己的帧。两层都管数据块叫「帧」，但各认各的格式，互不掺和。[^transport] [^h3-frames]

### 长首部、短首部和连接 ID

![Initial 的长首部携带版本、源和目的连接 ID；1-RTT 短首部只携带目的连接 ID，包号受首部保护](./images/openwrt/http3-quic/quic-headers.svg)

刚建立连接时，QUIC 用的是长首部：`Initial` 和 `Handshake` 包里会带上版本号以及源、目的连接 ID，`Initial` 还能顺便捎个地址验证用的令牌。另外像 `0-RTT`、`Retry` 和版本协商包也走长首部，具体字段随包类型略有不同，其中 `Retry` 和版本协商不带包号。握手完成后的普通业务数据走 `1-RTT` 包，换用更省空间的短首部——里面不再写版本号，也没有包长度字段；所以如果一个 UDP 数据报里塞了好几个 QUIC 包，带短首部的那个只能放在最后。[^quic-headers] [^packets]

连接 ID（CID）用来帮接收端认出这包属于哪条连接。正常通信时，目的 CID 由收包那一方事先挑好，发包方只管填进去就行（只有最开头客户端的初始包例外，当时还没收到服务端分配的 CID，只能先临时挑一个）。路上普通的转发设备能看见 UDP 的地址、端口以及明文露出的 CID，但短首部里连 CID 多长都没写明，全靠收包端自己记住长度——更何况里面载荷全加过密，单靠包头根本看不到里面的请求。[^quic-headers] [^protection]

### QUIC 的可变长整数

流偏移、HTTP/3 帧类型和长度常用 QUIC 的可变长整数。首个 byte 的最高两位是长度标记，`00`、`01`、`10`、`11` 分别代表 `1 byte`、`2 bytes`、`4 bytes`、`8 bytes`，剩余位按高位在前拼接；比如 `0x7b 0xbd` 开头两位是 `01`，说明占 `2 bytes`，拼出剩下 14 bits 就是 `15293`，如果流里暂时只到了第一个 byte，就先留着等后面收齐再解析。至于包号，虽然也占 `1 byte` 到 `4 bytes`，但走的是截断编码、靠接收端按已知范围还原，跟这里的变长整数不是一套编码。[^varint] [^quic-headers] [^h3-frames]

## 握手时，TLS 消息装进 `CRYPTO`

![客户端和服务端用 Initial 与 Handshake 包交换 TLS 握手消息，服务端随后在 1-RTT 包中发送 HANDSHAKE_DONE](./images/openwrt/http3-quic/quic-handshake.svg)

HTTPS 跑在 TCP 上时，握手消息外面包的是 TLS 记录层。QUIC 照样用 TLS 1.3 做身份认证和密钥协商，但不再套 TLS 记录层了，而是直接把 TLS 握手消息放进 `CRYPTO` 帧里，握手后的应用数据也交给 QUIC 自己加密保护。客户端的 `ClientHello` 和服务端的 `ServerHello` 装在 `Initial` 包里，接着用握手密钥保护后面的证书和 `Finished`。等 ALPN 谈定 `h3`，上层就按 HTTP/3 跑起来。QUIC 自己的传输参数也是顺着 TLS 握手一起交换的，跟 HTTP/3 控制流里的 `SETTINGS` 各管各的一层。[^tls-quic] [^protection] [^h3]

连最开头的 `Initial` 包也做了加密和首部保护，不过它用的初始密钥可以直接靠公开盐值和客户端发出的目的 CID 算出来，所以路上抓包也能解开看。后面的 `Handshake` 包和 `1-RTT` 包才用上 TLS 正式派生的密钥——载荷靠 AEAD 加密，首部保护还会把包号和首字段里的几位一并遮住。[^protection]

客户端带有 `Initial` 包的 UDP 数据报，载荷至少得有 1200 bytes。在验证好客户端地址之前，服务端往这个地址回发的数据总量不能超过收到的三倍。服务端既可以回一个 `Retry` 带上令牌让客户端重发一遍，也可以直接凭自己能用握手密钥解开的 `Handshake` 包来确认对方地址可达。要是走了 `Retry` 或者路上丢了包，握手就会多跑几个来回。[^path] [^mtu] [^tls-quic]

### 会话恢复也可以等握手再发请求

拿同一次访问做三种情况对照：首次握手时客户端发够 1200 bytes 的 UDP 载荷，谈定 `h3` 建连；下次带着会话票据重连但关掉早期数据，会话直接恢复了，但请求还是老实等握手完成才发；如果把早期数据也打开，`GET /hello` 就会跟着 `0-RTT` 包在第一轮直接飞过去，服务端也能照常接下。这三种结果从两端握手事件和发送日志里都能直接看出来。[^tls-quic] [^early]

`0-RTT` 能在建连同时抢跑发请求，前提是手里有匹配的会话票据、参数兼容，而且服务端同意接收。不过抢跑的数据存在重放风险，传输层挡不住别人原样重发一遍，所以会改状态、不能重复执行的操作，别指望靠传输层拦住重放。万一服务端拒收早期数据，客户端还得按请求语义决定要不要重发。[^early]

## 丢失的是包，补发的是流数据

![包 7 丢失后，包含流 4 数据的包 8 仍可交付；包 9 补发流 0 的偏移 0，慢请求随后完成](./images/openwrt/http3-quic/quic-stream-loss.svg)

**包号管的是哪次发的包，流偏移管的是数据在流里的位置。** QUIC 分了 Initial、Handshake、Application Data 三个包号空间，`0-RTT` 和 `1-RTT` 共用最后一个。`ACK` 只在各自空间里汇报收到的包号区间。只要后面大包号的包先到了，接收端不用等前面小包号补齐就能直接拆包；轮到里面的 `STREAM` 帧时，才按流各自的偏移去重、排序，拼出连续数据就往应用层交。[^packets] [^quic-frames] [^recovery]

拿一慢（`/slow`）一快（`/fast`）两条并发请求来做对照，故意把服务端发出的一个数据报丢掉，其余包正常放行，两端日志记下来的过程是这样的：[^aio-quic] [^aio-recovery]

| 记录 | 流与偏移 | 应用看到什么 |
| --- | --- | --- |
| 包 `7` 未交付 | `/slow` 的流 `0`，从偏移 `0` 开始 | 流 `0` 缺少开头 |
| 包 `8` 正常到达 | 流 `0` 从偏移 `14` 开始，`/fast` 的流 `4` 从偏移 `0` 开始 | `/fast` 收完；流 `0` 后段暂存 |
| 包 `9` 补发 | 流 `0`，仍从偏移 `0` 开始 | 流 `0` 补齐开头，`/slow` 收完 |

发送端靠收到的 ACK 包号差和测出来的往返时间来判断是否丢包（RFC 9002 推荐的初始包号差阈值是 `3`，另外还有时间阈值）。实在迟迟等不到确认，探测超时（PTO）会催着发探测包去探路——PTO 到期本身不代表把所有在途包都判成丢了。真确认需要重传的数据，会装进带**新包号**的新包里重发，里面怎么分帧也不用跟丢掉的旧包一模一样，旧包里的 `ACK` 更是不用原样补发。[^recovery] [^quic-frames]

对比跑在 TCP 上的 HTTP/2：TCP 那边后面包到了，缺口后面的数据也递不到 HTTP/2 手里；QUIC 把按序重组的范围缩小到了单条流。当然，如果刚才丢掉的包 `7` 里正好同时塞着流 `0` 和流 `4` 的数据，两条流就都会被卡住；另外就算只丢了流 `0` 的包，触发的拥塞控制照样会收紧整条连接的发送额度。[^transport] [^recovery]

### 流控和拥塞控制管的是不同限额

QUIC 跟 HTTP/2 一样也有单条流和整条连接两层流控，不过它报的是**累计上限**。`MAX_STREAM_DATA` 卡死某条流最高能发到哪个偏移，`MAX_DATA` 则卡死这个方向上所有流加起来能用的总额度。重传以前发过的老数据不会重复扣流控额度；反过来，同一条流上哪怕前面留了个缺口，只要后面发到了更高偏移，就已经算进总额度里了。还能开多少条流由 `MAX_STREAMS` 单独管着，数据额度有富余也不一定能再开新流。[^transport] [^quic-frames]

拥塞控制管的是网络路径当下扛得住多少在途数据，所以重发出去的包照样要占拥塞预算。要是 `/slow` 自己顶到了流控上限，别的流还能接着发；一旦整条连接耗光了流量额度，或者拥塞窗口根本腾不出空，多条流都会跟着停下来。[^transport] [^recovery]

## 源端口变了，连接怎么接下去

![客户端更换源端口并换用目的连接 ID 后，服务端用 PATH_CHALLENGE 和 PATH_RESPONSE 验证新路径，仍可使用同一连接](./images/openwrt/http3-quic/quic-path-change.svg)

NAT 映射一变化，服务端看到的客户端源端口就可能变了。只要新来的包还能凭 CID 对上原来的连接、解得开密钥，就能保住现有的流接着传，不用从头握手。收到新路径的包后，两端会跑一轮路径验证：一端发 `PATH_CHALLENGE`，另一端就在新路径上把里面那 8 bytes 挑战数据用 `PATH_RESPONSE` 原样回过去，借此确认新路径真能双向走通，CID 本身不负责证明这一点。[^path] [^migration]

保持同一条 QUIC 连接不断，把客户端的 UDP 源端口换掉并换用服务端此前发放的新目的 CID，服务端日志里就会走一遍挑战和响应，客户端随后照样能在流 `8` 上收完 `/hello`——就像经历了一次 NAT 端口重绑定。如果是设备主动切换到另一张网络，还得受路径可达性、对端参数和握手状态限制；路径真换了以后，旧路测出来的往返时间和拥塞状态通常也不能直接照搬。[^migration] [^aio-quic]

如果只想停掉单个请求，QUIC 分别用 `RESET_STREAM` 掐断自己这边的发送、用 `STOP_SENDING` 喊对方别再往这边发。想关闭整个 HTTP/3 会话时，服务端在控制流发一帧 `GOAWAY`，客户端收到后就不再在旧连接上开新请求，流编号大于或等于那个边界值的请求可以直接视为没被处理。至于 QUIC 层的 `CONNECTION_CLOSE`，那是一刀把整条传输连接都关掉，上面跑着的流会一起结束。[^h3-close] [^quic-close]

## HTTP/3 把请求写在哪条流上

![普通请求走客户端发起的双向流；每端另开控制流、QPACK 编码器流和解码器流](./images/openwrt/http3-quic/h3-stream-map.svg)

普通请求由客户端开一条双向 QUIC 流来走。流 ID 的最低两位标明了是谁发起、是不是单向，所以客户端开的双向流编号依次是 `0`、`4`、`8`，响应就从同一条流的反方向写回来。既然流已经归请求专用了，HTTP/3 帧头就只写 `Type` 和 `Length`，不用再带流 ID；哪一侧发完了，直接靠 QUIC 流的 `FIN` 收尾。至于请求方法、状态码和伪首部这些语义，还是和 HTTP/2 一样。[^transport] [^h3] [^h3-frames]

除此之外，收发双方还得各自开一条单向控制流，先写流类型，第一帧紧接着发 `SETTINGS`——用来告诉对方 QPACK 表容量上限等参数，收下就行，不用像 HTTP/2 那样再回一帧 `SETTINGS ACK`。控制流属于关键流，连接活着就不能像普通请求那样用完就关。同样走单向流的还有 QPACK 的编码器流和解码器流，一条负责带动态表更新，一条负责带解码端的确认和取消消息。[^h3-streams] [^h3-frames] [^qpack]

### QPACK 什么时候还会等

![流 4 的字段块依赖尚未到达的表项；只用静态表的流 8 可以先解码，编码器流更新后再恢复流 4](./images/openwrt/http3-quic/qpack-dependency.svg)

HPACK 敢把首部写进同一份动态表里，全靠 TCP 帮它保住了到达顺序；可 HTTP/3 的请求流各自独立，完全可能请求流的首部已经先到了，告诉它动态表新增了哪一项的编码器流却还在路上。所以 QPACK 换了个做法：把插入指令放进专用的编码器流，并在字段块里标上 `Required Insert Count`，写明至少依赖动态表更新到第几条。本地编码器流如果还没追到这个进度，只有引用了新条目的字段块得先等一等；只用静态表或字面量的字段块照解不误。[^qpack]

拿 `x-demo: alpha` 试一下就能看出来：把流 `4` 的字段块先送出去，故意晚一步再送编码器流的插入指令，解码器就会把流 `4` 拦下来等；与此同时，流 `8` 里只查静态表的 `:method: GET` 已经直接解出来了。插入指令一送到，流 `4` 立马恢复解码，吐出 `alpha`。编码端发首部时其实有两个选择：要么只引用对端已经确认过的表项，要么在 `SETTINGS_QPACK_BLOCKED_STREAMS` 允许的范围内引用可能还没抵达的新项，拿等待风险换更高的压缩率；只要把这个上限设成零，就能避免产生这类阻塞。[^qpack] [^aio-h3]

## OpenWrt 上看到 UDP 443，怎么确认是 HTTP/3

客户端平时可以从已建立的 HTTPS 连接里收到 `Alt-Svc: h3=":443"`，或者通过 DNS 的 `HTTPS` 记录提前知道源站开了 HTTP/3 入口，但最终还是要在 QUIC 握手中协商出 `h3`。要是 UDP 被过滤、NAT 映射失效或路径不可达，只走 HTTP/3 的客户端就会失败；允许其他 HTTP 版本的客户端才会改走 TCP。[^h3] [^altsvc] [^dns-https]

| 观察点 | 能确认什么 |
| --- | --- |
| OpenWrt 的抓包和连接跟踪 | UDP 流量是否双向可见、源端口是否变化；同一端口的 TCP 和 UDP 要分别查 |
| 服务端或客户端的握手日志 | QUIC 是否建立，是否选中 ALPN `h3`，是否接受早期数据 |
| 端点的 qlog 和应用日志 | 包号、确认与丢包恢复、流 ID、实际收到的响应正文 |

把 UDP 和 TCP 分开验证最清楚：服务端 UDP 443 收包后故意不回包，只用 HTTP/3 的请求就会超时；显式切换到同一个端口的 TCP 入口，客户端马上就能协商出 `h2` 收到 `hello`。排障时看 UDP 443 和 TCP 443 得分开查，不能看同一个端口通着就以为两边都通。[^h3] [^aio-quic] [^aio-h3]

要是小包偶尔有来回，握手或传输却老是卡住，也要查一下路径 MTU。把路径能通过的 UDP 载荷上限卡在 1200 bytes 时两端能握手；只要再小 1 byte 变成 1199 bytes，客户端的 Initial 包直接被丢，握手根本起不来。这 1200 bytes 只算 UDP **载荷**，实际走线还得为 UDP 和 IP 首部留空间，套了隧道开销更大。QUIC 两端自己会发探测包调整发送大小来避开 IP 分片，负责转发的 OpenWrt 不会替两端做这项探测。[^mtu] [^pmtu]

## 从 UDP socket 读到 HTTP/3 的响应

在 Linux 端点上，收到的 UDP 数据报会排进对应 socket 的队列，由 `udp_recvmsg()` 等接口交给用户态。拿 aioquic 来说，数据喂进 `QuicConnection.receive_datagram()` 后，先解 QUIC 首部和密文，再把帧分派下去：`_handle_crypto_frame()` 把拼好的握手数据递给 TLS；`_handle_stream_frame()` 把流片段交给 `QuicStreamReceiver.handle_frame()`，只有凑出连续数据时才会吐出交给 HTTP/3 的 `StreamDataReceived`。前面包 `8` 让流 `4` 先收完、流 `0` 暂存，分水岭就在这一步。[^linux-udp] [^aio-quic] [^aio-stream]

遇到确认帧时，`_handle_ack_frame()` 把确认区间交给 `QuicPacketRecovery.on_ack_received()`。恢复逻辑一旦判定包丢失，就会通知相关帧的发送回调；流发送器的 `on_data_delivery()` 把还没被确认的那段数据放回待发队列，再由 `_write_stream_frame()` 按新的发包预算写出去。到了 HTTP/3 层，`H3Connection.handle_event()` 按流类型解析数据，`_decode_headers()` 把字段块交给 QPACK；编码器流有新数据时，`feed_encoder()` 会唤醒可以继续解码的流。传输层等流偏移补齐，首部解码等动态表追上，两边各有各的唤醒条件。[^aio-quic] [^aio-recovery] [^aio-stream] [^aio-h3]

[^transport]: [RFC 9000 §2、§3、§4：流、流状态与流量控制](https://www.rfc-editor.org/rfc/rfc9000.html#section-2)。
[^packets]: [RFC 9000 §12：包、帧和包号空间](https://www.rfc-editor.org/rfc/rfc9000.html#section-12)。
[^quic-frames]: [RFC 9000 §13：传输、确认与恢复](https://www.rfc-editor.org/rfc/rfc9000.html#section-13)，[§19：帧格式](https://www.rfc-editor.org/rfc/rfc9000.html#section-19)。
[^quic-headers]: [RFC 9000 §17：包格式和包号编码](https://www.rfc-editor.org/rfc/rfc9000.html#section-17)。
[^varint]: [RFC 9000 §16：可变长整数编码](https://www.rfc-editor.org/rfc/rfc9000.html#section-16)。
[^tls-quic]: [RFC 9001 §4：TLS 与 QUIC 握手](https://www.rfc-editor.org/rfc/rfc9001.html#section-4)。
[^protection]: [RFC 9001 §5：包保护、Initial 密钥和首部保护](https://www.rfc-editor.org/rfc/rfc9001.html#section-5)。
[^early]: [RFC 9001 §4.6、§9.2：启用早期数据及重放风险](https://www.rfc-editor.org/rfc/rfc9001.html#section-4.6)，[RFC 8470：HTTP 中的早期数据](https://www.rfc-editor.org/rfc/rfc8470.html)。
[^recovery]: [RFC 9002 §6：丢包检测与 PTO](https://www.rfc-editor.org/rfc/rfc9002.html#section-6)，[§7：拥塞控制](https://www.rfc-editor.org/rfc/rfc9002.html#section-7)。
[^path]: [RFC 9000 §8：地址验证与路径验证](https://www.rfc-editor.org/rfc/rfc9000.html#section-8)。
[^migration]: [RFC 9000 §9：连接迁移、NAT 重绑定及拥塞状态](https://www.rfc-editor.org/rfc/rfc9000.html#section-9)。
[^mtu]: [RFC 9000 §14：数据报最小尺寸及路径 MTU](https://www.rfc-editor.org/rfc/rfc9000.html#section-14)。
[^pmtu]: [RFC 8899：数据报传输的分组层路径 MTU 发现](https://www.rfc-editor.org/rfc/rfc8899.html)。
[^quic-close]: [RFC 9000 §10：连接终止](https://www.rfc-editor.org/rfc/rfc9000.html#section-10)。
[^h3]: [RFC 9114 §3：HTTP/3 发现与建连](https://www.rfc-editor.org/rfc/rfc9114.html#section-3)，[§4：HTTP 消息映射](https://www.rfc-editor.org/rfc/rfc9114.html#section-4)。
[^h3-close]: [RFC 9114 §4.1.1：请求取消与拒绝](https://www.rfc-editor.org/rfc/rfc9114.html#section-4.1.1)，[§5：连接关闭](https://www.rfc-editor.org/rfc/rfc9114.html#section-5)。
[^h3-streams]: [RFC 9114 §6：双向请求流和单向控制流](https://www.rfc-editor.org/rfc/rfc9114.html#section-6)。
[^h3-frames]: [RFC 9114 §7：帧格式、SETTINGS 与 GOAWAY](https://www.rfc-editor.org/rfc/rfc9114.html#section-7)。
[^qpack]: [RFC 9204：QPACK](https://www.rfc-editor.org/rfc/rfc9204.html)，参见 §2.1.2、§4.5 和 §5。
[^altsvc]: [RFC 7838：HTTP Alternative Services](https://www.rfc-editor.org/rfc/rfc7838.html)。
[^dns-https]: [RFC 9460：SVCB 与 HTTPS DNS 记录](https://www.rfc-editor.org/rfc/rfc9460.html)。
[^aio-quic]: [aioquic：QUIC 连接、包收发和帧分派](https://github.com/aiortc/aioquic/blob/main/src/aioquic/quic/connection.py)。
[^aio-recovery]: [aioquic：QUIC ACK 与丢失恢复](https://github.com/aiortc/aioquic/blob/main/src/aioquic/quic/recovery.py)。
[^aio-stream]: [aioquic：QUIC 流的接收重组和待发区间](https://github.com/aiortc/aioquic/blob/main/src/aioquic/quic/stream.py)。
[^aio-h3]: [aioquic：HTTP/3 流、帧和 QPACK 入口](https://github.com/aiortc/aioquic/blob/main/src/aioquic/h3/connection.py)。
[^linux-udp]: [Linux：IPv4 UDP 递交与 `udp_recvmsg()`](https://github.com/torvalds/linux/blob/master/net/ipv4/udp.c)。
