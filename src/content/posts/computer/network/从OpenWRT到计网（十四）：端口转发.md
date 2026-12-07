---
title: "从OpenWRT到计网（十四）：端口转发"
published: 2026-12-07
section: blog
description: "跟着一条 TCP 连接看 OpenWrt 怎样转发端口，再用抓包区分服务没监听、回包绕路、上游 NAT 和内网回环。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, NAT, TCP]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

OpenWrt 上明明配好了端口转发，把外面的 TCP `18080` 转给内网服务器的 `8080`。结果内网直连好好的，从外面一拨公网地址就超时。遇到这种情况别急着改规则，顺着第一个 `SYN` 查它卡在哪儿就行：它要么压根没走到 OpenWrt，要么已经进了服务器、只是回包绕开了路由器；要是你是站在内网里拨这个外部地址，那走的更是另一套路子。

## 包进来以后，先改目的地址再查路由

[上一篇](/posts/computer/network/从openwrt到计网十三防火墙/)讲过，发给路由器本机的包走 `input`，经过路由器转去别处的包走 `forward`。端口转发刚好卡在这两条路分岔之前：外面的客户端拨的是 OpenWrt WAN 口的 `203.0.113.5:18080`，但包刚一进门，路由器就在 `prerouting` 里做了目的 NAT（DNAT），把目的地址直接改成 `198.51.100.80:8080`，改完才去查路由。内核查完路由发现目的地在内网 LAN，就会把包送进 `forward`——所以防火墙过滤规则看到的，也是改写后的内网地址和 `8080` 端口。[^doc-ip] [^hooks] [^ip-input]

![WAN 收到发往 TCP 18080 的 SYN，OpenWrt 把它转给内网 TCP 8080，并在回程恢复外部地址和端口](./images/openwrt/port-forward/port-forward-wan.svg)

以外侧客户端 `203.0.113.20:51000` 发来的 `SYN` 为例，抓包时能看到这四段变化：

| 在哪里看 | 报文 | 来源 | 目的 |
| --- | --- | --- | --- |
| OpenWrt WAN 收包 | `SYN` | `203.0.113.20:51000` | `203.0.113.5:18080` |
| 服务器收包 | `SYN` | `203.0.113.20:51000` | `198.51.100.80:8080` |
| 服务器发包 | `SYN+ACK` | `198.51.100.80:8080` | `203.0.113.20:51000` |
| OpenWrt WAN 发包 | `SYN+ACK` | `203.0.113.5:18080` | `203.0.113.20:51000` |

因为这里只改了目的地址、没动源地址，服务器收到包时看到的还是外网客户端的真实 IP。这就要求回包也必须原路经过这台 OpenWrt（只要服务器把 OpenWrt 当默认网关就行）。要是服务器上有另一条更具体的路由把回包交给了别的网关、绕开了 OpenWrt，回包的源地址就没法还原成 `203.0.113.5:18080`，客户端苦等自己拨过的那个地址回 `SYN+ACK` 等不到，最后只能超时。[^nat] [^nat-core]

## LuCI 上填的是哪一段地址

打开 LuCI 的「网络 → 防火墙 → 端口转发」，一堆输入框其实分成两半：前半段用来认包（什么样的包进来才管），后半段用来改包（转到哪台机器哪个端口）。最容易填混的是 `src_port` 和 `src_dport`：`src_port` 是客户端发包时自己用的源端口，`src_dport` 才是客户端要连的路由器外部端口。[^luci] [^openwrt]

| LuCI 字段 | UCI 字段 | 这个例子里对应什么 |
| --- | --- | --- |
| 来源区域 | `src` | 包从 `wan` 区域进入 |
| 协议 | `proto` | 匹配 TCP，UDP 要单独匹配 |
| 源 IP 地址、源端口 | `src_ip`、`src_port` | 限制哪些客户端和源端口能命中；不限制时留空 |
| 外部 IP 地址、外部端口 | `src_dip`、`src_dport` | 改写前的目的地址 `203.0.113.5` 和端口 `18080` |
| 目标区域、内部 IP 地址、内部端口 | `dest`、`dest_ip`、`dest_port` | 目标区域为 `lan`，改写后的目的为 `198.51.100.80:8080` |
| 启用 NAT 回环、回环源 IP、反射区域 | `reflection`、`reflection_src`、`reflection_zone` | 是否为内侧访问生成反射规则、回环用哪个源地址、哪些区域能走回环 |

