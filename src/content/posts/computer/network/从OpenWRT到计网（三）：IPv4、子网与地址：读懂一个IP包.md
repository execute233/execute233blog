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

[上一篇](/posts/computer/network/从openwrt到计网二以太网mac与网桥帧怎样经过br-lan/)聊完 `br-lan` 时留了个问题：电脑准备往外发帧之前，怎么知道目的 MAC 该填对方自己的，还是填网关的？

拿一个具体例子来看：假设电脑 A 的地址是 `192.168.10.23/24`，它访问 `192.168.10.80` 时可以直接找对方；可一旦目标换成 `192.168.11.80`，就得先把帧交给网关。两个目标 IP 看起来只差一个数字，电脑是怎么分辨「同网段」还是「跨网段」的？

答案就藏在 `/24` 里。先把子网前缀的计算摸清楚，再去抓一条真实的 IPv4 包拆开看，你会发现一个很有意思的反差：我们在路由器接口里天天填的**子网掩码**，在真正跑在网线上的 IP 包里根本找不到。

## `/24` 表示保留开头 24 位

IPv4 地址一共 32 位，平时为了方便看，每 8 位分成一组，写成点分十进制（比如 `192.168.10.23`）。后面跟着的 `/24`，意思是**前 24 位是网络前缀，标明「在哪个网段」；剩下的 8 位是主机位，用来编号「这个网段里的哪台设备」**。

如果把这 32 位里属于前缀的位全写成 `1`，其余主机位全写成 `0`，换算回点分十进制就是常见的子网掩码 `255.255.255.0`。所以 `/24` 和 `255.255.255.0` 说的是同一件事。以前按 IP 开头硬划成 A、B、C 类网段太死板，现在都用 CIDR（无类别域间路由），直接拿斜线加前缀长度标边界，省事得多。[^cidr]

![将 IPv4 地址与子网掩码按位相与，保留前 24 位并把末 8 位归零](./images/openwrt/ipv4/address-bits.svg)

判断两个地址是不是同一个网段，做法很机械：拿 IP 地址和子网掩码逐位做按位与（AND）运算——掩码为 `1` 的位原样保留，为 `0` 的位全部清零。算一下 `192.168.10.23 & 255.255.255.0`，末尾的 `.23` 被清零，结果是 `192.168.10.0`。这说明电脑 A 落在 `192.168.10.0/24` 这个网段里。

用同样的方法去套开头那两个目标地址：`192.168.10.80` 算出来也是 `192.168.10.0`，跟电脑 A 在同一个网段，直接发过去就行；`192.168.11.80` 算出来是 `192.168.11.0`，前缀对不上，就得交给网关去转。

注意，这里用来做按位与的是**电脑 A 自己网卡上的掩码**。包发出去之前，目标 IP 在 A 眼里只是一串 32 位的数字，IPv4 包里不带掩码，A 也不可能先发消息问对方「你那头配的是 `/24` 还是 `/20`」。电脑只能拿自己身上的子网掩码，划出本地直连网段的范围来决定往哪送。[^cidr] [^router-ip]

## `/20` 的边界落在一个字节中间

`/24` 刚好卡在第三个点号上，看着像「前三段不变、最后一段变」，很容易让人偷懒。可一到 OpenWrt 的 WAN 口，前缀长度由上游网络决定，经常会撞见不是 8 的整数倍的掩码。

比如 LAN 用着常见的 `192.168.10.1/24`，而 WAN 从上游光猫或校园网拿到了 `172.22.37.70/20`。`/20` 怎么拆？20 位等于前两组各 8 位全占满，再到第三组里借高 4 位（`8 + 8 + 4 = 20`），边界正好落在第三组数字的中间。对应的第三组掩码二进制是 `1111 0000`（也就是 `240`），所以 `/20` 换算成子网掩码就是 `255.255.240.0`。

把第三组的 `37` 写成二进制 `0010 0101`，和 `1111 0000` 做按位与，低 4 位全被抹成 `0`，剩下 `0010 0000`，也就是十进制的 `32`。所以 `172.22.37.70/20` 所在的网络地址不是 `172.22.37.0`，而是 `172.22.32.0/20`。

