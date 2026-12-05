---
title: "从OpenWRT到计网（三）：IPv4、子网与地址：读懂一个IP包"
published: 2026-12-05
section: blog
description: "用 OpenWrt 的 LAN 和 WAN 读懂 /24 与 /20，从一条回环抓包拆解 IPv4 首部，再对照 netifd 和 Linux 的收发路径。"
tags: [OpenWrt, Linux, 计算机网络, IPv4, 子网]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

[上一篇](/posts/computer/network/从openwrt到计网二以太网mac与网桥帧怎样经过br-lan/)说到，`br-lan` 里的网桥看的是以太网帧的目的 MAC。可在帧发出去之前，主机还得决定这个 MAC 应该填谁的。比如，电脑地址是 `192.168.10.23/24`，它访问 `192.168.10.80` 时可以直接找对方。目标如果换成 `192.168.11.80`，通常就得把帧交给网关。两个目标看起来只差一个数字，这个区别是怎么得出来的？

答案藏在 `/24` 里。先把这个前缀算清楚，再拆开一条 IPv4 报文，会发现接口配置里有一个很常见的字段，在线上的包里根本找不到：子网掩码。

## `/24` 表示保留开头 24 位

IPv4 地址有 32 位，平时分成四组，每组 8 位，用点分十进制书写。`/24` 意味着前 24 位是网络前缀，剩下 8 位用于区分这个前缀下的地址。把前缀所在的位写成 `1`，其余位写成 `0`，就得到子网掩码：`255.255.255.0`。`/24` 和这个掩码表达的是同一件事。CIDR（无类别域间路由）直接把前缀长度写在斜线后，不用从地址开头猜是 A、B 还是 C 类。[^cidr]

![将 IPv4 地址与子网掩码按位相与，保留前 24 位并把末 8 位归零](./images/openwrt/ipv4/address-bits.svg)

地址与掩码逐位做 AND（按位与）：掩码为 `1` 的位置保留原值，为 `0` 的位置清零。`192.168.10.23 & 255.255.255.0` 得到 `192.168.10.0`，所以电脑 A 的地址落在 `192.168.10.0/24`。

对两个目标地址各算一遍。`192.168.10.80` 得到同一个网络地址，`192.168.11.80` 则得到 `192.168.11.0`。这里用的是 **A 自己接口的掩码**。目标地址只是一串 32 位数字，A 不会事先向对方询问它配了多长的前缀。前缀也不随 IPv4 包发送；主机根据自己的路由状态决定怎么走。上面的比较解释的是普通直连子网，路由表如果装了更具体的条目，出口仍由实际选路结果决定。[^cidr] [^router-ip]

## `/20` 的边界落在一个字节中间

OpenWrt 的 LAN 常能看到 `/24`，WAN 拿到的前缀长度则由上游网络决定。设 LAN 使用 `192.168.10.1/24`，WAN 使用 `172.22.37.70/20`。LAN 的边界恰好在点号上，WAN 的边界到了第三组数字，只保留这一组的高 4 位。十进制 `37` 写成 `0010 0101`，与 `1111 0000` 做按位与，得到 `0010 0000`，也就是 `32`。

![对比 LAN 的 /24 和 WAN 的 /20，标出各自的网络地址、普通主机范围和广播地址](./images/openwrt/ipv4/subnet-ranges.svg)

| 接口地址 | 子网掩码 | 网络前缀 | 普通主机地址范围 | 子网广播地址 |
| --- | --- | --- | --- | --- |
| `192.168.10.1/24` | `255.255.255.0` | `192.168.10.0/24` | `192.168.10.1` 到 `192.168.10.254` | `192.168.10.255` |
| `172.22.37.70/20` | `255.255.240.0` | `172.22.32.0/20` | `172.22.32.1` 到 `172.22.47.254` | `172.22.47.255` |

`/20` 剩下 12 位：第三组低 4 位可以从 `0000` 变到 `1111`，因此第三组从 `32` 到 `47`；第四组则从 `0` 到 `255`。这一段有 $2^{12}=4096$ 个地址。在普通广播子网里，主机位全为 `0` 的地址表示这个子网，全为 `1` 的地址用于子网广播，剩下 4094 个普通主机地址。只看第三组是不是 `37` 会漏掉大半个网段；只看末尾是不是 `.0` 也会算错，例如 `172.22.40.0` 的主机位没有全为零，可以是这个 `/20` 里的主机地址。[^cidr] [^host-ip]

