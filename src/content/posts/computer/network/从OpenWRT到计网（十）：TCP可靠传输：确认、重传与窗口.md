---
title: "从OpenWRT到计网（十）：TCP可靠传输：确认、重传与窗口"
published: 2026-12-06
section: blog
description: "从两个带长度的消息看 TCP 字节流，再用丢包抓包解释累计确认、SACK、接收窗口与拥塞窗口。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, TCP, 拥塞控制]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

[三次握手](/posts/computer/network/从openwrt到计网九tcp报文与三次握手内核怎样建立连接/)结束后，两个进程就可以沿着 TCP 连接交换数据。发端连续调用两次 `write()`，收端会读到两条消息吗？中间少了一个段，后到的数据又去了哪里？这两个问题都得回到序列号：TCP 给字节编号，并按顺序把字节交给应用。至于哪几个字节才算一条消息，要由应用自己的协议决定。[^tcp] [^tcp-linux]

## 写了几次，和读了几次没有固定关系

![发送应用写入字节，TCP 分段并传输，接收端按序交付，应用按长度取出消息](./images/openwrt/tcp-reliable/tcp-byte-stream.svg)

假设应用要发两条消息 `cat` 和 `dog`。每条消息前放一个 4 字节的无符号长度，按网络字节序编码。字节流因此是 `[长度 3][cat][长度 3][dog]`，共 14 字节。发端可以先写第一条消息的 4 字节长度，再一次写完后面的 10 字节，跨过两条消息的边界。只要收到的字节按序完整，接收端就能按同样的格式把两条消息拆开。DNS 在 TCP 上也用长度前缀来区分消息。[^tcp] [^dns-tcp]

读端先读满 4 字节，再按长度读正文。下面的 `read_exact()` 每次最多读 2 字节，方便看到一次 `read()` 可以只拿到一小段数据。真正写协议时可以放宽这个限制，但仍要处理短读、EOF 和不合法的长度。`write()` 也可能只接受部分数据，写端同样要按返回的字节数推进。[^read] [^write]

```c title="按长度读取一条文本消息"
#include <arpa/inet.h>
#include <errno.h>
#include <unistd.h>

// 1: 读满，0: 起始位置就是 EOF，-1: 出错或只收到一部分。
static int read_exact(int fd, void *output, size_t size)
{
    unsigned char *p = output;
    size_t done = 0;
    while (done < size) {
        size_t want = size - done;
        if (want > 2) want = 2;  // 方便观察分多次读取。
        ssize_t n = read(fd, p + done, want);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) return -1;
        if (n == 0) return done == 0 ? 0 : -1;
        done += (size_t)n;
    }
    return 1;
}

static int read_frame(int fd, char body[33])
{
    uint32_t size_be;
    int rc = read_exact(fd, &size_be, sizeof size_be);
    if (rc != 1) return rc;

    uint32_t size = ntohl(size_be);
    if (size > 32 || read_exact(fd, body, size) != 1) return -1;
    body[size] = '\0';  // 示例的正文是文本。
    return 1;
}
```

`write()` 返回成功，说明这部分字节被本地系统接收，可能仍在发送缓冲区等待；它不保证 TCP 已经把它们发到对端。即使后面收到了 ACK，也只说明对端 TCP 已确认到相应位置，应用可能还没调用 `read()`。如果业务需要知道对方已处理订单，仍要由应用协议给出确认。[^tcp] [^write]

## ACK 确认到哪里，SACK 又补充了什么

![接收端先收到 5 到 15 之前的区间，只能累计确认到 1；补齐 1 到 5 之前的缺口后，ACK 推进到 15](./images/openwrt/tcp-reliable/tcp-ack-gap.svg)

沿用刚才的 14 字节。把抓包中的 SYN 显示为相对序列号 `0`，第一段数据就是 `seq 1:5`：从 `1` 开始，包含 4 字节，右端的 `5` 不算在里面。第二段是 `seq 5:15`，包含后面的 10 字节。如果第二段先到，接收端可以先留住它，但 `ACK` 仍是 `1`，意思是「我还在等从 `1` 开始的连续数据」。只要缺口在，应用就读不到缺口之后的内容。[^tcp] [^sack]

握手协商过 SACK 时，接收端还可以附上 `SACK [5,15)`，告诉发送端后半段已到。累计确认号仍是 `1`，SACK 不会替它推进连续位置。等 `[1,5)` 补齐，累计确认号才能越过先前乱序到达的数据，推进到 `15`。发送端据此更新已确认的范围，接收端也可以按顺序把两段内容交给应用。TCP 的序列空间以 32 位编号并会回绕，比较顺序时不能只按整数大小排序。[^tcp] [^sack]

