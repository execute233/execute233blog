---
title: "从OpenWRT到计网（十二）：连接跟踪与NAT：多台设备怎样共用出口"
published: 2026-12-07
section: blog
description: "对照 LAN、WAN 和连接跟踪表，看 OpenWrt 怎样改写两条 TCP 连接，又怎样把回包送回各自的设备。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, NAT, Netfilter]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

两台设备同时连同一个服务器，凑巧都用了本地端口 `40001`。经过 OpenWrt 发出去以后，两条连接的源 IP 都变成了同一个 WAN 口地址。要是源端口还都留着 `40001`，服务器收到的五元组就完全撞车，分不出谁是谁了。对照 LAN 和 WAN 两侧的握手包，就能直接看到路由器是怎么解开这个冲突的：一条保留 `40001`，另一条被改成了 `31410`。[^nat] [^tcp-nat]

## 同一个出口地址，两个源端口

假设 OpenWrt 上开了一条常见的动态伪装（`masquerade`）规则：客户端 A 是 `192.0.2.10`，客户端 B 是 `192.0.2.11`，路由器 WAN 口地址是 `198.51.100.7`，它们一起去连远端的 `198.51.100.80:8080`。[^example-addrs] [^nat-guide] 两台设备虽然都绑了 `40001` 端口往外连，但在 LAN 口这一侧，源 IP 一个是 `.10`、一个是 `.11`，还分得清清楚楚：

![两条 TCP 流在 LAN 侧源端口相同，经过源 NAT 后共用 WAN 地址，外侧端口分别为 40001 和 31410](./images/openwrt/conntrack-nat/nat-shared-egress.svg)

| 报文 | LAN 侧 | WAN 侧 |
| --- | --- | --- |
| A 的 `SYN` | `192.0.2.10:40001` → `198.51.100.80:8080` | `198.51.100.7:40001` → `198.51.100.80:8080` |
| B 的 `SYN` | `192.0.2.11:40001` → `198.51.100.80:8080` | `198.51.100.7:31410` → `198.51.100.80:8080` |
| 回给 A 的 `SYN+ACK` | `198.51.100.80:8080` → `192.0.2.10:40001` | `198.51.100.80:8080` → `198.51.100.7:40001` |
| 回给 B 的 `SYN+ACK` | `198.51.100.80:8080` → `192.0.2.11:40001` | `198.51.100.80:8080` → `198.51.100.7:31410` |

只改 IP 地址叫基本 NAT，像家用路由这样把 IP 和端口一起改掉的，叫 NAPT；因为这里改的是出站报文的源头信息，所以也叫源 NAT（SNAT）。[^nat]

你会发现路由器并不是见一个端口就改一个：A 先一步连出去时，`40001` 还没被占，所以外侧顺手沿用了 `40001`；轮到 B 出站时，如果也留着 `40001`，那它和 A 的「协议、源 IP、源端口、目的 IP、目的端口」这五样就全撞一块了，路由器只好给 B 另挑一个空闲端口，比如这里的 `31410`。不过，只有连同一对目标地址、端口和协议时才会撞车——要是 B 连的是另一台服务器，五元组不重复，外侧照样能留着 `40001` 不改。[^tcp-nat] [^nat-core]

改完 IPv4 地址，IP 首部校验和得跟着重算。TCP 校验和也不只算 TCP 自己那部分，还把包含源、目的 IP 的伪首部算了进去。所以哪怕 A 的源端口没变，只要源 IP 换成了 WAN 口地址，IP 校验和跟 TCP 校验和就都得改；B 的源端口也变了，计算时还得把新端口算进去。等到回包回来、路由器把目的地址和端口还原回去，校验和同样得再改一次。[^nat] [^nat-proto]

## 用回包找到原来的设备

出站时把地址改了，那服务器回包时只认 `198.51.100.7`，路由器怎么知道该转回给 `.10` 还是 `.11`？靠的就是连接跟踪（conntrack）里记的账。

conntrack 会给每条连接建一条记录，里面写着两组地址和端口，分别对应「原始方向」和「回复方向」。客户端先主动往外发包，所以「客户端 → 服务器」这一路叫原始方向；「服务器 → 路由器 WAN 口」这一路叫回复方向，记的是路由器等会儿在 WAN 口上真正会等到的包是什么样。[^ct-meta] [^ct-core] [^nat-core]

下面把两条连接都还连着时 `conntrack -L` 查出来的记录拆开来写，方便看清这两组字段：

