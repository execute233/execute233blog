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

接着[上一篇](/posts/computer/network/从openwrt到计网三ipv4子网与地址读懂一个ip包/)的例子往下走：电脑 A 的地址是 `192.168.10.23/24`，同网段的电脑 B 是 `192.168.10.80`。要是 A 改去访问另一个网段的 `192.0.2.80`，数据就得先送到 OpenWrt 的 LAN 口（`192.168.10.1`）再往外转。这时候问题来了：发出去的包里，目的地址到底写 `192.0.2.80`，还是写网关 `192.168.10.1`？

答案是两个地址都要用，只是填在不同的层：IPv4 包头里的目的 IP 写死是 `192.0.2.80`，代表「最终要送到谁手里」；外面包着的以太网帧头，目的 MAC 填的是网关 `192.168.10.1` 的 MAC，代表「这一跳先交给谁」。至于电脑怎么知道该去找网关、又怎么把网关的 IP 变成 MAC，全靠路由表和 ARP 打配合。[^forwarding] [^arp]

## 查路由：目标 IP 能匹配哪条前缀

给电脑 A 配好 `192.168.10.23/24`，系统会自动生成一条通往 `192.168.10.0/24` 的直连路由。访问 `192.168.10.80` 时正好命中这一条，A 直接在局域网里找它就行；访问 `192.0.2.80` 时这条直连路由够不着，包就会落到默认路由 `default via 192.168.10.1` 上——这里的 `via`，意思就是「下一跳先交给谁」。[^ip-route] [^forwarding]

路由器里的路由表经常有几条范围重叠的规则。比如 OpenWrt 的同一张路由表里同时躺着下面三条，这三个网关都能从 `wan0` 直接连上：[^forwarding] [^ip-route]

| 目的前缀 | 下一跳 | metric |
| --- | --- | ---: |
| `0.0.0.0/0` | `198.51.100.254` | 10 |
| `192.0.2.0/24` | `198.51.100.2` | 50 |
| `192.0.2.80/32` | `198.51.100.3` | 200 |

现在要发包给 `192.0.2.80`，三条规则其实都算匹配。选哪条？路由表看的是谁写得更精细：**谁的前缀更长，就听谁的。** `/32` 精确指到这一个 IP，最具体，所以哪怕它的 `metric` 高达 `200`，照样赢过 `metric 10` 的默认路由 `0.0.0.0/0`，走 `198.51.100.3`。要是目标换成 `192.0.2.81`，`/32` 对不上了，就落到 `/24` 走 `198.51.100.2`；只有连 `/24` 都对不上的地址（比如 `203.0.113.80`），才轮到 `0.0.0.0/0` 这条兜底的默认路由。只有当两条路由的前缀一样长时，才轮到比谁的 `metric` 数字更小。[^forwarding] [^ip-route]

![三条重叠的路由前缀同时匹配 192.0.2.80，最终选中 /32 的下一跳](./images/openwrt/routing-arp/longest-prefix.svg)

上面的选路是在同一张路由表里比的；如果设备配了策略路由（比如按源 IP 或防火墙标记分表走），得先用 `ip -4 rule show` 看它挑了哪张表。不过日常排查不用对着 `ip route show` 一行行肉眼匹配，直接敲一条 `ip -4 route get <目的 IP>`，内核会直接告诉你「真要发给这个 IP，我会选哪个网口、交给哪个下一跳」——这条命令只是查表，不会真的往外发包。[^ip-route] [^ip-rule]

## ARP：只问当前链路上的下一跳

知道下一跳的 IP 以后，还得换成长 6 字节的 MAC 地址，才能装进以太网帧里发出去——干这活的就是 ARP。如果电脑 A 的缓存里还没有 B 的 MAC，它就会在局域网里发广播喊一嗓子：「谁是 `192.168.10.80`？请把 MAC 告诉 `192.168.10.23`。」这帧外层的目的 MAC 写着广播地址 `ff:ff:ff:ff:ff:ff`，同网段所有设备都会收到，但只有 B 会单播回一条应答，报上自己的 MAC。拿到 MAC 之后，A 就能把攒着的 IPv4 包封装成单播帧发过去了。[^arp]

![电脑 A 广播查询 B 的 MAC，收到 B 的单播应答后发送 IPv4 帧](./images/openwrt/routing-arp/arp-exchange.svg)

