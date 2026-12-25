---
title: "从一台服务器学Linux（十二）：服务器网络配置与分层排障工作流"
published: 2026-12-19
section: learning
description: "从外部请求失败开始，沿着 Netplan、networkd、resolved、路由、邻居、防火墙、socket 和报文抓包逐层定位 Linux 服务器网络问题。"
tags: [Linux, Ubuntu, 网络, Netplan, 排障, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 12
  title: "服务器网络配置与分层排障工作流"
---

## 服务明明跑着，为什么外面就是连不上？

服务刚部署完，应用日志写着启动成功，`systemctl status` 也显示 `active (running)`，结果从外部一连，各种状况就来了：要么秒拒（`Connection refused`），要么干等到超时，要么直连 IP 好好的、一换域名就挂。

嘴上统统叫「网络坏了」，落到机器里其实是完全不同的几层事：

- 应用只绑了 `127.0.0.1`，外面的流量压根摸不到这个 socket。
- 网卡没 carrier，或者 IP 地址和前缀配歪了。
- 路由挑错了出口网卡或源地址。
- 二层 ARP/NDP 邻居没解析出来。
- 本机防火墙把进站报文拦下了。
- TCP 握手其实通了，报错的是后面的反向代理或应用本身。
- DNS 上游连不上、配置没挂到对应网卡上，或者 `/etc/resolv.conf` 指向的本地 stub 根本没跑。

碰到这种事，先别急着重启网络服务，也别一口气改一堆参数。把几个问题拆开挨个确认：线通不通、这台机器认自己是谁、打算从哪条路出去、包到底进没进网卡、最后是谁在收。拆开一层层看，很快就能把故障钉死。

## 先看清 Ubuntu 的网络配置链

### Netplan 只是入口，配置和运行时状态得分开看

在 Ubuntu Server 上，网络配置通常沿着这条链路往下走：

```text
/etc/netplan/*.yaml
        │
        ▼
netplan generate / apply / try
        │
        ├── renderer: networkd ──> systemd-networkd
        │                              │
        │                              └── Netlink ──> Linux 内核网络栈
        │
        └── nameservers ───────────> systemd-resolved
                                       │
                                       └── getaddrinfo / resolvectl
```

![Ubuntu Netplan、networkd、resolved 与内核网络栈的配置映射](./images/net-troubleshoot/netplan-stack.svg)

Netplan 夹在 YAML 配置和底层服务之间，只管把配置翻译下去；真正干活的是后面两个服务：`systemd-networkd` 管网卡链路、地址和路由，`systemd-resolved` 管 DNS 解析、缓存和按链路选上游 DNS。[^netplan][^networkd][^resolved] 写进 YAML 的只是「你打算让它长这样」，`ip`、`ss`、`resolvectl` 查出来的才是内核此刻实际跑着的状态，两边对不上号太常见了。

动配置前，先拿第 1 篇那套只读体检命令摸一遍底：

```bash title="网络排障的第一组只读命令" frame="terminal" showLineNumbers=false
cat /etc/os-release
ip -br link
ip -br addr
ip route
resolvectl status
ss -s
```

如果是通过 SSH 远程管机器，改 Netplan 前先把后路准备好：确认虚拟机控制台、云厂商串口或者救援入口都能打开。网络配歪了一断连，SSH 可就帮不上忙了。

### 改 Netplan 的稳妥套路：先 generate，再 try，最后 apply

一份典型的静态 IPv4 配置长这样：

```yaml title="/etc/netplan/60-static.yaml"
network:
  version: 2
  renderer: networkd
  ethernets:
    ens18:
      dhcp4: false
      addresses:
        - 192.0.2.20/24
      routes:
        - to: default
          via: 192.0.2.1
      nameservers:
        addresses:
          - 192.0.2.53
          - 1.1.1.1
```

这里的 `192.0.2.0/24` 是文档示例网段，照抄到生产服务器肯定跑不通。真实的地址、网关、DNS 和路由得按云平台或机房给的参数填；网卡名先拿 `ip -br link` 或 `networkctl list` 看一眼，现在的机器早就不一定叫 `eth0` 了。

改之前顺手备个份、把文件权限收紧到 `600`，再跑一次 `netplan generate`：

```bash
sudo cp --preserve=mode,ownership,timestamps \
    /etc/netplan/60-static.yaml /etc/netplan/60-static.yaml.before
sudoedit /etc/netplan/60-static.yaml
sudo chmod 600 /etc/netplan/60-static.yaml
sudo netplan generate
```

`netplan generate` 只生成后端配置，不会动当前网络，拿来查 YAML 结构和缩进很安全。没报错后再上 `netplan try`：

```bash
sudo netplan try
```

`netplan try` 会临时切到新配置并等你确认；要是 SSH 在确认前断了，它会自动滚回旧配置。不过具体行为仍要以当前版本的命令输出和控制台状态为准，备份照样得留，别把自动回滚当成不用备份的理由。确认连接稳了，再用 `netplan apply` 正式生效，顺手把网卡、地址、路由和 DNS 核一遍：

```bash
sudo netplan apply
networkctl status ens18
ip -br addr show dev ens18
ip route
resolvectl status ens18
```

还有个容易漏掉的细节：`/etc/netplan/` 下如果有好几份 YAML，它们会一起参与生成，文件名通常决定了覆盖顺序。排障时记得把整个目录扫一遍，别只盯着自己刚改的那份：

```bash
sudo find /etc/netplan -maxdepth 1 -type f -name '*.yaml' -print
sudo grep -RInE 'renderer:|addresses:|routes:|nameservers:|dhcp' /etc/netplan
```

另外，`/run/systemd/network/` 里的文件都是 Netplan 生成出来的运行时产物。想改持久配置得回 `/etc/netplan/` 改 YAML，直接手改 `/run/` 下面的话，下次 `netplan generate` 或重启就可能被刷回原样。

## 六步分层排障

### 先记清现象，再从底往上逐层查

![从链路到应用的六步网络排障决策树](./images/net-troubleshoot/network-triage.svg)

收到「外面连不上」的反馈，先花半分钟把现场信息记全：

- 访问的域名以及实际解析出来的 IP；
- 目标端口和协议；
- 客户端在哪个网络里；
- 出错时间和报错类型（秒拒、一直超时，还是握手成功后返回 HTTP 错误）。

记完顺着网络栈从底往上走六步：

1. 链路：网卡在不在、起没起来、有没有 carrier。
2. 地址：接口上的 IPv4/IPv6 地址和前缀对不对。
3. 路由：去目标地址走哪张网卡、下一跳是谁、选了哪个源地址。
4. 邻居与 DNS：二层邻居解析正不正常，域名查出来的答案对不对。
5. 防火墙与报文：本机规则有没有拦，SYN 包到底进没进网卡。
6. 应用：哪个进程在监听、绑在哪个地址上、吐出来的响应对不对。

每一层都拿证据说话。第 3 步要是已经看出路由歪了，先把路由修好，没必要去折腾 TCP 缓冲区；第 6 步发现服务只绑了回环地址，也就不用继续跟 DNS 较劲了。

### 第 1 步：链路和接口

```bash title="确认设备、管理状态和物理 carrier" frame="terminal" showLineNumbers=false
ip -br link
ip link show dev ens18
cat /sys/class/net/ens18/operstate
cat /sys/class/net/ens18/carrier 2>/dev/null || true
networkctl status ens18
```

这里分清两个状态：`UP` 是管理层面把网卡启用了，`carrier` 才更接近物理网线或虚拟链路真的接通。虚拟机网卡要是没 carrier，多半得去查虚拟交换机、云安全组、网卡连接状态或实例网络配置；接口在但显示 `DOWN`，就先回头看 Netplan 和 `systemd-networkd` 的状态。

拿不准接口名时，可以一起核对一下：

```bash
ip -br link
networkctl list
udevadm info /sys/class/net/ens18
```

接口名和配置对不上时，先核对当前的命名策略、云平台网卡和 Netplan 文件里写的是不是同一个名字，顺着实际名字改配置比硬去重命名接口稳妥得多。

### 第 2 步：地址和前缀

```bash title="核对接口上的地址和前缀" frame="terminal" showLineNumbers=false
ip -br addr show dev ens18
ip addr show dev ens18
ip -4 addr show dev ens18
ip -6 addr show dev ens18
```

`192.0.2.20/24` 里的 `/24` 说明前 24 bits 是网络部分。IP 看着没错但前缀写歪了，内核照样会把本地网段和网关判断错。地址冲突、少了 IPv6 link-local 地址，或者把 IP 挂错到另一块网卡上，也都会在后面引发一堆怪现象。

这一步先把地址老老实实核对清楚，再挑明确目标继续往上测。光靠一句 `ping 8.8.8.8` 验不出地址对不对——`ping` 一路牵扯路由、邻居、对端 ICMP 策略和本机防火墙，哪一环卡了都会超时。

### 第 3 步：路由和源地址

```bash title="让内核直接回答会怎么走" frame="terminal" showLineNumbers=false
ip route
ip -4 route
ip -6 route
ip route get 1.1.1.1
ip route get 192.0.2.1
ip -6 route get 2606:4700:4700::1111
```

`ip route get` 排障时特别顺手：它不是干巴巴把整张路由表打印出来，而是让内核拿指定目的地址真查一遍路由。[^ip] 输出里的 `dev`、`via` 和 `src` 直接告诉你走哪块网卡、下一跳是谁、挑了哪个源地址。多网卡机器想指定源地址或查策略路由，加上 `ip route get TARGET from SOURCE` 就行。

查路由时有四处容易想当然，顺手多确认一眼：

- 配了 `default` 路由只管去程，对端回包的回程路由还是可能走岔。
- 能通网关只说明本地这一跳没问题，公网或目标服务能不能到还得往后查。
- 路由表里写着目标网段，二层 ARP/NDP 未必已经把下一跳解析出来。
- IPv4 走得顺，IPv6 这边还是可能缺默认路由。

真查出来路由不对，直接去修 Netplan 的 `routes`、DHCP 或云平台路由表，改 TCP 重试参数治不了路由的病。

### 第 4 步：邻居和 DNS

先看二层邻居表：

```bash title="检查 ARP / NDP 邻居状态" frame="terminal" showLineNumbers=false
ip neigh show dev ens18
ip -6 neigh show dev ens18
ip neigh get 192.0.2.1 dev ens18
```

邻居状态常见有 `REACHABLE`、`STALE`、`DELAY`、`PROBE` 和 `FAILED`。看到 `FAILED` 基本就是二层解析或通信阶段出问题了；看到 `STALE` 倒不用慌，它只是说明缓存放久了、等下一次发包时内核会顺手重新确认一下，本身不算故障。

再看 DNS 解析：

```bash title="查看 resolved 运行状态并分别查询" frame="terminal" showLineNumbers=false
resolvectl status
resolvectl dns
resolvectl domain
resolvectl query example.com
resolvectl query --legend=no example.com
getent ahosts example.com
```

`resolvectl status` 能按网卡链路把各自的 DNS 服务器和搜索域列出来。查域名时两条命令各有分工：`resolvectl query` 直接走 `systemd-resolved` 路径，`getent ahosts` 走系统的 NSS 配置。要是两边查出来的答案不一样，顺着去翻 `/etc/nsswitch.conf` 和本机 resolver 配置。

Ubuntu 用 `systemd-resolved` 时，`/etc/resolv.conf` 往往是个指向 `/run/systemd/resolve/` 下文件的软链接。动手前先看清它归谁管，别直接覆盖：

```bash
ls -l /etc/resolv.conf
readlink -f /etc/resolv.conf
cat /etc/resolv.conf
systemctl status systemd-resolved --no-pager
```

不同部署模式可能跑的是 stub listener、uplink 文件或其他本地 resolver。文件里写着 `nameserver 127.0.0.53` 只说明应用把请求交给了本机 stub，上游 DNS 到底通不通，还得看 `resolvectl status` 里的实际上游，并用 `resolvectl query` 实测。

顺带提一句：云主机上别图省事把 `/etc/resolv.conf` 改成某个公共 DNS 当「修复」。只要它归 `systemd-resolved`、NetworkManager、云初始化或配置管理器管，手工改完迟早会被刷回去，还容易绕过云平台内部域名、服务发现、分裂 DNS 或 VPN DNS。真要调 DNS，回到 Netplan、`resolved` 或对应的配置入口改。

### 第 5 步：防火墙和线上报文

走到这一步先看本机策略，顺手把「端口被拒」和「一直超时」分开看：

```bash
sudo nft list ruleset
sudo ufw status verbose 2>/dev/null || true
```

防火墙安全基线留到第 16 篇系统展开，排障时只要搞清三件事：目标端口有没有被规则丢弃或拒绝、规则计数涨没涨、请求报文到底进没进网卡。

用 `tcpdump` 抓证据时，先把网卡和过滤条件收窄：

```bash title="抓取一个 TCP 端口的短时证据" frame="terminal" showLineNumbers=false
sudo tcpdump -i ens18 -nn -s 128 \
    'tcp port 8080 and (tcp[tcpflags] & (tcp-syn|tcp-fin|tcp-rst) != 0)'
```

需要保存成 pcap 发给同事细看时，可以这样写：

```bash
sudo tcpdump -i any -nn -s 0 -w /tmp/server-8080.pcap \
    'host 198.51.100.10 and tcp port 8080'
tcpdump -nn -r /tmp/server-8080.pcap | sed -n '1,40p'
```

`-nn` 把反向 DNS 和服务名解析关掉，省得抓包工具自己再发一堆查询。想先确认包到底有没有到本机，用 `-i any` 很省事；真要看某块物理网卡的方向和 VLAN 细节，再换成具体网卡名。[^tcpdump]

盯着 TCP 建连那几个包，锅基本就能划清：

- 只看到客户端 SYN，没见 SYN-ACK：重点查监听地址、回程路由、入口防火墙和云安全组。
- SYN、SYN-ACK、ACK 三次握手都齐了，但 HTTP 报错：网络层已经过关，直接转向应用、反向代理和日志。
- 马上回了个 RST：常见就三种情况，没人监听、应用主动拒绝，或者防火墙规则配的是 `reject`。
- 连请求包的影子都没抓到：要么客户端连的目标 IP 压根不是这台机器，要么流量进主机之前就被拦截了。

### 第 6 步：socket、进程和服务

```bash title="确认谁监听了端口，以及监听在哪个地址" frame="terminal" showLineNumbers=false
sudo ss -ltnp
sudo ss -lunp
sudo ss -ltnp 'sport = :8080'
sudo ss -s
sudo lsof -nP -iTCP:8080 -sTCP:LISTEN
```

`ss` 输出的监听地址看着像，实际放行范围差得挺远：

| 监听地址 | 常见含义 |
|---|---|
| `127.0.0.1:8080` | 只接受本机回环连接 |
| `0.0.0.0:8080` | 接受本机 IPv4 地址上的连接，仍受防火墙影响 |
| `[::1]:8080` | 只接受 IPv6 回环连接 |
| `[::]:8080` | 视 `bindv6only` 和应用行为而定，未必覆盖所有 IPv4 |
| `192.0.2.20:8080` | 只接受该地址所在接口的连接 |

看已经建立的 TCP 连接，用 `ss -tin` 能把状态和部分内核统计一起拉出来：

```bash
sudo ss -tin
sudo ss -ti dst 198.51.100.10
sudo ss -o state time-wait
```

输出里的 `rtt`、拥塞窗口、重传和队列信息用来看「当下这条连接怎么了」很管用，拿来做长期性能定论就太片面了。连接队列、文件描述符和服务端高并发参数，留到第 13 篇接着聊。

定位到监听进程后，回到 `systemd` 把服务状态、日志和真实启动参数对一遍：

```bash
systemctl status my-app.service --full --no-pager
journalctl -u my-app.service -b -n 100 --no-pager
systemctl show my-app.service -p ExecStart -p MainPID -p FragmentPath
sudo ss -ltnp | grep ':8080'
```

应用日志里写「启动成功」往往只说明进程初始化完成了，到底监听在哪个地址和端口得看 `ss -ltnp`，实际跑的是哪个 Unit 和主进程得看 `systemctl show`，日志、socket 和抓包互相印证才靠得住。

如果查出来服务只绑了 `127.0.0.1`，通常就两种合理做法：

- 本来就是给同机 Nginx 或 Caddy 反代用的，保持回环监听就好，让反代对外监听公网地址。
- 确实需要其他机器直接访问，就把监听地址改成指定的内网地址或 `0.0.0.0`，再用防火墙限制来源。

别图省事为了「先让它通」把所有服务全改成 `0.0.0.0`，那样很容易把管理端口、调试端口或内部 API 暴露到不该出现的网络里。

## 动手做几个受控故障实验

### 实验一：服务只绑定 `127.0.0.1`

在隔离容器里起一个临时 HTTP 服务：

```bash
python3 -m http.server 18080 --bind 127.0.0.1
```

开另一个 Shell 观察：

```bash
ss -ltnp 'sport = :18080'
ip -4 -br addr
curl -v http://127.0.0.1:18080/
curl -v http://<本机非回环地址>:18080/
```

预期很直接：第一条 `curl` 成功，第二条失败。比起干巴巴一句「`curl` 不通」，`ss` 里那行 `127.0.0.1:18080` 一下就把根因指出来了。修的时候改应用绑定地址或者配本机反向代理转发就行，压根不用动默认路由。

### 实验二：本机防火墙拦截端口

下面这几条 `nft` 规则只在隔离测试环境里跑。动手前先保存现有规则，测完把新建的测试表删干净：

```bash
sudo nft list ruleset > /tmp/nft.before
sudo nft add table inet lab_filter
sudo nft 'add chain inet lab_filter input { type filter hook input priority 0; policy accept; }'
sudo nft add rule inet lab_filter input tcp dport 18081 counter drop
sudo nft list ruleset
```

让服务监听 `0.0.0.0:18081` 再从客户端去连，就能复现典型超时：`ss` 里监听好好的，`tcpdump` 也可能看得到 SYN 进网卡，但因为 `drop` 规则一声不吭把包扔了，客户端只能等到超时。测完立刻删掉实验表：

```bash
sudo nft delete table inet lab_filter
sudo nft list ruleset
```

放到生产机器上，如果防火墙本来由 UFW、云安全组、容器网络或其他管理器托管，别直接拿手工 `nft` 规则往上盖，先弄清真正的规则所有者，去对应的管理入口修改。

### 实验三：用 `tcpdump` 证明请求到没到

起一个临时服务，同时在回环口抓包：

```bash
sudo tcpdump -i lo -nn -c 4 -w /tmp/loopback.pcap 'tcp port 18082' &
capture=$!
python3 -m http.server 18082 --bind 127.0.0.1 &
server=$!
curl --silent http://127.0.0.1:18082/ >/dev/null
kill "$server" 2>/dev/null || true
wait "$capture" 2>/dev/null || true
tcpdump -nn -r /tmp/loopback.pcap
```

跑通后，pcap 里能清清楚楚看到 SYN、SYN-ACK、ACK 和后续数据包，「应用正常响应」和「报文确实经过了接口」一下就对上了。线上抓包记得收紧时间、接口、主机和端口，别把密码、Cookie 或其他敏感业务数据存进文件里。

### 补充实验：错误 DNS 上游

不动系统 resolver，直接向文档保留地址发一次查询：

```bash
dig +time=1 +tries=1 @203.0.113.53 example.com A
```

这里超时只说明当前测试环境连不上这个地址，不能据此判断生产 DNS 出了故障。线上真查 DNS 问题，按这套命令往下捋：

```bash
resolvectl status
resolvectl query example.com
ip route get <DNS服务器IP>
sudo tcpdump -i any -nn 'port 53'
```

顺着结果分流很干脆：DNS 请求压根没离开主机，查 `resolved`、路由和防火墙；出去了却没回应，查上游服务器、网络 ACL 和回程路径；有回应但答案不对，查搜索域、分裂 DNS 和本地缓存。

:::warning[远程 SSH 改 Netplan，别直接盲敲 `netplan apply`]
写错默认路由、网关、接口名，甚至 YAML 缩进偏了一格，都可能直接把当前 SSH 断开。改配置前先备份，优先用 `netplan try` 过渡，同时确认控制台或救援入口可用。即便有 `netplan try`，它也兜不住所有翻车情况，生产变更还是得留好回滚步骤。
:::

## 回到内核视角：这些观测点怎么串起来

![应用、socket、路由邻居与线上报文的三个观测视角](./images/net-troubleshoot/socket-packet-observation.svg)

应用调用 `bind()` 和 `listen()` 后，内核就建起监听 socket；远端 SYN 过来，TCP 状态机把连接放进监听队列，等应用用 `accept()` 接走。`ss` 就是直接从内核 socket 状态里把监听地址、归属进程和 TCP 统计读出来的。[^ss]

出站连接调用 `connect()` 时，内核拿目标地址查 FIB，敲定出口设备、下一跳和源地址。如果下一跳还缺二层 Ethernet 地址，就走 ARP 或 NDP 把邻居信息补齐。`ip route get`、`ip neigh` 和 `tcpdump` 干的事，正好分别从路由决策、邻居缓存和接口报文三个角度切入这条路径。

用户态工具跟内核网络对象打交道，走的是 Netlink 这条通道。[^netlink] `ip`、`systemd-networkd`、NetworkManager 都在靠它读写 link、address、route、neigh 这些对象。硬盘上的配置文件只是静态声明，Netlink 里的对象才是内核此刻的状态——两边对不上时，查的其实就是「最后是谁改过内核状态」。

协议报文字段和 TCP 状态机细节这篇就不重复展开了。想继续往下追 Ethernet、ARP、IPv4、路由、TCP 握手和 DNS 的报文细节，可以回看站内《从 OpenWRT 到计网》的链路、地址、DNS、TCP 与防火墙几篇。

## 排障时容易踩的几个坑

### `ping` 不通，跟业务端口通不通没必然关系

`ping` 走的是 ICMP，服务走的是 TCP 或 UDP。很多机器直接禁了 ICMP，HTTP 照样跑得好好的；反过来，TCP 被防火墙拦了，`ping` 照样能通。想测目标端口，直接上 `nc` 或 `curl`：

```bash
nc -vz -w 2 <server-ip> 8080
curl -v --connect-timeout 3 http://<server-ip>:8080/
```

### 别把 `Connection refused` 和超时混着查

立刻返回 `Connection refused`，通常意味着对端很快回了个 TCP RST——路多半是通的，问题出在端口没人监听，或者防火墙主动 `reject`。一直等到超时，才更可能是路由、邻居、防火墙静默 `drop`、云安全组或回程路径卡住了。拿不准时直接抓个包确认，别对着报错文案猜。

### DNS 能解析，跟业务端口能连上是两码事

DNS 经常走独立的服务器、接口、缓存和防火墙策略。域名能解出来，目标 TCP 端口照样可能关着；反过来，域名挂了，直接连已知 IP 也未必不通。排查时把域名解析、路由和目标端口拆开各自测，省得互相带偏。

## 小结与下一篇

查服务器网络问题，顺着六层从底往上捋最省心：链路、地址、路由、邻居与 DNS、防火墙与报文、应用 socket。`ip link` 和 `ip addr` 确认网卡和地址，`ip route get` 问内核打算怎么走，`resolvectl` 看 DNS 怎么解析，`ss` 查谁在监听，`tcpdump` 直接看包到底进没进网卡。

配置侧记牢三层分工就行：Netplan YAML 是静态声明，`systemd-networkd` 和 `systemd-resolved` 负责落地，Netlink 把改动同步进内核。出错先查内核此刻的运行时状态，定位准了再回配置源改，远程动手前拿 `netplan try` 和控制台保个底。

端口能连上只是第一步。下一篇《服务端网络进阶：反向代理与内核网络参数》会接着往上走：聊聊为什么线上架构普遍把 TLS、静态文件和公网入口交给 Nginx 或 Caddy，以及连接队列、文件描述符和 `sysctl` 参数怎么看着证据调。

[^netplan]: Netplan 官方文档：[网络配置参考](https://netplan.readthedocs.io/en/stable/netplan-yaml/)、[`netplan generate`](https://netplan.readthedocs.io/en/stable/cli/)、[`netplan try`](https://netplan.readthedocs.io/en/stable/cli/) 和 [`netplan apply`](https://netplan.readthedocs.io/en/stable/cli/)。
[^networkd]: systemd [`systemd-networkd.service(8)`](https://www.freedesktop.org/software/systemd/man/latest/systemd-networkd.service.html) 与 [`networkctl(1)`](https://www.freedesktop.org/software/systemd/man/latest/networkctl.html)，见链路、地址、路由的网络管理。
[^resolved]: systemd [`systemd-resolved.service(8)`](https://www.freedesktop.org/software/systemd/man/latest/systemd-resolved.service.html) 与 [`resolvectl(1)`](https://www.freedesktop.org/software/systemd/man/latest/resolvectl.html)，见 stub、链路 DNS、缓存和查询。
[^ip]: iproute2 [`ip(8)`](https://man7.org/linux/man-pages/man8/ip.8.html)、[`ip-route(8)`](https://man7.org/linux/man-pages/man8/ip-route.8.html) 和 [`ip-neighbour(8)`](https://man7.org/linux/man-pages/man8/ip-neighbour.8.html)，见 link、address、route 和 neighbor 状态。
[^ss]: iproute2 [`ss(8)`](https://man7.org/linux/man-pages/man8/ss.8.html)，见监听 socket、进程关联、TCP 状态和统计信息。
[^tcpdump]: tcpdump [`tcpdump(8)`](https://www.tcpdump.org/manpages/tcpdump.1.html)，见接口选择、BPF 过滤、数字输出和 pcap 读写。
[^netlink]: Linux Kernel [Netlink](https://docs.kernel.org/userspace-api/netlink/intro.html)，见用户态与内核网络对象之间的消息接口。
