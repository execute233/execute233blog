---
title: "从OpenWRT到计网（八）：DNS：域名查询、转发与缓存"
published: 2026-12-06
section: blog
description: "顺着一个 DNS 查询读懂报文、名称压缩、递归和转发，再用 dnsmasq 的日志区分本地应答与缓存。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, DNS, UDP]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

[DHCP](/posts/computer/network/从openwrt到计网七dhcp设备为什么能自动获得地址/) 可以把 OpenWrt 的 LAN 地址发给电脑当 DNS 服务器。于是电脑找 `printer.home.arpa` 时先问路由器，查公网域名时也先问这同一个地址。两条查询长得差不多，路由器怎么决定是自己直接回答，还是转交给上游？

## 电脑、路由器和上游各在做什么

![电脑将 DNS 查询交给 OpenWrt，OpenWrt 可用本地记录或缓存应答，也可将查询转交上游递归解析器](./images/openwrt/dns/dns-roles.svg)

电脑上的 DNS 客户端一般不自己满世界找答案，而是把问题直接交给配置好的解析器。在 OpenWrt 上，这个角色默认是 `dnsmasq`：它先翻自己的本地记录和缓存，命中就直接应答；答不上来，再把查询转发给上游服务器，拿到结果后再转交回电脑。电脑配的 DNS 地址和路由器配的上游 DNS，其实是两套分开的配置。[^terminology] [^dnsmasq]

如果上游递归解析器自己也没有缓存，就会顺着 DNS 的层级一路往下查：先问根服务器，再问顶级域服务器，最后找到负责这个域名的权威服务器，直到拿到答案或确认没有这条记录。因为沿途拿到的委派信息也会被解析器缓存下来，所以查起来也不用每次都从根起步。报文里的 `RD=1` 表示客户端希望对方「递归查到底」，`RA=1` 表示解析器「支持提供递归服务」。[^terminology] [^dns-wire]

## DNS 报文怎样读

![DNS 消息先放 12 字节首部，后面依次是问题、回答、权威和附加区](./images/openwrt/dns/dns-message.svg)

DNS 报文开头是一个固定 12 字节的首部。最前面 2 字节是事务 ID，用来把问出去的包和收回来的包对上号；接着 2 字节是标志位，装着 `QR`（查询还是响应）、`Opcode`、`AA`（是否权威应答）、`TC`（是否被截断）、`RD`、`RA` 和返回码 `RCODE`。最后 8 字节分成四个 2 字节计数器，分别写明后面的四个区各有多少条内容：问题（Question）、回答（Answer）、权威（Authority）和附加（Additional）。[^dns-wire] [^edns]

问题区里写着三样东西：域名 `QNAME`、记录类型 `QTYPE` 和类别 `QCLASS`。比如 `cache.example.test.` 在报文里不会直接放带点的字符串，而是按「长度 + 标签」拆成 `5` + `cache`、`7` + `example`、`4` + `test` 排开，最后补一个 `00` 表示根标签结尾；查 IPv4 地址时 `QTYPE` 是 `A`（`1`），`QCLASS` 是互联网类 `IN`（`1`）。后面的回答、权威和附加区放的是资源记录，字段统一为 `NAME`、`TYPE`、`CLASS`、`TTL`、`RDLENGTH` 和 `RDATA`。其中 `TTL` 占 4 字节，单位是秒；`RDLENGTH` 占 2 字节，标明后面的 `RDATA` 有多长，方便解析器读完直接跳到下一条记录。[^dns-wire]

| 记录类型 | `RDATA` 表示什么 |
| --- | --- |
| `A`、`AAAA` | 分别是 4 字节的 IPv4 地址和 16 字节的 IPv6 地址 |
| `CNAME` | 别名指向的规范域名，拿到后可继续查目标的地址记录 |
| `NS` | 负责管辖这一级域名的服务器名称，委派应答也会返回它 |
| `MX` | 邮件服务器名称及优先级数值，数字越小越优先 |
| `PTR` | 指向另一个域名，常用于 IP 反查域名 |
| `SOA` | 区域权威起始记录，包含版本号等参数，也决定负缓存的有效期 |

### `c0 0c` 为什么能代替一个名字

![应答中的名称指针 c0 0c 跳回 DNS 消息开头之后的第 12 字节，复用问题区里的名称](./images/openwrt/dns/dns-compression.svg)

