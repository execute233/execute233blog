---
title: "从OpenWRT到计网（一）：先看懂自己的网络与OpenWrt"
published: 2026-10-25
section: blog
description: "从 OpenWrt 的接口页出发，区分 LAN/WAN、物理网口、Linux 网络设备与逻辑接口，再沿着配置认识分层封装、netifd 和内核收发路径。"
tags: [OpenWrt, Linux, 计算机网络]
category: "计算机网络"
draft: false
lang: "zh-CN"
---

# 概述

## 论我为什么会开这个篇章

计网算是我最早学的四大件课程了，时间大概在大一军训之后。当时学校的校园网最多只能同时登录两个设备，我的 WSL 跑不起来，几个物联网设备也没法待在同一个局域网里互相通信。

后来为了绕开这个限制去翻校园网，一路摸到了 OpenWrt，计网也就跟着学起来了。

对计科来说，我觉得网络层以上的知识够用；真要做硬件方向，数据链路层还是得补。

所以这里的文章不按教材顺序走，而是「见到什么就学什么」的即时拿来主义。

后面都拿我的路由器 `Qihoo 360T7`、`ImmortalWrt 23.05.4 / LuCI openwrt-23.05`、kernel `5.15.167` 当例子。

## 从固件开始说起

路由器出厂时，闪存里已经躺着一整套软件：先是一段引导程序，然后是内核，再是一份根文件系统。
拆开来看就两件事：它在闪存上怎么摆放，启动时又按什么顺序被交出去。

### 一片闪存，几段软件

这台 `Qihoo 360T7` 的固件装在 128 MiB 的 SPI NAND 上。
设备树把闪存划成若干分区，`cat /proc/mtd` 或 `mtdinfo` 就能看：[^dts]

![闪存的设备树分区布局（以 128 MiB 为例）](./images/from-openwrt-to-network-1/firmware/storage-layout.svg)

分区表从 `0x0000000` 排到 `0x7a00000`，合计 122 MiB，并没有铺满整片 128 MiB。剩下的空间通常留给 NAND 的坏块管理、擦除块对齐这些用途。

容易看错的是 `Factory` 和 `factory`，这是两个分区：前者存无线校准数据，后者是出厂固件留下来的区域。
`ubi` 则是个容器，把空间再切成若干「卷」，装着内核和根文件系统。

`ubi` 里主要两个卷：
`fit` 放升级时写进去的 FIT 镜像，内核和打包好的根文件系统都在里面；
`rootfs_data` 是可写层，升级时按剩余空间创建，开机后再在这块卷上初始化文件系统。

所以同一份固件刷进去，「能装多少东西」主要看 `rootfs_data`，不是整个 128 MiB。
只读的根文件系统本身，也已经在 `fit` 卷里占掉一块了。

设备树里的分区顺序和大小，跟 OpenWrt 设备页贴出的 `mtd` 输出对得上。
设备页还专门盯着 `Factory` 里的无线校准数据，那部分丢了，无线可能就不工作了。[^devicepage]

:::note[镜像和分区不是一回事]
`/proc/mtd` 看的是闪存分区，`ubinfo` 看的是 `ubi` 分区内部的卷。
一个 `sysupgrade.itb` 按位置写进 `ubi`，最后表现为 `fit` 卷；它不对应某个名叫「固件」的固定分区。
:::

### 上电，楷鸡

![启动链](./images/from-openwrt-to-network-1/firmware/boot-chain.svg)

**BootROM** 
固化在芯片内部，改不了，也不在闪存分区里。它只干一件最小的事：找到存储上的下一阶段，加载进去。

**BL2** 
Arm Trusted Firmware 的早期阶段，负责把最基本的运行环境搭起来，比如初始化内存，然后把控制权交出去。
这一步要是出错，串口往往什么都看不到。

**U-Boot** 
住在 `fip` 分区（Firmware Image Package，一种打包多个引导组件的容器）。
它读 `u-boot-env` 里的变量决定怎么启动，再从 `ubi` 里把内核镜像取出来。

**内核与设备树** 
固件把内核和设备树打包成一个 FIT 镜像，扩展名常见为 `.itb`。
U-Boot 按镜像里的描述把组件解出来，交给内核。
前面那张分区表和那些网口名字，来源都是设备树。
这台设备的升级镜像还把根文件系统塞进了同一个 FIT，于是一个文件里同时装着内核、设备树和只读系统。

**用户空间** 
内核挂载根文件系统后执行 init，OpenWrt 的 init 是 `procd`。
它按 `/etc/config` 和 `/etc/board.json` 拉起 `netifd`、`dnsmasq`、`uhttpd`，最后浏览器才够得着 LuCI。

