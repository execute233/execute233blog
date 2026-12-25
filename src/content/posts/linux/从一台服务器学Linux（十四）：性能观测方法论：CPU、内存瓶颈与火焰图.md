---
title: "从一台服务器学Linux（十四）：性能观测方法论：CPU、内存瓶颈与火焰图"
published: 2026-12-19
section: learning
description: "从 60 秒体检开始，区分 CPU、内存回收、不可中断等待和阻塞 I/O，再用 strace、perf 与火焰图追到具体进程和热点函数。"
tags: [Linux, Ubuntu, 性能, CPU, 内存, perf]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 14
  title: "性能观测方法论：CPU、内存瓶颈与火焰图"
---

## 机器慢了，别急着加配置

线上机器一变慢，经常会撞上挺拧巴的情况：`uptime` 里的 Load Average 已经飙得老高，CPU 利用率却看着挺闲；反过来也有 CPU 跑得很满，细查才发现时间全耗在内存回收、等磁盘，或者某个进程在疯狂发系统调用。光盯一个百分比，根本看不出「到底是谁在等什么」。

查性能问题，从外往里收拢最省弯路：先确认整机有没有资源压力，再分清压力落在 CPU、内存还是 I/O 上，接着把扛压力的进程揪出来，搞明白它是在等系统调用，还是在用户态函数里烧 CPU，最后拿采样结果和用户侧感受到的延迟对一对，看能不能解释得通。

第一层摸排直接套 USE 方法就行，每个资源扫三件事：

- Utilization（利用率）：资源有多忙，比如 CPU 跑了多少时间、内存占了多少；
- Saturation（饱和度）：任务有没有开始排队，比如运行队列拉长、内存回收卡住、I/O 堆积；
- Errors（错误）：底层有没有报错，比如 OOM、页分配失败、系统调用出错。

按这个路子先把大盘摸清，比一上来就挂个重型 profiler 稳得多。没上下文的时候，就算捞出一个热点函数，也未必真是拖慢用户请求的元凶。

## 60 秒摸底：先看大盘，再盯单点

### 先跑一轮轻量命令

手头没有监控面板时，下面这组命令拿来摸现场特别顺手。注意 `vmstat`、`mpstat`、`pidstat` 的采样段和最后一行都是窗口内的均值，看个趋势就行，别拿一次快照当成长期结论。[^vmstat][^mpstat][^pidstat]

```bash
uptime
dmesg -T | tail -n 40
vmstat 1 5
mpstat -P ALL 1 5
pidstat -u -r -d -w 1 5
free -m
```

想留底的话，直接打包写进临时文件，免得从终端来回复制把时间顺序弄乱：

```bash
{
    date --iso-8601=seconds
    uptime
    vmstat 1 5
    mpstat -P ALL 1 5
    pidstat -u -r -d -w 1 5
    free -m
} | tee "/tmp/perf-check-$(date +%s).log"
```

这六条命令各有侧重，合在一起刚好能把大方向定下来：

| 命令 | 先看什么 | 用来缩小哪类范围 |
| --- | --- | --- |
| `uptime` | 1、5、15 分钟 Load Average | 压力是突然冒出来的，还是已经持续了一阵 |
| `dmesg -T` | OOM、页分配失败、驱动或 I/O 错误 | 底层内核有没有直接报错 |
| `vmstat 1 5` | `r`、`b`、`si`、`so`、`bi`、`bo`、`cs`、`us`、`sy`、`wa`、`st` | 运行队列、阻塞、换入换出、CPU 等待 |
| `mpstat -P ALL 1 5` | 每个 CPU 的 `usr`、`sys`、`iowait`、`steal` | 是单核打满，还是被宿主机抢了时间片 |
| `pidstat ... 1 5` | 进程级 CPU、缺页、I/O、上下文切换 | 到底哪个进程在扛压力 |
| `free -m` | `available`、Swap 使用量 | 内存是不是真紧张，别只盯 `free` |

顺手提一嘴 `free -m`：Linux 会把空闲内存拿去做页缓存，所以 `free` 看着很小往往完全正常，别一眼就觉得机器缺内存。判断内存紧不紧，优先看 `available`、Swap 动向、回收活动、PSI 和 OOM 日志。

### 采样窗口要踩在故障点上

