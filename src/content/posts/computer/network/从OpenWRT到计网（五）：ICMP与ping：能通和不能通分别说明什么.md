---
title: "从OpenWRT到计网（五）：ICMP与ping：能通和不能通分别说明什么"
published: 2026-12-06
section: blog
description: "拆开一对 ICMP Echo 报文，看懂不可达、超时和 traceroute，再对照 OpenWrt 的诊断工具，分清地址有回应、端口能连接和服务可用。"
tags: [OpenWrt, Linux, 计算机网络, IPv4, ICMP, ping]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

平时排查网络经常碰见两种怪事：一种是 `ping` 得通服务器，浏览器却打不开网页；另一种正好反过来，网页刷得飞快，`ping` 过去却一直超时。原因其实很简单——`ping` 等的是对方内核回一条 ICMP 应答，浏览器等的是对方服务器上的网页程序吐内容，两边走的本来就不是同一层。

[上一篇](/posts/computer/network/从openwrt到计网四路由arp与下一跳数据究竟交给谁/)把路由选路和 ARP 换 MAC 理顺了。包顺利发出去之后，发包这头怎么知道它到底有没有送到、半路有没有被丢？把 `ping` 当成一次「点名问答」来看，结果无非三种：对方答到了、半路有人报错说送不到，或者干脆石沉大海。

## ping 发出去的是什么

平时敲 `ping`，发出去的叫 ICMP Echo Request（回显请求）。在 IPv4 首部里，`Protocol`（协议号）填 `1`，紧接着后面就是 ICMP 报文——它压根不走 TCP 或 UDP，所以 `ping` 没有「端口号」这个概念。对方主机收到这条请求后，会新包一个 Echo Reply（回显应答）发回来；注意这个回包是一个全新的 IPv4 包，照样要查对方的路由表才能送回来。[^icmp]

![ICMP Echo 报文的 Type、Code、校验和、标识符、序号与数据](./images/openwrt/icmp-ping/icmp-echo-format.svg)

| 字段 | 长度 | 在 Echo 报文里的作用 |
| --- | --- | --- |
| Type | 1 字节 | `8` 是请求，`0` 是应答。 |
| Code | 1 字节 | 用来做二次细分；Echo 请求和应答都填 `0`。 |
| Checksum | 2 字节 | 校验整条 ICMP 报文（含后面的数据）；计算时先把它自己当成 `0`，不管外层 IPv4 首部。 |
| Identifier | 2 字节 | 相当于这一轮探测的「批号」，帮发包程序认出哪个应答是自己的。 |
| Sequence Number | 2 字节 | 同一组 `ping` 里的第几次请求，终端里印出来的 `icmp_seq` 就是它。 |
| Data | 可变 | 随便塞一段数据（很多实现会顺手填发送时间戳用来算延迟），对方会原封不动带回来。 |

`Type`、`Code`、`Checksum` 是所有 ICMP 消息通用的前 4 个字节，后面怎么读要看 `Type`。对于 `ping` 用的 Echo 请求和应答，紧跟的 4 个字节就是 Identifier（2 字节）和 Sequence Number（2 字节），多字节按高位在前的网络字节序读。[^icmp]

![电脑 A 发出 Echo Request，目标 B 回送带相同 Identifier 和 Sequence Number 的 Echo Reply](./images/openwrt/icmp-ping/icmp-echo-exchange.svg)

假设 A 发了一条 `ID=42, Seq=1` 的请求，B 回复时只要把 `Type` 改成 `0`、重算一下校验和，把原来的 `ID`、`Seq` 和数据原样带回来就行。A 收到后一核对 `ID` 和 `Seq`，就知道这是刚才那次提问的回音。

顺带看懂 `ping` 输出里的两个常见数字：一个是 `time=`，它记录的是从发出请求到收回回音的**往返总耗时（RTT）**；另一个是 `ttl=`，它是**回包到达你电脑时**外层 IPv4 的 TTL，因为回包是对方新发的，初始 TTL 和回来的路都可能跟去程不同。[^icmp] [^routers] [^busybox]

## 不可达和超时是两种结果

当路由器或目标主机明确知道「这包我送不出去」，往往会往回发一条 ICMP 差错，告诉发包方为什么失败。比如路由器查不到去目标网段的路由，或者目标主机收到了 UDP 包却发现那个端口根本没人监听——这两种报错都叫 `Destination Unreachable`（目的地不可达，`Type 3`），只是靠不同的 `Code` 区分死因。[^icmp] [^routers]

