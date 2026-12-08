---
title: "从OpenWRT到计网（二十二）：VLAN、STP与DSA"
published: 2026-12-07
section: learning
description: "跟着一帧走过 OpenWrt 的交换端口，弄清 VLAN 标签与 PVID、STP 如何断开环路，以及 DSA 怎样把转发交给交换芯片。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, VLAN, STP, DSA]
category: "计算机网络"
draft: false
lang: "zh-CN"
series:
  id: "openwrt-network"
  order: 22
  title: "VLAN、STP与DSA"
---

## 一根网线怎么带两个 VLAN

[以太网和网桥篇](/posts/computer/network/从openwrt到计网二以太网mac与网桥/)里，网桥根据源 MAC 学习端口，按目的 MAC 决定往哪里转发。不知道目的端口时，网桥会在相应的转发范围内泛洪。开启 VLAN 过滤后，这个范围还受 VLAN ID（VID）约束：网桥按 VID 和 MAC 查找 FDB，广播或未知单播也只在该 VLAN 中允许转发的端口上泛洪。这样，一台交换机可以同时承载多个广播域。[^ieee] [^bridge] [^switchdev]

拿日常的例子来说：一根网线如果同时扛着两个 VLAN，收端拿到帧必须能一眼分出谁是谁。常见的 802.1Q 标签占 `4 bytes`，直接插在源 MAC 和原本的类型或长度字段中间。头 `2 bytes` 是 TPID，常规单层客户标签填 `0x8100`；后 `2 bytes` 是 TCI，从高位到低位拆成 `3 bits` 优先级（PCP）、`1 bit` 可丢弃标志（DEI）和 `12 bits` 的 VLAN ID（VID）。其中 VID `0` 只带优先级不管归属，`4095` 保留不用，日常能用的 VLAN ID 是 `1` 到 `4094`。[^ieee] [^vlan-code]

![802.1Q 标签插在源 MAC 与原始类型字段之间，TPID 和 TCI 各占 2 bytes](./images/openwrt/bridge-vlan/dot1q-frame.svg)

比方说抓到一帧，源地址紧跟着 `81 00 00 0a 08 00`：`81 00` 宣告它是 802.1Q，`00 0a` 说明优先级、DEI 都是 `0`，VID 是 `10`；后面紧接的 `08 00` 才是原本的 EtherType，也就是 IPv4。插在只跑 VLAN 10 的口上的普通电脑，平时完全看不见这 `4 bytes`：交换机在入口认出它属于 VLAN 10，只在需要向对端通报 VID 的跨设备干道链路上把标签带上。[^ieee] [^vlan-code]

### Tagged、Untagged 和 PVID 分别管什么

读 VLAN 端口表最省事的办法，是把它拆成三个直白的问题：**这个口进了哪些 VLAN？无标签的帧进来算哪个 VLAN？帧出去的时候留不留标签？** 在 Linux 网桥眼里，VLAN 成员关系管准入和转发边界；PVID 给无标签和纯优先级（VID `0`）入口帧填默认值；`untagged` 决定出门时要不要剥掉标签。一个口能同时属于好几个 VLAN，但入口默认收留无标签包的 PVID 只能选一个。常说的 Trunk 链路能跑多个 VLAN，倒也不是非得全都带标签——只要两边约定好无标签那批包归哪个 VID 即可。[^ieee] [^bridge] [^bridge-tool] [^vlan-code]

![端口表：lan1 和 lan2 出口不加标签且以 VLAN 10 为 PVID，lan3 对应 VLAN 20，lan4 对两个 VLAN 都携带标签](./images/openwrt/bridge-vlan/vlan-ports.svg)

| 端口 | VLAN 10 | VLAN 20 | 无标签帧的入口归属 |
| --- | --- | --- | --- |
| `lan1`、`lan2` | Untagged | 不加入 | PVID 10 |
| `lan3` | 不加入 | Untagged | PVID 20 |
| `lan4` | Tagged | Tagged | 无 PVID |