```text
A  ESTABLISHED [ASSURED]
   原始方向  src=192.0.2.10     dst=198.51.100.80  sport=40001 dport=8080
   回复方向  src=198.51.100.80  dst=198.51.100.7   sport=8080  dport=40001

B  ESTABLISHED [ASSURED]
   原始方向  src=192.0.2.11     dst=198.51.100.80  sport=40001 dport=8080
   回复方向  src=198.51.100.80  dst=198.51.100.7   sport=8080  dport=31410
```

拿 B 来对照一下就明白了：出站时路由器把源改成 `198.51.100.7:31410` 发给服务器，同时就在 B 的「回复方向」里提前登记好了——等会儿只要看见 `198.51.100.80:8080` 发回给 `198.51.100.7:31410` 的包，就直接对照同一条记录的「原始方向」，把目的地址和端口还原回 `192.0.2.11:40001` 送进内网。所以内网设备主动往外连的时候，不用专门给 `31410` 配端口转发规则，回包靠这张表就能自动回家；外网想主动连进内网，才需要另外配目的 NAT（DNAT）和放行规则。[^nat] [^ct-meta] [^nat-core]

## 改写发生在路由查找的哪一边

一个包穿过路由器时，会依次经过 Netfilter 的几个钩子点（hook）。从 LAN 进来的 `SYN` 包，一进门先在 `prerouting` 登记进 conntrack；接着内核按目的地址查路由表，确定要从 WAN 口转出去，走过 `forward` 的防火墙检查；最后到了临出门的 `postrouting`，才做源 NAT 把源地址和端口改掉。放到最后一步才改，是因为只有查完路由，内核才知道包到底要从哪个网口出去，后面的 `masquerade` 也才能照着这个出接口自动挑对应的 IP。[^hooks] [^fw4] [^nat-guide] [^masq]

![出站在路由查找之后改写源地址和端口，回包在路由查找之前还原目的地址和端口](./images/openwrt/conntrack-nat/nat-hooks.svg)

回包过来的顺序刚好反过来：WAN 口收到 `SYN+ACK` 之后，还没查路由呢，在 `prerouting` 里就先被 conntrack 认出了回复方向，并且当场把目的地址改回了 `192.0.2.11:40001`。这样紧接着往后查路由时，内核看到的目的地已经是内网的客户端 B，就会直接走 `forward` 转回 LAN 口。要是等到查完路由再还原，查路由那会儿目的 IP 还是路由器自己的 WAN 口地址，内核就会以为这是发给路由器本机的包，根本转不进内网。

一条连接只在第一个包经过时匹配 NAT 规则、定好怎么映射，后面整条流的包都直接照着 conntrack 里已经建好的记录去改。所以平时改完 NAT 规则想验证效果，旧连接是看不出变化的，得重新发起一条新连接才行。[^hooks] [^nat-guide] [^nat-core]

## 三种「已建立」各自在哪看

[上一篇](/posts/computer/network/从openwrt到计网十一tcp关闭与异常finrst和time_wait/)里我们用 `ss` 看过本机 TCP 连接的状态。但 OpenWrt 在这里只是帮忙转发，这两条连接既不是连向路由器自己的，也不是路由器发起的，所以在 OpenWrt 上跑 `ss` 根本找不到对应的 socket，只有 `conntrack -L` 能看到它们。

写 nftables 规则时经常看到 `ct state established`，它和 `conntrack -L` 里打印出来的 TCP 状态（比如 `ESTABLISHED`）虽然名字看着像，但压根不是一回事。[^ct-meta] [^ct-man] [^ct-tcp]

| 在哪里看 | 状态描述的对象 |
| --- | --- |
| 客户端或服务端的 `ss` | 本机 TCP 端点的状态，例如 `ESTAB`、`CLOSE-WAIT` |
| 路由器的 `conntrack -L` | 路由器根据经过的 TCP 报文维护的协议跟踪状态，例如 `ESTABLISHED`、`TIME_WAIT` |
| nftables 的 `ct state` | 当前包的连接跟踪分类，例如 `new`、`established`、`related`、`invalid` |

抓一个握手瞬间的包就能看出区别：服务器刚把第二步的 `SYN+ACK` 发回来、客户端的最后一个 `ACK` 还没发出去时，对于 `ct state` 来说，因为路由器已经见过「去」和「回」两个方向的包了，这条连接就已经算 `established`；可这时候 `conntrack -L` 里的 TCP 协议跟踪状态其实还停在 `SYN_RECV`，并没有进入 `ESTABLISHED`。断开连接时也一样，两边程序可能早就退出了，路由器上的 `conntrack -L` 却还会挂着一条 `TIME_WAIT`，等它自己的超时计时器走完才清理。说白了，路由器里的 conntrack 只是个旁观者——它既读不到两端本机的 socket 状态，也不会替谁去确认 `FIN`，全靠一路看过去的包来推算进度。[^ct-meta] [^ct-core] [^ct-tcp] [^ct-timeouts]