| IPv4 ICMP 报文 | Type / Code | 收到它时先看什么 |
| --- | --- | --- |
| Network Unreachable | `3 / 0` | 连目标网段的路由都没有。先看是谁发的这条报错，再去查那台设备的路由表。 |
| Host Unreachable | `3 / 1` | 路由到了这一跳，但找不到目标主机本身（比如局域网内 ARP 问不到 MAC）。 |
| Port Unreachable | `3 / 3` | 包已经送到目标主机了，但对应的 UDP 端口没人监听，或者被防火墙主动拒绝了。 |
| Fragmentation Needed | `3 / 4` | 下一段链路 MTU 太小塞不下这个包，而包头又写了 `DF=1` 不许分片。小包能过、大包卡住时多半就是它。 |
| Time Exceeded | `11 / 0` | 包在半路耗尽了 TTL，路由器只好扔掉并往回通知「超时了」。 |

屏幕上跳出 `From ... Destination Host Unreachable` 时，**先盯紧 `From` 后面的 IP 是谁**，比看后面的报错文字更有用。因为报错的可能是半路的某台路由器，也可能是你自己的电脑——比如电脑连网关的 MAC 都没 ARP 出来，就会直接由你自己的机器报一个 `From <本机 IP>` 的不可达，数据包压根没出过门（有时内核还会直接通过 socket 报错返回给 `ping` 命令，网线上甚至抓不到 ICMP 包）。[^routers] [^linux-ping]

至于 `Request timed out`（或者干脆只看到 `100% packet loss` 没有任何报错），说明在等待时间里什么回音也没等到。请求可能被防火墙悄悄丢了，可能对方禁了 `ping` 装聋作哑，也可能是包送到了、回来的路断了。**单靠一次超时，猜不出包究竟卡在去程还是回程。** 另外很多路由器和防火墙会对 ICMP 限速甚至直接过滤。[^icmp] [^routers]

## traceroute 怎么让中途的路由器说话

既然路由器每转发一跳就会把 TTL 减 1，那只要故意发一个 TTL 很小的包，就能逼着半路的路由器开口报错。`traceroute` 玩的就是这个办法：第一轮把探测包的初始 TTL 设为 `1`，包走到第一台转发路由器时 TTL 就耗尽了，路由器只好丢掉它，并往回送一条 `Time Exceeded`（`Type 11 / Code 0`）——顺便把自己的 IP 暴露在了外层源地址里。接着再发初始 TTL 为 `2` 的包，让它停在第二台路由器手里。这样一轮轮把 TTL 往上加，沿途的路由器就会挨个现身，直到探测送到终点。[^routers] [^traceroute]

![TTL 耗尽后，路由器发送独立的 ICMP Time Exceeded，并引用原探测包的一部分](./images/openwrt/icmp-ping/icmp-time-exceeded.svg)

注意看这条报错包里套着两层首部：外层是路由器发回来的 IPv4 头（源 IP 就是这台路由器）；ICMP 肚子里还原样夹着刚才那个「死掉的原探测包」的 IPv4 首部和开头 8 字节负载。如果是 UDP 探测，这 8 字节刚好就是 UDP 的源端口和目的端口，`traceroute` 正是靠它对上「这是第几轮、哪个探测触发的超时」。[^icmp] [^routers] [^traceroute]

怎么知道探测终于摸到终点了呢？BusyBox 的 IPv4 `traceroute` 默认发的是 UDP 包，而且故意挑了一个目标机器几乎不可能监听的高端口；包送到终点后，目标主机回一个 `Port Unreachable`（`Type 3 / Code 3`），`traceroute` 看见这个报错就知道「已经摸到本人了」。要是加上 `-I` 参数，它就改发 ICMP Echo Request，终点的信号也就变成了 Echo Reply。所以同一个地址，有时 `ping` 通但 `traceroute` 卡在终点前，或者反过来，往往是因为两者用的协议（ICMP 还是 UDP）被防火墙区别对待了。[^traceroute]

看到中间某一跳打出三颗星 `* * *`，只说明那台路由器没有回 ICMP 超时报错，不代表路由在这一跳断了。只要后面几跳又能正常打印出 IP 和耗时，就说明那台路由器其实老老实实帮你把包转过去了，只是它被配置成不回 ICMP 差错而已。另外每一行打印的毫秒数都是「从你电脑到那台路由器再回来」的往返耗时，因为前后两跳来回走的路由未必一致、路由器处理 ICMP 报错的快慢也不同，别把第 `N` 跳和第 `N-1` 跳的时间直接相减当成那段链路的延迟。[^routers] [^traceroute]

