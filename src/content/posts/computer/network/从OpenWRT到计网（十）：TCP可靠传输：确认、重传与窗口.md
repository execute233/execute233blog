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

[三次握手](/posts/computer/network/从openwrt到计网九tcp报文与三次握手内核怎样建立连接/) 跑完，两边就能收发数据了。写代码时经常碰到一个坑：发送端明明调了两次 `write()`，接收端一次 `read()` 却把两条混在了一起，或者只读到半条。要是半路还丢了一个包，后面先到的数据又去哪了？把「字节流」和序列号理顺了，这些问题就全通了。[^tcp] [^tcp-linux]

## 写了几次，和读了几次没有固定关系

![发送应用写入字节，TCP 分段并传输，接收端按序交付，应用按长度取出消息](./images/openwrt/tcp-reliable/tcp-byte-stream.svg)

TCP 眼里压根没有「一条消息」的概念，它只负责按顺序递送一串字节流。至于哪几个字节才算一条消息，全靠应用自己的协议来划边界。比如我们要发 `cat` 和 `dog`，就在每条前面加一个 4 字节的无符号长度头（网络字节序），拼成 `[长度 3][cat][长度 3][dog]` 一共 14 字节写进连接。发送方完全可以先写前 4 字节，再一口气写完后面 10 字节；接收方只要按顺序拿到全部字节，照着「先读 4 字节长度、再按长度读正文」的规则，一样能干净地拆出 `cat` 和 `dog`。前面讲的 DNS over TCP 也是用 2 字节长度前缀来划分消息的。[^tcp] [^dns-tcp]

下面这段 `read_exact()` 故意写成每次最多只读 2 字节，用来模拟一次 `read()` 只拿到半截数据的情况，逼着循环把它读满——实际写协议虽然不用限制 2 字节，但必须像这样循环读取，同时处理短读、提前遇到 EOF 或不合法的长度。写端的 `write()` 也是一样，一次未必能把数据全部写完，同样得盯着返回的字节数往后推进。[^read] [^write]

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

这也顺便回答了上一篇留下的问题：`write()` 返回成功，只代表本地内核把数据收进了发送缓冲区，不代表包已经发到了对面；就算后来收到了 TCP `ACK`，也只说明对端内核确认收到了这批字节并放在接收缓冲区里，对面程序可能还没调用 `read()`。如果业务上非要确认对方已经处理完（比如扣款或下单成功），必须由应用协议自己回一个确认消息，不能拿 TCP `ACK` 当业务回执。[^tcp] [^write]

## ACK 确认到哪里，SACK 又补充了什么

![接收端先收到 5 到 15 之前的区间，只能累计确认到 1；补齐 1 到 5 之前的缺口后，ACK 推进到 15](./images/openwrt/tcp-reliable/tcp-ack-gap.svg)

接着拿刚才那 14 字节来看乱序和确认。用抓包工具显示的相对序列号（`SYN` 为 `0`）来表示，第一段 4 字节是 `seq 1:5`（左闭右开，不含右端的 `5`），第二段 10 字节是 `seq 5:15`。如果第一段半路丢了、第二段先到，接收端会把 `[5,15)` 先暂存下来，但回过去的 `ACK` 依然死死停在 `1`——因为累计确认只认从头到当前「连续不缺」的位置。只要 `[1,5)` 还缺着，应用层就读不到后面已经到达的 `[5,15)`。[^tcp] [^sack]

如果握手时两边开启了 SACK，接收端在回 `ACK 1` 的同时，还能在选项里附带一条 `SACK [5,15)`，告诉发送端「后半段 `5` 到 `15` 我已经收到了，你只需要补前面缺的 4 个字节」。等重传的 `[1,5)` 终于抵达、缺口一补齐，累计确认号就会一下子越过先前乱序攒着的数据跳到 `ACK 15`，接收端也终于能把全部 14 字节按顺序交给应用去读。[^tcp] [^sack]

## 缺的字节在什么时候重发

发送端发现数据没确认，主要靠两套机制触发重传。第一种是兜底的重传超时（RTO）：发出去的数据在等确认时开着倒计时，超时时间根据往返延迟（RTT）和它的波动算出来；真等到计时器到期还没推进确认，就判定丢包重发，并把下一次的超时时间翻倍拉长（退避）。计算 RTT 时还会避开重传过的报文，因为同一份数据发了两次，回来的 `ACK` 分不清究竟是在确认哪一次。[^rto]

要是后面的段已经先到了、带回了重复 `ACK` 或 SACK，发送方就不用傻等超时。教科书里的经典做法是「收到三个重复 `ACK` 就触发快速重传」，加上 SACK 后就更直接，照着报出来的缺口补发即可。现代 Linux 内核还启用了基于时间的 RACK 算法：只要排在后面的包已经被确认，前面早发出去却迟迟没确认的包，过了时间窗口就会直接被判定丢失并触发重传，不必硬等凑齐三个重复 `ACK`。[^reno] [^sack] [^rack] [^linux-recovery]

## 一次能发多少：接收窗口和拥塞窗口

