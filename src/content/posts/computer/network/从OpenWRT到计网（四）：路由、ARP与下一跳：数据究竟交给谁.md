---
title: "从OpenWRT到计网（四）：路由、ARP与下一跳：数据究竟交给谁"
published: 2026-12-05
section: blog
description: "从 OpenWrt 的路由表和邻居表出发，看懂最长前缀匹配、ARP 和逐跳转发，再用抓包对照目的 IP、以太网目的 MAC 与 TTL。"
tags: [OpenWrt, Linux, 计算机网络, IPv4, 路由, ARP]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

接着[上一篇](/posts/computer/network/从openwrt到计网三ipv4子网与地址读懂一个ip包/)的例子：电脑 A 的地址是 `192.168.10.23/24`，同网段的电脑 B 是 `192.168.10.80`。A 要是改去访问另一个网段的 `192.0.2.80`，这一帧就要先送给 OpenWrt 的 LAN 口 `192.168.10.1`。那发出去的包里，到底写 `.80` 还是 `.1`？

两个地址都有用，只是出现在不同地方。IPv4 首部的目的地址还是 `192.0.2.80`。A 会先用 ARP 查询网关 `192.168.10.1` 的 MAC，再把查到的 MAC 填进以太网帧头。要知道 ARP 该问谁，得先看路由表。[^forwarding] [^arp]

## 查路由：目标 IP 能匹配哪条前缀

给 A 配上 `192.168.10.23/24` 后，Linux 通常会有一条通往 `192.168.10.0/24` 的直连路由。`192.168.10.80` 命中它，在对应的以太网上直接找 `.80` 就行。`192.0.2.80` 不在这个前缀里，假如 A 只有直连路由和默认路由，就会命中 `default via 192.168.10.1`。这里的 `via` 指这一跳要交给谁。[^ip-route] [^forwarding]

路由表里也可以有重叠的前缀。比如 OpenWrt 的同一张表已经有这三条路由，两个网关都能通过 `wan0` 直接到达：[^forwarding] [^ip-route]

| 目的前缀 | 下一跳 | metric |
| --- | --- | ---: |
| `0.0.0.0/0` | `198.51.100.254` | 10 |
| `192.0.2.0/24` | `198.51.100.2` | 50 |
| `192.0.2.80/32` | `198.51.100.3` | 200 |

要发给 `192.0.2.80`，三条路由都能匹配，但 `/32` 指的就是这一个地址，最具体，所以选 `198.51.100.3`。换成 `192.0.2.81`，`/32` 就不匹配了，剩下的两条里选 `/24`。要是换成 `203.0.113.80`，才轮到 `/0`。**路由器先比谁的前缀更长，metric 小的默认路由不会盖过 `/32`。** 在同一张表里比较同一目标前缀的普通路由时，较小的 metric 优先。[^forwarding] [^ip-route]

![三条重叠的路由前缀同时匹配 192.0.2.80，最终选中 /32 的下一跳](./images/openwrt/routing-arp/longest-prefix.svg)

这里说的最长前缀匹配是在一张表里做的。Linux 如果配了按来源地址、入接口或标记选表的策略，得先按 `ip -4 rule show` 的顺序看这一查会用哪张表。平时想知道「发给这个地址会走哪里」，直接用 `ip -4 route get <目的 IP>`，比在 `ip route show` 的列表里猜更省事。`route get` 只查询，不发探测包。[^ip-route] [^ip-rule]

## ARP：只问当前链路上的下一跳

冷缓存时，A 要找 B，就发一条 ARP 请求：「谁有 `192.168.10.80`？请告诉 `192.168.10.23`。」这是一帧以太网广播，帧头的目的 MAC 是 `ff:ff:ff:ff:ff:ff`。B 收到请求后，通常单播回复 A，告诉它 `192.168.10.80` 对应的 MAC。此后 A 就能把原本要发的 IPv4 包封进一个单播帧。[^arp]

![电脑 A 广播查询 B 的 MAC，收到 B 的单播应答后发送 IPv4 帧](./images/openwrt/routing-arp/arp-exchange.svg)

目标换成 `192.0.2.80`，A 在 LAN 上问的是 `192.168.10.1`，也就是查路由得到的下一跳。普通三层转发不会把这条 ARP 广播原样传到另一个网段。如果 OpenWrt 出口上的直连路由指向 `192.0.2.80`，OpenWrt 会在自己的出口上另发一条 ARP 请求来找它。两次请求来自不同的设备，问的也不是同一个 IP。[^arp] [^forwarding]

### 把 ARP 请求的 28 个字节拆开

ARP 直接装在以太网帧里，外层 EtherType 是 `0x0806`；里面的协议类型 `0x0800` 表示「要解析的地址是 IPv4」。这两个字段刚开始很容易看串。下面从 ARP 本身的第一个字节读，外层以太网头和尾部填充都不计入这 28 字节。多字节整数按网络字节序读。[^arp] [^ethertypes]

