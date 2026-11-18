---
title: "从OpenWRT到计网（一）：先看懂自己的网络与OpenWrt"
published: 2026-10-25
section: blog
description: "从 OpenWrt 的接口页出发，区分 LAN/WAN、物理网口、Linux 网络设备与逻辑接口，再沿着配置认识分层封装、netifd 和内核收发路径。"
tags: [ OpenWrt, Linux, 计算机网络 ]
category: "计算机网络"
draft: false
lang: "zh-CN"
---

# 概述

## 论我为什么会开这个篇章

计网算是我最早学的四大件课程了，时间大概在大一军训之后。当时学校的校园网最多只能同时登录两个设备，我的 WSL
跑不起来，几个物联网设备也没法待在同一个局域网里互相通信。

后来为了绕开这个限制去翻校园网，一路摸到了 OpenWrt，计网也就跟着学起来了。

对计科来说，我觉得网络层以上的知识够用；真要做硬件方向，数据链路层还是得补。

所以这里的文章不按教材顺序走，而是「见到什么就学什么」的即时拿来主义。

后面都拿我的路由器 `Qihoo 360T7`、`ImmortalWrt 23.05.4 / LuCI openwrt-23.05`、kernel `5.15.167` 当例子。

## 从固件开始说起

路由器出厂时，闪存里已经躺着一整套软件：最前面是引导程序，接着是内核，后面跟着根文件系统。
拆开来看其实就是两件事：这些东西在闪存里怎么摆，通电之后又按什么顺序把控制权一棒接一棒交出去。

### 一片闪存，几段软件

我这台 `Qihoo 360T7` 用的是一颗 128 MiB 的 SPI NAND 闪存。
设备树把这片闪存划成了好几个分区，登上去跑 `cat /proc/mtd` 或 `mtdinfo` 就能看到：[^dts]

![闪存的设备树分区布局（以 128 MiB 为例）](./images/from-openwrt-to-network-1/firmware/storage-layout.svg)

分区表从 `0x0000000` 排到 `0x7a00000`，加起来一共 122 MiB，没有把 128 MiB 塞满——剩下的空间是留给 NAND 做坏块管理和擦除块对齐的。

这里最容易看走眼的是 `Factory` 和 `factory`，大小写不同，其实是两个完全不同的分区：大写的 `Factory` 存着无线校准数据，小写的
`factory` 则是原厂固件留下来的区域。
至于占大头的 `ubi`，它更像一个容器，把空间进一步切成几个「卷」（volume），真正的内核和根文件系统就装在里面：

- `fit` 卷：放升级时写进去的 FIT 镜像，内核和打包好的只读根文件系统都在里头；
- `rootfs_data` 卷：可读写的覆盖层，刷机时把 `fit` 剩下的空间全划给它，开机后再在上面初始化可写文件系统。

所以刷完同一份固件后，路由器「还能装多少插件」，看的是 `rootfs_data` 还剩多大，而不是拿 128 MiB 直接去算——只读的基础系统本身已经在
`fit` 卷里占掉一块了。

设备树里的分区顺序和大小，跟 OpenWrt 官方设备页贴出来的 `mtd` 输出完全一致。
设备页还专门提醒要先备份 `Factory` 分区：里面的无线校准数据一旦弄丢，Wi-Fi 多半就罢工了。[^devicepage]

:::note[镜像和分区不是一回事]
`/proc/mtd` 看的是底层闪存分区，`ubinfo` 看的才是 `ubi` 容器内部的卷。
刷机时写进去的 `sysupgrade.itb` 会放进 `ubi`，表现为一个叫 `fit` 的卷，并不是直接对应某个名叫「固件」的固定分区。
:::

### 上电，楷鸡

![启动链](./images/from-openwrt-to-network-1/firmware/boot-chain.svg)

**BootROM**
直接固化在 SoC 芯片内部，改不了，也不占外面的闪存分区。它只干一件最基础的事：去闪存上找到下一阶段的引导程序，加载进内存。

**BL2**
属于 Arm Trusted Firmware 的早期阶段，负责把最基本的运行环境搭起来（比如初始化内存），然后把控制权往下交。
这一步要是挂了，哪怕接上串口也往往一个字都吐不出来。

**U-Boot**
住在 `fip` 分区（Firmware Image Package，用来把多个引导组件打包在一起的容器）。
它会先读 `u-boot-env` 里的环境变量决定怎么启动，再从 `ubi` 里把内核镜像捞出来。

**内核与设备树**
固件把内核和设备树打包成一个 FIT 镜像（常见扩展名是 `.itb`）。
U-Boot 按镜像里的描述把各个组件解出来，再交给内核启动。
前面看到的那张分区表，还有系统里各个网口的名字，源头都在这份设备树里。
这台机器的升级镜像还把只读根文件系统也一并塞进了同一个 FIT，相当于一个文件里同时装着内核、设备树和基础系统。

**用户空间**
内核挂好根文件系统后，跑起来的第一个用户态进程（init）就是 OpenWrt 自己的 `procd`。
它会读取 `/etc/config` 和 `/etc/board.json`，把 `netifd`、`dnsmasq`、`uhttpd` 这些核心服务一个个拉起来——到这里，浏览器才终于能打开
LuCI 后台。

整条启动链是一环扣一环的，每一段都能单独替换：改 U-Boot 环境变量不用重刷内核，平时升级固件也不用去动 `bl2`。

:::tip[串口输出是这条链最直接的证据]
如果给路由器焊上 UART 串口，开机时会依次看到 BL2、U-Boot 和 Linux 内核吐出来的日志。
卡死在哪一阶段、哪一行之后突然没声了，问题基本就出在那一层附近。
:::

### 镜像文件

去官网下载页找固件时，通常会看到好几个名字长得很像的文件，其实文件名本身就已经写明了各自用在哪种场合。拿这台机器在
ImmortalWrt 23.05.4 下的构建产物来说：[^images]

