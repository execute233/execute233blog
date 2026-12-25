---
title: "从一台服务器学Linux（二）：文件系统、inode与链接"
published: 2026-12-18
section: learning
description: "从删完大日志后磁盘空间不释放、磁盘未满却报 No space left on device 两个经典故障出发，讲清 VFS、目录项、inode、数据块、软硬链接、文件描述符三层结构与 lsof 排障实战。"
tags: [Linux, Ubuntu, 文件系统, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 2
  title: "文件系统、inode 与链接"
---

管服务器久了，多半会碰到这三件事：

- 监控喊 `/var` 满了，上去 `rm` 掉一个几十 GB 的大日志，回头 `df -h` 一看，可用空间居然一点没动。
- 盘上明明还空着几十 GB，程序新建文件或写缓存却报 `No space left on device`。
- 给文件建了硬链接和软链接，删掉原文件后，硬链接照样能读，软链接直接报 `No such file or directory`。

原因都一样：Linux 里，「文件名」「元数据」「文件内容」还有「进程打开的句柄」本来就不是捆在一起存的。把这几层拆开看，查磁盘、写重定向、做日志轮转（`logrotate`）和挂数据盘都会顺很多。

## VFS 与文件的三层组成：目录项、inode、数据块

一台 Ubuntu 26.04 LTS 上经常同时挂着好几种文件系统：根分区是 `ext4` 或 `XFS`，`/run` 是内存里的 `tmpfs`，`/proc`、`/sys` 是内核现场拼出来的伪文件系统。可平时敲 `cat`、`stat`、`cp`，或者写代码调 `open()`、`read()`、`write()`，根本不用管底下到底是哪种格式。

这靠的是内核里的 VFS（Virtual File System，虚拟文件系统）。它在各种底层文件系统上面套了一层统一接口，把「目录项」「索引节点」「打开文件」「挂载点」都抽象好，具体怎么读写盘交给 `ext4`、`XFS` 或 `tmpfs` 各自的驱动去干。

落到磁盘上，一个普通的 `/var/log/app.log` 实际上分了三块存：

1. 目录项（dentry）：记的就是「文件名 → inode 号」。目录本身也是文件，里面装的就是一张目录项表。内核会在内存里放份 dentry cache，查路径时快一点。
2. inode（索引节点）：文件在这个文件系统里的元数据，靠一个正整数 inode 号区分。类型、权限位（`mode`）、属主属组（`UID`/`GID`）、大小、时间戳、硬链接数，还有指向数据块的指针（`ext4`、`XFS` 一般按连续区间 `extents` 记），都在里面。[^inode-man]
3. 数据块（Data Blocks）：真正放文件内容的磁盘块，`ext4` 默认一块 4096 字节（4 KiB）。

文件名并不躺在 inode 里，而是写在它上级目录的数据块里。所以同分区下 `mv` 一个几十 GB 的大文件快得几乎无感，它就改了目录项里的名字映射，数据块动都没动；删文件看的是你对上级目录有没有写权限，不是对文件本身（下一篇细说）。

### 用 `stat` 读懂一份 inode 元数据

想看某个文件的 inode 信息，直接跑 `stat <文件路径>` 就行。拿 `/etc/hosts` 举个例子，输出大概长这样（具体编号、大小和时间以实机为准）：

```sh title="查看文件 inode 元数据" frame="terminal" showLineNumbers=false
stat /etc/hosts
```

```text title="stat 典型输出结构示意" frame="none"
  File: /etc/hosts
  Size: 221             Blocks: 8          IO Block: 4096   regular file
Device: 259,2   Inode: 131089      Links: 1
Access: (0644/-rw-r--r--)  Uid: (    0/    root)   Gid: (    0/    root)
Access: 2026-12-18 09:10:00.000000000 +0800
Modify: 2026-12-16 14:20:00.000000000 +0800
Change: 2026-12-16 14:20:00.000000000 +0800
 Birth: 2026-12-16 14:20:00.000000000 +0800
```

排障时重点盯这几个字段：

| 字段 | 含义 | 容易误解的细节 |
|---|---|---|
| `Inode` | 文件在所在文件系统内的唯一编号 | 只在单个文件系统（`Device`）内唯一，不同分区可以出现相同的 inode 号 |
| `Links` | 指向这个 inode 的目录项数量（硬链接数） | 普通文件新建时为 `1`；空目录默认是 `2`（上级目录里的名字 + 目录内部的 `.`），每多一个子目录再加 `1`（子目录里的 `..`） |
| `Size` / `Blocks` / `IO Block` | 逻辑字节数、实际占用的 512 字节块数、文件系统推荐块大小 | `stat` 里的 `Blocks` 固定按 512 字节单位换算（本例 8 × 512 = 4096 字节，正好占 1 个 4 KiB 磁盘块），而不是乘以 `IO Block`[^stat-man]；稀疏文件会出现 `Size` 很大但 `Blocks` 很小甚至为 `0` |
| `Access`（`atime`） | 最后一次读取内容的时间 | 现代 Linux 默认按 `relatime` 挂载，只有当 `atime` 早于 `mtime`/`ctime` 或距上次更新已超过 24 小时才会回写，省得每次读文件都写一次盘 |
| `Modify`（`mtime`） | 文件内容最后一次修改的时间 | `ls -l` 默认显示的就是这个时间；追加日志、改文本都会更新它 |
| `Change`（`ctime`） | inode 元数据最后一次变更的时间 | 改内容、`chmod`、`chown`、改文件名或增减硬链接都会更新 `ctime`；和 `mtime` 不同，普通操作没法通过 `touch` 直接伪造它 |
| `Birth`（`btime`） | 文件创建时间 | 需要底层文件系统（如 `ext4`、`XFS`）和内核支持，部分旧文件系统或伪文件系统会显示 `-` |

## 硬链接与软链接：为什么删掉原文件后表现不同

把「目录项 → inode → 数据块」这三层拆开看，硬链接（Hard Link）和符号链接（Symbolic Link，平时常叫软链接）的区别一下就清楚了：

![目录项、inode、数据块与硬链接 / 软链接的底层区别](./images/vfs-inode/dentry-inode-links.svg)

- 硬链接（`ln <原文件> <新名字>`）：在目录里多加一条目录项，让两个名字指向同一个 inode 号，再把这个 inode 的硬链接计数 `i_nlink` 加 1。在文件系统眼里，`app.log` 和 `app.hard` 完全平级，不分谁是「本体」谁是「副本」。删掉其中一个，只是拿掉一条目录项并把 `i_nlink` 减 1；只要计数没归零，剩下的名字照样读写同一份数据块。
- 软链接（`ln -s <目标路径> <链接名>`）：新建一个独立文件，有自己的 inode 号，类型是 `l`（符号链接），里面存的其实就是一串目标路径（在 `ext4` 这类文件系统上，短路径通常会直接内联进 inode 结构里，不额外占数据块，叫 fast symlink）。[^symlink-man] 访问 `app.sym` 时，VFS 先读出这串路径再重新查目录项；原路径的目录项一删，软链接就成了找不到目标的悬空链接（dangling symlink）。

日常运维里，两者的主要区别都在这张表里：

| 项目 | 硬链接（`ln`） | 软链接（`ln -s`） |
|---|---|---|
| 是否分配新 inode | 否，与原文件共用同一个 inode | 是，拥有独立的 inode（类型 `l`） |
| 对原文件 `Links` 计数的影响 | 加 1 | 不变 |
| 能不能跨文件系统 / 跨分区 | 不能（报 `Invalid cross-device link`，inode 号只在单个文件系统内唯一） | 可以（只存路径字符串，按挂载树解析） |
| 能不能指向目录 | 通常不允许（防止目录树成环遍历死循环） | 可以（很常用，比如 `/bin -> usr/bin`） |
| 删掉原文件名后 | 剩下的硬链接照常读写 | 立刻悬空，访问报 `No such file or directory` |
| 常见用法 | `rsync --link-dest` 增量备份快照（第 11 篇展开） | 发布目录切换（`current -> releases/v2`）、`/etc/nginx/sites-enabled` 启用配置、兼容路径 |

:::warning[日常使用链接与 `mv` 时最常踩的三个坑]
1. 相对路径软链接的解析基准：软链接里写的是相对路径时，VFS 是按软链接文件所在的目录去算的，不是按你敲 `ln -s` 时待的目录。跨目录建相对软链接，顺手加个 `-r`（`ln -sr <目标> <链接>`），让工具帮你算好（Ubuntu 26.04 LTS 的 `rust-coreutils` 和 GNU `ln` 都支持 `-r`），省得算错；嫌麻烦也可以直接写绝对路径。
2. 删目录软链接别顺手补末尾斜杠：比如 `current` 指向一个目录，跑 `unlink current`（或者 `rm current`，别加末尾 `/`）删的是软链接本身；加了末尾 `/` 再递归删，可能直接顺过去把目标目录掏空。删软链接养成习惯敲 `unlink`。
3. 跨分区 `mv` 不是改名：同文件系统下 `mv` 调 `rename(2)`，只改目录项，inode 不变；跨了文件系统，`mv` 实际干的是「复制一遍数据 + 原分区 `unlink`」，既费磁盘读写，inode 也会换新的。
:::

## 进程如何打开、读写与删除文件：三层内核对象与系统调用

上面三层说的是文件怎么躺在盘上。要搞明白「`rm` 掉正在写的日志，磁盘空间怎么还不释放」，还得顺着进程打开文件的过程，看看内核里另外三层对象。

平时读写删文件，底下跑的主要是这几个系统调用：

- `openat(2)` / `open(2)`：按路径一级级查目录项找到目标 inode，校验过权限后在内核里建一条打开文件记录，再把当前进程里最小可用的非负整数返给你，这就是文件描述符（File Descriptor，简称 fd）。[^open-man]
- `read(2)` / `write(2)`：拿 fd 找到对应的打开记录和 inode，从当前读写偏移量开始读写字节（走内核 Page Cache 缓冲），再把偏移量往后推。如果打开时带了 `O_APPEND` 标志，内核每次 `write` 前都会原子地把偏移量挪到文件末尾，免得多进程同时写同一份日志互相盖掉。
- `stat(2)` / `lstat(2)`：读 inode 元数据；碰到软链接时，`stat` 会顺着链接去查目标文件，`lstat` 只看软链接自己。
- `unlink(2)`：`rm` 删普通文件时真正调的就是它，作用是把目录项从上级目录删掉，顺手把目标 inode 的 `i_nlink` 减 1。[^unlink-man]

进程调 `openat()` 拿到一个整数（比如 `fd 3`）后，往下走会穿过内核里的三层对象：

![进程打开文件的三层内核对象：FD 表 → struct file → struct inode](./images/vfs-inode/fd-file-inode.svg)

每层管的东西不一样：

1. 进程级文件描述符表（Per-process FD Table）：每个进程各自有一张表，索引就是 `0`（标准输入）、`1`（标准输出）、`2`（标准错误），后面接着排 `3`、`4`……在 `/proc/<pid>/fd/` 下看到的数字软链接对应的就是这张表。不同进程里都可以有 `fd 3`，互不相干。
2. 系统级打开文件描述（Open File Description，内核中的 `struct file`）：每调一次新的 `open()`，内核都会新建一个 `struct file`，记下打开标志（`O_RDONLY`、`O_WRONLY`、`O_APPEND` 等）和当前读写偏移量（`f_pos`）。
   - 进程 B（比如 `tail` 或日志采集 Agent）单独调 `open()` 打开同一份 `app.log` 时，内核会另建一个 `struct file #2`，两边的读写位置互不干扰。
   - 但如果进程 A 用 `dup()` / `dup2()` 复制 fd，或者 `fork()` 出子进程继承打开的 fd，这几个 fd 就会指向同一个 `struct file`，共用同一份读写偏移量（第 5 篇聊 `> out.log 2>&1` 重定向靠的就是这个）。
3. VFS 内存 inode（`struct inode`）：同一份磁盘文件不管被多少个进程同时打开，在内核内存里只对应一个 `struct inode`，挂着同一份页缓存（Page Cache）和底层磁盘块。这里有两个计数决定文件什么时候能回收：
   - `i_nlink`：盘上的硬链接数，也就是还有多少个目录项指着它。
   - `i_count`：内核里这个 `struct inode` 的内存引用计数。每个指着它的打开 `struct file` 都会占一份引用（目录项缓存查路径期间也会暂持引用；等目录项全删干净后，拦着它归零的就是还没关掉的打开句柄）。

回到开头第一个问题，删完大日志后空间没释放，底下发生的就是这么一件事：

![为什么 rm 删除大日志后 df 空间没释放：i_nlink 与 i_count 的双条件回收](./images/vfs-inode/deleted-file-reclaim.svg)

业务服务正握着 `fd 3` 往 `/var/log/app.log` 写日志时，你直接敲 `rm /var/log/app.log`，内核的 `unlink()` 会删掉目录项，把 `i_nlink` 从 `1` 降到 `0`。这时 `ls` 看不见它，按目录树扫文件名的 `du` 也算不到它。可服务进程压根没关 `fd 3`，`struct file` 还抓着内存里的 `struct inode`（`i_count > 0`），服务甚至照常往里写日志。

内核回收一个文件的 inode 和数据块，得同时满足两条：

- 磁盘硬链接计数 `i_nlink == 0`（目录树上已经没名字指着它）
- 内存打开引用计数 `i_count == 0`（没有进程还握着它的打开句柄）

只要还有进程没撒手，内核就不会回收数据块；直接读文件系统超级块统计的 `df -h`，看到的当然还是满的。

## 线上磁盘空间排障实战与常见边界坑

真撞上磁盘告警，别上来就乱删文件，先只读查清楚，再挑风险最低的办法处理。

### 场景一：`df -h` 报满，但 `du -sh` 加起来小得多

先敲两条只读命令对一下账，看看两边是不是真的对不上：

```sh title="比对分区总占用与目录树统计" frame="terminal" showLineNumbers=false
df -hT -x tmpfs -x devtmpfs -x squashfs
sudo du -xhd 1 /var | sort -h
```

记得 `du` 一定要加 `-x`（只算当前文件系统，不跨挂载点）。要是 `df` 写着这分区用了 80 GB，`du -x` 从根目录一路加下来却只有 20 GB，十有八九是有「删了但进程还占着」的幽灵文件。还有一种少见点但偶尔也会碰上的情况叫挂载点遮挡：某个目录底下本来就塞了几十 GB 旧文件，后来有人直接把新数据盘挂到这个非空目录上，旧文件被盖在了下面，`du` 扫不见，`df` 却照样记在原分区账上（第 10 篇聊挂载时再专门演示）。

查这类删了还没释放的打开文件，最顺手的是 `lsof +L1`（`+L1` 就是只看硬链接数小于 `1`、也就是 `i_nlink == 0` 的打开文件）[^lsof-man]：

```sh title="定位已删除但仍被进程占用的文件" frame="terminal" showLineNumbers=false
sudo lsof +L1
# 也可以限定在具体挂载点下查找，减少无关输出
sudo lsof +L1 /var
```

输出里主要盯四列：`COMMAND`（进程名）、`PID`、`FD`（文件描述符编号）、`SIZE/OFF`（文件大小），再看末尾有没有带 `(deleted)` 标记的原路径。

要是盘已经 100% 写满，机器上又没装 `lsof`（这时候 `apt install` 也写不进缓存），直接翻 `/proc` 就行，不靠任何额外工具[^proc-man]：

```sh title="无 lsof 时直接从 /proc 找出已删除的打开句柄" frame="terminal" showLineNumbers=false
sudo find /proc/[0-9]*/fd -lname '*(deleted)' -ls 2>/dev/null
```

揪出具体进程和 fd 之后，按这个顺序释放空间最稳妥：

1. 优先让服务优雅重载，把旧 fd 关掉。像 Nginx、rsyslog 这类支持重开日志的服务，跑一句 `sudo systemctl reload <服务名>`，或者给主进程发约定信号（比如 `USR1`），它就会关掉旧 `fd`、重开新日志文件，`i_count` 一归零，空间立刻回来。如果是自研服务、也能接受短暂滚动重启，在业务窗口里 `sudo systemctl restart <服务名>` 最干脆。
2. 业务暂时动不了、不能重启的话，先原地截断数据块救火。
   - 还没敲 `rm` 之前，别删文件，直接清空它：跑 `sudo truncate -s 0 /var/log/app.log`（或者 `sudo sh -c ': > /var/log/app.log'`），文件长度归零、数据块马上释放，目录项和 inode 都不动，服务照写不误。
   - 要是手快已经 `rm` 掉了，还能通过 `/proc/<PID>/fd/<FD>` 直接把那个已删除的打开文件截成 0，把数据块腾出来：
     ```sh title="应急清空已删除大文件的数据块（将 PID 与 FD 替换为实测值）" frame="terminal" showLineNumbers=false
     sudo truncate -s 0 /proc/<PID>/fd/<FD>
     ```

:::warning[截断正在写入的文件前必须知道的两条边界]
1. 别图省事直接 `kill -9` 强杀业务进程：`SIGKILL` 不给进程刷缓冲、放锁或回滚事务的机会，对数据库、消息队列和有状态服务可能造成数据损坏。
2. 没开 `O_APPEND` 时会留下稀疏空洞：如果进程打开日志带了 `O_APPEND`，截断到 `0` 后下次写会老老实实从偏移 `0` 开始；要是没带 `O_APPEND`，内核里 `struct file` 的写偏移量 `f_pos` 还停在原来几十 GB 的位置，下次一写就会在 `0` 到旧偏移量之间挖出一大段空洞（sparse hole）。空洞本身不立刻占物理磁盘块，但 `ls -lh` 看上去逻辑大小会一下子跳回几十 GB，文件前头还会塞满 `\0` 空字节。另外，截断 `/proc/<PID>/fd/<FD>` 只清空了数据块，只要进程没关掉这个 fd，inode 槽位就还占着，事后还是得找时间重载或重启服务。
:::

### 场景二：磁盘明明有剩余容量，却报 `No space left on device`

看到 `No space left on device`（内核错误码 `ENOSPC`），别急着买盘扩容，先排掉下面两种最容易漏查的情况。

#### 1. inode 耗尽（海量小文件）

敲 `df -ihT` 看一眼各分区的 inode 使用率（`IUse%`）：

```sh title="检查文件系统 inode 使用率" frame="terminal" showLineNumbers=false
df -ihT -x tmpfs -x devtmpfs -x squashfs
```

`ext4` 在格式化（`mkfs.ext4`）时，会按固定字节比预先划好一张定长的 inode 表，不像 `XFS` 那样能动态分配 inode。[^mke2fs-man] 所以哪怕盘上还空着上百 GB，只要某个缓存、队列或临时目录里攒了数百万个几百字节的小文件，把 inode 表顶到 `100%`，整个分区就再也新建不出文件了。

想找小文件到底堆在哪，千万别一上来就全盘跑 `find /`，从可疑挂载点（常见 `/var`、`/tmp` 或业务数据目录）一层层统计子目录文件数就行：

```sh title="逐层定位小文件最密集的一级子目录" frame="terminal" showLineNumbers=false
sudo find /var -xdev -printf '%h\n' 2>/dev/null | sort | uniq -c | sort -rn | head -n 15
```

摸到具体目录、确认里面是能清的过期缓存或临时文件后，也别直接敲 `rm /path/to/dir/*`：文件一上十万，Shell 展开通配符直接就报 `Argument list too long`。稳妥点，先抽样看一眼路径对不对，再交给 `find` 原地分批删：

```sh title="先抽样确认，再安全清理海量小文件（替换目录路径前务必核实）" frame="terminal" showLineNumbers=false
# 1. 先抽样检查匹配结果，确认目录与筛选条件无误
sudo find /var/cache/example-app -type f -mtime +7 | head -n 20

# 2. 确认无误后再执行删除
sudo find /var/cache/example-app -type f -mtime +7 -delete
```

#### 2. `ext4` 为 `root` 保留的 5% 磁盘空间

还有一种坑经常被人忽略：`df -h` 显示分区总共 100 GB、用了 95 GB，`Avail` 却已经掉到 `0`，`Use%` 直接挂着 `100%`。这时候普通用户跑的后端进程报 `No space left on device`，你切到 `root` 却照样能建文件。

这是因为 `ext4` 格式化时默认会给 `root`（以及特定保留组）留出 5% 的磁盘块，免得应用日志把根分区打满后，连系统日志、SSH 登录和排障脚本都跑不起来。[^mke2fs-man] 想看某个 `ext4` 分区到底留了多少块，先用 `lsblk -f` 确认设备名，再用 `tune2fs` 只读看一眼就行：

```sh title="只读查看 ext4 分区的总块数与 root 保留块数" frame="terminal" showLineNumbers=false
# 将 /dev/vda2 替换为 lsblk -f 查到的实际 ext4 块设备名
sudo tune2fs -l /dev/vda2 | grep -iE 'Block count|Reserved block count|Block size'
```

要是纯数据盘（不放根文件系统 `/` 和 `/var`），评估完可以把这个比例调低一点（第 10 篇讲文件系统调优时再细说）；但对根分区 `/` 来说，这 5% 是救命缓冲，一般别轻易改成 `0%`。

## 动手试一遍：验证软硬链接与幽灵文件释放

光看原理容易忘，下面两个小实验全在临时目录 `/tmp/linux-lab-02` 里跑（跨文件系统那步只借用 `/dev/shm` 下的一个临时文件），不动系统配置也不影响线上服务，试完一条命令就能清干净。

### 实验 1：对比硬链接、软链接与跨文件系统行为

先建个临时目录，给测试文件各拉一个硬链接和软链接，再用 `ls -li` 和 `stat` 对照看它们的 inode 号和链接数：

```sh title="创建测试文件并对比硬链接与软链接的 inode 变化" frame="terminal" showLineNumbers=false
mkdir -p /tmp/linux-lab-02
cd /tmp/linux-lab-02

printf 'hello linux vfs\n' > origin.txt
ln origin.txt hard.txt
ln -s origin.txt sym.txt

ls -li origin.txt hard.txt sym.txt
stat -c '%n | inode=%i | links=%h | type=%F' origin.txt hard.txt sym.txt
```

跑完看输出，`origin.txt` 和 `hard.txt` 的 inode 号一模一样，`links` 都涨成了 `2`；`sym.txt` 拿到的则是另一个 inode 号，`links` 是 `1`，类型写着 `symbolic link`。

接着试一下跨文件系统建链接，再把原文件删掉看看两边各自会怎样：

```sh title="验证跨文件系统链接限制与删原文件后的表现" frame="terminal" showLineNumbers=false
# 先确认 /tmp/linux-lab-02 与 /dev/shm 属于不同文件系统（如 ext4 vs tmpfs）
df -T /tmp/linux-lab-02 /dev/shm

# 跨文件系统建硬链接会直接失败（预期报 Invalid cross-device link）
ln /tmp/linux-lab-02/origin.txt /dev/shm/linux-lab-02-hard

# 跨文件系统建软链接则正常成功
ln -s /tmp/linux-lab-02/origin.txt /dev/shm/linux-lab-02-sym
cat /dev/shm/linux-lab-02-sym

# 删除原文件名，对比硬链接与软链接状态
rm /tmp/linux-lab-02/origin.txt
cat /tmp/linux-lab-02/hard.txt
stat -c '%n | inode=%i | links=%h' /tmp/linux-lab-02/hard.txt
cat /tmp/linux-lab-02/sym.txt
```

可以看到，跨文件系统建硬链接直接报错失败，软链接照常能读；删掉 `origin.txt` 后，`hard.txt` 还是稳稳打出 `hello linux vfs`，`links` 从 `2` 掉回 `1`，`sym.txt` 则当场报 `No such file or directory`。

### 实验 2：复现「`rm` 后 `df` 不释放」与安全释放全过程

下面开两个 SSH 终端窗口来复现：终端 A 假装一直写日志不关句柄的服务进程，终端 B 假装上去排障的运维。直接用 Bash 自带的文件描述符操作就行，不用额外写脚本。

先在终端 A 打开 `fd 3`（`>>` 对应的就是 `O_APPEND` 追加模式），灌进 100 MB 真实数据块，记下屏幕打印出来的 PID，窗口先别关：

```sh title="终端 A：打开 fd 3 写入 100 MB 测试日志并保持句柄不关" frame="terminal" showLineNumbers=false
mkdir -p /tmp/linux-lab-02
echo "Terminal A PID: $$"
exec 3>> /tmp/linux-lab-02/demo.log
dd if=/dev/zero bs=1M count=100 >&3
```

切到终端 B，先记一下删除前的空间占用，再直接 `rm` 掉 `demo.log`（把命令里的 `<PID_A>` 换成终端 A 刚打出来的数字）：

```sh title="终端 B：对比删除前后的 du、df 与 /proc/<pid>/fd 视图" frame="terminal" showLineNumbers=false
# 1. 删除前基线（用 -m 按 MB 查看，避免 -h 四舍五入看不出 100 MB 变化）
df -m /tmp/linux-lab-02
du -sh /tmp/linux-lab-02/demo.log

# 2. 模拟线上直接 rm 正在写入的日志
rm /tmp/linux-lab-02/demo.log

# 3. 观察反差：ls 与 du 都看不到文件了，但 df 的可用 MB 数没有回升
ls -l /tmp/linux-lab-02
du -sh /tmp/linux-lab-02
df -m /tmp/linux-lab-02

# 4. 定位幽灵文件句柄（输出会明确带有 (deleted) 标记）
ls -l /proc/<PID_A>/fd/3
# 如已安装 lsof，也可对照查看：
# lsof +L1 /tmp/linux-lab-02
```

接着在终端 B 试一下应急截断释放数据块，再回终端 A 模拟服务重载把旧 fd 关掉：

```sh title="终端 B：应急截断 /proc/<pid>/fd/3 立即释放数据块" frame="terminal" showLineNumbers=false
truncate -s 0 /proc/<PID_A>/fd/3
df -m /tmp/linux-lab-02
# 注意：数据块空间已经回升约 100 MB，但句柄仍未关闭，(deleted) 条目仍在
ls -l /proc/<PID_A>/fd/3
```

切回终端 A 关掉 `fd 3`，让 `i_count` 真正归零，顺手把实验临时文件清干净：

```sh title="终端 A：关闭 fd 3 彻底回收 inode，并清理实验目录" frame="terminal" showLineNumbers=false
exec 3>&-
rm -rf /tmp/linux-lab-02 /dev/shm/linux-lab-02-sym
```

这时候回终端 B 再跑 `ls -l /proc/<PID_A>/fd/3`，就会提示文件不存在，说明那个已删除文件的 inode 和打开记录已经彻底回收了。

## 小结与下一篇

说到底，排查文件、链接和磁盘空间怪现象时，脑子里只要有两套三层结构就够了：盘上是「目录项 → inode → 数据块」，进程打开后内核里是「FD 表 → `struct file` → 内存 `struct inode`」。硬软链接的分歧、删日志后 `df` 不掉空间，全绕不开这两层关系以及 `i_nlink == 0`、`i_count == 0` 这条双条件回收规矩。后面第 5 篇讲重定向（`dup2()` 共享 `struct file`）、第 9 篇讲 `logrotate` 发 `USR1` 重开日志、第 10 篇讲挂盘和超级块，都会反复撞回这些机制。

回看开头 `stat` 的输出，里头还剩一行没拆开聊：`Access: (0644/-rw-r--r--) Uid: (0/root) Gid: (0/root)`。下一篇《用户、组与权限模型》就顺着这行往下说：Linux 到底怎么判断一个进程能不能读文件、进目录或删别人的文件，为什么部署服务别动不动就 `chmod 777`，以及普通用户怎么在不给完整 `root` 的情况下监听 80/443 端口。

[^inode-man]: [Linux `inode(7)`](https://man7.org/linux/man-pages/man7/inode.7.html)，见文件元数据字段、硬链接计数、时间戳与设备号说明。
[^stat-man]: [Linux `stat(2)`](https://man7.org/linux/man-pages/man2/stat.2.html) 与 [`stat(1)`](https://man7.org/linux/man-pages/man1/stat.1.html)，见 `st_blocks` 以 512 字节块计数的定义。
[^symlink-man]: [Linux `symlink(7)`](https://man7.org/linux/man-pages/man7/symlink.7.html)，见符号链接解析规则、相对路径基准与悬空链接行为。
[^open-man]: [Linux `open(2)`](https://man7.org/linux/man-pages/man2/open.2.html)，见文件描述符、系统级打开文件描述（open file description）与 `O_APPEND` 语义。
[^unlink-man]: [Linux `unlink(2)`](https://man7.org/linux/man-pages/man2/unlink.2.html)，见链接计数归零且无打开句柄时释放空间的规定。
[^lsof-man]: [Linux `lsof(8)`](https://man7.org/linux/man-pages/man8/lsof.8.html)，见 `+L` 选项按硬链接数筛选已删除打开文件的说明。
[^proc-man]: [Linux `proc_pid_fd(5)`](https://man7.org/linux/man-pages/man5/proc_pid_fd.5.html)，见 `/proc/<pid>/fd` 与 `(deleted)` 软链接标识说明。
[^mke2fs-man]: [Linux `mke2fs(8)`](https://man7.org/linux/man-pages/man8/mke2fs.8.html) 与 [`tune2fs(8)`](https://man7.org/linux/man-pages/man8/tune2fs.8.html)，见 `ext4` 默认 inode 比例与 `-m` 默认 5% root 保留块说明。
