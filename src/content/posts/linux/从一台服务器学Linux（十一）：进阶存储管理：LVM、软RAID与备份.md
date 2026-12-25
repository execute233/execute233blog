---
title: "从一台服务器学Linux（十一）：进阶存储管理：LVM、软RAID与备份"
published: 2026-12-19
section: learning
description: "从一块数据盘空间告急开始，梳理 LVM 在线扩容、快照的边界、mdadm 软 RAID 的冗余取舍，以及可恢复的增量备份流程。"
tags: [Linux, Ubuntu, LVM, RAID, 备份, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 11
  title: "进阶存储管理：LVM、软 RAID 与备份"
---

## 空间告急时，先别急着换盘

业务跑了半年，`/srv/data` 的 ext4 告警了，可用空间只剩 8%。云平台倒是随时能加一块盘，但你要是直接格式化挂到 `/srv/data-2`，机器上只是多了一个新目录——原来那个文件系统照样在往满里写，想腾挪数据还得停业务、改应用配置。

磁盘一吃紧，很多人容易把三件完全不同的事混为一谈：

- 扩容：怎么让已经挂着的文件系统直接吃上新加的空间，少折腾数据迁移？
- 冗余：万一坏了一块盘，服务能不能继续顶着跑？
- 恢复：手滑删库、中了勒索、程序写脏数据，或者整台机器没了，怎么把旧版本找回来？

这三件事对应的工具和故障模型压根不一样。LVM 主打灵活分空间，顺带能拉个临时快照；`mdadm` 管的是多块盘凑冗余、坏盘能扛住替换；真正兜底备份和恢复的，得靠 `rsync`、`tar`、`restic` 或 `borg` 这些工具。

> LVM 让空间好调整，RAID 让坏几块盘不至于立刻断服，备份才能让你在闯祸之后回到过去。

所以 RAID 不是备份，LVM 快照同样不是备份。

## LVM 把三层存储对象接起来

### PV、VG 和 LV 分别负责什么

第 10 篇里，磁盘分完区、格好文件系统就能直接挂载。LVM 干的事，说白了就是在分区和文件系统中间多垫一层逻辑映射：

1. PV（Physical Volume，物理卷）：把一个分区或者整块盘划给 LVM，切成大小固定的块，叫 PE（Physical Extent）。
2. VG（Volume Group，卷组）：把一个或多个 PV 的 PE 揉到一起，凑成一个大空间池。
3. LV（Logical Volume，逻辑卷）：从 VG 这个池子里按需切一块逻辑空间出来，对外看就是普通块设备，接着正常格式化成 ext4 或 XFS 就能用。[^lvm]

![PV、VG、LV 与 Device Mapper 的映射关系](./images/lvm-backup/lvm-stack.svg)

你看到的 `/dev/vg_data/app` 不是普通文件，通常是 `/dev/mapper/vg_data-app` 的软链接。真正干活的是内核里的 Device Mapper，它按映射表把 LV 的逻辑块翻译成底层 PV 的物理位置。[^dm] 对上层文件系统来说，它眼里只有一块连续的块设备，底下到底跨了几块盘，它压根不关心。

上手之前，先敲一组只读命令摸摸底：

```bash title="查看 LVM、Device Mapper 和文件系统层级" frame="terminal" showLineNumbers=false
lsblk -e7 -o NAME,PATH,TYPE,SIZE,FSTYPE,MOUNTPOINTS
sudo pvs -o pv_name,vg_name,pv_size,pv_free,pv_used
sudo vgs -o vg_name,vg_size,vg_free,pv_count,lv_count
sudo lvs -a -o lv_name,vg_name,lv_attr,lv_size,origin,data_percent,metadata_percent
sudo dmsetup ls --tree
findmnt -D
```

这几条命令各看各的层：`pvs`、`vgs`、`lvs` 读的是 LVM 元数据；`lsblk` 展示块设备拓扑；`findmnt` 看的是文件系统挂载树。别一看 `lvs` 里有个 LV 就觉得能直接写数据——有 LV 不代表它格式化了，更不代表它已经挂上目录。

### 动手建一组测试 LVM

自己练手的话，最好开台独立虚拟机，挂两块空白测试盘。下面假设这两块空盘已经分别分出了 `/dev/vdb1` 和 `/dev/vdc1`，而且里面没有任何要留的旧数据或签名：

```bash title="只对确认为空的测试分区执行" frame="terminal" showLineNumbers=false
sudo wipefs --no-act /dev/vdb1 /dev/vdc1
sudo pvcreate /dev/vdb1 /dev/vdc1
sudo vgcreate vg_data /dev/vdb1 /dev/vdc1
sudo lvcreate --name app --size 8G vg_data
sudo mkfs.ext4 -L app-lv /dev/vg_data/app
sudo mkdir -p /srv/data
sudo mount /dev/vg_data/app /srv/data
sudo pvs
sudo vgs
sudo lvs
findmnt -M /srv/data -o SOURCE,TARGET,FSTYPE,UUID
```

有一点容易误会：把两个 PV 塞进同一个 VG，只是拼出了一个更大的空间池，并不会自动帮你做镜像或校验。如果底层盘没做冗余，LV 的数据落到哪块盘上，全看 `lvcreate` 的分配策略、条带配置和当前设备状态。只盯着 VG 的名字，可推不出它到底有没有冗余。

## 在线扩容：四层顺序别搞反

### 先让底层设备变大

在云平台把云盘调大，或者给虚拟机加完磁盘容量，第一步不是直接扩 LVM，而是先让内核重新认出新容量。不同云平台触发重扫的方式不太一样，下面只列常见 SCSI 设备的检查和重扫入口：

```bash
lsblk -o NAME,SIZE,TYPE,MODEL,SERIAL
sudo blockdev --getsize64 /dev/vdb
for host in /sys/class/scsi_host/host*/scan; do
    printf '%s\n' '- - -' | sudo tee "$host" >/dev/null
done
lsblk -o NAME,SIZE,TYPE /dev/vdb
```

要是云平台那边压根还没扩容成功，在这儿反复重扫也扫不出空间。先在控制台确认变更生效，再核对设备序列号和新大小。另外，NVMe、virtio 或者云厂商专用块设备别硬套上面那段 SCSI 扫描命令。

### 再扩大分区和 PV

假设底层磁盘 `/dev/vdb` 已经变大，上面拿来做 PV 的分区是 `/dev/vdb1`，那就先把分区末端往后推，再让 PV 认下多出来的地盘：

```bash title="扩展分区范围后再让 LVM 读取新空间" frame="terminal" showLineNumbers=false
sudo parted --script /dev/vdb resizepart 1 100%
sudo udevadm settle
sudo partprobe /dev/vdb
lsblk -o NAME,SIZE,TYPE,FSTYPE /dev/vdb
sudo pvresize /dev/vdb1
sudo pvs -o pv_name,pv_size,pv_free
```

注意 `pvresize` 只刷新 PV 的可用边界，不会自动帮任何一个 LV 扩容。如果扩分区报错、设备还挂着旧路径，或者这个分区后面紧挨着别的数据分区，立刻停手排查，别硬往下敲。要是当初直接拿整块盘当 PV，省掉扩分区这一步就行，但同样得确认不会误盖掉别的签名。

### 最后扩大 LV 和文件系统

动手扩 LV 前，再核一遍 LV 路径、挂载点和文件系统类型：

```bash
sudo lvs -o lv_path,lv_size,lv_attr vg_data
findmnt -T /srv/data -o SOURCE,TARGET,FSTYPE
sudo vgs
```

ext4 在线扩容最省心的写法是直接带上 `--resizefs`：

```bash
sudo lvextend --resizefs --size +8G /dev/vg_data/app
df -hT /srv/data
sudo lvs -o lv_path,lv_size vg_data
```

`lvextend --resizefs` 会顺手调对应的文件系统工具帮你一并扩完。如果想把两步拆开看清楚，也可以分开敲：

```bash
sudo lvextend --size +8G /dev/vg_data/app
sudo resize2fs /dev/vg_data/app
```

XFS 稍微不一样，它平时只能往大里扩，没法原地缩。扩完 LV 后，直接对着挂载点跑 `xfs_growfs`：

```bash
sudo lvextend --size +8G /dev/vg_data/app
sudo xfs_growfs /srv/data
df -hT /srv/data
```

整个流程从下往上四层，一步都不能颠倒：

1. 云盘或物理盘先变大。
2. 分区末端往后扩。
3. PV 吃进新增范围。
4. LV 和文件系统最后扩。

`df` 只有等到第 4 步落完才会涨数字。看到 `vgs` 里多了一堆空闲 PE，只说明池子里有余粮，不代表 `/srv/data` 已经能多塞文件。

### 缩容得反着来，而且风险高得多

扩容是从下往上，缩容必须从上往下：先缩文件系统，再缩 LV，最后才动 PV 或分区。ext4 缩容前还得先卸载、做文件系统检查，再往下缩；XFS 更干脆，常规流程里压根不支持原地缩容，真要改小，只能新切一个小的、把数据拷过去，再切挂载点。[^resize] 千万别对着正挂着的 LV 直接敲 `lvreduce`，也别看 `df` 还有大把空闲，就觉得底层块可以随便砍一刀——一刀下去，文件系统可能直接碎了。

## LVM 快照的用处和边界

### CoW 记录的是源卷变化前的块

建完快照那一刻，源 LV 和快照其实读着同一份数据。等源卷第一次往某个块写新数据时，LVM 会先把旧块搬到快照的 CoW（写时复制）区域存好，再让源卷覆盖写入。这样一来，快照里永远读到旧块，源卷读到新块。

![LVM 快照在第一次写入时保存旧块](./images/lvm-backup/lvm-snapshot.svg)

这套机制很适合拉一个短时间的一致性窗口，平时最常见的用法就三种：

- 跑支持快照的数据库备份前，先冻结出一个稳定的只读视图；
- 系统或业务升级前打个临时回滚点，翻车了能快速退回去；
- 在测试环境里拉一份占空间小的读写副本。

经典 LVM 快照建起来很直接：

```bash
sudo lvcreate --snapshot --name app-before-upgrade \
    --size 2G /dev/vg_data/app
sudo lvs -a -o lv_name,origin,lv_size,lv_attr,data_percent,metadata_percent
sudo mkdir -p /mnt/app-snapshot
sudo mount -o ro /dev/vg_data/app-before-upgrade /mnt/app-snapshot
```

快照要分多大，不看源卷总容量，看的是它活着这段时间里源卷大概会改写多少块。源卷写得越猛，`data_percent` 飙得越快；一旦快照池撑爆，快照可能直接失效，根本指望不上它回滚。[^snapshot]

用完记得顺手卸载删掉，别把临时快照忘在机器上吃空间：

```bash
sudo umount /mnt/app-snapshot
sudo lvremove /dev/vg_data/app-before-upgrade
sudo lvs -a -o lv_name,origin,lv_attr,data_percent
```

要是真升级翻车、得把快照合回源卷，务必先把读写源卷的服务全停掉、把源卷卸载干净，再手动敲合并命令：

```bash
sudo lvconvert --merge /dev/vg_data/app-before-upgrade
```

合并动作不一定当场完成，有时要等源卷下次重新激活才真正执行，具体进度盯着 `lvs` 和系统日志看。动手敲 `--merge` 之前，把快照来源、业务是不是真停写了、目标卷对不对全核一遍——这是整卷回退，可不是误删单个文件时的撤销键。

说到底，快照有三道迈不过去的硬边界：

1. 没有独立副本：源 VG 或底层盘一挂，源卷和快照可能一起陪葬。
2. 扛不住长期留存：源卷只要还在写，快照池就会跟着一路涨。
3. 不管应用一致性：文件系统层面齐整，不等于数据库事务也没毛病；该 flush、锁表、停写还是走原生备份工具，一样都省不了。

如果用的是 LVM thin pool，数据和元数据都放进同一个池子里，开一堆轻量快照确实很快，但也别因此放松容量监控。thin pool 要盯死 `data_percent` 和 `metadata_percent` 这两个数，不管是数据满还是元数据耗尽，写入照样直接报错。

## 用 `mdadm` 软 RAID 扛单盘故障

### 挑 RAID 级别，先看能坏几块盘

| 级别 | 最小磁盘数 | 可用容量直觉 | 可容忍故障 | 主要代价 |
|---|---:|---:|---:|---|
| RAID 0 | 2 | 所有盘容量之和 | 0 块 | 读写条带化，但一盘故障通常导致整组不可用 |
| RAID 1 | 2 | 最小盘容量 | 1 块，取决于故障位置 | 容量利用率低，读取和重建方式依实现而异 |
| RAID 5 | 3 | 约为最小盘容量乘以 `N-1` | 1 块 | 写入需要校验更新，重建期间风险和 I/O 压力上升 |
| RAID 10 | 通常 4 | 约为一半总容量 | 每个镜像组至少保留 1 块 | 需要更多盘，随机 I/O 和重建边界通常更好 |

上面这张表给的是容量和容错的直觉，别直接拿它当性能承诺。真跑起来，盘的大小、条带配置、队列深度、控制器加上业务自己的读写模型，全都会影响表现。尤其是大容量盘组 RAID 5，重建时间拉得很长，风险得提前算清楚；拿去跑数据库、对象存储或者虚拟机镜像，更得单独测一测写放大和恢复耗时。

![RAID 0、1、5、10 的数据和冗余布局](./images/lvm-backup/raid-layout.svg)

### 建阵列前，先确认没指错盘

`mdadm --create` 会直接往成员盘写阵列元数据，千万别对着还有业务的盘敲。下面照例拿三块可以随便清空的测试分区 `/dev/vdb1`、`/dev/vdc1`、`/dev/vdd1` 走一遍命令骨架：[^mdadm]

```bash title="只对空白测试设备执行" frame="terminal" showLineNumbers=false
sudo wipefs --no-act /dev/vdb1 /dev/vdc1 /dev/vdd1
sudo mdadm --create /dev/md/data --level=5 --raid-devices=3 \
    /dev/vdb1 /dev/vdc1 /dev/vdd1
cat /proc/mdstat
sudo mdadm --detail /dev/md/data
sudo mkfs.ext4 -L raid-data /dev/md/data
sudo mount /dev/md/data /srv/data
```

阵列刚建好，后台会自动跑同步或重建。看 `/proc/mdstat` 时留意一下状态词：`resync`、`recovery`、`rebuild`、`reshape` 各干各的活，不是一回事。同步期间盯着点 I/O 延迟和内核日志，别为了图快去瞎改全局队列参数。

建好后顺手把阵列定义落盘到系统配置，省得重启后还得手工找成员盘：

```bash
sudo mdadm --detail --scan
# 审阅输出后，再把对应的 ARRAY 行合并到 /etc/mdadm/mdadm.conf
sudo update-initramfs -u
sudo mdadm --detail /dev/md/data
```

`mdadm.conf` 放哪儿、initramfs 用什么命令更新，不同发行版不太一样，按当前系统来。改完后核一下生成的 `ARRAY` 行里 UUID 对不对，别看都不看就把命令输出直接追加到配置文件末尾。

### 阵列降级时怎么换盘重建

演练单盘故障时，先核对设备路径、序列号和阵列状态，再标记故障并踢出阵列。下面只是排障演示，别直接往生产阵列上套：

```bash
sudo mdadm --detail /dev/md/data
sudo mdadm /dev/md/data --fail /dev/vdb1
sudo mdadm /dev/md/data --remove /dev/vdb1
cat /proc/mdstat
```

踢掉坏盘后阵列会进 `degraded`（降级）状态。这时候数据大概率还能正常读写，但冗余已经掉了，相当于在走钢丝。等新盘备好、分完区，马上加回阵列：

```bash
sudo mdadm /dev/md/data --add /dev/vdb1
watch -n 2 cat /proc/mdstat
sudo mdadm --detail /dev/md/data
```

重建阶段其实是整组阵列最脆弱的时候——要是另一块成员盘跟着掉链子，或者底层冒出不可恢复的读错误，整组阵列可能就救不回来了。所以别看 `mdadm --add` 返回成功就松口气，那只是刚开工。得等到重建彻底跑完，核对 `State : clean`、成员数和内核日志都没异常，再找时间做一次从备份恢复的演练才算稳。

说回边界，RAID 1/5/10 扛的只是硬盘坏掉，下面这些坑它一个都拦不住：

- 运维手滑敲了 `rm -rf`；
- 业务程序把脏数据写进了所有副本；
- 勒索软件顺着挂载目录把文件全加密了；
- 整台机器、机房、控制器或者整个云账号出事；
- 从来没测过能不能恢复的备份流程。

## 备份的唯一验收标准：真能恢复

### 动手前，先把恢复目标定清楚

光拍胸脯说「每天备份一次」其实没啥用，落地前至少得把这五个问题问明白：

- RPO（Recovery Point Objective）：最坏情况下能忍受丢多久的数据？
- RTO（Recovery Time Objective）：出事后多久必须把服务拉回来？
- 恢复粒度是什么？单文件、整个目录、整台主机，还是数据库事务级？
- 备份副本有没有和源数据隔开？是不是放在不同盘、不同机器甚至不同故障域？
- 密码或密钥弄丢了，备份还能不能解开？

常说的 3-2-1 原则（至少 3 份数据、存在 2 种介质、其中 1 份放异地或独立故障域）只是及格线，不是终点。顺带提一句，RAID 阵列里躺着三份镜像数据，本质上还是挤在同一台主机的故障域里，算不上三份独立备份。

### `rsync` 做目录级同步和本地快照

用 `rsync` 做同步，尤其是带上 `--delete` 的时候，头一件事一定是先加 `--dry-run` 跑一遍空演，看清楚它打算删改什么：

```bash
sudo rsync -aHAX --numeric-ids --delete --dry-run \
    /srv/data/ /backup/current/
```

这几个常用参数各有各的坑，用之前心里得有数：

- `-a` 会递归复制并保留常见权限时间戳，但默认不管 ACL、xattr 和硬链接，需要的话得显式补上 `-A`、`-X`、`-H`。[^rsync]
- `--numeric-ids` 直接按数字保存 UID/GID，省得两台机器用户名映射不一致时把属主改乱。
- `--delete` 会把源端删掉的文件在目标端同步抹掉——源目录要是误删了，这一步会把「误删」也忠实同步过去。
- 源路径末尾带不带 `/` 结果不一样：带 `/` 是同步目录里的内容，不带 `/` 会在目标底下再套一层同名目录。
- `--partial` 会在传输中断时留下半截文件，网络不稳时续传很实用，但别把这种残缺目录当成完整备份。

要是在本地顺手做按天分版的快照，配合 `--link-dest` 非常省空间：

```bash
today=$(date +%F)
previous=/backup/snapshots/2026-12-18
current=/backup/snapshots/"$today"
sudo mkdir -p "$current"
sudo rsync -aHAX --numeric-ids \
    --link-dest="$previous" \
    /srv/data/ "$current"/
```

原理挺巧：两代之间没改过的文件直接建硬链接共享同一个 inode，几乎不占额外空间；只有改动过的文件才会落盘写新的 inode。不过删除旧快照前，要确认没有其他快照仍依赖相同的 inode；而且用 `du` 看占用时别被表象骗了——跨目录硬链接去重方式不同，单个快照目录显示的大小，不等于它实际独立占用的磁盘空间。

![rsync --link-dest 让不变文件共享 inode，并通过恢复校验确认备份有效](./images/lvm-backup/backup-link-dest.svg)

话说回来，`--link-dest` 只是本地快照技巧，算不上异地备份。源盘和备份盘一块坏、同时被勒索加密，或者手滑敲错 `--delete`，本地这几代快照一样会全军覆没。稳妥的做法是把某一代再拷到另一台机器、对象存储或者能断网的离线介质上，然后老老实实测一次恢复。

### `tar + zstd` 适合归档和导出

做一次性打包导出或冷数据归档，`tar` 配 `zstd` 挺省事：

```bash
tar --xattrs --acls --numeric-owner -C /srv \
    -cf - data | zstd -T0 -19 -o /backup/data-$(date +%F).tar.zst
```

恢复时别急着往生产目录直接盖，先解到临时目录里翻一遍文件列表、核对校验，确认没问题再切：

```bash
mkdir /tmp/data-restore
zstd -d -c /backup/data-2026-12-19.tar.zst |
    tar --xattrs --acls --numeric-owner -C /tmp/data-restore -xf -
tar -tf /backup/data-2026-12-19.tar.zst | sed -n '1,30p'
```

`tar` 归档拿来做数据迁移和封存很顺手，但它本来就不是专业备份系统，不会自动给你管版本索引、块级去重、密钥管理或者远端校验。[^tar] 打包完记得留一份校验值，隔段时间从实际存放的介质上拷回来解压测一遍。

### 去重和加密备份，交给 `restic` 或 `borg`

既要增量去重又要加密，直接上 `restic` 或 `borg` 省心很多。以 `restic` 为例，仓库密码就是命根子——密码一丢，备份基本等于一堆乱码。千万别把密码文件和仓库放同一个目录，老老实实交给独立的密码管理工具保管。[^restic]

```bash
printf '%s\n' 'use-a-secret-from-password-manager' > /root/restic-password
chmod 600 /root/restic-password
restic init --repo /backup/restic-repo \
    --password-file /root/restic-password
restic --repo /backup/restic-repo \
    --password-file /root/restic-password \
    backup /srv/data --tag daily
restic --repo /backup/restic-repo \
    --password-file /root/restic-password snapshots
restic --repo /backup/restic-repo \
    --password-file /root/restic-password check
```

`restic check` 能帮你查仓库结构和内容引用有没有损坏，但它通过了只说明仓库本身没坏，不等于文件已经能原样拉回业务环境跑起来。真要心里有底，还是得恢复到临时目录实际比对一遍：

```bash
mkdir -p /tmp/restic-restore
restic --repo /backup/restic-repo \
    --password-file /root/restic-password \
    restore latest --target /tmp/restic-restore
diff -r /srv/data /tmp/restic-restore/srv/data
```

再多提醒一句数据库：千万别对着正在狂写的数据库数据目录直接拷文件，拷出来大概率是个坏库。先拿数据库自带的 dump、原生备份 API 或者冻结写入拉出一个一致性点，再把导出产物交给 `rsync`、`restic` 或者对象存储。

## 实操演练：扩容和恢复分开验

### LVM 在线扩容演练

完整的 LVM 扩容演练动的是块设备，务必在独立虚拟机里做，挂至少两块随便折腾的虚拟盘，动手前最好先给虚拟机打个快照。开干前先把当前盘阵摸清楚：

```bash
uname -a
lsblk -e7 -o NAME,PATH,TYPE,SIZE,MODEL,SERIAL,FSTYPE,MOUNTPOINTS
sudo pvs
sudo vgs
sudo lvs -a
```

每准备敲一次 `pvcreate`、`vgcreate`、`lvcreate`、`mkfs`、`mdadm --create` 或者 `lvremove` 之前，都重新瞄一眼设备路径和序列号。命令里的 `/dev/vdb1`、`/dev/vdc1` 只是占位示例，千万别不看环境照抄到自己的工作盘上。

整套扩容演练按这个顺序一步步来：

```bash
# 1. 扩大云盘或虚拟盘，并确认 lsblk 看到新容量
lsblk -o NAME,SIZE,TYPE /dev/vdb

# 2. 扩大最后一个分区
sudo parted --script /dev/vdb resizepart 1 100%
sudo partprobe /dev/vdb

# 3. 让 PV 吃到分区新增范围
sudo pvresize /dev/vdb1
sudo vgs

# 4. 在线扩大 LV 和 ext4
sudo lvextend --resizefs --size +1G /dev/vg_data/app
df -hT /srv/data

# 5. 内容校验
sha256sum /srv/data/checksum.txt
```

中间哪一步报错，就停在哪一层排查，别硬跳下一步。验收标准很直白：`vgs`、`lvs`、`df` 的容量一层层涨上来，而且扩容前后 `/srv/data/checksum.txt` 的 SHA-256 一字不差。

### 备份与恢复：用临时目录就能本地练手

跟动块设备的 LVM 和 RAID 不一样，`rsync --link-dest` 和 `restic` 的恢复演练完全不用碰真磁盘，在普通临时目录里建几个测试文件就能跑全套流程。练完重点核对这几件事：

1. 用 `rsync --link-dest` 连续做两代快照后，对比没改过的文件在两代目录里的 inode，确认它们指向同一个 inode，确实通过硬链接省了空间；
2. 修改其中一个文件再做新一轮同步，确认它落盘生成了新 inode，和老版本彻底解耦；
3. 跑通 `restic init`、`backup`、`check` 后，别停在 `snapshots` 能列出记录，务必把 `latest` 恢复到一个干净的临时目录；
4. 对源目录和恢复目录做文件级比对（比如 `diff -r`），确认内容一字不差——「仓库里看得到快照」和「真能把文件还原出来用」，是两码事。

## 出了问题怎么排查

### 扩完容，`df` 怎么还没涨？

遇到这种情况别盯着 `lvextend` 反复敲，从下往上按层对账：

```bash
sudo vgs
sudo lvs -o lv_path,lv_size
findmnt -T /srv/data -o SOURCE,TARGET,FSTYPE
df -hT /srv/data
```

顺着输出一眼就能定位：VG 有空闲但 LV 没变大，说明 `lvextend` 还没跑或没生效；LV 已经变大但 `df` 纹丝不动，要么是文件系统还没扩，要么这个挂载点背后压根不是你刚扩的那个 LV。要是映射关系和挂载点都对得上，再去细看文件系统工具到底报了什么错。

### 快照突然挂了

第一时间拉两份信息看现场：

```bash
sudo lvs -a -o lv_name,origin,lv_attr,lv_size,data_percent,metadata_percent
sudo journalctl -k -b -p warning --no-pager
```

只要 `data_percent` 或 `metadata_percent` 快顶到天花板了，立刻别再往源卷灌大流量写入。记住快照只是临时视图，数据拷完就赶紧删；真需要长期留档的历史版本，得进独立的备份仓库。

### RAID 报了 `degraded`

先别慌着动手，把阵列详情、成员盘序列号和内核报错全留档：

```bash
cat /proc/mdstat
sudo mdadm --detail /dev/md/data
lsblk -o NAME,SIZE,SERIAL,FSTYPE,MOUNTPOINTS
sudo journalctl -k -b -p warning --no-pager
```

先分清楚到底是单块盘挂了，还是线缆、控制器或者上层文件系统出的问题。千万别一着急顺手敲 `mdadm --create` 想重建阵列——那一敲直接把现有阵列元数据毁了。确认坏盘后换新盘加进去，盯着重建跑完，最后别忘做一致性检查和备份恢复校验。

### 备份天天报成功，真恢复却翻车

备份脚本返回成功不代表万事大吉，真拉不回来的时候，顺着这六条挨个查：

1. 备份那一刻，源数据是不是处在一致性窗口里；
2. 备份介质本身还读不读得出来；
3. 密码、密钥和仓库配置是不是都找得着；
4. 目标恢复目录空间够不够、权限对不对；
5. 还原出来的文件过不过得了 SHA-256 或者应用层的完整性校验；
6. 数据库、证书、ACL、xattr、符号链接这些细节有没有按业务要求原样保留。

演练恢复一定要找个和生产隔开的目录、机器或账号。千万别把恢复结果直接往线上目录盖，先在临时路径里把服务拉起来、过完健康检查，再一步步定切换方案。

## 小结与下一篇

整篇看下来，LVM 干的就是把扩容拆成一层层台阶：盘、分区、PV、VG、LV、文件系统。在线扩通常挺丝滑，但只能从下往上逐层推，`vgs` 里有空不代表 `df` 也跟着涨；快照靠 CoW 给你拉个临时窗口，顶不了独立备份。

`mdadm` 软 RAID 扛的是部分硬盘坏掉，阵列降级了抓紧换盘，重建期间多留点神。至于 `rsync --link-dest`、`tar + zstd`、`restic` 和 `borg`，选哪套都行，真正的验收标准就一条——找个干净环境，把数据实打实恢复出来跑通。

下一篇《服务器网络配置与分层排障工作流》换个战场，聊聊网络排障：服务明明活着、磁盘也稳稳的，外部请求偏偏超时，怎么顺着网卡、地址、路由、DNS、防火墙和应用端口一层层把锅找出来。

[^lvm]: LVM2 [`pvcreate(8)`](https://man7.org/linux/man-pages/man8/pvcreate.8.html)、[`vgcreate(8)`](https://man7.org/linux/man-pages/man8/vgcreate.8.html)、[`lvcreate(8)`](https://man7.org/linux/man-pages/man8/lvcreate.8.html)、[`pvresize(8)`](https://man7.org/linux/man-pages/man8/pvresize.8.html) 和 [`lvextend(8)`](https://man7.org/linux/man-pages/man8/lvextend.8.html)，见 PV、VG、LV 与扩容顺序。
[^dm]: Linux Kernel [`Device Mapper`](https://docs.kernel.org/admin-guide/device-mapper/index.html)，见逻辑块到底层设备范围的映射。
[^snapshot]: LVM [`lvcreate(8)`](https://man7.org/linux/man-pages/man8/lvcreate.8.html) 与 [`lvmthin(7)`](https://man7.org/linux/man-pages/man7/lvmthin.7.html)，见 snapshot、thin pool、CoW 和数据/元数据使用率。
[^resize]: ext4 [`resize2fs(8)`](https://man7.org/linux/man-pages/man8/resize2fs.8.html) 与 XFS [`xfs_growfs(8)`](https://man7.org/linux/man-pages/man8/xfs_growfs.8.html)，见文件系统扩大和缩小边界。
[^mdadm]: [`mdadm(8)`](https://man7.org/linux/man-pages/man8/mdadm.8.html) 与 Linux Kernel [`md`](https://docs.kernel.org/admin-guide/md.html)，见阵列创建、降级、重建和 `/proc/mdstat`。
[^rsync]: rsync [`rsync(1)`](https://rsync.samba.org/ftp/rsync/rsync.1.html)，见 `--link-dest`、`--delete`、`--partial`、属性保留和传输路径。
[^tar]: GNU tar [`tar(1)`](https://www.gnu.org/software/tar/manual/tar.html) 与 Zstandard [`zstd(1)`](https://github.com/facebook/zstd/blob/dev/programs/zstd.1)，见归档属性、压缩和恢复。
[^restic]: restic [命令参考](https://restic.readthedocs.io/en/latest/075_scripting.html) 与 [备份检查](https://restic.readthedocs.io/en/latest/045_working_with_repos.html)，见仓库初始化、快照、恢复和 `check`。