| 文件类型                                 | 用途                         |
|--------------------------------------|----------------------------|
| `*-preloader.bin`、`*-bl31-uboot.fip` | 引导阶段用的底层组件，平时升级系统用不着       |
| `*-squashfs-sysupgrade.itb`          | 已经在跑 OpenWrt 时，日常升级用的固件包   |
| `*-initramfs-recovery.itb`           | 整个塞进内存运行的临时系统，常用于首次刷机过渡或救砖 |
| `*-ubootmod-squashfs-factory.bin`    | 刷了定制版 U-Boot 布局后，首次刷入用的固件  |

其中带 `initramfs` 的镜像会把整个根文件系统直接装进内存里跑，完全不依赖闪存上现有的系统。
所以刷机时经常拿它当「跳板」：先把这个临时系统引导起来，进系统后再跑命令把正式的 `sysupgrade` 镜像写进 `ubi`。
官方设备页写的从原厂固件刷入流程，走的就是这个路子：先把 `preloader.bin` 和 `bl31-uboot.fip` 写进引导分区，重启后让 U-Boot
通过 TFTP 拉取 recovery 镜像启动进内存，最后在临时系统里执行 `sysupgrade` 刷入正式固件。

至于 `factory.bin`，别一看到名字就觉得肯定能「从原厂 Web 后台直接上传升级」。
提不提供这个文件、能不能在原厂后台直接传，全看具体机型和分区布局。
比如我这台 360T7，在官方 OpenWrt 和 ImmortalWrt 里都分了两套构建：原厂分区布局下只给 `sysupgrade.itb` 和 recovery 镜像；只有换成了
`ubootmod`（大分区定制 U-Boot）布局，才会额外提供一个 `factory.bin`。

### What the sysupgrade did?

`sysupgrade` 是 OpenWrt 用来升级系统的命令，背后主要干三件事：校验、备份、写入。

**校验镜像元数据**
固件文件末尾附着一小段 JSON 元数据，写着支持的设备型号和配置兼容版本。
`/lib/upgrade/fwtool.sh` 会读出当前板子的型号，跟元数据里的 `supported_devices` 比对：型号不对或者大版本不兼容会直接拦下来；小版本对不上则会提示你加上
`-n` 放弃旧配置再刷。[^fwtool] 有这层检查在，一般不用担心手滑刷错别的机型固件。

**备份配置**
默认情况下，`sysupgrade` 会把 `/etc/config` 以及 `/lib/upgrade/keep.d` 里列出的配置文件打包成 `/tmp/sysupgrade.tgz`
，等新固件写完重启后再恢复回去。
如果升级时加了 `-n` 参数，就会跳过打包备份这一步，升级完直接就是干净的出厂设置。[^sysupgrade]

**写入由平台脚本决定**
像 360T7 这种联发科 Filogic 平台的机器，`platform.sh` 会给 `qihoo,360t7` 设上 `CI_KERNPART="fit"`，然后调用
`nand_do_upgrade`；
接着 `nand.sh` 里的 `nand_upgrade_fit()` 会删掉旧的 `fit` 卷和 `rootfs_data` 卷，按新固件的大小重新建好 `fit`
卷，再把镜像写进去。[^nandsh]

因为只读根文件系统已经包在同一个 FIT 镜像里了，不需要单独再建一个卷；而旧的 `rootfs_data` 在升级时被一并重建清空，原来的配置全靠升级前打好的那个
tar 包在新系统首次启动时解包恢复。

:::important[升级与保留配置是两件事]
「固件刷进去了」和「原来的设置还能接着用」是两码事。
升级前最好先想清楚要不要保留配置：如果跨了大版本、配置格式有变动，硬带着旧配置升上去反而容易出怪问题。
万一升级翻车进不去系统，只要引导没坏，还是能靠 `initramfs` 临时镜像或者 failsafe 安全模式救回来的。
:::

### 运行起来之后，哪些地方是只读的

系统正常启动之后，你看到的根目录 `/` 并不是一块完整的普通可写硬盘，而是用 overlayfs 叠出来的两层结构：

- `/rom`：只读的 squashfs 镜像，也就是固件里自带的那份基础系统，怎么改都不会动到它。
- `/overlay`：可读写的增量层，底层对应 `rootfs_data` 卷，开机时叠在 `/rom` 上面。
- `/`：把上面两层合在一起呈现出来的最终视图，效果就是「只读基底 + 可写修改」。

所以平时去改 `/etc/config/network` 的时候，新文件其实是写到了 `/overlay/upper/etc/config/network`，而 `/rom`
里的原厂默认配置丝毫未动。[^fstools]

这里的 `/overlay/upper` 是 `fstools` 挂载 overlayfs 时传给内核的底层目录，专门存放新增和改动过的文件，平时不需要直接去翻它。
想看路由器还剩多少空间可以装软件，直接跑 `df -h /overlay` 看挂载容量就行。

OpenWrt 的「恢复出厂设置」也是靠这套机制实现的：只要把 `/overlay` 这一层可写数据清空，系统自然就退回到了 `/rom` 的初始状态。
命令行里的 `firstboot`（其实就是 `jffs2reset`
的别名）干的就是这活：如果可写卷已经挂载，它就把里面的文件全删光然后重启；如果还没挂载，就先打个标记，等下次挂载时自动清空。整个过程完全不用重新擦写一遍固件。

```sh title="根文件系统的叠加结构" frame="terminal" showLineNumbers=false
# 根目录挂载信息：通常会看到 overlay 与 /rom
mount | grep -E 'overlay|/rom'

# 可写层还剩多少空间
df -h /overlay

# 固件版本与构建信息
cat /etc/openwrt_release
```

`df -h /overlay` 显示出来的可用容量，就是你真正能用来装软件、存配置的地方。
128 MiB 的闪存扣掉引导区、只读固件和文件系统本身的开销，最后留给 `/overlay` 的往往也就几十 MiB，装几个体积大点的插件就开始捉襟见肘了。