换成访问跨网段的 `192.0.2.80` 时，A 查路由得到的下一跳是 `192.168.10.1`，所以 A 在 LAN 里发 ARP 问的是网关 `192.168.10.1` 的 MAC，而不是去问 `192.0.2.80`。ARP 广播只管当前这一段二层局域网，路由器不会把它转到上游去；等包送到 OpenWrt 后，OpenWrt 自己再在出口网段上发一次 ARP，去问它那边的下一跳是谁。也就是说，每一跳都在各自所在的局域网里单独问一次 ARP。[^arp] [^forwarding]

### 把 ARP 请求的 28 个字节拆开

ARP 报文直接塞在以太网帧里，外层帧头的 EtherType 填 `0x0806`；而 ARP 自己里面也有一个协议类型字段填 `0x0800`，意思是「我想查的是 IPv4 地址对应的 MAC」。新手刚开始看抓包很容易把这两个字段看串。把外层 14 字节以太网帧头剥掉，IPv4 用的 ARP 报文一共固定 28 字节：[^arp] [^ethertypes]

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

注意看最后一个字段：因为 A 还不知道 B 的 MAC 是多少，ARP 报文里的「目标 MAC」只能先填成全零 `00:00:00:00:00:00` 占位；而让整个局域网都收到这条请求的广播地址 `ff:ff:ff:ff:ff:ff`，写在**外层的以太网帧头**里。等 B 回应答时，操作码会变成 `00 02`，并把自己的 IP 和 MAC 填进「发送方」那两格发回来。[^arp]

## 过一跳路由器，MAC 和 TTL 怎么变

把抓包里的回显请求摆在一起看就更清楚了（下面先看纯路由转发，不考虑 NAT 改写地址）。跨网段那两行是同一个请求包：第二行抓在路由器入口，第三行抓在出口：[^forwarding] [^linux-ip-forward]

| 在哪段链路上看 | 源 MAC → 目的 MAC | IPv4 源 → 目的 | TTL |
| --- | --- | --- | ---: |
| A 直接发给 B | `…:23` → `…:80` | `192.168.10.23` → `192.168.10.80` | 64 |
| A 发给网关 | `…:23` → `…:01` | `192.168.10.23` → `192.0.2.80` | 64 |
| 路由器转给目标 | `…:11` → `…:81` | `192.168.10.23` → `192.0.2.80` | 63 |

![同一个 IPv4 请求离开 A 并经路由器转发：源和目的 IP 不变，两段链路的源与目的 MAC 不同，TTL 从 64 减到 63](./images/openwrt/routing-arp/per-hop-addresses.svg)

看跨网段这一组：在 A 到路由器这段路上，帧头的 MAC 是从 A（`…:23`）发给网关 LAN 口（`…:01`）；穿过路由器到出口链路上，帧头已经整个换了一套——源 MAC 变成了路由器出口的 `…:11`，目的 MAC 变成了对端的 `…:81`。但拆开里面的 IPv4 首部，源 IP 和目的 IP 自始至终没变过，只有 `TTL` 从 `64` 减成了 `63`，顺带更新了首部校验和。顺便对照第二篇记一笔：如果帧只是在 `br-lan` 网桥的 `lan1` 和 `lan2` 之间二层过路，连 IP 层都不进，MAC 和 TTL 都不会变。[^linux-ip-forward] [^linux-bridge]

## 在 LuCI 里分开看配置和运行状态

点开 LuCI 的「网络 → 路由」，里面的**静态 IPv4 路由**十有八九是空的——别慌，这很正常。因为给 LAN 配完 IP 自动生成的直连路由、WAN 拨号或 DHCP 拿到的默认路由，都不会显示在这张「手工静态配置表」里。想看路由器现在真正生效的全部路由，得去「状态 → 路由」看「活动 IPv4 路由」；同一页下面的「IPv4 邻居」表，则列出了每个出口上当前缓存的「下一跳 IP → MAC」对应关系。[^luci-config] [^luci-status] [^netifd]

![LuCI 的静态 IPv4 路由列表显示尚无任何配置，表格包含接口、目标、网关和跃点数等列](./images/openwrt/routing-arp/luci-static-routes.png)

如果上游有台网关 `198.51.100.2`，它后面挂着 `192.0.2.0/24` 网段，而这台网关就接在 OpenWrt 的 `wan` 口外面，就可以在 `/etc/config/network` 里加一条静态路由把它指过去。顺带一提，LuCI 把 `metric` 翻译成「跃点数」，不少人会误以为它代表要经过几台路由器——其实在路由表里它就是一个纯粹的优先级数字，**数字越小越优先**，跟实际跳数没关系。[^netifd] [^luci-config] [^ip-route]

