---
title: "从OpenWRT到计网（十三）：防火墙"
published: 2026-12-07
section: learning
description: "从两个发往 TCP 8080 的包入手，看 OpenWrt 怎样选择入站、出站或转发路径，再用抓包分辨放行、拒绝和丢弃。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, 防火墙, Netfilter]
category: "计算机网络"
draft: false
lang: "zh-CN"
series:
  id: "openwrt-network"
  order: 13
  title: "防火墙"
---

## 包是给路由器的，还是请它帮忙转发

上一篇聊 [NAT](/posts/computer/network/从openwrt到计网十二连接跟踪与nat/) 时其实已经用过这个判断：从 WAN 口回来的包，目的 IP 写的是路由器的 WAN 口地址，但它在 `prerouting` 先被还原成了内网设备的 IP，然后再去查路由，所以最后走的是 `forward`。如果过完 `prerouting` 之后，包的目的地址依然是路由器自己的 IP，内核查完路由就会决定交给本机处理，让它走 `input`。[^hooks] [^ip-input] [^nat]

![网口收包经过 prerouting 和入站路由判断后走 input 或 forward，本机产生的报文走 output](./images/openwrt/firewall-filter/firewall-packet-paths.svg)

| 谁发给谁 | 去哪里查过滤规则 | 放行后 |
| --- | --- | --- |
| 访客电脑 → 网关的 `8080` | `input` | 交给路由器自己的 TCP 协议栈，由它查找监听端口 |
| 访客电脑 → 另一网段的服务器 `8080` | `forward` | 继续向服务器转发 |
| 路由器上的程序 → 外部服务 | `output` | 继续从选定的出口发出 |

`output` 很容易被误会成「所有从网口出去的包」——其实访客电脑经由路由器发给服务器的包，虽然最后也从某个网口出去了，走的仍是 `forward`；只有路由器本机进程自己发出去的包（比如它往上找上游查 DNS），才走 `output`。至于同一网桥里直接交换的二层帧，压根不经过 IP 路由，也就不会走到这条路径里。[^hooks] [^ip-output]

## 看区域时，先把方向读对

OpenWrt 在「网络 → 防火墙」里把接口分成不同的「区域（zone）」，方便把同一类接口放到同一套规则里管理。一个区域里可以放好几个逻辑网络，防火墙干活时靠的是数据包进出的网卡设备、子网这些条件来认人——至于 `wan`、`lan` 这些名字只是配置里的代号，不是按 IP 是不是公网地址来分的。[^luci-zones] [^fw4-model] [^fw3-zones]

每个区域都有「入站」「出站」「转发」三个开关：入站管的是从这个区域进来、找路由器本机的包；出站管的是路由器本机发往这个区域的包；转发则是同一个区域内部接口之间相互转发的默认动作。如果是两个不同区域之间的转发，就看专门配的区域间转发规则和全局默认策略。比如常见的 `lan` → `wan` 允许转发，意思只是允许 LAN 主动往 WAN 发起新连接；对面的回包一进门就被连接跟踪放行了，不需要反过来再开一条 `wan` → `lan` 的转发许可。[^fw4-model] [^fw4-ruleset] [^fw3-zones] [^fw3-defaults]

通信规则里的来源和目的填什么，也决定了这条规则会被塞进哪条链里。比如默认防火墙配置里常见的这几条条目：

| 通信规则 | 来源与目的 | 放行的对象 |
| --- | --- | --- |
| `Allow-Ping` | 来源 `wan`，目的为本机 | 指定的 IPv4 ICMP Echo Request |
| `Allow-ICMPv6-Input` | 来源 `wan`，目的为本机 | 规则列出的 ICMPv6 类型，例如 Packet Too Big |
| `Allow-ICMPv6-Forward` | 来源 `wan`，目的为任意转发区域 | 转发路径上匹配类型与其他条件的 ICMPv6 包 |

后两条都是放行 ICMPv6，但去的链完全不一样：目的写「本机」的，放的是发给路由器自己的包；目的写「任意区域」的，放的是要穿过路由器转去其他区域的包，两者管的是不同的路径。[^fw-default-config] [^luci-rules] [^fw4-model]