跑命令前得留意窗口大小。`vmstat 1 5` 总共只看 5 秒：如果故障每 2 分钟才抽风一次，这 5 秒多半就直接错过了；要是毛刺只持续 100 ms，1 秒采一次又会把尖峰抹平。生产上最好先在监控里圈出出事的时间段，再对着同一窗口去采。

另外，别把 `dmesg -T` 当普通性能指标看，它是用来翻「案发现场」的，比如 OOM killer 杀进程、文件系统报错、块设备超时、驱动异常。要是内核日志里已经明晃晃报了错或杀了进程，先把这些硬伤处理掉，再回头聊 CPU 百分比。

![USE 方法与 60 秒体检命令的对应关系](./images/perf-cpu-mem/use-checklist.svg)

## CPU 看着忙，未必真是 CPU 瓶颈

### 拆开看 `vmstat` 的 CPU 时间

`vmstat` 最右边的 CPU 区域一般有五个字段：[^proc-stat]

- `us`：用户态代码花掉的 CPU 时间；
- `sy`：内核态代码花掉的 CPU 时间；
- `id`：纯空闲时间；
- `wa`：CPU 闲着等 I/O 完成的时间；
- `st`：虚拟化环境里被宿主机「偷」走的时间。

除了这几个，看 CPU 时间细分时还会碰到 `hi`（硬件中断）和 `si`（软件中断）。网络包量暴涨、软中断处理不过来，或者某个设备出岔子时，`si` 经常会明显抬头。至于 `st`，只在虚拟机这类跑在 hypervisor 之上的环境里有意义，物理机一般看不到同样的表现。

看到 `wa` 升高，先别急着给磁盘判死刑。它只说明 CPU 注意到有任务在干等 I/O，背后可能是本地盘、网络文件系统、块设备队列，也可能是其他内核 I/O 路径。到底卡在谁身上，得拿 `pidstat -d`、`iostat` 以及文件系统和存储侧的指标往下追。

### 揪出单核热点：`mpstat -P ALL`

整机平均 CPU 只有 25%，在 4 核机器上可能意味着其中一个核已经顶到快 100%，另外三个核在旁边围观。单线程程序、IRQ 亲和性、CPU 绑定或者锁竞争，都很容易跑出这种偏科曲线。敲一下：

```bash
mpstat -P ALL 1 5
```

把每个核心的 `usr`、`sys`、`iowait`、`soft`、`steal` 横着比一遍。要是压力全压在一个核上，先查进程是不是被绑核了，再看线程级采样，别上来就把整机核数翻倍，单线程热点加再多核也吃不满。

### 上下文切换高，得结合进程看

`vmstat` 里的 `cs` 是整机每秒的上下文切换次数。真要分清是「自己让出来的」还是「被硬抢走的」，得看 `pidstat -w`：

- `cswch/s`：自愿上下文切换，比如进程自己在等锁、等 I/O，或者主动调用调度接口让出 CPU；
- `nvcswch/s`：非自愿上下文切换，通常是时间片耗尽，或者被更高优先级的任务直接抢占。

线程开太多、锁竞争激烈、短任务过密或者高频 I/O，都会把切换次数顶上去。但它顶多算个症状，本身给不出根因，得跟 CPU 利用率、线程数、系统调用和请求延迟放在一起读。

## Load 飙高但 CPU 闲着，任务卡哪儿了

Linux 算 Load Average 时，不只是把正在跑和排着队等 CPU 的任务算进去，连卡在不可中断睡眠（`D` 状态）里的任务也一并算进去了。所以当一批进程卡在 `D` 状态等块设备、网络文件系统或内核 I/O 路径时，Load Average 会一路往上蹿，可 CPU 利用率看起来却还挺宽松。

内核导出的原始数据可以直接看：[^proc-loadavg]

```bash
cat /proc/loadavg
```

前三个数是 1、5、15 分钟平均值，后面跟着当前可运行任务数、总任务数以及最近分配的 PID。因为 Load 把「等 CPU」和「不可中断等待」揉在了一起，拿它去比 CPU 核数最多只能说明「有任务没顺利往下推」，单凭这几个数分不清到底是 CPU、磁盘还是网络文件系统出了状况。

遇到「Load 很高、CPU 却不忙」的现场，直接上这三条：

