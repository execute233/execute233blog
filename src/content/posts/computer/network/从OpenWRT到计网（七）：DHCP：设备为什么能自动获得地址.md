---
title: "从OpenWRT到计网（七）：DHCP：设备为什么能自动获得地址"
published: 2026-12-06
section: blog
description: "从设备还没有 IPv4 地址时发出的第一条广播讲起，读懂 DHCP 报文、地址池、静态租约和续租，再对照 OpenWrt 的 WAN 与 LAN。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, DHCP, UDP]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

电脑刚连上 Wi-Fi，网线和无线其实已经能收发二层帧了，但离真正上网还差四样东西：自己用哪个 IPv4 地址、子网掩码是多少、出网段把包交给哪个网关、域名去问哪台 DNS 服务器。平时不用手动填这些，全靠 **DHCP（动态主机配置协议）** 自动发下来。

[上一篇](/posts/computer/network/从openwrt到计网六udp端口与socket把数据交给一个进程/)讲到，UDP 靠目的端口把数据交给对应的进程。DHCP 走的也是 UDP——客户端监听 `68` 端口，服务器监听 `67` 端口。可问题是，刚连上网的电脑既还没有自己的 IP，也不知道路由器在哪里，第一条消息怎么发得出去？[^rfc-transport]

## OpenWrt 一边领地址，一边分地址

![OpenWrt 的 WAN 作为客户端向上游申请地址，LAN 作为服务器给内网设备分配地址](./images/openwrt/dhcp/dhcp-openwrt-roles.svg)

在家庭网络里，OpenWrt 自己一个人就兼任着两种角色：

- **WAN 口是 DHCP 客户端**：向上游光猫或校园网伸手要 WAN 的 IP、子网掩码、默认网关和 DNS；
- **LAN 口是 DHCP 服务端**：自己配着固定地址，再由 `dnsmasq` 进程给接入 LAN 的手机和电脑发租约，把自己的 LAN 地址作为默认网关和 DNS 下发给内网设备。[^openwrt-server] [^openwrt-client] [^dnsmasq]

两侧各管各的。在 LuCI 的 WAN「高级设置」里，「自动获取 DNS 服务器」和「使用默认网关」决定了路由器要不要采纳上游发过来的配置；想改分给内网设备的地址池和参数，则去 LAN 口的「DHCP 服务器」页面。[^openwrt-network] [^luci-client]

![LuCI 的 WAN 高级设置，包含使用广播标志、客户端 ID、使用默认网关和自动获取 DNS 服务器](./images/openwrt/dhcp/luci-wan-dhcp-options.png)

## 还没有 IPv4 地址，怎么找到服务器

设备第一次要地址时，根本不知道谁是 DHCP 服务器，只好在报文里把源地址写成 `0.0.0.0:68`、目的地址写成广播 `255.255.255.255:67`，外层以太网帧的目的 MAC 也写成全广播 `ff:ff:ff:ff:ff:ff`，发出一声 `DHCPDISCOVER`。因为是二层广播，网桥直接把它送进同一片局域网的所有端口，既不需要事先知道网关，也不用先跑 ARP。回想上一篇里的通配地址：在 `bind()` 里 `0.0.0.0` 表示「本机哪个地址都收」，而填在报文源地址里，它表示「我还没领到地址」。[^rfc-transport] [^ipv4-host]

![客户端广播 DISCOVER 和选定服务器的 REQUEST，服务器用 OFFER 和 ACK 应答](./images/openwrt/dhcp/dhcp-discover-exchange.svg)

| 消息 | 发送方 | 这一步在干什么 |
| --- | --- | --- |
| `DHCPDISCOVER` | 客户端 | 广播喊一嗓子「谁能给我分个地址」，顺便带上想要哪些配置（如掩码、网关、DNS）。 |
| `DHCPOFFER` | 服务器 | 拿 `yiaddr` 报出一个提议的地址，并在选项 `54` 里写上自己的服务器 IP。注意此时客户端还不能直接用这个地址。 |
| `DHCPREQUEST` | 客户端 | 广播宣布「我选了选项 `54` 这台服务器、要选项 `50` 这个地址」，顺便让其他也发过 `OFFER` 的服务器收手。 |
| `DHCPACK` | 服务器 | 拍板确认租约，把 IP、子网掩码、网关、DNS 和租期正式发下来，客户端配置生效。 |

