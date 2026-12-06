---
title: "从OpenWRT到计网（六）：UDP、端口与socket：把数据交给一个进程"
published: 2026-12-06
section: blog
description: "用 OpenWrt 的 DNS 服务和一个 C 程序读懂 UDP 端口、socket 绑定与数据报边界，再沿 Linux 源码看数据怎样入队，以及端口不可达从哪儿来。"
tags: [OpenWrt, Linux, 计算机网络, UDP, socket]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

拿到 OpenWrt 的 IP 之后，你既能 `ping` 它，也能向它发 DNS 查询。[上一篇](/posts/computer/network/从openwrt到计网五icmp与ping能通和不能通分别说明什么/)里的 `ping` 请求由系统内核直接回掉；而发过来的 DNS 查询，内核自己答不上来，得交给 `dnsmasq` 这个进程去处理。两种包都发往同一个 IP，内核是怎么把它们分开、准确送到对应程序手里的？

第一步先看 IPv4 首部里的协议号：ICMP 是 `1`，TCP 是 `6`，UDP 是 `17`。包交给本机、认出协议号是 `17`（UDP）后，内核再去读 UDP 首部里的端口号，顺着端口找到能接这条数据的那个 socket（套接字），最后才交到进程手里。[^ip-input] [^udp] [^rfc768]

## 端口和 socket 各管什么

很多人刚学时容易把「端口号」和「进程」画等号，其实中间隔着一层 **socket（套接字）**。端口号只是数据包头里的一个数字，socket 才是内核真正用来排队收发数据的通信对象。程序调 `socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)` 创建完它，手里拿到的是一个文件描述符；后面用 `bind()` 把「本地 IP 和端口」绑到这个 socket 上，再用 `recvmsg()` 把数据读出来。内核收包时找的是匹配的 socket，进程只是通过文件描述符去领数据——端口号和进程 PID 不是一回事。[^socket] [^ip] [^udp]

![UDP 报文匹配本地地址和端口相同的 UDP socket，不交给另一个地址或 TCP 的 socket](./images/openwrt/udp-socket/udp-demux.svg)

看图里这个例子：一条 UDP 包从 `127.0.0.1:40000` 发往 `127.0.0.1:18053`。内核会同时核对「协议、目的 IP、目的端口」三样：进程 A 的 UDP socket 绑着 `127.0.0.1:18053`，正好接住；进程 B 虽然也占着 `18053` 端口，但绑的是 `127.0.0.2`，地址不对就收不到；至于进程 C 绑在 `127.0.0.1:18053` 的是 TCP socket，协议号本来就不一样，双方各自用 `18053` 互不打架。[^ip] [^linux-udp]

如果进程想省事、不管包是从路由器 LAN 口还是回环口进来的都收，就绑定通配地址 `0.0.0.0:18053`——意思是本机任意 IPv4 地址上的 `18053` 端口都接（至于外面的包能不能走到这台机器，还是归路由和防火墙管）。反过来，绑死 `127.0.0.1` 就只认这一个地址，连同属 `127.0.0.0/8` 的 `127.0.0.2` 都接不到。[^ip] [^ss]

发包的那一头通常不用专门 `bind()`。直接发数据时，内核会自动挑一个空闲的临时源端口，源 IP 也会按去往目标的路由选好网卡地址。有时代码里也会对 UDP socket 调用 `connect()`——但这并不会像 TCP 那样发起握手（所以 `connect()` 返回成功不代表对面开了服务），只是在本地记下「固定发给谁、只收谁的回包」，之后就能直接用 `send()` 和 `recv()`，顺便也能收到内核转交的 ICMP 报错。[^udp] [^connect] [^linux-dispatch] [^linux-udp]

## 一条 UDP 数据报里有什么

![UDP 固定首部包含源端口、目的端口、长度和校验和，后面是数据](./images/openwrt/udp-socket/udp-header.svg)

UDP 的首部非常简单，固定只有 8 个字节，四个字段都按高位在前的网络字节序读。比如只发 6 字节的字符串 `abcdef`，UDP 首部里的「长度」写的是 `8 + 6 = 14`；再套上 20 字节的 IPv4 首部，整个 IPv4 包总长度就是 `20 + 14 = 34`。抓包时别把「应用数据 6 字节」和「UDP 长度 14 字节」看混了。[^rfc768] [^ipv4]

