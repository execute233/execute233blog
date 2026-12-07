---
title: "从OpenWRT到计网（九）：TCP报文与三次握手：内核怎样建立连接"
published: 2026-12-06
section: blog
description: "对照抓包和 Linux 的监听队列，看 TCP 怎样确认双方的初始序列号，以及 connect、listen 和 accept 各做哪一步。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, TCP, socket]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

拿到 [DNS](/posts/computer/network/从openwrt到计网八dns域名查询转发与缓存/) 查出的 IP 之后，客户端就要用 TCP 去连对方的服务端口了。写过服务端代码的同学都知道，程序一般先调 `listen()`，再去调 `accept()`。假如服务端刚停在 `listen()` 这一步，故意不往下调 `accept()`，这时候客户端调 `connect()` 还能连上吗？顺着三次握手和内核里的连接队列走一遍，答案马上就清楚了。

## 一个端口能对应多少条连接

IPv4 首部里的协议号先把 TCP（`6`）和 UDP（`17`）分开了，所以同一台机器上同时监听 TCP `53` 和 UDP `53` 互不干扰。至于同一个 TCP 服务端口（比如 `80` 或 `443`）为什么能同时服务成千上万个客户端，是因为内核用**四元组（源 IP、源端口、目的 IP、目的端口）**来识别每一条连接。只要客户端的 IP 或源端口不同，内核就能把它们分得清清楚楚，全都挂在同一个服务端端口下通信。[^tcp] [^tcp-linux] [^ipv4-input]

## 从 TCP 首部读出握手

![TCP 首部中的源端口与目的端口、序列与确认号、控制位、窗口、校验和及可变选项](./images/openwrt/tcp-handshake/tcp-header.svg)

TCP 首部固定部分是 20 字节，后面还能再接选项。其中 `Data Offset`（首部长度）字段以 4 字节为单位，比如值为 `8`，就说明整个首部占 `8 × 4 = 32` 字节——去掉固定 20 字节，多出的 12 字节都是选项和填充，应用数据从第 32 字节偏移开始算。TCP 校验和会把首部、数据连同一段用于计算的 IP 伪首部一起算进去。抓握手时先看懂下面这几项就够了：[^tcp]

| 字段 | 握手时怎样读 |
| --- | --- |
| 源端口、目的端口 | 各 16 位。回包把这两项对调。 |
| 序列号 `Seq` | 32 位。带 `SYN` 的包里填的是本端选出来的初始序列号。 |
| 确认号 `Ack` | 32 位，只有控制位 `ACK` 置位时才有效，表示「希望对方下一个发来的字节编号」。 |
| 控制位 | `SYN` 用来同步初始序列号，`ACK` 说明确认号有效，`RST` 直接掐断连接。`FIN` 用来结束本端发送，后面再讲。 |
| 窗口 | 16 位。接收端用它通知对方自己还能收多少数据；连接建好后可按协商倍率放大，但带 `SYN` 的握手包自身不做窗口缩放。 |

握手时双方还会顺便通过 TCP 选项把几项规则谈拢：`MSS` 报出自己单个报文段最多能收多少字节的数据载荷；`Window Scale` 约定后面窗口字段怎么按位移缩放；`SACK Permitted` 声明自己支持选择性确认；需要的话还可以协商时间戳。客户端和服务端各自报各自的 `MSS` 或缩放倍数，两边不需要完全一样。[^tcp] [^mss] [^scale] [^sack]

## 为什么还有第三个包

![客户端以序列号 1000 发 SYN，服务端用 5000 发 SYN 与 ACK，客户端最后确认 5001](./images/openwrt/tcp-handshake/tcp-handshake.svg)

挑一组好心算的初始序列号来看这三步。客户端先发 `SYN, Seq=1000`，自己进入 `SYN-SENT` 状态。服务端收到后回发 `SYN+ACK, Seq=5000, Ack=1001`——一边告诉客户端「你的 `SYN` 我收到了」，一边把自己的初始序列号 `5000` 交出来。注意 `SYN` 虽然没有携带数据，但依然要占 1 个序列号，所以客户端后面真正发数据的第一个字节编号就是 `1001`。[^tcp]

