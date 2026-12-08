---
title: "从OpenWRT到计网（二十三）：IPv6、NDP与自动配置"
published: 2026-12-07
section: learning
description: "跟着一份路由通告，看主机怎样生成 IPv6 地址、找到默认路由器和 DNS，再用抓包和 Linux 状态表核对每一步。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, IPv6, NDP, SLAAC]
category: "计算机网络"
draft: false
lang: "zh-CN"
series:
  id: "openwrt-network"
  order: 23
  title: "IPv6、NDP与自动配置"
---

## 先认地址，再看 IPv6 首部

IPv6 地址有 `128 bits`，写成八组十六进制数。每组开头的 `0` 可以省掉，连续的一段全零可以压成一次 `::`——比如 `2001:0db8:0023:0000:0000:0000:0000:0002` 写成 `2001:db8:23::2`，`/64` 表示开头 `64 bits` 是网络前缀。下面涉及全局单播地址的例子，都拿文档专用前缀 `2001:db8::/32` 来写。[^address] [^example]

| 地址或范围 | 在链路上的用法 |
| --- | --- |
| `fe80::/10` | 链路本地地址。路由器不会把这种包转到别的网段；就算没收到 RA，网卡起来也会自己配好。 |
| `fc00::/7` | ULA（唯一本地地址），本地生成的以 `fd` 开头，能在内网跨网段路由，不上公网。[^ula] |
| `2001:db8:23::2` | 文档示例里的全局单播地址。真正拿到公网地址后，还得配好上游路由和防火墙放行才能出公网。 |
| `ff00::/8` | 组播。IPv6 取消了广播，NDP 靠链路范围的所有节点、所有路由器和被请求节点等组播组干活。 |
| `::`、`::1` | `::` 是未指定地址，发 DAD 冲突探测时当源地址用；`::1` 是本机回环。 |

链路本地地址必须配着网口一起看。路由器两边完全可以各自都有一个 `fe80::1`；平时看到的 `fe80::1%eth0` 里那个 `%eth0` 只是本机用来挑网口的标注，不会写进线上的 IPv6 包头。默认路由也因此得写成 `default via fe80::1 dev eth0`——光给一个 `fe80::1`，系统根本不知道该往哪个口发。[^address] [^zone] [^nd]

IPv6 基本首部固定 `40 bytes`，源和目的地址各占 `16 bytes`。`Payload Length` 算的是基本首部之后的所有长度，把扩展首部和上层数据都包进去。`Next Header` 可能直接指 ICMPv6、TCP 或 UDP，也可能先指扩展首部，再一环环往下找。路由器每转一跳就把 `Hop Limit` 减 1；IPv6 路由器不再替路过的包做分片，真太大只能由发包端自己拆。[^ipv6]

![IPv6 固定首部的字段、源和目的地址，以及其后的可选扩展首部与上层数据](./images/openwrt/ipv6-ndp/ipv6-header.svg)

没有扩展首部时，包头里的 `Next Header = 58` 直接指向 ICMPv6。Ping 用的 Echo Request / Reply 只是 ICMPv6 的其中一种；通知发端减包大小的 Packet Too Big，还有帮主机找网关、问邻居 MAC 的 NDP，全走 ICMPv6。所以配防火墙千万别把 ICMPv6 一刀切全拦了，拦掉它连邻居发现和网关一起断。[^ipv6] [^icmp] [^nd]

## NDP：先决定下一跳，再找它的 MAC

IPv4 发包前靠 ARP 问下一跳的 MAC，IPv6 把这套活并进了邻居发现协议 NDP（Neighbor Discovery Protocol），同时还兼着找路由器、通告前缀和检查邻居死活。下面五类消息的 ICMPv6 Code 都是 `0`。而且 NDP 卡了一条硬规矩：IPv6 首部的 Hop Limit 必须是 `255`——包只要穿过路由器转发一次（跳数减到 `254` 以下），收端就会直接拒收，顺手把外网伪造的 NDP 挡掉。[^nd]