:::note[可用地址数并非总要减 2]
`/31` 按 RFC 3021 用于 IPv4 点对点链路时，两个地址都可以分给链路两端。`/32` 只标识一个 IPv4 地址，例如一条主机路由。[^point-to-point] [^cidr]
:::

### 私有地址和回环地址有各自的用途

表里的 LAN 和 WAN 都用了 RFC 1918 私有地址。三个私有前缀是 `10.0.0.0/8`、`172.16.0.0/12` 和 `192.168.0.0/16`。它们可以在内部网络中路由，但不在公网作为全局可达地址使用。WAN 是设备在网络中的角色，接在上游路由器后面时，同样可以拿到私有地址。`172` 开头也不全是私有地址，只有第二组在 `16` 到 `31` 之间才符合这里的 `/12`。[^private] [^special]

`127.0.0.0/8` 留给回环，`127.0.0.1` 是最常用的一个。发给它的包留在本机，通过回环设备 `lo` 交回协议栈。能收到回环应答，只能说明本机这条路径能通，用它判断网线或 WAN 是否正常没有意义。`255.255.255.255` 则是受限广播，作用范围在本地链路，不由路由器向外转发。它和表里的 `172.22.47.255` 不是同一个地址：后者是根据该 `/20` 的主机位算出来的子网广播地址。[^host-ip] [^special]

## 在 OpenWrt 里，前缀最后配给了谁

打开 LuCI 的「网络 → 接口」，编辑 LAN。在静态地址配置中，IPv4 地址对应 `ipaddr`，掩码对应 `netmask`，还可以填写 `broadcast`。下面这种写法把 `192.168.10.1/24` 配到 `br-lan` 上。`lan` 是 OpenWrt 的逻辑接口名，`br-lan` 才是内核看到的网络设备。[^luci-net] [^netifd-proto]

```text title="/etc/config/network"
config interface 'lan'
	option device 'br-lan'             # IPv4 地址挂到网桥设备上
	option proto 'static'
	option ipaddr '192.168.10.1'
	option netmask '255.255.255.0'      # 与 /24 含义相同
```

WAN 如果用 DHCP，`uci get network.wan.proto` 可以看到它的配置协议，不能靠 `uci get network.wan.ipaddr` 判断它有没有地址。应当把持久配置、逻辑接口状态、设备地址分开看：[^netifd-status] [^ip-address]

```sh
# 查看持久配置，分别确认 LAN 的设备、掩码与 WAN 的协议
uci get network.lan.device
uci get network.lan.netmask
uci get network.wan.proto

# 查看逻辑接口的运行状态，核对 l3_device 及 ipv4-address 中的 mask
ubus call network.interface.lan status
ubus call network.interface.wan status

# 按设备看内核中的 IPv4 地址；WAN 设备名以 l3_device 为准
ip -4 addr show dev br-lan
```

`ip addr` 的 `inet` 行把地址和前缀写在一起，例如 `192.168.10.1/24`。如果这一行还显示 `brd 192.168.10.255`，可以用前面的算法复算：保留前缀，把主机位补成 `1`。WAN 则照着运行状态里的 `l3_device` 查，再用实际前缀去算。WAN 尚未获得地址时，别把示例里的 `/20` 套上去。[^ip-address]

### netifd 怎样把前缀交给 Linux

静态协议的入口 `static_proto_setup()` 调用 `proto_apply_static_ip_settings()`。后者解析掩码和地址，把 IPv4 地址与前缀长度放入 `device_addr`，再加入接口的地址集合。地址更新时，`interface-ip.c` 对需要由 netifd 安装的新地址调用 `system_add_address()`；`system-linux.c` 再用 `RTM_NEWADDR` 通过 Netlink 告知内核。消息里的 `IFA_LOCAL` 是本机地址，`ifa_prefixlen` 是前缀长度，配置了广播地址时还会带上 `IFA_BROADCAST`。[^netifd-proto] [^netifd-system]

这里能看出为什么要再查 `ip addr`：UCI 保存的是配置意图，Netlink 这一步才请求 Linux 在指定设备上安装地址。如果地址或掩码解析失败，或者内核拒绝安装，配置文件有值也不会自动变成一个可用地址。[^netifd-proto] [^netifd-system]