这条链上的每一段都能单独换：改 U-Boot 环境变量不用动内核，升级内核也不用重写 `bl2`。

:::tip[串口输出是这条链最直接的证据]
设备启动时如果接了 UART，会依次看到 BL2、U-Boot、内核的打印信息。
哪个阶段之后突然安静，问题就落在那一层附近。
:::

### 镜像文件

官网下载页给出的是几个不同用途的镜像，文件名本身就说明了适用场景。以这台设备在 ImmortalWrt 23.05.4 下的产物为例：[^images]

| 文件类型 | 用途 |
| --- | --- |
| `*-preloader.bin`、`*-bl31-uboot.fip` | 引导用的独立产物，一般不直接用于日常升级 |
| `*-squashfs-sysupgrade.itb` | 已经运行 OpenWrt 时的升级镜像 |
| `*-initramfs-recovery.itb` | 临时在内存中运行，用于安装或救砖 |
| `*-ubootmod-squashfs-factory.bin` | 采用自定义 U-Boot 布局时的首次刷入镜像 |

`initramfs` 镜像把整个根文件系统装进内存跑，不靠闪存上已有的系统。
于是它常被当成「临时系统」：先让它跑起来，再从里面把正式镜像写进 `ubi`。
设备页的 OEM 安装流程差不多就是这个路子：
先把 `preloader.bin` 和 `bl31-uboot.fip` 写进引导分区，重启后 U-Boot 用 TFTP 取回 recovery 镜像，最后在临时系统里跑 `sysupgrade`。

至于 `factory.bin`，它不一定意味着「从原厂 Web 界面直接上传」。
给不提供、能不能直接传，得看设备和引导布局。
比如我这台 360T7，官方 OpenWrt 与 ImmortalWrt 下就有两套：默认布局只有 `sysupgrade.itb` 和 recovery 镜像，`ubootmod` 布局才多给一个 `factory.bin`。

### What the sysupgrade did?

`sysupgrade` 是 OpenWrt 的升级命令，干三件事：校验、备份、写入。

**校验镜像元数据** 
镜像文件末尾跟一小段 JSON，记着目标设备和兼容性版本。
`/lib/upgrade/fwtool.sh` 读出当前板名，跟元数据里的 `supported_devices` 比；
主版本对不上直接拒，次版本对不上则要求用 `-n` 放弃配置。[^fwtool] 所以刷错设备的镜像会被拦下来。

**备份配置** 
默认情况下，`sysupgrade` 会把 `/etc/config` 和 `/lib/upgrade/keep.d` 里列出的文件打成 `/tmp/sysupgrade.tgz`，写入完成后在新系统里恢复。
加 `-n` 就跳过这步，等于恢复出厂设置。[^sysupgrade]

**写入由平台脚本决定** 
360T7 这类 MediaTek Filogic 设备，`platform.sh` 给 `qihoo,360t7` 设上 `CI_KERNPART="fit"`，再调 `nand_do_upgrade`；
`nand.sh` 的 `nand_upgrade_fit()` 删掉旧的 `fit` 卷和 `rootfs_data` 卷，按新镜像长度重建 `fit`，然后把镜像写进去。[^nandsh]

这套布局下，升级载荷是一个 FIT 镜像，根文件系统就在同一个文件里，不单独占卷。
旧的 `rootfs_data` 被删，配置靠升级前打好的 tar 包在新系统里恢复。

:::important[升级与保留配置是两件事]
「刷入成功」和「保留原有设置」是两个独立结论。
升级前确认是否需要保留配置；
如果跨了不兼容的版本，带着旧配置升上去反而会出问题。
升级失败的设备起码还能通过 `initramfs` 镜像或 failsafe 找回。
:::

### 运行起来之后，哪些地方是只读的

系统跑起来后，根文件系统并不是「一整块可写磁盘」，而是拆成两半：

- `/rom` 是只读的 squashfs 镜像，也就是固件自带的那份根文件系统。
- `/overlay` 是可写层，来自 `rootfs_data` 卷，启动时叠在 `/rom` 上面。
- 两者合并成 `/`，看到的就是「只读基底 + 可写增量」。

所以改 `/etc/config/network` 时，新文件写到 `/overlay/upper/etc/config/network`，`/rom` 里的原件动都不动。[^fstools]

`/overlay/upper` 是 fstools 传给内核的 overlayfs 挂载参数，专门放新写进去的文件，不是给人浏览的目录。
想知道可写层还剩多少空间，看 `df -h /overlay` 或 `/overlay` 的挂载信息，别去数目录里有多少条目。

