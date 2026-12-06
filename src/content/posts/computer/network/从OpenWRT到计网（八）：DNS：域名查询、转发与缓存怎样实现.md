---
title: "从OpenWRT到计网（八）：DNS：域名查询、转发与缓存怎样实现"
published: 2026-12-06
section: blog
description: "顺着一个 DNS 查询读懂报文、名称压缩、递归和转发，再用 dnsmasq 的日志区分本地应答与缓存。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, DNS, UDP]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

[DHCP](/posts/computer/network/从openwrt到计网七dhcp设备为什么能自动获得地址/) 可以把 OpenWrt 的 LAN 地址发给电脑当 DNS 服务器。于是电脑要找 `printer.home.arpa`，先问路由器；换成一个公网域名，也先问同一个地址。两条查询长得差不多，路由器为什么有时自己回答，有时把问题交给上游？

## 电脑、路由器和上游各在做什么

![电脑将 DNS 查询交给 OpenWrt，OpenWrt 可用本地记录或缓存应答，也可将查询转交上游递归解析器](./images/openwrt/dns/dns-roles.svg)

普通 DNS 客户端通常把问题交给配置好的解析器，请它给出最终结果。OpenWrt 常用的 `dnsmasq` 会先尝试用本地数据或缓存回答。需要上游帮助时，它把查询转发给所选的上游服务器，再把结果交还给客户端。电脑问的服务器和路由器问的服务器是两个配置入口。[^terminology] [^dnsmasq]

上游递归解析器在缓存未命中、又没有再转交其他解析器时，可以自己沿着 DNS 的委派查找。它从已知的服务器开始，按需向根、顶级域和下一级权威服务器发查询。沿途收到的可能是「去问这些服务器」的委派信息，直到有服务器给出答案或确认没有对应数据。解析器也会缓存委派，所以查询并不总是从根开始。`RD=1` 表示请求递归，`RA=1` 表示响应方提供递归服务；仅凭这两个标志看不出路由器这次有没有转发，更看不出上游查了几层。[^terminology] [^dns-wire]

## DNS 报文怎样读

![DNS 消息先放 12 字节首部，后面依次是问题、回答、权威和附加区](./images/openwrt/dns/dns-message.svg)

DNS 消息的固定首部是 12 字节。事务 ID 占 2 字节，用来对应查询和应答；标志区再占 2 字节，包含 `QR`（查询或响应）、`Opcode`、`AA`（权威应答）、`TC`（截断）、`RD`、`RA` 和基本的 `RCODE`。最后四个 16 位计数字段，分别告诉解析器后面的四个区各有多少条：问题（Question）、回答（Answer）、权威（Authority）和附加（Additional）。查询通常只有一个问题，但启用 EDNS 时，查询也能带附加区。[^dns-wire] [^edns]

问题由 `QNAME`、`QTYPE` 和 `QCLASS` 组成。`cache.example.test.` 的名字按「长度字节 + 标签」排开，末尾用 `00` 表示根标签；查 IPv4 地址时，`QTYPE` 是 `A`（`1`），通常使用 `IN` 类（`1`）。回答、权威和附加区可包含资源记录，布局是 `NAME`、`TYPE`、`CLASS`、`TTL`、`RDLENGTH` 和 `RDATA`。其中 `TTL` 占 4 字节，单位是秒；`RDLENGTH` 占 2 字节，告诉解析器如何跳到下一条记录。[^dns-wire]

| 记录类型 | `RDATA` 表示什么 |
| --- | --- |
| `A`、`AAAA` | 分别为 4 字节和 16 字节的 IP 地址 |
| `CNAME` | 这个名称指向的规范名称，仍可继续查目标的地址记录 |
| `NS` | 负责这一域的服务器名称，委派应答也会用到它 |
| `MX` | 邮件服务器名称及优先值，数值越小越优先 |
| `PTR` | 指向另一个域名，常用于反查 |
| `SOA` | 区域起始记录，包含序列号等参数，也参与确定负缓存的有效期 |

### `c0 0c` 为什么能代替一个名字