## 在 OpenWrt 上看，谁发出的探测

打开 LuCI 的「网络 → 网络诊断」，页面上摆着 Ping、Traceroute 和 NSLookup 三个工具：Ping 测地址通不通，Traceroute 看半路经过了谁，NSLookup 查域名解析。虽然你在电脑浏览器里点按钮，但命令其实是在 OpenWrt 路由器本机上跑完再把结果贴回网页的。[^luci]

![LuCI 网络诊断页上的 IPv4 Ping、IPv4 Traceroute 和 NSLookup](./images/openwrt/icmp-ping/luci-network-diagnostics.webp)

这就很容易让人踩一个坑：假如远端 B 在路由器外面，你在 LuCI 网页里点 Ping 能通 B，测出来的只是「OpenWrt → B」这条路没问题；而电脑 A 自己敲 `ping B`，走的是「A → OpenWrt → B」经过三层转发的路。两边不但多了一段内网转发，用的源 IP 和撞上的防火墙规则链也不一样。路由器自己能通，不代表电脑就能通。[^luci] [^firewall]

![电脑到远端的包经过路由器转发，LuCI 的包直接从 OpenWrt 发出](./images/openwrt/icmp-ping/icmp-probe-origins.svg)

看 OpenWrt 防火墙规则时，也要分清「发给路由器自己的」和「穿过路由器转发的」。拿默认配置里自带的 `Allow-Ping` 来说，它只写着 `src = wan`、`proto = icmp`、`icmp_type = echo-request`、`target = ACCEPT`，没有写 `dest`。在 OpenWrt 防火墙里，没写 `dest` 的规则管的是**发给路由器本机**的流量（Input 链）。[^firewall] [^default-firewall]

## 从 ping 命令走到 Linux 内核

### 用户态怎样交出 Echo Request

想知道手头系统用的是哪个 `ping`，可以跑一下 `readlink -f "$(command -v ping)"`——在 OpenWrt 上它通常指向 `/bin/busybox`。BusyBox 版的 IPv4 `ping` 默认开一个 `SOCK_RAW`、`IPPROTO_ICMP` 的原始套接字，自己拼好 Echo 首部和数据，直接 `sendto()` 扔给内核；收到回包后，再跳过外层 IPv4 首部去核对 ICMP 类型和 Identifier。而桌面 Linux 常用的 `iputils` 版 `ping` 则会优先尝试开 `SOCK_DGRAM`、`IPPROTO_ICMP` 套接字（这样普通用户不用 root 权限也能 `ping`），不行再退回 `SOCK_RAW`。注意这里的 `SOCK_DGRAM` 只是说「按数据报方式收发」，底层协议依然是 `IPPROTO_ICMP`，不会变成 UDP。[^busybox] [^iputils]

### Echo Request 到达本机后谁回答

收到 Echo Request 后，对方并不需要跑一个专门的「ping 服务端程序」来应答，这活全归 Linux 内核自己包办。

当路由判定目的 IP 就是本机时，包通过本地交付走进 `icmp_rcv()`。内核校验完长度和校验和，认出是 Echo Request 就交给 `icmp_echo()`：只要 `net.ipv4.icmp_echo_ignore_all` 没被设成 `1`（也就是没开启禁 ping），它就会原样保留 Identifier、Sequence 和数据，把类型改成 Echo Reply，交由 `icmp_reply()` 查路由发回去。[^linux-input] [^linux-icmp]

至于发包方这边怎么收回应答：`iputils` 走 `SOCK_DGRAM` 的话，内核里的 `ping_rcv()` 会按 Identifier 直接把应答塞回对应的 socket；BusyBox 走 `SOCK_RAW` 的话，则由它自己在用户态挑出属于自己的回包。整个收发和转发分支串起来就这几站：[^linux-input] [^linux-icmp] [^linux-ping] [^busybox]

```text
目标地址在本机
  ip_local_deliver()
  └─ icmp_rcv()
     ├─ Echo Request → icmp_echo() → icmp_reply()
     └─ Echo Reply   → ping_rcv() → ICMP 数据报 socket

目标地址在别处，需要转发
  ip_forward()
  ├─ TTL <= 1 → 发送 ICMP Time Exceeded，丢弃原包
  └─ TTL 足够 → 减少 TTL，继续走转发路径
```