```bash
vmstat 1 5
ps -eo state,pid,ppid,comm,wchan:32 --sort=state | head -n 40
pidstat -d -w 1 5
```

看输出很好分流：要是 `vmstat` 的 `b` 往上涨、`ps` 里冒出一堆 `D` 状态进程，而且 `pidstat -d` 能看到明显读写，顺着 I/O 路径查准没错；如果反过来是 `r` 一直高于 CPU 核数，那就回头盯 CPU 运行队列。

![Load Average、CPU 状态和 PSI 的关系](./images/perf-cpu-mem/load-psi.svg)

## 用 PSI 看清任务到底有没有被卡住

利用率和 Load 都是侧面指标，Linux 提供的 Pressure Stall Information（PSI）更直白，直接统计任务因为等资源卡住了多久：[^psi]

```bash
for resource in cpu memory io; do
    echo "[$resource]"
    cat "/proc/pressure/$resource"
done
```

输出里常见 `some` 这一行，带着 `avg10`、`avg60`、`avg300` 和 `total` 四个字段。前三个分别是最近 10 秒、60 秒、300 秒内平均停顿的时间占比，`total` 则是开机以来累计卡掉的时间，单位是微秒。

`some` 的意思是「至少有一个非空闲任务在等这个资源」。内存和 I/O 通常还多出一行 `full`，代表所有非空闲任务同一时间全都卡住了，整个业务推进彻底停摆。至于 CPU，整机层面主要看 `some`，别把 `full` 的语义硬套到所有资源上。

把 PSI 和利用率搭着看，定位会清楚很多：

- CPU 利用率高，CPU `some` 也高：任务确实在 CPU 队列里挤着等；
- CPU 利用率不高，内存 `some` 或 `full` 抬头：多半撞上了直接回收、缺页、Swap 或内存分配阻塞；
- CPU 利用率不高，I/O `some` 抬头：任务在干等 I/O，跟 CPU 算力没关系；
- Load Average 涨了，但 PSI 几乎没动静：回头核对一下采样窗口、任务状态和具体的资源路径。

不过 PSI 归根结底还是整机维度的汇总数，能帮你确认「压力确实拖慢了任务推进」，却指不出是哪个进程惹的祸。确认卡顿真实存在之后，就该切到 `pidstat`、`perf` 或存储工具去找责任人了。

## 顺藤摸瓜：从整机落到具体进程

### 先用 `pidstat` 锁定进程

CPU、内存、I/O 和上下文切换，一条 `pidstat` 就能扫全：

```bash
pidstat -u -r -d -w 1 10
```

重点盯这几列：

- `%CPU`：进程在采样窗口里的 CPU 占用；
- `minflt/s`：次缺页速率，不用读磁盘就能补上；
- `majflt/s`：主缺页速率，得从存储把页面读进内存；
- `kB_rd/s`、`kB_wr/s`：进程级别的读写速率；
- `cswch/s`、`nvcswch/s`：自愿和非自愿上下文切换速率。

这里容易踩一个小坑：`minflt/s` 高未必跟磁盘 I/O 沾边。匿名内存首次写入、写时复制共享页这类纯内存操作都会触发次缺页。真正要警惕的是 `majflt/s`，把它跟存储延迟、`wa`、Swap 以及进程响应时间串在一起看，才有参考价值。

### 用 `strace` 盯系统调用

怀疑某个进程卡在系统调用上了，可以短时间挂上去抓一把现场：

```bash
sudo strace -f -ttT -p <PID> -o /tmp/trace.log
```

`-f` 会把线程和子进程一起追上，`-tt` 打印微秒级时间戳，`-T` 把每次调用的耗时标在行尾。不想看满屏噪音的话，直接按调用类别过滤，比如只看网络、文件或进程相关调用：

```bash
sudo strace -f -ttT \
    -e trace=network,file,process \
    -p <PID> -o /tmp/trace.log
```

翻日志时抓住三个问题就行：哪种系统调用把时间全吃掉了；返回值里有没有 `-1` 以及具体的 `errno`；等待是不是全堆在某一个下游动作上，比如 `poll()`、`futex()`、`read()` 或 `connect()`。

