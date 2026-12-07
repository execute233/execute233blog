---
title: "从OpenWRT到计网（十一）：TCP关闭与异常：FIN、RST和TIME_WAIT"
published: 2026-12-06
section: blog
description: "从一次还能收到回复的 EOF 讲起，顺着 FIN、RST 和 Linux 套接字状态，看清 TCP 怎样关闭连接。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, TCP, Socket]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

[上一篇](/posts/computer/network/从openwrt到计网十tcp可靠传输确认重传与窗口/)里，`ACK` 已经确认了全部数据，连接却还开着。换个场景：客户端发完 `cat`，服务端读到 EOF，回了一条 `OK`，客户端还能收到。既然服务端已经读到了「文件结束」，这条回复为什么发得出去？因为 TCP 的两个发送方向各有自己的终点。[^close-rfc] [^shutdown] [^recv]

## FIN 只结束一个方向

客户端调用 `shutdown(fd, SHUT_WR)`，意思是「我这边发完了」。TCP 会把 `FIN` 排到这一方向已经写入的数据之后。客户端仍然持有同一个文件描述符，也能继续 `recv()`。服务端读完 `FIN` 之前的所有数据后，再用非零长度调用 `recv()`，才会读到 `0`，也就是 EOF。此时服务端还能写入 `OK`，因为服务端到客户端的发送方向没有关。应用协议可以利用这个行为，让请求的 EOF 作为服务端开始回复的信号。[^close-rfc] [^shutdown] [^recv] [^tcp-output]

![cat 的 3 bytes 分别占用序列号 1 至 3，FIN 占用序列号 4，确认到 FIN 后 Ack 为 5](./images/openwrt/tcp-close/tcp-fin-sequence.svg)

沿用相对序列号，假设客户端的 `SYN` 是 `0`，`cat` 就占用 `1`、`2`、`3`。服务端只确认数据时回 `Ack=4`；如果接下来收到 `Seq=4` 的 `FIN`，确认号就推进到 `5`。`FIN` 可以跟最后一段数据放在同一个报文段里，也可以单独发。即使抓包显示 `length 0`，它仍然占一个序列号。接收端要按序处理这个结束标记，所以前面缺了一段数据时，先到的 `FIN` 不会让应用提前读到 EOF。[^segments] [^tcp-in] [^tcpdump]

## 谁在等 ACK，谁在等应用关连接

先发 `FIN` 的一方叫主动关闭端，另一方叫被动关闭端。主动关闭由谁先结束发送决定，跟建连时谁调 `connect()` 是两回事。下面按双方先后关闭、两个 `FIN` 各有一次单独确认的路径来读。[^close-rfc] [^state-rfc]

![主动关闭端依次经过 FIN-WAIT-1、FIN-WAIT-2 和 TIME-WAIT，被动关闭端经过 CLOSE-WAIT 和 LAST-ACK](./images/openwrt/tcp-close/tcp-close-steps.svg)

| 刚发生的事 | 主动关闭端 | 被动关闭端 |
| --- | --- | --- |
| 第一个 `FIN` 到达，对端发出确认 | `FIN-WAIT-1`：等自己的 `FIN` 被确认 | `CLOSE-WAIT`：已收到对方的 `FIN`，本端仍可发送 |
| 第一个 `FIN` 的确认到达 | `FIN-WAIT-2`：等对方的 `FIN` | 仍是 `CLOSE-WAIT`，应用可以继续回复 |
| 被动端发出自己的 `FIN` | 收到后回 `ACK`，进入 `TIME-WAIT` | `LAST-ACK`：等自己的 `FIN` 被确认 |
| 最后一个 `ACK` 到达 | 仍是 `TIME-WAIT` | `CLOSED` |

对 `FIN` 的确认由 TCP 发出，不必等应用来读。看到服务端 socket 在 `CLOSE-WAIT`，只能确认内核已处理了对端的 `FIN`。如果很多连接长期停在这里，可以检查应用读到 EOF 后有没有结束发送或关闭连接，也要确认所有持有该 socket 的文件描述符是否已经释放。发送耗时较长的回复，中间短暂停在 `CLOSE-WAIT` 则很正常。[^state-rfc] [^close-fd] [^tcp-in]

常说的「四次挥手」数的是两个 `FIN` 和对它们的两次确认。如果被动端来得及把第一个 `FIN` 的确认和自己的 `FIN` 放进同一条报文，线上就只有三个报文段；主动端收到同时确认了本端 `FIN` 的 `FIN+ACK`，可以直接走到 `TIME-WAIT`。另一种情况是双方的 `FIN` 在路上交叉：如果收到对方的 `FIN` 时自己的 `FIN` 还没被确认，就会先到 `CLOSING`，等自己的 `FIN` 被确认再进 `TIME-WAIT`。[^close-rfc] [^segments]