![对比 LAN 的 /24 和 WAN 的 /20，标出各自的网络地址、普通主机范围和广播地址](./images/openwrt/ipv4/subnet-ranges.svg)

| 接口地址 | 子网掩码 | 网络前缀 | 普通主机地址范围 | 子网广播地址 |
| --- | --- | --- | --- | --- |
| `192.168.10.1/24` | `255.255.255.0` | `192.168.10.0/24` | `192.168.10.1` 到 `192.168.10.254` | `192.168.10.255` |
| `172.22.37.70/20` | `255.255.240.0` | `172.22.32.0/20` | `172.22.32.1` 到 `172.22.47.254` | `172.22.47.255` |

这个 `/20` 网段一共留出 12 位主机位，包含 $2^{12}=4096$ 个地址：第三组的低 4 位可以从 `0000` 变到 `1111`（对应十进制 `32` 到 `47`），第四组的 8 位可以从 `0` 变到 `255`。主机位全 `0`（`172.22.32.0`）代表这个网段本身，全 `1`（`172.22.47.255`）是子网广播地址，中间这 4094 个才能分给设备用。[^cidr] [^host-ip]

算这种跨字节的子网最容易踩两个坑：一是只盯着第三组是不是 `37`，漏掉 `32` 到 `47` 这整整 16 段；二是习惯性地拿「末尾是不是 `.0` 或 `.255`」当判断标准。其实在 `172.22.32.0/20` 里，`172.22.40.0` 虽然以 `.0` 结尾，但第三组 `40`（`0010 1000`）的低 4 位并不是全零，它是一个完全合法的普通主机地址；同理，`172.22.32.255` 在这个网段里也不是广播地址，真正的广播地址要到 `172.22.47.255`。

:::note[不是所有子网都要减 2]
平时算可用 IP 习惯减 2（去掉网络地址和广播地址），但有两种特殊写法例外：点对点链路按 RFC 3021 可以配 `/31`，一共 2 个地址，链路两端一人一个刚好够用；而 `/32` 只代表某一个单独的 IP（比如一条主机路由）。[^point-to-point] [^cidr]
:::

### 私有地址和回环地址有各自的用途

上面例子里的 LAN（`192.168.10.1`）和 WAN（`172.22.37.70`）用到的都是 RFC 1918 规定的私有地址。IPv4 一共划出了三段私有前缀：`10.0.0.0/8`、`172.16.0.0/12` 和 `192.168.0.0/16`。这些地址只能在自家内网或校园网、公司内网里用，上了公网路由器是不认的。[^private] [^special]

这里顺带提两个常见误区：一个是以为 WAN 口拿到的就一定是公网 IP，其实 WAN 只代表「朝向上游」，路由器接在光猫或校园网后面时，WAN 口拿个 `172.22.x.x` 这种内网地址太正常了；另一个是以为 `172` 开头全都是私有地址——其实只有第二组在 `16` 到 `31` 之间才算，像 `172.32.x.x` 就不属于私有地址了。

另外还有两个经常碰到的特殊地址，也顺手划清边界：
- **回环地址 `127.0.0.0/8`**：最常用的是 `127.0.0.1`。发给它的包根本不会出网线，直接从本机的回环设备 `lo` 原路绕回协议栈。所以 `ping 127.0.0.1` 能通，顶多说明本机协议栈还活着，网线插没插、WAN 口通不通，它一概管不着。
- **受限广播 `255.255.255.255`**：这是在当前本地链路「大喊一声所有人都能听见」的地址（比如刚插上网线还没拿到 IP 时发请求），路由器不会把它转发到别的网段；而前面算出来的 `172.22.47.255` 是专门对着 `172.22.32.0/20` 这一个子网的广播地址。[^host-ip] [^special]

## 在 OpenWrt 里，前缀最后配给了谁

把子网概念放回 OpenWrt。打开 LuCI 的「网络 → 接口」编辑 LAN，在静态地址配置里填好 IPv4 地址（`ipaddr`）和子网掩码（`netmask`），也可以按需手动填广播地址（`broadcast`）。下面这段 `/etc/config/network` 配置，就把 `192.168.10.1/24` 配到了 `br-lan` 上。记住上一篇区分过的两层名字：`lan` 只是 OpenWrt 里的逻辑接口名，`br-lan` 才是 Linux 内核真正挂着 IP 的网络设备。[^luci-net] [^netifd-proto]