## 规则怎样得出结果

拿 `fw4` 的 `forward` 链来看规则是怎么一路往下匹配的：一进链先看连接跟踪状态 `ct state`，已经属于 `established` 或 `related` 的包当场直接放行；如果开了丢弃无效连接，也会在这里顺手把 `invalid` 拦下来。剩下的新包才会继续往下走——先按入接口跳进对应的来源区域链，再一条条核对目的区域、协议、地址和端口。规则按顺序匹配，只要命中了带 `accept`、`drop` 或 `reject` 的动作就立刻收工，不会再往下看；所以前面已经 `ACCEPT` 放行了，后面再补一条 `DROP` 也没用。[^fw4-ruleset] [^ct] [^nft]

![先匹配连接状态，再进入来源区域检查具体规则，未得到裁决则继续到链尾策略](./images/openwrt/firewall-filter/firewall-rule-match.svg)

读规则的时候顺着链往下走就行：遇到 `jump` 就钻进子链里看，要是子链里全没命中，还会退回原处接着往下匹配；`counter` 只负责计数、`log` 只负责记日志，都不算最终裁决，可以和放行、丢弃动作写在同一条规则里。如果从头到尾都没撞上任何一条带动作的规则，就会落到链尾的兜底策略。nftables 的基础链默认策略（`policy`）只认 `accept` 和 `drop`，不支持直接写 `reject`；OpenWrt 界面上看到的默认 `REJECT`，其实是基础链挂着 `policy drop`，再在链尾补一条拒绝规则来实现的。不过前面某条基础链给了 `accept`，只是说这条链放过它了，如果同一个 hook 上还挂了优先级更靠后的基础链，后面那条链依然能把它丢掉。[^nft-chains] [^nft] [^fw4-ruleset] [^fw4-model]

如果手头新加了一条规则却死活不见计数涨，先看一眼测试用的是不是旧连接。因为链一开头就已经把 `established` 放行了，老连接的数据包根本走不到下面你新加的规则那儿。测防火墙规则记得重开一条新连接，盯紧第一条包的计数变化。[^ct] [^fw4-ruleset]

## 从 LuCI 里的字段找到运行规则

假如只想放行访客网络去访问 LAN 里某一台机器的 TCP `8080`（比如 `198.51.100.80`），又不想把整个访客区到 LAN 的转发全打开，在 LuCI 里添一条从 `guest` 到 `lan` 的通信规则就行。界面上填的来源区域、目的区域、目的地址、协议、端口和动作，写到配置里就是这样：[^luci-rules] [^fw4-model]

```text title="/etc/config/firewall"
config rule
    option name 'Allow-Guest-App'
    option family 'ipv4'
    option src 'guest'
    option dest 'lan'
    option dest_ip '198.51.100.80'
    option proto 'tcp'
    option dest_port '8080'
    option target 'ACCEPT'
```

假设 `guest` 和 `lan` 区域绑定的网卡分别是 `guest0` 和 `lan0`。`fw4` 把上面那段配置展开成 nftables 规则后，会分成三段接力（下面省去了注释和其他规则）：[^fw4-ruleset] [^fw4-model] [^fw4-rule-template]

```text title="fw4 规则摘录"
chain forward {
    type filter hook forward priority filter; policy drop;
    ct state established,related accept
    iifname "guest0" jump forward_guest
}

chain forward_guest {
    ip daddr 198.51.100.80 tcp dport 8080 counter jump accept_to_lan
}

chain accept_to_lan {
    oifname "lan0" accept
}
```

![来源区域决定进入哪个转发子链，目的地址与 TCP 端口参与匹配，目的区域限制出接口](./images/openwrt/firewall-filter/firewall-uci-rule.svg)

这里面分工很细：目的 IP、协议和端口负责挑出具体服务，而跳进 `accept_to_lan` 之后，还得再核对一次出接口是不是真的属于 `lan` 区域（`oifname "lan0"`）。也就是说，包必须既匹配目标服务、路由算出来的出口又在 LAN 里，最终才会被放行。所以排查时别跑去 `input_guest` 链里翻（那是管发给路由器本机的），也别在 `forward_guest` 看到 `jump` 就以为一定放行了。如果路由器还在用旧版 `fw3`（iptables 后端），对应要看的链名则是 `FORWARD`、`zone_guest_forward` 和对应的目的区域链。[^fw4-rule-template] [^fw4-model] [^fw3-rules] [^fw3-zones]