当然，「几十 MiB」只是个大概范围。因为 `rootfs_data` 是在刷机时拿剩余空间动态建出来的，你刷的固件包本身有多大、卷怎么对齐，都会影响最终能用的大小。想看自己机器上的准确数字，直接跑一遍
`df -h /overlay` 和 `ubinfo /dev/ubi0` 最靠谱。

## 先把网络画出来

搞清楚固件怎么跑起来之后，回到网络本身。先看一张最典型的家用 OpenWrt 拓扑图：

![网络拓扑](./images/from-openwrt-to-network-1/network-map/topology.svg)

路由器在中间，上下两边各连着一张网：

- **LAN 朝下**，对着家里的手机、电脑等局域网设备，路由器自己在这边的地址是 `192.168.10.1/24`。
- **WAN 朝上**，连着光猫或上级路由（比如校园网墙口），通过 DHCP 拿到了 `10.0.20.2/24`，默认网关（下一跳）指向 `10.0.20.1`。

也就是说，`192.168.10.1` 和 `10.0.20.2` 都是这台路由器自己的 IP，只不过一个用来招呼内网设备，一个用来跟上游通信。一台路由器本来就会同时揣着好几个地址，分别对接不同的网段。

:::note[WAN 描述的是角色，不等于公网]
LAN 和 WAN 只是在区分「对内」还是「对外」的网络角色。
WAN 口拿到的不一定就是公网 IP——比如图里的 `10.0.20.2` 就属于 RFC 1918 规定的内网私有地址，说明上游（光猫或校园网汇聚层）往往还隔着好几层路由和
NAT。
:::

## 一台无线路由器里有几种角色

平时我们嘴上说的「家用无线路由器」，其实是个多面手，把交换机、无线 AP、路由器，还有 DHCP、DNS、Web 后台这些服务全塞进了一个盒子里：

**交换或桥接（二层）**
负责同一个局域网内部的以太网帧转发。
机身上的几个 LAN 口和 Wi-Fi 无线接口会被拉进同一个网桥（`br-lan`）里，这样插网线的台式机和连 Wi-Fi 的手机才能处于同一个二层局域网，直接互相通信。

**路由（三层）**
负责跨网段的 IP 包转发。
当内网设备要访问外网时，路由器会查路由表挑出出口，再做转发。至于出网时顺带做的 NAT
地址转换、防火墙放行或拦截，虽然都在这条路径上配合工作，但和「查路由表选路」本身是不同的步骤。

**无线 AP（接入点）**
负责把无线终端接进来。
手机连上 Wi-Fi 后，收发的数据会通过无线驱动和 AP 接口送进刚才说的那个网桥，跟有线网口汇合。

**本机服务（应用层）**
负责处理直接找路由器自己的请求。
比如你在浏览器里打开 `192.168.10.1` 看 LuCI 界面，或者用 SSH 登上去敲命令，访问的都是跑在路由器本机上的服务进程；而手机借着路由器刷网页、看视频，走的是内核的转发路径，根本不需要经过
LuCI 的 Web 服务。

因为这几件事是同时在跑的，遇到网络问题时与其笼统地问「路由器怎么处理数据」，不如先想清楚：当前这个包是在网桥里做二层交换，在走三层路由转发，还是直接交给了路由器本机的某个服务？

## 网口、设备与逻辑接口

刚接触 OpenWrt 时，最容易被绕晕的就是各种名字：机身上印着 LAN1/LAN2/WAN，命令行 `ip link` 敲出来一堆 `eth0`、`lan1`、`br-lan`
，到了 LuCI 的「接口」页面又变成了大写的 `LAN`、`WAN`。
把下面这三层概念拆开，账就清楚了。

### 物理网口：能插网线的位置

机身后背的 LAN、WAN 插孔，只是实打实的物理水晶头插座。
硬件怎么收发信号归网卡和交换芯片管，内核驱动再把这些硬件端口映射成系统里能操作的网络设备。

要注意的是，**机身有几个插孔，不代表 SoC 里就有几块独立的网卡**。
绝大多数家用路由器都是拿一颗交换芯片（Switch）接出多个物理网口，CPU 只通过一两条内部通道（比如 `eth0`）跟交换芯片打交道，再由
DSA 驱动把各个物理口拆成系统里的 `lan1`、`lan2` 等子设备。
所以在系统里看到 `lan1@eth0` 这种写法时，意思是「`lan1` 这个交换机端口挂在主通道 `eth0` 下面」，而不是凭空多出了一个物理网口。

### Linux 网络设备：内核操作链路的对象

在终端里敲 `ip link`，列出来的就是当前网络命名空间里的 **Linux 网络设备**。
内核里用 `struct net_device` 结构体来表示它们，里面记着设备名、索引号（ifindex）、MTU、开关状态以及驱动收发函数。
它既可以对应真实的物理网口、无线 AP 接口，也可以是网桥（bridge）、回环（`lo`）这类纯软件虚拟出来的设备。[^linux-device]

在我的路由器上，主要能看到这么几个名字：

| 名称                    | 作用                                     |
|-----------------------|----------------------------------------|
| `lan1`、`lan2`、`lan3`  | 机身后背三个有线 LAN 口对应的网络设备                  |
| `phy0-ap0`、`phy1-ap0` | 2.4G / 5G 无线 AP 对应的网络设备                |
| `br-lan`              | 把有线 LAN 口和无线 AP 绑在一起的 Linux 网桥设备       |
| `wan`                 | 对应机身 WAN 口的网络设备，用来连上游网络                |
| `eth0`                | CPU 连接内置交换芯片的主以太网通道（在端口名里常显示为 `@eth0`） |

打开 LuCI 的「网络 → 接口 → 设备」页，看到的就是这张清单：`br-lan` 的类型是网桥，各个有线口和无线 AP 则各自占一行。

![设备页](./images/from-openwrt-to-network-1/network-map/luci-devices.webp)

### OpenWrt 逻辑接口：一组配置和运行状态