![以太网上的 IPv4 ARP 报文共 28 字节，按顺序排列类型、长度、操作码及双方地址](./images/openwrt/routing-arp/arp-format.svg)

```text title="A 查询 192.168.10.80 的 ARP 请求，按字段分行" frame="none"
00 01 08 00 06 04 00 01
02 00 00 00 00 23 c0 a8 0a 17
00 00 00 00 00 00 c0 a8 0a 50
```

| 字段 | 字节数 | 这一条请求里是什么 |
| --- | ---: | --- |
| 硬件类型（HTYPE） | 2 | `00 01`：以太网 |
| 协议类型（PTYPE） | 2 | `08 00`：IPv4 |
| 硬件地址长度、协议地址长度 | 1 + 1 | `06 04`：MAC 占 6 字节，IPv4 地址占 4 字节 |
| 操作码（OPER） | 2 | `00 01` 是请求，`00 02` 是应答 |
| 发送方 MAC、发送方 IP | 6 + 4 | `02:00:00:00:00:23`、`192.168.10.23` |
| 目标 MAC、目标 IP | 6 + 4 | `00:00:00:00:00:00`、`192.168.10.80` |

这条请求里，A 还不知道目标 MAC，所以 ARP 的目标 MAC 字段填了全零。广播地址 `ff:ff:ff:ff:ff:ff` 则在**外层以太网帧头**里，供二层转发识别。看应答时，先找操作码 `00 02`，再看发送方 IP 和发送方 MAC；B 要告诉 A 的地址就在这两个字段里。[^arp]

## 过一跳路由器，MAC 和 TTL 怎么变

把抓包里的回显请求放在一起看。跨网段那两行是同一个请求：第二行来自路由器入口，第三行来自出口。这条路径没做地址转换。[^forwarding] [^linux-ip-forward]

| 在哪段链路上看 | 源 MAC → 目的 MAC | IPv4 源 → 目的 | TTL |
| --- | --- | --- | ---: |
| A 直接发给 B | `…:23` → `…:80` | `192.168.10.23` → `192.168.10.80` | 64 |
| A 发给网关 | `…:23` → `…:01` | `192.168.10.23` → `192.0.2.80` | 64 |
| 路由器转给目标 | `…:11` → `…:81` | `192.168.10.23` → `192.0.2.80` | 63 |

![同一个 IPv4 请求离开 A 并经路由器转发：源和目的 IP 不变，两段链路的源与目的 MAC 不同，TTL 从 64 减到 63](./images/openwrt/routing-arp/per-hop-addresses.svg)

`…:01` 是网关 LAN 侧的 MAC；到了出口，路由器用自己出口的 `…:11` 作源 MAC，把对端的 `…:81` 作目的 MAC。这时 IPv4 首部里的源和目的地址都没动，但 TTL 减了 `1`，首部校验和也会一起更新。如果在同一个桥上的两个端口抓到原帧进出，桥只做二层转发，不会在这里扣 TTL。[^linux-ip-forward] [^linux-bridge]

## 在 LuCI 里分开看配置和运行状态

LuCI「网络 → 路由」里的**静态 IPv4 路由**显示手工添加的路由。这里是空表很正常：配置接口地址时产生的直连路由、WAN 通过 DHCP 拿到的默认路由，都不需要在这里另填一条。想看已经生效的条目，去「状态 → 路由」查看活动 IPv4 路由。同一页的 IPv4 邻居表则回答「这个出口上的下一跳现在对应哪个 MAC」。[^luci-config] [^luci-status] [^netifd]

![LuCI 的静态 IPv4 路由列表显示尚无任何配置，表格包含接口、目标、网关和跃点数等列](./images/openwrt/routing-arp/luci-static-routes.png)

假设 `192.0.2.0/24` 在上游路由器 `198.51.100.2` 的后面，而这个网关可以从 OpenWrt 的 `wan` 直接到达，就能用下面这段配置加一条静态路由。`wan` 是 OpenWrt 的逻辑接口名，实际设备名由接口状态决定。LuCI 将 `metric` 显示为「跃点数」，在这里它是路由优先级，不会随着经过的路由器个数变化。[^netifd] [^luci-config] [^ip-route]

```text title="/etc/config/network"
config route
	option interface 'wan'           # OpenWrt 逻辑接口
	option target '192.0.2.0/24'      # 路由要覆盖的目标前缀
	option gateway '198.51.100.2'    # 在 WAN 链路上可达的下一跳
	option metric '50'               # 同前缀的普通路由可用它区分优先级
```

