---
title: "从OpenWRT到计网（二十四）：DHCPv6与前缀委派"
published: 2026-12-07
section: learning
description: "从 WAN 上的 DHCPv6 请求看起，分清地址、委派前缀和默认路由，再跟着一个 LAN 数据包核对出站和返回路径。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, IPv6, DHCPv6, 前缀委派]
category: "计算机网络"
draft: false
lang: "zh-CN"
series:
  id: "openwrt-network"
  order: 24
  title: "DHCPv6与前缀委派"
---

---

## WAN 地址只属于路由器，委派前缀留给下游

以下用文档前缀举例：上游分给 OpenWrt WAN 口 `2001:db8:0:24::2/128`，另外委派一整块 `2001:db8:2400::/56`。注意这是两笔完全不同的账：前者只属于路由器自己这一个网口，后者才是切分给底下局域网用的地址池。而且上游路由器还得记一条把 `2001:db8:2400::/56` 指给 OpenWrt 的路由，回程包才找得到路。[^dhcp] [^ce] [^example]

![上游将一个 /56 委派给 OpenWrt，OpenWrt 分别给 LAN 和访客网划分 /64](./images/openwrt/dhcpv6-pd/pd-topology.svg)

`/56` 到 `/64` 之间还剩 `8 bits` 子网位，正好能划出 256 个 `/64`。比如把 `0x10` 分给 LAN（`2001:db8:2400:10::/64`），把 `0x20` 分给访客网（`2001:db8:2400:20::/64`），OpenWrt 在对应网口配上地址，再发 RA 通告出去。**状态页里的 WAN 地址、委派前缀和 LAN 前缀要分开看。** 按每条以太网链路一个 `/64` 的常规做法，要是上游只给了一个 `/64`，那就只够分给一个下游口；千万别把同一个前缀塞进两个隔开的 VLAN，不然两边主机都会误以为对方就在本链路上，直接发邻居请求却谁也找不着谁。[^dhcp] [^ce] [^nd]

反过来，不少上游干脆只发委派前缀（`IA_PD`）、不发 WAN 口全局地址（`IA_NA`）。WAN 口光靠 `fe80::` 链路本地地址、配着上游的 `fe80::1` 下一跳，照样能把下游子网的流量往外送。也就是说，WAN 自己有没有全局单播地址，和能不能带下面网段上网是两码事——下游通不通全看拿没拿到委派前缀、两边路由对不对、防火墙放没放行。[^dhcp] [^ce]

## DHCPv6 包里怎么装下这两项请求

DHCPv6 客户端走 UDP `546`，服务器和中继走 UDP `547`。客户端常从链路本地地址往 `ff02::1:2` 发包，让同一链路上监听的服务器或中继收走。常规的客户端和服务器报文开头是 `1 byte` 消息类型加 `3 bytes` 事务 ID，后面跟着一串选项（`2 bytes` 选项代码 + `2 bytes` 长度 + 数据）。同一个事务重发时沿用事务 ID，换一轮请求才换新号。[^dhcp]

![DHCPv6 常规消息的类型、事务 ID 和选项结构，以及 IA_NA 与 IA_PD 的子选项](./images/openwrt/dhcpv6-pd/dhcpv6-options.svg)

`Client Identifier` 装客户端的 DUID，`Server Identifier` 装服务器的 DUID。DUID 是设备在 DHCPv6 里的身份证，有好几种生成格式，别直接当成网卡 MAC 看。一个客户端要领好几份资源时，用 IA（Identity Association，身份关联）各自打包。每个 IA 里带 `4 bytes` 的 IAID，服务器靠客户端 DUID、IA 类型加上 IAID 三样合起来唯一标出这笔租约。[^dhcp]

| IA 类型 | 子选项 | 内容与用途 |
| --- | --- | --- |
| `IA_NA`（选项 3） | `IAADDR`（选项 5） | 单个 IPv6 地址以及它的 Preferred、Valid Lifetime，给客户端自己接口用。 |
| `IA_PD`（选项 25） | `IAPREFIX`（选项 26） | 一段 IPv6 前缀、前缀长度以及 Preferred、Valid Lifetime，拿来给下游切子网用。 |