恢复出厂设置也是这个原理：清空可写层，系统就回到出厂状态。
`firstboot` 别名到 `jffs2reset`。可写卷已经挂载的话，它删掉里面的文件再重启；还没挂载，就只做个标记，等下次挂载时清空。
两种情况都不会改写基础固件镜像。

```sh title="根文件系统的叠加结构" frame="terminal" showLineNumbers=false
# 根目录挂载信息：通常会看到 overlay 与 /rom
mount | grep -E 'overlay|/rom'

# 可写层还剩多少空间
df -h /overlay

# 固件版本与构建信息
cat /etc/openwrt_release
```

`df -h /overlay` 报出来的容量就是实际能用的空间。
128 MiB 闪存扣掉只读固件和分区开销，可写层通常只剩几十 MiB，装几个大点的软件包就开始紧张了。

注意这个「几十 MiB」只是估算。`rootfs_data` 升级时按剩余空间创建，实际大小取决于固件体积、文件系统开销和卷的对齐方式。想要准数，就在自己设备上跑 `df -h /overlay` 和 `ubinfo /dev/ubi0`。

## 先把网络画出来

先看一张常见的 OpenWrt 网络图：

![网络拓扑](./images/from-openwrt-to-network-1/network-map/topology.svg)

路由器两侧各有一条路：

- LAN 朝下，面向局域网，路由器在这边用 `192.168.10.1/24`。
- WAN 朝上，通过 DHCP 拿到 `10.0.20.2/24`，默认下一跳 `10.0.20.1`。

`192.168.10.1` 是路由器在 LAN 侧的地址，`10.0.20.2` 是它在 WAN 侧的地址。
同一台路由器可以同时持有多个地址，各管各的网络连接。

:::note[WAN 描述网络角色]
LAN 和 WAN 说的是网络角色。
WAN 不等于「公网接口」：`10.0.20.2` 落在 RFC 1918 定义的私有地址段，上游还可能有别的路由器或地址转换设备。
:::

## 一台无线路由器里有几种角色

平时叫的「路由器」，往往把有线交换、无线接入、IP 路由，还有 DHCP、DNS、Web 管理这些服务塞在同一台设备里：

**交换或桥接**
管的是同一个二层网络里的帧转发。
有线口和无线 AP 口可以进同一个网桥，两种接入方式就落在同一个桥接域里。

**路由**
管跨网络的 IP 包转发。
下游客户端要访问别的网络，路由器按路由表挑出口，再走对应的转发和过滤。
NAT 可能改写地址，防火墙可能放行或拦下，这些跟选路是两回事。

**无线 AP**
管无线接入。
手机连上 AP，数据就能进到跟有线口相连的那个网桥。

**本机服务**
管发给路由器自己的请求。
开 LuCI、连 SSH，最后访问的都是路由器上的服务进程；客户端借它访问远端网站，走的是转发路径。
普通 IP 转发不需要让 LuCI 去读网页内容。

这些功能同时都在跑。与其笼统地问「路由器怎么处理数据」，不如先分清：这个帧是在桥接，IP 包是在转发，还是请求正交给本机服务？

## 网口、设备与逻辑接口

### 物理网口：能插网线的位置

机身上的 LAN/WAN 插孔只是物理连接点。
驱动把硬件能力呈现给系统，系统再通过网络设备操作硬件。

插孔数量和独立网卡控制器数量不一定对得上。
一颗交换芯片能接多个端口，CPU 通过特定链路跟它交换数据，驱动再把端口呈现成系统里的设备。
所以看见 `lan1@eth0`，别直接当成「又多了一个机身插孔」；设备之间的关联方式、驱动的具体实现都得一起看。

### Linux 网络设备：内核操作链路的对象

`ip link` 列出当前网络命名空间里的网络设备。
Linux 用 `struct net_device` 描述这类对象，里面记着设备名、索引、MTU、状态和驱动的操作方法。
它可能对应硬件，也可能是网桥、回环这类虚拟设备。[^linux-device]

一套配置里可能出现这些名字：

| 名称 | 作用 |
| --- | --- |
| `lan1`、`lan2`、`lan3` | 有线端口对应的网络设备 |
| `phy0-ap0`、`phy1-ap0` | 无线 AP 对应的网络设备 |
| `br-lan` | Linux 网桥设备 |
| `wan` | 上游连接使用的网络设备 |
| `eth0` | 以太网设备，也可能出现在其他端口的关联信息中 |

LuCI 的「设备」页把这些对象列在同一张表里。
`br-lan` 显示为网桥，有线口和无线 AP 各占自己的条目。

