---
title: "从一台服务器学Linux（一）：先看懂一台Linux服务器"
published: 2026-12-16
section: learning
description: "从首次 SSH 登录一台 Ubuntu 26.04 LTS 服务器出发，理清发行版与内核边界、从 UEFI 到 systemd 的启动过程、系统调用与 /proc、/sys 伪文件系统、现代根目录分区，并给出一份两分钟只读体检清单。"
tags: [Linux, Ubuntu, systemd, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 1
  title: "先看懂一台Linux服务器"
---

拿到一台全新的云服务器或虚拟机，SSH 连上去之后，眼前通常就一行提示符。不少人习惯直接开始装环境、传代码、改配置，等过两天服务起不来、磁盘莫名满了或者端口撞车，才回头翻这台机器到底是什么内核、用的哪套初始化程序、东西都散在哪些目录。

改配置前，花两分钟把机器本身摸清楚会省事很多。本系列都拿 Ubuntu 26.04 LTS（Resolute Raccoon）Server 当主环境，跟 Debian 或老版本 Ubuntu 差别大的地方会顺手提一嘴。

这篇先不急着装软件，先把新机器的底细摸一遍：系统分哪几层、开机怎么一步步起来、命令靠什么找内核拿数据，还有 `/` 底下那些目录各自干嘛；最后附一份两分钟就能跑完的只读体检清单，拿到新机照着敲一圈心里就有底了。

## 发行版与内核：先分清你面对的到底是什么

平时说「Linux 服务器」，其实里面是两层东西：

- Linux 内核（Kernel）：只管贴着硬件和资源的活儿，比如 CPU 调度、内存管理、文件系统抽象、网络协议栈、设备驱动。它自己不带命令行工具，也没有包管理器。
- 发行版（Distribution）：挑一个版本的内核，把用户态软件打包凑成一套能用的系统，包括 glibc、`systemd`、`coreutils`、`apt`/`dpkg` 和默认安全策略。Ubuntu 26.04 LTS 默认带的是 Linux 7.0 内核和 systemd 259。[^ubuntu-rn]

分清这两层挺有用：看内核特性（网络栈行为、cgroup v2、eBPF 这些）盯内核版本；看配置文件放哪、软件源怎么写、某个命令怎么实现，看发行版。连上机器头两条命令，先认个身份：

```sh title="确认发行版身份与内核信息" frame="terminal" showLineNumbers=false
cat /etc/os-release
uname -a
```

`/etc/os-release` 就是一份键值文本，人读脚本读都顺手，主要看 `PRETTY_NAME`、`VERSION_ID`（比如 `26.04`）和 `VERSION_CODENAME`（比如 `resolute`，后面配第三方 APT 源经常要填）。[^os-release] `uname -a` 打印的是内核信息，重点看两处：

- 内核发行号（如 `7.0.x-xx-generic`）：前面是主次版本号，后面后缀说的是内核风味。通用物理机和普通虚拟机多半是 `generic`，云厂商定制内核常见 `aws`、`azure`、`gcp`，裁掉的驱动模块会不太一样。
- CPU 架构（`x86_64` 或 `aarch64`）：下预编译二进制或者拉镜像前先瞄一眼，别把 amd64 的包拷到 ARM 机器上跑。[^uname]

:::note[Ubuntu 26.04 LTS 的默认基础命令变化]
从 Ubuntu 25.10 到 26.04 LTS，默认把大部分基础命令从传统 GNU coreutils 换成了 Rust 重写的 `rust-coreutils`（`uutils`，包名 `coreutils-from-uutils`），`sudo` 也默认切到了 `sudo-rs`（老的 C 版改叫 `sudo.ws`）。[^ubuntu-rn] 考虑兼容性和安全，`cp`、`mv`、`rm` 这几个动文件的命令还是由 GNU 版提供。敲一下 `ls --version`、`cp --version`、`sudo --version` 就能看出自己用的是哪套；老脚本要是依赖 GNU 的报错格式或冷门参数，就用 `gnu` 前缀命令（如 `gnuls`）或者装回 `coreutils-from-gnu`。
:::

## 从通电到 SSH 登录：一台服务器是怎么起来的

服务器按电源或执行 `reboot` 后，会按顺序经历五个阶段：

![Ubuntu 26.04 LTS 服务器从通电到 SSH 登录的启动流程](./images/server-overview/boot-chain.svg)

### 1. UEFI / BIOS 固件

通电后先跑主板（或虚拟化平台）自带的固件。自检（POST）、初始化内存和总线，然后按启动顺序找引导盘。现在的云服务器和虚拟机基本都是 UEFI，固件直接去磁盘的 EFI 系统分区（开机后通常挂在 `/boot/efi`）里找引导程序，把控制权交出去。

### 2. GRUB 2 引导程序

GRUB 2 起来后会读 `/boot/grub/grub.cfg`，列出可选的内核。它干的活很直接：把 `/boot/` 里的压缩内核（`vmlinuz-*`）和配套的初始内存盘（`initrd.img-*`）塞进内存，再把启动参数递给内核。

参数里写着根分区在哪（比如 `root=UUID=...`）、刚挂载时是不是只读（`ro`），还有串口或调试开关。开机之后随时 `cat /proc/cmdline`，就能看到这次启动到底传了什么进去。

### 3. Linux 内核与 initramfs

内核接手后开始初始化 CPU、内存管理和内置驱动，紧接着会卡在一个「先有鸡还是先有蛋」的问题上：根文件系统 `/` 可能在 NVMe、LVM、软 RAID 甚至加密盘上，挂载它得先加载对应驱动和用户态工具，可这些东西偏偏就躺在还没挂载的 `/` 里面。

initramfs（初始内存文件系统）就是干这个的。GRUB 提前把它和内核一起放进内存，内核启动后先解出一个临时内存根文件系统，在里面加载存储驱动、拉起 LVM 或解锁加密盘，把真正的根分区挂上来，最后 `switch_root` 切过去，扔掉临时盘。[^bootup]

:::tip[Ubuntu 26.04 LTS 的 initramfs 生成器变化]
新装的 Ubuntu 26.04 LTS 默认把 initramfs 生成器从老一套 `initramfs-tools` 换成了 `dracut`，跟 RHEL/Fedora 靠齐了，在 initrd 阶段跟 `systemd` 贴得也更紧。[^ubuntu-rn] 以后改完磁盘或引导配置要重打镜像，新装机器跑 `sudo dracut -f`，想看镜像里打进了哪些模块用 `lsinitrd`，自定义配置放 `/etc/dracut.conf.d/`；如果是从 24.04 这类老版本原地升级上来的，机器上可能还留着原来的 `update-initramfs -u` 和 `/etc/initramfs-tools/`。动手前先敲一下 `command -v dracut update-initramfs`，看清本机装的到底是哪套。
:::

### 4. PID 1（`systemd`）接管用户空间

切到目标根文件系统后，内核拉起整个系统的第一个用户态进程，也就是 PID 1。习惯上内核找 `/sbin/init`，在 Ubuntu 上敲 `ls -l /sbin/init`，会看到它就是个指向 `../lib/systemd/systemd` 的软链接。

`systemd` 接手后，按依赖关系并行拉起各种单元：挂 `/etc/fstab` 里剩下的分区、起 `systemd-journald` 记日志、起 `systemd-networkd` 配网卡和路由、拉 `sshd` 等你连。[^bootup] Ubuntu 26.04 LTS 带的 systemd 259 已经把 cgroup v1 彻底移除了，服务和容器现在全在 cgroup v2 下面管。[^ubuntu-rn]

### 5. 登录与业务就绪

等 `sshd` 监听好端口（或者本地控制台起好 `getty`），机器才算能登上去用。

记这五个阶段主要是为了挂机时好猜大概卡哪儿：

- 升完内核直接失联、连内核日志都没有：多半卡在固件或 GRUB，得开云厂商的 VNC / 串口控制台在菜单里切回旧内核。
- 停在 `initramfs` 提示符或者报错找不到根设备：常见是 `/etc/fstab` 写错 UUID、盘变了或者 initrd 缺驱动，得进救援 Shell 处理。
- SSH 能连，但开机巨慢或者某个服务没起来：问题已经到用户态了，直接 `systemd-analyze` 看耗时，`systemd-analyze blame` 或 `journalctl -b` 顺着报错找。

## 用户态、内核态与「一切皆文件」的边界

连上之后跑的 `ps`、`free`、`ip`，其实都只是普通的用户态进程。CPU 用特权级把用户空间和内核空间隔开了，用户态程序不能直接碰硬件寄存器，也不能自己去翻内核内存里的进程表和页表。

想跟内核拿数据，得走系统调用（System Call）。一般是通过 glibc 封装好的函数触发陷入，切到内核里，由内核查权限、取数据，再拷贝回用户空间。

![运维命令怎样向内核要数据：系统调用边界与 /proc、/sys 伪文件系统](./images/server-overview/user-kernel-procfs.svg)

平时敲的命令跟内核要数据，基本就走这两条路。

### 路径一：通过 `/proc` 和 `/sys` 伪文件系统

Linux 把一堆内核状态挂到了 `/proc` 和 `/sys` 下面。命令直接调普通的 `open()`、`read()`，跟读文本文件没两样，就能拿到实时数据：[^procfs]

- `/proc`（procfs）：管进程和运行时信息。每个进程一个 `/proc/<pid>/` 目录（比如 `/proc/1/cmdline` 是 1 号进程的启动命令）；根目录下的 `/proc/meminfo`、`/proc/cpuinfo`、`/proc/uptime`、`/proc/loadavg` 分别对应内存、CPU、运行时间和负载，`free`、`ps`、`uptime` 干的活很大一部分就是读完这些文件再排个版。`/proc/sys/` 下面还放了一堆能写的内核参数（`sysctl` 就是读写这里）。
- `/sys`（sysfs）：按层级暴露设备、驱动和子系统属性。比如 `/sys/block/` 列块设备和队列参数，`/sys/class/net/` 放每块网卡的状态统计，`/sys/fs/cgroup/` 就是 cgroup v2 那棵树。[^sysfs]

这俩目录里的「文件」根本不在硬盘上，也不占空间。敲 `ls -l /proc/meminfo` 大小写着 `0`，`cat /proc/meminfo` 却能打出一堆实时数据，是因为你 `read()` 那一刻内核才现场把内存里的统计结构拼成文本塞回来。

### 路径二：直接系统调用与 Netlink

入门文章爱喊「Linux 一切皆文件」，不过在现在的服务器上这话得打点折。

好多命令压根不靠读 `/proc`：`uname` 直接调 `uname(2)` 拿结构体；`df` 对每个挂载点调 `statfs(2)` 查块和 inode 统计；`ip` 和 `ss` 更省事，直接开个 `AF_NETLINK` 套接字，走 Netlink 跟内核网络栈传二进制消息，比老早的 `netstat` 逐行解析 `/proc/net/tcp` 快多了，连接数高时也省开销。[^netlink]

早点分清这两条路，后面用 `strace` 追卡住的命令，或者看容器隔离视图时，就不会奇怪为什么有的参数改 `/proc/sys` 就行，有的状态在 `/proc` 里翻遍了也找不着。

## 看懂根目录 `/`：哪些该改，哪些别碰

Linux 没有 Windows 里的 `C:`、`D:` 盘符概念。不管服务器插了几块物理硬盘、划了几个分区、挂了几个内存盘，最后都挂在一棵以 `/` 为起点的目录树上。这套目录约定来自 FHS（Filesystem Hierarchy Standard）。[^fhs]

![现代 Ubuntu 服务器根目录 / 的职责分区（含 usr-merge 与伪文件系统）](./images/server-overview/fhs-directory-map.svg)

刚看 `/` 底下十来个目录容易发懵，按「谁管它、重启留不留、占不占硬盘」分一下就好记了：

| 目录 | 存放内容 | 磁盘占用与重启留存 | 日常操作原则 |
|---|---|---|---|
| `/usr` | 系统命令（`bin`/`sbin`）、共享库（`lib`）与只读文档资源 | 占磁盘，重启保留 | 交给 `apt`/`dpkg` 管，不手工改动里面文件 |
| `/usr/local` | 管理员手工编译或自行安装的程序与脚本 | 占磁盘，重启保留 | 放自装 CLI 工具，不与系统包打架 |
| `/boot` | 内核镜像 `vmlinuz`、initrd 与 GRUB 配置 | 占磁盘，重启保留 | 空间不足时通过 `apt autoremove` 清理旧内核，别手动乱删 |
| `/etc` | 全机静态配置文件（网络、SSH、服务覆盖、软件源等） | 占磁盘，重启保留 | 运维改配置的主战场；修改前建议先备份 |
| `/var` | 运行中不断增长的可变数据（日志 `/var/log`、数据库、缓存、APT 状态） | 占磁盘，重启保留 | 磁盘爆满的第一排查重点 |
| `/opt`、`/srv` | 第三方打包好的独立软件（`/opt`）与本机对外提供的业务数据（`/srv`） | 占磁盘，重启保留 | 部署独立大型应用或数据目录的推荐落脚点 |
| `/home`、`/root` | 普通用户主目录与管理员主目录 | 占磁盘，重启保留 | 日常操作尽量用普通用户，放个人脚本与密钥配置 |
| `/run` | 本次开机产生的 PID 文件、Unix Socket 与运行时锁 | 内存盘（`tmpfs`），重启清空 | 只作运行态记录，绝不放持久化数据 |
| `/tmp` | 通用临时文件目录（带 Sticky Bit，互不删他人文件） | 重启清空或定期清理 | 只放可随时丢弃的临时产物 |
| `/mnt`、`/media` | 手工临时挂载或可移动介质的挂载点 | 挂载目标决定 | 临时挂盘核对数据用，长期数据盘通常单独规划挂载点 |
| `/proc`、`/sys` | 内核进程、参数、硬件与 cgroup v2 伪文件系统 | 不占磁盘，实时生成 | 观测和临时调参入口，不要当普通磁盘目录备份 |
| `/dev` | 磁盘、分区、终端与伪设备（`null`、`zero`、`urandom`）节点 | 内存维护（`devtmpfs`） | 设备访问接口，不往里拷贝普通业务文件 |

### 现代 Ubuntu 上的 usr-merge

在 Ubuntu 26.04 LTS 上执行 `ls -ld /bin /sbin /lib /lib64`，你会看到它们全都是指向 `usr/*` 的符号链接：

```text title="usr-merge 下的根目录软链接示意" frame="none"
lrwxrwxrwx 1 root root 7 ... /bin -> usr/bin
lrwxrwxrwx 1 root root 8 ... /sbin -> usr/sbin
lrwxrwxrwx 1 root root 7 ... /lib -> usr/lib
lrwxrwxrwx 1 root root 9 ... /lib64 -> usr/lib64
```

不少老教程还在讲「`/bin` 放救命命令，`/usr/bin` 放系统起来后才挂的非必需程序」。那是几十年前 `/usr` 经常单独挂小盘的时代留下的分法；现在早期挂载全归 initramfs 管，Ubuntu 这些主流发行版早就做完 usr-merge 了，二进制和库全收进了 `/usr`，根目录下的 `/bin`、`/sbin`、`/lib` 就是为了兼容老脚本里写死的路径（比如 `#!/bin/bash`）。

:::warning[运维中最容易踩的三个目录坑]
1. 直接改 `/usr/lib/systemd/system/` 里的服务文件：包一升级，你改的东西就会被悄悄覆盖。想改配置，放 `/etc/systemd/system/` 或者用 `systemctl edit` 建 drop-in（第 8 篇细讲）。
2. 把要留着的数据塞进 `/run` 或 `/tmp`：`/run` 在内存 `tmpfs` 上，重启全没；`/tmp` 也可能被定时清理掉。
3. 查空间直接 `du -sh /*` 不排除伪文件系统：这么扫会扎进 `/proc` 和 `/sys`，慢不说，还刷一屏权限报错和假大小。看根分区占用加个 `-x`（别跨挂载点），写 `sudo du -xhd 1 /`。
:::

## 两分钟只读体检清单：摸清一台新服务器的家底

下面这组命令全都是只读的，不改配置不停服务，连线上正在跑业务的机器也能直接敲。

可以在 Ubuntu 26.04 LTS 虚拟机里按顺序跑一遍，对着下面这张表看输出就行：

```sh title="新服务器六步只读体检清单" frame="terminal" showLineNumbers=false
# 1. 身份、架构、运行时间与主机状态
cat /etc/os-release
uname -a
uptime
hostnamectl

# 2. CPU 拓扑、虚拟化类型与内存概览
lscpu | grep -E 'Architecture|Model name|CPU\(s\)|Thread|Core|Hypervisor'
free -h

# 3. 块设备布局与真实磁盘占用（过滤掉 tmpfs 内存盘与 snap 的只读 squashfs）
lsblk -f
df -hT -x tmpfs -x devtmpfs -x squashfs

# 4. 网卡地址、默认路由与本机监听端口
ip -br addr
ip route
sudo ss -tulnp

# 5. 启动耗时、失败单元与进程树概览
systemctl --failed
systemd-analyze
ps -ef --forest | head -n 30

# 6. Ubuntu 26.04 LTS 关键基线核对（全系列后续篇章会对照这些版本）
stat -fc %T /sys/fs/cgroup
systemctl --version | head -n 1
ls --version | head -n 1
cp --version | head -n 1
sudo --version | head -n 1
```

上面这些跑完，不用逐行死记，挑表里最有用的几列看就行：

| 检查命令 | 重点看哪一列 / 哪一行 | 能立刻判断什么 |
|---|---|---|
| `uptime` | 末尾的 `load average` 三个数 | 过去 1、5、15 分钟的平均活跃/等待任务数；新空机应接近 `0`，明显超过 CPU 核数就要留意（第 14 篇细拆） |
| `lscpu` | `CPU(s)` 与 `Hypervisor vendor` | 总逻辑核数，以及这是物理裸机还是跑在 KVM / Hyper-V / VMware 里的虚拟机 |
| `free -h` | **`available`** 列（不是 `free` 列） | 系统真实可立即分配给新程序的内存；Linux 会主动把空闲内存拿去做 Page Cache，所以 `free` 很小往往完全正常 |
| `lsblk -f` | `NAME`、`FSTYPE`、`UUID`、`MOUNTPOINTS` | 共有几块盘、各自文件系统是 `ext4` 还是 `xfs`、是否有未分区的空白数据盘 |
| `df -hT` | `Type` 与 `Use%` | 真实磁盘分区的剩余空间；顺手确认 `/boot` 或 `/` 有没有偏小（Ubuntu 上 snap 包默认以只读 `squashfs` 挂载且永远显示 `100%`，用 `-x squashfs` 过滤后不会被误导） |
| `ip -br addr`、`ip route` | 接口名、`UP`/`DOWN`、`default via` | 这台机器实际用的网卡名（如 `ens*`、`enp*`、`eth0`）、内网 IP 和默认出口网关 |
| `sudo ss -tulnp` | `Netid`、`Local Address:Port`、`Process` | 此时此刻有哪些服务已经在监听；重点分辨是只绑 `127.0.0.1` 还是绑 `0.0.0.0` / `::` 对外暴露 |
| `systemctl --failed` | 是否显示 `0 loaded units listed` | 开机过程有没有任何服务启动失败，新机器这里应为空 |
| `stat -fc %T /sys/fs/cgroup` | 输出应为 `cgroup2fs` | 确认系统运行在纯 cgroup v2 模式下，为第 8 篇资源限额与第 18 篇容器实验做确认 |

:::tip[留一份本机基线档案]
可以把上面这组命令的输出重定向存一份基线（比如 `~/server-baseline.txt`）。以后升内核、加挂硬盘、调防火墙或装容器运行时，拿新状态跟这份基线一对照，多出了哪些端口、挂载点和内核模块一眼就能看出来。
:::

## 小结与下一篇

到这里，一台新 Ubuntu 26.04 LTS 服务器的底细基本就算摸清了。手里有了这份只读体检基线，后面不管遇到开机失联、命令行为和老机器对不上，还是磁盘悄悄涨满，至少知道先往哪一层查。

前面体检清单里用了 `df -h` 看磁盘空间。实际运维里常碰到两件挺反直觉的事：用 `rm` 删掉了几十 GB 的大日志文件，`df -h` 显示的可用空间却没变；或者磁盘还剩一半容量，新建文件偏偏报错 `No space left on device`。下一篇《文件系统、inode 与链接》就从这两个现象讲起，把文件名、目录项、inode、数据块和打开文件描述符之间的关系理清楚。

[^ubuntu-rn]: [Ubuntu 26.04 LTS (Resolute Raccoon) Release Notes](https://documentation.ubuntu.com/release-notes/26.04/)，见内核版本、systemd 259、`dracut`、`rust-coreutils` 与 `sudo-rs` 相关说明。
[^os-release]: [freedesktop.org `os-release(5)`](https://www.freedesktop.org/software/systemd/man/latest/os-release.html)，见发行版标识字段定义。
[^uname]: [Linux `uname(2)`](https://man7.org/linux/man-pages/man2/uname.2.html) 与 [`uname(1)`](https://man7.org/linux/man-pages/man1/uname.1.html)。
[^bootup]: [systemd `bootup(7)`](https://www.freedesktop.org/software/systemd/man/latest/bootup.7.html)，见从固件、引导器、initrd 到 systemd 用户空间的完整启动流程。
[^procfs]: [Linux `proc(5)`](https://man7.org/linux/man-pages/man5/proc.5.html)，见 `/proc` 进程信息伪文件系统与 `/proc/sys` 说明。
[^sysfs]: [Linux `sysfs(5)`](https://man7.org/linux/man-pages/man5/sysfs.5.html)，见设备模型与子系统导出目录结构。
[^netlink]: [Linux `netlink(7)`](https://man7.org/linux/man-pages/man7/netlink.7.html) 与 [iproute2 `ss(8)`](https://man7.org/linux/man-pages/man8/ss.8.html)。
[^fhs]: [Filesystem Hierarchy Standard 3.0](https://refspecs.linuxfoundation.org/FHS_3.0/fhs/index.html)，见根目录各顶层目录职责定义。