| Type | 消息 | 何时会看到 |
| --- | --- | --- |
| 133 | RS（Router Solicitation） | 主机刚连上网主动喊路由器，发往所有路由器组播 `ff02::2`。 |
| 134 | RA（Router Advertisement） | 路由器定期广播通告，或者回复 RS，群发往 `ff02::1`；源地址是路由器在这条链路上的链路本地地址。 |
| 135 | NS（Neighbor Solicitation） | 主机问下一跳 MAC、探邻居还活着没，或者发包测自己刚算出的地址有没有冲突。 |
| 136 | NA（Neighbor Advertisement） | 邻居回答 NS，或者在自己换了 MAC 时主动喊一嗓子。 |
| 137 | Redirect | 第一跳路由器告诉主机：去某个目的地改走同链路另一台网关更近，或者它其实就在本链路上。 |

发包前先查路由：目的地址就在本链路上，直接找它的 MAC；要跨网段，就去找路由表里下一跳的 MAC。比如配着 `default via fe80::1 dev eth0` 时，上公网就得先找 `fe80::1` 的 MAC。做法是往目标的**被请求节点组播地址**发 NS：把目标地址最后 `24 bits` 拼在 `ff02::1:ff00:0/104` 后面，`fe80::1` 算出来就是 `ff02::1:ff00:1`，报文里的 Target Address 则老老实实写完整的 `fe80::1`。因为尾号一样的地址会挤进同一个组播组，收到 NS 的机器还得核对 Target Address 是不是自己。[^address] [^nd] [^onlink]

## 一份 RA 可以留下四种状态

主机插上网线或连上 Wi-Fi 后，既可以发一帧 RS 催路由器回 RA，也可以干等路由器定期群发。下面用 OpenWrt 从 `fe80::1` 发出一份带着 `2001:db8:23::/64` 前缀和 DNS 的 RA 来举例。注意主机拿到后是拆开一项项各自记账、各自算有效期的，并不是打包成一份“同时生效、同时过期”的租约。[^nd] [^slaac] [^rdnss]

![主机发送 RS，OpenWrt 回送 RA，主机根据前缀生成候选地址并执行 DAD](./images/openwrt/ipv6-ndp/rs-ra-slaac.svg)

| RA 里的字段或选项 | 主机用它做什么 | 对应的有效期 |
| --- | --- | --- |
| RA 固定字段里的 Router Lifetime | 大于 0 时把发 RA 的这个源地址设为默认网关；填 `0` 则不采纳或撤掉。 | Router Lifetime（秒）。 |
| PIO（Prefix Information Option）的 `L` 位 | `L=1` 说明这个前缀就在本地链路上，匹配的 IP 可以直接发 NS 找邻居。 | PIO 里的 Valid Lifetime。 |
| PIO 的 `A` 位 | `A=1` 时主机拿这个前缀走 SLAAC（无状态地址自动配置），前提是前缀长度匹配要求（通常 `/64`）。 | 地址的 Preferred 和 Valid Lifetime。 |
| RDNSS、DNSSL | RDNSS 给递归 DNS 服务器地址，DNSSL 给域名搜索列表。 | 各选项自带的 Lifetime（秒），主机网络管理组件支持就会写入。 |

![RA 的 Router Lifetime、PIO 的 L 和 A 位及其生存期、RDNSS 与 DNSSL 分别更新主机上的不同状态](./images/openwrt/ipv6-ndp/ra-lifetimes.svg)

`L` 和 `A` 各管各的。`L=1、A=0` 相当于告诉主机“这片网段就在本地”，但不让它自己生成地址；`L=0、A=1` 会配出 SLAAC 地址，却不自动给你挂上这个 `/64` 的链路上直连路由——就算填了 `L=0`，以前从别处学来或静态配好的路由也不会被删掉。所以别以为网卡上挂着一个 `/64` 地址，就一定能直接拿 NS 去问整个 `/64`。[^nd] [^onlink] [^slaac]