这四步常简称 **DORA**（取四条消息的首字母）。要是局域网里同时有好几台 DHCP 服务器回 `OFFER`，客户端只会挑中其中一台，靠广播 `REQUEST` 让落选的服务器知道「不用再帮我留着那个 IP 了」。客户端拿到 `ACK` 准备启用前，还会发个 ARP 试探一下局域网里有没有别人已经占用了这个地址；真撞号了就回一条 `DHCPDECLINE` 退掉重来。[^rfc-allocation] [^acd]

### OFFER 和 ACK 可以是单播

很多新手以为客户端还没配置 IP、服务器回的 `OFFER` 和 `ACK` 也只能发广播，其实不然。能不能用单播回，看的是 DHCP 首部 `flags` 字段的最高位（也就是前面 LuCI 截图里的「使用广播标签」）：

- 有些设备在还没配好 IP 之前，协议栈收不到单播进来的 IPv4 包，就会把这个广播标志置 `1`，提醒服务器「请用广播回我」；
- 如果这个标志没置位，同一网段里的服务器发 `OFFER` 和 `ACK` 时，就会在二层直接写着客户端 MAC（`chaddr`）、三层写着新地址（`yiaddr`）单播发回来。等客户端已经持有地址来续租时，服务器更可以直接按 `ciaddr` 单播回复 `ACK`。[^rfc-transport]

另外，`255.255.255.255` 的广播是跨不出路由器的。企业或校园网里如果想把 DHCP 服务器集中放到别的网段，可以在客户端这边的路由器上开 **DHCP 中继**。中继收到客户端广播后，在 `giaddr` 字段填上自己这边的接口地址再转给服务器；服务器一眼就能从 `giaddr` 认出客户端在哪个子网，挑对地址池再把应答退给中继转交。[^ipv4-host] [^rfc-transport] [^rfc-server]

## 报文里有好几个地址，该看哪个

![DHCPv4 报文的 BOOTP 固定字段、Magic Cookie 和变长 DHCP 选项](./images/openwrt/dhcp/dhcp-message.svg)

上面这张图画的是 UDP 载荷里的内容。因为 DHCP 是从早年的 BOOTP 演进过来的，前 `236` 字节是固定字段，紧接着 4 个字节是固定的 Magic Cookie（十六进制 `63 82 53 63`），后面才是变长的 DHCP 选项。多字节数字都按网络字节序读。[^rfc-format] [^rfc-options]

- `op` 区分请求和应答：`1` 是请求，`2` 是应答。但具体是 `DISCOVER`、`REQUEST` 还是 `ACK`，得看后面的选项 `53`。
- `xid` 是事务 ID，相当于这一次办业务的流水号。客户端靠它把回复对回自己的请求；抓包时用 `xid` 过滤，一眼就能把同一轮 DORA 的几条消息拎出来。
- **四个地址字段**：`ciaddr`（Client IP）是客户端**已经拿着**的地址，首次申请填 `0`，续租时填当前 IP；`yiaddr`（Your IP）是服务器**准备批给你**的地址；`siaddr` 留给后续网络引导服务器用；`giaddr`（Gateway IP）专留给 DHCP 中继填。
- `hops` 与 `secs`：`hops` 由客户端置 `0`，每过一层中继加 `1`；`secs` 记录客户端从开始要地址到现在已经等了多少秒。
- `htype`、`hlen` 与 `chaddr`：标明硬件地址类型和长度（以太网是 `1` 和 `6`），所以从 16 字节的 `chaddr` 里取前 6 字节就是客户端 MAC。如果客户端带了选项 `61`（Client ID），服务器优先按选项 `61` 认人，没带才看 `chaddr`。[^rfc-format] [^rfc-server] [^rfc-options]

后面的普通选项按「编号、长度、值」排列——比如十六进制 `35 01 01`，就是编号 `53`（`0x35`）、长度 `1` 字节、值 `1`，代表 `DHCPDISCOVER`。只有编号 `0`（填充）和 `255`（结束标记）后面不带长度字节。[^rfc-options]

| 选项 | 值的形式 | 用途 |
| --- | --- | --- |
| `1` | 4 字节 | 子网掩码，比如 `255.255.255.0` |
| `3`、`6` | 每个地址 4 字节 | 分别是默认网关列表和 DNS 服务器列表 |
| `50`、`54` | 各 4 字节 | 客户端请求的 IPv4 地址、选中的 DHCP 服务器 IP |
| `51`、`58`、`59` | 各 4 字节，单位为秒 | 租期、T1 开始续租时间和 T2 开始重绑定时间 |
| `55` | 一串选项编号 | 客户端在「点菜单」里列出想要哪些配置（如 `1`、`3`、`6`） |
| `61` | 可变长度 | 客户端标识，可以放 MAC，也可以用其他自定义标识 |