顺着这张图看一眼下面的转发分支：`ip_forward()` 在减 TTL 之前会先判断 `ttl <= 1`。一旦命中，它就调 `icmp_send()` 往回发一条 `Type 11 / Code 0`（`ICMP_TIME_EXCEEDED` / `ICMP_EXC_TTL`），然后把原包扔掉。注意这只针对**需要继续转发给下一跳的包**——如果一个 `TTL=1` 的包目的地就是这台路由器自己，它会走上面的 `ip_local_deliver()` 正常收下，根本不会触发超时报错。[^linux-forward] [^routers]

## 从回环地址查到应用服务

按从近到远的顺序，自己敲一遍就能把上面几层全串起来。排查时先用纯数字 IP，免得 DNS 解析失败混进来捣乱：[^ip-route]

```sh
local_addr=192.0.2.23
gateway=192.0.2.1
target=198.51.100.80

# 回环和自己的地址都由本机处理，不经过网线
ping -c 1 127.0.0.1
ping -c 1 "$local_addr"

# 先用路由查询确认预计的出口和下一跳，再分别探测网关与远端
ip route get "$target"
ping -c 2 -W 1 "$gateway"
ping -c 2 -W 1 "$target"

# 让发往远端的探测在第一台转发路由器耗尽 TTL
ping -c 1 -W 1 -t 1 "$target"
```

只要内核的 `lo` 还在，哪怕网线拔了，`127.0.0.1` 照样能通；同理，机器自己身上的局域网 IP 也是内核直接本地交付的。所以能 `ping` 通自己身上的 IP，只说明本机协议栈没坏，不代表别的机器能连得上你。[^ip-route] [^loopback]

假设电脑和目标之间只隔了一台路由器，在电脑网卡上抓包，把普通 `ping` 和 `-t 1`（故意让 TTL=1）的抓包结果并排摆在一起，区别一眼就能看清：

```text
# 普通探测：应答保留了请求的 ID 和序号
192.0.2.23 > 198.51.100.80  ttl=64  type=8  code=0  id=1968  seq=1
198.51.100.80 > 192.0.2.23  ttl=63  type=0  code=0  id=1968  seq=1

# TTL=1 的探测：网关另发一个包，里面引用原来的请求
192.0.2.1 > 192.0.2.23      ttl=64  type=11 code=0
  引用：192.0.2.23 > 198.51.100.80  ttl=1  type=8
```

看最后两行：外层 `ttl=64` 是网关新造出来的差错包，里面夹着的 `ttl=1` 才是刚才被丢掉的那个探测。命令行收到这条包后，就会直接打印来自网关的 `Time to live exceeded`。而如果把目标服务器彻底禁 `ping`，半路不会有任何网关报错，只会看到请求石沉大海。

| 从哪里发起，测什么 | 观察到的结果 |
| --- | --- |
| 电脑探测回环、本机地址、网关 | 都收到 Echo Reply。 |
| 路由器和电脑分别探测目标 | 都收到 Echo Reply，但走的是两条不同的路径。 |
| 电脑用 `TTL=1` 探测目标 | 网关返回 `Time to live exceeded`。 |
| 目标未开启测试端口，电脑请求 HTTP | 同一地址的 `ping` 正常，HTTP 连接失败。 |
| 目标开启测试端口，并停止回答 Echo 请求 | `ping` 没有应答，HTTP 返回正文 `ok`。 |

条件允许的话，客户端和服务端两边同时开着 `tcpdump` 抓包，定位问题最快：客户端发了请求但服务端没收到，问题在去程；服务端收到了也回了包但客户端没收到，问题在回程；如果服务端根本没往外回，就检查目标机有没有开 `icmp_echo_ignore_all` 或防火墙拦截。抓包前别忘了选对网卡——测 `127.0.0.1` 得去抓 `lo`，盯死 `eth0` 肯定什么也看不到。[^linux-icmp] [^tcpdump]

```sh
# 替换接口名。在客户端观察 ICMP 请求、应答和差错，最多抓 8 个包
tcpdump -ni eth0 -vv -c 8 icmp

# 在提供服务的 Linux 主机上，确认谁在监听，以及绑定到哪个地址
ss -lntp 'sport = :18080'

# 回到客户端，直接请求测试服务，不经代理，验证响应正文
curl --noproxy '*' --connect-timeout 2 -fsS "http://$target:18080/"
```