![发送端同时受接收窗口和拥塞窗口约束，仍要扣除已在途的数据](./images/openwrt/tcp-reliable/tcp-send-windows.svg)

接收窗口 `rwnd` 管的是「接收方消化得了多少」。报文首部里的 `Window` 字段写着对方接收缓冲区还剩多少空位（抓包时记得乘上握手协商的 Window Scale 倍数）。如果接收端程序读得太慢导致缓冲区堆满，它通告回来的 `rwnd` 就会不断缩小甚至跌成 `0`，让发送方先停手；之后发送端会定期发零窗口探测包，等对面腾出空间、重新把窗口打开再接着发。[^tcp] [^scale]

拥塞窗口 `cwnd` 管的则是「中间这条网络链路还能扛住多少」。它由发送端自己根据丢包和延迟动态估算，不会写进 TCP 首部发给对面。发送端手里真正能往外塞的新数据预算，粗略来算就是 `min(rwnd, cwnd) - 已发出但未确认的数据`。所以发现传输跑不快时，得先分清是接收方消费太慢压扁了 `rwnd`，还是路上发生拥塞压低了 `cwnd`。[^reno] [^linux-send]

`cwnd` 怎么动态调整？刚连上时，TCP 从一个较小的窗口起步，在慢启动阶段每收到确认就快速拉升（理想情况下每个往返翻一倍），跨过阈值后切入稳步试探的拥塞避免阶段；一旦丢包或超时，窗口就得收缩降速。现在的 Linux 默认常用 CUBIC 算法，它在拥塞避免阶段按「距离上次拥塞过去了多久」画一条三次曲线去逼近带宽上限，比早期线性慢爬的 Reno 更适合高带宽网络。[^reno] [^cubic] [^linux-cubic]

## 少了第一段，还能读出 cat 和 dog 吗

把这套机制放到隔离的虚拟网卡里实测一下：发送端打开 `TCP_NODELAY`（关掉合并小包的 Nagle 算法，让两次 `write()` 分别发包），先写 4 字节长度，再写剩下的 10 字节；接收端继续用前面每次最多读 2 字节的写法。不管是正常传输，还是故意丢掉第一段数据，服务端最后照样能按顺序拆出 `cat` 和 `dog`。[^tcp-linux]

下面只摘出丢包重传那几行抓包，序列号采用相对值：

| 接收端看到的方向 | 摘录 | 说明 |
| --- | --- | --- |
| 客户端 → 服务端 | `seq 5:15`，`length 10` | 第一段丢了，后面的 10 字节先到了。 |
| 服务端 → 客户端 | `ack 1`，`sack 1 {5:15}` | 连续位置没动，SACK 报出了已经收到的区间。 |
| 客户端 → 服务端 | `seq 1:5`，`length 4` | 缺掉的 4 个字节被重传补上。 |
| 服务端 → 客户端 | `ack 15` | 缺口补齐，接收侧终于能按顺序交付全部 14 字节。 |

这四行抓包把「乱序留存、SACK 报缺口、补发重传、累计确认跳进」串得很清楚。顺便留意看 `tcpdump` 时的一个小细节：结尾断连的 `FIN` 也要占 1 个序列号，要是 `ACK` 把 `FIN` 一并确认了，抓包上的确认号会比纯数据边界再多 `1`。[^tcp] [^sack] [^tcpdump]

想直接在机器上看发送端参数，可以在 Linux 发送端跑 `ss -nti 'dport = :18081'`，输出里能看到 `cubic`、`cwnd:10`（单位是报文段数）和 `rto:200`（毫秒）。把它和抓包里对端报过来的 `win` 字段对照着看，就能一眼分辨是本地 `cwnd` 没放开，还是对端 `rwnd` 卡住了。如果是电脑穿过 OpenWrt 路由器连外网，`ss -nti` 要去客户端或服务端自己身上查——路由器只管转发数据包，本机里没有这条连接的 TCP socket。[^ss] [^tcp-info]

## 内核把乱序数据放在哪里

对照到 Linux 内核源码里，接收路径上的 `tcp_data_queue()` 会检查每个段的序列号：按序到达的直接放进接收队列等应用读取，前面还缺一段的就先放进乱序队列；等缺口补齐，再由 `tcp_ofo_queue()` 把接上的乱序数据一并移交出来。反过来发送方收到确认后，交给 `tcp_ack()` 更新累计确认和 SACK 状态，清理已经确认的数据。[^linux-in]

往外发包时，`tcp_write_xmit()` 会依次核对本地 `cwnd` 余量以及对端 `rwnd` 允许的范围，算准不超额才真正发送。至于丢包恢复，超时重传走的是 `tcp_retransmit_timer()`，而 RACK 按时间和确认进度判定丢失则写在 `tcp_rack_mark_lost()` 里。[^linux-send] [^linux-timer] [^linux-recovery]

到这里，连接里的字节已经全部确认送达，但连接本身还开着。下一篇我们接着看数据传完以后，两端怎样各自关掉自己的发送方向，以及读端里的 `EOF` 究竟是从哪冒出来的。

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