![应答中的名称指针 c0 0c 跳回 DNS 消息开头之后的第 12 字节，复用问题区里的名称](./images/openwrt/dns/dns-compression.svg)

假设问题紧接在固定首部之后，应答的第一条记录和它同名，就可以用 `c0 0c` 代替再写一遍名字。前两位 `11` 标明这是指针，剩下 14 位是偏移 `12`，从 **DNS 消息的第一个字节**起算。读取记录时，名称只在当前位置消耗这 2 字节，去偏移处读出名称之后，还得回到指针后面读 `TYPE`。在 TCP 上看同样的消息时，偏移也不会把外面的 2 字节长度前缀算进去。[^dns-wire] [^dns-tcp]

```text title="一条 A 应答记录的编码"
c0 0c        # NAME：引用问题区的名称
00 01 00 01  # TYPE=A，CLASS=IN
00 00 00 78  # TTL=120 秒，网络字节序
00 04        # RDLENGTH=4
c0 00 02 50  # 192.0.2.80
```

## 缓存里也会记「没有」

正缓存保存已得到的记录。比如转发器收到 `120` 秒的 TTL，两秒后再次从缓存应答，返回的剩余 TTL 可以是 `118`。客户端和上游也可能各有缓存，单看查询变快或 TTL 变小，不能确定是哪一层回答，最好再对照转发器日志。由 OpenWrt 自己配置的主机名来自本地数据，可以有自己的 `local_ttl`，不会因为连续查询就像转发缓存那样逐次递减。[^dns-wire] [^dnsmasq]

负缓存存的是「名字不存在」或「名字存在，但没有所查询的记录类型」。前者是 `NXDOMAIN`，可以用于该名字的其他类型查询；后者通常表现为 `NOERROR` 但没有该类型的答案，也叫 `NODATA`。比如只有 `A` 的名字，查 `AAAA` 时可能得到 `NODATA`。从权威应答保存这两类结果时，负缓存的 TTL 取 SOA 记录自身的 TTL 和 `SOA.MINIMUM` 的较小值。`SERVFAIL` 是解析失败，不证明名字不存在。[^negative] [^dns-failures]

## UDP 放不下时，还有 TCP

普通 DNS 可以用 UDP 或 TCP，服务端通常都在 `53` 端口。没有 EDNS 时，传统 DNS 的 UDP 消息上限是 512 字节；EDNS 通过附加区里 `TYPE=41` 的 `OPT` 伪记录通告可接收的 UDP 负载大小。这个数不是路径 MTU，也不能保证沿途不会分片或丢包。应答收到 `TC=1` 时，客户端通常改用 TCP 重问，以取得完整内容；它也可以一开始就用 TCP。[^dns-wire] [^edns] [^dns-tcp]

TCP 传递的是字节流，所以每条 DNS 消息前另有 2 字节长度字段。一条连接可以承载多条 DNS 消息，读取方按长度取完整一条，不能假定一次 `read()` 就返回一条应答。下一篇会讲 TCP 怎样把连接建起来。[^dns-tcp]

DNSSEC 让验证方能检查已签名 DNS 数据的来源与完整性，也支持验证否定应答，但不会加密查询。DoT 和 DoH 分别用 TLS 和 HTTPS 保护客户端到对应解析器的传输；它们与 DNSSEC 可以同时使用。`dig @某个地址` 查看的是这条命令指定的服务器。浏览器可能命中自己的缓存，或使用另一个加密解析器，不能用 `dig` 的结果直接推断浏览器走的路径。[^dnssec] [^dot] [^doh] [^dig]

## OpenWrt 上应该看哪项设置

![LuCI 的 DHCP/DNS 限制页显示 EDNS0 负载、并发查询、缓存容量和 TTL 的配置项](./images/openwrt/dns/luci-dns-limits.png)

OpenWrt 的「网络 → DHCP/DNS」里，转发、本地主机映射和缓存限制各管一段。WAN 上的「自动获取 DNS 服务器」决定是否采用 WAN 获得的 DNS；LAN 设备最终问谁，要看它收到或自行配置的 DNS 地址。对使用 `dnsmasq` 的 OpenWrt，可以按这几组字段追到实际配置：[^openwrt] [^luci] [^wan]