切到隔壁的 LuCI「接口」页，看到的 `lan`、`wan` 又是另一码事了：它们是 OpenWrt 的网络管理服务 `netifd` 维护的**逻辑接口**
，对应配置文件 `/etc/config/network` 里的 `config interface` 段落。
逻辑接口自己不是内核里的网卡，它的作用是把「用哪个内核设备、走什么协议拿 IP、配什么地址和路由」打包成一组规则。

![接口页](./images/from-openwrt-to-network-1/network-map/luci-interfaces.webp)

直接看一眼 `/etc/config/network` 里的配置就明白了：

```text title="/etc/config/network" frame="code"
# lan 是逻辑接口名，底层绑定 br-lan 这个网络设备
config interface 'lan'
	option device 'br-lan'
	option proto 'static'
	option ipaddr '192.168.10.1'
	option netmask '255.255.255.0'

# wan 是另一组逻辑配置，在 wan 设备上通过 DHCP 向外申请 IP
config interface 'wan'
	option device 'wan'
	option proto 'dhcp'
```

这几个字段翻译成人话就是：

| 字段                | 含义                         |
|-------------------|----------------------------|
| `interface 'lan'` | 给这组逻辑接口起名叫 `lan`           |
| `device 'br-lan'` | 底层绑定的 Linux 网络设备是 `br-lan` |
| `proto 'static'`  | 地址配置方式是「静态手动指定」            |
| `ipaddr`          | 给这个接口配的本机 IPv4 地址          |
| `netmask`         | 子网掩码，跟 IP 一起决定网段范围         |

:::note[这里的 proto 指的是「怎么拿地址」]
配置里的 `proto` 是告诉 `netifd` 用哪个协议脚本去配置这个接口。
比如 `static` 是静态写死 IP，不是 TCP/UDP 那种传输层协议，也不是 DHCP 里的「静态地址分配」；而 WAN 口写 `proto 'dhcp'`
，意思是让路由器启动一个 DHCP 客户端去向光猫或上级路由要 IP，所以运行时拿到的地址不会写死在配置文件里。
:::

另外，逻辑接口和底层的 Linux 网络设备也不必是一对一的。
最常见的例子就是 `wan` 和 `wan6` 两个逻辑接口，底层绑的都是同一个 `wan` 设备——一个负责走 DHCP 要 IPv4，另一个负责走 DHCPv6
要 IPv6。

### br-lan 怎样把有线和无线拧成一股绳

在 `/etc/config/network` 里，网桥设备 `br-lan` 是单独声明的：

```text title="/etc/config/network" frame="code" showLineNumbers
config device
	option name 'br-lan'
	option type 'bridge'
	list ports 'lan1'
	list ports 'lan2'
	list ports 'lan3'
```

这段配置先建了一个名叫 `br-lan` 的网桥，再把 `lan1`、`lan2`、`lan3` 三个有线口拉进网桥当成员端口。
对照 LuCI 里的网桥编辑弹窗，从上到下依次就是设备类型（网桥设备）、设备名（`br-lan`）和网桥端口（三个有线口）：

![网桥配置](./images/from-openwrt-to-network-1/network-map/luci-bridge.webp)

那无线 Wi-Fi 是怎么进到这个网桥里的？它不写在上面的 `list ports` 里，而是在无线配置文件 `/etc/config/wireless`
中反向指定自己归属哪个网络：

```text title="/etc/config/wireless" frame="code" showLineNumbers
# 这是一个无线 AP 配置节的节选
# 频段、SSID 名称、密码加密等由同一配置节里的其他字段定义
config wifi-iface
	option mode 'ap'
	option network 'lan'
```

只要加上这句 `option network 'lan'`，无线服务起来之后就会自动把对应的 AP 接口（比如 `phy0-ap0`）塞进 `lan` 所使用的
`br-lan` 网桥里，根本不用手动去改网桥的端口列表。

顺带看一眼 LuCI 的「无线概况」页，它其实也分成了上下两层：上面的 `radio0`、`radio1` 代表硬件无线电射频（比如 2.4GHz 和 5GHz
芯片），下面挂着的具体条目才是对外发信号的 AP 接入点（配置 SSID、密码和绑定的网络）。
射频硬件、AP 接入点、逻辑接口，三者各司其职。

![LuCI 无线概况](./images/from-openwrt-to-network-1/network-map/luci-wireless.webp)

把有线、无线、网桥和逻辑接口画在同一张图里，关系就一目了然了：

![有线端口和无线 AP 加入 br-lan，逻辑接口 lan 使用 br-lan 配置地址](./images/from-openwrt-to-network-1/network-map/device-interface.svg)

注意看图里的 IP 地址：`192.168.10.1/24` 是直接配在 `br-lan` 这个网桥设备上的，充当路由器自己在局域网里的三层入口。
至于底下的 `lan1`、`lan2`、`phy0-ap0` 这些成员端口，它们只管在二层转发以太网帧，自己不需要（也不应该）再去单独配
`192.168.10.x` 的 IP。

哪怕某个有线口暂时没插网线、没有物理链路信号，它也照样留在 `br-lan` 的成员名单里，等插上网线就能直接通。

## 分层：同一次通信中的四个问题

教材里讲 TCP/IP 协议栈，通常会分成应用层、传输层、网络层和网络接口层（数据链路层）。
顺便区分一下：协议模型里说的「网络接口层」，跟前面 OpenWrt UCI
配置里的「逻辑接口（interface）」只是碰巧都用了“接口”这个词，完全不是一回事。[^tcp-ip]

与其死记硬背每一层的定义，不如直接看同一次网络通信里，这四层各自在操心什么问题：

| 层次    | 操心什么问题                               | 常见协议与概念             |
|-------|--------------------------------------|---------------------|
| 应用层   | 通信双方到底要聊什么内容？数据格式怎么解析？               | DNS、HTTP、SSH 等应用协议  |
| 传输层   | 数据该交给本机的哪个进程（socket）？要不要保证可靠按序送达？    | UDP、TCP、端口号         |
| 网络层   | 最终目标 IP 是谁？跨网段时下一跳该往哪边走？             | IPv4、IPv6、路由表       |
| 网络接口层 | 在当前这一段物理链路（网线或 Wi-Fi）上，怎么把数据帧送到隔壁节点？ | 以太网、Wi-Fi、MAC 地址、网桥 |