## OpenWrt 的动态伪装如何变成内核规则

打开 LuCI 的「网络 → 防火墙」，点开 WAN 区域的编辑页面，就能看到「IPv4 动态伪装」开关，以及按来源、目的子网限制伪装范围的选项。写到 `/etc/config/firewall` 配置文件里，对应的就是 `masq`、`masq_src` 和 `masq_dest` 这几个参数：

```text title="/etc/config/firewall"
config zone
    option name 'wan'
    list network 'wan'
    option masq '1'
    list masq_src '192.0.2.0/24'
```

`masq_src` 只管「哪些来源的包出了 WAN 口要做地址改写」，至于包能不能从 LAN 转发到 WAN，还得看防火墙的转发规则放不放行。路由器 WAN 口拿到的也不一定是公网 IP（比如前面还接了光猫，或者运营商做了 CGNAT）；如果上游还做了一层 NAT，远端服务器最终看到的就会是上游改写过后的地址。[^luci] [^fw4] [^nat]

界面上叫「动态伪装」，到了 nftables 里对应的动作就是 `masquerade`，它本质上也是一种 SNAT。和写死目标 IP 的 `snat to 198.51.100.7` 不同，`masquerade` 会自动去查出接口当前的 IP，哪怕 WAN 口重新拿了个新 IP，规则也不用跟着改，很适合出口地址会变动的场景。在使用 `fw4` 的 OpenWrt 上，模板 `ruleset.uc` 会把源 NAT 的基础链 `srcnat` 挂到 `postrouting` 上，再按出接口跳到对应区域的 `srcnat_wan` 链；而 `zone-masq.uc` 则负责把你配的子网限制翻译成地址匹配条件，最后加上一句 `masquerade`。[^nat-guide] [^fw4] [^masq-template] [^masq]

![UCI 的动态伪装配置由 fw4 展开为 nftables 规则，再由 Linux Netfilter 选择地址并建立映射](./images/openwrt/conntrack-nat/nat-fw4-kernel.svg)

顺着内核源码往下看，配置和真正改包的动作就是在这里接上的：

| 代码 | 在这条流上做什么 |
| --- | --- |
| `nf_conntrack_in()` → `resolve_normal_ct()` | 从包里抽出元组去查表。首包查不到就新建一条连接跟踪记录；回包则直接命中对应记录的回复方向。[^ct-core] |
| `nft_masq_eval()` → `nf_nat_masquerade_ipv4()` | 执行 `masquerade`，根据出接口和下一跳挑出要用的 IPv4 源地址，再交给通用 NAT 逻辑。[^nft-masq] [^masq] |
| `nf_nat_setup_info()` → `nf_conntrack_alter_reply()` | 避免五元组撞车并选定转换后的元组，同时把记录里的回复方向更新成 WAN 口上能匹配到的样子。[^nat-core] |
| `nf_nat_packet()` | 按 hook 和方向真正去改包头、算校验和；遇到回包时，就在 `prerouting` 把目的地址和端口改回 LAN 侧的值。[^nat-core] [^nat-proto] |

## 抓同一条流的两侧

动手抓包排查之前，先确认规则真的生效了。在 OpenWrt 上，`fw4 print` 能看出配置生成出来的规则长什么样，而 `nft list chain` 查的是此刻内核里实际加载的链，两下对照着看心里就有数了。确认好规则再开两个终端同时抓包，一个盯 LAN 口，一个盯 WAN 口。下面命令里的 `br-lan` 和 `wan0` 只是示例网卡名，运行前记得换成你路由器实际的接口；WAN 口叫什么，可以跑一下 `ubus call network.interface.wan status`，看里面的 `l3_device` 字段。[^fw4-cli] [^nft-man] [^netifd]

```sh
# 先核对实际生效的源 NAT 链。
nft list chain inet fw4 srcnat
nft list chain inet fw4 srcnat_wan

# 分两个终端运行，只看发往示例服务端以及从它返回的 TCP 报文。
tcpdump -nni br-lan 'tcp and host 198.51.100.80 and port 8080'
tcpdump -nni wan0 'tcp and host 198.51.100.80 and port 8080'

# 在连接还打开时，按原始方向的目的地址和端口筛选。
conntrack -L -f ipv4 -p tcp --orig-dst 198.51.100.80 --dport 8080
```