两种 IA 固定头部里都装着 `4 bytes` 的 IAID、T1 和 T2。T1、T2 定什么时候去续租和重绑定；资源自己能活多久，则写在每个 `IAADDR` 或 `IAPREFIX` 的 Preferred、Valid Lifetime 里。DNS 是另外的选项：客户端通过 ORO（Option Request Option）去要，服务器用选项 23 回 DNS 地址、选项 24 回搜索域。只要 DNS 不要地址和前缀时，跑一趟 `Information-request → Reply` 就够了。[^dhcp] [^dns]

### 从 Solicit 到 Reply

OpenWrt 可以在同一帧 Solicit 里同时塞进 `IA_NA` 和 `IA_PD`。服务器先回 Advertise 报出自己能给什么，客户端挑一家满意的发 Request（带上它的 Server ID），服务器最后回 Reply 拍板。如果两边开了 Rapid Commit，也能省成两步直接用 Reply 完成。抓包时别一看见 Advertise 就以为拿到前缀了，还得往下找出 Request 和 Reply 才算成交。[^dhcp]

![OpenWrt WAN6 与上游 DHCPv6 服务器进行 Solicit、Advertise、Request 和 Reply 交换](./images/openwrt/dhcpv6-pd/dhcpv6-exchange.svg)

客户端填的前缀长度只是个愿望。就算配了 `reqprefix '60'`，上游照样可能下发 `/56`、`/64`，甚至在 IA_PD 里回个 `NoPrefixAvail` 拒绝（而同一帧 Reply 里的 IA_NA 照样可能分到了）。所以查抓包别光看外层写着 Reply，务必点开 `IA_PD` 里面的 `IAPREFIX` 和 Status Code 核实。[^dhcp] [^hint]

### 续租失败后，为什么还有 Rebind

到了 T1，客户端发 Renew 点名找原来那台服务器续租。要是没等来回音，到了 T2 就发 Rebind 不再点名，改让链路上其他能接手的服务器补位。T2 到期了没续上也不用断线——只要 Valid Lifetime 还没走完，手头地址和前缀照常能用，直到有效期彻底归零还没续回来才停用。[^dhcp]

![DHCPv6 客户端在 T1 续租、T2 重绑定，前缀到期后停止使用](./images/openwrt/dhcpv6-pd/pd-renewal.svg)

万一运营商拨号重连后换了一块新前缀，OpenWrt 得拿新前缀切出子网并发 RA 通知终端；对于还没过期的老前缀，则把通告里的 `Preferred Lifetime` 降成 `0`，让新连接主动改用新地址，已经连上的旧会话只要老地址还在有效期内、上游肯转发就还能撑着。当然，路由器往下游转送的生存期不能超过上游租约剩下的时间。[^renumber] [^slaac]

## 在 OpenWrt 上，把 WAN 请求和 LAN 分配接起来

LuCI 的「网络 → 接口 → 编辑 WAN6」里选了「DHCPv6 客户端」之后，能单独设「请求 IPv6 地址」和「请求指定长度的 IPv6 前缀」；LAN 的「高级设置」里则有「IPv6 分配长度」和「IPv6 分配提示」。前面负责向上游伸手要，后面负责从要回来的前缀里切块留给自己。[^proto] [^luci] [^netifd]

![LuCI 中 WAN6 的两个独立设置：请求 IPv6 地址和请求指定长度的 IPv6 前缀](./images/openwrt/dhcpv6-pd/luci-wan6-pd.png)

| 设置 | 读配置时看什么 |
| --- | --- |
| WAN6 `reqaddress` | `try` 表示试着要 IA_NA、要不到也算；`force` 强制必须拿到地址；`none` 压根不要。 |
| WAN6 `reqprefix` | `auto` 不限长度直接要；填数字发提示长度；`no` 不申请前缀。 |
| WAN6 `norelease` | 控制停接口或关机时不发 Release 主动退租；但这也延不了租约，重连换不换前缀看运营商。[^proto] [^renumber] |
| LAN `ip6assign`、`ip6hint` | 下游切多少位的子网，以及优先挑哪个十六进制子网号；能不能中签看整块前缀够不够分和其他接口占用。 |
| LAN `ip6class` | 手里有好几个前缀来源时，用来限定这个接口只挑哪一类前缀；先查当前状态里的 `class` 再限制。 |