### 封装到底加了些什么

拿最常见的「以太网跑 IPv4 + UDP」来说，发包的过程就像寄快递时一层层套包装盒：
应用程序把数据交给 UDP，UDP 在前面加上 8 字节的 UDP 头，变成 UDP 数据报；
接着交给 IP 层，IP 把整个 UDP 数据报当成负载，在前面贴上一层 IP 头；
最后到了网卡和链路层，以太网再把整个 IP 包塞进以太网帧里，头尾分别加上以太网帧头和 FCS 校验尾。

![应用数据逐层封装](./images/from-openwrt-to-network-1/network-map/encapsulation.svg)

每一层加上去的头部字段，都是为了干活用的：

- **UDP 首部**（固定 8 字节）：带着源端口和目的端口，接收端靠它找到对应的 socket 进程。
- **IPv4 首部**（基础 20 字节，带选项最长 60 字节，具体长度看首部里的 IHL 字段）：带着源 IP 和目的 IP，供沿途路由器查表选路。
- **以太网首部与尾部**（不带 VLAN 标签时首部 14 字节，外加尾部 4 字节 FCS）：带着源 MAC、目的 MAC
  和上层协议类型（EtherType），负责当前这一跳链路上的收发和校验。[^packet-format]

不过看这张标准封装图的时候，有几件实际情况心里得有数：

1. **以太网帧里装的不一定是 IP 包**。比如局域网里查 MAC 地址用的 ARP 协议，就是直接塞在以太网帧里收发的，根本不走 IP 和
   TCP/UDP。
2. **Wi-Fi 空口飞的不是图里这种 Ethernet II 帧**。手机和路由器之间无线传输用的是 802.11 帧格式；只不过无线驱动和 AP
   把数据收进来之后，会转换成以太网格式再交给 `br-lan` 网桥，所以我们平时在网桥上抓包看着跟有线差不多。[^ethernet]
3. **抓包看到的长度和形态，未必跟网线上完全一模一样**。比如末尾 4 字节的 FCS 校验码通常由网卡硬件直接检查并剥掉了，用
   `tcpdump` 往往看不到；太短的数据包在发上物理链路前还会被自动补齐（padding）。另外，应用层调一次 `send()`，到了底下一旦遇到
   TCP 分段、IP 分片或者网卡的 TSO/GSO 卸载，在网线上就可能变成好几个帧。
4. **外层包装每过一跳路由器都会换**。当数据包跨网段走路由转发时，路由器会把入口链路的二层帧头剥掉，换上出口链路的新 MAC
   头，同时把 IP 头里的 TTL 减一、重算校验和。所以分层封装并不是给数据套上一层从头到尾焊死的外壳。

## 一个配置字段怎样进入内核

前面看到，我们在 LuCI 页面里给 `lan` 填的 `192.168.10.1`，最后是挂到了内核的 `br-lan` 设备上。
一个自然的问题是：**网页表单里填的一串字符，到底是怎么一步步变成内核网卡上的 IP 地址的？**

这条链路从上到下串起了 LuCI 前端、RPC 接口、UCI 配置文件、`procd` 服务管理，最后落到 `netifd` 调内核的 Netlink 接口。
有一点可以先明确：这套流程只在「改配置、启动接口」的时候跑一次；等地址和路由真正在内核里生效之后，平时成千上万个数据包收发全由内核协议栈（甚至硬件交换芯片）直接处理，绝对不会每转一个包还去读一遍
`/etc/config/network`。

![LuCI 字段通过 UCI RPC 保存和应用，netifd 读取配置并向内核设置设备地址](./images/from-openwrt-to-network-1/network-map/config-flow.svg)

### 第一步：从 LuCI 网页表单写进 UCI

在 LuCI 的前端代码里，静态地址协议表单通过 `s.taboption()` 注册了 `ipaddr`、`netmask` 等输入框。
网页上的「IPv4 地址」输入框绑定的键名就是 `ipaddr`
——外层的接口编辑窗口管通用排版，具体的协议插件负责填上自己需要的配置项。[^luci]

当你在网页上点「保存并应用」时：

1. 前端 `uci.js` 里的 `callSet` 先发 RPC 请求，把你改的字段写进配置缓存；
2. 接着 `callApply` 触发应用流程（带超时回滚保护，防止改错网络配置把自己锁在外面）；
3. 后端的 `rpcd` 收到请求后，调 `rpc_uci_apply_config()` 把改动真正落盘写进 `/etc/config/network`，随后调
   `rpc_uci_trigger_event()` 广播一个「配置文件变了」的事件。[^rpcd]

而在 `/etc/init.d/network` 启动脚本里，早就向 `procd` 注册好了监听触发器——只要发现 `network` 或 `wireless` 配置文件有改动，就自动通知
`netifd` 重新加载：

```sh title="/etc/init.d/network：启动设置" frame="code" showLineNumbers
# 启动设置：network 服务对应的守护进程就是 netifd
procd_set_param command /sbin/netifd
```

```sh title="/etc/init.d/network：服务触发器" frame="code" showLineNumbers
# 服务触发器：一旦 network 或 wireless 配置有变动，就触发重载
procd_add_reload_trigger network wireless
```

### 第二步：netifd 读取配置，建立接口与设备关系

`netifd` 收到重载通知后，会从 `config_init_all()` 开始把配置重新扫一遍：

