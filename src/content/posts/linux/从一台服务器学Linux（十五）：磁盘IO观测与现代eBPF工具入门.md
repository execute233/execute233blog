---
title: "从一台服务器学Linux（十五）：磁盘 I/O 观测与现代 eBPF 工具入门"
published: 2026-12-21
section: learning
description: "从接口偶发长尾毛刺切入，顺着 Page Cache、O_DIRECT 和 blk-mq 看懂 iostat -xz 指标与 NVMe %util 误区，再用 fio 做对照，上手 Ubuntu 26.04 上的 libbpf-tools、bpfcc-tools 与 bpftrace。"
tags: [Linux, Ubuntu, IO, 存储, eBPF, 性能, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 15
  title: "磁盘 I/O 观测与现代 eBPF 工具入门"
---

## `%util` 已经 100% 了，盘到底饱和没有？

上一篇用 USE 方法、`vmstat` 和 PSI 把问题缩到了 I/O 这一侧：CPU 没跑满，Load Average 却上去了，`wa` 或 I/O PSI 跟着抬头。再往下追，很多人第一反应就是敲 `iostat -xz 1`，盯着最后一列 `%util` 看。要是 `%util` 顶到了 `99%` 或 `100%`，很容易直接下结论：「硬盘被打爆了，得换盘」。

放在老式机械硬盘（HDD）时代，这个判断大多没问题，因为单盘基本串行干活。到了 NVMe SSD 和多队列云盘上，`%util` 飙到 `100%` 只说明「这一秒里，几乎每时每刻至少有 1 个请求在飞」。只要设备并发能力还没用完，吞吐和 IOPS 照样能继续往上涨，延迟也可能依然稳在亚毫秒级。

另一个老麻烦是「瞬时毛刺」：`iostat` 和 `pidstat` 按秒打印均值，碰上隔几分钟跑一次、几十毫秒就结束的短命脚本或偶发 `fsync` 尖峰，按秒一平均，毛刺几乎全被抹平了。这时候就轮到 eBPF 工具上场了。

## 先把 Linux 的存储 I/O 路径看顺

看指标之前，得先知道一次 `read()` 或 `write()` 到底经过哪几层，不然很容易把「写进了内存缓存」误当成「已经落到盘上」。

![Linux 存储 I/O 路径：默认缓冲写、fsync 与 O_DIRECT 分支](./images/perf-io-ebpf/io-stack.svg)

走默认的缓冲 I/O（Buffered I/O）时，应用调 `write()` 只是把数据拷进内核的 Page Cache，把对应页标成 dirty，系统调用就先返回了。至于真正什么时候落盘，那是内核后台回写线程的事。只有应用显式调 `fsync()` 或 `fdatasync()`，才会把脏页和必要元数据强推到底层设备。[^writeback]

数据库（比如 InnoDB、PostgreSQL）经常自己维护缓存池，会给数据文件加上 `O_DIRECT` 标志，绕开 Page Cache 直接构造成 `struct bio` 往下发。用 `O_DIRECT` 有两点得心里有数：

- `O_DIRECT` 一般要求用户态缓冲区地址、文件偏移和长度按块对齐；
- 绕开 Page Cache 不代表掉电就稳了，存储设备自己可能还带着易失性写缓存，还是得配合刷盘语义（比如 `REQ_PREFLUSH` / `REQ_FUA`）。[^writeback]

再往下进了通用块层，现在的 Linux 早就用 `blk-mq`（Multi-Queue Block IO）替代了早年的全局单锁队列：上层 `bio` 合并或封装成 `struct request`，先落到每个 CPU 自己的软件队列里，过一遍 I/O 调度器（常见有 `none`、`mq-deadline`、`kyber`、`bfq`），最后派发给设备的硬件提交队列。[^blk-mq]

```bash title="查看当前块设备使用的 I/O 调度器和队列参数" frame="terminal" showLineNumbers=false
lsblk -d -o NAME,ROTA,SIZE,MODEL
cat /sys/block/nvme0n1/queue/scheduler
cat /sys/block/nvme0n1/queue/nr_requests
```

`ROTA` 为 `0` 通常是 SSD 或 NVMe，`1` 通常是机械盘。NVMe 和高速虚拟盘默认多半挂着 `none`（直接往下发，省得在调度器里白白重排），单盘或混部场景下则常见 `mq-deadline` 或 `bfq`。

## 看懂 `iostat -xz 1`，先别被 `%util` 骗了

`iostat` 在 `sysstat` 包里，平时盯块设备状态敲得最多的就是 `iostat -xz 1`。`-x` 展开扩展指标，`-z` 滤掉当前没动静的设备；刚跑出来的第一屏是开机以来的历史均值，直接略过，看后面每秒新刷出来的数据就行。[^iostat]

```bash title="每秒打印一次有活跃 I/O 的块设备扩展指标" frame="terminal" showLineNumbers=false
iostat -xz 1
```

![iostat -xz 指标在块队列中的位置与 NVMe %util 误区](./images/perf-io-ebpf/iostat-queue.svg)

抓这几列对着看就够用了：

| 列名 | 说的是什么 | 怎么看 |
|---|---|---|
| `r/s`、`w/s` | 每秒完成的读/写请求数（IOPS） | 随机小块场景先盯这两列 |
| `rMB/s`、`wMB/s`（或 `rkB/s`、`wkB/s`） | 每秒读/写吞吐 | 顺序大块读写、备份和日志刷盘先盯这里 |
| `rareq-sz`、`wareq-sz` | 平均单个读/写请求的大小 | 小值多半是随机小 I/O 或高频小提交，大值多半是顺序批量 |
| `r_await`、`w_await` | 读/写平均延迟（毫秒），含排队和设备服务时间 | 判断是不是变慢了，最先看这里 |
| `aqu-sz` | 平均在途请求队列深度（老版本叫 `avgqu-sz`） | 并发堆积程度，NVMe 上比 `%util` 靠谱得多 |
| `%util` | 至少有 1 个请求在飞的时间占比 | 机械盘接近 100% 基本真忙满了；多队列 NVMe 得结合 `aqu-sz`、`await` 和 IOPS 一起判断 |

实战里把 `r_await` 和 `w_await` 拆开看往往更有线索：读延迟正常、单单 `w_await` 飙上去，多半碰上了脏页集中回写、`fsync` 风暴，或者底层写缓存刷盘卡壳；要是读写 `await` 一起抖，就得回头查队列深度 `aqu-sz`、云盘 IOPS/带宽突发额度是不是耗光了，或者盘本身出了毛病。

### 怎么查出是哪个进程在读写盘？

`iostat` 只能指到「哪块盘忙」，看不出是谁在读写。要追到具体进程，接着上 `pidstat -d 1` 或 `iotop-c`：[^iotop]

```bash title="按进程/线程追踪实时磁盘读写" frame="terminal" showLineNumbers=false
pidstat -d 1 5
sudo iotop-c -oPa
```

`iotop-c` 是 C 语言重写的轻量版 `iotop`，在 Ubuntu 仓库里直接能装。`-o` 只显示真正在做 I/O 的任务，`-P` 按进程汇总（不按线程刷屏），`-a` 看采样以来累计读写量，抓那种断断续续写盘的进程特别好用。

## 用 `fio` 跑一组基准对照

想直观感受「顺序 vs 随机」和「缓冲写 vs `O_DIRECT`」差在哪，别拿线上业务盘试，找块独立测试盘或者直接在临时目录建个文件跑 `fio` 就行。[^fio]

:::caution[别把 `fio` 的 `filename=` 指到裸块设备]
`--filename=/dev/vdb` 会直接改写整块设备的数据和分区表。做对照实验时，一律把 `--filename=` 指到自己新建的测试文件（比如 `/tmp/fio-lab/testfile`），跑完直接删掉测试目录。
:::

```bash title="在临时文件里对比顺序大块、随机 4K 和 O_DIRECT 写入" frame="terminal" showLineNumbers=false
mkdir -p /tmp/fio-lab

# 1. 顺序 1M 缓冲写（走 Page Cache）
fio --name=seq-buf --filename=/tmp/fio-lab/seq.bin --size=256M \
    --bs=1M --rw=write --direct=0 --time_based --runtime=10 --group_reporting

# 2. 顺序 1M 直接写（绕过 Page Cache）
fio --name=seq-direct --filename=/tmp/fio-lab/seq.bin --size=256M \
    --bs=1M --rw=write --direct=1 --time_based --runtime=10 --group_reporting

# 3. 随机 4K 直接写 + 队列深度 16（常见压数据库特征）
fio --name=rand-4k --filename=/tmp/fio-lab/rand.bin --size=256M \
    --bs=4k --rw=randwrite --direct=1 --ioengine=libaio --iodepth=16 \
    --time_based --runtime=10 --group_reporting

# 清理测试文件
rm -rf -- /tmp/fio-lab
```

跑这三组的时候，另开个终端盯着 `iostat -xz 1`。具体数字受盘的类型、宿主缓存和容器配额影响很大，不用抠绝对值，主要看三组之间的走势差别：

- 第 1 组走 Page Cache，成绩经常高得离谱，其实是把一大截数据先塞进了内存脏页里；`iostat` 这边的 `wMB/s` 未必跟 `fio` 报的速率对得上，甚至要等后台回写触发才突然冒个尖。
- 第 2 组开了 `--direct=1`，测出来的吞吐更贴近底层设备的顺序写能力，同时能看到 `wareq-sz` 明显拉大。
- 第 3 组是随机 4K 配队列深度 16，吞吐（`wMB/s`）未必好看，但 `w/s`（IOPS）和 `aqu-sz` 会明显抬上去；放在 NVMe 上，你大概率会眼看着 `%util` 早早顶到接近 `100%`，可把 `--iodepth` 再调大，IOPS 照样还能往上走一截。

## 传统工具看不到的时候，eBPF 是怎么干活的

上一篇说过，`strace` 靠 `ptrace` 每次系统调用进出都停下来切到用户态，跑在高流量服务上开销太大。eBPF 走的是另一条路：把一小段受限程序送进内核，就在事件发生的地方原地过滤和聚合，不用每次都把进程拦停。[^ebpf-verifier]

![eBPF 观测工具在 Linux 内核里的校验、JIT、挂载与数据回传流程](./images/perf-io-ebpf/ebpf-arch.svg)

整条流程大致六步：用户态工具通过 `bpf(2)` 把字节码和 Map 定义提交给内核；内核的 Verifier 先把代码扫一遍（防越界、防空指针、禁无限循环），过关后再经 JIT 编译成本机指令，挂到 Tracepoint、`kprobe` 或 `fentry` 上；事件触发时，统计直接写进 BPF Map，单条事件则丢进低开销的 Ring Buffer，等用户态工具按需捞出来。[^ebpf-ringbuf]

### Ubuntu 26.04 LTS 上的 eBPF 工具包怎么选

动手装工具前，先在 Ubuntu 26.04 LTS 上确认一眼内核有没有自带 BTF（BPF Type Format）元数据：[^btf]

```bash title="核对内核 BTF 文件是否存在" frame="terminal" showLineNumbers=false
ls -l /sys/kernel/btf/vmlinux
uname -r
```

标准的 Ubuntu generic 内核默认开了 `CONFIG_DEBUG_INFO_BTF=y`，`/sys/kernel/btf/vmlinux` 现成就在那儿，省得再去折腾调试符号包。要是跑在受限容器或者裁剪过的定制内核里，这个文件可能压根不存在，或者手里缺 `CAP_BPF` / `CAP_PERFMON` 权限，这时 eBPF 工具会直接报错退出——先查环境，别当成「系统没 I/O 问题」。

Ubuntu 上常用的 eBPF 工具包主要有三套，挑的时候留意下命令后缀就行：

| 软件包 | 特点 | 命令例子 | 什么时候优先选它 |
|---|---|---|---|
| `libbpf-tools`（`universe` 源） | 基于 `libbpf` + BTF CO-RE 预编译，轻量，不依赖机上装 Clang/LLVM 或内核头文件 | `biolatency-libbpf`、`execsnoop-libbpf`、`opensnoop-libbpf` | 生产环境临时排障首选，启动快、内存占得少 |
| `bpfcc-tools`（`main` 源） | 经典 BCC 框架，运行前在目标机用 LLVM/Clang 现场编译 | `biolatency-bpfcc`、`execsnoop-bpfcc`、`opensnoop-bpfcc` | 老教程兼容，或当前版本 `libbpf-tools` 没收某个工具 |
| `bpftrace` | 类似 `awk` 的高级追踪语言，适合写几行临时脚本 | `sudo bpftrace -e '...'` | 现成工具覆盖不到，想自定义探针和聚合口径 |

```bash title="按需安装 eBPF 观测工具" frame="terminal" showLineNumbers=false
sudo apt update
sudo apt install -y libbpf-tools bpftrace sysstat iotop-c fio
# 如需经典 BCC 版或检查 BTF，再按需补装：
# sudo apt install -y bpfcc-tools linux-tools-common
```

`bpfcc-tools` 和 `libbpf-tools` 装在同一台机子上也不打架，Ubuntu 给两边分别拼了 `-bpfcc` 和 `-libbpf` 后缀。下面例子统一用 `libbpf-tools`，手里装的是 BCC 版的话，把命令后缀换成 `-bpfcc` 就行。[^bcc-tools]

## 5 个高频 eBPF 工具，直接拿来排障

下面这几个工具都是 Brendan Gregg 在 BCC / `bpftrace` 体系里攒出来的老熟人，排障时直接挂上去就能看，不用改业务代码，也不用重启服务。

### 1. `biolatency`：看块 I/O 延迟分布直方图

`iostat` 的 `r_await` 和 `w_await` 都是平均值，长尾毛刺最容易躲在里面。比方说 99% 的写请求 0.2 ms 就完了，剩下 1% 卡到 80 ms，算出来的均值照样挺好看。想看清真实分布，直接拿 `biolatency` 打对数直方图：

```bash title="每 5 秒输出一次块 I/O 延迟直方图（微秒）" frame="terminal" showLineNumbers=false
sudo biolatency-libbpf 5 3
# 需要按设备分开看时加 -D，看毫秒单位加 -m
sudo biolatency-libbpf -D -m 5 2
```

分布是单峰还是双峰，一眼就能看出来。要是尾巴拖到了几百毫秒甚至上秒，再换 `biosnoop-libbpf` 揪出具体是哪个 PID、读写哪个扇区、多大块在拖后腿：

```bash title="逐条打印块 I/O 请求及延迟" frame="terminal" showLineNumbers=false
sudo biosnoop-libbpf
```

`biosnoop` 是逐条事件打印的，高 IOPS 生产机上千万别长时间挂着，抓几秒够取证就 `Ctrl+C`。

### 2. `execsnoop`：抓一闪而过的短命进程

有时候 CPU 负载无缘无故抖一下，或者机器隔几秒就顿一下，切去 `top` 和 `ps` 却啥也看不到——那些短命脚本几十毫秒就跑完退了。`execsnoop` 直接盯住 `exec` 系统调用，新起来的进程一个都跑不掉：

```bash title="实时列出新执行命令的 PID、PPID 和参数" frame="terminal" showLineNumbers=false
sudo execsnoop-libbpf -T
```

加上 `-T` 带时间戳，是不是哪个 `cron`、监控探针或配置脚本在背地里疯狂拉子进程，一眼就能揪出来。

### 3. `opensnoop`：看谁在打开哪些文件（以及打开失败了）

配置没生效、突然报 `No such file or directory` 或 `Permission denied`，或者想知道某个进程怎么突然狂读盘，直接挂 `opensnoop`：

```bash title="只看某个 PID 的文件打开行为，或只看失败的 openat" frame="terminal" showLineNumbers=false
sudo opensnoop-libbpf -p <PID>
sudo opensnoop-libbpf -x
```

`-x` 只打印失败的打开调用（比如 `ENOENT`、`EACCES`），排查动态库、证书或配置文件路径找错时比翻代码快得多。

### 4. `runqlat`：看任务在 CPU 运行队列里等了多久

CPU 使用率看着还没打满，接口延迟却先飙上去了？多半是短时突发抢占把线程堵在了运行队列里。`runqlat` 用直方图统计「任务就绪到真正被调度上 CPU」之间干等了多久：

```bash title="每 5 秒输出一次调度排队延迟直方图" frame="terminal" showLineNumbers=false
sudo runqlat-libbpf 5 3
```

要是尾巴动不动拖到几十毫秒，哪怕整机 CPU 均值才 60%，对延迟敏感的接口也早就开始抖了。

### 5. `tcplife`：看清一堆短连接的生命周期

`ss` 抓的是那一瞬间的快照，碰上「连上发完请求、几毫秒就断」的短连接，根本看不过来。`tcplife` 会在每次连接关闭时吐出一行摘要：PID、进程名、源/目的 IP 和端口、收发字节数，外加这条连接活了多久（毫秒）：

```bash title="追踪 TCP 会话生命周期与收发字节数" frame="terminal" showLineNumbers=false
sudo tcplife-libbpf -T
```

拿它查「是不是哪个下游客户端没开 Keep-Alive、疯狂建短连接把 `TIME_WAIT` 顶爆了」，特别趁手。

### 顺手写一行 `bpftrace`

现成工具不够用的时候，`bpftrace` 可以像 `awk` 一样一行拉起个临时探针。比如想统计全机 5 秒内各个进程发起了多少次 `openat`：[^bpftrace]

```bash title="用 bpftrace 统计 5 秒内各进程的 openat 调用次数" frame="terminal" showLineNumbers=false
sudo bpftrace -e 'tracepoint:syscalls:sys_enter_openat { @[comm] = count(); }'
```

跑够时间按 `Ctrl+C` 退出，终端会直接打出按进程名汇总的次数。写探针尽量选 `tracepoint:` 这类稳定接口，少去挂那些随内核小版本就可能改名的内部函数。

## 在测试机上练两把

下面两组操作找台有内核权限、自带 `/sys/kernel/btf/vmlinux` 的 Ubuntu 26.04 LTS 虚拟机或测试机来跑，别直接拿生产业务盘做写入。

### 实操 1：拿 `fio` 压一下，对照看 `iostat -xz` 和 `biolatency`

开两个终端。终端 A 先把块统计和延迟直方图挂起来：

```bash title="终端 A：观察块层队列与延迟分布" frame="terminal" showLineNumbers=false
iostat -xz 1 15
# 或在另一个窗口同时挂着：
sudo biolatency-libbpf 5 3
```

终端 B 在临时目录里跑 10 秒随机 4K 直接写（只写一个 256M 的测试文件，跑完自动清掉）：

```bash title="终端 B：制造 10 秒随机 4K 写入负载" frame="terminal" showLineNumbers=false
mkdir -p /tmp/fio-lab
fio --name=lab-rand4k --filename=/tmp/fio-lab/data.bin --size=256M \
    --bs=4k --rw=randwrite --direct=1 --ioengine=libaio --iodepth=8 \
    --time_based --runtime=10 --group_reporting
rm -rf -- /tmp/fio-lab
```

压测一开始，终端 A 里 `iostat` 的 `w/s` 和 `aqu-sz` 就会往上抬，10 秒一停立刻回落；同时 `biolatency` 会把这批写请求的耗时打成直方图，绝大多数落在哪一档、尾巴有没有拖出尖峰，一眼就能看清。

### 实操 2：用 `execsnoop` 和 `opensnoop` 抓后台动静

同样开两个终端。终端 A 先起监听，顺手把刷屏噪音滤掉：

```bash title="终端 A：分别启动进程执行和文件打开追踪" frame="terminal" showLineNumbers=false
sudo execsnoop-libbpf -T
# 看完 Ctrl+C 后换 opensnoop 只看失败调用：
sudo opensnoop-libbpf -x
```

终端 B 随便跑一句会连续起进程、又去读不存在文件的命令：

```bash title="终端 B：触发几次 exec 和失败的 openat" frame="terminal" showLineNumbers=false
/usr/bin/env bash -c 'true; cat /tmp/definitely-not-exist-15 2>/dev/null'
```

这边刚敲完，`execsnoop` 当场就会把 `env`、`bash`、`cat` 这几个一闪而过的命令连带父子 PID 一起抓出来；切到 `opensnoop -x` 再跑一遍，就能看见 `cat` 打开 `/tmp/definitely-not-exist-15` 返回了 `-1`（`ENOENT`）。看完直接 `Ctrl+C` 退掉就行，不会在系统里留下东西。

## 线上动手前的几条提醒

- **`fio` 别碰裸设备**：压测一律指向临时文件路径（跑完顺手删掉），千万别把 `--filename=` 写成 `/dev/sdX` 或 `/dev/nvme0n1`；另外要看真实盘性能记得加 `--direct=1` 或 `fsync`，不然测出来大头是 Page Cache。
- **高 IOPS 机器慎开逐事件追踪**：线上先拿 `biolatency` 这类内核聚合直方图摸底，真要开 `biosnoop` 抓单条慢请求，盯几秒够取证就停。
- **eBPF 报错先查运行环境**：在容器或裁剪内核里遇到工具起不来，先确认 `CAP_BPF` / `CAP_PERFMON` 权限和 `/sys/kernel/btf/vmlinux` 在不在，别误当成没事件。

## 小结与下一篇

排磁盘 I/O 问题，先顺着路径分清卡在哪一层：数据是还捂在 Page Cache 里，还是已经进了 `blk-mq` 队列堵在底层设备上。日常拿 `iostat -xz 1` 看队列深度和延迟（在 NVMe 上盯着 `aqu-sz` 和 `await`，别被 `%util` 带偏），再用 `pidstat -d` 或 `iotop-c` 顺藤摸瓜找具体进程；碰上按秒均值抹平掉的长尾毛刺、一闪而过的短命进程和短连接，直接切到 `libbpf-tools` 和 `bpftrace` 进内核抓现场。

到这里，观测和性能排查这一块基本收齐了。下一篇《服务器安全基线：SSH、防火墙与审计》我们转去聊安全加固：怎么改 SSH 配置才不至于把自己锁在门外，为什么开了 UFW 之后 Docker 暴露的端口外面照样能连上，以及怎么借 `auditd` 和 AppArmor 盯住关键改动。

[^writeback]: Linux Kernel [`Explicit volatile write back cache control`](https://docs.kernel.org/block/writeback_cache_control.html) 与 [`open(2)`](https://man7.org/linux/man-pages/man2/open.2.html)、[`fsync(2)`](https://man7.org/linux/man-pages/man2/fsync.2.html)，见 Page Cache、脏页刷盘、`O_DIRECT` 与 `REQ_PREFLUSH` / `REQ_FUA` 语义。
[^blk-mq]: Linux Kernel [`Multi-Queue Block IO Queueing Mechanism (blk-mq)`](https://docs.kernel.org/block/blk-mq.html)，见软件队列、硬件队列与多核并行派发路径。
[^iostat]: [`iostat(1)`](https://man7.org/linux/man-pages/man1/iostat.1.html) 与 [`sysstat(5)`](https://man7.org/linux/man-pages/man5/sysstat.5.html)，见 `r/s`、`w/s`、`rareq-sz`、`wareq-sz`、`r_await`、`w_await`、`aqu-sz` 与 `%util` 定义。
[^iotop]: Ubuntu [`iotop-c(8)`](https://manpages.ubuntu.com/manpages/latest/en/man8/iotop-c.8.html)，见按进程/线程统计实时 I/O 的选项说明。
[^fio]: [fio 官方文档](https://fio.readthedocs.io/en/latest/fio_doc.html)，见 `--direct`、`--bs`、`--rw`、`--ioengine` 与 `--iodepth` 等参数说明。
[^ebpf-verifier]: Linux Kernel [`eBPF Verifier`](https://docs.kernel.org/bpf/verifier.html)，见内核加载前安全校验规则。
[^ebpf-ringbuf]: Linux Kernel [`BPF Ring Buffer`](https://docs.kernel.org/bpf/ringbuf.html)，见内核到用户态的低开销事件传输机制。
[^btf]: Linux Kernel [`BPF Type Format (BTF)`](https://docs.kernel.org/bpf/btf.html)，见 `/sys/kernel/btf/vmlinux` 与 CO-RE 跨内核版本运行原理。
[^bcc-tools]: [iovisor/bcc 参考指南](https://github.com/iovisor/bcc/blob/master/docs/reference_guide.md)，见 `biolatency`、`biosnoop`、`execsnoop`、`opensnoop`、`runqlat`、`tcplife` 说明（Ubuntu 中 `bpfcc-tools` 包使用 `-bpfcc` 后缀，`libbpf-tools` 包使用 `-libbpf` 后缀）。
[^bpftrace]: [`bpftrace` 官方文档](https://bpftrace.org/docs/)，见 Tracepoint / kprobe 语法与聚合函数说明。