应答记录里的域名十有八九和问题区重复，为了省空间，DNS 用 2 字节的名称指针来复用。常见到不能再常见的 `c0 0c` 就是这么来的：前两位 `11` 标明这是个指针，剩下 14 位算出来偏移是 `12`，意思是从 **DNS 报文的第一个字节**往后数 12 字节——恰好跳过 12 字节固定首部，落在问题区 `QNAME` 的开头。解析器在当前位置读到 `c0 0c`，只消耗 2 字节，去偏移处把名字读出来之后，再回到指针后面继续读 `TYPE`。[^dns-wire]

```text title="一条 A 应答记录的编码"
c0 0c        # NAME：引用问题区的名称
00 01 00 01  # TYPE=A，CLASS=IN
00 00 00 78  # TTL=120 秒，网络字节序
00 04        # RDLENGTH=4
c0 00 02 50  # 192.0.2.80
```

## 缓存里也会记「没有」

查回来的正常结果会存进正缓存。比如上游返回的 TTL 是 `120` 秒，两秒后你再向路由器查同一个域名，它会直接用缓存回答，并把剩下的 TTL（`118` 秒）返给你，等倒计时归零再重新向上游问。至于 OpenWrt 自己配置的主机名，走的是本地静态数据，每次返回的 TTL 都是设好的 `local_ttl`，不会像转发缓存那样一秒秒往下减。[^dns-wire] [^dnsmasq]

缓存里除了记「是什么」，还会记「没有」——也就是负缓存，分成两种：一种是域名压根不存在（`NXDOMAIN`），这之后无论查它什么类型的记录都能直接判无；另一种是域名确实存在，但没有你查的那种记录（比如有 IPv4 的 `A` 记录、没配 IPv6 的 `AAAA` 记录），这叫 `NODATA`，返回状态是 `NOERROR`，只是回答区是空的。这两类否定结果能缓存多久，由权威服务器返回的 `SOA` 记录决定，取 `SOA` 自身的 TTL 和 `SOA.MINIMUM` 里较小的那个。至于 `SERVFAIL`，那是解析过程出故障了，不代表域名不存在。[^negative] [^dns-failures]

## UDP 放不下时，还有 TCP

普通 DNS 无论走 UDP 还是 TCP，服务端一般都监听在 `53` 端口。传统 DNS 的 UDP 报文上限是 512 字节；后来记录越来越长，引入了 EDNS 扩展，通过附加区里 `TYPE=41` 的 `OPT` 伪记录告诉对方自己能接收多大的 UDP 负载（比如常用的 `1232` 字节）。真遇到连 EDNS 上限也装不下的大应答，服务器会把 `TC` 截断标志置为 `1` 发回来，客户端看到 `TC=1` 就换 TCP 重查一次，把完整内容拉回来。[^dns-wire] [^edns] [^dns-tcp]

UDP 一个包就是一条消息，边界天然清楚；TCP 传的是字节流，所以每条 DNS 消息前面要多加 2 字节的长度字段。这样接收方先读长度、再按长度取完整一条，同一条 TCP 连接就能连续承载多条 DNS 消息。下一篇就会讲 TCP 怎样把这条连接建起来。[^dns-tcp]

顺便把几个经常混在一起的概念拆开：DNSSEC 负责给 DNS 数据加签名，让验证方确认记录没被篡改（也包括验证否定应答），但它不加密查询内容；想给传输加密，得靠 DoT（基于 TLS）和 DoH（基于 HTTPS），它们保护客户端到解析器之间的通信，和 DNSSEC 可以同时打开。排障时如果发现 `dig @某个地址` 查出来的结果和浏览器不一样，多半是因为浏览器有自己的缓存，或者走了自带的加密解析器。[^dnssec] [^dot] [^doh] [^dig]

## OpenWrt 上应该看哪项设置

![LuCI 的 DHCP/DNS 限制页显示 EDNS0 负载、并发查询、缓存容量和 TTL 的配置项](./images/openwrt/dns/luci-dns-limits.png)

OpenWrt 的「网络 → DHCP/DNS」页面把转发、本地映射和缓存限制拆在了不同页签里。另外 WAN 口的「自动获取 DNS 服务器」开关决定了路由器要不要采用运营商下发的 DNS；LAN 设备最终问谁，取决于它收到或自己填的 DNS 地址。排查 OpenWrt 上的 `dnsmasq` 时，可以对照这几组 UCI 设置：[^openwrt] [^luci] [^wan]