## 缺的字节在什么时候重发

如果发送方一直等不到能推进确认的反馈，重传计时器会到期。RTO 根据平滑后的往返时间和波动估计，超时后会退避。经典 RTT 采样规则也避开有歧义的重传样本：同一段发了两次，只看 ACK 未必知道它确认的是哪一次。[^rto]

如果后面的段已经到达，发送方可以更早推断缺口。经典快速重传用三个重复 ACK 作为线索；SACK 能进一步标出哪些范围已到、哪些仍缺。Linux 还可能用 RACK：它结合段的发送时间和确认进度推断丢失，不能把 Linux 的每一次重传都解释成「刚好收到了三个重复 ACK」。光看某段重发了，也不一定能定位具体触发原因。[^reno] [^sack] [^rack] [^linux-recovery]

## 一次能发多少：接收窗口和拥塞窗口

![发送端同时受接收窗口和拥塞窗口约束，仍要扣除已在途的数据](./images/openwrt/tcp-reliable/tcp-send-windows.svg)

接收窗口 `rwnd` 回答的是「对端还愿意接收多少」。接收应用读得慢时，TCP 接收缓冲区可能填满，通告窗口就可能缩小，甚至变成 `0`。这不是网络堵塞的直接证据。窗口为零时，发送端可以用零窗口探测等待对端通告窗口重新打开。抓包解释普通报文的窗口值时，要按握手协商的 Window Scale 换算；SYN 报文中的窗口值不缩放。[^tcp] [^scale]

拥塞窗口 `cwnd` 则回答「发送端根据路径反馈，允许多少数据同时在途」。它由本地拥塞控制算法维护，不是 TCP 首部里对方通告的 `Window`。可以先用一个粗略算法理解发送预算：把两种窗口换成相同单位，取较小值，再扣掉当前在途量。不够发的时候，原因可能是接收端来不及读，也可能是拥塞控制在限制；即使两个窗口都够大，应用也可能根本还没有数据可发。Linux 还会按队列、分段和 pacing 的条件决定何时真正发出。[^reno] [^linux-send]

经典 TCP 从较小的 `cwnd` 开始，收到确认后在慢启动阶段快速增加，理想条件下每个往返近似翻倍。达到慢启动阈值后进入拥塞避免。遇到丢失的反应也要看触发方式：经典 Reno 的快速重传和快速恢复可以利用仍在到达的 ACK；重传超时则更保守。Linux 端点也可能使用 CUBIC 等其他拥塞控制算法。下面的发送端显示 `cubic`，它在拥塞避免阶段基于上次拥塞事件之后的时间调节窗口，与 Reno 的增长规则不同。[^reno] [^cubic] [^linux-cubic]

## 少了第一段，还能读出 cat 和 dog 吗

让两个 TCP 端点通过隔离的虚拟网卡通信。发送端开了 `TCP_NODELAY`，先写 4 字节的长度字段，再写剩下的 10 字节；接收端用前面的读法，每次最多读 2 字节。在正常传输和只丢掉第一段数据的情况下，服务端都依次读出 `cat`、`dog`。发送和接收的调用次数可以不同，拆出来的消息仍然一样。[^tcp-linux]

下面只摘出丢包时有关数据和确认的几行，序列号用相对值：

| 接收端看到的方向 | 摘录 | 说明 |
| --- | --- | --- |
| 客户端 → 服务端 | `seq 5:15`，`length 10` | 第一段没到，后面的 10 字节先到了。 |
| 服务端 → 客户端 | `ack 1`，`sack 1 {5:15}` | 连续位置不动，SACK 报出了已经收到的区间。 |
| 客户端 → 服务端 | `seq 1:5`，`length 4` | 缺掉的 4 个字节被重新送到。 |
| 服务端 → 客户端 | `ack 15` | 缺口补齐，接收侧可以顺序交付全部 14 字节。 |

发送侧的队列统计记录了 1 个丢包，接收侧抓包和应用输出分别说明了丢的是哪段数据，以及最后读到了什么。这组包可以确认 SACK 与补发，单凭这几行不能给重传归因到某一个内核定时器。读 `tcpdump` 时也要把关闭连接的 `FIN` 和正文分开：`FIN` 占一个序列号，若确认一起覆盖了 `FIN`，抓包上的确认号会比纯数据边界再多 `1`。[^tcp] [^sack] [^tcpdump]