于是，一条无标签广播从 `lan1` 进门，网桥照着 PVID 把它归进 VLAN 10：它可以原封不动从 `lan2` 出去，也可以贴上 VID 10 标签从 `lan4` 走；至于 `lan3`，根本不在 VLAN 10 里，完全听不见。反过来，`lan4` 送进一条带着 VID 20 的帧，网桥按标签放它去 `lan3`，出门时顺手把标签扒掉。万一有人往没配 PVID 的 `lan4` 塞进一条无标签帧，开了 VLAN 过滤的网桥找不着对应 VID，也就只能拦掉——注意看，进门的 PVID 和出门的 `untagged` 虽说都围着“无标签”打转，管的其实是进出两个方向。[^bridge] [^bridge-tool] [^vlan-code]

## 访客 VLAN 隔开了广播，能不能访问 LAN 还要看路由

打开 LuCI 的「网络 → 接口 → 设备」去编辑 `br-lan`，在「网桥 VLAN 过滤」那栏就能勾各端口的归属。「本地（Local）」钩的是网桥自己——也就是说路由器自己要不要作为网关插手这个 VLAN。如果要让 OpenWrt 给这个 VLAN 分发地址、当它的默认网关，就得把「本地」勾上，这样后面逻辑接口才能接上 `br-lan.10` 或 `br-lan.20`；如果某个 VLAN 只在几个交换口之间透传，根本不经过路由器三层转发，就没必要勾「本地」。[^luci] [^netifd-bridge] [^openwrt-network]

![LuCI 网桥 VLAN 过滤页：包含启用开关、VLAN ID、本地和各端口列](./images/openwrt/bridge-vlan/luci-bridge-vlan.png)

写成 `/etc/config/network` 配置长这样：`u` 表示出口不带标签，`t` 表示带标签，`*` 标明 PVID（这里的 `lan4` 当上联口演示）。如果你自己正好连在 `br-lan` 上改路由后台，动手之前务必保住管理口那条 VLAN 和接口绑定，免得配置一应用就把自己踢到门外。[^luci] [^netifd-config] [^openwrt-network]

```text title="/etc/config/network 的网桥与 VLAN 部分" frame="code"
config device
    option name 'br-lan'
    option type 'bridge'
    option vlan_filtering '1'
    list ports 'lan1'
    list ports 'lan2'
    list ports 'lan3'
    list ports 'lan4'

config bridge-vlan
    option device 'br-lan'
    option vlan '10'
    option local '1'       # 路由器也需要接入 VLAN 10
    list ports 'lan1:u*'
    list ports 'lan2:u*'
    list ports 'lan4:t'

config bridge-vlan
    option device 'br-lan'
    option vlan '20'
    option local '1'
    list ports 'lan3:u*'
    list ports 'lan4:t'
```

接着在「接口」里把 `lan` 绑给 `br-lan.10`，把 `guest` 绑给 `br-lan.20`，各自配好网关 IP 和 DHCP。访客用的无线 SSID 也能一起塞进 `guest`，让有线无线访客待在同一张逻辑网里。最后别忘了给 `guest` 建个独立防火墙区域：只放行它去 WAN 上网、允许它找路由器要 DHCP 和 DNS，把访客到 LAN 的转发关掉；开了 IPv6 的话也把对应规则一并加上。[^openwrt-network] [^guest] [^fw]

![VLAN 10 与 VLAN 20 各有自己的逻辑接口和 DHCP，跨网段访问要经过路由与防火墙](./images/openwrt/bridge-vlan/vlan-routing.svg)