客户端收到 `SYN+ACK`、核对 `Ack=1001` 没错之后，发出第三步 `ACK, Seq=1001, Ack=5001`。这个确认让服务端知道「自己的 `SYN` 对方也收到了」，并把请求推进到已建立状态。纯 `ACK` 不占序列号，所以后面客户端传第一个数据字节依然用 `1001`。如果只有两步握手，服务端收到 `SYN` 回完包后，根本不知道对方收没收到自己的初始序列号，自然不敢把连接放行到已建立。[^tcp]

注意两边进入「已建立」的时间点并不完全同步：客户端发出第三个 `ACK` 就觉得连上了，`connect()` 立即返回；万一这第三个包在半路丢了，服务端还停在 `SYN-RECEIVED` 等确认，过一会儿会重传 `SYN+ACK` 催客户端再发一次 `ACK`。另外在 `tcpdump` 里看抓包，工具默认会把初始序列号换算成相对的 `0` 显示，看到 `ack 1` 时别被绕进去，加上 `-S` 就能直接看绝对序列号。[^tcp] [^tcpdump]

## 先握手，后 accept

![监听 socket 的握手请求经过半连接阶段，已建立的子 socket 排队，accept 从已完成队列取出一个](./images/openwrt/tcp-handshake/tcp-listen-queues.svg)

调完 `listen()` 之后，新连接的建立全由内核接管，用不着应用程序插手。Linux 会为监听 socket 管两段排队：收到客户端的 `SYN` 时，内核先创建一个轻量的半连接请求放进半连接阶段等待；等最后一个 `ACK` 通过校验，内核才创建出完整的子 socket，把它放进已完成队列，等着应用程序调 `accept()` 来领走。`accept()` 返回的是这个新连接的文件描述符，原来的监听描述符接着在原地等下一波新连接。[^listen] [^accept] [^tcp-linux] [^inet-csk]

代码里传入 `listen(fd, backlog)` 的 `backlog`，管的是已完成但还没被 `accept()` 取走的队列长度（同时受限于 `net.core.somaxconn`）；前面未完成握手的请求容量则由 `tcp_max_syn_backlog` 等参数控制。要是触发了 SYN cookies，内核收到 `SYN` 时甚至不用先在半连接队列里分配请求对象，而是把连接信息编进 `SYN+ACK` 的序列号里，等对面的 `ACK` 回来再验算还原。[^listen] [^sysctl]

## 顺着 Linux 源码找这三条包

![三次握手对应到 Linux 内核，客户端经 tcp_v4_connect() 发起，服务端创建半连接并转入已完成队列等待 accept()](./images/openwrt/tcp-handshake/tcp-handshake-kernel.svg)

结合上面的流程对照 Linux 源码：客户端调 `connect()` 后，从 `tcp_v4_connect()` 进场，经 `tcp_connect()` 填好初始序列号与选项发出 `SYN`。服务端这边 `tcp_v4_rcv()` 找到监听 socket 后，走 `tcp_v4_conn_request()` 和 `tcp_conn_request()` 建出半连接对象 `request_sock`，再用 `tcp_make_synack()` 回发 `SYN+ACK`。[^ipv4-input] [^tcp-input] [^tcp-output]

等第三个 `ACK` 到达，`tcp_check_req()` 核对序号无误，由 `tcp_v4_syn_recv_sock()` 创建正式子 socket，再经 `inet_csk_complete_hashdance()` 替换掉半连接对象并塞进已完成队列。应用层随后调 `accept()` 时，`inet_csk_accept()` 直接从这个队列摘出就绪的子 socket 返回。[^ipv4-input] [^tcp-small] [^inet-csk]

## 看看 connect 返回时，服务端在做什么

把上面的过程放到真实 Linux 主机上对照（例如服务端按 `backlog = 8` 调 `listen()` 后暂不调 `accept()`，再用 `ss -lnt` 看监听状态），客户端、服务端和线上报文的对应关系一目了然：[^ss]

| 服务端当时的状态 | 线上报文 | 客户端和服务端看到的结果 |
| --- | --- | --- |
| 端口没有 TCP 监听 | `SYN` 后收到 `RST+ACK` | 客户端 `connect()` 报错 `Connection refused`。 |
| 已 `listen()`，停在 `accept()` 之前 | `SYN`、`SYN+ACK`、`ACK` | 客户端 `connect()` 返回成功；监听行显示 `Recv-Q` 为 `1`、`Send-Q` 为 `8`。 |
| 服务端随后执行 `accept()` | 不用再重新握手 | 服务端直接从已完成队列取走那条连接并返回新描述符。 |