![设备页](./images/from-openwrt-to-network-1/network-map/luci-devices.webp)

### OpenWrt 逻辑接口：一组配置和运行状态

LuCI 接口页里那些 `lan`、`wan`，是 netifd 管的逻辑接口，对应 UCI 的 `config interface` 配置节。
它们说清楚用哪个协议、绑哪个设备、地址路由这些参数怎么处理。

![接口页](./images/from-openwrt-to-network-1/network-map/luci-interfaces.webp)

看一段配置：

```text title="/etc/config/network" frame="code"
# lan 是逻辑接口名，使用 br-lan 这个网络设备
config interface 'lan'
	option device 'br-lan'
	option proto 'static'
	option ipaddr '192.168.10.1'
	option netmask '255.255.255.0'

# wan 是另一组逻辑配置，通过 DHCP 申请上游参数
config interface 'wan'
	option device 'wan'
	option proto 'dhcp'
```

字段可以这样读：

| 字段 | 含义 |
| --- | --- |
| `interface 'lan'` | 把这组逻辑配置命名为 `lan` |
| `device 'br-lan'` | 使用网络设备 `br-lan` |
| `proto 'static'` | 使用静态协议处理器配置地址等参数 |
| `ipaddr` | 设置这组配置对应的本机 IPv4 地址 |
| `netmask` | 配合 IPv4 地址确定网络前缀 |

:::note[这里的 proto 选择配置处理方式]
这里的 `proto` 指的是 netifd 怎么处理这组配置。
`static` 不是 TCP、UDP 那样的传输协议，也不是 DHCP 服务器里的「静态租约」。
WAN 写 `proto 'dhcp'`，意思是让它当 DHCP 客户端去要参数，所以运行时的地址不会直接写在这个配置节里。
:::

逻辑接口和网络设备也不用一一对应。
比如 `wan` 和 `wan6` 就能共用设备 `wan`，一个管 IPv4，一个管 IPv6。

### br-lan 怎样连接有线和无线

网桥可以单独声明：

```text title="/etc/config/network" frame="code" showLineNumbers
config device
	option name 'br-lan'
	option type 'bridge'
	list ports 'lan1'
	list ports 'lan2'
	list ports 'lan3'
```

这段声明建了网桥设备，再把有线口装进去。
LuCI 的网桥配置里，「设备名」对应 `name`，「网桥端口」列的就是加入网桥的有线设备。
下图从上往下依次是设备类型、设备名和网桥端口。

![网桥配置](./images/from-openwrt-to-network-1/network-map/luci-bridge.webp)

无线接入走的是另一条路，在无线配置里声明归属哪个网络：

```text title="/etc/config/wireless" frame="code" showLineNumbers
# 这是一个 AP 配置节的部分字段
# device、SSID、加密等设置还由同一配置节的其他字段描述
config wifi-iface
	option mode 'ap'
	option network 'lan'
```

于是无线 AP 设备会出现在 `br-lan` 的运行成员里，不用手写进上面的 `list ports`。

无线概况页分两层：`radio0`、`radio1` 是无线电设备，下面挂的接入点条目才显示 SSID、模式和加密。
无线电设备、接入点、逻辑接口，三个不同的东西。

![LuCI 无线概况](./images/from-openwrt-to-network-1/network-map/luci-wireless.webp)

![有线端口和无线 AP 加入 br-lan，逻辑接口 lan 使用 br-lan 配置地址](./images/from-openwrt-to-network-1/network-map/device-interface.svg)

这套配置里，`192.168.10.1/24` 配在 `br-lan` 上，是路由器自己在这个 LAN 里的三层地址。
桥接成员只管二层转发，不需要各自再分一个 `192.168.10.x`。

`br-lan` 可以同时装进多个有线口和无线 AP；
某个成员一时没有载波，也可能还留在成员列表里。

## 分层：同一次通信中的四个问题

TCP/IP 常按应用层、传输层、网络层和数据链路层组织。
「网络接口层」是协议模型中的层次，与 UCI 逻辑接口是不同的分类。[^tcp-ip]

| 层次 | 解决什么问题 | 常见内容 |
| --- | --- | --- |
| 应用层 | 两端交换什么，怎样解释这些内容？ | DNS、HTTP 等应用协议 |
| 传输层 | 数据交给哪个 socket，提供什么传输服务？ | UDP、TCP、端口 |
| 网络层 | 目标地址是什么，包应从哪里继续走？ | IPv4、IPv6、路由 |
| 网络接口层 | 当前链路怎样承载和交付数据？ | 以太网、Wi-Fi、MAC、网桥 |