拿本地 Linux 测试环境看一眼更清楚：两边各自配好三层网关、打开 IPv4 转发后，访客其实是能直接 ping 通 LAN 的；一旦加一条专门丢弃访客到 LAN 转发的规则，再 ping 就直接失败，规则命中计数正好加 `1`，而访客 ping 自己的网关完全不受影响。因为访问自己网关走输入路径，跨到另一个网段才走转发路径。所以要连 DHCP 都拿不到地址，先去查 VLAN 成员、接口状态和 DHCP 监听，别急着盯转发规则瞎转。[^bridge] [^fw]

## 两条网线为什么要先挡住一条

回到二层看环路。假设两台交换机/网桥之间手误插了两根网线，两头还放行同一个广播域：一条广播顺着第一根线冲过去，对方立刻又从第二根线绕回来，越滚越多；以太网帧里又没有 IP TTL 那样会减到零的寿命字段，转着转着连源 MAC 学在哪个口都会反复横跳。STP（Spanning Tree Protocol，生成树协议）就是用来治这个的：在有冗余网线的拓扑里砍出一条无环的树形转发路。备用的那条物理线其实还插着，只是先让其中一个端口进入阻塞状态，不放普通数据过去。[^ieee] [^bridge] [^stp]

网桥之间靠 BPDU（Bridge Protocol Data Unit）互通信息选这棵树。经典 STP 的配置 BPDU 里带着根桥 ID、到根桥的路径代价、发送者网桥 ID 和端口 ID。大家比谁的桥 ID 小（先比优先级，再比 MAC），最小的当选根桥；其他每台非根网桥挑出一条离根桥最近的根端口，每段链路上选一个指定端口。要是两条路代价打平，就接着比对端桥 ID、端口 ID，免得两条线一起上岗造成环路。[^ieee] [^stp]

![两座网桥以两条链路相连：A 为根桥，B 的 b1 转发，备用端口 b2 阻塞，仍能接收 BPDU](./images/openwrt/bridge-vlan/stp-topology.svg)

在「高级设备选项」勾选 STP 后，Linux 网桥默认跑内核自带的经典 STP（或者由用户态守护进程接管）。在经典 STP 下，备用口准备接班时会先过 Listening、再进 Learning——先只听生成树消息，再开始学源 MAC，直到踏进 Forwarding 才真正放行流量。不过要是换成 RSTP，角色和快速切换逻辑都变了；而且普通 STP/RSTP 是一整张网桥算一棵树，别以为上面建了几个 VLAN 就会各自算各自的树。[^ieee] [^bridge] [^stp]

![经典 STP 的备用端口接管时，可从 Blocking 经过 Listening、Learning，进入 Forwarding](./images/openwrt/bridge-vlan/stp-states.svg)

拿两对虚拟网线连起 A 和 B，把 A 优先级设小。收敛后，A 的 `a1`、`a2` 都在转发，B 上挑了 `b1` 转发、`b2` 阻塞，`b1` 收到的 BPDU 里根桥和发送者全指向 A。这时候直接把 `a1` 关掉，`b1` 变成 `disabled`，备用的 `b2` 就顺着 `listening`、`learning`、`forwarding` 接替上线。当然这里测的是网口直接断开的干脆切换；要是中间隔了傻瓜设备、物理灯还亮着只是收不到对面 BPDU，那得等它超时才会切，花的时间就不一样。[^bridge] [^stp]

## 软件网桥和交换芯片怎样分工

在接口列表里，`br-lan` 是 Linux 内核里的软件网桥，而 `lan1`、`lan2` 往往对应路由器内部交换芯片上的物理网口。在 DSA（Distributed Switch Architecture）架构下，芯片上每一个用户口都能像普通网卡一样被加进 `br-lan`；交换芯片另外还有一根或多根内部通道（CPU 端口）连着主控 CPU 的以太网口，那个主控侧的口就叫 DSA conduit。记住，面板上的用户口和连 CPU 的口分工可不一样。[^dsa] [^dsa-setup]

![DSA 中的用户端口可在交换芯片内直接转发；需要 CPU 的帧经交换芯片 CPU 端口和主控 MAC 到达 Linux](./images/openwrt/bridge-vlan/dsa-path.svg)