```sh title="对照路由表、查表结果和邻居表" frame="terminal" showLineNumbers=false
ip -4 route show                 # 看主表里有哪些生效的路由
ip -4 route get 192.0.2.80       # 读 via、dev；结果取决于当前配置
ip -4 neigh show                 # 用上一行的 dev 和下一跳 IP 对照 lladdr 与状态
```

### 邻居项过期了，还能不能用

`ip neigh` 里看见 `STALE` 不用急着清缓存。这个状态表示内核还有旧的 MAC，只是近期没确认对端可达。真要用它发包时，可以先按已有 MAC 送，再走确认流程。[^ip-neigh] [^linux-neigh]

![Linux 邻居项可从 INCOMPLETE 解析到 REACHABLE，过期后经过 STALE、DELAY 与 PROBE，探测耗尽则进入 FAILED](./images/openwrt/routing-arp/neighbour-states.svg)

| 状态 | 该怎么读 |
| --- | --- |
| `INCOMPLETE` | 正在解析，还没有可用的 MAC。等待解析的包可能先进入有限长度的队列。 |
| `REACHABLE` | 已有 MAC，而且近期确认过可达。 |
| `STALE` | MAC 仍然可用，但可达性需要重新确认。 |
| `DELAY` / `PROBE` | 用到旧条目后先等上层确认；没有确认时才开始主动探测。 |
| `FAILED` | 探测耗尽，没能把这个邻居解析或确认成可用状态。 |

读故障时，先把 `route get` 和 `neigh show` 接起来。有 `via` 就看网关的邻居项；没有 `via` 的直连以太网路由，则看目标自己的邻居项。路由查得到、邻居却反复到 `FAILED`，说明应先查这一跳：接口、VLAN、网关是否真在这一条链路上。反过来，邻居有 MAC，也只说明当前链路这一步有了线索，不能保证后面的路由、回程或应用服务都没问题。[^ip-route] [^ip-neigh]

## netifd 装路由，Linux 用路由发包

LuCI 把静态路由写入 `network` 配置。netifd 在 `interface-ip.c` 的 `interface_ip_add_route()` 里读出前缀、网关和 metric，存入接口的路由列表。更新列表时，`interface_update_proto_route()` 把条目交给 `__interface_update_route()`。如果该条目需要安装，Linux 后端的 `system_add_route()` 就用 `RTM_NEWROUTE` 把它交给内核，其中 `RTA_GATEWAY` 带网关，`RTA_PRIORITY` 带 metric。保存配置之后再看 `ip route`，才能确定这条路由是否已经生效。[^netifd]

发包时可以从 `net/ipv4/route.c` 找到 `fib_lookup()`。FIB 是转发信息库；具体到某张 IPv4 路由表，`fib_trie.c` 的 `fib_table_lookup()` 沿前缀查找匹配项。到了 `ip_output.c` 的 `ip_finish_output2()`，出口已经选好，它才调用 `ip_neigh_for_gw()` 取下一跳的邻居项。[^linux-route] [^linux-ip-output]

![配置从 LuCI 和 netifd 经 Netlink 进入内核，IPv4 发包另行查 FIB、解析邻居并交付设备](./images/openwrt/routing-arp/linux-route-arp.svg)

有可用的 MAC 时，内核可以直接组好二层头并发送。邻居尚未解析时，`neigh_resolve_output()` 会把这次发送交给邻居状态机，由 IPv4 的 `arp_solicit()` 发出探测。`arp_process()` 收到有效应答并更新邻居项后，等待解析的包才能继续发送。探测耗尽则进入 `FAILED`，队列里的包也不会继续等。这就是为什么 `ip route get` 已经有结果，抓包时却可能只看见 ARP 请求。[^linux-ip-output] [^linux-arp] [^linux-neigh]

## 用 `route get` 和抓包对照一次

先在发包端分别执行 `ip -4 route get 192.168.10.80` 和 `ip -4 route get 192.0.2.80`。两条结果都指向 `eth0`，但只有第二条带 `via`，要解析的是网关。

```text title="两次路由查询，只保留用于对照的字段" frame="none"
192.168.10.80 dev eth0 src 192.168.10.23
192.0.2.80 via 192.168.10.1 dev eth0 src 192.168.10.23
```

在第一个终端监听发包端的接口，设备名以 `route get` 显示的 `dev` 为准。另一个终端分别发一次 `ping -c 1 <目的 IP>`。抓取结束后可以按 `Ctrl+C` 停止。[^tcpdump]

```sh title="在选定的以太网设备上看 ARP 和 IPv4 回显" frame="terminal" showLineNumbers=false
# -e 显示以太网头，便于把目的 MAC 和 IPv4 目的地址放在一起看
tcpdump -eni eth0 '(arp or icmp) and (host 192.168.10.80 or host 192.168.10.1 or host 192.0.2.80)'
```