用 `tcpdump -S` 看一次抓包的绝对序列号：客户端的 `SYN` 是 `718902210`，服务端回的确认号是 `718902211`；服务端的 `SYN` 是 `2177012897`，客户端最后确认的是 `2177012898`。两个方向各加 `1`，和上面的图完全对得上。[^tcpdump]

放到 OpenWrt 上排查问题时，先搞清楚目标地址是不是路由器本机：如果是连路由器自己的服务，才看本机的 `ss` 监听和入站防火墙；如果是电脑穿过路由器连公网服务器，连接不会落在本机，路由器的 `ss` 里看不到对应 socket。抓包只见 `SYN` 重传却没回包，通常是中间链路不通、防火墙直接丢弃，或者回程路由有误；而收到 `RST+ACK` 也不一定就是没监听，防火墙主动拒绝规则（如 `nft` 的 `reject with tcp reset`）一样会回 `RST`。[^tcp] [^nft]

回到开头的问题：只要队列没满，就算服务端停在 `listen()`、还没调 `accept()`，客户端的 `connect()` 照样能成功——连接已经躺在内核的已完成队列里排队了。同样的问题在[下一篇可靠传输](/posts/computer/network/从openwrt到计网十tcp可靠传输确认重传与窗口/)还会再遇到一次：收到对面的 TCP `ACK`，能说明对方的应用程序已经把数据读走了吗？

[^tcp]: [RFC 9293：TCP](https://www.rfc-editor.org/rfc/rfc9293.html)，见报文首部、序列空间、连接建立与重置。
[^mss]: [RFC 6691：TCP MSS 与选项](https://www.rfc-editor.org/rfc/rfc6691.html)。
[^scale]: [RFC 7323：Window Scale 和时间戳](https://www.rfc-editor.org/rfc/rfc7323.html)。
[^sack]: [RFC 2018：TCP SACK](https://www.rfc-editor.org/rfc/rfc2018.html)，见 SACK Permitted 协商。
[^tcp-linux]: [Linux `tcp(7)`](https://man7.org/linux/man-pages/man7/tcp.7.html)，见 IPv4 TCP socket 与监听。
[^listen]: [Linux `listen(2)`](https://man7.org/linux/man-pages/man2/listen.2.html)，见 `backlog` 的意义和系统上限。
[^accept]: [Linux `accept(2)`](https://man7.org/linux/man-pages/man2/accept.2.html)，见已排队连接和新文件描述符。
[^sysctl]: [Linux IP sysctl 文档](https://docs.kernel.org/networking/ip-sysctl.html)，见 `somaxconn`、`tcp_max_syn_backlog` 与 `tcp_syncookies`。
[^ipv4-input]: [Linux `tcp_ipv4.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_ipv4.c)，见 `tcp_v4_connect()`、`tcp_v4_rcv()`、`tcp_v4_conn_request()` 与 `tcp_v4_syn_recv_sock()`。
[^tcp-input]: [Linux `tcp_input.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_input.c)，见 `TCP_LISTEN` 分支与 `tcp_conn_request()`。
[^tcp-output]: [Linux `tcp_output.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_output.c)，见 `tcp_connect()` 与 `tcp_make_synack()`。
[^tcp-small]: [Linux `tcp_minisocks.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_minisocks.c)，见 `tcp_check_req()`。
[^inet-csk]: [Linux `inet_connection_sock.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/inet_connection_sock.c)，见 `inet_csk_complete_hashdance()`、`inet_csk_reqsk_queue_add()` 和 `inet_csk_accept()`。
[^ss]: [iproute2 `ss(8)`](https://man7.org/linux/man-pages/man8/ss.8.html)。
[^tcpdump]: [`tcpdump(1)`](https://www.tcpdump.org/manpages/tcpdump.1.html)，见 TCP 输出格式与 `-S`。
[^nft]: [Netfilter `nft(8)`](https://netfilter.org/projects/nftables/manpage.html)，见 `reject with tcp reset`。