### 封装加了什么

以以太网承载 IPv4/UDP 为例：
应用数据交给 UDP，UDP 首部加上数据，成了 UDP 数据报；
IP 把它当负载，再贴一层 IP 首部；
以太网最后把整个 IP 包塞进帧里。

![应用数据逐层封装](./images/from-openwrt-to-network-1/network-map/encapsulation.svg)

每层加的东西都有用：

- UDP 首部里的端口，帮接收端找到对应的 socket。
- IP 首部里的地址，给网络层处理和选路用。
- 以太网首部里的 MAC 地址和类型，管当前链路的交付和协议分发。

UDP 首部 8 字节。
IPv4 首部的长度由 IHL 字段指明，基本首部 20 字节，带选项最多到 60 字节。
不带 VLAN 标签的基本以太网首部 14 字节，FCS 另算 4 字节。[^packet-format]

以太网也能拉 ARP 之类的协议，不是每个帧里都有 TCP 或 UDP。
Wi-Fi 空口用的是 802.11 帧格式。AP 把无线接入桥接到 LAN，不等于无线传输用的就是图里那种以太网帧。[^ethernet]

还有，FCS 通常由网卡处理，抓包里未必看得到，小帧还可能被填充。
应用写一次数据，物理链路上也不保证就发一个帧。
TCP 分段、IP 分片、网卡卸载，都会改变你看到的形态。

普通路由转发还会重新做一遍出口链路的封装，TTL 之类的网络层字段也跟着改。
分层封装不是给数据套一层从头到尾不变的外壳。

## 一个配置字段怎样进入内核

回到 `lan` 的 `ipaddr`：页面里填的地址，凭什么最后跑到 `br-lan` 上去了？

这一路牵扯 LuCI、RPC、UCI、服务管理和 netifd。
配置一旦建立起来，普通数据包就交给内核和硬件走，不会每转一个包就去读一次 `/etc/config/network`。

![LuCI 字段通过 UCI RPC 保存和应用，netifd 读取配置并向内核设置设备地址](./images/from-openwrt-to-network-1/network-map/config-flow.svg)

### 从 LuCI 表单到 UCI

LuCI 的静态协议表单用 `s.taboption()` 注册 `ipaddr`、`netmask` 这些字段。
`ipaddr` 这个键，把页面上的「IPv4 地址」和配置项接在一起；接口编辑视图负责排版，具体协议负责提供选项。

`uci.js` 里的 `callSet` 声明了 `uci` 对象的 `set` RPC，参数是配置包、配置节和值；
`callApply` 声明 `apply`，管应用超时和回滚的参数。

rpcd 的 `rpc_uci_apply_config()` 负责装载和提交配置，再调 `rpc_uci_trigger_event()` 发出配置变化事件。
network 服务注册了对应的重载触发器，配置变化就这么进了网络管理流程。[^rpcd]

```sh title="/etc/init.d/network：启动设置" frame="code" showLineNumbers
# 启动设置：network 服务运行 netifd
procd_set_param command /sbin/netifd
```

```sh title="/etc/init.d/network：服务触发器" frame="code" showLineNumbers
# 服务触发器：关联 network、wireless 配置包的变化
procd_add_reload_trigger network wireless
```

### netifd 建立接口与设备关系

netifd 就是 OpenWrt 的网络接口管理服务：

```text title="config.c：配置入口（简化）" frame="code" showLineNumbers=false
config_init_all()
  ├─ config_init_package("network")  # 读取 network 配置包
  ├─ config_init_devices(...)       # 建立、更新设备配置
  └─ config_init_interfaces()       # 处理逻辑接口
       └─ config_parse_interface(...)
            ├─ uci_to_blob(...)     # 转成内部使用的结构化参数
            ├─ interface_alloc(...) # 创建接口对象，选择协议处理器
            └─ interface_add(...)   # 纳入接口管理
```

其他初始化工作这里省略了。
`config_parse_interface()` 会跳过被禁用的配置节；创建对象或加入接口失败时，走返回和清理分支。它不会照单全收。[^netifd-config]

`interface.h` 里的 `struct interface` 存着几个关键成员：

| 成员 | 描述什么 |
| --- | --- |
| `name` | `lan` 这样的逻辑接口名 |
| `main_dev` | 绑定的主要网络设备 |
| `l3_dev` | 三层通信使用的网络设备 |
| `proto_handler`、`proto` | 协议处理方式和运行状态 |
| `proto_ip`、`config_ip` | 地址、路由等设置 |