## 从续租到重绑定

地址拿到手并不是永久的，客户端也不用傻等到彻底过期才来重新抢。DHCP 用 T1、T2 两个时间点安排续租：服务器如果没有下发选项 `58`、`59`，默认按租期的 `50%` 和 `87.5%` 触发——以 12 小时租期为例，就是第 6 小时启动续租，第 10 小时 30 分启动重绑定。[^rfc-renew] [^rfc-options]

![租约有效期间，客户端在 T1 单播续租、到 T2 广播重绑定，收到 ACK 后重新计时](./images/openwrt/dhcp/dhcp-lease-states.svg)

1. **续租（RENEWING）**：到了 T1，客户端把当前 IP 填进 `ciaddr`，直接向当初发地址的原服务器**单播**发 `DHCPREQUEST`。这时自己手里已经有 IP 了，不需要再从 `0.0.0.0` 广播。
2. **重绑定（REBINDING）**：拖到 T2 还没收到原服务器回音，客户端改发**广播** `DHCPREQUEST`，向网上任何能接盘的 DHCP 服务器求助，`ciaddr` 依然填当前地址。注意这两种续租请求里都不再带选项 `50` 和 `54`。
3. **续到或失效**：收到 `DHCPACK` 就按新租期重新计时；万一收到服务器明确退回的 `DHCPNAK`，或者直到租约到期都没续上，客户端就停用旧地址、重新跑一轮 DORA。只要租期还没真到终点，原来的地址就还能照常用。[^rfc-request] [^rfc-renew]

重新连 Wi-Fi 时还有一种很常见的「半路续前缘」：客户端还记着上次用过的 IP，就会跳过 `DISCOVER`，直接广播 `DHCPREQUEST` 问「我还能继续用原来这个 IP 吗？」。这时包里的 `ciaddr` 是 `0`，选项 `50` 填着旧 IP，不带选项 `54`。同样叫 `REQUEST`，盯住 `ciaddr` 和选项 `50`/`54` 就能分辨它到底在选服务器、验证旧地址，还是在续租。要是设备其实换到了别的子网，服务器就会回 `DHCPNAK` 让它放弃旧地址重新申请。[^rfc-request] [^rfc-reuse]

## 地址池、静态租约和客户端手填地址

假设 OpenWrt 的 LAN 口是 `192.0.2.1/24`。在 LuCI「网络 → 接口 → LAN → DHCP 服务器」里，填的「起始值 `100`」意思是**从网络地址 `192.0.2.0` 往后数 100**（也就是 `.100`）；「客户数 `limit=150`」指的是池子一共切出 150 个坑位。所以动态地址池范围是 `192.0.2.100` 到 `192.0.2.249`——注意 `150` 既不是结尾 IP，也不代表总共只能接 150 台设备。[^openwrt-server]

```text title="/etc/config/dhcp"
config dhcp 'lan'
    option interface 'lan'       # 引用 OpenWrt 的逻辑接口
    option dhcpv4 'server'
    option start '100'           # 从子网的网络地址起算
    option limit '150'           # 动态池的地址数量
    option leasetime '12h'

config host
    option name 'printer'
    list mac '02:00:00:00:07:10'
    option ip '192.0.2.20'       # 同一子网内，留在示例动态池之外
```

配好上面这段 `config host` 后，打印机本身依然保持「自动获取 IP」就行。它来申请时，`dnsmasq` 一对 MAC 就直接把 `192.0.2.20` 发给它，掩码、网关和 DNS 也照样一起下发。注意「静态租约」只是固定分配这个 IP，不等于无限租期；如果设备换了网卡，或者手机连 Wi-Fi 开着「随机/私有 MAC」，原来的规则就匹配不上了。[^dnsmasq] [^openwrt-server]

而在设备网卡里直接手填静态 IP，则是完全绕开 DHCP 自己硬配——设备自己管好掩码和网关，路由器租约表里也不会多出记录。手填的地址一定要避开 `100～249` 这个动态池，或者在服务端配好静态绑定占住坑位，不然路由器不知情，照样可能把这个 IP 分给另一台新连进来的设备。[^rfc-format] [^dnsmasq]

## 从 LuCI 设置到实际收发