`strace` 底层靠 `ptrace` 在每次系统调用进出时把进程拦停一把，查调用行为和报错非常直观，但代价也摆在那儿。[^strace] 千万别拿它当长期 profiler 用，更别对高流量生产进程无边界地挂个全量 `-f`。想查 CPU 热点直接上 `perf`；真要查系统调用等待，先把目标 PID、调用类型和抓包时长圈死，顺手把停掉它的命令备在手边：

```bash
sudo pkill -INT -f 'strace.*<PID>'
```

### 用 `perf` 找 CPU 热点

跟 `strace` 逐次拦截不同，`perf` 走的是定时器或硬件 PMU 定期采样，开销轻得多，专门用来看 CPU 时间到底烧在哪儿。[^perf] 现场快速瞄一眼热点可以直接跑：

```bash
sudo perf top -p <PID>
```

想录一段可复现的负载慢慢分析，就用 `perf record`：

```bash
sudo perf record -F 99 -g -p <PID> -- sleep 30
sudo perf report --stdio
```

手头有压测程序的话，也可以直接拉起来一起采：

```bash
sudo perf record -F 99 -g -- ./server-benchmark
sudo perf report --stdio
```

`-g` 用来采调用栈，`-F 99` 控制采样频率。频率调高，时间分辨率会更细，开销和生成的采样文件也会跟着变大。

实际用 `perf` 时经常会撞上观测条件受限的问题：`perf_event_paranoid` 限制、容器权限不足，或者二进制没带调试符号、共享库被裁剪、碰上 JIT 代码，都可能导致采样直接失败，或者报告里冒出一大片 `[unknown]`。遇到空报告或残缺的调用栈，先记下权限和符号环境缺口，别顺手忽略 `[unknown]`，更别在缺符号的栈上硬猜，或者把采不到数据当成「没有热点」。

![strace 的系统调用拦截、perf 的采样与火焰图](./images/perf-cpu-mem/trace-perf-flame.svg)

## 火焰图：把调用栈摊开看占比

调用栈浅的时候 `perf report` 在终端里就够看了，可一旦套了十几层，还是火焰图一眼能看出大头在哪儿：

```bash
sudo perf script > /tmp/perf.script
git clone --depth 1 https://github.com/brendangregg/FlameGraph.git /tmp/FlameGraph
/tmp/FlameGraph/stackcollapse-perf.pl /tmp/perf.script > /tmp/perf.folded
/tmp/FlameGraph/flamegraph.pl /tmp/perf.folded > /tmp/perf.svg
```

看火焰图最关键的一点：横轴是采样次数按调用栈叠出来的宽度，不是时间线。[^flamegraph] 框越宽，说明这个函数连同它下面的调用路径被采到的次数越多；纵向越高，调用栈越深。要是拿两张火焰图做优化前后对比，负载、采样时长和符号解析条件必须保持一致。

另外，看见图里最宽的那个框，先别急着动手改代码。占比高只说明它在采样里出镜率高，很多时候只是正常的序列化、加密、JSON 解析或内核 I/O 路径。动代码前先确认两件事：它确实落在慢请求路径上，而且跟用户侧的延迟、吞吐或错误率能对应起来；改完之后，再跑一遍同负载复测验证效果。

## 动手试一遍：在测试机上造点压力

下面这几个实验务必放在测试机或隔离容器里跑，千万别对着生产服务施压。先装好工具：

```bash
sudo apt-get update
sudo apt-get install -y sysstat stress-ng linux-tools-common
```

有些发行版会把 `perf` 拆到跟当前内核版本对应的 `linux-tools-$(uname -r)` 包里。敲 `perf` 提示找不到时，按发行版的包名把对应版本补装上就行，别误以为是内核不支持性能数据。

### 压一把 CPU

开一个终端盯着指标：

```bash
vmstat 1 10
pidstat -u -w 1 10
cat /proc/pressure/cpu
```

另一个终端给机器来 10 秒 CPU 压力：

```bash
stress-ng --cpu 2 --timeout 10s --metrics-brief
```

顺着看过去，运行队列 `r`、进程 `%CPU` 和 CPU PSI 的 `some` 都会往上走。具体涨到多少取决于机器核数、容器配额和同机其他负载，看清变化方向就行，没必要死卡某个固定数值。

### 压一把内存