```text title="config.c：配置读取主流程（简化）" frame="code" showLineNumbers=false
config_init_all()
  ├─ config_init_package("network")  # 读取 /etc/config/network
  ├─ config_init_devices(...)       # 先创建或更新底层设备（如 br-lan）
  └─ config_init_interfaces()       # 再解析各个逻辑接口（如 lan、wan）
       └─ config_parse_interface(...)
            ├─ uci_to_blob(...)     # 把 UCI 文本配置转成内存里的二进制结构（blobmsg）
            ├─ interface_alloc(...) # 分配 struct interface 对象，并根据 proto 挑好协议处理器
            └─ interface_add(...)   # 挂进 netifd 的接口管理树
```

这里省掉了无线、VLAN 等其他初始化步骤。
源码里 `config_parse_interface()`
还会做不少合法性检查：被禁用的配置节会直接跳过，分配对象或注册失败时也会走清理逻辑，不是闭着眼睛照单全收。[^netifd-config]

顺着看一眼 `interface.h` 里的 `struct interface` 结构体，里面的几个核心成员正好印证了我们前面讲的概念区分：

| 结构体成员                   | 作用                                |
|-------------------------|-----------------------------------|
| `name`                  | 逻辑接口的名字，比如 `"lan"`                |
| `main_dev`              | 绑定的底层主网络设备                        |
| `l3_dev`                | 真正用来配 IP、跑三层通信的网络设备               |
| `proto_handler`、`proto` | 选中的协议处理器（如 `static`、`dhcp`）及其运行状态 |
| `proto_ip`、`config_ip`  | 保存解析出来的 IP 地址、路由、DNS 等设置          |

为什么结构体里既有 `main_dev` 又有 `l3_dev`？
因为在咱们这个简单的静态 LAN 里，它俩指的都是 `br-lan`；但如果换成 PPPoE 拨号，底层绑的物理口（`main_dev`）是 `wan`，拨号成功后真正拿
IP、走三层流量的设备（`l3_dev`）却变成了虚拟出来的 `pppoe-wan`。`netifd` 把这两个指针拆开，就是为了应付这类场景。

### 第三步：static 处理器把地址交给 Linux 内核

因为 `lan` 配的是 `option proto 'static'`，接力棒就交到了 `proto-static.c` 里的静态协议处理器手上。
当接口启动时，`static_handler()` 收到 `PROTO_CMD_SETUP` 指令，转手调用 `static_proto_setup()`，里面最核心的就两行代码：

```c title="proto-static.c：static_proto_setup() 核心逻辑" frame="code" showLineNumbers
/* 把三层通信设备（l3_dev）设为当前绑定的设备，也就是 br-lan */
interface_set_l3_dev(iface, dev);

/* 解析并应用静态 IP、掩码、网关等参数；返回 0 代表成功 */
return proto_apply_static_ip_settings(state->proto.iface,
    state->config) == 0;
```

再顺着调用链往下跟，只需盯住这四个关键节点：

| 源码文件             | 核心函数与作用                                                                          |
|------------------|----------------------------------------------------------------------------------|
| `proto.c`        | `proto_apply_static_ip_settings()`：读取 `ipaddr`、`netmask` 等配置项                    |
| `proto.c`        | `parse_static_address_option()`：解析出 IP 和掩码位数，放进 `iface->proto_ip.addr` 列表        |
| `interface-ip.c` | `interface_update_proto_addr()` 与 `interface_ip_set_enabled()`：对比新旧地址变化，触发地址启用操作 |
| `system-linux.c` | `system_add_address()`：调用 Linux 平台后端，真正向内核下发地址                                   |

到了最后一站 `system-linux.c`，`system_add_address()` 会调用 `system_addr(..., RTM_NEWADDR)`，构造一条标准的 Linux
`rtnetlink` 消息发给内核。
在这条消息的 `struct ifaddrmsg` 结构体里，最关键的就是下面这两个字段：[^netifd-ip]

```c title="system-linux.c：发给内核的 ifaddrmsg 关键字段" frame="code" showLineNumbers
.ifa_prefixlen = addr->mask, /* 子网前缀长度，比如 255.255.255.0 算出来就是 24 */
.ifa_index = dev->ifindex,  /* 目标网络设备在内核里的编号（ifindex），即 br-lan 的索引 */
```

具体的 IP 地址（`192.168.10.1`）则作为 `IFA_LOCAL` 属性附在同一条 Netlink 消息后面，一块发给内核。
你看，到了内核这一层，它根本不知道什么叫 UCI 里的 `lan`——它只认 `dev->ifindex`（`br-lan` 的设备编号）和 `24` 位掩码的 IP 地址。

顺着这段源码还能顺便看清报错逻辑：如果掩码格式不对会报 `INVALID_NETMASK`，IP 地址写错会报 `INVALID_ADDRESS`；要是最后调
Netlink 往内核加地址失败，也会把错误状态记下来，方便排查。

:::tip[排查网络问题时，把这三层状态分开看]

1. **UCI 配置文件**（`/etc/config/network`）：写的是你「希望它长什么样」；
2. **netifd 状态**（`ubus call network.interface.lan status`）：反映网络管理服务「当前认为接口是什么状态」；
3. **Linux 内核状态**（`ip addr` / `ip route`）：才是系统里「真正在生效的设备、地址和路由」。
   改了配置没生效时，顺着这三层挨个对一遍，很快就能看出卡在哪一步。
   :::

## 数据包进入 Linux 后的三个去向

搞明白了配置是怎么下发到内核的，接下来看真正收发数据包的时候，内核里是谁在干活。
这时候主角换成了两个内核结构体：`struct net_device` 和 `struct sk_buff`（简称 `skb`）。

`struct net_device` 就是前面说的网络设备；而每当网卡收到一个包，内核就会分配一个 `struct sk_buff`
来装着这段报文数据和它的随身信息（比如数据指针在哪、包有多长、从哪个 `net_device` 收进来的）。整个 Linux 网络协议栈，其实就是拿着这个
`skb` 在各个函数之间一路传递和加工。[^linux-device]

如果不考虑硬件卸载，一个数据包进到 Linux 内核后，主要会走下面三条分支中的一条：

![Linux 数据路径](./images/from-openwrt-to-network-1/network-map/kernel-path.svg)