让 A、B 两台设备都先绑死源端口 `40001` 连上同一个服务端，A 发 1 byte 的 `A`，B 发 1 byte 的 `B`，服务端各自回 4 bytes 的 `OK A` 和 `OK B`，然后先保持连接别关。直接去翻刚才的抓包和 `conntrack -L` 记录，你会发现路由器根本不需要管包里装的是 `A` 还是 `B`，只凭回复方向记好的那组地址和端口，就能稳稳把 `OK A` 和 `OK B` 送回各自的设备。[^nat] [^ct-man]

以后再遇到转发不通的问题，顺着这条链路从第一条 `SYN` 查起就行：LAN 口抓到了包但 WAN 口没出去，先查路由表和转发规则；WAN 口已经发出去了却没等来回包，再查服务端和上游；WAN 口明明收到回包了、LAN 口却不见踪影，就去对照 `conntrack` 的回复方向和回程转发规则。

同样是从网口进来的包，OpenWrt 怎么分清哪些是发给路由器自己的、哪些只是路过要转发的，又分别在哪个关卡决定放还是拦？下一篇我们就接着看这件事。[^hooks]

[^nat]: [RFC 3022 §2、§3、§4：Traditional IP Network Address Translator](https://www.rfc-editor.org/rfc/rfc3022.html)
[^tcp-nat]: [RFC 5382 §4.1：TCP NAT 的地址与端口映射](https://www.rfc-editor.org/rfc/rfc5382.html#section-4.1)
[^example-addrs]: [RFC 5737 §3：IPv4 文档示例地址](https://www.rfc-editor.org/rfc/rfc5737.html#section-3)
[^ct-meta]: [nftables 文档：连接跟踪元数据、方向和 `ct state`](https://wiki.nftables.org/wiki-nftables/index.php/Matching_connection_tracking_stateful_metainformation)
[^ct-man]: [Netfilter：`conntrack` 命令手册](https://netfilter.org/projects/conntrack-tools/conntrack-manpage.html)
[^ct-core]: [Linux `net/netfilter/nf_conntrack_core.c`](https://github.com/torvalds/linux/blob/master/net/netfilter/nf_conntrack_core.c)
[^ct-tcp]: [Linux `net/netfilter/nf_conntrack_proto_tcp.c`](https://github.com/torvalds/linux/blob/master/net/netfilter/nf_conntrack_proto_tcp.c)
[^ct-timeouts]: [Linux 内核文档：连接跟踪的协议超时](https://docs.kernel.org/networking/nf_conntrack-sysctl.html)
[^hooks]: [nftables 文档：Netfilter hooks 与优先级](https://wiki.nftables.org/wiki-nftables/index.php/Netfilter_hooks)
[^nat-guide]: [nftables 文档：有状态 NAT、SNAT 和 masquerade](https://wiki.nftables.org/wiki-nftables/index.php/Performing_Network_Address_Translation_(NAT))
[^nft-man]: [Netfilter：`nft` 命令手册](https://netfilter.org/projects/nftables/manpage.html)
[^luci]: [OpenWrt LuCI：防火墙区域的设置表单](https://github.com/openwrt/luci/blob/master/applications/luci-app-firewall/htdocs/luci-static/resources/view/firewall/zones.js)
[^fw4]: [OpenWrt firewall4：`fw4.uc`](https://github.com/openwrt/firewall4/blob/master/root/usr/share/ucode/fw4.uc) 与 [规则集模板 `ruleset.uc`](https://github.com/openwrt/firewall4/blob/master/root/usr/share/firewall4/templates/ruleset.uc)
[^fw4-cli]: [OpenWrt firewall4：`fw4` 命令入口](https://github.com/openwrt/firewall4/blob/master/root/sbin/fw4)
[^netifd]: [OpenWrt netifd：`ubus` 接口状态与 `l3_device`](https://github.com/openwrt/netifd/blob/master/ubus.c)
[^masq-template]: [OpenWrt firewall4：区域伪装规则模板 `zone-masq.uc`](https://github.com/openwrt/firewall4/blob/master/root/usr/share/firewall4/templates/zone-masq.uc)
[^nft-masq]: [Linux `net/netfilter/nft_masq.c`](https://github.com/torvalds/linux/blob/master/net/netfilter/nft_masq.c)
[^masq]: [Linux `net/netfilter/nf_nat_masquerade.c`](https://github.com/torvalds/linux/blob/master/net/netfilter/nf_nat_masquerade.c)
[^nat-core]: [Linux `net/netfilter/nf_nat_core.c`](https://github.com/torvalds/linux/blob/master/net/netfilter/nf_nat_core.c)
[^nat-proto]: [Linux `net/netfilter/nf_nat_proto.c`](https://github.com/torvalds/linux/blob/master/net/netfilter/nf_nat_proto.c)
