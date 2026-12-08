---
title: "从OpenWRT到计网（十九）：WebSocket"
published: 2026-12-07
section: learning
description: "用浏览器和计数服务拆开 WebSocket 的 HTTP 握手、帧、分片与关闭过程，看看网页收到一条消息之前，连接上都发生了什么。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, HTTP, WebSocket, TCP]
category: "计算机网络"
draft: false
lang: "zh-CN"
series:
  id: "openwrt-network"
  order: 19
  title: "WebSocket"
---

## 计数变了，网页怎么知道

| 做法 | 服务端有新状态时怎么发 |
| --- | --- |
| 定时轮询 | 等下一次请求。不变时也会收到查询。 |
| 长轮询 | 先把查询留着，有新状态或等到期限才回应。客户端收到响应后再发下一次请求。 |
| Server-Sent Events（SSE） | 在持续的 HTTP 响应里发事件。浏览器要提交命令时，可以另发 HTTP 请求。 |
| WebSocket | 握手完成后，双方都可以在连接上发送消息。 |

要是页面只负责单向收进度，SSE 就够用了；偶尔改一次状态，轮询也省事。拿双向计数来看 WebSocket 最清楚：刚连上时浏览器还没发过应用消息，服务端就先推过来一条 `count:0`；等按下按钮，浏览器送出 `increment`，随后先后收到 `echo:increment` 和 `count:1` 两条消息。协议本身没规定哪条通知对应哪条命令——真需要一问一答配对的话，还得像上一篇 RPC 那样自己在消息里加请求 ID。[^poll] [^sse] [^rfc]

## HTTP/1.1 的 `101` 之后发生了什么

![浏览器请求升级，服务端返回 101；随后服务端先发送状态，浏览器再发送命令](./images/openwrt/websocket/websocket-upgrade.svg)

浏览器先发一个 HTTP/1.1 升级请求：里面的 `Sec-WebSocket-Key` 每次建连随机生成（这里用 RFC 里的演示值），`Origin` 写着发起连接的网页来自哪个源。[^handshake] [^api]

```http title="HTTP/1.1 升级请求"
GET /events HTTP/1.1
Host: counter.example
Connection: Upgrade
Upgrade: websocket
Sec-WebSocket-Version: 13
Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==
Origin: https://counter.example
```

```http title="服务端同意升级"
HTTP/1.1 101 Switching Protocols
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=
```

服务端算 `Sec-WebSocket-Accept` 的办法很简单：把收到的 `Sec-WebSocket-Key` 字符串（别做 Base64 解码）直接拼上固定 GUID `258EAFA5-E914-47DA-95CA-C5AB0DC85B11`，算一次 SHA-1 再做 Base64 就行。客户端核对这个值，只是确认对面真的懂 WebSocket 握手，它既不负责保密也不验证用户身份——加密传输得走 TLS 套一层 `wss://`，登录校验和 `Origin` 检查也得服务端自己做（况且非浏览器客户端本来就能自己填 `Origin`）。另外，握手时还能用 `Sec-WebSocket-Protocol` 协商上层应用协议，用 `Sec-WebSocket-Extensions` 开启消息压缩之类的扩展。[^handshake] [^api] [^deflate]

服务端回完 `101 Switching Protocols` 后面的空行，同一条连接就立刻切换模式，后续数据全按 WebSocket 帧来读。服务端当场就能把 `count:0` 推过来，不用再带一组 HTTP 首部。[^handshake] [^rfc]

### HTTP/2 和 HTTP/3 不发 `101`

跑到 HTTP/2 和 HTTP/3 上就不走 `101` 切换了，改用扩展 `CONNECT`。只要客户端先收到 `SETTINGS_ENABLE_CONNECT_PROTOCOL = 1`，就可以发一条带 `:protocol = websocket` 的 `CONNECT` 请求；服务端回个 `2xx` 就接通了——既不需要 `Connection: Upgrade`，也不用交换 `Sec-WebSocket-Key` 和 `Sec-WebSocket-Accept`。WebSocket 数据走这一条双向流，同一条连接上的其他流照常处理普通请求。不过这条流里依然靠 WebSocket 帧自己划边界，别把一个 HTTP `DATA` 帧当成一条 WebSocket 消息。[^h2] [^h3]

## 从前 2 bytes 读出一帧

![WebSocket 帧先放 FIN、RSV、操作码、MASK 和长度指示，再按条件放扩展长度、掩码键与载荷](./images/openwrt/websocket/websocket-frame.svg)

