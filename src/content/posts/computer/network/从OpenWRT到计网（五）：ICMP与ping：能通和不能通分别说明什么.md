---
title: "从OpenWRT到计网（五）：ICMP与ping：能通和不能通分别说明什么"
published: 2026-12-06
section: blog
description: "拆开一对 ICMP Echo 报文，看懂不可达、超时和 traceroute，再对照 OpenWrt 的诊断工具，分清地址有回应、端口能连接和服务可用。"
tags: [OpenWrt, Linux, 计算机网络, IPv4, ICMP, ping]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

电脑能 `ping` 到一台服务器，浏览器却打不开它的网页。也会遇到相反的情况：网页加载正常，`ping` 一直等不到应答。`ping` 等的是 ICMP 回显应答，浏览器则要等服务器上的 HTTP 服务返回内容。

[上一篇](/posts/computer/network/从openwrt到计网四路由arp与下一跳数据究竟交给谁/)讲到，路由表选出口和下一跳，ARP 帮 IPv4 找到这一步该用的 MAC。包送出去了，发包方怎么知道它到哪儿了？把 `ping` 当作一组问答来看，就容易分清三种结果：目标回了话，中途有设备报了错，或者发包方什么都没等到。

## ping 发出去的是什么

以 IPv4 为例，`ping` 发的是 ICMP Echo Request（回显请求）。IPv4 首部的 `Protocol` 填 `1`，后面直接跟 ICMP 报文，这里没有 TCP 或 UDP 首部，也没有端口。收到 Echo Request 的主机可以回一条 Echo Reply（回显应答），它是一个新的 IPv4 包，也要查路由才能发回去。[^icmp]

![ICMP Echo 报文的 Type、Code、校验和、标识符、序号与数据](./images/openwrt/icmp-ping/icmp-echo-format.svg)

| 字段 | 长度 | 在 Echo 报文里的作用 |
| --- | --- | --- |
| Type | 1 字节 | `8` 是请求，`0` 是应答。 |
| Code | 1 字节 | 再细分类型；请求和应答都填 `0`。 |
| Checksum | 2 字节 | 校验整条 ICMP 消息，包括数据；计算时把校验和字段视为 `0`，不包含外层 IPv4 首部。 |
| Identifier | 2 字节 | 帮发包方区分自己的请求和应答。它不一定等于进程 ID。 |
| Sequence Number | 2 字节 | 区分同一组探测里的各次请求，终端通常显示成 `icmp_seq`。 |
| Data | 可变 | 目标将收到的数据原样带回应答。实现可以在其中放发送时刻，也可以填充其他内容。 |

`Type`、`Code`、`Checksum` 是公共字段。紧跟它们的 4 字节怎么解释，要看 `Type`。对 Echo 请求和应答，这 4 字节分成 Identifier 和 Sequence Number，各占 16 位。按协议读多字节字段时，高位字节在前。[^icmp]

![电脑 A 发出 Echo Request，目标 B 回送带相同 Identifier 和 Sequence Number 的 Echo Reply](./images/openwrt/icmp-ping/icmp-echo-exchange.svg)

假设 A 发出 `ID=42, Seq=1`，B 回应时保留这两个字段和数据，把 `Type` 改成 `0`，重新计算校验和。A 收到应答后就能把它跟发出去的探测配上。`time=` 是发出请求到收到应答的往返耗时（RTT），不能从中拆出单程耗时。`ttl=` 则是**应答抵达时**外层 IPv4 首部里的值。应答有自己的初始 TTL 和返回路径，所以不能用它单独数出请求经过几跳。[^icmp] [^routers] [^busybox]

## 不可达和超时是两种结果

如果某台设备知道自己为什么交不出一个包，它有时会向原发送方报告错误。比如路由器找不到去目的网络的路由，或者目标主机收到了一个没有进程接收的 UDP 数据报。两种情况都可能回 `Destination Unreachable`，但给出的 `Code` 不同。[^icmp] [^routers]