**LAN 服务端（`dnsmasq`）**：在 LuCI 改好配置写进 UCI 后，`dnsmasq.init` 的 `dhcp_add()` 会读取接口子网、`start`、`limit` 和 `leasetime`，调 `ipcalc` 算出首尾地址，生成 `dhcp-range` 参数；`config host` 则变成 `dhcp-host`。收到请求时，`dnsmasq` 的 `dhcp_packet()` 把报文交给 `dhcp_reply()`——遇到 `DISCOVER` 就从池子里挑空闲 IP，遇到 `REQUEST` 就核对租约决定回 `ACK` 还是 `NAK`，最后调 `lease_update_file()` 把租约变化写盘。[^luci-dhcp] [^openwrt-server] [^dnsmasq-recv] [^dnsmasq-reply]

**WAN 客户端（`udhcpc`）**：WAN 设为 `proto 'dhcp'` 后，`netifd` 通过 `dhcp.sh` 拉起 BusyBox 的 `udhcpc`。里面 `send_discover()`、`send_select()` 和 `send_renew()` 分别管找服务器、请求选中的地址和续租。没拿到 IP 前，`udhcpc` 靠底层 packet socket 收发；拿到 IP 后，对原服务器的单播续租就改走普通 UDP socket。一收到 `ACK`，`bound` 或 `renew` 事件触发 `/lib/netifd/dhcp.script`，把地址、网关和 DNS 交给 `netifd`。前面 LuCI 高级设置里关掉的「使用默认网关」或「自动获取 DNS」，正是 `netifd` 在这里负责拦截掉的。[^openwrt-client] [^openwrt-hook] [^openwrt-network] [^busybox]

## 抓包时怎么认出这两种 REQUEST

在 OpenWrt 上对着 LAN 设备抓包（这里是 `br-lan`），然后拿另一台测试设备重新联网拿一次地址：[^tcpdump]

```sh
# 只查看 DHCP 相关 UDP 端口；-e 显示二层地址，-vvv 展开 DHCP 字段
tcpdump -i br-lan -nn -e -vvv -s 0 'udp and (port 67 or port 68)'
```

下面是 `udhcpc` 和 `dnsmasq` 配合的一段实际抓包摘录（动态池 `192.0.2.100～249`，命中静态分配的客户端拿到 `192.0.2.20`）：

| 消息 | 外层源与目的 | DHCP 字段 |
| --- | --- | --- |
| `DISCOVER` | `0.0.0.0:68` → `255.255.255.255:67` | 广播标志未置位 |
| `OFFER` | `192.0.2.1:67` → `192.0.2.20:68` | `yiaddr=192.0.2.20`，单播回复 |
| `REQUEST` | `0.0.0.0:68` → `255.255.255.255:67` | 选项 `50` 是 `.20`，选项 `54` 是 `.1` |
| `ACK` | `192.0.2.1:67` → `192.0.2.20:68` | 确认 `.20`，附掩码、网关、DNS 和租期 |
| 续租 `REQUEST` | `192.0.2.20:68` → `192.0.2.1:67` | `ciaddr=192.0.2.20`，没有选项 `50`、`54` |
| 续租 `ACK` | `192.0.2.1:67` → `192.0.2.20:68` | 确认继续使用 `.20` |

对照表里的两类 `REQUEST`：初次申请时源 IP 是 `0.0.0.0`、目的 IP 是全网广播，选项里带着 `50` 和 `54`；等客户端已经拿到 `.20`、触发续租时，源 IP 直接变成 `192.0.2.20` 单播发给 `192.0.2.1`，选项 `50` 和 `54` 也就不再出现。去客户端对照 `ip addr`、默认路由和 DNS，再到路由器租约文件里翻 `.20` 的记录，两边都能对上。[^rfc-renew] [^dnsmasq]

遇到设备拿不到地址，看抓包停在哪一步就能定位：
- **只见 `DISCOVER` 没见 `OFFER`**：先检查抓包网口对不对、服务端是不是没管这个网段，或者动态地址池已经分满了；
- **看见 `OFFER` 却没有 `ACK`**：看客户端有没有发 `REQUEST`、选中了谁，再找有没有 `NAK` 或翻服务器日志。OpenWrt 上 `dnsmasq` 默认把租约写在 `/tmp/dhcp.leases`（改过位置以 `leasefile` 为准），打开详细日志也能直接用 `logread -e dnsmasq` 对照收发记录。[^rfc-allocation] [^rfc-request] [^openwrt-server] [^dnsmasq]

一旦 `ACK` 落袋、IP 和默认路由都对得上，客户端也就拿到了选项 `6` 下发的 DNS 服务器地址。当这个地址指着 OpenWrt 自己的 LAN IP 时，后面的域名查询全都会先问到路由器头上——路由器自己能直接答出哪些名字，又会把哪些转去上游问？这就是下一篇 DNS 要讲的事。[^rfc-options] [^dnsmasq]

