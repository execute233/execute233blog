---
title: "从一台服务器学Linux（十）：磁盘、分区、挂载与文件系统"
published: 2026-12-19
section: learning
description: "数据盘还很空，根分区为什么满了？用一个跨越挂载操作的文件描述符复现问题，再给空白虚拟盘分区、创建 ext4，验证按 UUID 自动挂载和故障回退。"
tags: [Linux, Ubuntu, 磁盘, 文件系统, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 10
  title: "磁盘、分区、挂载与文件系统"
---

## 数据盘还空着，根分区怎么先满了？

服务器重启后，应用照常往 `/srv/data/app.log` 写日志。上午却突然收到根分区容量告警，登上去一看，数据盘明明已经挂在 `/srv/data`，空余空间还剩一大截。更怪的是，业务请求一直没断，目录里的 `app.log` 大小却一动不动。

只要应用比数据盘早起来半分钟，这三件怪事就会同时撞上：应用先在系统盘上打开了日志文件，随后数据盘才挂到 `/srv/data`，把底下原来的目录盖住了。此时从 Shell 查路径，看到的是新挂上来的数据盘；可应用手里攥着原来的文件描述符，数据照旧往系统盘里灌。

遇到这种情况，先在应用所在的挂载命名空间里查两件事：

```bash title="目录在哪个文件系统上？它本身是挂载点吗？" frame="terminal" showLineNumbers=false
findmnt -T /srv/data -o TARGET,SOURCE,FSTYPE
findmnt -M /srv/data -o TARGET,SOURCE,FSTYPE,UUID
df -hT / /srv/data
```

`-T` 随便传个普通路径就行，它会顺着往上找到承载这条路径的文件系统。假如 `/srv` 没单独挂盘、数据盘也没挂上，第一条命令查出来的就是 `/`。`-M` 更严格，要求 `/srv/data` 自己就是挂载点；不是的话什么也不输出，退出码非零。[^mount]

不过这两条命令都只能回答「现在这个路径归谁」，看不出进程手里打开的 fd 到底指着哪块盘。下面拿一块空白虚拟盘，把「挂载前」和「挂载后」两个时刻拆开演一遍。

## 动手前先认盘，别上来就分区

实验准备一台带控制台和快照的 Ubuntu 26.04 LTS Server 虚拟机，再额外挂一块 5 GiB 空白数据盘。后面统一拿 `/dev/vdb` 表示这块盘，`/srv/data` 是专门留给实验的新目录。缺命令的话，直接从 Ubuntu 仓库安装 `parted`、`e2fsprogs`、`xfsprogs` 和 `smartmontools` 就行。

:::caution[只想挂载已有数据盘？跳过分区和格式化]
从快照恢复的盘、旧机器拆下来的盘、刚挂到新实例的云盘，里面多半已经有数据。`mklabel` 会直接改写分区表，`mkfs` 会写进一套新的文件系统元数据。这两步一旦执行，靠恢复 `/etc/fstab` 可救不回来。手头没有独立空盘时，做到只读检查就停手。
:::

### 把设备名和后台里的盘对上号

```bash title="对比接盘前后的设备树" frame="terminal" showLineNumbers=false
findmnt -T / -o TARGET,SOURCE,FSTYPE
lsblk -o NAME,PATH,TYPE,SIZE,MODEL,SERIAL,WWN,FSTYPE,MOUNTPOINTS
lsblk -f
swapon --show
```

常见盘符长这样：SCSI 盘和走 SCSI 子系统的 SATA 盘多半叫 `/dev/sdb`，分区叫 `/dev/sdb1`；virtio-blk 虚拟盘一般叫 `/dev/vdb`，分区叫 `/dev/vdb1`；NVMe 稍特殊一点，`/dev/nvme0n1` 是一个命名空间，分区号前得多加个 `p`，比如 `/dev/nvme0n1p1`。

认盘先从 `/` 的来源查起，顺着 `lsblk` 这棵树一路往上摸。根目录要是在 `/dev/mapper/...` 上，还得继续找到底下托着这个逻辑卷的分区和整盘。别看整盘那一行没写挂载点，就觉得这块盘闲着没人用；它的子分区完全可能正扛着根文件系统、Swap、LVM 或 RAID。[^lsblk]

接着把新出来的设备容量、序列号（`SERIAL`）或 WWN 跟虚拟机配置对上号。平台不给序列号时，就用接盘前后的设备树差异和平台卷 ID 交叉核对。锁定目标盘后，再扫一眼签名：

```bash
lsblk -f /dev/vdb
sudo wipefs --no-act /dev/vdb
sudo blkid -p /dev/vdb
```

扫整盘时往往只能认出 `PTTYPE="gpt"`，真正的文件系统签名在分区里；盘上如果已经有分区，记得逐个核对，比如 `sudo blkid /dev/vdb1`。哪怕什么签名都没扫出来，也不能断定盘里一定没数据。只要来路说不清，或者底下挂着意料之外的子设备，做到这里就直接停手。

### 分区表划边界，文件系统管内容

传统 MBR 只有 4 个主分区表项，想多划分区得套一层扩展分区来装逻辑分区；在 512 bytes 逻辑扇区的磁盘上，32 位扇区寻址也把常规可用范围卡在了约 2 TiB。GPT 地址宽得多，盘尾还会留一份备份分区表和表头。除非得兼容老设备，新数据盘直接选 GPT 就行。[^parted]

初始化只做这一回。动手前先给虚拟机打快照，确认快照把测试盘也覆盖了，或者保证这块盘随时能直接丢掉。下面几条命令按顺序跑，确认上一条没报错再往下敲：

```bash title="仅在确认可清空的虚拟盘上新建分区" frame="terminal" showLineNumbers=false
sudo parted --script /dev/vdb mklabel gpt
sudo parted --script /dev/vdb mkpart data ext4 1MiB 100%
sudo udevadm settle
sudo parted /dev/vdb unit s print
lsblk -f /dev/vdb
```

`data` 是 GPT 分区名，`1MiB` 给起点留出常用的对齐边界，`100%` 表示一路划到可用区域末尾。容易让人误会的是 `mkpart` 里那个 `ext4`：它只是帮 Parted 挑分区类型，压根没帮你创建 ext4。跑完后应该能看到新的 `part` 设备，`FSTYPE` 依然是空的。要是没刷出新分区，先查分区表和内核消息，别图省事改成对整盘跑 `mkfs`。

## ext4 和 XFS 怎么选

第 2 篇聊 inode 时，我们已经把「文件名」和「文件内容」分开了。再往下看一层，文件系统自己还得记账：总共有多大、哪些块空闲、每个文件占了哪些块。ext4 靠超级块记块大小、块总数、UUID 和特性标志，把空间分成块组（block group）来管，再通过组描述符标出块位图、inode 位图和 inode 表的位置。[^ext4]

如果文件里有一段内容连续占了 100 个块，现代文件系统不会为这 100 个块逐个存地址，而是用 extent 记成一段逻辑范围和对应的物理起点。ext4 和 XFS 都用 extent，差别主要在空闲空间管理和 inode 分配方式上：

| 要考虑的问题 | ext4 | XFS |
|---|---|---|
| 空间怎么组织 | 块组（block group） | 分配组（allocation group），不同组可以并行分配 |
| 小文件很多时 | 创建时定好各块组的 inode 容量，留意 `df -i` | 按需分配 inode，仍受可用空间和分配上限约束 |
| 崩了靠什么恢复 | 默认 `data=ordered` 下记元数据日志，相关数据块先于元数据事务提交落盘 | 记元数据日志，挂载时重放未完成的更新 |
| 底层设备扩容后 | 可在线跑 `resize2fs`，参数传设备 | 可在线跑 `xfs_growfs`，通常传挂载点 |
| 以后想缩容 | 支持离线缩小，先缩文件系统，再缩底层设备 | 常规运维按新建较小文件系统、迁移数据和切换挂载点规划 |

除了默认模式，ext4 还有 `data=journal` 和 `data=writeback`。前者连文件数据本身也一起写进日志，后者则不保证数据块和元数据谁先提交。不过得说清楚，文件系统日志主要是扛崩溃恢复的，撤不回手滑误删，也替代不了应用自己对持久化时机的控制。至于 XFS，它的缩容受内核、工具版本和分配组布局限制，不能把扩容步骤倒过来跑一遍就完事。[^xfs]

这次实验选 ext4。确认新分区确实是 `/dev/vdb1`，只对它建文件系统：

```bash title="在新分区上创建 ext4 并记录标识" frame="terminal" showLineNumbers=false
sudo mkfs.ext4 -L appdata /dev/vdb1
sudo udevadm settle
sudo blkid /dev/vdb1
sudo tune2fs -l /dev/vdb1 | grep -E 'UUID|Block size|Inode count|Blocks per group'
```

这里的 `appdata` 是文件系统标签，和分区名 `data`、将来要挂的目录名各管各的，互不相干。

:::note[为什么从 1MiB 起跳正好是扇区 2048？]
看上面 `parted /dev/vdb unit s print` 对这块 5 GiB 盘的输出，在 512 bytes 逻辑扇区下，第一个分区会从扇区 `2048` 起跳、到 `10483711` 结束。算一下起点正好是 `2048 × 512 = 1048576 bytes`，也就是 1 MiB，既给开头的 GPT 分区表留足空间，也自然对齐到常用边界；盘尾同样会空出一小段给 GPT 备份分区表和表头。格式化完成后，`blkid` 扫出来的 `UUID` 就写在这个分区的元数据里，和整盘其他区域互不干扰。
:::

## 动手复现：先打开文件，再把盘挂上去

复现开头那个场景不用真去搭一套后端服务，让 Bash 扮演写日志的进程就行。下面几组命令要在同一个 Bash 会话里顺着敲，只动新建的实验目录；如果 `mkdir` 提示目录已经存在，先查清楚原来是干嘛的，别直接往上写。

```bash title="在系统盘上留下一个打开的 fd" frame="terminal" showLineNumbers=false
sudo mkdir /srv/data
sudo install -o "$(id -u)" -m 600 /dev/null /srv/data/under
exec 3>>/srv/data/under
printf 'before mount\n' >&3
stat -Lc '%d:%i %n' /proc/$$/fd/3 /srv/data/under
findmnt -T /srv/data -o TARGET,SOURCE,FSTYPE
```

`exec 3>>` 让当前 Shell 一直攥着 fd 3 不放。`stat -L` 顺着 `/proc/$$/fd/3` 的符号链接找到目标文件，`%d:%i` 同时打出设备号和 inode 号。不同文件系统完全可能出现相同的 inode 号，所以必须两列合着比。这时两行数字应该完全一致。

```bash title="挂上数据盘，比较新路径和旧 fd" frame="terminal" showLineNumbers=false
sudo mount /dev/vdb1 /srv/data
findmnt -M /srv/data -o TARGET,SOURCE,FSTYPE,UUID
ls -la /srv/data
```

确认输出里的来源和 UUID 对得上刚才建好的 ext4，再接着往下做。新文件系统里通常躺着个 `lost+found`，刚才建的 `under` 已经看不见了。

```bash
printf 'after mount\n' >&3
printf 'data disk\n' | sudo tee /srv/data/on-disk
stat -Lc '%d:%i %n' /proc/$$/fd/3 /srv/data/on-disk
awk '$5 == "/srv/data"' /proc/self/mountinfo
```

![从虚拟盘、GPT 分区和 ext4 到 VFS 挂载树，挂载前打开的 fd 3 仍指向系统盘上的 under](./images/disk-mount/mount-tree.svg)

`mount` 干的事很直接：把一个文件系统的根目录接到当前挂载命名空间的指定位置。以后 VFS 从 `/srv` 往下解析 `data`，撞上这个挂载点，接下来的查找就顺理成章切到数据盘的根目录去了。想看内核里的挂载记录，翻 `/proc/self/mountinfo`：前两列是挂载 ID 和父挂载 ID，第 4 列是本次挂载在原文件系统内的根，第 5 列是进程实际可见的挂载点。[^vfs]

可 `printf ... >&3` 走的是另一条路。挂载前 Shell 早就通过 `open` 或 `openat` 拿到了打开文件的引用，后面的 `write` 只管往里写，根本不会重新解析 `/srv/data/under`。所以两次 `stat` 下来，fd 3 的设备号和 inode 号纹丝不动，新写进去的 `on-disk` 却已经换了另一个设备号。

### 想给同一份数据多开个入口？试试 bind mount

要是业务还要求从另一个目录也能访问同一批文件，做一次 bind mount 就够了：

```bash
sudo mkdir /mnt/data-view
sudo mount --bind /srv/data /mnt/data-view
stat -c '%d:%i %n' /srv/data/on-disk /mnt/data-view/on-disk
sudo umount /mnt/data-view
sudo rmdir /mnt/data-view
```

两条路径对应同一对设备号和 inode 号，从哪边改文件，另一边立马同步。不过别拿它当备份用，`--bind` 不会复制数据；普通的 `--bind` 也不会把源目录里的子挂载递归带过去。[^mount]

现在把 fd 3 关掉，切回根目录（别让 Shell 自己占着挂载点），再卸掉实验盘看看底下藏着什么：

```bash
exec 3>&-
cd /
sudo umount /srv/data
cat /srv/data/under
```

屏幕会打出两行：

```text
before mount
after mount
```

那行 `after mount` 就是开头那批「消失」的日志。它们在系统盘上还有目录项，链接数也没归零，所以第 9 篇用过的 `lsof +L1` 未必抓得到它们。线上撞见这类排查，直接拿 `/proc/进程号/fd/描述符` 的设备号和当前路径对一遍就能定位。真要把盖在底下的旧文件取回来，先停写、约好维护窗口，把新旧两边的数据分别保住，再合并或迁移；千万别为了看一眼就直接去卸载正在跑业务的数据盘。

## 写进 fstab：重启后怎么稳稳挂回同一块盘

### fstab 里别写盘符，认的是 UUID

`/dev/sdb1` 写进 `/etc/fstab` 虽然也能用，但它只代表本次开机探测到的设备名；控制器或接盘顺序一变，这个名字可能就指到别的盘上了。稳妥的做法是写身份标识：`UUID` 标识文件系统，`PARTUUID` 标识分区。保留分区表、只重格 ext4 时，前者通常会换，后者可以不变。唯一要注意的是整盘克隆，克隆会把两种标识原样拷过去，原盘和克隆盘同时插在一台机器上时得先排除重复。[^fstab]

动配置前先留备份，再把候选行打出来核对。这一步 `/srv/data` 应该还处在卸载状态：

```bash title="仅打印候选行，不自动追加" frame="terminal" showLineNumbers=false
backup=$(sudo mktemp /root/fstab.before-data.XXXXXXXX)
sudo cp -p /etc/fstab "$backup"
printf '备份路径：%s\n' "$backup"
uuid=$(sudo blkid -s UUID -o value /dev/vdb1)
test -n "$uuid" && printf 'UUID=%s /srv/data ext4 defaults,nofail 0 2\n' "$uuid"
```

把备份路径和 UUID 抄到虚拟机外面，重启后这些 Shell 变量全都会丢。确认备份落地、UUID 没打空、配置文件里也没写重挂载点，再用 `sudoedit /etc/fstab` 把上面打印出来的那一行贴进去。

| 字段 | 本例 | 含义 |
|---|---|---|
| 来源 | `UUID=...` | 按文件系统标识找设备，不依赖会漂移的盘符 |
| 目标 | `/srv/data` | 接入目录树的位置 |
| 类型 | `ext4` | 交给哪种文件系统驱动处理 |
| 选项 | `defaults,nofail` | 用默认选项，同时允许缺盘时系统继续启动 |
| dump | `0` | 不参与传统 `dump` 备份 |
| pass | `2` | 参与开机检查；传统习惯根写 `1`，其他待检文件系统写 `2`，`0` 跳过 |

顺带提一句 `pass`：systemd 的生成器基本只把非零值当成「要不要检」的开关，根文件系统优先，别指望靠写 `2`、`3` 给其他盘精细排序。[^systemd-mount]

挂载选项里另一个常见纠结点是访问时间。`relatime` 比较折中，只有旧 atime 不晚于 mtime 或 ctime，或者离上次更新过了大概一天时才刷新；`noatime` 则直接关掉读文件触发的 atime 更新。要是机器上有靠访问时间做清理的程序，改之前先看 `findmnt` 返回的实际选项，想清楚再动。[^mount]

### 验 fstab 前，先把盘卸掉

```bash title="以下检查逐条执行，失败就停下" frame="terminal" showLineNumbers=false
sudo findmnt --verify --verbose
sudo systemctl daemon-reload
findmnt -M /srv/data
```

跑第三条时应该什么都不输出，说明 `/srv/data` 确实还没挂上。如果盘还挂着，后面的 `mount -a` 可能直接跳过它，写错的选项就没被真测到。另外，`-a` 会顺带尝试 `fstab` 里其他符合条件的条目，动手前先通读一遍整份配置。下面这步只在独立测试虚拟机里跑：

```bash
sudo mount -av
findmnt -M /srv/data -o TARGET,SOURCE,FSTYPE,UUID,OPTIONS
sudo cat /srv/data/on-disk
```

记住一点：`findmnt --verify` 只查配置能不能解析、看着通不通，顶不了真挂载；加上前面写了 `nofail`，有些缺盘报错会被悄悄忽略。所以最后一定要亲眼对三件事：挂载点是 `/srv/data`、UUID 跟抄下来的一字不差、原来的 `on-disk` 能正常读出 `data disk`。别在这里随手新建标记文件，否则挂载失败时你只是在系统盘上造了个同名文件，反而被自己骗过去。

![修改 fstab 后从校验、实际挂载、核对 UUID 到重启复查的步骤，以及每一步失败时的恢复办法](./images/disk-mount/fstab-check.svg)

### 主机可以缺盘启动，应用可以吗？

开机或重新加载配置时，`systemd-fstab-generator` 会读 `fstab`，顺手给 `/srv/data` 生成一个 `srv-data.mount`。加了 `nofail` 后，本地文件系统目标不再死等这块盘挂好，所以哪怕系统已经能接受 SSH 登录，数据盘也未必就绪。[^systemd-mount]

```bash
systemd-escape --path --suffix=mount /srv/data
systemctl cat srv-data.mount
systemctl status srv-data.mount --no-pager
```

这就牵出一个很现实的问题：主机可以缺盘启动，往 `/srv/data` 写日志的服务可不行。碰到这种场景，直接沿用第 8 篇的 drop-in 就好。假设 `app.service` 离了这块盘不能跑，用 `sudo systemctl edit app.service` 给它加上两行约束：

```ini title="仅用于依赖这块盘的服务"
[Unit]
RequiresMountsFor=/srv/data
AssertPathIsMountPoint=/srv/data
```

`RequiresMountsFor=` 会自动为访问该路径所需的挂载单元加上 `Requires=` 和 `After=` 依赖。下面那行断言用来防另一种失误：要是有人把 `fstab` 里的数据盘条目删了，`/srv/data` 照样能从根分区走到，但已经不再是挂载点；加上断言后，服务就不会往系统盘里乱写。不过断言不核对 UUID，真挂错了别的盘还得另行识别。[^unit]

还有两件事别漏：给服务账号建可写子目录和调权限，一定要等数据盘**挂载之后**再做，之前改的只是系统盘目录的权限，不会自动带到数据盘上；另外，改完依赖也不会让已经在跑的进程重开 fd，切换前得按应用自己的方式停写、重开文件或重启服务。

上面校验和手动挂载全过关，也确认手头有控制台兜底，就可以重启测试虚拟机验真章了。重新登录后别敲任何手动挂载命令，直接查本次开机实际挂了谁：

```bash title="确认本次启动实际挂载了谁" frame="terminal" showLineNumbers=false
systemctl is-active srv-data.mount
findmnt -M /srv/data -o SOURCE,TARGET,FSTYPE,UUID
sudo cat /srv/data/on-disk
journalctl -b -u srv-data.mount --no-pager
```

### fstab 改翻车了怎么救

机器还能登录时，先停掉依赖这块盘的写入服务，再查挂载单元日志、`lsblk -f` 和 `sudo blkid`。UUID 写错了就改回正确值，盘压根没识别出来就先查平台挂盘状态，千万别为了凑 UUID 去重新格式化。

要是某条必需挂载写错，把开机送进了紧急模式，就按手头能拿到的入口救场：

1. 能从虚拟机控制台进原系统的 root Shell：先用 `findmnt -T /` 核对根目录。只有确认只是启动阶段根文件系统只读、没有介质或文件系统错误时，才跑 `mount -o remount,rw /` 重新挂成可写，然后恢复备份，或者先注释掉刚加的那一行。
2. 连紧急 Shell 都拿不到：从救援介质启动，认出并挂载**原系统的根文件系统**。假设挂在 `/mnt/root`，要改的是 `/mnt/root/etc/fstab`，备份在 `/mnt/root/root/`。救援系统自己的 `/etc/fstab` 跟你的故障没关系，别改错地方。
3. 回到原系统后补跑 `sudo findmnt --verify --verbose` 和 `sudo systemctl daemon-reload`，把挂载修好、UUID 和标记文件全对上再恢复业务。万一撞见 I/O 错误，或者文件系统主动切成了只读，优先保数据，别硬扳回可写。

## 顺手在数据盘上开个临时 Swap

加 Swap 有两种路子：Swap 分区要准备独立的专用空分区，跑 `mkswap` 后再 `swapon`；Swapfile 则直接占现有文件系统的空间，想加想撤都不用重分区。这里一定注意，**本例的 `/dev/vdb1` 已经是 ext4，绝对不能对它执行 `mkswap`**。

先核对 `/srv/data` 的 UUID，看看剩余空间够不够。下面就在这块刚建好的 ext4 上切一个 256 MiB 的临时文件，不写进 `fstab`。用 `mktemp` 是为了防撞名覆盖，用 `dd` 逐块写零，则是为了避免像 `truncate` 那样造出稀疏文件被 `swapon` 拒收；换作其他文件系统，还可能有写时复制等额外限制。[^swap]

```bash title="在同一个 Bash 会话里完成启用和回收" frame="terminal" showLineNumbers=false
findmnt -M /srv/data -o SOURCE,FSTYPE,UUID
df -h /srv/data
free -h
swapon --show
```

确认盘和空间都没问题，再建文件并启用：

```bash
swapfile=$(sudo mktemp /srv/data/swap.XXXXXXXX) &&
    sudo chmod 600 "$swapfile" &&
    sudo dd if=/dev/zero of="$swapfile" bs=1M count=256 status=none &&
    sudo mkswap "$swapfile" &&
    sudo swapon "$swapfile"
printf '临时文件：%s\n' "$swapfile"
swapon --show
sysctl vm.swappiness
```

`mkswap` 跑通只代表写进了 Swap 签名，得在 `swapon --show` 里看到新增了对应的 `file` 行，才算内核真正启用。刚开起来 `USED` 是 `0` 很正常，没必要专门造内存压力去验它能不能用。

顺便纠个常见误解：`vm.swappiness` 的范围是 `0` 到 `200`，表示内核在回收匿名页走 Swap 与回收文件页之间衡量的相对 I/O 成本。`100` 表示两边成本相当，`60` 绝不是「用掉 60% 内存才开始交换」，`0` 也不等同于关掉 Swap。[^swappiness]

测完记得回收。先确认内存和其他交换空间装得下换回来的页面，再停用并删掉刚才的临时文件：

```bash
sudo swapoff "$swapfile" && sudo rm -- "$swapfile"
swapon --show
```

万一 `swapoff` 失败退不下来，先留着文件去处理内存压力。另外，只要上面还有活跃的 Swapfile，所在的文件系统就卸不掉。

## 检查文件系统，还是检查磁盘？

遇到 `No space left on device`，先敲 `df -hT /srv/data` 和 `df -i /srv/data`，分清是数据块用光了，还是小文件把 inode 吃满了。要是撞见 `Input/output error`、设备掉线，或者文件系统突然自己变成只读，就得回到第 9 篇的内核日志，再查一眼磁盘健康度：

```bash
sudo journalctl -k -b -p warning --no-pager
sudo smartctl --scan-open
```

扫出来确认物理盘是 `/dev/sda` 的话，可以用 `sudo smartctl -a /dev/sda` 看健康状态、介质错误和自检记录。不过云盘、虚拟盘和部分 RAID 控制器不提供这些信息，查不到 SMART 时就去看宿主机、控制器或云平台的监控。反过来也一样，SMART 全部通过，也保证不了里面的文件系统结构没毛病。[^smart]

`fsck` 是按文件系统类型调用对应检查器的入口。怀疑硬盘本身正在失效时，先停写保数据，必要时对着副本查，别在故障盘上反复跑修复。咱们这块健康的实验盘没这个顾虑，可以直接把离线检查和收尾合在一起做：

```bash title="确认临时 Swap 已停用，应用已停写" frame="terminal" showLineNumbers=false
cd /
findmnt -M /srv/data -o SOURCE,UUID,FSTYPE
lsblk -f
```

重启后盘符可能会变，按抄好的 UUID 重新找到分区，确认没有其他挂载和使用者。下面假设核对完它还是 `/dev/vdb1`：

```bash
sudo umount /srv/data
findmnt -S /dev/vdb1
lsblk -o NAME,FSTYPE,UUID,MOUNTPOINTS /dev/vdb1
```

一定要等卸载成功、确认分区彻底离线后，再跑 `sudo e2fsck -fn /dev/vdb1`（`-f` 强制检查，`-n` 只读不改盘）。实际类型是 XFS 的话，对应的离线只读检查用 `xfs_repair -n`。遇到 XFS 有未重放日志时，先确认底层设备靠谱并留好副本，再评估正常挂载、卸载以重放日志；别把直接丢弃日志的 `-L` 当常规选项来用。[^repair]

走到这儿，实验盘留着还是撤掉都好办：

- 想留着用：检查通过后直接 `sudo mount /srv/data` 按配置挂回去，再核对一眼 UUID 和 `on-disk`。
- 想彻底回滚：保持卸载状态，删掉刚加进 `fstab` 的那一行（期间没做过其他改动的话，直接恢复记录的备份也行）。补跑 `sudo findmnt --verify --verbose` 和 `sudo systemctl daemon-reload`，确认系统盘上原来那个 `under` 重新露面。只清理自己创建的文件和目录，最后从虚拟机摘掉测试盘或回滚快照。

## 小结与下一篇

绕回开头的容量告警，整件事现在就清楚多了：`findmnt -M` 只能说明「此刻」数据盘挂在 `/srv/data`，管不了应用当初打开文件时盘在不在。排障时把 `/proc` 里旧 fd 的设备号和当前路径对一遍，马上知道日志落在了哪个文件系统里；下次开机时，再给依赖数据盘的服务补上挂载依赖和断言，等盘就位再开始写。

这一篇咱们把 ext4 直接建在了单个 GPT 分区上。单盘用着省事，可真到了数据把盘塞满、平台只能再加一块新盘的那天，怎么让现有文件系统吃下第二块盘的空间？下一篇《进阶存储管理：LVM、软 RAID 与备份》会在分区和文件系统之间架一层逻辑卷，再接着聊扩容、扛住磁盘故障，以及误删后的数据恢复。

[^mount]: util-linux [`findmnt(8)`](https://man7.org/linux/man-pages/man8/findmnt.8.html) 和 [`mount(8)`](https://man7.org/linux/man-pages/man8/mount.8.html)，见 `--target`、`--mountpoint`、`--verify`、`--all`、bind mount 和访问时间选项。
[^lsblk]: util-linux [`lsblk(8)`](https://man7.org/linux/man-pages/man8/lsblk.8.html)、[`blkid(8)`](https://man7.org/linux/man-pages/man8/blkid.8.html) 和 [`wipefs(8)`](https://man7.org/linux/man-pages/man8/wipefs.8.html)，见块设备树、签名探测和 `--no-act`。
[^parted]: GNU [Parted 手册](https://www.gnu.org/software/parted/manual/parted.html) 的 `mklabel`、`mkpart`、`unit`，以及 util-linux [`fdisk(8)`](https://man7.org/linux/man-pages/man8/fdisk.8.html) 的分区表类型。
[^ext4]: Linux 内核 [ext4 数据结构](https://docs.kernel.org/filesystems/ext4/index.html) 和 [ext4 日志](https://docs.kernel.org/filesystems/ext4/journal.html)，以及 e2fsprogs [`resize2fs(8)`](https://man7.org/linux/man-pages/man8/resize2fs.8.html)。
[^xfs]: XFS [`xfs(5)`](https://man7.org/linux/man-pages/man5/xfs.5.html) 和 [`xfs_growfs(8)`](https://man7.org/linux/man-pages/man8/xfs_growfs.8.html)，见分配组、inode 空间比例和调整数据区的限制。
[^vfs]: Linux 内核 [VFS](https://docs.kernel.org/filesystems/vfs.html)，Linux [`open(2)`](https://man7.org/linux/man-pages/man2/open.2.html) 和 [`proc_pid_mountinfo(5)`](https://man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html)，见打开文件的引用和挂载树字段。
[^fstab]: util-linux [`fstab(5)`](https://man7.org/linux/man-pages/man5/fstab.5.html)，见设备标识和六个配置字段。
[^systemd-mount]: systemd [`systemd.mount(5)`](https://www.freedesktop.org/software/systemd/man/latest/systemd.mount.html) 和 [`systemd-fstab-generator(8)`](https://www.freedesktop.org/software/systemd/man/latest/systemd-fstab-generator.html)，见 `nofail`、默认依赖和 `passno`。
[^unit]: systemd [`systemd.unit(5)`](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html)，见 `RequiresMountsFor=` 和 `AssertPathIsMountPoint=`。
[^swap]: util-linux [`swapon(8)`](https://man7.org/linux/man-pages/man8/swapon.8.html) 和 [`mkswap(8)`](https://man7.org/linux/man-pages/man8/mkswap.8.html)，见 Swapfile 的空洞、写时复制限制与启停。
[^swappiness]: Linux 内核 [VM sysctl 文档](https://docs.kernel.org/admin-guide/sysctl/vm.html#swappiness)，见 `swappiness` 的范围和成本含义。
[^smart]: Ubuntu [`smartctl(8)`](https://manpages.ubuntu.com/manpages/resolute/en/man8/smartctl.8.html)，见设备扫描、健康状态和诊断信息。
[^repair]: e2fsprogs [`e2fsck(8)`](https://man7.org/linux/man-pages/man8/e2fsck.8.html) 和 XFS [`xfs_repair(8)`](https://man7.org/linux/man-pages/man8/xfs_repair.8.html)，见只读检查和 XFS 日志处理。