RA 头里还有 `M`（Managed）和 `O`（Other）两个标志：`M=1` 提示用 DHCPv6 领地址，`O=1` 提示去 DHCPv6 问 DNS 等杂项（标准里 `M=1` 默认已经涵盖了 `O`）。至于客户端到底跑不跑 DHCPv6，看终端自己怎么实现和配置；总之 `M` 和 `O` 管不着 SLAAC，也不管默认路由。哪怕一份 RA 里的 `Router Lifetime` 写着 `0`，主机照样能顺着 PIO 配出地址、顺着 RDNSS 记下 DNS——这就能解释为什么有时电脑拿到 IPv6 地址了，却没有默认网关。[^nd] [^slaac] [^rdnss]

抓包时还有一对字段容易看串：外层 IPv6 包头的 Hop Limit 必须是 `255`，而 RA 报文里写的 `Cur Hop Limit` 则是路由器建议主机自己发包时填的默认跳数。另外 RA 里带的 MTU、Reachable Time、Retrans Timer 各自管链路 MTU、邻居可达和探测重传计时；同一条局域网里要是插了好几台路由器，RA 头里的路由器优先级决定了先选谁当默认网关。至于路由器隔多久发一次 RA，和 `Router Lifetime` 管的默认路由寿命也不是同一个数。[^nd] [^route-pref]

### 地址过了首选期，还能用多久

普通以太网的 SLAAC 会把 `/64` 前缀和 `64 bits` 的接口标识拼在一起。这后半截标识早就不一定拿网卡 MAC 去推了——现代系统往往算一个在同一网段里稳定、换了网络就变的隐私标识，另外再多生成一个定时轮换的临时地址用来主动向外建连。所以一张网卡上同时挂着 `fe80::`、ULA 和好几个全局单播地址非常正常，系统发包时会按目标地址和规则选源地址。[^slaac] [^stable] [^temporary] [^selection]

通过 DAD 之后，地址进入 `preferred` 首选期，新老连接都能优先用它；Preferred Lifetime 到点后变成 `deprecated`，新连接一般不再选它，正开着的老连接还能接着跑；一直熬到 Valid Lifetime 也耗尽，地址才彻底下线。后续收到的 RA 会持续刷新这两组倒计时——顺带一提，为了防着别人发一份极短有效期的假 RA 把已有地址一秒废掉，RFC 4862 定了“两小时规则”：旧地址剩下的有效期只要还超过两小时，忽然收到更短的 Valid Lifetime 也不会立刻把它砍到两小时以内。所以在抓包里看见个只有几十秒的 Valid Lifetime，老地址未必会当场消失。[^slaac]

## DAD 检查自己的地址，NUD 检查下一跳

DAD（Duplicate Address Detection）赶在地址正式启用前，先确认局域网里没人和你撞号。Linux 会把新地址标成 `tentative`，用未指定地址 `::` 往这个候选地址的被请求节点组播组发一帧 NS（不带源 MAC 选项）。要是有另一台机器早就占着它，对方就会回一帧 NA 喊停；两台机子刚好同时测同一个地址，互相也能从对方的 DAD NS 里听出撞车。这一圈没撞车，地址才正式可用。[^nd] [^slaac] [^linux-address]

![上方是 DAD 检查候选地址能否使用；下方是邻居可达性从 REACHABLE 到探测失败的一条路径](./images/openwrt/ipv6-ndp/dad-and-nud.svg)

NUD（Neighbor Unreachability Detection）盯的则是你正在发包的下一跳还活没活着。邻居表里还没 MAC 时，Linux 上先是 `INCOMPLETE`，主机群发 NS 去问；拿到 MAC 并确认对方可达后变成 `REACHABLE`；过一阵没再确认，转进 `STALE`。留意 `STALE` 里的 MAC 照样能用——下次真发包时内核先切到 `DELAY` 等等上层动静，等不到正向反馈才切到 `PROBE` 发单播 NS 查岗；收到回应就回到 `REACHABLE`，反复问不到人就标成 `FAILED`。平时只要 TCP 这类上层通信还在正常收发确认，同样能把邻居状态留在可达上；所以表里看见 `STALE` 只表示最近没闲聊过，可别看见这个词就以为断网了。[^nd] [^linux-nd] [^linux-neigh]