| IPv4 ICMP 报文 | Type / Code | 收到它时先看什么 |
| --- | --- | --- |
| Network Unreachable | `3 / 0` | 看谁发来的，再查那台设备去目标网络的路由。 |
| Host Unreachable | `3 / 1` | 看报告方能否交付给主机，比如到直连目标的 ARP 是否成功。 |
| Port Unreachable | `3 / 3` | 常见于 UDP 已到达目标，却没有匹配的端口；过滤规则也可能主动给出这个错误。 |
| Fragmentation Needed | `3 / 4` | 下一段链路放不下这个 IPv4 包，同时原包禁止分片（`DF=1`）。小包能过时仍可能遇到它。 |
| Time Exceeded | `11 / 0` | 路由器转发时发现探测包的 TTL 不够，把它丢掉并回报原因。 |

读到 `From ... Destination Host Unreachable` 时，`From` 比错误文字更值得先看。报告可能来自本机，也可能来自一台路由器。比如包要经过网关，本机却没能解析出网关的 MAC，就可能由本机报错；这时远端主机甚至没有见到请求。某些错误也会直接通过 socket 返回，表现为命令的发送错误，不一定会在网线上看到一条 ICMP。[^routers] [^linux-ping]

而 `Request timed out` 或只有发送和丢包统计，说明等待期间没有得到这次探测的有效应答。请求可能没出去，可能被途中设备丢弃，也可能已经到了目标，但目标没回，或者应答没能回来。**单凭一次超时，无法知道是哪一段出了问题。** ICMP 差错本身也可能被过滤或限速，协议还有一些不应发送差错的情况，例如不再用 ICMP 差错回答另一条 ICMP 差错。[^icmp] [^routers]

## traceroute 怎么让中途的路由器说话

路由器转发 IPv4 包时会减少 TTL。把首个探测的 TTL 设为 `1`，第一台需要转发它的路由器就无法再把它送出去。路由器可以向发包方回一个 `Time Exceeded`（`Type 11 / Code 0`）。再发一个 TTL 为 `2` 的探测，就有机会收到第二台路由器的报告。`traceroute` 一轮轮增加初始 TTL，直到探测抵达目标或达到上限。[^routers] [^traceroute]

![TTL 耗尽后，路由器发送独立的 ICMP Time Exceeded，并引用原探测包的一部分](./images/openwrt/icmp-ping/icmp-time-exceeded.svg)

这里有两份 IPv4 首部。外层首部把错误报告送回发包方，其源地址是报告这件事的路由器地址。ICMP 里面引用的是原探测的 IPv4 首部和后面的一段内容，最基本的格式包括原负载开头的 8 字节。对于 UDP 探测，这段内容里就有源端口和目的端口，`traceroute` 可以用它们找出刚才哪次探测触发了错误。引用还可能更长，不能按固定偏移去读内层的端口，要先看被引用的 IPv4 首部长度。[^icmp] [^routers] [^traceroute]

怎么知道已经到终点？以 BusyBox 的 IPv4 `traceroute` 为例，默认发送 UDP 探测，目的端口通常没有进程监听，终点返回 `Port Unreachable`，工具据此认出已经到了目标。改用 `-I` 时，发的是 ICMP Echo Request，终点的信号就变成 Echo Reply。正因为探测方法不同，同一个目标在 `ping` 和 `traceroute` 里可能表现不同。[^traceroute]

某一跳显示 `*`，只表示那次探测没有收到能匹配的回复。要是更大的 TTL 还能得到后面几跳的回应，就不能把这颗 `*` 当成「在这一跳断了」。中间设备可以转发经过它的包，同时限制自己发送 ICMP 差错。各跳显示的耗时也是从发包方到报告方的往返耗时，两行相减不能直接算出某段链路的时延。[^routers] [^traceroute]

## 在 OpenWrt 上看，谁发出的探测

打开 LuCI 的「网络 → 网络诊断」，可以看到 Ping、Traceroute 和 NSLookup。Ping 问目标地址有没有回显应答，Traceroute 查探测途中有哪些设备回应，NSLookup 查询名称解析。后端在路由器上执行相应的命令，并把输出送回页面。浏览器只是操作入口。[^luci]