每帧开头至少 `2 bytes`。第一个 byte 里拆出 `FIN`（是不是消息的最后一帧）、三位 `RSV1` 到 `RSV3`（没开扩展时全为 `0`）和 4 bits 的操作码 `opcode`：`0x1` 是文本，`0x2` 是二进制，`0x0` 是续帧，`0x8`、`0x9`、`0xA` 分别是 Close、Ping、Pong。第二个 byte 最高位是 `MASK` 标志，其余 7 bits 给出载荷长度：[^framing]

| 低 7 bits 的值 | 接下来怎样读长度 |
| --- | --- |
| `0` 到 `125` | 这个值就是载荷长度，以 bytes 计。 |
| `126` | 再读 `2 bytes` 的无符号整数。 |
| `127` | 再读 `8 bytes` 的无符号整数，最高位必须是 `0`。 |

扩展长度按网络顺序存放，而且能用短格式就必须用短格式——比如载荷长 `130 bytes`，7 bits 装不下、2 bytes 装得下，长度指示就填 `126`，后面再放 `00 82`。注意载荷长度不算帧首部、扩展长度和掩码键这几个头信息。接收方拆出长度后要先核对帧或消息的大小限制，没超标再继续往下读。[^framing] [^limits]

### 浏览器发出的帧为什么有掩码

WebSocket 有条硬规矩：客户端发往服务端的帧**必须**带掩码，服务端回给客户端的帧**不能**带掩码——就算走了 `wss://` 也一样。客户端每发一帧都要选一个新的、不可预测的 `4 bytes` 掩码键，把载荷与键循环异或一遍再发；键就附在帧头上，对端拿到后再拿同一把键异或一次就能还原。[^framing] [^mask]

![文本 Hi 编码成 48 69，和掩码键的前两项异或后得到 49 6B](./images/openwrt/websocket/websocket-masking.svg)

既然键就放在帧里，掩码防的当然不是偷看——真要保密靠的是 TLS。这么设计是为了不让网页脚本直接控制线上传出去的数据长相，减少 WebSocket 流量被有缺陷的中间设备误判成普通 HTTP 请求的风险。拿文本 `Hi`（UTF-8 是 `48 69`）配上掩码键 `01 02 03 04` 算一遍：`48 ^ 01 = 49`、`69 ^ 02 = 6B`，线上载荷就成了 `49 6B`。[^mask]

```javascript title="用同一把键做掩码和还原"
function applyMask(payload, key) {
  if (key.length !== 4) throw new RangeError("mask key must be 4 bytes");

  // 编码与还原都做同一次异或；键用到末尾就从头开始。
  return Uint8Array.from(payload, (value, i) => value ^ key[i % 4]);
}

const payload = new TextEncoder().encode("Hi");
const key = Uint8Array.of(0x01, 0x02, 0x03, 0x04);
const masked = applyMask(payload, key); // 0x49, 0x6b
new TextDecoder().decode(applyMask(masked, key)); // "Hi"
```

浏览器调 `WebSocket.send()` 时会自动选好随机键、算好掩码并拼出完整帧。[^api] [^mask]

## 网页收一条消息，线上可以经过好几帧

![文本帧和两条续帧组成一条 150 bytes 的消息，插在中间的 Ping 不进入正文](./images/openwrt/websocket/websocket-fragments.svg)

一条大消息需要拆开传时，第一帧用 `0x1`（文本）或 `0x2`（二进制）把 `FIN` 设成 `0` 开头，中间跟一个或多个 `0x0` 续帧，直到最后一帧才把 `FIN` 设成 `1`。文本消息只要拼成完整一条后是合法的 UTF-8 就行，单个片段甚至可以从一个 UTF-8 字符的中间断开。[^framing] [^fragments]

看个实际分片的顺序：同一条 TCP 连接上，服务端要送一条 `150 bytes` 的文本消息，发完前 `130 bytes` 后先插了一帧 Ping、等浏览器回完 Pong，才继续写剩下的 `20 bytes`：[^fragments] [^control]

| 操作码 | FIN | 载荷 | 网页收到的内容 |
| --- | --- | --- | --- |
| `0x1` Text | `0` | `130 bytes` 的 `A` | 消息未结束。 |
| `0x9` Ping | `1` | `2 bytes`，`hb` | 浏览器在协议层回 Pong。 |
| `0x0` 续帧 | `0` | `20 bytes` 的 `B` | 消息仍未结束。 |
| `0x0` 续帧 | `1` | `0 bytes` | 触发一个 `message` 事件，拿到 `150 bytes`。 |