| 想确认什么 | 对应设置与影响 |
| --- | --- |
| 上游问谁 | `server` 用来指定上游，也可以按域名分流给指定服务器；`noresolv` 打开后才不读 `resolvfile`，光加 `server` 不会停掉上游文件里的服务器。 |
| 本机如何回答 | 主机名映射、hosts 文件和 DHCP 租约都能提供本地解析；`local_ttl` 控制本地记录下发的 TTL。 |
| 哪些接口能收到查询 | 看 `interface`、`notinterface`、`listen_address` 和 `port`，别忘了同时核对防火墙规则是否放行。 |
| 缓存怎样保留 | `cachesize` 控制缓存条目数，设 `0` 关掉缓存；`min_cache_ttl` 和 `max_cache_ttl` 控制缓存保留时长，`max_ttl` 限制返回给客户端的 TTL 上限。 |
| 大应答怎么处理 | `ednspacket_max` 限制 dnsmasq 声明的 EDNS UDP 负载上限，和缓存容量互不相干。 |

LuCI 会把这些选项写进 UCI。启动 `dnsmasq` 时，`dnsmasq.init` 脚本再把 `server`、`cachesize` 和 `ednspacket_max` 等字段转成 `server`、`cache-size` 和 `edns-packet-max` 交给 `dnsmasq` 加载。[^openwrt] [^luci]

![dnsmasq 收到 UDP 或 TCP 查询后先查本地记录和缓存，未命中再转发上游并把结果写入缓存](./images/openwrt/dns/dnsmasq-query-path.svg)

往下翻一层看 `dnsmasq` 源码，条理和上面的图一致：`forward.c` 的 `receive_query()` 接到 UDP 请求（TCP 则由 `tcp_request()` 按长度读完进门），交给 `rfc1035.c` 的 `answer_request()` 调 `cache_find_by_name()` 查本地记录和缓存；命中直接返回，答不出来才由 `forward_query()` 记下请求并转给上游。等上游回包，`reply_query()` 把它对回原请求，再经 `process_reply()` 和 `extract_addresses()` 解析入缓存并转交给客户端。[^forward] [^records] [^cache]

## 同一个名字查两遍

下面我们在 Linux 本机开两个只监听回环地址 `127.0.0.1` 的 `dnsmasq` 实例：一个在 `15354` 端口充当上游，一个在 `15353` 端口充当路由器转发器。两个实例各占一个终端跑着，看清过程后用 `Ctrl+C` 关掉即可。[^dig] [^dnsmasq]

```sh
# 终端一：上游只提供这个名字，不读取系统的 DNS 配置。
dnsmasq -k -C /dev/null --no-resolv --no-hosts --bind-interfaces --listen-address=127.0.0.1 --port=15354 --pid-file=/tmp/dns-upstream.pid --host-record=cache.example.test,192.0.2.80,120 --log-queries --log-facility=-

# 终端二：只转发给第一个实例，另有一条本地记录。
dnsmasq -k -C /dev/null --no-resolv --no-hosts --bind-interfaces --listen-address=127.0.0.1 --port=15353 --pid-file=/tmp/dns-forwarder.pid --server=127.0.0.1#15354 --host-record=printer.home.arpa,192.0.2.20,10 --cache-size=128 --log-queries --log-facility=-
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

接着用 `dig` 分别查一遍，把返回的答案和 `15353` 终端打印的日志对照着看：

| 查询 | 返回的 A 记录 | TTL | 转发器的处理 |
| --- | --- | --- | --- |
| 第一次查 `cache.example.test.` | `192.0.2.80` | `120` | 日志先出现 `forwarded`，再出现 `reply` |
| 间隔两秒再查 | `192.0.2.80` | `118` | 日志出现 `cached`，上游未再收到该查询 |
| 用 UDP 和 TCP 分别查 `printer.home.arpa.` | `192.0.2.20` | 两次均为 `10` | 两次都由转发器用本地配置回答 |

再遇到「IP 能通，域名打不开」时，排查顺序就很明确了：先确认设备问的是哪个 DNS 地址，再看服务器是回了正常记录、否定应答，还是根本没回包。就算拿到了正确 IP，程序真正去连对面的端口时，下一步就轮到 [TCP 握手](/posts/computer/network/从openwrt到计网九tcp报文与三次握手内核怎样建立连接/) 出场了。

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