```text title="/etc/config/network"
config route
	option interface 'wan'           # OpenWrt 逻辑接口
	option target '192.0.2.0/24'      # 路由要覆盖的目标前缀
	option gateway '198.51.100.2'    # 在 WAN 链路上可达的下一跳
	option metric '50'               # 同前缀的普通路由可用它区分优先级
```

习惯敲命令的话，下面三条连起来看最顺手：

```sh title="对照路由表、查表结果和邻居表" frame="terminal" showLineNumbers=false
ip -4 route show                 # 看主表里有哪些生效的路由
ip -4 route get 192.0.2.80       # 读 via、dev；看内核实际选哪条路
ip -4 neigh show                 # 用上一行的 dev 和下一跳 IP 对照 lladdr 与状态
```

### 邻居项过期了，还能不能用

用 `ip -4 neigh show` 查邻居表时，经常会看见一堆标着 `STALE` 的记录，很多人以为「陈旧过期了是不是断网了」，急着去清缓存。其实不用管它：`STALE` 只是说「好久没确认对方还在不在了，但旧的 MAC 还留着」，下次真要发包时，内核会先拿这个旧 MAC 把包发出去，同时悄悄走一遍状态机重新确认。[^ip-neigh] [^linux-neigh]

![Linux 邻居项可从 INCOMPLETE 解析到 REACHABLE，过期后经过 STALE、DELAY 与 PROBE，探测耗尽则进入 FAILED](./images/openwrt/routing-arp/neighbour-states.svg)

| 状态 | 该怎么读 |
| --- | --- |
| `INCOMPLETE` | 正在发 ARP 问，还没拿到 MAC；刚要发出去的包先在队列里等着。 |
| `REACHABLE` | 已经拿到 MAC，而且刚确认过对方活着，直接用就行。 |
| `STALE` | MAC 还在，但有一阵没确认过了；下次发包先拿它发，同时转入确认流程。 |
| `DELAY` / `PROBE` | 刚拿 `STALE` 里的旧 MAC 发了包：先在 `DELAY` 等几秒看上层有没有回音；没动静再切到 `PROBE` 主动发 ARP 单播试探。 |
| `FAILED` | 试探全超时了还是没回音，确认这个邻居连不上，待发队列里的包也会被清掉。 |

排查不通的时候，把 `route get` 和 `neigh show` 串起来看最管用：结果里带 `via` 就去查网关的邻居状态，不带 `via` 就查目标 IP 自己的邻居状态。如果路由明明查得到、网口也对，邻居状态却一再掉进 `FAILED`，说明包连第一跳的网线都没过去——重点查网关 IP 有没有写错、网口或 VLAN 有没有挂对。[^ip-route] [^ip-neigh]

## netifd 装路由，Linux 用路由发包

这条链路其实分成左右两半，左边负责把配置装进内核，右边负责真发包时查表送出去：

- **装入路由（LuCI → `netifd` → 内核）**：在 LuCI 保存静态路由后，`netifd` 会在 `interface-ip.c` 的 `interface_ip_add_route()` 里把前缀、网关和 metric 读进接口路由列表；更新时经 `interface_update_proto_route()` 和 `__interface_update_route()` 算出差异，再由 Linux 后端的 `system_add_route()` 发一条 `RTM_NEWROUTE` Netlink 消息告诉内核（网关放在 `RTA_GATEWAY`，优先级放在 `RTA_PRIORITY`）。所以改完配置最好再敲一眼 `ip route`，确认内核里真的收下了。[^netifd]
- **查表发包（FIB → 邻居表 → 网卡）**：包准备往外发时，`net/ipv4/route.c` 会调用 `fib_lookup()`，进到具体路由表里由 `fib_trie.c` 的 `fib_table_lookup()` 做最长前缀匹配，挑出出口设备和下一跳。等包走到 `ip_output.c` 的 `ip_finish_output2()`，它调用 `ip_neigh_for_gw()` 找到下一跳对应的邻居记录，然后交给 `neigh_output()`。[^linux-route] [^linux-ip-output]

![配置从 LuCI 和 netifd 经 Netlink 进入内核，IPv4 发包另行查 FIB、解析邻居并交付设备](./images/openwrt/routing-arp/linux-route-arp.svg)

- **没 MAC 就先发 ARP**：如果邻居缓存里已经有现成的 MAC，内核直接写上以太网头就发出去了；要是还没解析出来，`neigh_output()` 会转给 `neigh_resolve_output()`，把包先压进待发队列，再由 `arp_solicit()` 广播发 ARP 请求。等 `arp_process()` 收到对方的 ARP 应答、把邻居状态更新成 `REACHABLE`，压在队列里的包才会补上帧头真正发走；要是探测全超时，邻居变成 `FAILED`，队列里的包也就丢了。这正好解释了一个常见现象：**明明 `ip route get` 查得出路由，抓包却只看见 ARP 请求、半天没看见 ICMP 发出来——因为包卡在队列里等 MAC 呢。**[^linux-ip-output] [^linux-arp] [^linux-neigh]