| 字段 | 长度 | 怎么读 |
| --- | --- | --- |
| 源端口 | 2 字节 | 发送方用的端口（要么自己 `bind`，要么内核临时分配）。对方回包时拿它当目的端口。 |
| 目的端口 | 2 字节 | 接收方靠它（加上目的 IP）找到对应的 socket。 |
| 长度 | 2 字节 | UDP 首部加数据的总字节数。不带任何数据时最小是 `8`。 |
| 校验和 | 2 字节 | 校验 UDP 首部、数据，以及拼在一起算的 IP 伪首部。 |

注意这里的「伪首部」只参与校验和计算，并不会真的插进包里占字节——它把外层的源 IP、目的 IP、协议号（`17`）和 UDP 长度拉进来一起算，防止 IP 层传错地址或串了数据。计算时先把校验和字段当成 `0`，数据长度为奇数时末尾补零凑成偶数字节一起算。在 IPv4 里如果算完结果正好是 `0x0000`，会改写成 `0xffff` 发出去；因为 `0x0000` 在 IPv4 的 UDP 里专门用来表示「发送方压根没算校验和」（到了 IPv6 则默认必须算校验和）。[^rfc768] [^rfc8200]

UDP 极其省心但也极其「不管售后」：校验和顶多帮你发现数据有没有传坏，丢包了它不重传，后发的包先到了它也不重排。应用要是想保证消息一定送到，得自己在数据里加编号、超时重发和去重。[^udp] [^udp-guidelines]

## OpenWrt 的服务为什么只在某些地址上接收

回到 OpenWrt 上看 `dnsmasq`（路由器默认管 DNS 和 DHCP 的进程）。点开 LuCI 的「网络 → DHCP/DNS → 设置及端口」，里面有「监听接口」「排除接口」和「非全部地址」几个开关。DNS 服务监听的是 `53` 端口（查 DNS 既能走 UDP 也能走 TCP，所以查监听时要看清协议）。[^luci] [^openwrt-dnsmasq] [^dnsmasq]

这些开关都会写进 `/etc/config/dhcp`（对应 `interface`、`listen_address`、`notinterface` 和 `nonwildcard`）。开启 `nonwildcard` 时，OpenWrt 启动脚本会给 `dnsmasq` 加上 `--bind-dynamic` 参数，让它只绑定在指定接口的具体 IP 上（接口 IP 变了也会跟着动态改绑）；要是关掉 `nonwildcard`，`dnsmasq` 就会绑在 `0.0.0.0:53` 上，再自己丢掉那些排除接口过来的包。[^luci] [^openwrt-dnsmasq] [^dnsmasq]

```bash
# 在提供 DNS 服务的 OpenWrt 上查看 UDP 53 的绑定地址和进程（需要安装 ss）
ss -lunp 'sport = :53'
```

注意 `ss` 列表里的状态栏：UDP 没有 TCP 那种 `LISTEN` 状态，平时显示的就是 `UNCONN`（未连接特定对端），看到 `UNCONN` 说明进程正常在等包，不是没启动。另外要想确认某个接口上的设备能不能连得上，光看绑了哪个地址还不够，直接从那台客户端发一次 DNS 请求验证最准。[^ss] [^udp]

## 用两次发送看数据报边界

UDP 有一条和 TCP 完全不同的特性：**保留消息边界**——发送端调一次 `sendto()` 交出去一条数据报，接收端调一次 `recvmsg()` 就只能领走这一整条，装不下直接截断，绝不会把下一条粘过来。下面这个 C 程序正好把「边界」「截断」和「端口不可达」三个现象全演示出来：

- `recv`：绑定 `18053` 端口，故意只准备一个 4 字节的小缓冲区连收两次；
- `send`：连发两条数据报，第一条 `abcdef`（6 字节），第二条 `XY`（2 字节）；
- `probe`：先 `connect()` 锁定目标再发 1 个字节，看紧接着 `recv()` 会不会收到内核报错。

