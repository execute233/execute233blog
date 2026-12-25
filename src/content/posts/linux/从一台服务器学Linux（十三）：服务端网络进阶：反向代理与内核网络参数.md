---
title: "从一台服务器学Linux（十三）：服务端网络进阶：反向代理与内核网络参数"
published: 2026-12-19
section: learning
description: "从一个本地后端服务出发，配置 Nginx 反向代理、上游 Keep-Alive 与无中断 reload，再按 fd、连接队列、临时端口和 TCP 缓冲区定位高并发限制。"
tags: [Linux, Ubuntu, Nginx, TCP, 性能, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 13
  title: "服务端网络进阶：反向代理与内核网络参数"
---

## 为什么后端很少直接裸露在 80/443

一个后端服务跑在 `127.0.0.1:9000`，本机 `curl` 看着一切正常，外网请求却压根进不来。直接改成监听 `0.0.0.0:443` 倒也能顶一阵，但紧接着你就得在业务代码里自己折腾 TLS 证书、HTTP 连接超时、静态文件、多域名、客户端真实 IP、限流和热更新，脏活累活全堆到应用身上。

线上单机部署，更常见的做法是在前面架一层反向代理：

```text
客户端 ──公网 TCP/TLS/HTTP──> Nginx 或 Caddy ──本机 upstream──> 后端应用
                              │                       │
                              ├──静态文件              ├──业务协议
                              ├──证书和域名             └──健康检查
                              └──限流和访问日志
```

不少人把反向代理当成简单的端口转发，其实不是一回事。它先把客户端这一段连接接住、终结掉，再用自己的 socket 另建（或复用）一段连向后端的连接。这一拆，链路变成两段，真上了并发，瓶颈可能卡在客户端连接数、代理进程的 fd、上游连接池、后端 `listen()` 队列，也可能卡在临时端口和 TCP 缓冲区里。下面我们就顺着这条链路，从 Nginx 配置和无中断 reload 聊起，一路往下摸到内核网络参数。

## 反向代理的边界

### 两段连接，两套资源

![反向代理把公网连接与应用连接分成两段](./images/net-server-tuning/reverse-proxy-boundary.svg)

客户端连到 Nginx 这半段，跑的是 TLS 握手、HTTP/1.1 Keep-Alive、HTTP/2 多路复用，还得应付各种不稳定的客户端网络和超时；Nginx 再连后端那半段，操心的则是 upstream Keep-Alive、连接池大小、后端响应时间和目标地址。

两段各占一套资源，出故障时日志和指标也得拆开看：

- 客户端连得上、后端连不上：请求已经到了代理，但 upstream 要么不可达、端口没监听，要么健康检查没过。
- 客户端一直干等、后端其实很快回完了：多半卡在代理缓冲、TLS 握手或者客户端自己的网络上。
- 后端处理飞快、代理连接数却一路往上涨：常见原因是客户端没复用连接，或者代理这边没把空闲连接关干净。
- 代理甩了个 `502` 出来：别急着猜后端是不是崩了，先翻 Nginx 的 error log，看具体报的是 upstream connect、read 还是 response 错，再去摸后端 socket。

### 最小 Nginx 配置

下面是一份只听在本机回环后端上的最小测试配置；真上生产时，再按业务把证书、域名、日志路径、权限和超时补齐：

```nginx title="/etc/nginx/conf.d/app.conf"
upstream app_backend {
    server 127.0.0.1:9000;
    keepalive 16;
}

server {
    listen 80;
    server_name app.example.com;

    location /assets/ {
        root /srv/app/public;
        try_files $uri =404;
    }

    location / {
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_pass http://app_backend;
        proxy_connect_timeout 3s;
        proxy_read_timeout 30s;
    }
}
```

配置里这几行最容易漏，也最容易埋坑。`proxy_http_version 1.1` 配上 `proxy_set_header Connection ""`，是为了让 Nginx 到后端的 HTTP/1.1 上游连接真正复用起来；`proxy_set_header Host` 把客户端原本请求的域名原样传下去，后端做虚拟主机或路由时才认得清。[^nginx-proxy]

至于 `X-Forwarded-For` 和 `X-Real-IP`，说白了只是两行普通 HTTP 头，内核压根不会帮你验真伪。后端到底信谁传过来的 IP，信任边界得提前划死：只有自家可信的代理、负载均衡或边缘网关送进来的头才算数。如果公网客户端能绕过代理直连后端，随便伪造个 `X-Forwarded-For` 就能把应用审计、日志和访问控制全搅乱，千万别无条件拿它当真实来源。

静态资源要不要交给代理直接返回，看你的缓存策略、权限和发布流程。像上面这样把 `/assets/` 截在 Nginx 这一层，确实能帮后端省下不少连接和序列化开销，不过缓存怎么失效、要不要开压缩、目录权限怎么控，还是得自己配好，不是写个 `root` 就万事大吉。

### TLS 终结和 ACME 续期

生产环境一般让 Nginx 或 Caddy 守在 443 端口上做 TLS 终结，解完密再转成内部 HTTP 或内部 TLS 递给后端。配置自动续期证书时，续期脚本换完证书文件后，记得先查语法再走优雅 reload：

```bash
sudo nginx -t
sudo systemctl reload nginx
systemctl status nginx --no-pager
```

千万别图省事把 `restart` 写成续期后的默认动作。重启会直接掐断线上正在跑的连接，万一配置里刚好混进个错别字，服务停了还起不来。`reload` 也不是百发百中，跑之前得看 `nginx -t`，跑完还得确认新 worker 确实接手了活儿。

## `nginx -t` 与无中断 reload

### 先查语法，再让 master 重载配置

改完配置先别急着往线上推，顺手走一遍检查：

```bash title="查看配置路径并检查语法" frame="terminal" showLineNumbers=false
sudo nginx -T
sudo nginx -t
systemctl status nginx --no-pager
```

`nginx -T` 会把主配置和所有 `include` 进来的文件全拼在一起打出来，最适合确认 Nginx 到底「真加载了什么」，免得对着编辑器里一份压根没生效的文件干瞪眼。`nginx -t` 除了查语法，还会顺手去打开配置里引用的文件，缺证书或者路径不对当场就能拦下来。

确认没问题，再让它平滑 reload：

```bash
sudo systemctl reload nginx
systemctl show nginx -p MainPID -p ControlGroup -p LimitNOFILE
ps -o pid,ppid,stat,cmd -C nginx
sudo ss -ltnp 'sport = :80 or sport = :443'
```

正常 reload 时，master 进程会重新读一遍配置、拉起一批新 worker 来接新流量，老 worker 不会立刻被杀，而是把手头的连接处理完再自己退掉。所以你会看到主进程 PID 一般不变，worker PID 换了一茬。[^nginx-beginner] 有 `nginx -t` 挡在前面，大部分低级错误都会被拦在发布前；万一 reload 还是翻了车，就去翻 journal 和 Nginx 的 error log。

### reload 完了，别只盯着进程看

不少同学看 `systemctl status` 亮绿灯就收工了，其实代理进程活着不代表整条链路没毛病。直接发两枪 `curl`、盯一眼两边日志最靠谱：

```bash
curl --resolve app.example.com:80:127.0.0.1 \
    -v http://app.example.com/health
curl --resolve app.example.com:80:127.0.0.1 \
    -H 'Connection: keep-alive' \
    -v http://app.example.com/health
sudo tail -f /var/log/nginx/access.log /var/log/nginx/error.log
journalctl -u nginx -b -n 100 --no-pager
```

跑完顺手核对这几件事，心里就有底了：

- 请求有没有命中你想配的那个 `server_name`，别串到默认配置上去了；
- `/health` 是不是真的穿过代理落到了后端；
- 后端日志里有没有收到 `Host`、真实 IP 和协议头；
- 代理的 error log 里有没有冒出 upstream connect 或 read timeout；
- reload 前挂着的老连接有没有顺利跑完，新发过去的请求是不是已经走了新配置。

## 文件描述符的三层限制

### 先分清三层 fd 限制，再动配置

在 Linux 里，socket 也是文件描述符（fd）。代理进程特别吃 fd：每进来一条客户端连接至少占一个，往后端转发再占一个 socket，再加上日志、配置、静态文件和 epoll 实例，并发一上来 fd 涨得很快。

排查 fd 不够用，最容易犯的错是把这三层限制混在一起：

| 层次 | 观测入口 | 影响 |
|---|---|---|
| 全机文件句柄计数 | `sysctl fs.file-max`、`/proc/sys/fs/file-nr` | 所有进程共享的内核级总量 |
| 进程 soft/hard limit | `/proc/PID/limits`、`prlimit`、`ulimit -n` | 这个进程最多能打开多少 fd |
| systemd Unit limit | `systemctl show nginx -p LimitNOFILE` | 服务启动时继承的进程限制 |

想看正在跑的 Nginx 到底卡在哪一层，直接查这几处：

```bash
pid=$(systemctl show -p MainPID --value nginx)
sudo awk '/Max open files/ {print}' "/proc/$pid/limits"
sudo ls "/proc/$pid/fd" | wc -l
sysctl fs.file-max
cat /proc/sys/fs/file-nr
systemctl show nginx -p LimitNOFILE
```

这里有两个常见误会：`ulimit -n` 只管你当前这个 Shell，管不着后台已经在跑的 Nginx；把全局 `fs.file-max` 调大，也不会自动把现有进程的 `RLIMIT_NOFILE` 抬高。[^limits] 对 systemd 托管的服务，走 Unit drop-in 改限制才是正路：[^systemd-limit]

```bash
sudo systemctl edit nginx.service
```

```ini title="nginx.service drop-in"
[Service]
LimitNOFILE=200000
```

改完重新加载 Unit 配置并重启服务，再核对一眼：

```bash
sudo systemctl daemon-reload
sudo systemctl restart nginx
systemctl show nginx -p LimitNOFILE
```

至于具体给多少，得按你的连接数、每条连接的 fd 占用、worker 数量和文件访问模式来估。别拍脑袋填个天文数字——上限设得再大也不会让应用变快，反而可能把连接泄漏、忘关 fd 的 bug 藏得更久。

### 用低限额复现 `Too many open files`

不想动线上服务又想亲眼看看撞墙是什么效果，在子 Shell 里把当前进程的 soft limit 压低到 32 就能复现：

```bash
(
    ulimit -n 32
    python3 - <<'PY'
import os

opened = []
try:
    while True:
        opened.append(os.open("/dev/null", os.O_RDONLY))
except OSError as error:
    print(f"opened={len(opened)} errno={error.errno} error={error}")
finally:
    for descriptor in opened:
        os.close(descriptor)
PY
)
```

跑完会拿到 `errno=24`，也就是经典的 `EMFILE`。当然，这只是验证进程级 fd 限额确实生效了，不代表生产里的 Nginx 也会在 32 个 fd 时挂掉。真在线上遇到 `Too many open files`，别急着重启清现场，先把进程限制、已打开 fd 数量、连接数和报错的 worker 都记下来。

## 连接队列：别把三个数混为一谈

### `listen(backlog)`、`somaxconn` 和 SYN 队列

连接建起来之前，其实要排两段队。程序调用 `listen(fd, backlog)` 时，会把想要的已完成连接队列长度报给内核，内核再拿 `net.core.somaxconn` 在上面封个顶。[^listen] 再往前一步，三次握手还没走完的半连接阶段，则看 `net.ipv4.tcp_max_syn_backlog` 和 SYN Cookie 这些开关。[^sysctl]

![文件描述符、应用 backlog 与内核队列的三层限制](./images/net-server-tuning/connection-limits.svg)

先看现状，别一上来就改参数：

```bash
sysctl net.core.somaxconn
sysctl net.ipv4.tcp_max_syn_backlog
sysctl net.ipv4.tcp_syncookies
ss -ltn
nstat -az | grep -E 'Listen|TCP'
```

在监听 socket 上，`ss -ltn` 里的 `Recv-Q` 和 `Send-Q` 能直接看到当前排了多少队和队列上限，具体每列的口径可以对着本机这版 `ss` 的手册核对。[^ss] 再配合 `nstat`、`netstat -s` 和内核日志，就能把 TCP 溢出、重传和报错计数凑齐。

有件事别想当然：把 `somaxconn` 调大，并不会替你改掉应用传给 `listen()` 的 backlog；把 `tcp_max_syn_backlog` 调大，也不会让应用更快去调 `accept()`。要是 worker 自己忙着算 CPU、卡在阻塞 I/O 或者单次请求拖得太久，队列开得再深照样会堆满。

### 改内核参数：记原值、每次只动一项、能回滚

确认了瓶颈，想在测试机或者有明确回滚窗口的环境里临时试试，可以用 `sysctl -w`：

```bash
sudo sysctl -w net.core.somaxconn=4096
sudo sysctl -w net.ipv4.tcp_max_syn_backlog=4096
sysctl net.core.somaxconn net.ipv4.tcp_max_syn_backlog
```

试完有效、打算持久化时，在 `/etc/sysctl.d/` 下单独建个文件，再用 `sysctl --system` 加载验证：

```bash
sudo tee /etc/sysctl.d/90-app-network.conf >/dev/null <<'EOF'
net.core.somaxconn = 4096
net.ipv4.tcp_max_syn_backlog = 4096
EOF
sudo sysctl --system
```

网上随手就能搜到一整套所谓「高并发内核参数」，千万别整段照抄。靠谱的做法一直很朴素：先记下原值，每次只动一个参数，拿同样的负载重新测一遍连接成功率、延迟、重传、CPU 和内存，看到实打实的改善再留下来。

## 临时端口和 `TIME_WAIT`

### 短连接为什么容易卡在临时端口和 `TIME_WAIT`

代理和微服务经常自己当客户端去连下游。只要往外发起连接，内核就得从 `ip_local_port_range` 里挑一个本地临时端口：

```bash
sysctl net.ipv4.ip_local_port_range
ss -tan state time-wait | wc -l
ss -s
```

同一组源地址、源端口、目标地址和目标端口没法无限复用。短连接客户端要是高频猛打同一个目标地址，服务端 fd 可能还富余着呢，发起方倒先把本地临时端口打光了，或者攒出一堆 `TIME_WAIT`。

很多人看见满屏 `TIME_WAIT` 就想清掉，其实它是 TCP 正常关闭后的保护状态，用来兜住延迟到达的旧报文、防止污染后续连接，并不是什么「垃圾连接」。遇到短连接压力，通常按这个顺序来治：

1. 先让客户端和代理把 Keep-Alive 用起来；
2. 建好合理大小的连接池；
3. 砍掉没必要的短连接和过于频繁的健康检查；
4. 观察临时端口范围和实际连接分布；
5. 前面几招都上了还吃紧，最后再评估内核参数。

`net.ipv4.tcp_tw_reuse` 只管满足条件的出站连接复用，服务端监听队列溢出、入口连接被丢或者应用 fd 耗尽，开它一点用没有。真要改之前，对照一下当前内核文档和业务流量；老教程里经常搭车出现的 `tcp_tw_recycle` 在现代 Linux 里早就移除了，千万别跟着一起抄进配置。

## TCP 缓冲区和自动调优

想看当前的 TCP 读写缓冲区，拉一下这几个参数和 `ss -tin`：

```bash
sysctl net.ipv4.tcp_rmem
sysctl net.ipv4.tcp_wmem
sysctl net.core.rmem_max
sysctl net.core.wmem_max
ss -tin
```

`tcp_rmem` 和 `tcp_wmem` 都是最小值、默认值、最大值三元组，内核会根据连接和拥塞状况自动调优。这几个数不是越大吞吐就越高：

- 低延迟、小响应的服务，瓶颈多半在排队和应用处理时间上；
- 长距离、高带宽的链路，才可能真的需要更大的窗口；
- 缓冲区是按连接吃内存的，连接数一多，大缓冲区会把内存压力成倍放大；
- 对端处理慢或者中间网络堵了，发送缓冲区开得再大，数据也只能堆在里面排队。

动之前先拿 `ss -ti` 看看实际连接的 `rtt`、拥塞窗口、重传和队列，有依据再调。第 14 篇会把网络等待跟 CPU、内存和 I/O 压力放进同一套性能观测框架里一起看。

## `epoll` 只帮你等事件，不替应用干活

### interest list 和 ready list

高并发服务器能用很少的进程同时盯住大批 socket，底层靠的多半是 `epoll`：

1. `epoll_create1()` 建一个 epoll 实例，返回 `epfd`。
2. `epoll_ctl(ADD/MOD/DEL)` 把要盯的 fd 和关注的事件塞进 interest list。
3. 网卡收发有动静后，内核把就绪的 fd 放进 ready list。
4. `epoll_wait()` 返回当前可处理的事件子集。
5. 应用再去调 `accept()`、`recv()`、`send()` 或 `close()`，干完活再决定还要不要继续关注。

![epoll 的 interest list 与 ready list](./images/net-server-tuning/epoll-model.svg)

说白了，`epoll` 省掉的是每轮把所有 fd 从头扫一遍的开销，但数据还是得应用自己读，监听队列也不会因为用了它就变大。[^epoll] 慢客户端、半包、连接关闭、报错事件，以及水平触发和边缘触发的差别，该处理的照样一样少不了。

想直观看看一个 Nginx worker 手上正捏着多少 fd 和连接，敲这几行就行：

```bash
pgrep -a nginx
worker=$(pgrep -n -f 'nginx: worker process')
sudo ls "/proc/$worker/fd" | wc -l
sudo ss -ntp | grep "pid=$worker" | head
```

Nginx 的事件模型、worker 数量和连接处理方式都归 Nginx 自己配。别一看到 `epoll` 就觉得并发能一路线性往上拉——业务代码算得慢、下游接口卡脖子，`epoll` 再快也替你扛不住。

## 动手跑一遍：代理、reload 和低限额

### 搭个本地代理练 reload

找一台独立的 Ubuntu 26.04 LTS 虚拟机或者隔离容器，把 Nginx 和测试工具装上：

```bash
sudo apt-get update
sudo apt-get install nginx curl python3
```

用 Python 随手起一个只听在本机回环地址上的测试后端：

```bash
python3 -m http.server 19000 --bind 127.0.0.1
```

按前面的模板写份配置，让 Nginx 听在 `18080`，后端指到 `127.0.0.1:19000`，再在 `upstream` 里加上 `keepalive 4`。启动前先自查语法，确认配置段确实加载进去了：

```bash
sudo nginx -t
sudo nginx -T | sed -n '/upstream app_backend/,/}/p'
```

拉起来后发个请求试试通不通，顺手看一眼两边的监听端口：

```bash
curl -v http://127.0.0.1:18080/
sudo ss -ltnp 'sport = :18080 or sport = :19000'
```

接着随便改一下代理响应头或者超时配置，演练一遍平滑 reload：

```bash
sudo nginx -t
sudo systemctl reload nginx
curl -v http://127.0.0.1:18080/
```

整套走下来，你能看到 `nginx -t` 顺利通过，reload 期间老连接没被粗暴掐断，新请求已经带上了新配置，后端也依然只暴露在回环地址上。

### 在子 Shell 里摸一遍 fd 上限

不改 systemd 也不动全局 `sysctl`，只在一个子 Shell 里把上限压低，亲手把 `EMFILE`（`errno=24`）踩出来：

```bash
(
    ulimit -n 32
    python3 - <<'PY'
import os

descriptors = []
try:
    while True:
        descriptors.append(os.open("/dev/null", os.O_RDONLY))
except OSError as error:
    print(f"count={len(descriptors)} errno={error.errno} {error}")
finally:
    for descriptor in descriptors:
        os.close(descriptor)
PY
)
```

踩完再回头对真实的 Nginx 做一遍三层取证：

```bash
pid=$(systemctl show -p MainPID --value nginx)
sudo awk '/Max open files/ {print}' "/proc/$pid/limits"
sudo ls "/proc/$pid/fd" | wc -l
systemctl show nginx -p LimitNOFILE
sysctl fs.file-max
```

这一步练的是看懂限制到底来自哪一层，别为了追求「跑通」顺手去改 `/etc/security/limits.conf`、systemd drop-in 或全局 `sysctl`；真要改参数，留给有回滚和相同压测负载的测试窗口。另外提一嘴，如果你是在隔离容器里跟着跑实验，容器里用 `sysctl` 读出来的 `somaxconn`、`tcp_max_syn_backlog`、`ip_local_port_range`、`tcp_rmem` 和 `tcp_wmem` 默认值，跟生产宿主机未必一致——拿容器练命令和排障流程很省心，测完别直接把里面的数值照抄上线。

## 几个线上高频坑

参数拆开看都挺清楚，真到线上排障，最容易栽的反而是这几个思维惯性：

- 看见连接失败就只拉高 `somaxconn`：如果应用 `backlog` 很小、worker 忙、fd 耗尽，或者前置云防火墙已经在丢包，调大内核队列没用，先抓包再对着 `ss` 和内核计数看。
- 调高 `LimitNOFILE` 后不管监控：上限涨了会让连接泄漏藏得更久，顺带拖累内存、日志和后端连接，调完记得同步盯连接数、fd 用量和错误率。
- 把 `tcp_tw_reuse` 当 `TIME_WAIT` 清理器：它只管符合条件的出站复用，救不了入站连接，优先上 Keep-Alive 和连接池。
- 拿 `X-Forwarded-For` 当可信身份：信哪层代理、代理有没有覆盖客户端自带的头、内网允不允许直连，得靠架构和防火墙规则写死。
- `reload` 没报错就算发完版：那只说明 master 接下了配置，发请求实测、核对完后端日志、error log、监听 socket 和旧连接状态，才算落地。

## 小结与下一篇

反向代理把公网连接和后端连接拆成了两段，TLS、静态文件、访问日志、上游连接池和超时都能收拢在边界层，不过它也多带进来一组 socket 和 fd。遇到 `502` 或高并发报错，先把链路切开看：到底是卡在客户端到代理、代理到后端、后端监听队列，还是应用自己处理慢。

内核调优从来没有脱离负载的万能模板。`fs.file-max`、进程 `RLIMIT_NOFILE`、systemd `LimitNOFILE`、应用 backlog、`somaxconn`、`tcp_max_syn_backlog`、临时端口和 TCP 缓冲区，各管各的资源。习惯先拿 `ss`、`/proc`、`systemctl show`、`nstat` 和 `tcpdump` 找到真瓶颈，一次改一个参数、同负载复测再定。

网络这一层理顺之后，很多长尾延迟其实已经不在网卡和协议栈里了。下一篇《性能观测方法论：CPU、内存瓶颈与火焰图》，我们把视角拉大到整台机器：看看 CPU 忙不忙、内存有没有在回收、I/O 卡没卡住，以及怎么从全局指标一路追到具体函数。

[^nginx-proxy]: Nginx [`ngx_http_proxy_module`](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)，见 `proxy_pass`、`proxy_http_version`、`proxy_set_header`、超时和 upstream 连接行为。
[^nginx-beginner]: Nginx [Beginner’s Guide](https://nginx.org/en/docs/beginners_guide.html)，见配置结构、master/worker、检查配置和 reload。
[^systemd-limit]: systemd [`systemd.exec(5)`](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)，见 `LimitNOFILE=` 与服务进程资源限制。
[^limits]: Linux [`getrlimit(2)`](https://man7.org/linux/man-pages/man2/getrlimit.2.html) 和 [`proc_pid_limits(5)`](https://man7.org/linux/man-pages/man5/proc_pid_limits.5.html)，见 `RLIMIT_NOFILE`、soft/hard limit 与 `/proc/PID/limits`。
[^listen]: Linux [`listen(2)`](https://man7.org/linux/man-pages/man2/listen.2.html)，见 `backlog` 与监听队列上限。
[^sysctl]: Linux Kernel [`ip-sysctl`](https://docs.kernel.org/networking/ip-sysctl.html)，见 `somaxconn`、`tcp_max_syn_backlog`、`ip_local_port_range`、`tcp_tw_reuse`、`tcp_rmem` 和 `tcp_wmem`。
[^epoll]: Linux [`epoll(7)`](https://man7.org/linux/man-pages/man7/epoll.7.html) 与 [`epoll_create1(2)`](https://man7.org/linux/man-pages/man2/epoll_create1.2.html)，见 interest list、ready list、`epoll_ctl` 和 `epoll_wait`。
[^ss]: iproute2 [`ss(8)`](https://man7.org/linux/man-pages/man8/ss.8.html)，见监听 socket、进程关联、TCP 状态和队列统计。
