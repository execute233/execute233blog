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

[DNS](/posts/computer/network/从openwrt到计网八dns域名查询转发与缓存怎样实现/) 给了应用一个地址，接下来，应用可能要用 TCP 连上那个地址的服务端口。服务端代码一般先 `listen()`，再 `accept()`。如果程序已经开始监听，却还没调 `accept()`，这时客户端的 `connect()` 能成功吗？读完握手的三条报文，再看服务端套接字里的队列，就能回答这个问题。

## 一个端口能对应多少条连接

IPv4 首部的协议号先把 TCP（`6`）和 UDP（`17`）分开。TCP 的 `53` 和 UDP 的 `53` 属于不同协议空间，同一地址上可以同时监听。TCP 监听套接字在本地地址和端口等条件下等新连接；连接建立后，同一个服务端口可以同时和许多客户端通信。内核在相应网络命名空间内，靠源地址、源端口、目的地址、目的端口这四项区分 TCP 连接。两条连接只要客户端地址或端口不同，就能共用同一个服务端口。[^tcp] [^tcp-linux] [^ipv4-input]

## 从 TCP 首部读出握手

![TCP 首部中的源端口与目的端口、序列与确认号、控制位、窗口、校验和及可变选项](./images/openwrt/tcp-handshake/tcp-header.svg)

TCP 首部最短 20 字节。`Data Offset` 以 4 字节为单位表示首部长度，比如值为 `8` 就表示数据从 TCP 报文段的第 32 字节偏移处开始。它也决定了固定首部之后还有多少字节要按选项和填充处理。TCP 校验和覆盖首部、数据和用于计算的 IP 伪首部。抓握手时通常先看下面几项。[^tcp]

| 字段 | 握手时怎样读 |
| --- | --- |
| 源端口、目的端口 | 各 16 位。应答把客户端与服务端端口对调。 |
| 序列号 `Seq` | 32 位。带 `SYN` 时填写本端的初始序列号。 |
| 确认号 `Ack` | 32 位，只有 `ACK` 置位时才有效；表示对方下一个应发送的序列号。 |
| 控制位 | `SYN` 同步序列号，`ACK` 说明确认号有效，`RST` 重置连接。`FIN` 用于结束本端的发送，后面再讲。 |
| 窗口 | 16 位。接收端通告可用序列空间，后续的数据段可按握手协商的比例解释。带 `SYN` 的报文段本身不做窗口缩放。 |

握手还会交换选项。MSS 表明自己愿意接收的最大 TCP 数据段载荷大小，发送方实际采用的大小还受路径等条件约束。Window Scale 给后续窗口字段指定缩放位数；SACK Permitted 表示本端能处理 SACK 选项；时间戳也可在握手时协商。抓包里两端的 MSS 或窗口缩放不必相同。[^tcp] [^mss] [^scale] [^sack]

## 为什么还有第三个包

![客户端以序列号 1000 发 SYN，服务端用 5000 发 SYN 与 ACK，客户端最后确认 5001](./images/openwrt/tcp-handshake/tcp-handshake.svg)

用一组便于心算的绝对序列号。客户端先发 `SYN, Seq=1000`，进入 `SYN-SENT`。服务端收到后发 `SYN+ACK, Seq=5000, Ack=1001`。这条报文一边告诉客户端「我收到了你的 SYN」，一边交出自己的初始序列号。`SYN` 虽然没有数据，仍占用一个序列号，客户端第一个数据字节的序列号因此是 `1001`。[^tcp]

客户端收到 `SYN+ACK`，验证了回来的确认号，再发 `ACK, Seq=1001, Ack=5001`。这个确认让服务端知道自己的 `SYN` 也到了对方，并把本次请求从 `SYN-RECEIVED` 推到已建立。纯 `ACK` 不占序列空间。少了第三步，服务端只知道有人送来一条 `SYN`，还不知道对方收没收到这次选用的初始序列号。[^tcp]

两端看到「已建立」的时刻不必一致。如果第三个包在途中丢失，客户端可能已经从 `connect()` 返回，服务端却还在等确认。服务端重传 `SYN+ACK` 后，客户端可以再次确认。抓包工具可以把初始序列号当成相对的 `0` 来显示后续包；看到握手末尾的 `ack 1` 时，先确认工具有没有做这种换算。[^tcp] [^tcpdump]

## 先握手，后 accept

![监听 socket 的握手请求经过半连接阶段，已建立的子 socket 排队，accept 从已完成队列取出一个](./images/openwrt/tcp-handshake/tcp-listen-queues.svg)

`listen()` 让 socket 接受新的连接请求。典型的 Linux 被动打开有两个阶段：收到 `SYN` 后，内核先用请求对象保存未完成握手的状态；最后一个 `ACK` 通过检查后，内核将子 socket 放到已完成队列，等应用调用 `accept()` 取走它。应用从 `accept()` 得到一个新的文件描述符，原来的监听描述符还可以继续收新连接。只要内核还有容量，应用在第一条连接进来前不必先调 `accept()`。[^listen] [^accept] [^tcp-linux] [^inet-csk]

Linux 中，`listen(fd, backlog)` 的 `backlog` 约束已完成、尚未 `accept()` 的队列，并受 `net.core.somaxconn` 限制。未完成握手的请求还受 `tcp_max_syn_backlog` 等设置影响。启用 SYN cookies 时，内核在特定条件下可以省去为初始 `SYN` 保存普通请求对象，所以上面的两个阶段不意味着每条连接都必须先占用一条半连接队列记录。这些队列都属于 TCP 监听 socket，和 LuCI 设备页的网卡 TX 队列无关。[^listen] [^sysctl]