## Linux 在哪里调用这些规则

顺着 Linux IPv4 协议栈往下看，这几个位置在代码里对应得清清楚楚：网口收到包后，`ip_rcv()` 先把它送进 `NF_INET_PRE_ROUTING`；过完 `prerouting`，`ip_rcv_finish()` 查路由确定去向，再经 `dst_input()` 分两条路——送给本机的进 `ip_local_deliver()`（触发 `NF_INET_LOCAL_IN`），需要转发的进 `ip_forward()`（触发 `NF_INET_FORWARD`）。平时写的 nftables 基础链就是挂在这些 hook 上的，一到路口，内核就调 `nft_do_chain()` 把链里的规则跑一遍。[^ip-input] [^ip-forward] [^nft-core] [^hooks]

![Linux IPv4 收包经 prerouting 后根据路由结果选择本机交付或转发，再分别进入 local in 和 forward hook](./images/openwrt/firewall-filter/firewall-ipv4-kernel.svg)

至于路由器自己发出去的包，从 `ip_local_out()` 进来，经 `__ip_local_out()` 走 `NF_INET_LOCAL_OUT`。之后无论是转发过来的包还是本机发出的包，出门前都会汇合到 `postrouting`。比如 LAN 访问 WAN 时，得先过了 `forward` 这一关，包才有机会走到上一篇讲的 `postrouting` 去改写源地址。[^ip-output] [^ip-forward] [^hooks]

## 拒绝、丢弃和没开服务，抓包怎么看

实际排查时最容易混淆的，是防火墙「拒绝（`REJECT`）」「丢弃（`DROP`）」和「服务端压根没开端口」。把这三种情况加上正常放行放到一起，在路由器的入口和出口同时抓包，再给转发规则挂上 `counter` 计数（假设只统计新连接首包），差异非常明显：放行且服务正常时，客户端完成握手并收到 `OK`（2 bytes）。[^nft] [^ct] [^tcp-reset]

| 路由器与服务端的处理 | 访客侧抓包 | 服务器侧抓包 | 规则命中 | 客户端 |
| --- | --- | --- | --- | --- |
| `ACCEPT`，服务在监听 | `SYN`、`SYN+ACK`，随后收到数据 | 看得到握手和数据 | 1 包 | 收到 `OK` |
| `REJECT`，明确返回 TCP `RST` | `SYN` 后收到 `RST+ACK` | 看不到这条 `SYN` | 1 包 | `ECONNREFUSED` |
| `DROP` | 只有 `SYN` 和重发，没有应答 | 看不到这条 `SYN` | 3 包 | 等待超时 |
| `ACCEPT`，服务未监听 | `SYN` 后收到 `RST+ACK` | `SYN` 到达，服务器发回 `RST+ACK` | 1 包 | `ECONNREFUSED` |

对比表里 `REJECT` 和「服务未监听」这两行，会发现一个很容易踩坑的现象：`REJECT` 拒掉、和放行后服务端没监听，客户端收到的报错一模一样，都是 `ECONNREFUSED`——甚至连回来的 `RST+ACK` 写着的源 IP 和端口都一模一样。想知道到底是路由器拦了还是服务器没开，直接去路由器出口那一侧抓包就行：看到 `SYN` 出去了就是服务器没监听，连 `SYN` 都没出去就是路由器拦的。至于 `DROP` 则什么都不回，客户端只能一直重发 `SYN` 直到超时，规则计数也会跟着每一次重发往上加（这里停在 3 包）。所以查问题时，入口抓包、出口抓包和规则 `counter` 三样对着看最稳。[^nft] [^nft-reject] [^tcp-reset]