在 Linux 发送端可用 `ss -nti 'dport = :18081'` 看本地连接信息。这里可以读到 `cubic`、`cwnd:10` 和 `rto:200`，对应拥塞控制算法、以段为单位的拥塞窗口，以及以毫秒显示的 RTO。对照报文上的窗口字段，更容易看清哪项是本地发送决策，哪项来自接收端通告。如果 OpenWrt 只是转发这条连接，应该在真正的 TCP 端点上查看这些套接字参数；路由器可以抓到经过的段，但它自己没有这条 TCP socket。[^ss] [^tcp-info]

## 内核把乱序数据放在哪里

在 Linux 的常规接收路径里，`tcp_data_queue()` 根据序列号决定数据能否顺序交付，缺口之后的数据可以进入乱序队列。补到缺口时，`tcp_ofo_queue()` 尝试把已经接上的乱序数据并入可交付的数据。反过来，发送方收到确认时，`tcp_ack()` 更新累计确认及 SACK 等状态，供后续的传输和恢复决策使用。[^linux-in]

发送侧的 `tcp_write_xmit()` 会检查拥塞窗口的余量，再检查当前段是否落在接收方允许的发送窗口范围内。超时重传可以沿 `tcp_retransmit_timer()` 看；要读基于时间和确认进度的丢失判断，可以接着看 `tcp_rack_mark_lost()`。这些路径解释的是内核怎样整理和发送字节。应用什么时候取走一条完整消息，仍由读端的分帧代码决定。[^linux-send] [^linux-timer] [^linux-recovery]

这里的 ACK 一路推进到了数据末尾，连接仍然可以继续收发。下一篇接着看数据发完以后，两端如何分别关掉自己的发送方向，以及接收方从什么地方读到 EOF。

[^tcp]: [RFC 9293：TCP](https://www.rfc-editor.org/rfc/rfc9293.html)，见数据传输、序列号、确认及窗口管理。
[^tcp-linux]: [Linux `tcp(7)`](https://man7.org/linux/man-pages/man7/tcp.7.html)，见字节流、TCP_NODELAY 与套接字选项。
[^dns-tcp]: [RFC 1035 §4.2.2：TCP 上的 DNS 消息长度前缀](https://www.rfc-editor.org/rfc/rfc1035.html#section-4.2.2)。
[^read]: [Linux `read(2)`](https://man7.org/linux/man-pages/man2/read.2.html)，见短读和 EOF。
[^write]: [Linux `write(2)`](https://man7.org/linux/man-pages/man2/write.2.html)，见短写与返回值。
[^sack]: [RFC 2018：TCP SACK](https://www.rfc-editor.org/rfc/rfc2018.html)，见 SACK 区间及其边界。
[^rto]: [RFC 6298：计算 TCP 重传计时器](https://www.rfc-editor.org/rfc/rfc6298.html)，见 RTT 采样、超时与退避。
[^reno]: [RFC 5681：TCP 拥塞控制](https://www.rfc-editor.org/rfc/rfc5681.html)，见慢启动、拥塞避免、快速重传和快速恢复。
[^scale]: [RFC 7323 §2：TCP Window Scale](https://www.rfc-editor.org/rfc/rfc7323.html#section-2)。
[^rack]: [RFC 8985：RACK-TLP 丢包检测](https://www.rfc-editor.org/rfc/rfc8985.html)。
[^cubic]: [RFC 9438：TCP CUBIC](https://www.rfc-editor.org/rfc/rfc9438.html)。
[^linux-cubic]: [Linux `tcp_cubic.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_cubic.c)，见 `cubictcp_cong_avoid()` 和算法注册。
[^linux-recovery]: [Linux `tcp_recovery.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_recovery.c)，见 `tcp_rack_mark_lost()`。
[^linux-in]: [Linux `tcp_input.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_input.c)，见 `tcp_ack()`、`tcp_data_queue()` 和 `tcp_ofo_queue()`。
[^linux-send]: [Linux `tcp_output.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_output.c)，见 `tcp_write_xmit()` 及两种窗口检查。
[^linux-timer]: [Linux `tcp_timer.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_timer.c)，见 `tcp_retransmit_timer()`。
[^tcp-info]: [Linux `tcp.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp.c)，见 `tcp_get_info()` 输出的 RTO 与拥塞窗口。
[^ss]: [iproute2 `ss(8)`](https://man7.org/linux/man-pages/man8/ss.8.html)，见 `-i` 的输出字段。
[^tcpdump]: [`tcpdump(1)`](https://www.tcpdump.org/manpages/tcpdump.1.html)，见 TCP 序列范围、ACK 和选项显示。