## `close()`、进程退出和 `RST`

`shutdown(fd, SHUT_WR)` 关闭的是 socket 的发送方向，`close(fd)` 则释放这个文件描述符。描述符如果被 `dup()` 复制，或被其他进程继承，关掉其中一个不一定会触发 TCP 的关闭。进程退出也会释放它持有的描述符。在下图的正常退出路径里，进程持有最后一个引用，接收队列没有未读数据，也没有要求内核中止连接，因此对端仍能收到 `FIN`。[^shutdown] [^close-fd] [^exit] [^tcp-src]

![半关闭和无未读数据的正常退出可以发送 FIN，启用零时长 SO_LINGER 后关闭可发送 RST](./images/openwrt/tcp-close/tcp-close-outcomes.svg)

在 Linux 上，已经建立的连接如果在关闭时还有未读数据，内核可以发 `RST`，让对端知道连接被中止。也可以在单个 socket 上开启 `SO_LINGER` 并把等待时长设为 `0`，让示例中的 `close()` 走中止分支。对端收到并接受 `RST` 后，读取可能以 `ECONNRESET` 失败。此前已经读到一部分数据也有可能，不能把它看成完整请求已成功送达。[^socket] [^close-rfc] [^tcp-src] [^tcp-in]

如果主机直接断电，内核没有机会收尾，对端不会因为断电本身立刻收到 `FIN` 或 `RST`。连接当时如果空闲，又没有启用保活或应用自己的探测，对端可能暂时感觉不到变化；有数据在传时，则可能先看到重传。收到复位和一直等不到应答，是两种不同的排查线索。[^tcp-timer] [^sysctl]

## 最后一个 ACK 发出后，为什么还要等

主动端发出最后一个 `ACK`，无法知道对方有没有收到。假如它在路上丢了，被动端还在 `LAST-ACK`，之后会重发原来的 `FIN`。主动端处于 `TIME-WAIT` 时仍能认出这条报文、再回一次 `ACK`。TCP 规范要求这种情况下重启 `2 × MSL` 的等待计时，`MSL` 是报文段在网络中的最大生存时间。[^close-rfc] [^segments] [^minisocks]

![最后一个 ACK 丢失后，被动关闭端重发 FIN，TIME-WAIT 中的主动关闭端再次确认](./images/openwrt/tcp-close/tcp-time-wait.svg)

这段等待也给网络中滞留的旧报文留出了消失的时间。如果很快用相同的源地址、源端口、目的地址和目的端口建立新连接，旧段就可能落进新连接的接收序列空间。Linux 的 `tcp_fin_timeout` 管的是已没有应用引用的 `FIN-WAIT-2`：本端的 `FIN` 已被确认，还没收到对方的 `FIN`。`tcp_tw_reuse` 影响满足条件时能否复用；这两个设置都不控制 `TIME-WAIT` 的等待时长。[^close-rfc] [^old-segments] [^sysctl]

在 OpenWrt 上看这些状态，先确认连接是否终止在路由器本机。服务跑在路由器上，可以用本机的 `ss` 看端点；OpenWrt 如果只负责转发，就到客户端或服务端看 `ss`，在路由器上用抓包对照经过的报文。路由器的连接跟踪也会维护状态和超时，下一篇再把它和端点的状态分开。[^ss]

## 用同一个程序观察半关闭、退出和复位

这个程序用回环地址连接服务端，在 `half`、`exit`、`reset` 三种模式里都先发 `cat`。`half` 模式下，服务端读到 EOF 后等一次回车，然后回复 `OK`；另外两种模式不回复，便于单独看客户端结束连接时的报文。[^shutdown] [^recv] [^socket]