写成 `/etc/config/firewall` 配置就是下面这样。这里为了讲清楚匹配过程，在 `src_dip` 里写了固定的 WAN 地址；要是你的 WAN 口 IP 会动态变化，留空 `src_dip` 按外部端口匹配就行，写死旧地址一旦换了 IP 就会匹配不上。[^luci] [^openwrt] [^fw4-parse]

```text title="/etc/config/firewall"
config redirect
	option name 'TCP-18080-to-8080'
	option family 'ipv4'
	option src 'wan'
	option proto 'tcp'
	# 改写前的目的地址和端口。
	option src_dip '203.0.113.5'
	option src_dport '18080'
	# 改写后的目的地址和端口。
	option dest 'lan'
	option dest_ip '198.51.100.80'
	option dest_port '8080'
	option target 'DNAT'
	# 先只看 WAN 进来的连接。
	option reflection '0'
```

### 从配置到内核

到了 `fw4` 里，`parse_redirect()` 会把这条 `redirect` 拆成两步：先在 `prerouting` 的 `dstnat_wan` 链里匹配改写前的地址和端口、做 DNAT；然后在 `forward_wan` 里加一条 `ct status dnat accept`，把刚做过 DNAT 的连接直接放行（下面只摘出这两条关键规则，中间其他规则略去）。如果是旧版 `fw3`，原理也一样，只是换成 iptables 的 NAT 表做转换，过滤侧同样用连接跟踪的 DNAT 状态认出这类包并放行。[^fw4-parse] [^fw4-template] [^fw3]

```text title="fw4 规则摘录"
# dstnat_wan：检查改写前的地址和端口。
ip daddr 203.0.113.5 tcp dport 18080 dnat ip to 198.51.100.80:8080

# forward_wan：检查连接是否做过 DNAT。
ct status dnat accept
```

别看只有这两句，它们在不同关卡干活，缺一不可：`dnat` 命中只管改地址，改完之后内核还得查到去内网服务器的路由，并且经过 `forward_wan` 放行。如果 `forward` 链前面有别的规则把包拦了，它就根本走不到那条 `ct status dnat accept`。也正因为有这条自动放行，平时配端口转发不用把整个 `wan` 到 `lan` 的区域转发全打开。[^fw4-template] [^hooks]

再往内核源码里看一步：nftables 的 `nft_nat_eval()` 拿到目标地址后，交给 `nf_nat_setup_info()` 把转换后的元组反写进 conntrack 的回复方向——这样服务器用 `198.51.100.80:8080` 回包时，内核才认得出这是刚才那条外网连接；真正改包头则由 `nf_nat_packet()` 按 hook 和方向完成。和 SNAT 一样，一条连接只在第一个 `SYN` 经过时建映射，后面全靠 conntrack 记账，所以改完规则一定要用新连接来测，别盯着老连接等 NAT 规则计数涨。[^nft-nat] [^nat-core] [^nat]

## 先确认服务器在哪个地址上监听

端口转过来了却连不上，一个很常见的原因是服务只绑了本地回环 `127.0.0.1:8080`。这时候在服务器本机测试怎么测都能收到 `OK`（2 bytes），但从外面转进来的 `SYN`，目的地址写的是网卡 IP `198.51.100.80`——服务器协议栈一看没人监听这个地址的 `8080`，直接回一个 `RST+ACK`，客户端拿到 `ECONNREFUSED`。哪怕端口号一样，绑在 `127.0.0.1` 还是绑在网卡地址上，完全是两回事。[^linux-bind] [^tcp-input]

上服务器跑一句 `ss -ltn 'sport = :8080'` 就能看清它到底绑在哪个地址上：`127.0.0.1:8080` 只收本机回环流量，`198.51.100.80:8080` 只收发给这张网卡的流量，`0.0.0.0:8080` 才收本机所有 IPv4 地址的流量。Linux 内核在 `tcp_v4_rcv()` 里按目的 IP 和端口找监听 socket，找不到就会跳到 `no_tcp_socket` 分支直接回复位。光靠客户端报 `ECONNREFUSED` 分不清是防火墙拒的还是服务没绑对，但只要在服务器网卡上抓包看到 `SYN` 进来了、`RST+ACK` 出去了，就可以先把排查范围缩到服务器，回头查监听地址和本机防火墙。[^linux-bind] [^tcp-input] [^tcp]