## 在 OpenWrt 上，谁提供前缀，谁发通告

OpenWrt 里在 LuCI 打开「网络 → 接口 → 编辑 LAN」时，虽然参数都在同一页弹窗里，改的其实是两份配置：高级设置里的「IPv6 分配长度」落在 `/etc/config/network`，而下面「DHCP 服务器」页签里的 IPv6 与 RA 设置落在 `/etc/config/dhcp`。[^luci] [^open-network] [^odhcpd]

| LuCI 中要看的设置 | 对应的 UCI 项 | 会影响什么 |
| --- | --- | --- |
| IPv6 分配长度 | `network` 的 `ip6assign` | netifd 从可用前缀中给 LAN 切多大一块，要跑 SLAAC 就填 `64`。 |
| RA 服务 | `dhcp` 的 `ra` | `server` 表示本接口自己发 RA，`relay` 负责上下游转送，关掉就不发。 |
| DHCPv6 服务、NDP 代理 | `dhcpv6`、`ndp` | 控制是否提供 DHCPv6 和 NDP 代理。普通 LAN 上终端直接跟路由器跑 NDP 就够了，不必开代理。 |
| SLAAC、RA 标志 | `ra_slaac`、`ra_flags` | 前者决定 PIO 里置不置 `A` 位，后者控制头部的 `managed-config`、`other-config` 等标志。 |
| 默认路由器、RA 生存期 | `ra_default`、`ra_lifetime` | 控制 odhcpd 要不要把自己报成默认网关以及网关有效期多长。 |
| DNS 通告 | `ra_dns`、`dns`、`domain` | 决定 RA 里带不带 DNS 选项，后两项填具体的服务器与搜索域。 |

下面只列出给已有 `lan` 接口配上 SLAAC 和 RA 的核心片段。记住 `ip6assign` 只管从路由器手里已有的前缀（比如自带的 ULA 或上游分来的前缀）里切一块给 LAN，自己不会去找运营商要地址。`ra_flags 'none'` 用来清掉提示跑 DHCPv6 的标志，至于发不发 PIO 以及开不开 `A` 位，全看前缀状态和 `ra_slaac`。[^open-network] [^netifd] [^odhcpd]

```text title="LAN 相关的 UCI 片段" frame="code"
# /etc/config/network：并入已有的 config interface 'lan'
    option ip6assign '64'

# /etc/config/dhcp：并入已有的 config dhcp 'lan'
    option interface 'lan'
    option ra 'server'       # 由 odhcpd 向这条 LAN 发送 RA
    option ra_slaac '1'      # 给可用于 SLAAC 的通告前缀设置 A 位
    list ra_flags 'none'     # 先移除该段已有的其他 ra_flags 项
    option ra_dns '1'        # 允许在 RA 中通告 DNS
    option dhcpv6 'disabled'
    option ndp 'disabled'    # 关闭代理，不影响普通邻居发现
```

别为了在终端上凑出一条默认路由就去强开 `ra_default`。odhcpd 发 RA 前会先检查路由器到底有没有可用的上游路由和公网前缀；手里只有本地 ULA 时，它照样可以给你发前缀和 DNS，只是把 `Router Lifetime` 填成 `0`，让局域网内部正常互通又不误导流量往外瞎撞。公网不通时，先把路由器自己的上游路由通顺再说。[^odhcpd-ra]

![OpenWrt 的 network 配置交给 netifd，dhcp 配置交给 odhcpd，客户端接收 RA 后分别处理地址、路由与 DNS](./images/openwrt/ipv6-ndp/openwrt-ra-path.svg)

顺着源码看，OpenWrt 的 `netifd` 在 `interface-ip.c` 里算出下游前缀、把接口地址和路由塞进内核；`odhcpd` 的 `router.c` 接住 RS 请求和定时发送，在 `send_router_advert()` 里结合接口状态与 UCI 参数拼出 RA 报文和各种选项。[^netifd] [^odhcpd-ra]