下面给出把 WAN6 要来的前缀分给以太网 LAN 的基础配置。如果是 PPPoE 拨号，通常直接用 `@wan` 去跟拨号建出来的虚拟接口，别同时对物理口和拨号口跑两份 DHCPv6 客户端。这里 LAN 走的是 SLAAC，默认网关和 DNS 由 RA 下发。[^proto] [^luci] [^netifd] [^odhcpd] [^nd-dns]

```text title="WAN6 请求前缀，LAN 通告子网" frame="code"
# /etc/config/network：并入现有接口段
config interface 'wan6'
    option device '@wan'
    option proto 'dhcpv6'
    option reqaddress 'try'    # 尝试获取 WAN 自己的 IPv6 地址
    option reqprefix 'auto'    # 同时申请可划给下游的前缀

config interface 'lan'
    # 保留原有设备、协议和 IPv4 配置
    option ip6assign '64'      # 给这个 LAN 分配一段 /64
    option ip6hint '10'        # 优先用十六进制编号 0x10

# /etc/config/dhcp：并入现有 DHCP 段
config dhcp 'lan'
    option interface 'lan'
    option ra 'server'
    option ra_slaac '1'
    option ra_dns '1'
    list ra_flags 'none'       # 移除该段已有的其他 ra_flags 项
    option dhcpv6 'disabled'
    option ndp 'disabled'
```

这里关掉的是 LAN 口的 DHCPv6 服务端和 **NDP 代理**，不影响 WAN6 找上游要前缀，也不影响 LAN 里正常的 NS/NA 邻居发现。如果家里真有设备非要靠 DHCPv6 领有状态地址，把 LAN 的 `dhcpv6` 改成服务端并补上对应 RA 标志就行；下游还串着二级路由的话，同样能往下分配 IA_PD。但不管用哪种发地址方式，终端的默认网关还是得靠 RA 给。另外排障时别把 DNS 混成一回事：WAN6 从上游学来的、路由器 `dnsmasq` 实际转发用的，以及 LAN 发给终端的，完全可以是三组不同的地址。[^dhcp] [^nd] [^nd-dns] [^odhcpd] [^script]

### Server、Relay 和 NDP 代理各解决什么问题

只要上游发了前缀委派，最干净的做法就是 WAN6 做客户端，OpenWrt 自己在各个 LAN 上做主发 RA、按需开 DHCPv6。只有碰上上游死活只给一个 `/64` 不肯委派的情况，才考虑启用 `relay` 把上游这片前缀借过来共享——不过中继不会帮你凭空拆出好几个独立 `/64`。[^ce] [^odhcpd]

| 角色 | 跨接口时实际做什么 |
| --- | --- |
| DHCPv6 中继 | 把客户端请求套进 `Relay-forward` 转给服务器，靠 `link-address` 告诉服务器客户端在哪条链路；收到 `Relay-reply` 再扒出内层报文按 `peer-address` 递回去。中继外头没有 `3 bytes` 事务 ID，内层原本的报文还留着。[^dhcp] |
| RA 中继 | 在配置好的上下游口之间搬运 RS 和 RA；因为 RA 带着 Hop Limit `255` 和链路本地限制，没法当成普通三层包直接路由过去。[^nd] [^ra] |
| NDP 代理 | 跨接口代答或转送一部分邻居查询，用得通还得上游认、路由也配通。[^odhcpd] |

### 在源码里分别找地址、前缀和路由

![OpenWrt 上的 odhcp6c 获取上游参数，netifd 分配前缀并设置路由，odhcpd 向下游发布](./images/openwrt/dhcpv6-pd/openwrt-pd-roles.svg)

具体跑起来时，`dhcpv6.sh` 把 UCI 里的 `reqaddress`、`reqprefix` 拼成 `odhcp6c` 的 `-N`、`-P` 参数启动客户端；`odhcp6c` 在 `src/dhcpv6.c` 里分别维护 IA_NA 与 IA_PD 状态，同时顺便收上游发来的 RA 记下路由。拿到变化后，触发 `dhcpv6.script` 时送进三组环境变量——`ADDRESSES` 是 DHCPv6 地址、`PREFIXES` 是委派前缀、`RA_ROUTES` 是 RA 路由——脚本把它们全汇报给 `netifd`（查上游默认网关看 RA 就行，脚本里虽有兼容路由兜底，标准 DHCPv6 可不负责发默认路由）。[^proto] [^client] [^script] [^ce]