## 从 `45` 开始读 IPv4 首部

在没有 VLAN 标签的 Ethernet II 帧中，看到 EtherType `0x0800`，后面装的就是 IPv4 包。如果直接在 `lo` 抓包，链路层封装由抓包接口决定；在 Wireshark 里展开 `Internet Protocol Version 4`，就能从 IPv4 首部开始读，没必要先猜它在捕获记录里的偏移。[^ether-ip] [^tcpdump]

![IPv4 首部按每行 32 位排列，分出地址、分片字段与可变长度选项](./images/openwrt/ipv4/ipv4-header.svg)

| 字段 | 位数 | 读包时要看什么 |
| --- | ---: | --- |
| Version / IHL | 4 / 4 | 版本是 `4`；IHL 是首部长度，以 4 字节为单位，取 `5` 时为 20 字节，取 `15` 时为 60 字节 |
| DSCP / ECN | 6 / 2 | DSCP 标记流量类别；ECN 可通告拥塞 |
| 总长度 | 16 | IPv4 首部加负载的字节数，不含链路层首部、填充或帧校验序列 |
| 标识 / 标志 / 分片偏移 | 16 / 3 / 13 | 标识参与重组；标志包含保留位、DF 和 MF；偏移以 8 字节为单位 |
| TTL | 8 | 限制包能经过多少跳；Linux 路由转发通常减 `1`，不足以再转发时丢弃 |
| 协议号 | 8 | 指定 IPv4 负载交给谁，例如 ICMP 为 `1`、TCP 为 `6`、UDP 为 `17` |
| 首部校验和 | 16 | 只覆盖 IPv4 首部；转发改变 TTL 后要更新这项校验和 |
| 源地址 / 目的地址 | 32 / 32 | 包里的两个 IPv4 地址，不附带掩码或端口 |
| 选项及填充 | 0 到 40 字节 | `IHL > 5` 时才有这部分，填充使整个首部按 4 字节对齐 |

把下面的 20 个字节当作抓包工具选中的 IPv4 首部。源和目的都是 `127.0.0.1`，负载是一个 ICMP 回显请求。表中的字段布局来自 IPv4 规范；服务字段的 DSCP、ECN 定义与实际协议号分别见对应规范和 IANA 登记表。[^ipv4-header] [^qos-bits] [^protocol-numbers]

```text
45 00 00 3c 30 58 40 00 40 01 0c 67 7f 00 00 01 7f 00 00 01
```

1. `45` 拆为高 4 位和低 4 位，分别是版本 `4` 与 IHL `5`，所以负载从 IPv4 起点偏移 20 字节处开始。
2. `00 3c` 按网络字节序读是 `0x003c`，即 60 字节。减去 20 字节首部，负载为 40 字节：8 字节 ICMP 回显首部加上 32 字节数据。[^echo]
3. `30 58` 是标识。后面的 `40 00` 则是标志与偏移共用的 16 位：DF 为 `1`、MF 为 `0`、偏移为 `0`，这个包没有分片，也不允许途中分片。
4. 再往后的 `40` 是 TTL，即 `64`；`01` 是 ICMP 协议号；`0c 67` 是首部校验和。最后两个 `7f 00 00 01` 分别是源、目的地址。

正好有两个 `40`，位置却不同。前一个 `40` 和后面的 `00` 要一起读，后一个 `40` 自成一字节。解析时先确定首部起点，再按字段宽度读，比对着值猜字段稳妥。校验和也可以用这 20 个字节复算：连同校验和字段一起按大端读成十个 16 位字，求和时把高位进位加回低 16 位，最后得到 `0xffff`。[^ipv4-header]

### 标识、DF、MF 和偏移怎么一起看

DF（Don't Fragment）为 `1` 表示不允许分片；MF（More Fragments）为 `1` 表示这个分片后面还有数据。分片偏移从**原始 IPv4 负载**开头算起，所以偏移字段写 `185` 表示这一片从原始负载的第 `1480` 字节偏移处开始。首片可以是 `MF=1, 偏移=0`，尾片可以是 `MF=0, 偏移>0`；只看到 MF 为 `0`，还不能认定整个包没有分片。[^ipv4-header] [^identification]

