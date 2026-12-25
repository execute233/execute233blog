---
title: "从一台服务器学Linux（七）：进程、信号与内存"
published: 2026-12-19
section: learning
description: "从僵尸进程和优雅停机切入，使用 ps、/proc、free 与受控内存限制观察进程状态、线程、虚拟地址空间和 OOM Killer 的取舍。"
tags: [Linux, Ubuntu, 进程, 信号, 内存, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 7
  title: "进程、信号与内存"
---

## 进程明明退出了，为什么列表里还有一行？

凌晨发完版，监控报出一台机器上挂着几行 `<defunct>`。值班同事顺手敲了条：

```bash
kill -9 27103
```

命令没报错，可 `ps` 里那一行纹丝不动。另一台机器上的备份任务状态是 `D`，同样一发 `kill -9` 下去，半天也没动静。偏偏这时 `free -h` 里 `buff/cache` 占了一大块，业务方看着数字直犯嘀咕，怀疑是不是「内存泄漏」了。

碰到这三种情况，光靠「杀进程」都搞不定，背后其实是三件完全不同的事：

- `Z`（僵尸进程）早就退出了，用户态代码都不在了，只是父进程还没调 `wait()`，内核只好替它留着一条退出记录。
- `D`（不可中断睡眠）卡在内核的 I/O 等待路径里，信号发过去会被记下，等它从内核路径里退出来才轮得上处理，未必立刻见效。
- `buff/cache` 大多是内核顺手缓存的文件页，内存紧张时随时能回收；机器到底缺不缺内存，得看 `available`、Swap、回收压力和内核日志。

上一篇讲 Shell 怎么拉起和等待进程，这一篇就顺着往下看进程本身、信号和内存；把这几块摸清后，下一篇就能顺理成章交给 `systemd` 和 cgroup 去统一管。

## 先把一棵进程树看完整

### 一堆 ID：PID、PPID、PGID 和 SID

在 Linux 内核眼里，进程和线程底层统一叫 task。命令里跳出来的那一串串 ID，标的是它们之间的不同关系：

| 字段 | 含义 | 排障时回答的问题 |
|---|---|---|
| `PID` | 当前进程或线程在 PID namespace 中的 ID | 我要给谁发信号？ |
| `PPID` | 当前 task 的父进程 ID | 谁拉起了它，谁该调 `wait()`？ |
| `PGID` | 进程组 ID | 一次终端作业的信号要发给哪一批进程？ |
| `SID` | 会话 ID | 哪些进程共享同一个控制终端或登录会话？ |
| `TGID` | 线程组 ID，通常等于主线程 PID | 这些 TID 归属哪个应用进程？ |
| `TID` | 线程 ID | 具体是哪条线程在跑或卡住了？ |

回想上一篇的管道实验：Shell 是父进程，管道两端的命令都是它拉起来的子进程；而跑在后台的系统服务，大多直接挂在 PID 1 或 service manager 底下。排障时单拎一个 PID 出来信息太少，得顺着进程树把上下游一起看清：

```bash title="从进程树和作业关系开始" frame="terminal" showLineNumbers=false
ps -efj --forest | sed -n '1,28p'
pstree -aps "$$" 2>/dev/null || true
printf 'shell pid=%s ppid=%s pgid=%s sid=%s\n' \
    "$$" "$PPID" "$(ps -o pgid= -p "$$" | tr -d ' ')" \
    "$(ps -o sid= -p "$$" | tr -d ' ')"
```

`ps -efj` 能把 `PPID`、`PGID` 和 `SID` 摊在一张表里，加上 `--forest` 会按父子层级排成树状，上下游一眼就能看明白。想反过来往上追源头，用 `pstree -aps` 很顺手：`-p` 带上 PID，`-a` 显示启动参数，`-s` 会把指定进程的祖先链一路打到顶。

不过 `PPID` 是会变的。父进程一旦先退了，留下的孤儿进程会被重新过继给合适的 subreaper 或 PID 1；原来的父进程已经没机会调 `wait()`，收尸的活自然落到新托管者头上。跑容器时尤其得留神这点：如果拿一个压根不会调 `wait()` 的简单程序直接当容器的 PID 1，里面产生的孤儿僵尸就永远没人回收，时间一长全堆在进程表里。

### 进程状态码只代表「那一刻」

用 `ps -o stat` 看状态时，经常会见到好几个字母拼在一起。第一个字母是主状态，后面的则是多线程、前台进程组、优先级之类的附加标记。日常排障先盯紧主状态：

| 状态 | `ps` 常见文字 | 排障含义 |
|---|---|---|
| `R` | running / runnable | 正在 CPU 上跑，或者排在运行队列里等调度 |
| `S` | interruptible sleep | 等待事件，通常能被信号唤醒 |
| `D` | uninterruptible sleep | 处在不可中断的内核等待中，常见于块设备或网络文件系统 I/O |
| `T` | stopped | 被 `SIGSTOP`、终端控制或调试器暂停 |
| `t` | tracing stop | 处于 ptrace 调试停止 |
| `Z` | zombie / defunct | 已退出，等父进程回收 |
| `X` | dead | 短暂的终止中状态，日常排障很少会盯着它 |

这些状态直接来自 `/proc/<pid>/status` 里的 `State` 字段。[^proc-status] 进程状态切得极快，可能刚敲完回车，下一毫秒它就从 `R` 换成了 `S`；真要下判断，多看几轮时间趋势，光凭一张 `ps` 截图很容易看走眼。

![进程从运行、退出到僵尸回收的生命周期，以及孤儿进程重新托管和 D 状态的边界](./images/process-memory/process-lifecycle.svg)

## 碰到 Z 和 D，为什么 `kill -9` 动不了

### 亲手造一个僵尸进程看看

写几行 Python 就能现场复现：父进程 fork 出子进程后故意睡 20 秒、不调 `wait()`，子进程则立刻退出。脚本只用当前用户权限，等 20 秒一到父进程自己退出，僵尸也会被托管者顺手收走：

```bash title="zombie.py" frame="code"
#!/usr/bin/env python3
import os
import time

child = os.fork()
if child == 0:
    os._exit(42)

print(f"parent={os.getpid()} child={child}", flush=True)
time.sleep(20)
```

第一个终端先跑起来：

```bash title="启动 20 秒僵尸实验" frame="terminal" showLineNumbers=false
python3 zombie.py
```

第二个终端把输出里的两个 PID 填进去看状态：

```bash title="观察父子进程和 /proc 状态" frame="terminal" showLineNumbers=false
ps -o pid,ppid,pgid,sid,stat,cmd -p PARENT_PID,CHILD_PID
grep -E '^(Name|State|Pid|PPid|Threads):' /proc/CHILD_PID/status
readlink "/proc/CHILD_PID/exe" 2>/dev/null || true
```

这时子进程会显示成 `Z` 或 `Z+`，命令栏里带着 `<defunct>`。其实它的地址空间、文件描述符这些运行资源早就还给系统了，内核只是替它留着 PID、PPID 和退出码，等父进程来取结果。顺带一提，`/proc/CHILD_PID/exe` 读不到很正常，毕竟程序本身早就退出了。如果实验是在容器里跑的，父进程退完后僵尸会不会立刻消失，还得看容器 PID 1 有没有写子进程回收逻辑，普通 `sleep`、Shell 或简陋脚本可不会替你收尸。

明白这点，也就懂了为什么对着僵尸狂敲 `kill -9` 毫无效果：`kill(2)` 是给进程发信号，可僵尸压根没有还在跑的用户态代码能响应信号。真想解决，得找父进程算账：让父进程在合适的地方调 `waitpid()`，或者在收到 `SIGCHLD` 后循环把退出子进程全收完。[^wait]

不想干等 20 秒的话，直接给父进程发个 `SIGTERM`。父进程一退，孤儿僵尸过继给托管者，立马就被回收干净了：

```bash title="结束父进程，让托管者接手回收" frame="terminal" showLineNumbers=false
kill -TERM PARENT_PID
sleep 1
ps -o pid,ppid,stat,cmd -p CHILD_PID || true
```

线上碰到僵尸进程，光数有几个 `Z` 用处不大，顺着 `PPID` 揪出共同的父进程才是正事：看看它是不是一直在猛起子进程却忘了 `wait()`，或者该交由 service manager 接管回收。僵尸堆多了真正麻烦的是耗光 PID 表项，至于内存，它们早就释放得差不多了，不会替你吃掉几 GB。

### D 状态：卡在内核 I/O 路径里出不来

不少人习惯把 `D` 顺口叫成「磁盘进程」，其实它准确的意思是不可中断睡眠：task 正卡在某条内核 I/O 等待路径上，常见于本地块设备、NFS、FUSE 或者驱动，具体卡在哪得看内核栈和底层设备。

```bash title="发现 D 状态时先取证，不要先反复 kill -9" frame="terminal" showLineNumbers=false
ps -eo pid,ppid,stat,wchan:32,comm,args --sort=stat | awk '$3 ~ /^D/ {print}'
cat /proc/PID/stack 2>/dev/null || true
cat /proc/PID/wchan 2>/dev/null || true
ps -o pid,stat,etime,comm,args -p PID
```

`wchan` 会告诉你进程停在哪个内核等待点符号上；权限和内核配置允许时，`/proc/PID/stack` 还能直接吐出内核调用栈（不同发行版、内核和安全策略可能会隐藏这项信息）。单凭 `wchan` 这一行还拼不出完整因果链，得把 `dmesg -T`、存储设备状态、NFS/FUSE 服务和底层 I/O 报错一起翻出来看。

这也是 `kill -9` 拿 `D` 状态没办法的原因：`SIGKILL` 变不出一次「已经完成的 I/O」。信号得等进程退回可处理信号的路径后才会生效；要是底层设备或远端文件系统彻底失联，进程就只能一直悬在那儿。碰到这种情况，稳妥的做法是先把堆栈和内核日志存下来，顺藤摸瓜去查不可达的设备或服务，再评估要不要处理挂载、切节点或重启主机。千万别为了消掉 `ps` 里的那一行，上来就硬重启生产机。

## 发信号：先让程序自己收尾，最后再拉闸

### 先用 `SIGTERM` 给程序一个收尾机会

别被 `kill` 这个名字带偏了，它默认发的是 `SIGTERM`，更像客气地递个话让程序准备下班。进程可以捕获 `SIGTERM`，停掉新请求、把手头正在处理的请求跑完、关连接、写检查点，再体面退出。其他几个常见信号各有分工：`SIGINT` 通常来自终端里的 `Ctrl+C`；`SIGHUP` 原本表示终端挂断，现在很多服务端拿它触发重载配置；`SIGUSR1` 和 `SIGUSR2` 没有统一业务含义，留给应用自己定义。唯独 `SIGKILL` 没得商量，既不能被捕获，也不能被阻塞或忽略，发出去就是内核直接把进程掐掉。[^signals]

写个小脚本跑一遍，差别一眼就能看出来：

```bash title="signal-demo.py" frame="code"
#!/usr/bin/env python3
import os
import signal
import time

stopping = False

def request_stop(signum, _frame):
    global stopping
    print(f"received {signal.Signals(signum).name}", flush=True)
    stopping = True

def reload_config(signum, _frame):
    print(f"received {signal.Signals(signum).name}: reload marker", flush=True)

signal.signal(signal.SIGTERM, request_stop)
signal.signal(signal.SIGINT, request_stop)
signal.signal(signal.SIGHUP, reload_config)
print(f"pid={os.getpid()}", flush=True)

while not stopping:
    time.sleep(0.5)

print("draining requests and closing resources", flush=True)
time.sleep(1)
print("exited cleanly", flush=True)
```

```bash title="分别测试 HUP、TERM 和 KILL" frame="terminal" showLineNumbers=false
python3 signal-demo.py
```

另开一个终端，先发 `HUP` 再发 `TERM`：

```bash title="发送可捕获信号和不可捕获信号" frame="terminal" showLineNumbers=false
kill -HUP PID
sleep 1
kill -TERM PID
```

终端里会依次蹦出 reload 标记、`received SIGTERM`、清理提示，最后干干净净打印出 `exited cleanly`。要是把第二条换成 `kill -KILL PID`，进程当场没命，Python 里的清理代码一行都不会跑，`exited cleanly` 自然也看不见。平时停服务都是先给 `SIGTERM` 留退路，只有确认进程彻底无响应、不可能完成优雅停机，或者继续跑下去会扩大损害时，才动用 `SIGKILL` 兜底。[^kill]

### 多线程下，怎么看线程和信号？

Linux 里每条线程都有独立的 TID，不过同一进程里的线程共享地址空间、打开文件和绝大部分进程资源。用 `ps -eLf` 可以把线程全展开看：里面的 `LWP`（也就是 `TID`）是单条线程 ID，`NLWP` 是线程总数，`TGID` 则对应整个线程组的主 PID。

```bash title="观察一个多线程 Python 进程" frame="terminal" showLineNumbers=false
python3 -c 'import threading,time; [threading.Thread(target=time.sleep,args=(30,),daemon=True).start() for _ in range(3)]; time.sleep(30)' &
pid=$!
ps -eLf -p "$pid"
grep -E '^(Name|Tgid|Pid|PPid|Threads|SigPnd|ShdPnd):' "/proc/$pid/status"
for tid in /proc/"$pid"/task/*; do
    printf '%s ' "${tid##*/}"
    grep '^State:' "$tid/status"
done
kill -TERM "$pid"
```

想钻到单条线程里看细节，直接进 `/proc/PID/task/TID/` 就行；外层的 `/proc/PID/status` 给的是主线程视角，同时汇总了 `Threads` 数量、信号集合和内存字段。发给整个进程的 `SIGTERM`，内核会挑一条没屏蔽该信号的线程投递过去；真要精准打给某条线程，得在应用代码里走线程信号 API，别在命令行里对着 TID 随便 `kill`。[^signals]

放到后端服务里，优雅停机得靠托管者和应用框架打配合：托管者先发 `SIGTERM`，应用停接新请求并在超时内退出，真超时了再由托管者补 `SIGKILL`。下一篇聊 `systemd` 时，你会看到它怎么把 `TimeoutStopSec`、重启策略和服务 cgroup 串进同一套控制流程里。

## 拆开内存数字：VSZ、RSS、PSS 各自算什么账

![虚拟地址空间经页表映射到物理页和 Page Cache，并标出缺页异常、RSS、PSS 与 VSZ 的关系](./images/process-memory/virtual-memory.svg)

### `VSZ` 是画出来的地盘，物理占用看 `RSS` 和 `PSS`

进程自己看到的其实是一整块虚拟地址空间，代码段、共享库、heap、stack 和 `mmap()` 映射全摆在里头。只有当某块虚拟页真被访问到时，页表才会把它落到物理页框、文件页或者 Swap 上。也就是说，进程完全可以先「圈」一大片虚拟地址范围，底下根本未必分出了同等大小的物理内存。

```bash title="从 ps 和 /proc 读取同一个进程的内存字段" frame="terminal" showLineNumbers=false
pid=$$
ps -o pid,stat,vsz,rss,%mem,cmd -p "$pid"
grep -E '^(VmSize|VmRSS|RssAnon|RssFile|RssShmem|VmSwap|Threads):' \
    "/proc/$pid/status"
head -n 12 "/proc/$pid/maps"
```

这四个指标经常并排出现，各自量的是不同口径：

| 指标 | 它大致在量什么 | 看它时容易忽略的地方 |
|---|---|---|
| `VSZ` / `VmSize` | 进程映射了多大的虚拟地址范围 | 里面可能大半还没落到物理 RAM |
| `RSS` / `VmRSS` | 当前实际驻留在 RAM 里的页总量 | 共享库和共享页会被多个进程重复算账 |
| `PSS` | 把共享页按比例分摊后的驻留量 | 只反映当下占用，看不出接下来还会申请多少页 |
| `VmSwap` | 该进程有多少匿名页被换出到了 Swap | 文件页不算在 Swap 里，它覆盖不了全部内存压力 |

平时快速瞄一眼看 `/proc/PID/status` 就够了；想把所有映射的 `Rss`、`Pss`、匿名页和 Swap 汇总起来，直接读 `/proc/PID/smaps_rollup` 最省事。只是生产机上读 `smaps` 往往受 ptrace 权限和 `CAP_PERFMON` 限制，普通用户不一定能看遍所有进程。[^smaps]

```bash title="用 PSS 估计共享页后的实际分摊" frame="terminal" showLineNumbers=false
grep -E '^(Rss|Pss|Private|Shared|Anonymous|Swap):' \
    "/proc/$pid/smaps_rollup" 2>/dev/null || true
```

### Page Cache 占得满，其实是内核在替你加速

程序调 `read()` 读文件时，内核会顺手把文件页留在 Page Cache 里，下次再读直接命中内存，省得跑磁盘。这部分干净缓存页在内存吃紧时随时能回收；如果里面有改过还没落盘的脏页，内核会先写回磁盘再安全释放。真正值得紧盯的是匿名页：它们身后没有磁盘文件可以重读，内存吃紧时只能靠 Swap 扛着，所以排障时匿名内存一路上涨远比干净文件缓存更值得优先查。

```bash title="观察文件读取前后的页缓存变化" frame="terminal" showLineNumbers=false
free -h
grep -E '^(MemAvailable|Cached|Buffers|Dirty|Writeback|SwapFree):' /proc/meminfo
dd if=/dev/zero of=cache-sample.bin bs=1M count=256 status=progress
sync
dd if=cache-sample.bin of=/dev/null bs=1M status=progress
free -h
grep -E '^(MemAvailable|Cached|Buffers|Dirty|Writeback|SwapFree):' /proc/meminfo
rm -- cache-sample.bin
```

`free` 的数字全是从 `/proc/meminfo` 读出来算的：其中 `used` 其实是 `total - available`，并不是内核单独维护的计数器；`buff/cache` 是 buffers 和 cache 加在一起的总和；而 `available` 则是内核估算在不触发换出的前提下，还能腾给新程序用的内存。判断机器还剩多少余量，盯 `available` 比盯 `free` 靠谱得多。[^free]

跑完上面那轮 256 MiB 顺序读写，`Cached` 往往会往上蹿一截，这只是内核把刚读过的文件顺手缓存起来了，并不意味着程序把这 256 MiB 死死攥在手里。另外，容器内存上限、宿主机 Page Cache、文件系统和机器里原本就有的缓存都会影响具体数字，做实验时比对同一环境前后的趋势就行，不用苛求每次输出一模一样。

## 内存吃紧：回收、Swap 和 OOM

![free -h 的指标经过回收和内存压力，最终进入 OOM Killer 候选与内核日志](./images/process-memory/memory-oom.svg)

### `available` 往下掉时，先查哪几处

```bash title="60 秒内确认内存压力来源" frame="terminal" showLineNumbers=false
free -h
cat /proc/meminfo | sed -n '1,28p'
cat /proc/pressure/memory 2>/dev/null || true
swapon --show
ps -eo pid,ppid,stat,rss,vsz,oom_score,oom_score_adj,comm,args \
    --sort=-rss | sed -n '1,16p'
```

先确认 `available` 是不是在一路走低，再顺手扫一眼 `SwapFree`、`Dirty`/`Writeback` 和 `/proc/pressure/memory` 里的 PSI 指标。Swap 有占用说明部分匿名页可能被换出了，光看到 Swap 用了点空间倒不用慌；真正该拉响警报的时候，是 I/O、major fault 和 PSI 一起往上飙，那说明内存回收已经在拖慢响应时间了。

最后那条 `ps` 里带出了 `oom_score` 和 `oom_score_adj`：前者是内核给每个进程打的候选分，后者是管理员或服务管理器能设的调整值。把 `oom_score_adj` 设成 `-1000` 确实能保护进程躲过 OOM Killer，可这凭空变不出内存，机器整体该不够还是不够。普通服务千万别图省事随手把自己设成不可杀，否则真到内存见底时，OOM Killer 只好转头去挑别的进程开刀。[^oom]

### 在限了内存的容器里现场触发一次 OOM

千万别在开发机上硬把宿主机内存打爆来做实验，拿 Docker 的 cgroup 划个 96 MiB 的一次性容器安全得多：

```bash title="oom-demo.py" frame="code"
import time

blocks = []
for index in range(256):
    blocks.append(bytearray(1024 * 1024))
    blocks[-1][0] = index % 256
    time.sleep(0.02)
```

```bash title="在 96 MiB cgroup 限制内触发 OOM" frame="terminal" showLineNumbers=false
docker run --rm --name linux-oom-demo --memory=96m \
    -v "$PWD/oom-demo.py:/tmp/oom-demo.py:ro" \
    python:3.13-slim-bookworm python /tmp/oom-demo.py
printf 'exit=%s\n' "$?"
docker inspect linux-oom-demo --format '{{.State.OOMKilled}}' 2>/dev/null || true
```

跑完后容器通常会以 `137` 退出，说明进程最后挨了一记 `SIGKILL`；在 `--rm` 把容器删掉之前，Docker 也可能记录下 `OOMKilled=true`。想留着现场慢慢看状态，把 `--rm` 去掉再跑一遍，失败后查这几条：

```bash title="保留容器后查看 OOM 状态和日志" frame="terminal" showLineNumbers=false
docker inspect linux-oom-demo \
    --format 'exit={{.State.ExitCode}} oom={{.State.OOMKilled}} error={{.State.Error}}'
docker logs linux-oom-demo
docker rm linux-oom-demo
```

要注意，这次触发的只是 cgroup 内部的 OOM，并不意味着宿主机也发生了全局 OOM。cgroup v2 会把超限影响锁在组内，内核不会为了组内超限跑到组外乱杀其他任务。如果是独立的 Ubuntu Server，跑完还能在宿主机上用 `journalctl -k -b` 或 `dmesg -T` 翻到内核记录；进到容器里面通常是没权限看宿主内核日志的。[^cgroup]

### 线上真 OOM 了，按什么顺序取证

```bash title="定位最近一次内核 OOM 记录" frame="terminal" showLineNumbers=false
journalctl -k -b --grep='Out of memory|Killed process|oom-kill' --no-pager
dmesg -T | grep -Ei 'out of memory|killed process|oom-kill' || true
grep -E '^(oom_score|oom_score_adj):' /proc/PID/status 2>/dev/null || true
cat /proc/PID/oom_score /proc/PID/oom_score_adj 2>/dev/null || true
```

内核打出来的 OOM 日志里，通常会写清触发范围、被杀掉的 task 以及当时的部分内存统计。不过拿到日志别急着下结论，被杀的那个 PID 未必就是泄漏源：它可能只是当时最容易腾出内存的候选，而真正一路涨内存的进程说不定早就退出了。真要定因，还得把应用监控指标、RSS/PSS 的时间序列、cgroup `memory.events` 以及最近的发布变更串起来回溯。

## 遇上卡死、杀不掉、内存高，按这个顺序摸排

真到线上撞上这类告警，一着急容易乱了阵脚，按下面这六步把现场证据攒齐再动手：

1. 先认准目标进程：用 `pgrep -af` 或服务管理器拿到确切 PID，别靠命令行片段瞎猜。
2. 摸清上下游关系：跑一趟 `ps -o pid,ppid,pgid,sid,tgid,stat,wchan,etime,cmd`，看清共同的父进程、进程组和会话。
3. 对着状态找病因：`Z` 顺着 `PPID` 追父进程有没有 `wait()`；`D` 查 `wchan`、`/proc/PID/stack`、存储设备和内核日志；`T` 去查是被谁暂停了。
4. 发信号先礼后兵：先送 `SIGTERM` 等它排空自退，实在没辙再上 `SIGKILL`。批量操作前务必核对 PID、所属用户和进程组，负数 PID 会打到整个进程组，手滑容易误杀一片。
5. 查内存看全套指标：结合 `available`、Swap、PSI、RSS/PSS、`oom_score_adj` 和 cgroup 限制一起判断，别光瞄一眼 `VSZ` 或 `buff/cache` 就急着喊泄漏。
6. 留好现场再动作：把敲过的命令、时间点、PID、内核日志和退出码记下来，再拍板是要重启、修父进程回收，还是调内存上限。

## 小结与下一篇

说到底，线上查进程和内存，最怕拿着一个 `kill -9` 或单个数字瞎套。看进程先摸清父子关系和真实状态，停服务先给 `SIGTERM` 留收尾余地，看内存把虚拟地址、物理驻留、页缓存和系统压力拆开算。把这几张底牌摸清了，再撞上 `<defunct>`、`D` 状态或 OOM 告警，心里就不会发慌。

不过光靠手工敲 `ps`、发信号、盯内存上限，机器和服务一多肯定管不过来。下一篇《systemd 实战与原理》就把这些活正式交给服务管理器：让 systemd 替你追踪整棵进程树、定好 `SIGTERM` 后等多久再兜底的规矩、限制服务的 CPU、内存和 task 数量，顺带聊聊 cgroup v2 为什么比老派的 PID 文件靠谱得多。

[^proc-status]: Linux [`proc_pid_status(5)`](https://man7.org/linux/man-pages/man5/proc_pid_status.5.html)，见 `State`、`VmSize`、`VmRSS`、`Threads` 和上下文切换字段。
[^wait]: Linux [`wait(2)`](https://man7.org/linux/man-pages/man2/wait.2.html) 与 [`waitpid(2)`](https://man7.org/linux/man-pages/man2/waitpid.2.html)，见父进程取得子进程退出状态和回收 zombie。
[^signals]: Linux [`signal(7)`](https://man7.org/linux/man-pages/man7/signal.7.html)，见信号默认动作、`SIGTERM`、`SIGKILL`、`SIGCHLD`、进程定向与线程定向信号。
[^kill]: Linux [`kill(1)`](https://man7.org/linux/man-pages/man1/kill.1.html)，见默认发送 `SIGTERM`、负数 PID 选择进程组以及 `SIGKILL` 的调用形式。
[^smaps]: Linux [`proc_pid_smaps(5)`](https://man7.org/linux/man-pages/man5/proc_pid_smaps.5.html)，见 `Rss`、`Pss`、共享页分摊和访问权限。
[^free]: Linux [`free(1)`](https://man7.org/linux/man-pages/man1/free.1.html) 与内核 [`/proc` 文档](https://docs.kernel.org/filesystems/proc.html)，见 `used`、`buff/cache`、`available`、`MemAvailable`、`Dirty` 和 `Writeback`。
[^oom]: Linux [`proc_pid_oom_score_adj(5)`](https://man7.org/linux/man-pages/man5/proc_pid_oom_adj.5.html)，见 OOM badness 调整范围和 `-1000` 的保护语义。
[^cgroup]: Linux Kernel [`Control Group v2`](https://docs.kernel.org/admin-guide/cgroup-v2.html)，见 cgroup 内 OOM 的作用范围和 `oom_score_adj` 保护。