![LuCI 网络诊断页上的 IPv4 Ping、IPv4 Traceroute 和 NSLookup](./images/openwrt/icmp-ping/luci-network-diagnostics.webp)

假如远端 B 位于 OpenWrt 的另一侧，从 LuCI 探测 B，试的是「OpenWrt → B」；电脑 A 自己探测 B，试的是「A → OpenWrt → B」。路由器发包成功时，电脑那条路径还得单独确认。两种探测可能使用不同的源地址，也会经过不同的防火墙处理分支。[^luci] [^firewall]

![电脑到远端的包经过路由器转发，LuCI 的包直接从 OpenWrt 发出](./images/openwrt/icmp-ping/icmp-probe-origins.svg)

OpenWrt 的防火墙里，来自某个区域、发给路由器本机的包，与经过路由器去另一个区域的包，也要分开看。以默认规则里的 `Allow-Ping` 为例，`src` 是 `wan`，匹配 IPv4 的 `echo-request`，动作是 `ACCEPT`，没有配置 `dest`。它处理的是来自 WAN、**目的地为路由器本机**的 Echo 请求，不能拿它来判断 WAN 到 LAN 的转发，更不能据此判断某个 TCP 端口能不能连。查看规则时，把来源区域、目的地是否为本机、地址族和 ICMP 类型一起对上。[^firewall] [^default-firewall]

## 从 ping 命令走到 Linux 内核

### 用户态怎样交出 Echo Request

可以先用 `command -v ping` 找到命令，再用 `readlink -f "$(command -v ping)"` 看它是否指向 `/bin/busybox`。在 BusyBox 的实现里，IPv4 `ping` 创建 `SOCK_RAW`、协议为 `IPPROTO_ICMP` 的 socket，准备 Echo 首部和数据，用 `sendto()` 发出。收到数据后按 IPv4 首部长度找到 ICMP 首部，再检查类型和标识符。Linux 上的 iputils 则可以优先用 `SOCK_DGRAM` 的 ICMP socket，必要时改用 raw socket。这里的 `SOCK_DGRAM` 指 socket 接口类型；协议仍是 `IPPROTO_ICMP`，不会变成 UDP。[^busybox] [^iputils]

### Echo Request 到达本机后谁回答

如果 IPv4 路由判定目的地址就在本机，包会走本地交付。`IPPROTO_ICMP` 对应的 `icmp_rcv()` 校验 ICMP 消息、检查首部是否够长，再识别类型。普通 Echo Request 进入 `icmp_echo()`；若内核设置了 `icmp_echo_ignore_all`，就不生成应答。否则它保留标识符、序号和数据，改成 Echo Reply，再交给 `icmp_reply()` 走回复的路由。服务器不需要专门运行一个用户态程序接收 Echo 请求，也能回应 `ping`。[^linux-input] [^linux-icmp]

对使用 ICMP 数据报 socket 的 `ping`，内核会通过 `ping_rcv()` 按标识符等条件找到匹配的 socket，把应答交回去；BusyBox 的 raw socket 路径则在用户态完成相应的匹配。下面只保留几个便于顺藤摸瓜的入口：[^linux-input] [^linux-icmp] [^linux-ping] [^busybox]

```text
目标地址在本机
  ip_local_deliver()
  └─ icmp_rcv()
     ├─ Echo Request → icmp_echo() → icmp_reply()
     └─ Echo Reply   → ping_rcv() → ICMP 数据报 socket

目标地址在别处，需要转发
  ip_forward()
  ├─ TTL <= 1 → 尝试发送 ICMP Time Exceeded，丢弃原包
  └─ TTL 足够 → 减少 TTL，继续走转发路径
```

`ip_forward()` 在扣减 TTL 之前先检查 `ttl <= 1`。走到这一支时，它调用 `icmp_send()`，用 `ICMP_TIME_EXCEEDED` 和 `ICMP_EXC_TTL` 报告转发超限。这里说的是**需要转发的包**。如果一个 `TTL=1` 的请求本来就是发给这一跳的路由器自己，路由器可以正常接收它，不会因为 TTL 等于 `1` 就走转发报错。[^linux-forward] [^routers]