随后 `netifd` 的 `interface-ip.c` 接手：先由 `interface_update_prefix_assignments()` 从委派前缀里给各个下游口算出子网，再靠 `interface_set_prefix_address()` 把路由器自己网口上的地址、路由和策略规则装好。到了 LAN 侧，`odhcpd` 的 `router.c` 负责构造并发送 RA，`dhcpv6.c` 与 `dhcpv6-ia.c` 管 DHCPv6 分配和中继。[^netifd] [^odhcpd] [^server] [^ra]

## 按地址、前缀、路由和防火墙的顺序查

排障时先看逻辑接口拿到了什么，再看内核实际按哪条路由转发。光看 `wan6` 跑起来甚至已经有 `ipv6-address` 都不能说明拿到了前缀——必须核对 `wan6` 里的 `ipv6-prefix` 和 `lan` 里的 `ipv6-prefix-assignment` 是不是对上了。如果机器里还开着本地 ULA，看终端地址时别把 `fd` 开头的 ULA 当成公网前缀。[^netifd] [^script]

```sh title="在 OpenWrt 核对下发和转发状态" frame="code"
ifstatus wan6              # 分别看 ipv6-address、ipv6-prefix、route 与 dns-server
ifstatus lan               # 看 ipv6-prefix-assignment 和实际绑定的设备
ip -6 rule show            # 查看影响查表顺序的规则
ip -6 route show table all # 查看默认路由、各 LAN 路由及源前缀限制
# wan 和 br-lan 换成 ifstatus 显示的实际设备
tcpdump -ni wan -vv 'udp port 546 or udp port 547 or icmp6'
tcpdump -ni br-lan -vv 'icmp6 or udp port 546 or udp port 547'
```

测一条从 LAN 终端进来的包怎么选路，最好带上源地址和入站口：`ip -6 route get <目标地址> from <LAN终端地址> iif <LAN设备>`。要是不写 `from` 和 `iif`，查出来的很可能是路由器自己发包走的路由，刚好漏掉和源前缀相关的策略。另外上游那边必须有指回 OpenWrt 的委派前缀路由；OpenWrt 自己除了给分配出去的 LAN 配具体路由外，一般还会给整段委派前缀留一条兜底的拒绝路由，防止打向未分配子网的包又沿着默认路由弹回上游打转。[^ce] [^netifd] [^script]

拿一套测试环境把上游求前缀和下游发 RA 全链路跑一遍，每一步对照下来能核实这些点：

| 核对的位置 | 看到的结果 |
| --- | --- |
| WAN 客户端的交换 | Solicit 带上 `/60` 提示；服务器回给了 `2001:db8:2400::/56`，并单独给 WAN 口分了 `2001:db8:0:24::2/128`。 |
| 默认路由和 DNS | WAN 客户端从上游 RA 学到 `via fe80::1` 的默认路由，从 DHCPv6 拿到 `2001:db8:ffff::53`；LAN 终端从 RA 的 RDNSS 选项收到同一 DNS 地址（终端用没用还得查本地解析器）。 |
| LAN 地址和返回路径 | 终端按 RA 生成 `2001:db8:2400:10::/64` 内的地址。上游漏了 `/56` 返回路由时终端收不到 Ping 回包；补上返回路由后两边互 Ping 全通。 |
| 防火墙 | 在转发链拦截“上游主动连 LAN”的新建流后，上游发起的 Ping 被丢弃并涨计数，LAN 主动往外 Ping 照样能通。 |
| 续租与重绑定 | 服务器答了第一轮 Renew；第二轮故意不答，客户端随后切到 Rebind 并重新拿到 Reply。 |