比如，20 字节首部加 2000 字节负载，要发到最大传输单元（MTU）为 1500 字节的链路。假定 DF 为 `0`、首部没有选项，常见的拆法是先装 1480 字节负载，余下 520 字节装进第二片。第一片总长度是 `1500`，`MF=1`，偏移 `0`；第二片总长度是 `540`，`MF=0`，偏移 `185`。目的端用源地址、目的地址、协议号和标识判断哪些分片属于同一个包，再按偏移重组。回环样本是 DF 为 `1` 的未分片包。它的标识虽然非零，也不能拿来数包；RFC 6864 不要求这类包用标识区分彼此。[^ipv4-header] [^identification]

## Linux 收到包后先检查什么

把镜头从抓包工具移到内核。下面画的是普通 IPv4 单播的主线，省略了可选钩子和快速路径；本机生成的包也不一定走同一个协议入口。[^linux-input] [^linux-output]

![Linux IPv4 接收路径分为本地交付和三层转发，本机发包经输出路径送出](./images/openwrt/ipv4/linux-ipv4-path.svg)

`ip_input.c` 里的 `ip_rcv()` 先调用 `ip_rcv_core()`。它确认缓冲区有最短首部、版本是 4、IHL 至少为 5，再检查是否读得到完整首部、首部校验和是否正确。最后按总长度核对数据：声明的长度大于收到的长度，包不完整；总长度比首部还小，字段自相矛盾；缓冲区若多了链路层填充，就裁到 IPv4 的总长度。[^linux-input]

通过这些检查后，内核继续处理接收钩子和路由。目标交给本机时，`ip_local_deliver()` 在需要时重组分片，再按协议号分发。需要三层转发时进入 `ip_forward()`：TTL 已经小于等于 `1` 的包不能再往前送；可以继续转发时，内核在转发路径上递减 TTL 并更新首部校验和。回环示例走本地交付，不会因为经过 `lo` 就走一次 `ip_forward()`。[^linux-input] [^linux-forward]

发自本机的包由相应的发送路径填写首部。以 `__ip_queue_xmit()` 为例，它填入版本、IHL、TTL、协议和地址等字段，然后调用 `ip_local_out()`；里面的 `__ip_local_out()` 填写总长度并计算首部校验和。包随后按已有的路由走输出路径，出口处还要考虑 MTU、分片条件和邻居封装。这也解释了前面那个容易混淆的地方：**地址写进包的首部，前缀留在本机的地址和路由状态里。**[^linux-output]

## 抓一条回环包，自己核对一次

在装有 `tcpdump` 的 Linux 或 OpenWrt 上，可以开两个终端。第一个终端先启动抓包，过滤到 `lo` 上的 IPv4 ICMP 回显请求，只取一条；`-w` 会把记录保存到文件，之后可以在 Wireshark 里打开。[^tcpdump]

```sh
# 只抓 lo 上的 IPv4 ICMP 回显请求，不把应答混进来
tcpdump -ni lo -c 1 -w ipv4-loopback.pcap 'ip and icmp and icmp[0] = 8'
```

第二个终端发一个回显请求。`-s 32` 指的是 ICMP 的数据长度，不包括 ICMP 首部：[^echo]

```sh
ping -c 1 -s 32 127.0.0.1
```

展开 IPv4 层，先找 IHL、总长度、协议号和两个地址。无选项的回显请求应当是 `20 + 8 + 32 = 60` 字节，协议号为 `1`，两个地址都是 `127.0.0.1`。标识、TTL、标志和校验和按捕获结果读，不必和上面的示例逐字节相同。回环包适合把首部读清楚；想看经过路由器的一跳如何改变 TTL，就得在路由输入和输出两侧比较同一条转发流量。[^ipv4-header] [^echo] [^linux-forward]

现在再回到开头的两次访问。`192.168.10.80` 落在电脑 A 的 `192.168.10.0/24`，`192.168.11.80` 不在里面。掩码让 A 看清了本地子网的边界，但它还要查路由才能知道包往哪里走。下一篇就接着看这一步：路由表给出下一跳，ARP 又怎样把下一跳的 IPv4 地址换成这一跳要用的目的 MAC。

## 参考资料

概念和讲解顺序参考了小林 coding 的《IP 基础知识全家桶》《断网了，还能 ping 通 127.0.0.1 吗？》和《Linux 系统是如何收发网络包的？》。协议字段和实现路径依据以下资料核对。