## 从回环地址查到应用服务

可以从电脑分别探测回环、本机地址、网关和一个自己能控制的远端地址。换到 OpenWrt，再探测同一个远端地址。尽量先用数字地址，这样名称解析失败不会混进连通性判断。下面的示例地址来自独立的测试网，照着操作时把变量替换为自己的地址。[^ip-route]

```sh
local_addr=192.0.2.23
gateway=192.0.2.1
target=198.51.100.80

# 回环和自己的地址都由本机处理，不需要把包送上网线。
ping -c 1 127.0.0.1
ping -c 1 "$local_addr"

# 网关和远端分别探测；先用路由查询确认预计的出口和下一跳。
ip route get "$target"
ping -c 2 -W 1 "$gateway"
ping -c 2 -W 1 "$target"

# 让往远端的探测在第一台转发路由器耗尽 TTL。
ping -c 1 -W 1 -t 1 "$target"
```

在 Linux 上，即使网线断了，只要 `lo` 和回环配置正常，`127.0.0.1` 仍然可以回应。已经配置在本机的普通 IPv4 地址也可以被本机路由直接交付。能 `ping` 通自己的地址，只说明这一条本地路径成立，不能据此判断同一局域网的其他设备能不能访问这台机器。[^ip-route] [^loopback]

电脑与目标之间只有一台转发路由器时，在电脑的出口抓包，可以把普通 `ping` 和 `TTL=1` 的探测放在一起看。下面只摘出 IPv4 和 ICMP 的相关字段：

```text
# 普通探测：应答保留了请求的 ID 和序号。
192.0.2.23 > 198.51.100.80  ttl=64  type=8  code=0  id=1968  seq=1
198.51.100.80 > 192.0.2.23  ttl=63  type=0  code=0  id=1968  seq=1

# TTL=1 的探测：网关另发一个包，里面引用原来的请求。
192.0.2.1 > 192.0.2.23      ttl=64  type=11 code=0
  引用：192.0.2.23 > 198.51.100.80  ttl=1  type=8
```

第三行外面的 `ttl=64` 属于网关新发的差错包，里面的 `ttl=1` 才是被引用的探测。命令行会把这条差错显示为来自网关的 `Time to live exceeded`。等目标停止回答 Echo 请求时，就没有这条来自网关的消息了，只有未收到应答的统计。

| 从哪里发起，测什么 | 观察到的结果 |
| --- | --- |
| 电脑探测回环、本机地址、网关 | 都收到 Echo Reply。 |
| 路由器和电脑分别探测目标 | 都收到 Echo Reply，但走的是两条不同的路径。 |
| 电脑用 `TTL=1` 探测目标 | 网关返回 `Time to live exceeded`。 |
| 目标未开启测试端口，电脑请求 HTTP | 同一地址的 `ping` 正常，HTTP 连接失败。 |
| 目标开启测试端口，并停止回答 Echo 请求 | `ping` 没有应答，HTTP 返回正文 `ok`。 |

有条件查看两端时，可以在客户端和目标分别抓包。客户端看到请求发出、目标却没有收到，就往请求方向查；目标收到了请求还发了应答，客户端却没收到，就往返回方向查。如果目标上根本没见到应答发出，先看目标收到的包和本机的 ICMP 设置。接口也要选对：比如目标是回环地址，就该看 `lo`，去物理接口上抓不到是正常的。[^linux-icmp] [^tcpdump]

```sh
# 替换接口名。在客户端观察 ICMP 请求、应答和差错，最多抓 8 个包。
tcpdump -ni eth0 -vv -c 8 icmp

# 在提供服务的 Linux 主机上，确认谁在监听，以及绑定到哪个地址。
ss -lntp 'sport = :18080'

# 回到客户端，直接请求测试服务，不经代理。用 GET 验证响应正文。
curl --noproxy '*' --connect-timeout 2 -fsS "http://$target:18080/"
```