末尾既可以像表里这样发一个 `0 bytes` 空续帧标上 `FIN=1` 收尾，也可以直接让带 `20 bytes` 的续帧把 `FIN` 设为 `1`。Ping 能插在数据分片中间，就是为了避免传一条大消息时半天插不进心跳；不过控制帧自己不能分片，载荷最多 `125 bytes`。底层 TCP 依然只按一条有序 byte 流交付数据——一次 `recv()` 可能只拿到半帧，也可能一次拿到好几帧；消息拆成再多片，前面的 TCP 缺口没补齐，后面一样得等。[^fragments] [^control] [^tcp]

## Ping 有回应，业务就已经处理了吗

![服务端发 Ping，浏览器回同载荷的 Pong；正常关闭时双方交换 Close 帧](./images/openwrt/websocket/websocket-control.svg)

协议规定收到 Ping 后（只要还没收到 Close），对端就要带着相同载荷回 Pong。浏览器的 `WebSocket` API 不把 Ping 和 Pong 交给网页代码，刚才带 `hb` 的 Pong 是浏览器底层自己回的。所以收到 Pong 只能说明对端的 WebSocket 协议栈还在响应，不能用来判断计数命令已经执行成功——真需要确认业务办妥，得在应用层自己约定确认消息，比如 `{"type":"applied","id":17}`，并明确它是在提交更新后才发。[^control] [^api]

把几层的探活区分开：TCP keepalive 是传输层查链路通不通，Ping/Pong 是 WebSocket 协议栈探活性，应用确认才是业务完成。中间如果有代理，还要看代理自己的读超时——比如 Nginx 的 `proxy_read_timeout` 盯着两次从上游读数据之间的间隔，空闲太久没数据或心跳过就会断开。排查哪一层断的，先看哪一头先发了最后一帧、TCP 怎么结束的，再看代理有没有触发超时。[^tcp] [^handshake] [^nginx]

### 正常关闭和没收到 Close 的断开

正常收尾时，一方发 Close 帧，另一方回完 Close 后两边都不再发新数据帧，接着关闭底层连接。在浏览器里调 `close(1000, "done")` 走完这一步后，记录里能看到双向 Close，网页最终收到 `code: 1000` 和 `wasClean: true`。[^close] [^api]

要是服务端直接掐断底层传输、两边都没发 Close 帧，网页收到的就会是 `code: 1006` 和 `wasClean: false`（`1006` 是本地协议栈保留用来报异常关闭的状态码，不能写进 Close 帧里）。抓包时能看到，哪怕两条 TCP 连接都老老实实走完了双向 FIN 挥手，只要没交换 WebSocket Close，上层照样算异常关闭。[^close] [^api] [^tcp]

如果链路悄悄断掉、双方都没立刻收到关闭信号，通常要等探活或读写超时才知道。断线时还在等的命令也没法靠断开本身判断服务端到底处理到哪了——重连后要不要补事件或重发命令，得靠应用记录的消息序号、操作键或者重查一遍状态来决定。[^close] [^tcp]

## 从 socket 一直读到应用消息

![TCP 有序数据经事件循环进入帧解析器；数据帧按分片重组，再由 recv 读出完整消息](./images/openwrt/websocket/websocket-receive.svg)

拿 Python 的 `websockets` 库来说，这几个环节在代码里分得很清楚：握手时 `ServerProtocol.accept()` 调 `process_request()` 校验升级首部并生成 `101` 响应；建连后，`Connection.data_received()` 把 socket 送来的数据交给协议对象，由 `Protocol.parse()` 调用 `Frame.parse()` 先读首部和扩展长度、再读载荷并按角色检查和剥掉掩码；随后 `Protocol.recv_frame()` 跟踪续帧，遇到 Ping 就安排写出 Pong；最后应用调 `recv()` 取消息时，`Assembler` 会一直等到 `FIN=1` 那帧到达，才把分片拼成一个完整结果交出来。[^server-code] [^frames-code] [^protocol-code] [^asyncio-code]