```text title="/etc/config/network"
config interface 'lan'
	option device 'br-lan'             # IPv4 地址挂到网桥设备上
	option proto 'static'
	option ipaddr '192.168.10.1'
	option netmask '255.255.255.0'      # 与 /24 含义相同
```

排查问题时，很多新手喜欢直接敲 `uci get network.wan.ipaddr` 看 WAN 口拿到了什么 IP，结果发现返回空，就以为 WAN 口没连上。其实 WAN 走 DHCP 时，IP 是上游临时租给你的，路由器根本不会把它写进 `/etc/config/network` 这个静态配置文件里。想查准状态，把「静态配置」「逻辑接口运行态」和「内核设备地址」分开看最稳：[^netifd-status] [^ip-address]

```sh title="分别检查配置、运行状态与内核设备地址" frame="terminal" showLineNumbers=false
# 1. 看持久配置：确认 LAN 绑定的设备与掩码、WAN 使用的协议
uci get network.lan.device
uci get network.lan.netmask
uci get network.wan.proto

# 2. 看逻辑接口运行状态：核对实际的三层设备 l3_device 和 ipv4-address 里的 mask
ubus call network.interface.lan status
ubus call network.interface.wan status

# 3. 按设备看内核里生效的 IPv4 地址（WAN 的设备名以第 2 步查到的 l3_device 为准）
ip -4 addr show dev br-lan
```

看 `ip addr` 输出时，重点找 `inet` 那一行，它会直接把地址和前缀拼在一起写成 `192.168.10.1/24`；如果后面跟着 `brd 192.168.10.255`，你可以拿前面的位运算顺手核对一遍——保留前 24 位，把末 8 位全置为 `1`，正好就是 `192.168.10.255`。查 WAN 口时，先从 `ubus` 里看清它的 `l3_device` 到底叫什么（可能是 `wan`、`eth0.2` 或拨号出来的 `pppoe-wan`），再去查那个设备的实际 IP 和前缀就行。[^ip-address]

### netifd 怎样把前缀交给 Linux

从 UCI 配置文件到 `ip addr` 里真正多出一行地址，中间是由 OpenWrt 的 `netifd` 守护进程接力送进内核的，主要分两步：

1. **解析配置**：静态接口启动时，`proto-static.c` 里的入口函数 `static_proto_setup()` 会调用 `proto.c` 中的 `proto_apply_static_ip_settings()`。它把配置里的 `ipaddr` 和 `netmask` 解析出来，把掩码换算成前缀长度，一并塞进 `device_addr` 结构体，加入这个逻辑接口的地址集合。[^netifd-proto]
2. **下发内核**：接口地址更新时，`interface-ip.c` 会调用 `system_add_address()`；接着 `system-linux.c` 构造一条 `RTM_NEWADDR` 类型的 Netlink 消息发给 Linux 内核。消息里用 `IFA_LOCAL` 装本机 IPv4 地址，用 `ifa_prefixlen` 标出前缀长度；要是配置里显式写了广播地址，还会一并带上 `IFA_BROADCAST`。[^netifd-system]

看清这一步，就明白为什么前面要强调「配置和内核分开查」：UCI 里写的是「你打算怎么配」，Netlink 这一步才是「请内核在网卡上把地址装起来」。万一配置文件里掩码写错了，或者网卡当时还没准备好被内核拒收，UCI 文件里虽然躺着配置，`ip addr` 里照样是空的。[^netifd-proto] [^netifd-system]

## 从 `45` 开始读 IPv4 首部

搞清楚接口上的地址和前缀后，我们直接拆一个线上跑的 IPv4 包看看长什么样。

上一篇看过，在没有 VLAN 标签的 Ethernet II 帧里，看到 EtherType 是 `0x0800`，后面紧跟着的就是 IPv4 包。不过在回环口 `lo` 上抓包时，前面往往没有真实网卡那种 14 字节以太网帧头，死数偏移量很容易数偏。直接在 Wireshark 里点开 `Internet Protocol Version 4` 那一层，就能直接从 IPv4 首部的第 1 个字节看起。[^ether-ip] [^tcpdump]