| 想确认什么 | 对应设置与影响 |
| --- | --- |
| 上游问谁 | `server` 指定上游，也能指定某个域交给哪台上游。`noresolv` 打开时不读取 `resolvfile`；仅添加 `server` 不等于停用文件里的上游。 |
| 本机如何回答 | 主机名映射、hosts 文件和 DHCP 租约可提供本地数据；`local_ttl` 调整本地记录下发的 TTL。 |
| 哪些接口能收到查询 | 看 `interface`、`notinterface`、`listen_address` 和 `port`，再核对防火墙。服务监听与流量能到达是两件事。 |
| 缓存怎样保留 | `cachesize` 控制条目容量，`0` 关闭这类缓存；`min_cache_ttl`、`max_cache_ttl` 调整在缓存里保留的时间，`max_ttl` 限制返回给客户端的 TTL。 |
| 大应答怎么处理 | `ednspacket_max` 限制 dnsmasq 使用的 EDNS UDP 负载大小，与缓存容量无关。 |

LuCI 将这些选项写进 UCI。启动 `dnsmasq` 时，`dnsmasq.init` 读出 `server`、`cachesize` 和 `ednspacket_max` 等字段，分别转换成 `server`、`cache-size` 和 `edns-packet-max` 等 dnsmasq 配置。是否真的加载了这组设置，还要对照对应实例的运行状态。[^openwrt] [^luci]

收发报文走的是另一条路径：`forward.c` 的 `receive_query()` 收到 UDP 请求，请 `rfc1035.c` 的 `answer_request()` 尝试回答，其中会查找本地数据和缓存。需要上游时，`forward_query()` 选择服务器并记录这笔转发；回包到达后，`reply_query()` 找回原请求，再由 `process_reply()` 处理响应。符合缓存条件的记录会被提取和保存。DNS over TCP 则从 `tcp_request()` 进入，先按长度读完消息，再处理查询。[^forward] [^records] [^cache]

## 同一个名字查两遍

用 `dig @服务器` 可以指定要查询的 DNS 服务。下面两条命令可以在独立 Linux 环境里启动两个只监听回环地址的 `dnsmasq`。上游和转发器各占一个终端；观察完后用 `Ctrl+C` 结束。对照 OpenWrt 时，把查询地址和端口换成实际监听地址，并结合该实例的查询日志。[^dig] [^dnsmasq]

```sh
# 终端一：上游只提供这个名字，不读取系统的 DNS 配置。
dnsmasq -k -C /dev/null --no-resolv --no-hosts --bind-interfaces \
  --listen-address=127.0.0.1 --port=15354 --pid-file=/tmp/dns-upstream.pid \
  --host-record=cache.example.test,192.0.2.80,120 --log-queries --log-facility=-

# 终端二：只转发给第一个实例，另有一条本地记录。
dnsmasq -k -C /dev/null --no-resolv --no-hosts --bind-interfaces \
  --listen-address=127.0.0.1 --port=15353 --pid-file=/tmp/dns-forwarder.pid \
  --server=127.0.0.1#15354 --host-record=printer.home.arpa,192.0.2.20,10 \
  --cache-size=128 --log-queries --log-facility=-
```

```sh
# 末尾的点表示绝对域名；-p 指明向哪个端口查询。
dig @127.0.0.1 -p 15353 cache.example.test. A +noall +answer
sleep 2
dig @127.0.0.1 -p 15353 cache.example.test. A +noall +answer
dig @127.0.0.1 -p 15353 printer.home.arpa. A +noall +answer
# 直接用 TCP 查同一条本地记录。
dig @127.0.0.1 -p 15353 printer.home.arpa. A +tcp +noall +answer
```

两个相连的 dnsmasq 实例中，`15353` 上的实例负责转发，`15354` 上的实例提供 `cache.example.test.`。查询结果和日志能一一对应：