[^rfc-format]: [RFC 2131 §2：报文格式与字段](https://www.rfc-editor.org/rfc/rfc2131.html#section-2)。
[^rfc-allocation]: [RFC 2131 §3.1：分配新地址](https://www.rfc-editor.org/rfc/rfc2131.html#section-3.1)。
[^rfc-transport]: [RFC 2131 §4.1：UDP 端口、地址和报文发送条件](https://www.rfc-editor.org/rfc/rfc2131.html#section-4.1)。
[^rfc-server]: [RFC 2131 §4.3.1：服务器处理 DISCOVER](https://www.rfc-editor.org/rfc/rfc2131.html#section-4.3.1)，另见 §4.2 的客户端识别规则。
[^rfc-request]: [RFC 2131 §4.3.2：服务器处理不同状态的 REQUEST](https://www.rfc-editor.org/rfc/rfc2131.html#section-4.3.2)。
[^rfc-reuse]: [RFC 2131 §4.4.2：客户端复用已知地址](https://www.rfc-editor.org/rfc/rfc2131.html#section-4.4.2)。
[^rfc-renew]: [RFC 2131 §4.4.5：重新申请和延长租约](https://www.rfc-editor.org/rfc/rfc2131.html#section-4.4.5)。
[^rfc-options]: [RFC 2132：DHCP 选项的编码与含义](https://www.rfc-editor.org/rfc/rfc2132.html)。
[^ipv4-host]: [RFC 1122 §3.2.1.3：IPv4 特殊地址与受限广播](https://www.rfc-editor.org/rfc/rfc1122.html#section-3.2.1.3)。
[^acd]: [RFC 5227：IPv4 地址冲突检测](https://www.rfc-editor.org/rfc/rfc5227.html#section-2)。
[^luci-dhcp]: [LuCI 的 DHCP/DNS 配置页](https://github.com/openwrt/luci/blob/master/modules/luci-mod-network/htdocs/luci-static/resources/view/network/dhcp.js)。
[^luci-client]: [LuCI 的 DHCP 客户端协议设置](https://github.com/openwrt/luci/blob/master/modules/luci-base/htdocs/luci-static/resources/protocol/dhcp.js)，见 WAN 的高级选项。
[^openwrt-network]: [netifd 的 `interface-ip.c`](https://github.com/openwrt/netifd/blob/master/interface-ip.c)，见 `no_defaultroute` 和 `no_dns` 对路由及 DNS 的应用条件。
[^openwrt-server]: [OpenWrt 的 `dnsmasq.init`](https://github.com/openwrt/openwrt/blob/master/package/network/services/dnsmasq/files/dnsmasq.init)，见 `dhcp_add()`、静态分配、租约文件与日志选项。
[^openwrt-client]: [OpenWrt 的 netifd `dhcp.sh`](https://github.com/openwrt/openwrt/blob/master/package/network/config/netifd/files/lib/netifd/proto/dhcp.sh)，见 `proto_dhcp_setup()` 与 `proto_dhcp_renew()`。
[^openwrt-hook]: [OpenWrt 的 netifd `dhcp.script`](https://github.com/openwrt/openwrt/blob/master/package/network/config/netifd/files/lib/netifd/dhcp.script)，见 `bound`、`renew` 与 `setup_interface()`。
[^busybox]: [BusyBox `networking/udhcp/dhcpc.c`](https://github.com/mirror/busybox/blob/master/networking/udhcp/dhcpc.c)，见发送函数、接收模式切换和客户端状态处理。
[^dnsmasq]: [`dnsmasq` 官方手册](https://thekelleys.org.uk/dnsmasq/docs/dnsmasq-man.html)，见 `--dhcp-host`、`--dhcp-range` 与 `--log-dhcp`。
[^dnsmasq-recv]: [`dnsmasq` 的 `src/dhcp.c`](https://github.com/imp/dnsmasq/blob/master/src/dhcp.c)，见 `dhcp_packet()`。
[^dnsmasq-reply]: [`dnsmasq` 的 `src/rfc2131.c`](https://github.com/imp/dnsmasq/blob/master/src/rfc2131.c)，见 `dhcp_reply()`。
[^tcpdump]: [`tcpdump(1)`](https://www.tcpdump.org/manpages/tcpdump.1.html) 与 [`pcap-filter(7)`](https://www.tcpdump.org/manpages/pcap-filter.7.html)。