比方说接在 `lan1` 的电脑给同一 VLAN 里接在 `lan2` 的 NAS 发数据：只要驱动和芯片支持硬件卸载、转发表也学到了表项，这条单播流直接在交换芯片内部就拐过去了，根本不劳烦 CPU 过目。反过来，发给路由器本机（管理页面、路由、NAT）的包，或者特定控制帧，才会爬过 CPU 端口进内核。芯片和主控之间常会夹一层厂商专用的 DSA 标签，告诉内核这包打哪个物理口来、或者出的时候往哪个口递——它和给业务分广播域用的 802.1Q 是两层东西。正因为芯片内直通不经过 CPU，你在主控口抓不到 `lan1` 到 `lan2` 的单播流量，可千万别以为包丢了。[^dsa] [^switchdev] [^mtk-tag]

那网桥里的配置又是怎么刷进交换芯片的？OpenWrt 的 netifd 读入 `device` 和 `bridge-vlan` 段，`bridge.c` 挑出成员和 VLAN 变化，分别靠 `system_bridge_addif()` 把口绑进网桥、靠 `system_bridge_vlan()` 通过 rtnetlink 把 VID、PVID、Untagged 属性交给 Linux（STP 开关也同样走 netlink）。纯软件那条路，`br_vlan.c` 管准入和打摘标签，`br_stp.c` 跑经典生成树算法。[^netifd-config] [^netifd-bridge] [^netifd-system] [^vlan-code] [^stp]

而如果是 DSA 端口，Linux 会再借 `switchdev` 把这些表项同步写进硬件芯片。拿联发科 MT7530 系列交换驱动举例：`mt7530_port_vlan_add()` 写硬件 VLAN 表，`mt7530_stp_state_set()` 改芯片端口 STP 状态，`mt7530_port_fdb_add()` 往硬件 FDB 写 MAC 表项。当然光从源码看到这些钩子函数，还不能直接拍胸脯说手头流量一定全走硬件了——具体还得看设备树配得对不对、端口角色支持吗，老机型用 `swconfig` 的更是完全另一套做法，要拿跑起来的 FDB 表和端口计数说话。[^dsa] [^switchdev] [^mt7530]

## 从端口表、抓包和计数交叉核对

排查现场状态先跑下面这串命令，工具名和网卡名按手头设备替换（OpenWrt 精简固件里要是缺了 `bridge` 命令，单独装上就行）：[^bridge-tool] [^openwrt-network]

```sh title="查看网桥端口、VLAN 与转发表" frame="code"
ip -d link show dev br-lan       # 网桥参数：VLAN 过滤、STP 等
bridge vlan show                 # 查看各端口的 VID、PVID 与出口标签规则
bridge -d link show              # 查看转发或阻塞等端口状态
bridge fdb show br br-lan        # 对照 MAC、VID、端口及可见的卸载标记
ip -s link show dev lan1         # 对照设备提供的收发计数
ubus call network.interface.guest status   # 在 OpenWrt 上核对访客逻辑接口
```

在 Linux 的 `veth` 测试环境里搭出前文那张端口表（两个普通口放 VLAN 10，第三个口放 VLAN 20，第四个口做带双标签的上联），拿专用 EtherType 发测试广播抓包，对端现象清清楚楚：[^bridge] [^bridge-tool]

| 送入的帧 | 对端看到的结果 |
| --- | --- |
| VLAN 10 普通端口发无标签广播 | VLAN 10 的另一普通端口收到无标签帧；上联对端收到带 VID 10 标签的帧；VLAN 20 的普通端口什么也没收到。 |
| 上联口送入 VID 20 的广播 | VLAN 20 的普通端口收到无标签帧；两个 VLAN 10 端口都没收到。 |
| 只加入 VLAN 10 的普通端口送入 VID 20；或向无 PVID 的上联送入无标签帧 | 两条帧全被拦在门外，没有转给其他口。 |