动手前先看一眼测试机有没有足够的可回收空间，再开压：

```bash
free -m
stress-ng --vm 1 --vm-bytes 70% --vm-keep --timeout 10s --metrics-brief
```

同时在另一个终端观察：

```bash
vmstat 1 10
pidstat -r -d 1 10
for resource in memory io; do
    echo "[$resource]"
    cat "/proc/pressure/$resource"
done
```

重点对比 `free -m` 的 `available`、`vmstat` 的 `si/so`、进程缺页和内存 PSI。如果测试机本身没开 Swap、内存余量充足，或者 cgroup 单独设了上限，跑完可能只看到页面分配，看不出明显换入换出。这也正常，说明这次压测还没逼出 Swap 路径。

### 抓一段 `perf` 采样

跑一个短时、可重复的 CPU 负载，顺手把采样练一遍：

```bash
stress-ng --cpu 1 --timeout 30s &
workload=$!
sudo perf record -F 99 -g -p "$workload" -- sleep 10
wait "$workload"
sudo perf report --stdio
```

要是权限或符号问题导致 `perf record` 报错，先把原文留下来，再顺手查这三项：

```bash
perf --version
sysctl kernel.perf_event_paranoid
ulimit -n
```

整轮实验跑完，试着自己复盘四个问题：压力命令到底撬动了哪几项指标、是哪个进程冒了头、采样里哪条调用路径占比涨上去了、压测一停这些指标有没有回落。这四个问题答得利索，整套定位流程就算跑通了。

## 小结与下一篇

查性能问题说白了就是一套从宽到窄的收口动作：先拿 USE 把利用率、饱和度和错误过一遍，用 `uptime`、`dmesg -T`、`vmstat`、`mpstat`、`pidstat`、`free -m` 做 60 秒摸底；Load 飙高但 CPU 闲着，就去翻 `D` 状态和 I/O 等待；拿 PSI 确认任务是不是真被资源卡住；最后按症结切工具：查「调了啥、报了啥错、等了多久」用限流限时的 `strace`，查「CPU 时间全烧在哪些调用栈上」用 `perf` 和火焰图，改完再回到同负载的延迟、吞吐和错误率上验真伪。

这一篇里几次提到 `wa`、`D` 状态和 I/O PSI，但还没往下钻存储层。下一篇《磁盘 I/O 观测与现代 eBPF 工具入门》顺着这条 I/O 线索继续挖，去看块设备、文件系统和内核事件。

[^proc-loadavg]: Linux Kernel [`/proc/loadavg`](https://docs.kernel.org/filesystems/proc.html#proc-loadavg)，见 Load Average 的任务统计和 `/proc/loadavg` 字段。
[^psi]: Linux Kernel [Pressure Stall Information](https://docs.kernel.org/accounting/psi.html)，见 `/proc/pressure/`、`some`、`full`、平均窗口和累计时间。
[^proc-stat]: Linux Kernel [`/proc/stat`](https://docs.kernel.org/filesystems/proc.html#proc-stat)，见 CPU 时间、上下文切换和系统统计。
[^vmstat]: `vmstat(8)` [manual page](https://man7.org/linux/man-pages/man8/vmstat.8.html)，见虚拟内存、进程、I/O 和 CPU 字段。
[^mpstat]: `mpstat(1)` [manual page](https://man7.org/linux/man-pages/man1/mpstat.1.html)，见每 CPU 统计和 `-P ALL`。
[^pidstat]: `pidstat(1)` [manual page](https://man7.org/linux/man-pages/man1/pidstat.1.html)，见 CPU、缺页、I/O 和上下文切换统计。
[^strace]: `strace(1)` [manual page](https://strace.io/)，见基于 `ptrace` 的系统调用追踪与选项。
[^perf]: Linux Kernel [`perf-record(1)`](https://man7.org/linux/man-pages/man1/perf-record.1.html)、[`perf-report(1)`](https://man7.org/linux/man-pages/man1/perf-report.1.html) 和 [`perf-top(1)`](https://man7.org/linux/man-pages/man1/perf-top.1.html)，见采样、调用栈和报告。
[^flamegraph]: Brendan Gregg [Flame Graphs](https://www.brendangregg.com/flamegraphs.html)，见折叠栈和火焰图的横向宽度语义。