![IPv4 首部按每行 32 位排列，分出地址、分片字段与可变长度选项](./images/openwrt/ipv4/ipv4-header.svg)

标准 IPv4 首部固定部分是 20 字节（5 行 × 每行 4 字节），如果带了选项最长可以扩到 60 字节。读包时重点盯这几个字段：

| 字段 | 位数 | 读包时看什么 |
| --- | ---: | --- |
| Version / IHL | 4 / 4 | 版本号是 `4`；IHL 是首部长度，**以 4 字节为单位**：写 `5` 代表 20 字节（无选项），最大 `15` 代表 60 字节 |
| DSCP / ECN | 6 / 2 | 服务类型拆出来的两段：DSCP 标记流量优先级，ECN 用来在路上提示网络拥塞[^qos-bits] |
| 总长度 | 16 | **整个 IPv4 包**的大小（首部 + 负载），不算外层的链路层首部、补零填充或校验尾 |
| 标识 / 标志 / 分片偏移 | 16 / 3 / 13 | 这一行管分片：标识用来认出同一组碎片；标志含保留位、DF 和 MF；偏移以 **8 字节**为单位 |
| TTL | 8 | 生存时间，防止包在环路里无限兜圈。每经过一台路由器转发就会减 `1`，减到 `0` 就直接丢掉 |
| 协议号 | 8 | 指明负载里装的是谁，常见有 ICMP（`1`）、TCP（`6`）、UDP（`17`）[^protocol-numbers] |
| 首部校验和 | 16 | 只校验 IPv4 首部本身；因为路由器转发要改 TTL，所以每跳都得跟着更新它 |
| 源地址 / 目的地址 | 32 / 32 | 发包方和收包方的 IPv4 地址——注意，**这里只写地址，不附带子网掩码，也没有端口号** |
| 选项及填充 | 0 到 40 字节 | 平时很少用到（`IHL = 5` 时就没有它）；带选项时末尾会补零，凑成 4 字节的整数倍 |

下面这 20 个字节，是从 `lo` 上抓到的一个真实 `ping` 包（ICMP 回显请求）的 IPv4 首部，源和目的都是 `127.0.0.1`：[^ipv4-header]

```text title="抓到的 20 字节 IPv4 首部十六进制样本" frame="none"
45 00 00 3c 30 58 40 00 40 01 0c 67 7f 00 00 01 7f 00 00 01
```

拿上面的表格当对照卡，从左到右把这 20 个字节逐个翻译出来：

1. **第 1–4 字节 `45 00 00 3c`**：第一个字节 `45` 对半拆开，高 4 位 `4` 表示 IPv4，低 4 位 `5` 表示 IHL 为 `5`，说明首部一共 `5 × 4 = 20` 字节（没有选项）；`00` 表示 DSCP 和 ECN 全是 `0`；后两个字节 `00 3c` 按大端网络字节序读成 `0x003c`，换算成十进制是 `60` 字节总长度。扣掉 20 字节首部，里面装着 40 字节负载（刚好是 8 字节 ICMP 回显首部 + 32 字节数据）。[^echo]
2. **第 5–8 字节 `30 58 40 00`**：前两个字节 `30 58` 是 16 位标识（Identification）。后两个字节 `40 00` 要合在一起看，它们共用 16 位表示「3 位标志 + 13 位分片偏移」：把 `0x4000` 展开成二进制是 `0100 0000 0000 0000`，最高 3 位标志是 `010`（保留位为 `0`，`DF = 1`，`MF = 0`），后面 13 位偏移全 `0`。翻译成人话就是：**这个包没有分片，也不准沿途路由器把它拆开。**
3. **第 9–12 字节 `40 01 0c 67`**：第 9 字节 `40` 是 TTL（`0x40 = 64`）；第 10 字节 `01` 是协议号 `1`，告诉内核把负载交给 ICMP；第 11–12 字节 `0c 67` 是首部校验和。
4. **第 13–20 字节 `7f 00 00 01` 和 `7f 00 00 01`**：`0x7f` 就是十进制 `127`，所以源地址和目的地址都是 `127.0.0.1`。