这个结构本身就说明了逻辑接口和网络设备的区别。
静态 LAN 下，主要设备和三层设备可以都指向 `br-lan`；换成别的协议，关系可能就不是这样了。

### static 处理器怎样设置地址

静态协议落在 `proto-static.c` 的处理器里。
`static_handler()` 收到 `PROTO_CMD_SETUP`，转手调 `static_proto_setup()`。
后者的关键操作就这两句：

```c title="proto-static.c：static_proto_setup() 关键语句" frame="code" showLineNumbers
/* 选定逻辑接口进行三层通信时使用的设备，例如 br-lan。 */
interface_set_l3_dev(iface, dev);

/* 解析并应用静态地址等参数；返回 0 才表示处理成功。 */
return proto_apply_static_ip_settings(state->proto.iface,
    state->config) == 0;
```

再往下，盯这几个位置就够了：

| 文件 | 函数与作用 |
| --- | --- |
| `proto.c` | `proto_apply_static_ip_settings()` 解析地址、掩码等参数 |
| `proto.c` | `parse_static_address_option()` 创建地址对象，加入 `iface->proto_ip.addr` |
| `interface-ip.c` | `interface_update_proto_addr()` 处理地址列表变化，`interface_ip_set_enabled()` 处理启用状态 |
| `system-linux.c` | `system_add_address()` 进入 Linux 后端的地址设置 |


`system_add_address()` 最后落到 `system_addr(..., RTM_NEWADDR)`。
发给内核的地址消息里，这两个字段分别定前缀长度和目标设备：[^netifd-ip]

```c title="system-linux.c：ifaddrmsg 中的设备与前缀字段" frame="code" showLineNumbers
.ifa_prefixlen = addr->mask, /* 前缀长度，例如 24。 */
.ifa_index = dev->ifindex,  /* 目标网络设备的索引，例如 br-lan 的索引。 */
```

地址本身放进 `IFA_LOCAL` 这类属性，经 rtnetlink 交给内核。
内核拿这两个字段去定位设备、处理地址，不会把 `lan` 当成一个机身插孔。

顺着这条路还能看到失败分支：掩码解析失败记 `INVALID_NETMASK`，地址解析失败记 `INVALID_ADDRESS`，静态协议设置失败往上报错。
地址更新时如果往系统里添加失败，也会记下失败状态；原地址不需要变动的话，可能就留着。

:::tip[把配置、管理状态与内核状态对起来]
配置文件写的是预期设置，netifd 状态反映服务眼下怎么管，内核状态才是地址和设备的实际情况。三者有牵连，得分开读。
:::

## 数据包进入 Linux 后的三个去向

前面讲的是配置处理里的 `struct interface`。
真到收发，还得看 `struct net_device` 和 `struct sk_buff`。

`struct net_device` 表示网络设备，`struct sk_buff` 描述内核里的报文和它的元数据：数据在哪、多长、跟哪个设备有关。
协议栈就靠这些信息往下处理。[^linux-device]

软件收发主要走这几条路：

![Linux 数据路径](./images/from-openwrt-to-network-1/network-map/kernel-path.svg)

**二层桥接。** 
帧要从一个网桥端口去另一个端口，走 `net/bridge/` 里的学习、查表、过滤和转发。

**本机交付。** 
报文先进 IPv4 协议栈，经 `ip_rcv()` 这类输入处理，再结合路由结果定去向。
目标是自己，就进 `ip_local_deliver()`，然后按上层协议分发。
TCP、UDP 的流量还得找到对应的 socket，才交得到应用进程。[^linux-ip]

**跨网络转发。** 
普通 IPv4 转发交给 `ip_forward()`，往下走输出、邻居解析和链路发送。
中间会查 TTL 等条件，也要过 Netfilter。[^linux-ip]

图里省掉了分片、GRO、邻居解析、各种过滤钩子和具体驱动。
NAPI 是常见的收包机制，但接收处理不一定是 `ksoftirqd` 线程在跑。
硬件卸载还可能让一部分流量直接绕过软件处理。
先认出角色和分支，再顺着对应协议一层层往下看。

## 用命令把三组关系对起来

### 查看配置指向哪个设备

```sh title="读取逻辑接口配置" frame="terminal" showLineNumbers=false
# LAN 使用什么配置方式、绑定哪个设备？
uci -q get network.lan.proto
uci -q get network.lan.device

# LAN 的 IPv4 地址与掩码。
uci -q get network.lan.ipaddr
uci -q get network.lan.netmask

# WAN 怎样取得参数、由哪个设备承载？
uci -q get network.wan.proto
uci -q get network.wan.device
```