如果 `ss` 只显示 `127.0.0.1:18080`，从服务主机上访问这个回环地址可以成功，别的机器却不能用它的局域网地址连到同一个监听。反过来，`ss` 显示对外监听，也还需要从客户端确认路径和防火墙是否允许连接。要排查网页，就继续验证实际用到的域名和 URL：连上 TCP 端口之后，还可能卡在 TLS，或者已经拿到 HTTP 响应但状态码或正文不对。[^ss] [^curl]

走到这里，`ping` 有了一个合适的位置：它回答的是「这次 IPv4 回显有没有收到应答」。要把一个收到的包准确交给某个应用，还得知道它走什么传输协议、用哪个端口、对应哪个 socket。下一篇从 UDP 讲起。

[^icmp]: [RFC 792：ICMPv4 的 Echo、Destination Unreachable 和 Time Exceeded](https://www.rfc-editor.org/rfc/rfc792.html)。
[^routers]: [RFC 1812：IPv4 路由器要求](https://www.rfc-editor.org/rfc/rfc1812.html)，见 4.3.2.3 至 4.3.2.8、4.3.3 与 5.3.1。
[^traceroute]: [BusyBox 的 `networking/traceroute.c`](https://github.com/mirror/busybox/blob/master/networking/traceroute.c)，见 `common_traceroute_main()` 与 `packet_ok()`。
[^luci]: [LuCI 的网络诊断页面 `diagnostics.js`](https://github.com/openwrt/luci/blob/master/modules/luci-mod-network/htdocs/luci-static/resources/view/network/diagnostics.js)，见 `handlePing()`、`handleTraceroute()` 与 `handleCommand()`。
[^firewall]: [OpenWrt 防火墙配置文档](https://openwrt.org/docs/guide-user/firewall/firewall_configuration)，见区域和通信规则。
[^default-firewall]: [OpenWrt 默认防火墙配置中的 `Allow-Ping`](https://github.com/openwrt/firewall4/blob/master/root/etc/config/firewall)。
[^busybox]: [BusyBox 的 `networking/ping.c`](https://github.com/mirror/busybox/blob/master/networking/ping.c)，见 `create_icmp_socket()`、`sendping4()` 与 `unpack4()`。
[^iputils]: [iputils 的 `ping/ping.c`](https://github.com/iputils/iputils/blob/master/ping/ping.c)，见 `create_socket()`。
[^linux-input]: Linux 的 [`ip_input.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_input.c) 和 [`af_inet.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/af_inet.c)，见 IPv4 本机交付和 ICMP 协议注册。
[^linux-icmp]: [Linux 的 `net/ipv4/icmp.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/icmp.c)，见 `icmp_rcv()`、`icmp_echo()`、`icmp_reply()` 与 `__icmp_send()`。
[^linux-ping]: [Linux 的 `net/ipv4/ping.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ping.c)，见 `ping_v4_sendmsg()`、`ping_err()` 与 `ping_rcv()`。
[^linux-forward]: [Linux 的 `net/ipv4/ip_forward.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_forward.c)，见 `ip_forward()` 与 `too_many_hops`。
[^ip-route]: [iproute2 的 `ip-route(8)` 手册](https://git.kernel.org/pub/scm/network/iproute2/iproute2.git/tree/man/man8/ip-route.8)，见 `local` 路由类型和 `ip route get`。
[^loopback]: [RFC 1122：互联网主机要求](https://www.rfc-editor.org/rfc/rfc1122.html#section-3.2.1.3)，见 IPv4 回环地址。
[^tcpdump]: [`tcpdump(1)`](https://www.tcpdump.org/manpages/tcpdump.1.html) 与 [`pcap-filter(7)`](https://www.tcpdump.org/manpages/pcap-filter.7.html)。
[^ss]: [iproute2 的 `ss(8)` 手册](https://git.kernel.org/pub/scm/network/iproute2/iproute2.git/tree/man/man8/ss.8)，见 `--listening` 和 `--processes`。
[^curl]: [curl 命令手册](https://curl.se/docs/manpage.html)，见 `--noproxy`、`--connect-timeout`、`--fail`。