若下一跳的 MAC 已经缓存，直接看到 ICMP 而没看到 ARP 是正常的。可以选一个受控且尚未通信的目标；确实要清缓存时，只删发包端上这一个测试邻居，不必清空整张表。检查跨网段转发时，分别在路由器入、出设备抓同一个请求，用 ICMP 的 ID 和序号对齐两边的记录。[^ip-neigh] [^tcpdump]

想看解析失败，可以在隔离网段里选一个确认未分配的地址，例如 `192.168.10.250`。发包后在另一个终端观察 `ip -4 neigh show to 192.168.10.250 dev eth0`：解析期间能看到 `INCOMPLETE`，探测结束后会变成 `FAILED`。这时连这一跳的以太网目的 MAC 都没拿到，跟「帧已经送出去了，但没有收到 Echo Reply」是两种情况。[^linux-neigh]

:::note[从 WSL 抓包时先确认看到的是哪一跳]
WSL 2 使用 NAT 网络、Windows 又通过 OpenWrt 出口时，这两跳要分开看：[^wsl]

```text
WSL 虚拟网卡 ──虚拟网络──▶ Windows 侧虚拟网关 ──LAN──▶ OpenWrt
```

WSL 里抓到的 ARP 可能只是在问 Windows 侧的虚拟网关。要看 Windows 怎样找到 OpenWrt 的 MAC，得去抓 LAN 上的帧。镜像网络模式的拓扑不同，先用 `ip -4 route get` 看实际的 `via` 和 `dev`。
:::

即使出站方向的 ARP、路由和转发都对上了，`ping` 还是可能没有回包。要分清回显请求有没有到、应答有没有回来，以及途中有没有人明确回复「不可达」，得继续看 ICMP。[^icmp]

[^forwarding]: [RFC 1812，第 5.2 节：IPv4 转发、TTL 与下一跳](https://www.rfc-editor.org/rfc/rfc1812.html#section-5.2)。
[^arp]: [RFC 826：以太网上的地址解析协议](https://www.rfc-editor.org/rfc/rfc826.html)。
[^ethertypes]: [IEEE 802 Numbers：EtherType 登记表](https://www.iana.org/assignments/ieee-802-numbers/ieee-802-numbers.xhtml)。
[^ip-route]: [iproute2 的 `ip-route(8)` 手册](https://man7.org/linux/man-pages/man8/ip-route.8.html)，见 `metric`、`scope` 和 `ip route get`。
[^ip-rule]: [iproute2 的 `ip-rule(8)` 手册](https://man7.org/linux/man-pages/man8/ip-rule.8.html)，说明规则优先级及查表动作。
[^ip-neigh]: [iproute2 的 `ip-neighbour(8)` 手册](https://man7.org/linux/man-pages/man8/ip-neighbour.8.html)。
[^luci-config]: [LuCI 路由配置表单 `network/routes.js`](https://github.com/openwrt/luci/blob/master/modules/luci-mod-network/htdocs/luci-static/resources/view/network/routes.js)。
[^luci-status]: [LuCI 路由状态页面 `status/routes.js`](https://github.com/openwrt/luci/blob/master/modules/luci-mod-status/htdocs/luci-static/resources/view/status/routes.js)。
[^netifd]: OpenWrt netifd 的 [`interface-ip.c`](https://github.com/openwrt/netifd/blob/master/interface-ip.c) 和 [`system-linux.c`](https://github.com/openwrt/netifd/blob/master/system-linux.c)。
[^linux-route]: Linux 的 [`route.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/route.c) 与 [`fib_trie.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/fib_trie.c)。
[^linux-ip-output]: Linux 的 [`ip_output.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_output.c) 与 [`include/net/route.h`](https://github.com/torvalds/linux/blob/master/include/net/route.h)。
[^linux-ip-forward]: Linux 的 [`ip_forward.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_forward.c) 和 [`include/net/ip.h`](https://github.com/torvalds/linux/blob/master/include/net/ip.h)。
[^linux-arp]: Linux 的 [`arp.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/arp.c)，关注 `arp_solicit()`、`arp_process()`。
[^linux-neigh]: Linux 的 [`neighbour.c`](https://github.com/torvalds/linux/blob/master/net/core/neighbour.c)，包括邻居状态、重新探测和待发队列。
[^linux-bridge]: [Linux 内核网桥文档](https://docs.kernel.org/networking/bridge.html)，见 Ethernet Bridging。
[^tcpdump]: [`tcpdump(1)`](https://www.tcpdump.org/manpages/tcpdump.1.html) 与 [`pcap-filter(7)`](https://www.tcpdump.org/manpages/pcap-filter.7.html)。
[^wsl]: [Microsoft 的 WSL 网络文档](https://learn.microsoft.com/windows/wsl/networking)，见 NAT 与镜像网络模式。
[^icmp]: [RFC 792：ICMP 的回显与不可达消息](https://www.rfc-editor.org/rfc/rfc792.html)。