## 顺着 Linux 源码找这三条包

IPv4 的主动打开从 `tcp_v4_connect()` 进入 TCP，构造初始 `SYN` 的逻辑在 `tcp_connect()`，因此应用不必自己填握手字段。对端的报文进入 `tcp_v4_rcv()` 后，内核按连接信息查找 socket。带 `SYN` 的新请求匹配监听 socket 后，由监听状态的处理分支进入 `tcp_v4_conn_request()`，再由通用的 `tcp_conn_request()` 处理请求并准备 `SYN+ACK`。[^ipv4-input] [^tcp-input] [^tcp-output]

最后的 `ACK` 到达时，普通请求路径由 `tcp_check_req()` 核对序列号和确认号，再经 `tcp_v4_syn_recv_sock()` 创建子 socket。`inet_csk_complete_hashdance()` 处理普通请求向子 socket 的交接，将它交给已完成队列。等应用终于来取，`inet_csk_accept()` 就从队列取出一个子 socket。源码里记得区分 `request_sock`、监听 socket 和子 socket，它们各自保存不同阶段的状态。[^ipv4-input] [^tcp-small] [^inet-csk]

## 看看 connect 返回时，服务端在做什么

下面是一个 TCP 客户端和服务端。服务端加 `wait` 参数时，会在 `listen()` 后等回车才 `accept()`；客户端加同一个参数，可以在连上后暂时保持连接，方便另开终端看队列。

```c title="tcp-open.c"
#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static void check(int result, const char *call)
{
    if (result >= 0) return;
    perror(call);
    exit(EXIT_FAILURE);
}

int main(int argc, char **argv)
{
    if (argc < 2 || (strcmp(argv[1], "server") && strcmp(argv[1], "client")))
        return EXIT_FAILURE;
    struct sockaddr_in addr = {
        .sin_family = AF_INET, .sin_port = htons(18080)
    };
    inet_pton(AF_INET, "192.0.2.2", &addr.sin_addr);
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    check(fd, "socket");

    if (!strcmp(argv[1], "server")) {
        check(bind(fd, (struct sockaddr *)&addr, sizeof addr), "bind");
        check(listen(fd, 8), "listen");
        puts("listening");
        fflush(stdout);
        // 按回车之前，内核仍可完成握手并把连接放进队列。
        if (argc > 2) (void)getchar();
        int peer = accept(fd, NULL, NULL);
        check(peer, "accept");
        puts("accepted");
        close(peer);
    } else {
        check(connect(fd, (struct sockaddr *)&addr, sizeof addr), "connect");
        puts("connected");
        fflush(stdout);
        if (argc > 2) (void)getchar();
    }
    close(fd);
}
```

可以让隔离网络里的服务端使用 `192.0.2.2`，或者将代码里的地址改成 `127.0.0.1`，用同一台 Linux 主机的多个终端观察回环流量。抓包时选择对应网络设备；在回环上可以用 `lo`。[^tcpdump] [^ss]

```sh
cc -std=c11 -Wall -Wextra -O2 tcp-open.c -o tcp-open
# 先单独运行一次 client，观察没有服务监听时的反馈。
./tcp-open client
# 终端一：
./tcp-open server wait
# 终端二：
./tcp-open client wait
# 终端三：在服务端查看已排队的连接。
ss -lnt 'sport = :18080'
```

| 服务端当时的状态 | 线上报文 | 客户端和服务端看到的结果 |
| --- | --- | --- |
| 端口没有 TCP 监听 | `SYN` 后收到 `RST+ACK` | 客户端报告 `Connection refused`。 |
| 已 `listen()`，停在 `accept()` 之前 | `SYN`、`SYN+ACK`、`ACK` | 客户端打印 `connected`；监听行的 `Recv-Q` 为 `1`，`Send-Q` 为 `8`。 |
| 服务端继续执行 `accept()` | 不需要再握一次手 | 服务端打印 `accepted`，取走已经排队的连接。 |

统一用绝对序列号对照这次成功连接：客户端的 SYN 是 `718902210`，服务端回的确认号是 `718902211`；服务端的 SYN 是 `2177012897`，客户端最后确认的是 `2177012898`。两个方向各加 `1`，和上面示意图的计算一致。用 `tcpdump -S` 可以统一查看绝对序列号。[^tcpdump]

如果在 OpenWrt 上排查，先分清目的地址是不是路由器本机：服务开在路由器上，就要核对本机的 TCP 监听与入站规则；包只是经路由器转发时，路由器的 `ss` 不会显示目标机器的 socket。跨设备抓包时，如果反复看到 `SYN` 却无应答，只能说明在观察点没有看到回包。路径不通、过滤丢弃或回程异常都要结合两侧抓包判断。主动拒绝规则也可以发 `RST`，因此真实网络里看到重置不一定就能断定目标没有监听。[^tcp] [^nft]

回到开头的问题：客户端连上时，服务端内核可以已经把连接放进队列，应用稍后才取走。这个区别到了[可靠传输篇](/posts/computer/network/从openwrt到计网十tcp可靠传输确认重传与窗口/)还会再遇到一次：收到 TCP 的 ACK，能不能说明对面的应用已经读了数据？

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