看 `ss` 的监听地址时要留神：如果写着 `127.0.0.1:18080`，说明服务只绑在了回环口上，本机 `curl` 能通，局域网里的其他机器照样连不上；哪怕 `ss` 显示绑定了 `0.0.0.0:18080` 对外监听，也得用 `curl` 从客户端实际试一次，才算把路由、防火墙和端口全过了一遍。至于 `ping` 通了、TCP 端口也通了，网页还是打不开，那问题就挪到了更上层的 TLS 握手或 HTTP 状态码，跟 ICMP 已经没关系了。[^ss] [^curl]

到这里，`ping` 的定位就非常清楚了：它只回答「对方机器的 IP 层能不能通、愿不愿意回个话」。可真正上网用的是浏览器、SSH 或各种服务，它们还得靠传输层协议和端口号找到具体程序。下一篇，我们就从最轻巧的 UDP 开始往上走。

[^icmp]: [RFC 792：ICMPv4 的 Echo、Destination Unreachable 和 Time Exceeded](https://www.rfc-editor.org/rfc/rfc792.html)。
[^routers]: [RFC 1812：IPv4 路由器要求](https://www.rfc-editor.org/rfc/rfc1812.html)，见 4.3.2.3 至 4.3.2.8、4.3.3 与 5.3.1。
[^traceroute]: [BusyBox 的 `networking/traceroute.c`](https://github.com/mirror/busybox/blob/master/networking/traceroute.c)，见 `common_traceroute_main()` 与 `packet_ok()`。
[^luci]: [LuCI 的网络诊断页面 `diagnostics.js`](https://github.com/openwrt/luci/blob/master/modules/luci-mod-network/htdocs/luci-static/resources/view/network/diagnostics.js)，见 `handlePing()`、`handleTraceroute()` 与 `handleCommand()`。
[^firewall]: [OpenWrt 防火墙配置文档](https://openwrt.org/docs/guide-user/firewall/firewall_configuration)，见区域和通信规则。
[^default-firewall]: [OpenWrt 默认防火墙配置中的 `Allow-Ping`](https://github.com/openwrt/firewall4/blob/master/root/etc/config/firewall)。
[^busybox]: [BusyBox 的 `networking/ping.c`](https://github.com/mirror/busybox/blob/master/networking/ping.c)，见 `create_icmp_socket()`、`sendping4()` 与 `unpack4()`。
[^iputils]: [iputils 的 `ping/ping.c`](https://github.com/iputils/iputils/blob/master/ping/ping.c)，见 `create_socket()`。
[^linux-input]: Linux 的 [`ip_input.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_input.c) 和 [`af_inet.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/af_inet.c)，见 IPv4 本机交付和 ICMP 协议注册。
[^linux-icmp]: [Linux 的 `net/ipv4/icmp.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/icmp.c)，见 `icmp_rcv()`、`icmp_echo()`、`icmp_reply()` 与 `__icmp_send()`。
[^linux-ping]: [Linux 的 `net/ipv4/ping.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ping.c)，见 `ping_v4_sendmsg()`、`ping_err()` 与 `ping_rcv()`。
[^linux-forward]: [Linux 的 `net/ipv4/ip_forward.c`](https://github.com/torvalds/linux/blob/master/net/ipv4/ip_forward.c)，见 `ip_forward()` 与 `too_many_hops`。
[^ip-route]: [iproute2 的 `ip-route(8)` 手册](https://man7.org/linux/man-pages/man8/ip-route.8.html)，见 `local` 路由类型和 `ip route get`。
[^loopback]: [RFC 1122：互联网主机要求](https://www.rfc-editor.org/rfc/rfc1122.html#section-3.2.1.3)，见 IPv4 回环地址。
[^tcpdump]: [`tcpdump(1)`](https://www.tcpdump.org/manpages/tcpdump.1.html) 与 [`pcap-filter(7)`](https://www.tcpdump.org/manpages/pcap-filter.7.html)。
[^ss]: [iproute2 的 `ss(8)` 手册](https://git.kernel.org/pub/scm/network/iproute2/iproute2.git/tree/man/man8/ss.8)，见 `--listening` 和 `--processes`。
[^curl]: [curl 命令手册](https://curl.se/docs/manpage.html)，见 `--noproxy`、`--connect-timeout`、`--fail`。
