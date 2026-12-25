---
title: "从一台服务器学Linux（八）：systemd实战与原理"
published: 2026-12-19
section: learning
description: "用一个最小 Python HTTP 服务编写可维护的 systemd Unit，验证依赖、优雅停止、自动重启、timer、drop-in 和 cgroup v2 资源边界。"
tags: [Linux, Ubuntu, systemd, 服务管理, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 8
  title: "systemd 实战与原理"
---

## 为什么不能只靠 nohup 把服务挂后台

刚把后端代码拷上服务器，图省事的人多半会先敲这么一行：

```bash
nohup python3 app.py > app.log 2>&1 &
```

挂个临时脚本还凑合，真要放到线上跑服务，一堆麻烦马上就来了：

- 机器重启了，谁帮它自动拉起来？
- 进程 fork 出子进程之后，怎么管住整棵进程树不乱跑？
- 主进程崩了要不要自动重启？要是代码写坏了反复崩，怎么拦住重启风暴？
- 发版重启的时候，怎么先发 `SIGTERM` 等现有请求处理完，超时再强杀？
- 标准输出、退出状态和资源上限，能不能全收进同一套工具里看？

`systemd` 干的活远不止把进程丢进后台。读 Unit 配置、理顺依赖、拉起并盯着进程、收退出状态、把标准输出接进 journal，再加上用 cgroup v2 给整组进程卡住资源上限，这些事它全包了。上一篇聊的 PID、信号、内存和进程树，到这一篇就全都落成了能直接写进配置的参数。

后面我们就拿一个最小的 Python HTTP 服务当实验品，顺手搭出一套完整的托管骨架，换成 Go、Java 或别的后端也能直接套。

## 先弄明白 systemd 到底管些什么

### Unit 不止有 service

systemd 管理的基本单元叫 Unit，平时最常打交道的是这六类：

| Unit | 主要职责 | 例子 |
|---|---|---|
| `.service` | 管理一个长期进程或一次性任务 | `demo.service` |
| `.socket` | 先监听 socket，收到连接时拉起服务 | `demo.socket` |
| `.timer` | 按时间触发另一个 Unit | `backup.timer` |
| `.target` | 把多个 Unit 组织成一个目标状态 | `multi-user.target` |
| `.mount` | 把挂载点声明成 Unit | `data.mount` |
| `.slice` | 给一组 Unit 提供 cgroup 资源层级 | `system.slice` |

`.service` 确实是最常用的入口，但别想着把定时、端口监听、挂载和资源分组全往一个 `.service` 里塞。拆成各自对应的 Unit，状态看得清，依赖理得顺，哪一环出问题也能单独处理恢复。先敲几条命令看看当前机器上都跑着什么：

```bash title="先观察当前系统的 Unit" frame="terminal" showLineNumbers=false
systemctl list-units --type=service --state=running --no-pager
systemctl list-timers --all --no-pager
systemctl list-unit-files --type=service --state=enabled --no-pager | sed -n '1,24p'
systemctl status --no-pager
```

要是在没把 systemd 当 PID 1 跑的容器里敲 `systemctl`，大概率会碰到 `System has not been booted with systemd as init system`。这只是容器里没跑 systemd manager，跟你的 Unit 文件写得对不对没关系。在容器里可以照常用 `systemd-analyze verify` 查语法，真要验证启停和 cgroup 行为，还是得找台独立的 Ubuntu Server 或虚拟机。

### 「依赖谁」和「谁先启动」要分开写

写 `[Unit]` 的时候，下面这四个字段经常成对出现，也最容易混在一起：

| 字段 | 管什么 | 不管什么 |
|---|---|---|
| `Wants=network-online.target` | 启动当前 Unit 时，顺带尝试拉起目标 | 不保证目标一定起成功 |
| `Requires=database.service` | 强依赖：目标失败或停掉时，会连带影响当前 Unit | 不管谁先起、谁后起 |
| `After=network-online.target` | 两个 Unit 都要起时，先等网络 Unit 走到启动顺序点 | 不会主动去拉起网络 Unit |
| `Before=app.service` | 让当前 Unit 排在目标 Unit 前面启动 | 不会顺手建立依赖 |

网络服务最常见的组合长这样：

```ini title="一个依赖网络的服务片段"
[Unit]
Wants=network-online.target
After=network-online.target
```

`Wants` 负责把目标拉进这次启动事务，`After` 负责排先后顺序。光写 `After`，目标压根没人拉起来；光写 `Wants`，两个 Unit 又可能同时抢跑。[^unit]

![systemctl 启动服务时，Unit 文件、依赖、ExecStart、cgroup 和 active 状态之间的关系](./images/systemd/systemd-unit-flow.svg)

## 动手写一份好维护的服务 Unit

### 先准备一个最小的 HTTP 服务

我们先写个极简的 Python 服务，只监听本机的 `127.0.0.1:18080`，收到请求就返回 PID 和当前时间，同时接住 `SIGTERM` 和 `SIGHUP`。这玩意肯定不能拿去顶生产流量，纯粹用来练手，验证启动、重载标记、优雅停止和自动重启这几件事：

```python title="systemd-lab/app.py" frame="code"
#!/usr/bin/env python3
import datetime
import os
import signal
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

stopping = threading.Event()

def stop(signum, _frame):
    print(f"received {signal.Signals(signum).name}", flush=True)
    stopping.set()

def reload_config(signum, _frame):
    print(f"received {signal.Signals(signum).name}: reload marker", flush=True)

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = f"pid={os.getpid()} time={datetime.datetime.now().isoformat()}\\n".encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        print(f"{self.address_string()} {format % args}", flush=True)

server = ThreadingHTTPServer(("127.0.0.1", 18080), Handler)
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
signal.signal(signal.SIGHUP, reload_config)
print(f"ready pid={os.getpid()} uid={os.getuid()}", flush=True)

while not stopping.is_set():
    server.handle_request()

server.server_close()
print("server closed cleanly", flush=True)
```

线上跑业务服务，尽量别直接拿 root 顶着跑。这里顺手建个专用的系统账号，把登录 Shell 关掉，再给实验目录配上最小权限：

```bash title="创建 systemd 实验目录和服务账号" frame="terminal" showLineNumbers=false
sudo useradd --system --home-dir /srv/systemd-lab --shell /usr/sbin/nologin systemd-lab
sudo install -d -o systemd-lab -g systemd-lab -m 0750 /srv/systemd-lab
sudo install -o systemd-lab -g systemd-lab -m 0750 app.py /srv/systemd-lab/app.py
sudo install -d -o root -g root -m 0755 /etc/systemd/system
```

### 把 `[Service]` 的骨架先写对

```ini title="/etc/systemd/system/systemd-lab.service" frame="code"
[Unit]
Description=Minimal HTTP service for systemd lab
Wants=network-online.target
After=network-online.target

[Service]
Type=exec
User=systemd-lab
Group=systemd-lab
WorkingDirectory=/srv/systemd-lab
ExecStart=/usr/bin/python3 /srv/systemd-lab/app.py
ExecReload=/bin/kill -HUP $MAINPID
Restart=on-failure
RestartSec=2s
TimeoutStopSec=15s
KillSignal=SIGTERM
EnvironmentFile=-/etc/systemd/system/systemd-lab.env

[Install]
WantedBy=multi-user.target
```

把上面几个关键字段拆开说说，省得后面踩坑：

- `Type=exec` 会等程序真正跑完 `execve()` 才算启动成功，比直接返回的 `Type=simple` 稳一点（`Type=simple` 更适合不需要确认 `execve` 结果的简单进程）。要是进程起了还得等一会儿才能接流量，就用 `Type=notify`，让程序准备好后调 `sd_notify()` 报一声 `READY=1`。至于 `Type=oneshot`，那是给跑完就退的一次性任务用的，别拿它套长期服务。[^service]
- `User`、`Group`、`WorkingDirectory` 把运行身份和工作目录写死在配置里，免得谁敲的命令、当时在哪个目录，影响了服务行为。
- `ExecStart` 写绝对路径，因为 service 环境里的 `PATH` 跟交互式终端往往不一样。环境变量多了就放进 `EnvironmentFile`，密钥别直接裸写在大家都能读的 Unit 文件里。
- `ExecReload` 只管把重载信号发出去，至于收到 `SIGHUP` 以后干不干活，得靠应用自己实现；程序里没接这个信号的话，`systemctl reload` 敲了也是白发。
- `Restart=on-failure` 只在异常退出、被信号杀掉或者超时这些故障场景下才拉起，正常 `exit 0` 不会误判。`RestartSec` 则是让它重启前停一拍，给依赖和日志留点缓冲间隔。
- `TimeoutStopSec` 是优雅停止的最长等待时间，到点还没退，systemd 就会按 `KillMode` 规则强行收拾整个进程组。注意这只是兜底上限，不代表应用真能保证在 15 秒内把请求处理完。
- `WantedBy` 光写在文件里不会自己生效，得跑过 `systemctl enable`，它才会去建开机自启链接。

除了 `on-failure`，还有 `Restart=always`、`Restart=on-abnormal`、`Restart=on-watchdog`，按服务特点选就行。不过有个常见坑：服务要是启动就崩、崩了又拉，反复重启本身就很吃资源，最好在 `[Unit]` 里顺手加上启动频率限制：

```ini title="防止崩溃服务形成重启风暴"
[Unit]
StartLimitIntervalSec=60s
StartLimitBurst=5
```

意思很直白：60 秒内最多试 5 次，再崩就直接把 Unit 标成失败，停手别折腾了。修好之后用 `systemctl reset-failed systemd-lab.service` 清掉失败计数，别光靠猛敲 `restart` 把启动报错盖过去。[^service]

### 检查、启动，再测一遍重载和停止

```bash title="先检查 Unit，再启动服务" frame="terminal" showLineNumbers=false
sudo systemd-analyze verify /etc/systemd/system/systemd-lab.service
sudo systemctl daemon-reload
sudo systemctl enable --now systemd-lab.service
systemctl status systemd-lab.service --no-pager
systemctl show systemd-lab.service \
    -p LoadState -p ActiveState -p SubState -p MainPID -p FragmentPath
curl --fail http://127.0.0.1:18080/
```

`systemd-analyze verify` 挺好用，写错字段、缺依赖、`ExecStart` 路径不对或者语法有问题都能提前揪出来；但它只看配置，程序真起起来能不能绑上端口、正常处理请求，还得靠后面的 `curl` 验证。另外容易忘的一点是，`daemon-reload` 只管让 systemd 重读 Unit 文件，不会动已经在跑的进程；改了 `ExecStart` 这类配置，通常还得补一次 `restart`，新命令才会生效。

这个示例程序接了 `HUP`，改完代码或配置想测重载和优雅停止，直接这么跑：

```bash title="测试 ExecReload 和优雅停止" frame="terminal" showLineNumbers=false
sudo systemctl reload systemd-lab.service
sudo journalctl -u systemd-lab.service -n 20 --no-pager
sudo systemctl stop systemd-lab.service
systemctl is-active systemd-lab.service
```

测停止或改服务时，习惯开两条 SSH 连接：一条盯着状态，一条敲命令。千万别在唯一一条远程连接上同时折腾 SSH 服务和防火墙，把自己锁在门外就麻烦了，这个风险后面第 16 篇安全加固会专门讲。

## 改系统自带服务，为什么推荐用 drop-in

用包管理器装出来的服务，Unit 文件通常躺在 `/usr/lib/systemd/system/` 里。你自己在 `/etc/systemd/system/` 放一份同名完整文件确实能覆盖它，因为 `/etc` 优先级更高；但平时更省心的做法不是整份拷出来改，而是建一个只写差异项的 drop-in：

![发行版 Unit、管理员 Unit 和 drop-in 的读取优先级，以及 daemon-reload 与 restart 的区别](./images/systemd/systemd-precedence.svg)

```bash title="用 systemctl edit 添加资源限制" frame="terminal" showLineNumbers=false
sudo systemctl edit systemd-lab.service
```

在打开的编辑器里填上这几项：

```ini title="/etc/systemd/system/systemd-lab.service.d/override.conf" frame="code"
[Service]
MemoryHigh=128M
MemoryMax=192M
CPUQuota=50%
TasksMax=64
NoNewPrivileges=yes
PrivateTmp=yes
```

保存退出后，重载一下看看最终合并出来的配置：

```bash title="检查 drop-in 是否生效" frame="terminal" showLineNumbers=false
sudo systemctl daemon-reload
systemctl cat systemd-lab.service
systemctl show systemd-lab.service \
    -p MemoryHigh -p MemoryMax -p CPUQuotaPerSecUSec -p TasksMax \
    -p NoNewPrivileges -p PrivateTmp
systemd-delta systemd-lab.service
```

`systemctl edit` 建出来的覆盖文件都在 `/etc` 下面，以后软件包升级不会把你的改动冲掉。要是哪天想全部还原，敲 `systemctl revert systemd-lab.service` 就能删掉这个 Unit 的本地 drop-in 和覆盖文件，不过动刀之前记得先用 `systemctl cat` 留一份差异备份。顺便区分一下两个查看命令：`systemctl cat` 看的是原始文件和各层 drop-in 的拼装原文，`systemctl show` 看的则是 systemd 解析生效后的最终属性。

## cgroup v2：systemd 为什么不再依赖 PID 文件

### 整个进程树都在同一个服务边界里

把服务起起来，从 systemd 和 `/sys/fs/cgroup` 两头对照着看一眼：

```bash title="从 systemd 和 /sys/fs/cgroup 两侧核对服务边界" frame="terminal" showLineNumbers=false
systemctl status systemd-lab.service --no-pager
systemd-cgls --unit systemd-lab.service
pid=$(systemctl show -p MainPID --value systemd-lab.service)
cat "/proc/$pid/cgroup"
systemctl show systemd-lab.service -p ControlGroup -p MainPID
find "/sys/fs/cgroup$(systemctl show -p ControlGroup --value systemd-lab.service)" \
    -maxdepth 1 -type f -printf '%f\n' | sort
```

![systemd 把服务和它创建的子进程放进同一个 cgroup v2 服务边界，并映射到资源控制文件](./images/systemd/systemd-cgroup.svg)

在纯 cgroup v2 环境里，服务的路径通常长这样：

```text
/sys/fs/cgroup/system.slice/systemd-lab.service/
```

进这个目录能看到 `cgroup.procs` 里列着组内所有进程，`memory.max`、`cpu.max`、`pids.max` 就是对应的资源控制入口。不过具体路径会跟着 slice、用户 manager 或容器环境变，写脚本千万别把 `system.slice` 写死，先查 `ControlGroup` 再拼路径。

回头想想老式 PID 文件有多不靠谱：它顶多说明「以前往里写过某个 PID」，服务一重启、fork、PID 复用，或者程序忘了更新，这个文件就废了。换成 cgroup 以后，进程归属直接由内核盯着，子进程哪怕换了 PID，只要还在这组里，systemd 停服务、算资源就一个都漏不掉。[^cgroup]

### 内存、CPU 和任务数的限制怎么配

```ini title="将资源限制放进 service 的 drop-in"
[Service]
MemoryHigh=128M
MemoryMax=192M
CPUQuota=50%
TasksMax=64
```

- `MemoryHigh` 是软一点的内存压力线。涨过这条线，内核就会开始对组内进程做内存回收和限速，平时最适合拿它当主力控制。
- `MemoryMax` 是死线。内存实在回收不出来、又要继续分配的时候，就可能在这个 cgroup 内部触发 OOM。
- `CPUQuota=50%` 指的是单核基准下最多吃半个核的时间，不是「整台机器 CPU 的 50%」。跑多核服务时记得按目标并发核数去算，别忘了乘核心数把服务限死了。
- `TasksMax` 管的是组里的 task 总数，线程也算在里面。线程密集型服务要是设得太小，建新线程的时候就会直接失败。

跑起来之后，去 cgroup 文件里看一眼实时读数：

```bash title="观察 cgroup v2 资源控制文件" frame="terminal" showLineNumbers=false
control_group=$(systemctl show -p ControlGroup --value systemd-lab.service)
for file in memory.current memory.max memory.events cpu.max pids.current pids.max; do
    printf '\n[%s]\n' "$file"
    sudo cat "/sys/fs/cgroup${control_group}/${file}"
done
```

给服务加资源限制别套什么「万能模板」，得先拿实际工作负载测一测，再定靠谱的数值。尤其别指望设个 `MemoryMax` 就能彻底防住 OOM：它只划出这个 cgroup 自己的死线，服务里面的缓存和并发该控还得控。

## timer：用 systemd 管定时任务

### 让 `.timer` 管时间，`.service` 管干活

思路很简单：`.timer` 只操心「什么时候跑」，具体干活交给对应的 `.service`，别把一长串复杂脚本硬塞进 `ExecStart`。下面这个例子每小时清一次临时文件，要是关机错过了点，下次开机还会补跑一次：

```ini title="/etc/systemd/system/systemd-lab-cleanup.service" frame="code"
[Unit]
Description=Clean systemd lab output

[Service]
Type=oneshot
User=systemd-lab
WorkingDirectory=/srv/systemd-lab
ExecStart=/usr/bin/find /srv/systemd-lab -maxdepth 1 -type f -name '*.tmp' -mmin +60 -delete
```

```ini title="/etc/systemd/system/systemd-lab-cleanup.timer" frame="code"
[Unit]
Description=Run systemd lab cleanup hourly

[Timer]
OnCalendar=hourly
Persistent=true
RandomizedDelaySec=5m
Unit=systemd-lab-cleanup.service

[Install]
WantedBy=timers.target
```

配好之后先校验再启用，顺便手动触发一次看看效果：

```bash title="启用 timer 并检查下一次触发时间" frame="terminal" showLineNumbers=false
sudo systemd-analyze verify \
    /etc/systemd/system/systemd-lab-cleanup.service \
    /etc/systemd/system/systemd-lab-cleanup.timer
sudo systemctl daemon-reload
sudo systemctl enable --now systemd-lab-cleanup.timer
systemctl list-timers systemd-lab-cleanup.timer --all --no-pager
systemctl status systemd-lab-cleanup.timer --no-pager
systemctl start systemd-lab-cleanup.service
systemctl status systemd-lab-cleanup.service --no-pager
```

这里三个参数挺实用：`OnCalendar` 按日历时间触发；`Persistent=true` 会在 timer 所属的 manager 重启后，把关机错过的那次补跑回来；`RandomizedDelaySec` 则给扎堆在同一个时间点触发的任务加点随机打散，免得一起把机器打满。不过要注意，`Persistent` 只对日历触发有「关机期间补跑」的效果，换成 `OnBootSec`、`OnUnitActiveSec` 这类单调计时器就不是这回事了。[^timer]

简单独立的老任务，用 `cron` 依然很顺手。systemd timer 的好处在于，Unit 状态、journal 日志、依赖、资源限制和启停入口全都统一了。真要把 cron 迁过来，别光把那五列星号硬翻成 `OnCalendar`，顺手把几个问题想明白：错过了要不要补跑、能不能并发执行、需不需要打散延迟和失败重试。

## 进阶一点：`Type=notify` 和 socket activation

### 等服务真能接流量了，再算启动成功

`Type=exec` 只管进程确实跑起来了，可很多服务启动后还得读配置、连数据库、加载模型、绑监听端口，忙完这些才算真能接流量。如果程序本身支持 systemd 通知协议，就可以换成 `Type=notify`：

```ini title="只有收到 READY=1 后才认为服务就绪"
[Service]
Type=notify
NotifyAccess=main
ExecStart=/usr/local/bin/backend
TimeoutStartSec=30s
```

用这个模式，应用启动就绪后得自己调一句 `sd_notify(0, "READY=1")`，退出或挂掉之后依然归 systemd 按状态接管。千万别给压根没写通知逻辑的程序硬配 `Type=notify`，不然 systemd 会一直傻等 `READY=1`，直到把启动时间等超时。[^notify]

### socket activation：先把端口占住，有连接再拉服务

`.socket` Unit 可以先替服务把监听端口开好，等真有连接打进来，再去拉起 `.service`：

```ini title="/etc/systemd/system/systemd-lab.socket" frame="code"
[Unit]
Description=Socket for systemd lab

[Socket]
ListenStream=127.0.0.1:18080
NoDelay=true

[Install]
WantedBy=sockets.target
```

不过这招有个前提：服务本身得接得住 systemd 传进来的监听 socket 文件描述符，或者用的框架原生支持 socket activation。像我们前面那个只会自己调 `bind()` 的普通 Python `HTTPServer`，直接套这份 `.socket` 会撞上地址重复绑定。这种机制适合启动慢、访问稀稀拉拉，或者需要让端口先由 manager 捏在手里的服务；普通 HTTP 应用没必要为了它硬改启动代码。

## 上线前顺手走一遍验证

在一台独立的 Ubuntu Server 或虚拟机上验证新服务时，别一上来就把所有安全加固和资源限制全堆上去，真起不来的时候根本分不清是谁拦的。先拿最小配置把整条生命周期跑通：

```bash title="systemd 服务验收清单" frame="terminal" showLineNumbers=false
sudo systemd-analyze verify /etc/systemd/system/systemd-lab.service
sudo systemctl daemon-reload
sudo systemctl enable --now systemd-lab.service
curl --fail http://127.0.0.1:18080/
systemctl show systemd-lab.service -p ActiveState -p SubState -p MainPID
systemd-cgls --unit systemd-lab.service
sudo systemctl reload systemd-lab.service
sudo systemctl restart systemd-lab.service
sudo systemctl stop systemd-lab.service
sudo systemctl disable systemd-lab.service
```

主流程顺了，再把 drop-in 一项一项往上叠：

1. 先上 `MemoryHigh` 和 `MemoryMax`，盯着 `memory.current`、`memory.events` 和应用延迟看变化。
2. 再加 `CPUQuota`，拿同一套压测前后对比吞吐和延迟，别拍脑袋填百分比。
3. 加上 `TasksMax`，确认线程池和子进程数离上限还有余量。
4. 接着加 `PrivateTmp`、`NoNewPrivileges` 和 `ProtectSystem=strict`，应用缺哪个写入目录就逐个放行。
5. 最后把 `systemd-lab-cleanup.timer` 启起来，核对一下 `list-timers` 和对应 service 的 journal。

要是服务没起起来，别光盯着 `active (failed)` 发呆，先翻这几项找具体原因：

```bash title="读取失败原因，而不是只看 active failed" frame="terminal" showLineNumbers=false
systemctl status systemd-lab.service --full --no-pager
journalctl -u systemd-lab.service -b -n 100 --no-pager
systemctl show systemd-lab.service -p ExecMainCode -p ExecMainStatus -p Result
systemd-analyze critical-chain systemd-lab.service
systemd-analyze security systemd-lab.service
```

排障和巡检时也别只信 `active (running)`，那只代表当前 Unit 的状态，业务健不健康得把 `ExecMainStatus`、journal、端口监听和业务探针合起来看。顺带一提，`systemd-analyze security` 打出来的只是沙箱暴露面提示，方便找加固方向，别当成安全合规认证。

## 小结与下一篇

到这里，从把进程「挂在后台」到交给 `systemd` 正式托管，一整套架子就齐了：依赖和启动顺序分开写，差异配置用 `systemctl edit` 放进 drop-in，进程树和资源上限交给 cgroup v2 兜底，定时任务也收进同一套状态和日志入口里管。

服务能稳稳拉起、也能自动重启之后，紧接着最常碰上的问题就是：服务为什么突然重启、stdout 和 stderr 的日志落到哪去了，还有日志轮转完，旧文件描述符怎么还在往里写？下一篇《日志体系：dmesg、journald 与日志轮转》就顺着本篇服务的输出和内核日志接着往下查。

[^unit]: systemd [`systemd.unit(5)`](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html)，见 `Wants=`、`Requires=`、`After=`、`Before=` 和 Unit 文件搜索路径。
[^service]: systemd [`systemd.service(5)`](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)，见 `Type=`、`ExecStart=`、`ExecReload=`、`Restart=`、`StartLimitBurst=` 和 `TimeoutStopSec=`。
[^cgroup]: systemd [`systemd.resource-control(5)`](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html) 与 Linux Kernel [`Control Group v2`](https://docs.kernel.org/admin-guide/cgroup-v2.html)，见 `MemoryHigh=`、`MemoryMax=`、`CPUQuota=`、`TasksMax=` 和 `ControlGroup`。
[^timer]: systemd [`systemd.timer(5)`](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html)，见 `OnCalendar=`、`Persistent=`、`RandomizedDelaySec=` 和 `Unit=`.
[^notify]: systemd [`systemd.service(5)`](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html) 与 [`sd_notify(3)`](https://www.freedesktop.org/software/systemd/man/latest/sd_notify.html)，见 `Type=notify`、`NotifyAccess=` 和 `READY=1`。