这里顺便提醒一个读十六进制时很容易看花眼的细节：样本里刚好出现过两次 `40`，但意思完全不同。第 7 字节的 `40` 要和后面的 `00` 拼成 16 位一起解读（代表 `DF = 1`），而第 9 字节的 `40` 是单独一字节的 TTL（`64`）。读包时先找准首部起点，老老实实按字段宽度往下数，比看见熟悉的数值就瞎猜靠谱得多。

如果你手痒想验算一遍首部校验和 `0c 67`，方法也很简单：把这 20 个字节连同校验和自己一起，按大端切成十个 16 位整数（`0x4500`、`0x003c`、……、`0x0001`）全部相加；每当结果超出 16 位，就把高出来的进位加回低 16 位，最后算出来刚好是 `0xffff`，就说明首部没出错。[^ipv4-header]

### 标识、DF、MF 和偏移怎么一起看

分片那一行有好几个名字很像的字段，单看一个很容易晕，得串起来看：
- **DF（Don't Fragment）**：设为 `1` 表示不允许途中拆包；设为 `0` 才允许路由器按下一跳的 MTU 分片。
- **MF（More Fragments）**：设为 `1` 表示我只是其中一片，后面还有；设为 `0` 表示我后面没有更多分片了。
- **分片偏移（Fragment Offset）**：记住两点——第一，它从**原始 IPv4 负载**的开头算起（不算首部）；第二，它的单位是 **8 字节**。所以偏移字段写 `185`，意思是这一片的负载在原始数据里是从第 `185 × 8 = 1480` 字节开始的。

特别容易误判的一点是：**不能光看 `MF = 0` 就断定整个包没分片。** 因为一个被拆成多片的包，它的最后一片后面同样没有分片了，所以**尾片也是 `MF = 0`**，只不过尾片的偏移一定大于 `0`；只有 `MF = 0` 而且 `偏移 = 0` 同时成立，才说明这个包压根没被拆过。[^ipv4-header] [^identification]

举个具体例子就好懂了：假设要发一个带 20 字节首部和 2000 字节负载的包，而下一跳链路的 MTU（最大传输单元）只有 1500 字节。如果允许分片（`DF = 0`）而且首部没有选项，每个包除去 20 字节首部最多能装 1480 字节负载——而 1480 正好能被 8 整除（`1480 / 8 = 185`）。于是它会被拆成两片：
- **第一片**：装前 1480 字节负载，总长度 `20 + 1480 = 1500`，`MF = 1`，偏移 `0`。
- **第二片**：装剩下的 520 字节负载，总长度 `20 + 520 = 540`，`MF = 0`，偏移 `185`（`1480 / 8`）。

接收端收到后，靠「源 IP、目的 IP、协议号、标识（ID）」认出这两片原本属于同一个大包，再按各自的偏移量把 2000 字节拼回原样。顺便提一句，前面回环样本里虽然 `DF = 1` 不允许分片，标识字段还是填了 `30 58`。别拿这个数字去数发了多少个包——按 RFC 6864，不分片的包本来就不需要靠标识来区分彼此。[^ipv4-header] [^identification]

## Linux 收到包后先检查什么

把视角从抓包工具切进 Linux 内核。下面这张图画出了普通 IPv4 包在内核里收、转、发的主线（为了看清主干，这里省掉了防火墙钩子和快转分支）：[^linux-input] [^linux-output]

![Linux IPv4 接收路径分为本地交付和三层转发，本机发包经输出路径送出](./images/openwrt/ipv4/linux-ipv4-path.svg)

顺着图里的箭头，包在内核里主要经过这三段路：