| 查询 | 返回的 A 记录 | TTL | 转发器的处理 |
| --- | --- | --- | --- |
| 第一次查 `cache.example.test.` | `192.0.2.80` | `120` | 日志先出现 `forwarded`，再出现 `reply` |
| 间隔两秒再查 | `192.0.2.80` | `118` | 日志出现 `cached`，上游未再收到该查询 |
| 用 UDP 和 TCP 分别查 `printer.home.arpa.` | `192.0.2.20` | 两次均为 `10` | 两次都由转发器用本地配置回答 |

有了这几条证据，再看「IP 能通，域名打不开」就比较具体：先确认客户端问的是哪个 DNS 地址，再看返回了答案、否定应答还是根本没收到回复。即使拿到了正确地址，应用还得连上那个地址的服务端口。这一步就轮到 [TCP 握手](/posts/computer/network/从openwrt到计网九tcp报文与三次握手内核怎样建立连接/)。

[^terminology]: [RFC 9499：DNS Terminology](https://www.rfc-editor.org/rfc/rfc9499.html)，见递归解析器、转发器与权威服务器。
[^dns-wire]: [RFC 1035 §4.1：DNS 消息布局与名称压缩](https://www.rfc-editor.org/rfc/rfc1035.html#section-4.1)，另见 §3 的记录定义和 §4.2 的传输。
[^negative]: [RFC 2308：DNS 负缓存](https://www.rfc-editor.org/rfc/rfc2308.html)，见 NXDOMAIN、NODATA 和负缓存的 TTL。
[^dns-failures]: [RFC 9520：解析失败缓存](https://www.rfc-editor.org/rfc/rfc9520.html)，区分解析失败和权威否定结果。
[^edns]: [RFC 6891 §6：OPT 与 UDP 负载大小](https://www.rfc-editor.org/rfc/rfc6891.html#section-6)。
[^dns-tcp]: [RFC 7766：DNS over TCP](https://www.rfc-editor.org/rfc/rfc7766.html)，消息长度前缀另见 RFC 1035 §4.2.2。
[^dnssec]: [RFC 4033 §3–4：DNSSEC 提供的能力与限制](https://www.rfc-editor.org/rfc/rfc4033.html#section-3)。
[^dot]: [RFC 7858：DNS over TLS](https://www.rfc-editor.org/rfc/rfc7858.html)。
[^doh]: [RFC 8484：DNS over HTTPS](https://www.rfc-editor.org/rfc/rfc8484.html)。
[^openwrt]: [OpenWrt 的 `dnsmasq.init`](https://github.com/openwrt/openwrt/blob/master/package/network/services/dnsmasq/files/dnsmasq.init)，见配置生成及 `resolvfile`。
[^wan]: [OpenWrt netifd 的 `interface-ip.c`](https://github.com/openwrt/netifd/blob/master/interface-ip.c)，见 `no_dns` 对 DNS 配置的应用条件。
[^luci]: [LuCI 的 DHCP/DNS 配置页源码](https://github.com/openwrt/luci/blob/master/modules/luci-mod-network/htdocs/luci-static/resources/view/network/dhcp.js)。
[^dnsmasq]: [`dnsmasq` 官方手册](https://thekelleys.org.uk/dnsmasq/docs/dnsmasq-man.html)，见上游选择、本地名称、日志与缓存选项。
[^forward]: [`dnsmasq` 的 `forward.c`](https://github.com/imp/dnsmasq/blob/master/src/forward.c)，见 UDP 接收、上游回复与 `tcp_request()`。
[^records]: [`dnsmasq` 的 `rfc1035.c`](https://github.com/imp/dnsmasq/blob/master/src/rfc1035.c)，见 `answer_request()`、`extract_addresses()`。
[^cache]: [`dnsmasq` 的 `cache.c`](https://github.com/imp/dnsmasq/blob/master/src/cache.c)，见 `cache_find_by_name()`。
[^dig]: [ISC BIND 9：`dig` 命令说明](https://bind9.readthedocs.io/en/stable/manpages.html#dig-dns-lookup-utility)。