```sh
# fw4：先看基础链，再进入来源区域；guest 要换成实际区域名。
nft -a list chain inet fw4 forward
nft -a list chain inet fw4 forward_guest

# fw3：查看 IPv4 filter 表和现有计数。
iptables-save -c -t filter

# 在两个终端分别抓入口与出口，只看该服务的 TCP 报文。
tcpdump -nni guest0 'tcp and host 198.51.100.80 and port 8080'
tcpdump -nni lan0 'tcp and host 198.51.100.80 and port 8080'
```

排查复杂规则时，加 `counter` 看命中数、或者加 `log` 打日志都很有用。不过 `log` 本身只是打印一条「包经过了这里」的记录，并不是裁决动作；另外如果想限制日志刷屏频率，千万别把限速和 `drop` 写在同一条规则里，不然超过频率限制的包匹配不上 `limit`，就会顺带着把后面的 `drop` 也跳过。[^nft] [^fw4-rule-template]

[^doc-addr]: [RFC 5737 §3：IPv4 文档示例地址](https://www.rfc-editor.org/rfc/rfc5737.html#section-3)
[^hooks]: [nftables 文档：Netfilter hooks 与报文路径](https://wiki.nftables.org/wiki-nftables/index.php/Netfilter_hooks)
[^nat]: [nftables 文档：有状态 NAT](https://wiki.nftables.org/wiki-nftables/index.php/Performing_Network_Address_Translation_(NAT))
[^ct]: [nftables 文档：连接跟踪元数据与 `ct state`](https://wiki.nftables.org/wiki-nftables/index.php/Matching_connection_tracking_stateful_metainformation)
[^nft-chains]: [nftables 文档：基础链、优先级与默认策略](https://wiki.nftables.org/wiki-nftables/index.php/Configuring_chains)
[^nft]: [Netfilter：`nft` 命令手册](https://netfilter.org/projects/nftables/manpage.html)
[^luci-zones]: [OpenWrt LuCI：防火墙区域配置表单](https://github.com/openwrt/luci/blob/master/applications/luci-app-firewall/htdocs/luci-static/resources/view/firewall/zones.js)
[^luci-rules]: [OpenWrt LuCI：通信规则配置表单](https://github.com/openwrt/luci/blob/master/applications/luci-app-firewall/htdocs/luci-static/resources/view/firewall/rules.js)
[^fw-default-config]: [OpenWrt firewall4：默认防火墙配置](https://github.com/openwrt/firewall4/blob/master/root/etc/config/firewall)
[^fw4-model]: [OpenWrt firewall4：区域、转发与通信规则解析](https://github.com/openwrt/firewall4/blob/master/root/usr/share/ucode/fw4.uc)
[^fw4-ruleset]: [OpenWrt firewall4：基础链与区域链模板](https://github.com/openwrt/firewall4/blob/master/root/usr/share/firewall4/templates/ruleset.uc)
[^fw4-rule-template]: [OpenWrt firewall4：地址、端口、日志与动作的规则模板](https://github.com/openwrt/firewall4/blob/master/root/usr/share/firewall4/templates/rule.uc)
[^fw3-defaults]: [OpenWrt firewall3：基础策略与连接状态规则](https://github.com/openwrt/firewall3/blob/master/defaults.c)
[^fw3-rules]: [OpenWrt firewall3：通信规则与链名](https://github.com/openwrt/firewall3/blob/master/rules.c)
[^fw3-zones]: [OpenWrt firewall3：区域与转发链](https://github.com/openwrt/firewall3/blob/master/zones.c)
[^ip-input]: [Linux `net/ipv4/ip_input.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_input.c)
[^ip-forward]: [Linux `net/ipv4/ip_forward.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_forward.c)
[^ip-output]: [Linux `net/ipv4/ip_output.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_output.c)
[^nft-core]: [Linux `net/netfilter/nf_tables_core.c`](https://github.com/torvalds/linux/blob/master/net/netfilter/nf_tables_core.c)
[^nft-reject]: [Linux `net/netfilter/nft_reject_inet.c`](https://github.com/torvalds/linux/blob/master/net/netfilter/nft_reject_inet.c)
[^tcp-reset]: [RFC 9293 §3.5.2：TCP 生成复位报文的条件](https://www.rfc-editor.org/rfc/rfc9293.html#section-3.5.2)