1. **入口安检（`ip_rcv()` → `ip_rcv_core()`）**：包刚从网卡和网桥交到 IP 层，内核先过几道基本门禁——长度够不够 20 字节、版本号是不是 `4`、`IHL` 有没有至少 `5`、校验和对不对。接着核对首部里的「总长度」：如果写的长度比实际收到的数据还长，说明包在路上丢截了；比首部本身还短，说明字段瞎填；如果实际数据反而更长，多半是上一篇说的以太网为了凑够 60 字节在末尾补了零，这里直接按总长度一刀裁掉。[^linux-input]
2. **查路由分流（`ip_rcv_finish()`）**：安检通过、过完接收规则后，内核查路由表决定包往哪走：
   - **交给本机（`ip_local_deliver()`）**：要是包被分片过，先在这里等所有分片到齐拼好，再按协议号交给 ICMP、TCP 或 UDP。前面抓的 `127.0.0.1` 回环包虽然经过了 `lo`，但目的地就是本机自己，走的也是这条路，不会去走 `ip_forward()`。
   - **转发给别人（`ip_forward()`）**：如果目的地是别的机器，这台路由器就得转手送出去。内核先看一眼 TTL：要是只剩 `1`（或 `0`），说明再转一跳就归零了，直接丢掉；还有余量就把 TTL 减 `1`，顺手把校验和改对，再交给 `ip_output()` 往出口送。[^linux-input] [^linux-forward]
3. **本机自己发包（以 `__ip_queue_xmit()` 为例）**：如果是本机应用往外发数据（比如 TCP 走 `__ip_queue_xmit()`），发送函数会先填好版本、IHL、TTL、协议号和源/目的 IP，再交给 `ip_local_out()` 里的 `__ip_local_out()` 补上总长度、算好校验和，最后走 `ip_output()` 处理分片并交给链路层。[^linux-output]

走到这里，开头那个问题也彻底水落石出了：**IPv4 包头里自始至终只写 IP 地址，子网掩码和前缀长度根本不会放进包里，而是留在每台机器自己的网卡配置和路由状态里。**

## 抓一条回环包，自己核对一次

光看十六进制样本不够直观，自己在机器上抓一次只需一分钟。在装了 `tcpdump` 的 Linux 或 OpenWrt 上开两个终端窗口（精简版 OpenWrt 没预装的话用 `opkg` 装一个就行）。

第一个终端先挂上抓包：`-c 1` 只抓 1 条就停，`-w` 存成 `.pcap` 文件方便拿 Wireshark 打开；后面的过滤表达式只留 `lo` 上的 ICMP 请求包（`icmp[0] = 8`），免得把紧接着回来的应答包也抓进来：[^tcpdump]

```sh title="终端 1：在 lo 上抓一条 ICMP 回显请求" frame="terminal" showLineNumbers=false
tcpdump -ni lo -c 1 -w ipv4-loopback.pcap 'ip and icmp and icmp[0] = 8'
```

第二个终端发一个回环 `ping`。这里的 `-s 32` 指定的是 ICMP 数据部分的长度，不包括 8 字节的 ICMP 首部：[^echo]

```sh title="终端 2：发送一条 32 字节数据的回环 ping" frame="terminal" showLineNumbers=false
ping -c 1 -s 32 127.0.0.1
```

用 Wireshark 打开 `ipv4-loopback.pcap`（或者直接敲 `tcpdump -nr ipv4-loopback.pcap -XX` 在终端里看十六进制），展开 `Internet Protocol Version 4` 对照着读：因为无选项的请求包刚好是 `20（IPv4 首部）+ 8（ICMP 首部）+ 32（数据）= 60` 字节，所以 `IHL` 一定是 `5`，总长度是 `60`（`00 3c`），协议号是 `1`（`01`），源和目的地址都是 `127.0.0.1`。至于标识、TTL 和校验和，每次发包和不同系统都会有点差别，按你抓到的实际值看就行。

回环抓包适合拿来练手读首部；如果想亲眼看看「过一跳路由器后 TTL 怎么减 1」，就得在真正做转发的路由器进出两个网口同时抓同一条流来对比。[^ipv4-header] [^echo] [^linux-forward]

回到开头那两次访问：`192.168.10.80` 落在 `192.168.10.0/24` 里面，`192.168.11.80` 在外面。子网掩码只是帮电脑划清了「谁和我在同一片局域网里」，真要把包发出去，还得查路由表找出下一跳 IP，再用 ARP 把下一跳 IP 换成这一跳要填的目的 MAC——这就是下一篇要拆的内容。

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
[^tcpdump]: [tcpdump(1)](https://www.tcpdump.org/manpages/tcpdump.1.html) 与 [pcap-filter(7)](https://www.tcpdump.org/manpages/pcap-filter.7.html)，说明接口、捕获文件与过滤表达式。