当 OpenWrt 只做路由转发或 NAT 时，连接跟踪记录的是底层 TCP 连接，升级握手、Ping 和 Close 全是两端自己的事。走 `wss://` 时数据全包在 TLS 里，单看路由器上的连接状态，根本分不出浏览器是回了 Pong 还是收发了其他业务数据。如果 OpenWrt 上的反向代理终结了 TLS、再用 HTTP/1.1 连上游，排障就盯两件事：代理有没有把升级头正确传给上游，以及代理两次读上游数据之间能等多久。[^openwrt] [^handshake] [^nginx]

[^rfc]: [RFC 6455 §1：协议概览与应用场景](https://www.rfc-editor.org/rfc/rfc6455.html#section-1)。
[^poll]: [RFC 6202 §2：HTTP 长轮询](https://www.rfc-editor.org/rfc/rfc6202.html#section-2)。
[^sse]: [HTML Living Standard：Server-Sent Events 与 EventSource](https://html.spec.whatwg.org/multipage/server-sent-events.html)。
[^handshake]: [RFC 6455 §4：打开握手、请求键、协议与扩展协商](https://www.rfc-editor.org/rfc/rfc6455.html#section-4)，[§10：安全考量](https://www.rfc-editor.org/rfc/rfc6455.html#section-10)。
[^deflate]: [RFC 7692：WebSocket 消息压缩扩展](https://www.rfc-editor.org/rfc/rfc7692.html)。
[^api]: [WHATWG WebSockets：浏览器接口、消息事件、Ping/Pong 与关闭事件](https://websockets.spec.whatwg.org/)。
[^h2]: [RFC 8441：在 HTTP/2 上建立 WebSocket](https://www.rfc-editor.org/rfc/rfc8441.html)。
[^h3]: [RFC 9220：在 HTTP/3 上建立 WebSocket](https://www.rfc-editor.org/rfc/rfc9220.html)。
[^framing]: [RFC 6455 §5.2：基本帧格式与字段定义](https://www.rfc-editor.org/rfc/rfc6455.html#section-5.2)。
[^limits]: [RFC 6455 §10.4：帧大小与重组消息大小限制](https://www.rfc-editor.org/rfc/rfc6455.html#section-10.4)。
[^mask]: [RFC 6455 §5.3：客户端掩码规则](https://www.rfc-editor.org/rfc/rfc6455.html#section-5.3)，[§10.3：为什么要掩码](https://www.rfc-editor.org/rfc/rfc6455.html#section-10.3)。
[^fragments]: [RFC 6455 §5.4：消息分片](https://www.rfc-editor.org/rfc/rfc6455.html#section-5.4)，[§5.6：文本与二进制帧](https://www.rfc-editor.org/rfc/rfc6455.html#section-5.6)。
[^control]: [RFC 6455 §5.5：Close、Ping 与 Pong](https://www.rfc-editor.org/rfc/rfc6455.html#section-5.5)。
[^close]: [RFC 6455 §7：关闭握手、异常关闭、状态码与重连](https://www.rfc-editor.org/rfc/rfc6455.html#section-7)。
[^tcp]: [RFC 9293：TCP 的有序传输](https://www.rfc-editor.org/rfc/rfc9293.html#section-2)，[§3.8.4：TCP keepalive](https://www.rfc-editor.org/rfc/rfc9293.html#section-3.8.4)。
[^nginx]: [Nginx：WebSocket 代理与上游读超时](https://nginx.org/en/docs/http/websocket.html)，[proxy_read_timeout 指令](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_read_timeout)。
[^openwrt]: [OpenWrt：防火墙配置、区域和连接跟踪](https://openwrt.org/docs/guide-user/firewall/firewall_configuration)。
[^server-code]: [websockets `server.py`：服务端握手与请求校验](https://github.com/python-websockets/websockets/blob/main/src/websockets/server.py)。
[^frames-code]: [websockets `frames.py`：帧解析、编码和掩码](https://github.com/python-websockets/websockets/blob/main/src/websockets/frames.py)。
[^protocol-code]: [websockets `protocol.py`：数据帧、控制帧和关闭状态](https://github.com/python-websockets/websockets/blob/main/src/websockets/protocol.py)。
[^asyncio-code]: [websockets `asyncio/connection.py`：传输回调与应用读写](https://github.com/python-websockets/websockets/blob/main/src/websockets/asyncio/connection.py)，[`asyncio/messages.py`：消息重组](https://github.com/python-websockets/websockets/blob/main/src/websockets/asyncio/messages.py)。
