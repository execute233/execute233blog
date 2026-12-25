---
title: "从一台服务器学Linux（九）：日志体系：dmesg、journald与日志轮转"
published: 2026-12-19
section: learning
description: "从服务重启和磁盘空间不释放两个故障切入，梳理 dmesg、journald、rsyslog 与 logrotate 的职责，并用文件描述符实验解释日志轮转后的旧 inode。"
tags: [Linux, Ubuntu, 日志, systemd, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 9
  title: "日志体系：dmesg、journald 与日志轮转"
---

## 服务重启了，为什么日志还找不到？

半夜后端服务突然重启，连上机器多半先敲这两行（接着第 8 篇的 `systemd-lab.service` 来看）：

```bash
systemctl status systemd-lab.service
journalctl -u systemd-lab.service -b -n 100 --no-pager
```

一看状态已经是 `active (running)` 了，可刚刚那次异常退出是怎么挂的，应用自己的日志文件里愣是没写。另一边磁盘监控又在报警：日志轮转明明跑完了，`app.log` 也挪成了 `app.log.1`，`df -h` 却一点空间没腾出来。

这两个坑其实踩在 Linux 日志体系的两条分界线上：

- 内核消息、服务的 stdout/stderr 和传统 syslog 压根不走同一个入口。`journalctl -u` 只查得到进了 journal、而且带着对应 Unit 元数据的记录，消息没进这条线，自然翻不着。
- 文件名只是目录项里的一个标签，进程真正往里写的是已经打开的文件描述符（fd）。轮转把文件改了名，可只要进程没关掉旧 fd，它就还在往旧 inode 里写，底层占着的磁盘空间也收不回来。

## 先分清三类日志入口

### 内核消息：dmesg 与 /dev/kmsg

Linux 内核靠 `printk` 这类机制往内核环形缓冲区里写日志，`dmesg` 读的就是这块缓冲，也能从 `/dev/kmsg` 这个接口读。驱动加载、块设备报错、文件系统出问题、OOM Killer 杀进程、网卡故障，第一时间都得先翻这里。

```bash title="读取当前启动周期的内核消息" frame="terminal" showLineNumbers=false
dmesg -T | tail -n 80
journalctl -k -b --no-pager -n 80
sudo dmesg --level=err,warn -T
```

`dmesg -T` 会把内核里的相对时间换算成易读的本地时间，不过机器调过系统时间或者休眠唤醒后，这个时间只算近似值，拿它跟应用日志对秒数时留个心眼。`journalctl -k -b` 则是从 journal 里挑出 `_TRANSPORT=kernel` 的记录，再限定在本次开机里。两条命令通常能看到同一批事件，区别在于留存方式、权限要求和时间格式。[^dmesg]

直接读 `/dev/kmsg` 需要相应权限，平时也别拿它当普通业务日志的口子往里写：

```bash title="查看 /dev/kmsg 是否可读" frame="terminal" showLineNumbers=false
test -r /dev/kmsg && sudo head -n 20 /dev/kmsg || echo '/dev/kmsg 不可读'
```

有一点容易漏掉：内核环形缓冲区就那么大，新消息一多，老记录就被顶掉了。眼前 `dmesg` 看着干干净净，可能只是早先的硬件报错或 OOM 已经被挤出去了。想留住跨重启的线索，得确认 journald 开启了持久化，或者把日志同步到外部系统。

### 服务的 stdout 和 stderr 默认进 journal

第 8 篇写的那个 service 没配 `StandardOutput=`，systemd 默认就把它的标准输出和标准错误接到了 journal 上。服务启动信息、Python 的 `print()`、没捕获的异常和 stderr，全都能按 Unit 名字直接捞出来：

```bash title="按 Unit、优先级和时间范围查询服务日志" frame="terminal" showLineNumbers=false
journalctl -u systemd-lab.service -b --no-pager
journalctl -u systemd-lab.service -p warning..alert --since '1 hour ago' --no-pager
journalctl -u systemd-lab.service --since '2026-12-19 00:00:00' \
    --until '2026-12-19 23:59:59' -o short-iso --no-pager
journalctl -u systemd-lab.service -f
```

这几个参数平时用得最多：`-u` 按 `_SYSTEMD_UNIT` 等字段匹配服务，`-b` 限定启动批次，`-p warning..alert` 按优先级范围筛选，`-f` 用来实时盯着新记录往外刷。机器刚重启完想翻上一轮开机出了什么事，就用 `journalctl -b -1`——前提是上一次开机的 journal 确实存下来了：

```bash title="跨重启追踪上一次启动和当前启动" frame="terminal" showLineNumbers=false
journalctl --list-boots --no-pager
journalctl -b -1 -p err..alert --no-pager
journalctl -b 0 -k -p warning..alert --no-pager
```

要是终端直接给你回一句「No journal files were found」，先别急，顺手查三件事：当前用户有没有权限、`Storage=` 是怎么配的、持久化目录到底在不在。另外在容器里如果没跑完整的 systemd manager，`journalctl -u` 查不到记录也挺正常，应用本身可能照样在输出，只是没走 systemd 这条道。

### 传统 syslog：`/dev/log` 和 rsyslog

老一点的应用习惯调 `syslog(3)`，或者直接往 `/dev/log` 写日志。在现在的 systemd 机器上，本地这个日志 socket 通常先由 journald 接管，再看配置决定要不要转给传统的 syslog daemon。还有个经常让人扑空的细节：Ubuntu 上装没装 rsyslog 要看镜像和安装选项，并不是每台 Ubuntu Server 打开都有 `/var/log/syslog` 或 `/var/log/auth.log`，动手前最好先看一眼本机现状：

```bash title="确认本机到底有哪些日志组件" frame="terminal" showLineNumbers=false
dpkg-query -W -f='${Status} ${Version}\n' rsyslog 2>/dev/null || echo 'rsyslog 未安装'
systemctl is-active systemd-journald
systemctl is-active rsyslog 2>/dev/null || true
ls -l /dev/log /run/systemd/journal/syslog 2>/dev/null || true
ls -l /var/log/syslog /var/log/auth.log 2>/dev/null || true
```

线上常见的日志链路大概就这两种：

| 架构 | 主要入口 | 适合场景 | 代价 |
|---|---|---|---|
| 纯 journald | 服务 stdout/stderr、kmsg、syslog → journald → `journalctl` | 新服务、结构化字段、单机排障 | 传统文本工具和旧采集器需要适配 |
| journald + rsyslog | journald 保存并转发 → rsyslog → 文本、远程 syslog 或专用规则 | 旧应用、合规文本归档、集中式 syslog | 多一层队列、路由和容量配置 |

就算把 rsyslog 装起来并启动了，所有应用日志也不会自动跑进 `/var/log/syslog`。你还得核对 journald 的转发 socket、rsyslog 的输入模块和目标规则是不是都对上了。rsyslog 官方文档里把对接方式分成了两种：一种靠 journald 通过 socket 转发，另一种让 rsyslog 直接作为 journal client 去读结构化记录。[^rsyslog]

![内核、服务 stdout/stderr 和传统 syslog 三类入口汇入 journald，再由 journalctl 或可选 rsyslog 读取](./images/logging/logging-pipeline.svg)

## 把 journald 摸透：结构化字段、持久化与空间上限

### journal 存的不只是纯文本

journal 里每条记录除了 `MESSAGE` 正文，还附带着 `_SYSTEMD_UNIT`、`_PID`、`_UID`、`_BOOT_ID`、`_SYSTEMD_CGROUP`、`PRIORITY`、`SYSLOG_IDENTIFIER` 等一堆结构化字段。筛选的时候直接按字段过滤，比把格式化后的文本管道丢给 `grep` 稳得多：

```bash title="查看一条完整的结构化 journal 记录" frame="terminal" showLineNumbers=false
journalctl -u systemd-lab.service -n 1 -o json-pretty --no-pager
journalctl _SYSTEMD_UNIT=systemd-lab.service PRIORITY=3 --no-pager
journalctl _SYSTEMD_CGROUP=/system.slice/systemd-lab.service --no-pager
```

平时自己肉眼看，`-o json-pretty` 最清楚；要是写脚本解析，直接用 `-o json` 或 `-o json-seq`，记得兼容一下里面的二进制字段和重复字段。默认的 `short` 输出只是给人看的排版，时间、主机名、Unit 和消息列的位置随时可能变，别拿它当固定协议去切列。

另外，服务日志进 journald 时还会过一道限速阀。碰上应用打日志风暴，光把磁盘上限调大留不住所有消息，得顺手查查单个服务的 `LogRateLimitIntervalSec=`、`LogRateLimitBurst=`，以及 journald 的全局限速设置：

```bash title="检查服务和 journald 的日志限速配置" frame="terminal" showLineNumbers=false
systemctl show systemd-lab.service \
    -p LogRateLimitIntervalUSec -p LogRateLimitBurst
systemd-analyze cat-config systemd/journald.conf
grep -R --line-number -E 'RateLimit|SystemMaxUse|MaxRetentionSec' \
    /etc/systemd/journald.conf /etc/systemd/journald.conf.d 2>/dev/null || true
```

说到底，日志限速是为了防止把整台机器拖垮，本来就不是给业务消息做可靠投递的。碰到审计、账务这类一条都不能丢的关键事件，老老实实让应用写专门的事件存储或者可靠消息队列，别指望往进程 stdout 一打就万事大吉。

### 跨重启留不留日志：`/run` 与 `/var/log/journal`

机器重启后日志还在不在，关键看 `systemd-journald` 的 `Storage=` 怎么配：

| `Storage=` | 位置 | 典型结果 |
|---|---|---|
| `volatile` | `/run/log/journal` | 重启后丢失 |
| `persistent` | `/var/log/journal` | 尽量持久保存 |
| `auto` | 有 `/var/log/journal` 就持久，否则临时 | 发行版常见默认策略 |
| `none` | 不保存 | 仍可能转发或接收，但不适合作为主日志存储 |

不确定本机现在落在哪个目录、占了多大空间，跑这几条就能看清：

```bash title="确认 journal 的文件位置和磁盘占用" frame="terminal" showLineNumbers=false
journalctl --header --no-pager
journalctl --disk-usage
find /run/log/journal /var/log/journal -maxdepth 2 \
    -type f -name '*.journal' -printf '%p %s bytes\n' 2>/dev/null
```

如果想开启持久 journal，先建好目录，再让 journald 重启并把日志刷到磁盘里：

```bash title="启用持久化 journal" frame="terminal" showLineNumbers=false
sudo install -d -m 2755 -o root -g systemd-journal /var/log/journal
sudo systemctl restart systemd-journald
journalctl --flush
journalctl --disk-usage
```

不过这步操作会直接改动日志的保留策略。在生产机上动手前，先核对好剩余磁盘、目录权限和合规要求；平时临时排障就算磁盘吃紧，也别图省事直接把整个 `/var/log/journal` 删了。

### 用 drop-in 给 journal 设上限

改配置别直接动 `/usr/lib/systemd/journald.conf`，在 `/etc/systemd/journald.conf.d/` 底下放一个 drop-in 文件，把管理员自己改的项单独管起来：

```ini title="/etc/systemd/journald.conf.d/60-retention.conf" frame="code"
[Journal]
Storage=persistent
SystemMaxUse=2G
SystemKeepFree=1G
SystemMaxFileSize=128M
MaxRetentionSec=30day
Compress=yes
```

写完重启一下 journald 让配置生效，顺便确认状态和磁盘占用：

```bash title="重新加载 journald 的容量策略" frame="terminal" showLineNumbers=false
sudo systemctl restart systemd-journald
journalctl --disk-usage
systemctl status systemd-journald --no-pager
```

这几个参数各自卡一条线：`SystemMaxUse=` 管持久 journal 总共最多占多少空间，`SystemKeepFree=` 保证所在文件系统至少留出多少空闲，`SystemMaxFileSize=` 限制单个 journal 文件的大小，`MaxRetentionSec=` 用来清理超过期限的旧文件。注意空间上限和时间上限是同时起作用的——配了 `MaxRetentionSec=30day`，只说明日志最多留 30 天，不保证一定能留满 30 天；只要总容量先触顶或者磁盘空闲不够，旧日志照样会提前被清掉。[^journald]

## 日志轮转：为什么 `mv` 以后空间还没回来

### 文件改名了，进程手里的 fd 还在写旧 inode

第 2 篇聊过文件系统的底子：目录项只是把文件名指到某个 inode，而进程手里的 fd 直接连着打开文件对象和背后的 inode。日志轮转平时干的活，拆开就是三步：

1. 把 `app.log` 重命名为 `app.log.1`。
2. 新建一个 `app.log`。
3. 通知应用关掉旧 fd，重新打开新的 `app.log`。

要是漏了第 3 步，进程就一直埋头往旧 inode 里写。这时候 `ls -lh app.log` 看到的是新建的文件，`du -sh` 主要算目录里还能看见的旧文件，而 `df -h` 统计的底层块空间里，旧 inode 占着的 blocks 一块都没少。遇到这种情况，先按下面两条命令把占着不放的进程揪出来：

```bash title="定位已经删除或已经轮转但仍被打开的文件" frame="terminal" showLineNumbers=false
lsof +L1
find /proc/*/fd -lname '*app.log*' -printf '%p -> %l\n' 2>/dev/null
```

这里有个小区分：`lsof +L1` 找的是链接数已经归零、被删掉但还没释放的文件；要是 `app.log.1` 只是刚改了名、目录项还在，得直接顺着服务 PID 的 `/proc/PID/fd/` 去和文件 inode 对号：

```bash title="比较路径和 fd 指向的 inode" frame="terminal" showLineNumbers=false
stat -Lc 'path inode=%i size=%s %n' app.log app.log.1
readlink "/proc/PID/fd/3"
stat -Lc 'fd inode=%i size=%s %n' "/proc/PID/fd/3"
```

![create + USR1 让应用切换到新 inode，copytruncate 保持旧 fd 但存在复制和截断窗口](./images/logging/logrotate-inode.svg)

### 方案 A：`create` 配合应用重开文件

只要条件允许，优先选这套方案。前提是应用本身支持通过 `USR1`、`HUP` 或管理 API 重新打开日志，让 logrotate 先把旧文件改名、建好新文件，再发信号通知应用切换：

```txt title="/etc/logrotate.d/systemd-lab" frame="code"
/var/log/systemd-lab/app.log {
    daily
    size 10M
    rotate 7
    missingok
    notifempty
    compress
    delaycompress
    create 0640 systemd-lab adm
    sharedscripts
    postrotate
        /bin/kill -USR1 "$(cat /run/systemd-lab.pid)" 2>/dev/null || true
    endscript
}
```

记住 `create` 只管在路径上建出新文件，帮不了应用换 fd。`postrotate` 里发的信号得是应用明确支持的那种，别随便给不知道怎么处理 `USR1` 的进程乱发信号。用 systemd 管的服务也可以在 `postrotate` 里调 `systemctl kill`：

```txt
    postrotate
        /usr/bin/systemctl kill --signal=USR1 systemd-lab.service
    endscript
```

这样写会让 logrotate 绑上 systemd 和具体的 Unit 名字。如果想在更轻的环境里方便测试，让服务维护一个受保护的 PID 文件会更直接；走 `systemctl kill` 也没问题，确认好目标服务身份就行。

### 方案 B：`copytruncate` 兼容不能重开的老应用

要是遇上实在不支持重开日志文件的老程序，只能退一步用 `copytruncate`：

```txt title="不能重开文件时的兼容配置"
/var/log/legacy/app.log {
    daily
    rotate 7
    compress
    delaycompress
    copytruncate
    missingok
    notifempty
}
```

它的做法很直接：先把当前日志内容拷一份到轮转文件里，再原地把原文件截断成 0。因为进程手里的 fd 一直指着原来的 inode，它接着往里写，新内容自然就落回原路径了。

省事是有代价的——复制和截断之间有个时间窗口。这段间隙里应用继续往里写，内容可能和复制过程交错，或者落在复制之后还没存下来就被截断了。所以日志量一大，别把 `copytruncate` 当成不丢日志的方案来用；能改应用的尽量加上 reopen，或者干脆把 stdout/stderr 交给 journald 管。

## 动手实验：盯住进程 fd 验证两种轮转

### 写一个会响应 USR1 的测试脚本

下面这个小脚本每 100 ms 往日志里写一行，同时把当前 fd 对应的 inode 打到 stdout。一旦收到 `SIGUSR1`，它就关掉旧文件，按原路径重新打开一份。整个实验只在 `/tmp` 下折腾，不动系统日志。

```python title="log-writer.py" frame="code"
#!/usr/bin/env python3
import os
import signal
import time

path = os.environ.get("LOG_PATH", "/tmp/logrotate-lab/app.log")
os.makedirs(os.path.dirname(path), exist_ok=True)
stream = None

def open_log():
    global stream
    stream = open(path, "a", buffering=1)
    print(f"opened fd={stream.fileno()} inode={os.fstat(stream.fileno()).st_ino}", flush=True)

def reopen(signum, _frame):
    global stream
    old = stream
    old.close()
    open_log()
    print(f"reopened after {signal.Signals(signum).name}", flush=True)

signal.signal(signal.SIGUSR1, reopen)
open_log()
try:
    while True:
        stream.write(f"pid={os.getpid()} time={time.time_ns()}\\n")
        time.sleep(0.1)
finally:
    stream.close()
```

把它放到后台跑起来，记下 PID，顺手看看当前的 inode 和 fd：

```bash title="启动测试写入器并观察它的 fd" frame="terminal" showLineNumbers=false
mkdir -p /tmp/logrotate-lab
python3 log-writer.py > /tmp/logrotate-lab/writer.out 2>&1 &
writer=$!
sleep 1
grep '^opened' /tmp/logrotate-lab/writer.out
stat -Lc 'path inode=%i size=%s %n' /tmp/logrotate-lab/app.log
readlink "/proc/$writer/fd/3"
```

别把 fd 编号写死成 3，具体是多少以 `writer.out` 里打出来的为准——只要程序前面先开过别的资源，日志 fd 编号就可能顺延。`/proc/PID/fd/N` 是内核给每个打开文件描述符生成的符号链接，顺着它就能看到背后的实际文件和 inode。[^fd]

### 先拿 `logrotate -d` 预演一遍

先写一份只管实验目录的配置：

```txt title="/tmp/logrotate-lab/create.conf" frame="code"
/tmp/logrotate-lab/app.log {
    size 1k
    rotate 2
    missingok
    notifempty
    create 0640 root root
    sharedscripts
    postrotate
        /bin/kill -USR1 "$(cat /tmp/logrotate-lab/writer.pid)" 2>/dev/null || true
    endscript
}
```

把 PID 存进文件，先用 `-d` 跑一遍检查，不动真实文件：

```bash title="干运行 logrotate 配置" frame="terminal" showLineNumbers=false
printf '%s\n' "$writer" > /tmp/logrotate-lab/writer.pid
logrotate -d /tmp/logrotate-lab/create.conf
```

`-d` 只会把判断过程打出来，不会真的轮转。核对好匹配路径、`create` 权限和 `postrotate` 命令都没问题，再用 `-f` 强行触发一次：

```bash title="执行 create + USR1 轮转并比较 inode" frame="terminal" showLineNumbers=false
logrotate -f /tmp/logrotate-lab/create.conf
sleep 0.5
cat /tmp/logrotate-lab/writer.out
stat -Lc 'path inode=%i size=%s %n' \
    /tmp/logrotate-lab/app.log /tmp/logrotate-lab/app.log.1
readlink "/proc/$writer/fd/3"
tail -n 3 /tmp/logrotate-lab/app.log
```

跑完对照一下输出，应该能看到 `app.log.1` 留着旧 inode，新建的 `app.log` 换了新 inode，脚本收到 `USR1` 后也把 fd 切到了新文件上。前面如果看到 fd 不是 3，把命令里的 `3` 换成实际编号就行，或者用下面这个循环直接把指向实验日志的 fd 找出来：

```bash title="不依赖固定 fd 编号查找当前日志文件" frame="terminal" showLineNumbers=false
for fd in /proc/"$writer"/fd/*; do
    target=$(readlink "$fd" 2>/dev/null || true)
    [[ $target == /tmp/logrotate-lab/app.log ]] && printf '%s -> %s\n' "$fd" "$target"
done
```

### 换成 `copytruncate` 再看一遍

接下来可以停掉旧进程重新起一个一直捏着同一 fd 的版本，或者直接换份配置再强行轮转一次：

```txt title="/tmp/logrotate-lab/copytruncate.conf" frame="code"
/tmp/logrotate-lab/app.log {
    size 1k
    rotate 2
    missingok
    notifempty
    copytruncate
}
```

```bash title="观察 copytruncate 保持 fd inode 不变" frame="terminal" showLineNumbers=false
before=$(stat -Lc '%i' /tmp/logrotate-lab/app.log)
logrotate -f /tmp/logrotate-lab/copytruncate.conf
after=$(stat -Lc '%i' /tmp/logrotate-lab/app.log)
printf 'before=%s after=%s\n' "$before" "$after"
stat -Lc 'path inode=%i size=%s %n' \
    /tmp/logrotate-lab/app.log /tmp/logrotate-lab/app.log.1
```

这次 `app.log` 的 inode 纹丝不动，`app.log.1` 才是拷出来的新 inode，进程手里的 fd 压根没换。看着是省事，代价却是把日志完整性押在了复制和截断之间的并发窗口上。线上日志打得越猛，越该优先让应用支持 reopen，或者直接走 journald。

做完实验别忘了收尾，只停掉本次的测试进程、删掉实验目录就行：

```bash title="清理日志轮转实验" frame="terminal" showLineNumbers=false
kill -TERM "$writer" 2>/dev/null || true
wait "$writer" 2>/dev/null || true
rm -rf -- /tmp/logrotate-lab
```

## 发现「日志没了」，按这六步查

1. 先分清出了哪类事：服务挂了、内核 OOM、磁盘 I/O 还是网卡报错，对应从 `systemctl status`、`journalctl -u`、`journalctl -k`、`dmesg -T` 切进去，别全堵在一个命令上。
2. 看看是不是翻错了启动批次：跑一下 `journalctl --list-boots` 和 `journalctl -b -1`，别盯着本次开机翻半天，其实事故发生在重启前。
3. 查日志到底落哪儿了：核对 `journalctl --disk-usage`、`Storage=`，再看 `/run/log/journal` 和 `/var/log/journal` 哪个在用。
4. 确认本机装没装 rsyslog：别拿以前某台机器的经验套，以为每台 Ubuntu Server 都自带 `/var/log/syslog`。
5. 轮转后怀疑空间没释放，直接对 inode：拿 `stat` 查出来的 inode 和 `/proc/PID/fd/N` 比，别光信 `ls` 里看到的文件名和大小。
6. 怀疑中间缺了日志，查限速和轮转窗口：看 journald 和服务的 rate limit 有没有触发，也确认下轮转窗口里应用是不是一直在往里写。

## 小结与下一篇

排日志最怕走错门：先弄清消息走的是内核、systemd 服务输出还是传统 syslog，挑对工具去查，别拿 `journalctl -u` 去翻内核报错。轮转也一样，盯的是进程手里的 fd 和背后的 inode，不是目录里那张文件名；能重开文件的应用尽量用 `rename + create + USR1`，实在改不动的老程序再用 `copytruncate`，心里得接受复制窗口可能丢日志的代价。

前面反复提到 `df -h` 里的 blocks 没释放，这些空间到底归哪个分区和文件系统管？下一篇《磁盘、分区、挂载与文件系统》顺着往下查：聊聊挂载树、`df` 统计的底层落点，为什么设备名别往长期配置里写死，以及 `fstab` 怎么安全验证。

[^dmesg]: Linux [`dmesg(1)`](https://man7.org/linux/man-pages/man1/dmesg.1.html)，见内核 ring buffer、`/dev/kmsg` 和时间格式。
[^rsyslog]: rsyslog [`imuxsock`](https://docs.rsyslog.com/doc/configuration/modules/imuxsock.html)，见 journald 管理 `/dev/log`、`/run/systemd/journal/syslog` 和 rsyslog 的兼容方式。
[^journald]: systemd [`systemd-journald.service(8)`](https://www.freedesktop.org/software/systemd/man/latest/systemd-journald.service.html)、[`journald.conf(5)`](https://www.freedesktop.org/software/systemd/man/latest/journald.conf.html) 与 [`journalctl(1)`](https://www.freedesktop.org/software/systemd/man/latest/journalctl.html)，见日志来源、持久化目录、结构化字段、启动批次和空间限制。
[^fd]: Linux [`proc_pid_fd(5)`](https://man7.org/linux/man-pages/man5/proc_pid_fd.5.html)，见 `/proc/PID/fd` 对打开文件描述符的映射。