有意思的是，刚才两条成功过桥的广播用的是同一个源 MAC，FDB 表里却各自长出一条动态记录，分别指在 VID 10 和 VID 20 名下——证明网桥是按 `(MAC, VID)` 隔离学习的。`veth` 验证完软件规则后，真要在实体路由器上确认有没有硬件加速，先在接收端盯到包确实到了，再去看物理端口收发计数和 FDB 里有没有 `offload` 标记。最后留心一件事：很多网卡和驱动开启了 VLAN 硬件卸载，会在底层把 `0x8100` 标签拆进内核元数据，所以抓包软件没看到标签时，检查一下自己盯的到底是物理口、VLAN 子接口，还是被卸载洗掉标签的主控口。[^bridge-tool] [^switchdev] [^dsa]

[^ieee]: [IEEE 802.1Q：Bridges and Bridged Networks](https://1.ieee802.org/bridges/802-1q/)。
[^bridge]: [Linux 网桥文档：VLAN 过滤、端口状态与 STP](https://docs.kernel.org/networking/bridge.html)。
[^bridge-tool]: [iproute2 `bridge(8)`：VLAN、FDB 与网桥端口](https://git.kernel.org/pub/scm/network/iproute2/iproute2.git/tree/man/man8/bridge.8)。
[^switchdev]: [Linux switchdev：VLAN、FDB、STP 与网桥转发卸载](https://docs.kernel.org/networking/switchdev.html)。
[^vlan-code]: [Linux 网桥 `br_vlan.c`：入口准入、PVID 与出口处理](https://github.com/torvalds/linux/blob/master/net/bridge/br_vlan.c)。
[^stp]: [Linux 网桥 `br_stp.c`：根桥、根端口、指定端口和状态选择](https://github.com/torvalds/linux/blob/master/net/bridge/br_stp.c)。
[^dsa]: [Linux DSA 架构：用户端口、CPU 端口、tagger 与卸载](https://docs.kernel.org/networking/dsa/dsa.html)。
[^dsa-setup]: [Linux DSA 配置示例：VLAN 感知网桥](https://docs.kernel.org/networking/dsa/configuration.html)。
[^mt7530]: [Linux MT7530 驱动：端口 VLAN、STP、FDB 与 DSA 操作表](https://github.com/torvalds/linux/blob/master/drivers/net/dsa/mt7530.c)。
[^mtk-tag]: [Linux MediaTek DSA tagger](https://github.com/torvalds/linux/blob/master/net/dsa/tag_mtk.c)。
[^netifd-config]: [OpenWrt netifd `config.c`：配置载入与网桥 VLAN 参数](https://github.com/openwrt/netifd/blob/master/config.c)。
[^netifd-bridge]: [OpenWrt netifd `bridge.c`：网桥成员和 VLAN 配置](https://github.com/openwrt/netifd/blob/master/bridge.c)。
[^netifd-system]: [OpenWrt netifd `system-linux.c`：Linux 网桥的 netlink 操作](https://github.com/openwrt/netifd/blob/master/system-linux.c)。
[^openwrt-network]: [OpenWrt DSA 配置指南](https://openwrt.org/docs/guide-user/network/dsa/dsa-mini-tutorial)，[OpenWrt 网络配置](https://openwrt.org/docs/guide-user/network/network_configuration)。
[^luci]: [LuCI 网络设备表单 `tools/network.js`](https://github.com/openwrt/luci/blob/master/modules/luci-mod-network/htdocs/luci-static/resources/tools/network.js)。
[^guest]: [OpenWrt：访客无线、DHCP 和防火墙配置](https://openwrt.org/docs/guide-user/network/wifi/guestwifi/configuration_webinterface)。
[^fw]: [OpenWrt 防火墙配置：区域、输入及转发](https://openwrt.org/docs/guide-user/firewall/firewall_configuration)。