```sh
# 在服务所在的系统或网络命名空间中查看。
ss -ltn 'sport = :8080'

# 服务要把包回到外侧客户端时，检查它会用哪个出口和下一跳。
ip route get 203.0.113.20
```

要是服务跑在 WSL 里，还得把 Windows 宿主机和 WSL 虚拟机当成两层看。默认 NAT 模式下，你在 Windows 上用 `localhost` 能打开服务，不代表局域网里别的机器连 Windows 的 LAN IP 也能通——如果端口转发指到 Windows 宿主机，还得在 Windows 上把连接继续转给 WSL；要是开了镜像网络，则要去查服务的监听地址和 Hyper-V 防火墙。最省事的排查顺序，是先拿同一局域网里的另一台设备直接连规则里填的内部地址和端口，确认这段能通，再去查 WAN 入口。[^wsl]

## 外面的 SYN 到得了 OpenWrt 吗

内网直连通了只说明服务本身正常，真要测端口映射，得从另一个网络往外连，同时在 OpenWrt 的 WAN 口盯紧 `SYN` 到底有没有进来。顺便看一眼 OpenWrt 的 WAN 口 IP：如果它是 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16` 这类私网地址，或者是运营商的 `100.64.0.0/10` 共享地址段，那外网根本直接路由不到这台 OpenWrt——就算查出来的公网 IP 跟域名对得上，那个公网地址其实也在上游设备手里。[^rfc1918] [^rfc6598]

![公网入口在 OpenWrt 时连接直接抵达 WAN；公网入口在上游时还要先经过上游网关](./images/openwrt/port-forward/port-forward-upstream.svg)

如果公网 IP 在你自己能控制的上游网关上，就得先由上游把外网端口转给 OpenWrt 的 WAN 口地址，再由 OpenWrt 往下转给服务器。注意这时候上游转发完、递给 OpenWrt 的 `SYN`，目的 IP 已经变成 OpenWrt 的私网 WAN 地址了，所以要在 OpenWrt 上填 `src_dip` 的话，得填它实际收到的这个私网地址。要是公网入口在运营商的共享 NAT 上，改 OpenWrt 管不到那一层，得确认上游是否提供可入站的 IPv4 或映射能力。[^rfc6598] [^openwrt] [^nat]

另外，别忘了确认客户端实际连的是不是你以为的那个 IP：可能域名的 `A` 记录还没更新，或者域名配了 `AAAA` 记录，客户端优先走了 IPv6，压根不会命中这条 IPv4 转发规则。排查时分别看清域名返回了什么、客户端选了哪个地址，再用外网客户端直接拨目标 IPv4 做对照，也能顺便避免拿内网 DNS 返回的内网地址去验证公网映射。[^dns] [^openwrt]

## 为什么在内网拨外部地址还要 NAT 回环

同一网段里的内网设备 `198.51.100.20`，本来直连 `198.51.100.80:8080` 就能直接通信。可一旦换成拨外部入口 `203.0.113.5:18080`，问题就来了：首先，包是从 LAN 口进来的，只挂在 WAN 上的 DNAT 规则根本管不到它；其次，就算在 LAN 侧也补上 DNAT、把目的改成了 `198.51.100.80:8080`，因为源地址还是同网段的 `198.51.100.20`，服务器回 `SYN+ACK` 时一看就在同一个局域网里，根本不经过 OpenWrt，直接甩回给客户端了。[^fw4-parse] [^nat] [^hairpin]

![内网回环中，只有 DNAT 时服务器直接回客户端；再加 SNAT 后服务器先回 OpenWrt，外部地址和端口得以还原](./images/openwrt/port-forward/port-forward-hairpin.svg)

这下就尴尬了：客户端正苦等 `203.0.113.5:18080` 给自己回包，结果莫名其妙收到一个 `198.51.100.80:8080` 发来的 `SYN+ACK`——对不上号，客户端不仅不认，还会给它回一个 `RST`，自己继续重发 `SYN` 直到超时。解法就是给这段回环流量再补一次 SNAT，把源地址改写成 OpenWrt 的 LAN 地址。这样服务器回包时就会发回给 OpenWrt，路由器在回程把两次转换一起还原，客户端看到的对端还是最初拨过去的 `203.0.113.5:18080`。[^hairpin] [^nat-core] [^tcp]

| 从同一 LAN 发起连接 | 服务器网卡看到的 SYN 来源 | 客户端网卡看到的 SYN+ACK 来源 | 结果 |
| --- | --- | --- | --- |
| 直连服务器 `8080` | `198.51.100.20:51001` | `198.51.100.80:8080` | 收到 `OK` |
| 外部入口，回环只有 DNAT | `198.51.100.20:51002` | `198.51.100.80:8080` | 原连接超时 |
| 外部入口，回环有 DNAT 和 SNAT | `198.51.100.1:51003` | `203.0.113.5:18080` | 收到 `OK` |

OpenWrt 把这套给内网补的规则叫「NAT 回环」，也叫 NAT 反射（NAT reflection）。在 `fw4` 的 `parse_redirect()` 里，它会给反射区域（没单独指定时就是目标区域）生成一对 DNAT 和 SNAT 规则；生成 IPv4 反射规则时，还会检查来源区域的动态伪装开关和可用地址。如果勾选了回环却没有规则生效，先核对这几项条件，以及客户端实际在哪个区域、拨的外部地址有没有匹配上。另外用内部地址做回环有个副作用：服务器日志里记到的客户端 IP 全会变成网关地址，分不出原本是哪台内网设备连过来的。[^luci] [^fw4-parse] [^openwrt]

如果只是为了内外网用同一个域名，也可以在内网 DNS 里把域名直接解析到服务器的 LAN 地址。这样内网流量不用绕路由器，服务器也能看到真实客户端 IP。不过 DNS 的 `A` 记录只管把域名变成 IPv4 地址，不会把客户端请求的 `18080` 改成 `8080`；要是内外端口不一样，内网访问就得用内网端口，或者干脆把内外网端口统一起来。[^dns]

## 顺着三个抓包位置找

排查端口转发不用靠猜，先确认客户端拨出去的 IP、端口和协议，重新发起一条新连接，然后在 OpenWrt 的 WAN 口和服务器网卡上同时开 `tcpdump` 对着看就行。记得两边过滤的端口不一样：WAN 口抓包过滤外部端口 `18080`，服务器这边得过滤内部端口 `8080`，别在两边都搜 `18080` 然后一看服务器没包就以为没转过去。[^hooks] [^nat]

```sh
# 在 OpenWrt 上执行。wan0 换成实际 WAN 三层设备。
tcpdump -ni wan0 'tcp port 18080'