```c title="udp-demo.c"
#include <arpa/inet.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

static void fail(const char *op)
{
    perror(op);
    exit(EXIT_FAILURE);
}

int main(int argc, char **argv)
{
    if (argc != 3 || (strcmp(argv[1], "recv") != 0 &&
                      strcmp(argv[1], "send") != 0 &&
                      strcmp(argv[1], "probe") != 0)) {
        fprintf(stderr, "usage: %s recv|send|probe IPv4-address\n", argv[0]);
        return EXIT_FAILURE;
    }

    struct sockaddr_in addr = {
        .sin_family = AF_INET,
        .sin_port = htons(18053),  // 端口字段使用网络字节序
    };
    if (inet_pton(AF_INET, argv[2], &addr.sin_addr) != 1) {
        fputs("invalid IPv4 address\n", stderr);
        return EXIT_FAILURE;
    }

    int fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (fd == -1)
        fail("socket");

    if (strcmp(argv[1], "recv") == 0) {
        // 绑定本地地址和端口，UDP 不调用 listen() 或 accept()。
        if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) == -1)
            fail("bind");

        for (int i = 0; i < 2; i++) {
            char buf[4];
            struct iovec iov = {.iov_base = buf, .iov_len = sizeof(buf)};
            struct msghdr msg = {.msg_iov = &iov, .msg_iovlen = 1};
            ssize_t n = recvmsg(fd, &msg, 0);
            if (n == -1)
                fail("recvmsg");

            printf("%zd bytes: %.*s%s\n", n, (int)n, buf,
                   (msg.msg_flags & MSG_TRUNC) ? " (truncated)" : "");
        }
    } else if (strcmp(argv[1], "send") == 0) {
        // 每次 sendto() 各交给内核一条数据报。
        if (sendto(fd, "abcdef", 6, 0, (struct sockaddr *)&addr, sizeof(addr)) == -1)
            fail("sendto");
        if (sendto(fd, "XY", 2, 0, (struct sockaddr *)&addr, sizeof(addr)) == -1)
            fail("sendto");
    } else {
        // UDP 的 connect() 只设置对端；它不会发起握手。
        if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == -1)
            fail("connect");
        struct timeval timeout = {.tv_sec = 2};
        if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)) == -1)
            fail("setsockopt");
        if (send(fd, "?", 1, 0) == -1)
            fail("send");

        char buf[4];
        ssize_t n = recv(fd, buf, sizeof(buf), 0);
        if (n == -1) {
            if (errno == ECONNREFUSED)
                puts("recv: ECONNREFUSED");
            else if (errno == EAGAIN || errno == EWOULDBLOCK)
                puts("recv: timeout");
            else
                fail("recv");
        } else {
            printf("recv: %zd bytes\n", n);
        }
    }
    close(fd);
    return EXIT_SUCCESS;
}
```

在 Linux 上编译后打开两个终端。先在第一个终端启动接收端，等 `ss` 能看见绑定，再从另一个终端探测和发送。

```bash
# 终端 A：只接收目的地址为 127.0.0.1 的报文
cc -std=c11 -Wall -Wextra -o udp-demo udp-demo.c
./udp-demo recv 127.0.0.1
```

```bash
# 终端 B：端口一样，先试另一个回环地址，再发给正确的地址
ss -lun 'sport = :18053'
./udp-demo probe 127.0.0.2
./udp-demo send 127.0.0.1

# 等终端 A 输出两行并退出，再探测原来的地址
./udp-demo probe 127.0.0.1
```

想顺便看报文长度和 ICMP 报错，可以在发包前另开第 3 个终端用 `tcpdump` 盯着 `lo`：[^tcpdump]

```bash
sudo tcpdump -ni lo -vv -X 'udp dst port 18053 or icmp'
```

对照抓包和程序输出：`send` 发往 `127.0.0.1:18053` 的两条包，UDP 首部里的长度分别是 `14`（`8 + 6`）和 `10`（`8 + 2`）。而终端 A 故意只给了 4 字节缓冲区，打出来的只有这两行：

```text
4 bytes: abcd (truncated)
2 bytes: XY
```

第一条里的 `ef` 明明已经到了内核队列，但因为 `buf` 只有 4 字节装不下，`recvmsg()` 只抄出 `abcd`，并在 `msg_flags` 里打上 `MSG_TRUNC` 标记，**剩下的 `ef` 就直接丢了**。紧接着第二次读取拿到的直接是下一条 `XY`——两条数据报各自独立，绝不会像 TCP 字节流那样「这次读走前 4 个字节，下次接着读剩下的 `ef`」。[^udp] [^recvmsg] [^tcp]