[^cidr]: [RFC 4632，第 3.1 节：CIDR 的前缀写法与地址块](https://www.rfc-editor.org/rfc/rfc4632.html#section-3.1)。
[^router-ip]: [RFC 1812，第 5.2.4 节：IPv4 路由器的下一跳确定与查表](https://www.rfc-editor.org/rfc/rfc1812.html#section-5.2.4)。
[^host-ip]: [RFC 1122，第 3.2.1.3 节：IPv4 特殊地址、回环与广播](https://www.rfc-editor.org/rfc/rfc1122.html)。
[^point-to-point]: [RFC 3021，第 2 节：点对点链路上的 `/31`](https://www.rfc-editor.org/rfc/rfc3021.html#section-2)。
[^private]: [RFC 1918，第 3 节：私有地址范围](https://www.rfc-editor.org/rfc/rfc1918.html#section-3)。
[^special]: [IANA IPv4 Special-Purpose Address Space：特殊用途 IPv4 地址登记表](https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry.xhtml)。
[^luci-net]: OpenWrt LuCI 的 [静态协议表单 `static.js`](https://github.com/openwrt/luci/blob/master/modules/luci-base/htdocs/luci-static/resources/protocol/static.js)。
[^netifd-status]: OpenWrt netifd 的 [`ubus.c`](https://github.com/openwrt/netifd/blob/master/ubus.c) 和 [`system-linux.c`](https://github.com/openwrt/netifd/blob/master/system-linux.c)，提供接口状态及设备操作入口。
[^netifd-proto]: OpenWrt netifd 的 [`proto-static.c`](https://github.com/openwrt/netifd/blob/master/proto-static.c) 与 [`proto.c`](https://github.com/openwrt/netifd/blob/master/proto.c)，包括静态协议入口、掩码解析与地址集合。
[^netifd-system]: OpenWrt netifd 的 [`interface-ip.c`](https://github.com/openwrt/netifd/blob/master/interface-ip.c) 与 [`system-linux.c`](https://github.com/openwrt/netifd/blob/master/system-linux.c)，包括地址更新与 Netlink 消息构造。
[^ip-address]: [iproute2 的 `ip-address(8)` 手册](https://man7.org/linux/man-pages/man8/ip-address.8.html)，说明设备地址、前缀及 `show` 的用法。
[^ether-ip]: [RFC 894：在以太网上传送 IPv4](https://www.rfc-editor.org/rfc/rfc894.html)。
[^ipv4-header]: [RFC 791，第 3.1 节：IPv4 首部格式](https://www.rfc-editor.org/rfc/rfc791.html#section-3.1)；Linux 的 [`struct iphdr`](https://github.com/torvalds/linux/blob/master/include/uapi/linux/ip.h)。
[^qos-bits]: [RFC 2474，第 3 节：差分服务字段](https://www.rfc-editor.org/rfc/rfc2474.html#section-3)；[RFC 3168，第 5 节：IPv4 和 IPv6 的 ECN 字段](https://www.rfc-editor.org/rfc/rfc3168.html#section-5)。
[^protocol-numbers]: [IANA Protocol Numbers：IPv4 协议号登记表](https://www.iana.org/assignments/protocol-numbers/protocol-numbers.xhtml)。
[^echo]: [RFC 792：ICMP 回显请求与应答](https://www.rfc-editor.org/rfc/rfc792.html)，见 Echo or Echo Reply Message。
[^identification]: [RFC 6864，第 4 节：IPv4 标识字段的语义](https://www.rfc-editor.org/rfc/rfc6864.html#section-4)。
[^linux-input]: Linux 的 [`ip_input.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_input.c)，关注 `ip_rcv_core()`、`ip_rcv_finish()` 和 `ip_local_deliver()`。
[^linux-forward]: Linux 的 [`ip_forward.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_forward.c) 与 [`include/net/ip.h`](https://github.com/torvalds/linux/blob/master/include/net/ip.h)，关注 `ip_forward()` 和 `ip_decrease_ttl()`。
[^linux-output]: Linux 的 [`ip_output.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_output.c)，关注 `__ip_queue_xmit()`、`__ip_local_out()`、`ip_finish_output()` 和 `ip_finish_output2()`。
[^tcpdump]: [tcpdump(8)](https://www.tcpdump.org/manpages/tcpdump.1.html) 与 [pcap-filter(7)](https://www.tcpdump.org/manpages/pcap-filter.7.html)，说明接口、捕获文件与过滤表达式。