## 用 `route get` 和抓包对照一次

先在发包端分别敲一遍 `ip -4 route get 192.168.10.80` 和 `ip -4 route get 192.0.2.80`。两条走的都是 `eth0`，但第一条没有 `via`（直接找 `.80`），第二条带着 `via 192.168.10.1`（得先问网关）：

```text title="两次路由查询，只保留用于对照的字段" frame="none"
192.168.10.80 dev eth0 src 192.168.10.23
192.0.2.80 via 192.168.10.1 dev eth0 src 192.168.10.23
```

在第一个终端监听 `route get` 给出的那个发包网口（这里是 `eth0`），另一个终端分别发一次 `ping -c 1 <目的 IP>`：[^tcpdump]

```sh title="在选定的以太网设备上看 ARP 和 IPv4 回显" frame="terminal" showLineNumbers=false
# -e 显示以太网头，便于把目的 MAC 和 IPv4 目的地址放在一起看
tcpdump -eni eth0 '(arp or icmp) and (host 192.168.10.80 or host 192.168.10.1 or host 192.0.2.80)'
```

如果之前刚通信过、缓存里已经有 MAC 了，抓包里可能直接跳出 ICMP 而看不到 ARP。想把 ARP 这一步也抓出来，可以用 `ip neigh del <下一跳 IP> dev eth0` 单独删掉那一条缓存再 `ping`。想对比路由器转发前后 MAC 和 TTL 的变化，就在路由器的进出两个网口同时抓包，靠 ICMP 里的 ID 和序号把同一个包对齐就行。[^ip-neigh] [^tcpdump]

想亲眼看看解析失败长什么样，可以随便 `ping` 一个局域网里没人用的空 IP（比如 `192.168.10.250`），同时在另一个终端盯着 `ip -4 neigh show to 192.168.10.250 dev eth0`：发 ARP 请求那几秒状态是 `INCOMPLETE`，等超时没人理就会变成 `FAILED`。到了 `FAILED` 这一步，包其实压根没离开发包机，这和「帧已经发给对方了、但对方没回 `ping`」完全是两回事。[^linux-neigh]

:::note[从 WSL 抓包时先确认看到的是哪一跳]
WSL 2 使用 NAT 网络、Windows 又通过 OpenWrt 出口时，这两跳要分开看：[^wsl]

```text
WSL 虚拟网卡 ──虚拟网络──▶ Windows 侧虚拟网关 ──LAN──▶ OpenWrt
```

在 WSL 里抓包，看到的 ARP 往往只是在问 Windows 侧的虚拟网关；想看 Windows 怎么找 OpenWrt 的 MAC，得在宿主机或路由器 LAN 口上抓。如果你开了 WSL 的镜像网络模式，拓扑又不一样，拿 `ip -4 route get` 看一眼实际的 `via` 和 `dev` 就不会搞混。
:::

到这一步，数据包已经算出了网段、查好了路由、也拿 ARP 换到了下一跳的 MAC，终于能顺着网线发到下一跳了。可真实排查时经常遇到：出站方向的路由和 ARP 全都没毛病，`ping` 过去却还是没回音。这时候到底是谁把包丢了、中途有没有路由器回复「不可达」，就得靠下一篇的 ICMP 来帮忙说话了。[^icmp]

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
[^linux-neigh]: Linux 的 [`neighbour.h`](https://github.com/torvalds/linux/blob/master/include/net/neighbour.h) 与 [`neighbour.c`](https://github.com/torvalds/linux/blob/master/net/core/neighbour.c)，包括 `neigh_output()`、邻居状态、重新探测和待发队列。
[^linux-bridge]: [Linux 内核网桥文档](https://docs.kernel.org/networking/bridge.html)，见 Ethernet Bridging。
[^tcpdump]: [`tcpdump(1)`](https://www.tcpdump.org/manpages/tcpdump.1.html) 与 [`pcap-filter(7)`](https://www.tcpdump.org/manpages/pcap-filter.7.html)。
[^wsl]: [Microsoft 的 WSL 网络文档](https://learn.microsoft.com/windows/wsl/networking)，见 NAT 与镜像网络模式。
[^icmp]: [RFC 792：ICMP 的回显与不可达消息](https://www.rfc-editor.org/rfc/rfc792.html)。