到了 Linux 终端一侧，`ndisc_router_discovery()` 负责拆解收到的 RA，默认路由和 PIO 各走一条路径，后者交给 `addrconf_prefix_rcv()` 处理前缀路由和 SLAAC 地址。平时的 NS 与 NA 走 `ndisc_recv_ns()`、`ndisc_recv_na()`，邻居状态机和探测统统进 `neighbour.c`。至于 RDNSS 这类 DNS 选项，内核会经 `RTM_NEWNDUSEROPT` 抛给用户态网络管理器——抓包看见 RA 里确实带了 DNS，也不代表系统解析器就一定采纳了，还得去本地解析器状态确认。[^linux-nd] [^linux-address] [^linux-neigh] [^rdnss]

## 从抓包和状态表判断卡在哪一步

把下面的 `eth0` 换成终端接入 LAN 的网卡，先开着 `tcpdump` 再插线或重连 Wi-Fi，就能一口气盯完 RS、RA 和 DAD 全过程（要在 OpenWrt 上抓同一份 RA，换成 `br-lan` 或对应 VLAN 子接口就行）。[^nd] [^slaac]

```sh title="查看 Linux 终端的 IPv6 自动配置" frame="code"
sudo tcpdump -ni eth0 -vv 'icmp6' # 查看 RA 固定字段、PIO、DNS 与邻居消息
ip -6 addr show dev eth0         # 看地址类型、tentative 和两种生存期
ip -6 route show dev eth0        # 分开看 on-link 前缀与默认路由
ip -6 neigh show dev eth0        # 看下一跳的 MAC 和可达状态
resolvectl status eth0          # 仅在使用 systemd-resolved 的系统上查看链路 DNS
```

用三个文档前缀把 `L` 和 `A` 的效果分开测一遍最直观：路由器发一份 RA，设 `Router Lifetime` 为 `7` 秒，PIO 的 Preferred / Valid Lifetime 分别为 `13` 和 `22` 秒，RDNSS 为 `10` 秒。只看这一份 RA，各表里的变化完全是分开走的：

| 抓包或状态表里的变化 | 能说明什么 |
| --- | --- |
| 终端发 RS 到 `ff02::2`，收到源为 `fe80::1` 的 RA；随后从 `::` 对候选地址发 DAD NS。 | 先找到路由器，再查自己刚算出来的地址撞没撞车。 |
| `2001:db8:23::/64` 的 `L=1、A=1`，地址和链路上路由都出现。 | 两个标志同时干活。 |
| `2001:db8:24::/64` 只开 `L`，只长前缀路由不生成地址；`2001:db8:25::/64` 只开 `A`，有 SLAAC 地址却没有链路上直连路由。 | 把 `ip -6 addr` 和 `ip -6 route` 分开看才分得清。 |
| 默认路由先消失，前缀路由和地址还在；过完首选期地址变成 `deprecated`，熬完有效期才彻底消失。 | 默认路由、前缀和地址各按各的闹钟过期。 |
| RA 里带有 `2001:db8:23::53` 和 RDNSS Lifetime。 | 报文里确实把 DNS 发出去了，终端用没用还得查本地解析器。 |
| 故意给终端填一个对端占着的地址，抓到对端 NA 后 `ip -6 addr` 冒出 `dadfailed`；正常的下一跳能进 `REACHABLE`，对面停回之后借一次 `STALE` 发包最终走到 `FAILED`。 | 地址冲突和下一跳失联分别体现在地址表和邻居表。 |

以后遇到有 RA 却领不到 SLAAC 地址，先查 PIO 的 `A` 位、前缀长度是不是 `/64`、Valid Lifetime 和有没有撞 `dadfailed`；如果终端是开了 IPv6 转发的 Linux 主机，记得 `accept_ra=1` 会停收 RA，得改成 `accept_ra=2`。有地址却丢了默认路由，就对 RA 的源地址、Router Lifetime 和 `ip -6 route`；地址路由都在还上不了网，再顺手查邻居表和 DNS。[^nd] [^slaac] [^linux-nd] [^sysctl] [^rdnss]