```c title="tcp-close.c"
#include <arpa/inet.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static void die(const char *what)
{
    perror(what);
    exit(EXIT_FAILURE);
}

static void send_text(int fd, const char *text)
{
    size_t left = strlen(text);
    while (left > 0) {
        ssize_t n = send(fd, text, left, MSG_NOSIGNAL);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) die("send");
        text += n;
        left -= (size_t)n;
    }
}

static int read_until_end(int fd)
{
    char buf[64];
    for (;;) {
        ssize_t n = recv(fd, buf, sizeof buf, 0);
        if (n > 0) {
            printf("recv: %.*s\n", (int)n, buf);
        } else if (n == 0) {
            puts("recv: EOF");
            return 0;
        } else if (errno != EINTR) {
            if (errno != ECONNRESET) die("recv");
            puts("recv: ECONNRESET");
            return 1;
        }
    }
}

int main(int argc, char **argv)
{
    if (argc != 3 ||
        (strcmp(argv[1], "server") && strcmp(argv[1], "client")) ||
        (strcmp(argv[2], "half") && strcmp(argv[2], "exit") &&
         strcmp(argv[2], "reset"))) {
        fprintf(stderr, "usage: %s server|client half|exit|reset\n", argv[0]);
        return EXIT_FAILURE;
    }
    setvbuf(stdout, NULL, _IOLBF, 0);
    int half = strcmp(argv[2], "half") == 0;
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) die("socket");
    struct sockaddr_in addr = {
        .sin_family = AF_INET, .sin_port = htons(18082),
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
    };

    if (strcmp(argv[1], "server") == 0) {
        int one = 1;
        if (setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one) < 0)
            die("setsockopt SO_REUSEADDR");
        if (bind(fd, (struct sockaddr *)&addr, sizeof addr) < 0) die("bind");
        if (listen(fd, 4) < 0) die("listen");
        puts("listening");
        int conn = accept(fd, NULL, NULL);
        if (conn < 0) die("accept");
        if (read_until_end(conn) == 0 && half) {
            puts("press Enter to reply");
            if (getchar() == EOF) return EXIT_FAILURE;
            send_text(conn, "OK");
        }
        close(conn);
    } else {
        if (connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0)
            die("connect");
        send_text(fd, "cat");
        if (half) {
            // 只结束发送，保留描述符接收服务端的回复。
            if (shutdown(fd, SHUT_WR) < 0) die("shutdown");
            read_until_end(fd);
        } else if (strcmp(argv[2], "exit") == 0) {
            // 不显式 close，进程退出时由内核释放描述符。
            return 0;
        } else {
            // 只作用于这个 socket：关闭时中止连接。
            struct linger abort_on_close = { .l_onoff = 1, .l_linger = 0 };
            if (setsockopt(fd, SOL_SOCKET, SO_LINGER, &abort_on_close,
                           sizeof abort_on_close) < 0) die("setsockopt");
        }
    }
    close(fd);
    return 0;
}
```

先编译，再分别在两个终端启动服务端和客户端。要对照退出和复位，把两边命令的 `half` 都换成 `exit` 或 `reset`，每种模式重新启动一对进程。`tcpdump` 只看这个示例用的回环端口。[^ss] [^tcpdump]

```sh
cc -std=c11 -Wall -Wextra -O2 tcp-close.c -o tcp-close

# 终端一：先启动服务端。
./tcp-close server half

# 终端二：连接并关掉发送方向，然后等回复。
./tcp-close client half

# 终端三：可以在启动两端前打开抓包。
sudo tcpdump -ni lo 'tcp port 18082'

# 服务端提示按回车时，先看两个端点的状态，再让服务端回复。
ss -tan '( sport = :18082 or dport = :18082 )'
```

等回车时，`ss` 中客户端是 `FIN-WAIT-2`，服务端是 `CLOSE-WAIT`。按下回车后，客户端先读到 `OK`，再读到 EOF；重新执行 `ss -tan` 可以看到客户端一侧的 `TIME-WAIT`。对应报文里，相对序列号各从两端自己的 `SYN` 算起。下表去掉了握手和单独确认数据的几行，保留和半关闭有关的部分。`tcpdump` 的 `[F.]` 表示 `FIN+ACK`，`[.]` 表示只有 `ACK` 标志。[^ss] [^tcpdump]

| 方向 | `tcpdump` 摘录 | 怎样读 |
| --- | --- | --- |
| 客户端 → 服务端 | `[F.] seq 4, ack 1, length 0` | 客户端的 `cat` 用了 `1` 至 `3`，再用 `4` 结束发送。 |
| 服务端 → 客户端 | `[.] ack 5, length 0` | 服务端确认了 `cat` 和客户端的 `FIN`。 |
| 服务端 → 客户端 | `[P.] seq 1:3, ack 5, length 2` | 服务端仍能发 `OK`（2 bytes），用的是它自己的序列号。 |
| 服务端 → 客户端 | `[F.] seq 3, ack 5, length 0` | 服务端发完后才结束自己的发送方向。 |
| 客户端 → 服务端 | `[.] ack 4, length 0` | 客户端确认了 `OK` 和服务端的 `FIN`。 |

换成 `exit`，服务端也是先读到 `cat`，再读到 EOF。这时它不等回复，抓包中它用 `[F.] seq 1, ack 5` 同时确认客户端的 `FIN`、送出自己的 `FIN`，加上客户端最后的确认，共三个关闭报文段。换成 `reset`，服务端已经读到 `cat`，下一次 `recv()` 却报 `ECONNRESET`；服务端确认数据到 `ack 4` 后，收到的是客户端的 `[R.]`。两种模式都读到了同一段正文，区分点在于最后一次读到的是 EOF 还是错误。

## 沿着 Linux 源码对照这些状态