**1. 二层桥接（Bridge）**
如果数据帧是从 `br-lan` 的某个成员口（比如 `lan1`）收进来，要发给同一个网桥下另一个口（比如 `lan2`）上的设备，它直接在二层走
`net/bridge/` 里的网桥逻辑：学习源 MAC、查 FDB 转发数据库、过桥接过滤钩子，然后直接从目标端口发出去，压根不用往上进 IP 层。

**2. 本机交付（Local Deliver）**
如果数据帧的目的 MAC 就是路由器自己（比如 `br-lan` 的 MAC），报文就会往上送进 IPv4 协议栈，先走 `ip_rcv()` 做基本检查，再查路由表决定去向。
发现目的 IP 也是路由器本机（比如 `192.168.10.1`），就会进入 `ip_local_deliver()`，再往上交给 TCP 或 UDP，最后找到对应的
socket 塞进应用进程（比如跑着 LuCI 的 `uhttpd` 或 `sshd`）。[^linux-ip]

**3. 跨网络路由转发（IP Forward）**
如果报文进了 `ip_rcv()` 之后，查路由表发现目的 IP 是外网地址（不是路由器自己），就会转入 `ip_forward()` 走三层转发路径：检查并扣减
TTL、跑 Netfilter 防火墙和 NAT 规则、查邻居表（ARP）换上出口链路的新 MAC 头，最后从出口网卡（比如 `wan`）发出去。[^linux-ip]

当然，上面这张图为了看着清爽，省掉了 IP 分片重组、GRO 聚合、ARP 邻居解析、具体的 Netfilter 钩子以及底层网卡驱动。
另外补充两个实际细节：一是内核里常见的 NAPI 收包机制并不一定都在 `ksoftirqd`
内核线程里跑（很多时候在软中断上下文就直接处理完了）；二是现在的路由器大多支持硬件交换卸载（Switch Offload）或三层流量卸载（Flow
Offloading），一旦触发硬件快转，很多流量在交换芯片里就直接转走了，根本不会完整走完上面这套软件函数。
不过无论有没有加速，理解「二层桥接、本机交付、三层转发」这三条主干分支，永远是看懂路由器数据流向的第一步。

## 用命令把三组关系对起来

光看图不过瘾，我们直接登到路由器终端上，用三组命令把前面讲的「UCI 配置 → netifd 状态 → 内核实际状态」挨个印证一遍。

### 1. 看 UCI 配置文件里写了什么

```sh title="读取逻辑接口配置" frame="terminal" showLineNumbers=false
# LAN 使用什么配置方式、绑定哪个设备？
uci -q get network.lan.proto
uci -q get network.lan.device

# LAN 的 IPv4 地址与掩码
uci -q get network.lan.ipaddr
uci -q get network.lan.netmask

# WAN 怎样取得参数、由哪个设备承载？
uci -q get network.wan.proto
uci -q get network.wan.device
```

对照前面的配置文件，这几条命令会依次吐出：

```text title="UCI 配置值" showLineNumbers=false
static
br-lan
192.168.10.1
255.255.255.0
dhcp
wan
```

`uci get` 只是纯读取配置文件，不会改动任何东西，也不会触发网络重启。

### 2. 看 netifd 眼里的接口运行状态

```sh title="查询接口运行状态" frame="terminal" showLineNumbers=false
# network.interface. 后面跟的是逻辑接口名
ubus call network.interface.lan status
ubus call network.interface.wan status
```

敲完会返回一段 JSON，看 `lan` 的状态时重点盯住这几个字段：

```json title="network.interface.lan status：关键状态字段" frame="code" showLineNumbers {3,5}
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

这里的 `device` 和 `l3_device` 就是前面在 `struct interface` 源码里看到的两个设备指针，`proto` 显示当前由 `static` 处理器接管，
`ipv4-address` 则是当前生效的 IP 和掩码位数。

### 3. 看 Linux 内核里的真实设备、地址和路由

```sh title="读取内核网络状态" frame="terminal" showLineNumbers=false
# 地址实际配在了哪个内核设备上？
ip -4 addr show dev br-lan
ip -4 addr show dev wan

# 主路由表里的出口设备和下一跳网关是谁？
ip -4 route show table main