[^ipv6]: [RFC 8200：IPv6 基本首部、扩展首部和分片](https://www.rfc-editor.org/rfc/rfc8200.html)。
[^icmp]: [RFC 4443：ICMPv6 消息格式与 Packet Too Big](https://www.rfc-editor.org/rfc/rfc4443.html)。
[^address]: [RFC 4291：IPv6 地址架构、链路本地地址与被请求节点组播地址](https://www.rfc-editor.org/rfc/rfc4291.html)。
[^example]: [RFC 3849：文档专用 IPv6 前缀](https://www.rfc-editor.org/rfc/rfc3849.html)。
[^zone]: [RFC 4007 §11：作用域标识的文本表示](https://www.rfc-editor.org/rfc/rfc4007.html#section-11)。
[^nd]: [RFC 4861：邻居发现、报文验证、路由通告和邻居可达性](https://www.rfc-editor.org/rfc/rfc4861.html)。
[^route-pref]: [RFC 4191：默认路由器优先级与路由选项](https://www.rfc-editor.org/rfc/rfc4191.html)。
[^slaac]: [RFC 4862：SLAAC、重复地址检测和地址生存期](https://www.rfc-editor.org/rfc/rfc4862.html)。
[^onlink]: [RFC 5942：IPv6 子网模型与链路上判定](https://www.rfc-editor.org/rfc/rfc5942.html)。
[^rdnss]: [RFC 8106：RA 中的递归 DNS 服务器与域名搜索列表](https://www.rfc-editor.org/rfc/rfc8106.html)。
[^stable]: [RFC 7217：稳定的接口标识](https://www.rfc-editor.org/rfc/rfc7217.html)，[RFC 8064：稳定 IPv6 接口标识的建议](https://www.rfc-editor.org/rfc/rfc8064.html)。
[^temporary]: [RFC 8981：SLAAC 临时地址](https://www.rfc-editor.org/rfc/rfc8981.html)。
[^selection]: [RFC 6724：IPv6 默认地址选择](https://www.rfc-editor.org/rfc/rfc6724.html)。
[^ula]: [RFC 4193：IPv6 唯一本地单播地址](https://www.rfc-editor.org/rfc/rfc4193.html)。
[^open-network]: [OpenWrt：IPv6 配置](https://openwrt.org/docs/guide-user/network/ipv6/configuration)。
[^luci]: [LuCI 接口表单：LAN IPv6 与 RA 设置](https://github.com/openwrt/luci/blob/master/modules/luci-mod-network/htdocs/luci-static/resources/view/network/interfaces.js)。
[^odhcpd]: [OpenWrt odhcpd：RA、DHCPv6、NDP 与 DNS 配置项](https://github.com/openwrt/odhcpd#configuration)。
[^odhcpd-ra]: [odhcpd `router.c`：处理 RS 与构造 RA](https://github.com/openwrt/odhcpd/blob/master/src/router.c)。
[^netifd]: [netifd `interface-ip.c`：前缀分配及下游接口地址配置](https://github.com/openwrt/netifd/blob/master/interface-ip.c)。
[^linux-nd]: [Linux `ndisc.c`：NDP 消息、RA 处理和用户空间选项通知](https://github.com/torvalds/linux/blob/master/net/ipv6/ndisc.c)。
[^linux-address]: [Linux `addrconf.c`：前缀处理、地址生成及 DAD](https://github.com/torvalds/linux/blob/master/net/ipv6/addrconf.c)。
[^linux-neigh]: [Linux `neighbour.c`：邻居缓存、计时和探测](https://github.com/torvalds/linux/blob/master/net/core/neighbour.c)。
[^sysctl]: [Linux IP sysctl：IPv6 `forwarding`、`accept_ra` 和 `autoconf`](https://docs.kernel.org/networking/ip-sysctl.html)。