按前面的配置，输出依次对应：

```text title="UCI 配置值" showLineNumbers=false
static
br-lan
192.168.10.1
255.255.255.0
dhcp
wan
```

读的是配置值。`uci get` 不改配置，也不用重启接口。

### 查看 netifd 管理的状态

```sh title="查询接口运行状态" frame="terminal" showLineNumbers=false
# network.interface 后面的名称是逻辑接口名。
ubus call network.interface.lan status
ubus call network.interface.wan status
```

LAN 的状态里，重点看这几个字段：

```json title="network.interface.lan status：状态字段示意" frame="code" showLineNumbers {3,5}
{
	"up": true,
	"l3_device": "br-lan",
	"proto": "static",
	"device": "br-lan",
	"ipv4-address": [
		{
			"address": "192.168.10.1",
			"mask": 24
		}
	]
}
```

`device` 和 `l3_device` 用来看设备关系，`proto` 说明协议怎么处理，`ipv4-address` 是运行中的地址。

### 查看内核中的地址、路由和成员

```sh title="读取内核网络状态" frame="terminal" showLineNumbers=false
# 地址实际配置在哪个网络设备上？
ip -4 addr show dev br-lan
ip -4 addr show dev wan

# 主路由表中的出口设备和下一跳。
ip -4 route show table main

# 设备状态，以及当前的网桥成员。
ip -d link show
ls -1 /sys/class/net/br-lan/brif
```

网桥成员大概是这些：

```text title="br-lan 网桥成员" showLineNumbers=false
lan1
lan2
lan3
phy0-ap0
phy1-ap0
```

把成员名单和 `ip link` 里的标志对着看，成员归属、管理状态、载波状态是能分开的。
比如一个设备标了 `UP`，照样可能带着 `NO-CARRIER`，意思是还没接上载波。

地址输出里这几行这么读：

```text title="IPv4 地址输出中的关键行" showLineNumbers=false
inet 192.168.10.1/24 brd 192.168.10.255 scope global br-lan
inet 10.0.20.2/24 brd 10.0.20.255 scope global wan
```

`scope global` 是 Linux 的地址作用域标。

主路由表多半长这样：

```text title="主路由表条目示意" showLineNumbers=false
default via 10.0.20.1 dev wan
10.0.20.0/24 dev wan proto kernel scope link src 10.0.20.2
192.168.10.0/24 dev br-lan proto kernel scope link src 192.168.10.1
```

`dev` 是出口设备，`via` 是下一跳，`src` 是这条路由关联的首选源地址。

注意路由条目里的 `proto` 和 UCI 接口里的 `proto` 不是一回事：
前者标的是路由的来源，后者选的是接口的配置处理方式。

到这里三组关系就对上了：
UCI 的 `lan` 指着 `br-lan`，netifd 把它当成 LAN 的三层设备，内核再把地址挂在 `br-lan` 上。
开头那些看着重复的名字，其实一个属于配置，一个属于管理状态，一个属于内核设备。

## 回到接口页，做一次判断

假设你读到了这些值：

```text title="接口与网桥关系" showLineNumbers=false
network.lan.device = br-lan
network.lan.proto = static
network.wan.proto = dhcp
br-lan 成员 = lan1、lan2、lan3、phy0-ap0、phy1-ap0
```

下面几条结论，能得出来吗？

| 判断 | 依据 |
| --- | --- |
| `lan` 和 `br-lan` 是同一个机身网口的两个名字 | 不能。前者是逻辑接口，后者是它使用的网桥设备 |
| `br-lan` 里只有有线端口 | 不能。成员中还有无线 AP 网络设备 |
| WAN 使用 DHCP，所以地址不会出现在内核里 | 不能。DHCP 是取得参数的方式，最终地址仍可通过 `ip addr` 观察 |
| 成员中有 `lan1`，说明这个口当前一定连通 | 不能。成员归属与载波状态要分别查看 |

:::tip[画图时先对齐对象，再判断路径]
画网络图，先写清逻辑接口绑的是哪个设备，再标设备地址、网桥成员和上游下一跳。然后挑一条具体的通信，判断它走的是桥接、路由转发，还是本机交付。
:::

## 参考资料