终端已经能 Ping 通公网 IPv6 地址却打不开网页，优先回头看终端实际用的 DNS；如果小包全通、网页传大块内容卡死，多半是路上有人把 ICMPv6 `Packet Too Big` 给拦了。查防火墙时也记得分开两股流量：WAN6 的 DHCPv6 回包是发给路由器本机 `input` 的，LAN 终端上公网才是穿过路由器走 `forward` 的，两边命中的链完全不同。[^nd-dns] [^icmp] [^firewall]

[^dhcp]: [RFC 9915：DHCPv6 消息、身份关联、前缀委派和中继](https://www.rfc-editor.org/rfc/rfc9915.html)，取代 RFC 8415。
[^ce]: [RFC 7084：IPv6 用户侧路由器的 WAN、PD 和 LAN 要求](https://www.rfc-editor.org/rfc/rfc7084.html)。
[^example]: [RFC 3849：文档专用 IPv6 前缀](https://www.rfc-editor.org/rfc/rfc3849.html)。
[^nd]: [RFC 4861：IPv6 邻居发现与路由通告](https://www.rfc-editor.org/rfc/rfc4861.html)。
[^dns]: [RFC 3646：DHCPv6 DNS 服务器和搜索域](https://www.rfc-editor.org/rfc/rfc3646.html)。
[^nd-dns]: [RFC 8106：RA 中的 DNS 选项](https://www.rfc-editor.org/rfc/rfc8106.html)。
[^hint]: [RFC 8168：处理 DHCPv6 前缀长度提示](https://www.rfc-editor.org/rfc/rfc8168.html)。
[^slaac]: [RFC 4862：SLAAC 地址的首选期与有效期](https://www.rfc-editor.org/rfc/rfc4862.html)。
[^renumber]: [RFC 9096：改进用户侧路由器的 IPv6 重编号行为](https://www.rfc-editor.org/rfc/rfc9096.html)。
[^proto]: [OpenWrt `dhcpv6.sh`：协议配置与 odhcp6c 启动参数](https://github.com/openwrt/openwrt/blob/main/package/network/ipv6/odhcp6c/files/dhcpv6.sh)。
[^luci]: [LuCI 接口表单：IPv6 下游分配字段](https://github.com/openwrt/luci/blob/master/modules/luci-mod-network/htdocs/luci-static/resources/view/network/interfaces.js)，[LuCI DHCPv6 协议表单](https://github.com/openwrt/luci/blob/master/protocols/luci-proto-ipv6/htdocs/luci-static/resources/protocol/dhcpv6.js)。
[^client]: [OpenWrt odhcp6c](https://github.com/openwrt/odhcp6c)，[DHCPv6 消息处理](https://github.com/openwrt/odhcp6c/blob/master/src/dhcpv6.c)，[上游 RA 处理](https://github.com/openwrt/odhcp6c/blob/master/src/ra.c)。
[^script]: [OpenWrt `dhcpv6.script`：向 netifd 交付 DHCPv6 和 RA 状态](https://github.com/openwrt/openwrt/blob/main/package/network/ipv6/odhcp6c/files/dhcpv6.script)。
[^netifd]: [OpenWrt netifd `interface-ip.c`：接口前缀、地址、路由和策略](https://github.com/openwrt/netifd/blob/master/interface-ip.c)，[`ubus.c`：接口运行状态](https://github.com/openwrt/netifd/blob/master/ubus.c)。
[^odhcpd]: [OpenWrt odhcpd：RA、DHCPv6、PD 与 NDP 配置](https://github.com/openwrt/odhcpd#configuration)。
[^server]: [odhcpd `dhcpv6.c`：服务端与中继](https://github.com/openwrt/odhcpd/blob/master/src/dhcpv6.c)，[`dhcpv6-ia.c`：地址和前缀分配](https://github.com/openwrt/odhcpd/blob/master/src/dhcpv6-ia.c)。
[^ra]: [odhcpd `router.c`：RA 生成和中继](https://github.com/openwrt/odhcpd/blob/master/src/router.c)。
[^firewall]: [OpenWrt 防火墙配置：区域、输入与转发](https://openwrt.org/docs/guide-user/firewall/firewall_configuration)。
[^icmp]: [RFC 4443：ICMPv6 与 Packet Too Big](https://www.rfc-editor.org/rfc/rfc4443.html)。