# 各个设备的链路状态，以及 br-lan 当前有哪些成员端口？
ip -d link show
ls -1 /sys/class/net/br-lan/brif
```

先看最后一条命令列出来的 `br-lan` 网桥成员：

```text title="br-lan 网桥成员" showLineNumbers=false
lan1
lan2
lan3
phy0-ap0
phy1-ap0
```

正如前面所说，三个有线口和两个无线 AP 口全都在 `br-lan` 里面。
如果再把这份名单跟 `ip link` 输出的尖括号标志对照着看，就能把「是不是网桥成员」、「软件有没有启用（`UP`
）」和「物理网线通没通」彻底分清楚——比如某个网口没插网线，它在软件层面照样是 `UP` 且属于 `br-lan` 成员，但后面会跟着一个
`NO-CARRIER`（无物理载波信号），表示网线那头没连上设备。

再看 `ip -4 addr` 输出的核心行：

```text title="IPv4 地址输出中的关键行" showLineNumbers=false
inet 192.168.10.1/24 brd 192.168.10.255 scope global br-lan
inet 10.0.20.2/24 brd 10.0.20.255 scope global wan
```

行尾写得明明白白：内网 IP 挂在 `br-lan` 上，外网 DHCP 拿到的 IP 挂在 `wan` 上；中间的 `scope global`
表示这是全局有效、可跨网段通信的地址（区别于仅限本机的 `host` 或仅限当前链路的 `link`）。

最后看一眼主路由表（`ip -4 route show table main`）：

```text title="主路由表条目示意" showLineNumbers=false
default via 10.0.20.1 dev wan
10.0.20.0/24 dev wan proto kernel scope link src 10.0.20.2
192.168.10.0/24 dev br-lan proto kernel scope link src 192.168.10.1
```

读路由表只要抓三个词：`dev` 是从哪个内核设备发出去，`via` 是下一跳网关的 IP，`src` 是本机发包时默认选用的源 IP。
顺便留神一个撞名的地方：路由表里的 `proto kernel` 指的是「这条路由是内核根据网卡地址自动生成的」，跟 UCI 配置里的
`option proto 'static'` 完全是两码事。

到这里，整条证据链就严丝合缝地对上了：
UCI 配置文件里的 `lan` 指向 `br-lan` → `netifd` 把 `br-lan` 设为三层设备 → Linux 内核把 `192.168.10.1/24` 真正绑在
`br-lan` 上并生成直连路由。
开头在界面上看着让人眼花缭乱的几个名字，其实一个活在配置文件里，一个活在 `netifd` 的管理状态里，一个活在 Linux 内核里。

## 参考资料

[^dts]: 设备树的分区定义见 ImmortalWrt 的 [
`mt7981b-qihoo-360t7.dts`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/target/linux/mediatek/dts/mt7981b-qihoo-360t7.dts)
，其中 `spi_nand@0` 的 `partitions` 节点给出了各分区的地址与大小；OpenWrt
设备页的 [Flash Layout](https://openwrt.org/toh/qihoo/360t7_1.0#flash_layout) 给出的 `mtd` 列表与此一致。
[^devicepage]: OpenWrt 官方的 [360T7 设备页](https://openwrt.org/toh/qihoo/360t7_1.0)，包括硬件参数、闪存型号限制与 OEM
安装流程。硬件参数为 MT7981B（双核 1.3 GHz）、256 MiB RAM、128 MiB NAND 与 MT7531AE 交换芯片。
[^images]: 镜像清单与构建规则见 ImmortalWrt 23.05.4
的[下载目录](https://downloads.immortalwrt.org/releases/23.05.4/targets/mediatek/filogic/)与 [
`filogic.mk`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/target/linux/mediatek/image/filogic.mk)
中的 `Device/qihoo_360t7` 与 `Device/qihoo_360t7-ubootmod` 定义，后者说明了 `fit ... with-rootfs` 与 `factory.bin` 的生成方式。
[^fstools]: fstools 的 [
`mount.c`](https://github.com/openwrt/fstools/blob/bfe882d5ff4eeebb8f57c8a0f9b9e767a57870d8/libfstools/mount.c) 与 [
`overlay.c`](https://github.com/openwrt/fstools/blob/bfe882d5ff4eeebb8f57c8a0f9b9e767a57870d8/libfstools/overlay.c)，包括
`fopivot()` 传入的 `upperdir`、`workdir` 以及 overlayfs 的切换流程。
[^fwtool]: ImmortalWrt 的 [
`fwtool.sh`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/package/base-files/files/lib/upgrade/fwtool.sh)
，处理镜像元数据、设备兼容性与 `compat_version` 比较。
[^sysupgrade]: ImmortalWrt 的 [
`sysupgrade`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/package/base-files/files/sbin/sysupgrade)
与 [
`80_mount_root`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/package/base-files/files/lib/preinit/80_mount_root)
初始化脚本，升级包在新系统启动时被解包。
[^nandsh]: ImmortalWrt 的 [
`nand.sh`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/package/base-files/files/lib/upgrade/nand.sh)
与 filogic 平台的 [
`platform.sh`](https://github.com/immortalwrt/immortalwrt/blob/0f110722021a93e60e7442ceded7eaea67ff921b/target/linux/mediatek/filogic/base-files/lib/upgrade/platform.sh)。
[^private-address]: [RFC 1918：私有地址空间](https://www.rfc-editor.org/rfc/rfc1918.html#section-3)。
[^tcp-ip]: [RFC 1122：Internet 协议体系](https://www.rfc-editor.org/rfc/rfc1122.html#section-1.1.3)。
[^packet-format]: [RFC 768：UDP 格式](https://www.rfc-editor.org/rfc/rfc768.html)；[RFC 791：IPv4 首部](https://www.rfc-editor.org/rfc/rfc791.html#section-3.1)。
[^ethernet]: Linux [`if_ether.h`](https://github.com/gregkh/linux/blob/v5.15.167/include/uapi/linux/if_ether.h) 中的
`ETH_HLEN`、`ETH_FCS_LEN` 与 `struct ethhdr`；[IEEE 802.11 工作组资料](https://www.ieee802.org/11/)。
[^luci]: LuCI
的[接口编辑视图](https://github.com/openwrt/luci/blob/0eefc82/modules/luci-mod-network/htdocs/luci-static/resources/view/network/interfaces.js)
与 [`uci.js`](https://github.com/openwrt/luci/blob/0eefc82/modules/luci-base/htdocs/luci-static/resources/uci.js)。
[^rpcd]: rpcd 的 [`uci.c`](https://github.com/openwrt/rpcd/blob/c07ab2f9/uci.c)，包括配置提交、变化事件与应用确认处理。
[^netifd-config]: netifd 的 [
`config.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/config.c)、[
`interface.h`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/interface.h)与 [
`interface.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/interface.c)。
[^netifd-ip]: netifd 的 [
`proto-static.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/proto-static.c)、[
`proto.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/proto.c)、[
`interface-ip.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/interface-ip.c)与 [
`system-linux.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/system-linux.c)。
[^linux-device]: Linux 的 [`netdevice.h`](https://github.com/gregkh/linux/blob/v5.15.167/include/linux/netdevice.h)、[
`skbuff.h`](https://github.com/gregkh/linux/blob/v5.15.167/include/linux/skbuff.h)与 [
`net/core/dev.c`](https://github.com/gregkh/linux/blob/v5.15.167/net/core/dev.c)。
[^linux-ip]: Linux 的 [`ip_input.c`](https://github.com/gregkh/linux/blob/v5.15.167/net/ipv4/ip_input.c)与 [
`ip_forward.c`](https://github.com/gregkh/linux/blob/v5.15.167/net/ipv4/ip_forward.c)。