# 在服务器上另开终端。eth0 换成服务所在的网卡。
tcpdump -ni eth0 'tcp port 8080'
```

![依次核对 WAN 的原始 SYN、服务器网卡的改写后 SYN 和 WAN 的还原后回包](./images/openwrt/port-forward/port-forward-evidence.svg)

| 看到的报文 | 接下来查哪里 |
| --- | --- |
| WAN 没收到 `SYN` | 核对抓包网卡、客户端连的地址、上游映射和入口防火墙。 |
| WAN 有 `SYN`，服务器没收到改写后的 `SYN` | 查 DNAT 匹配条件、转发过滤和到服务器的路由与邻居表；加抓 OpenWrt 的 LAN 口就能分清是卡在路由器里还是没发出去。 |
| 服务器收到 `SYN`，回 `RST+ACK` 或没反应 | 先看监听地址，再查服务器本机防火墙；抓到复位时确认是哪一端发出的。 |
| 服务器发出 `SYN+ACK`，WAN 看不到还原后的回包 | 查服务器给客户端选的下一跳，看回包有没有回到 OpenWrt、是否匹配到 conntrack。 |
| WAN 发出了还原后的 `SYN+ACK`，客户端还是连不上 | 到客户端那一侧看回包有没有送到，以及最后的 `ACK` 有没有发出。 |

核对规则时，`fw4 print` 能看配置生成了什么规则，`nft list ruleset` 能看内核里此刻真正装着什么，两份对照看最稳。要是抓包确认三次握手 `SYN`、`SYN+ACK`、`ACK` 都已经走通了，但服务还是报错（比如浏览器提示证书不匹配），那说明端口转发这层已经没问题了，可以把排查重心挪到应用层协议上。下一篇我们就顺着往下看 HTTP 和 TLS。[^fw4-cli] [^tcp]

[^doc-ip]: [RFC 5737：IPv4 Address Blocks Reserved for Documentation](https://www.rfc-editor.org/rfc/rfc5737.html)。
[^hooks]: [Netfilter Hooks：入站、路由、转发及 hook 优先级](https://wiki.nftables.org/wiki-nftables/index.php/Netfilter_hooks)。
[^ip-input]: [Linux `ip_input.c`：`ip_rcv()`、`ip_rcv_finish()`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_input.c)。
[^nat]: [Netfilter：有状态 NAT、DNAT 与 SNAT](https://wiki.nftables.org/wiki-nftables/index.php/Performing_Network_Address_Translation_(NAT))。
[^luci]: [OpenWrt LuCI：`forwards.js` 中的端口转发字段](https://github.com/openwrt/luci/blob/master/applications/luci-app-firewall/htdocs/luci-static/resources/view/firewall/forwards.js)。
[^openwrt]: [OpenWrt 防火墙配置：Redirects](https://openwrt.org/docs/guide-user/firewall/firewall_configuration#redirects)。
[^fw4-parse]: [OpenWrt firewall4：`parse_redirect()`](https://github.com/openwrt/firewall4/blob/master/root/usr/share/ucode/fw4.uc)。
[^fw4-template]: [OpenWrt firewall4：`ruleset.uc` 中的区域转发和 NAT 链](https://github.com/openwrt/firewall4/blob/master/root/usr/share/firewall4/templates/ruleset.uc)。
[^fw3]: [OpenWrt firewall3：`redirects.c` 中的 DNAT、过滤与回环规则](https://github.com/openwrt/firewall3/blob/master/redirects.c)。
[^nft-nat]: [Linux `nft_nat.c`：`nft_nat_eval()`](https://github.com/torvalds/linux/blob/master/net/netfilter/nft_nat.c)。
[^nat-core]: [Linux `nf_nat_core.c`：`nf_nat_setup_info()`、`nf_nat_packet()`](https://github.com/torvalds/linux/blob/master/net/netfilter/nf_nat_core.c)。
[^linux-bind]: [Linux `ip(7)`：`INADDR_LOOPBACK` 与 `INADDR_ANY`](https://man7.org/linux/man-pages/man7/ip.7.html)。
[^tcp-input]: [Linux `tcp_ipv4.c`：`tcp_v4_rcv()` 与 `no_tcp_socket`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp_ipv4.c)。
[^tcp]: [RFC 9293：TCP 连接、握手与复位处理](https://www.rfc-editor.org/rfc/rfc9293.html#section-3.5)。
[^wsl]: [Microsoft Learn：访问 WSL 中的网络应用](https://learn.microsoft.com/en-us/windows/wsl/networking)。
[^rfc1918]: [RFC 1918：Address Allocation for Private Internets](https://www.rfc-editor.org/rfc/rfc1918.html)。
[^rfc6598]: [RFC 6598：Shared Address Space](https://www.rfc-editor.org/rfc/rfc6598.html)。
[^dns]: [RFC 1035：A 记录](https://www.rfc-editor.org/rfc/rfc1035.html#section-3.4.1)；[RFC 3596：AAAA 记录](https://www.rfc-editor.org/rfc/rfc3596.html#section-2)。
[^hairpin]: [RFC 5382 §7.2：TCP NAT Hairpinning](https://www.rfc-editor.org/rfc/rfc5382.html#section-7.2)；本文的内网回环地址选择以 OpenWrt 的反射规则为例。
[^fw4-cli]: [OpenWrt firewall4：`fw4` 命令](https://github.com/openwrt/firewall4/blob/master/root/sbin/fw4)。