![Linux 中 shutdown 与 close 分别走向 FIN 和 RST 分支，接收侧通过 tcp_fin() 和 tcp_reset() 给出 EOF 或 ECONNRESET，TIME_WAIT 由 tcp_time_wait() 接管](./images/openwrt/tcp-close/tcp-close-kernel.svg)

对照 Linux 源码走一遍这三条分支：`SHUT_WR` 从 `inet_shutdown()` 进到 `tcp_shutdown()`，由 `tcp_close_state()` 转成 `FIN_WAIT1`，再经 `tcp_send_fin()` 把 `FIN` 放进发送序列；`close()` 则进 `tcp_close()` 和 `__tcp_close()`，有未读数据或开启零时长 linger 时调 `tcp_send_active_reset()` 发 `RST`，正常关闭才沿状态表发送 `FIN`。[^inet] [^tcp-src] [^tcp-output]

接收侧收到 `FIN` 进 `tcp_fin()`，按当前状态切到 `CLOSE_WAIT`（`ESTABLISHED` 时）或回 ACK 进 `TIME_WAIT`（`FIN_WAIT2` 时）；收到有效复位则走 `tcp_reset()` 为连接设置错误——应用层看到的 EOF 与 `ECONNRESET` 就分别从这两条路径来。还没确认的 `FIN` 仍由 `tcp_retransmit_timer()` 管重传，而进入 `TIME_WAIT` 后会交给 `tcp_time_wait()` 存下序列信息并计时，后续来包交由 `tcp_timewait_state_process()` 判断。[^tcp-in] [^tcp-timer] [^minisocks]

到这里，端点上的 `ss` 已经能回答这条连接在等谁。下一篇看 OpenWrt 转发同一条连接时，怎样在两侧辨认它，以及 NAT 改写地址之后，回包怎么找到原来的设备。

[^close-rfc]: [RFC 9293 §3.6：关闭 TCP 连接](https://www.rfc-editor.org/rfc/rfc9293.html#section-3.6)，包括正常关闭、同时关闭、半关闭和 `2 × MSL`。
[^segments]: [RFC 9293 §3.4：序列号](https://www.rfc-editor.org/rfc/rfc9293.html#section-3.4)；[§3.10.7：处理收到的报文段](https://www.rfc-editor.org/rfc/rfc9293.html#section-3.10.7)。
[^state-rfc]: [RFC 9293 §3.3.2：TCP 状态](https://www.rfc-editor.org/rfc/rfc9293.html#section-3.3.2)。
[^old-segments]: [RFC 1337：TCP TIME-WAIT 与旧报文](https://www.rfc-editor.org/rfc/rfc1337.html)，见引言对保留等待状态的解释。
[^shutdown]: [Linux `shutdown(2)`](https://man7.org/linux/man-pages/man2/shutdown.2.html)，见 `SHUT_WR`。
[^recv]: [Linux `recv(2)`](https://man7.org/linux/man-pages/man2/recv.2.html)，见流式 socket 的返回值。
[^close-fd]: [Linux `close(2)`](https://man7.org/linux/man-pages/man2/close.2.html)，见文件描述符与最后一个引用。
[^exit]: [Linux `_exit(2)`](https://man7.org/linux/man-pages/man2/_exit.2.html)，见进程退出时描述符的处理。
[^socket]: [Linux `socket(7)`](https://man7.org/linux/man-pages/man7/socket.7.html)，见 `SO_LINGER`。
[^sysctl]: [Linux IP sysctl 文档](https://docs.kernel.org/networking/ip-sysctl.html)，见 `tcp_fin_timeout`、`tcp_tw_reuse` 和 TCP 保活参数。
[^inet]: [Linux `af_inet.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/af_inet.c)，见 `inet_shutdown()`。
[^tcp-src]: [Linux `tcp.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp.c)，见 `tcp_shutdown()`、`tcp_close_state()` 和 `__tcp_close()`。
[^tcp-in]: [Linux `tcp_input.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_input.c)，见 `tcp_fin()`、`tcp_reset()` 和乱序数据处理。
[^tcp-output]: [Linux `tcp_output.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_output.c)，见 `tcp_send_fin()` 和 `tcp_send_active_reset()`。
[^tcp-timer]: [Linux `tcp_timer.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_timer.c)，见 `tcp_retransmit_timer()` 和保活计时器。
[^minisocks]: [Linux `tcp_minisocks.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_minisocks.c)，见 `tcp_time_wait()` 和 `tcp_timewait_state_process()`。
[^ss]: [iproute2 `ss(8)`](https://man7.org/linux/man-pages/man8/ss.8.html)，见 TCP 状态和端口过滤语法。
[^tcpdump]: [`tcpdump(1)`](https://www.tcpdump.org/manpages/tcpdump.1.html)，见 TCP 标志和相对序列号。