## 端口不可达与等待超时

注意看刚才两次 `probe`：明明都打印了 `recv: ECONNREFUSED`，原因却不太一样——第一次 `probe 127.0.0.2` 时，接收端正开着呢，但人家绑的是 `127.0.0.1`，所以 `127.0.0.2:18053` 还是没人认领；第二次 `probe 127.0.0.1` 时，接收端已经收完两条退出了，端口又空了。两次抓包都会看到目标回了一句 ICMPv4 的 Destination Unreachable（`Type 3 / Code 3`，端口不可达），里面把触发错误的 IPv4 首部和 UDP 首部都引用了出来，对照地址和端口就能对上原包。[^icmp] [^rfc1122]

顺便体会一下 UDP 发包和报错的异步感：`send()` 返回成功，只代表内核把包接过去发了，**错误是发出去之后才撞回来**的，所以在这里是由后面的 `recv()` 读出了 `ECONNREFUSED`（如果想在不做正常接收时读错误，Linux 也支持开启 `IP_RECVERR`，用 `recvmsg(..., MSG_ERRQUEUE)` 从错误队列取）。跨设备排查时还要记得：防火墙既可能主动回一条端口不可达，也可能悄悄把包丢掉；而且不少 UDP 服务收到包本来就不打算回话。所以光看到超时，还得结合接收端 `ss` 绑定状态和抓包一起看。[^udp] [^linux-udp] [^rfc1122] [^netfilter]

## Linux 怎样把数据交给 socket

![Linux 中 UDP 数据从发送进程进入 IPv4 路径，在接收侧经过 socket 查找、入队和 recvmsg](./images/openwrt/udp-socket/udp-io-path.svg)

进到内核代码里看，进程和网络包是从「一上一下两个方向」在 UDP 这里碰头的：

- **自上而下（进程找协议）**：应用调 `sendto()` 和 `recvmsg()` 时，穿过 `net/socket.c` 的 `__sys_sendto()` 与 `__sys_recvmsg()`，由 `net/ipv4/af_inet.c` 把 `SOCK_DGRAM`、`IPPROTO_UDP` 关联到 `udp_prot`，再通过 `inet_sendmsg()` 和 `inet_recvmsg()` 调进 UDP 的收发函数；
- **自下而上（IP 包找协议）**：IPv4 收到本机包后按协议号分发，协议号 `17` 对应的入口就是 `udp_rcv()`。[^linux-socket] [^linux-dispatch] [^ip-input]

顺着 `net/ipv4/udp.c` 和配图，整个收发过程就三段：

1. **发送**：`udp_sendmsg()` 拿到目的 IP 和数据长度后走 IPv4 路由，接着在 `udp_send_skb()` 里填好源/目的端口、长度和校验信息，交给 IPv4 往外送。
2. **入队**：收包时 `udp_rcv()` 检查首部和长度、准备校验并查 socket。找到匹配的 socket 就放进它的接收队列（`udp_queue_rcv_skb()`）；找不到就会进入 `ICMP_PORT_UNREACH` 分支，往回扔一条端口不可达。
3. **读取**：`udp_recvmsg()` 从接收队列摘出一条数据报拷给用户空间；缓冲区不够大时打上 `MSG_TRUNC` 标记，剩下的字节当场丢掉。[^linux-udp]

最后分清两个经常搞混的「缓冲区」：代码里的 `char buf[4]` 是**应用每次来领数据时拿的碗**，只限制这一顿能盛多少（盛不下的直接丢掉）；而 socket 的 `SO_RCVBUF` 管的是**内核接收队列的总仓库容量**——哪怕你每次 `recvmsg()` 都准备了足够大的碗，只要应用读得太慢把仓库塞满了，新到的 UDP 包照样会被内核丢弃。同样地，`SO_SNDBUF` 只是发送侧在内核排队用的缓冲，调大它不代表对面一定能收到（而且这两个值在内核记账时都会算上额外元数据开销，不能直接除以包长算能存多少条）。[^socket] [^linux-udp]

下一篇我们来看 DHCP。设备刚连上路由器还没有 IP 时，照样要靠 UDP 发广播找服务器——那时候外层 IPv4 首部的源地址写的是 `0.0.0.0`。有意思的是，你在本文里已经见过两次 `0.0.0.0` 了：绑 socket 时它表示「本机哪个地址都收」，而填在报文源地址里，它表示「我还没领到地址」。[^dhcp]