[^dts]: 设备树的分区定义见 ImmortalWrt 的 [`mt7981b-qihoo-360t7.dts`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/target/linux/mediatek/dts/mt7981b-qihoo-360t7.dts)，其中 `spi_nand@0` 的 `partitions` 节点给出了各分区的地址与大小；OpenWrt 设备页的 [Flash Layout](https://openwrt.org/toh/qihoo/360t7_1.0#flash_layout) 给出的 `mtd` 列表与此一致。
[^devicepage]: OpenWrt 官方的 [360T7 设备页](https://openwrt.org/toh/qihoo/360t7_1.0)，包括硬件参数、闪存型号限制与 OEM 安装流程。硬件参数为 MT7981B（双核 1.3 GHz）、256 MiB RAM、128 MiB NAND 与 MT7531AE 交换芯片。
[^images]: 镜像清单与构建规则见 ImmortalWrt 23.05.4 的[下载目录](https://downloads.immortalwrt.org/releases/23.05.4/targets/mediatek/filogic/)与 [`filogic.mk`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/target/linux/mediatek/image/filogic.mk) 中的 `Device/qihoo_360t7` 与 `Device/qihoo_360t7-ubootmod` 定义，后者说明了 `fit ... with-rootfs` 与 `factory.bin` 的生成方式。
[^fstools]: fstools 的 [`mount.c`](https://github.com/openwrt/fstools/blob/bfe882d5ff4eeebb8f57c8a0f9b9e767a57870d8/libfstools/mount.c) 与 [`overlay.c`](https://github.com/openwrt/fstools/blob/bfe882d5ff4eeebb8f57c8a0f9b9e767a57870d8/libfstools/overlay.c)，包括 `fopivot()` 传入的 `upperdir`、`workdir` 以及 overlayfs 的切换流程。
[^fwtool]: ImmortalWrt 的 [`fwtool.sh`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/package/base-files/files/lib/upgrade/fwtool.sh)，处理镜像元数据、设备兼容性与 `compat_version` 比较。
[^sysupgrade]: ImmortalWrt 的 [`sysupgrade`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/package/base-files/files/sbin/sysupgrade) 与 [`80_mount_root`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/package/base-files/files/lib/preinit/80_mount_root) 初始化脚本，升级包在新系统启动时被解包。
[^nandsh]: ImmortalWrt 的 [`nand.sh`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/package/base-files/files/lib/upgrade/nand.sh) 与 filogic 平台的 [`platform.sh`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/target/linux/mediatek/filogic/base-files/lib/upgrade/platform.sh)。
[^private-address]: [RFC 1918：私有地址空间](https://www.rfc-editor.org/rfc/rfc1918.html#section-3)。
[^tcp-ip]: [RFC 1122：Internet 协议体系](https://www.rfc-editor.org/rfc/rfc1122.html#section-1.1.3)。
[^packet-format]: [RFC 768：UDP 格式](https://www.rfc-editor.org/rfc/rfc768.html)；[RFC 791：IPv4 首部](https://www.rfc-editor.org/rfc/rfc791.html#section-3.1)。
[^ethernet]: Linux [`if_ether.h`](https://github.com/gregkh/linux/blob/v5.15.167/include/uapi/linux/if_ether.h) 中的 `ETH_HLEN`、`ETH_FCS_LEN` 与 `struct ethhdr`；[IEEE 802.11 工作组资料](https://www.ieee802.org/11/)。
[^luci]: LuCI 的[接口编辑视图](https://github.com/openwrt/luci/blob/0eefc82/modules/luci-mod-network/htdocs/luci-static/resources/view/network/interfaces.js)与 [`uci.js`](https://github.com/openwrt/luci/blob/0eefc82/modules/luci-base/htdocs/luci-static/resources/uci.js)。
[^rpcd]: rpcd 的 [`uci.c`](https://github.com/openwrt/rpcd/blob/c07ab2f9/uci.c)，包括配置提交、变化事件与应用确认处理。
[^netifd-config]: netifd 的 [`config.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/config.c)、[`interface.h`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/interface.h)与 [`interface.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/interface.c)。
[^netifd-ip]: netifd 的 [`proto-static.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/proto-static.c)、[`proto.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/proto.c)、[`interface-ip.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/interface-ip.c)与 [`system-linux.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/system-linux.c)。
[^linux-device]: Linux 的 [`netdevice.h`](https://github.com/gregkh/linux/blob/v5.15.167/include/linux/netdevice.h)、[`skbuff.h`](https://github.com/gregkh/linux/blob/v5.15.167/include/linux/skbuff.h)与 [`net/core/dev.c`](https://github.com/gregkh/linux/blob/v5.15.167/net/core/dev.c)。
[^linux-ip]: Linux 的 [`ip_input.c`](https://github.com/gregkh/linux/blob/v5.15.167/net/ipv4/ip_input.c)与 [`ip_forward.c`](https://github.com/gregkh/linux/blob/v5.15.167/net/ipv4/ip_forward.c)。