[^rfc768]: [RFC 768：User Datagram Protocol](https://www.rfc-editor.org/rfc/rfc768.html)。
[^ipv4]: [RFC 791：Internet Protocol](https://www.rfc-editor.org/rfc/rfc791.html#section-3.1)，见 IHL 与 Total Length。
[^rfc8200]: [RFC 8200：IPv6](https://www.rfc-editor.org/rfc/rfc8200.html#section-8.1)，见上层协议的校验和。
[^udp-guidelines]: [RFC 8085：UDP 使用指南](https://www.rfc-editor.org/rfc/rfc8085.html#section-3.3)，见可靠性相关要求。
[^icmp]: [RFC 792：ICMPv4](https://www.rfc-editor.org/rfc/rfc792.html)，见 Destination Unreachable。
[^rfc1122]: [RFC 1122：互联网主机要求](https://www.rfc-editor.org/rfc/rfc1122.html#section-4.1.3)，见 UDP 接收时找不到端口、ICMP 错误交付和校验和。
[^dhcp]: [RFC 2131：DHCP](https://www.rfc-editor.org/rfc/rfc2131.html#section-4.1)，见服务器和客户端的报文构造及发送。
[^udp]: [Linux `udp(7)`](https://man7.org/linux/man-pages/man7/udp.7.html)，见默认对端、数据报边界与错误处理。
[^ip]: [Linux `ip(7)`](https://man7.org/linux/man-pages/man7/ip.7.html)，见 IPv4 地址、端口与绑定。
[^connect]: [Linux `connect(2)`](https://man7.org/linux/man-pages/man2/connect.2.html)，见 `SOCK_DGRAM` 的对端地址语义。
[^socket]: [Linux `socket(7)`](https://man7.org/linux/man-pages/man7/socket.7.html)，见 socket 接口和缓冲区选项。
[^recvmsg]: [Linux `recvmsg(2)`](https://man7.org/linux/man-pages/man2/recvmsg.2.html)，见 `MSG_TRUNC`。
[^tcp]: [Linux `tcp(7)`](https://man7.org/linux/man-pages/man7/tcp.7.html)，见字节流与记录边界。
[^ss]: [iproute2 `ss(8)`](https://man7.org/linux/man-pages/man8/ss.8.html)，见 UDP 过滤、绑定和进程选项。
[^tcpdump]: [`tcpdump(1)`](https://www.tcpdump.org/manpages/tcpdump.1.html) 与 [`pcap-filter(7)`](https://www.tcpdump.org/manpages/pcap-filter.7.html)。
[^luci]: [LuCI 的 DHCP/DNS 页面](https://github.com/openwrt/luci/blob/master/modules/luci-mod-network/htdocs/luci-static/resources/view/network/dhcp.js)。
[^openwrt-dnsmasq]: [OpenWrt 的 `dnsmasq.init`](https://github.com/openwrt/openwrt/blob/master/package/network/services/dnsmasq/files/dnsmasq.init)，见 DNS 端口与接口选项。
[^dnsmasq]: [`dnsmasq` 官方手册](https://thekelleys.org.uk/dnsmasq/docs/dnsmasq-man.html)，见 `--port`、`--query-port`、`--interface`、`--listen-address`、`--except-interface` 与 `--bind-dynamic`。
[^netfilter]: [`nft(8)` 官方手册](https://netfilter.org/projects/nftables/manpage.html)，见 `reject` 语句。
[^ip-input]: [Linux `net/ipv4/ip_input.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_input.c)，见 `ip_protocol_deliver_rcu()`。
[^linux-socket]: [Linux `net/socket.c`](https://github.com/torvalds/linux/blob/master/net/socket.c)，见 `__sys_sendto()` 与 `__sys_recvmsg()`。
[^linux-dispatch]: [Linux `net/ipv4/af_inet.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/af_inet.c)，见 `inetsw_array`、`inet_init()`、`inet_sendmsg()` 与 `inet_recvmsg()`。
[^linux-udp]: [Linux `net/ipv4/udp.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/udp.c)，见 `udp_prot`、`udp_sendmsg()`、`udp_rcv()`、`udp_recvmsg()` 与 `udp_err()`。
