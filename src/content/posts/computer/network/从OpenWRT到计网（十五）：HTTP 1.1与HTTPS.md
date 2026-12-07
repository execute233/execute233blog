---
title: "从OpenWRT到计网（十五）：HTTP 1.1与HTTPS"
published: 2026-12-07
section: blog
description: "用同一个请求对照 HTTP 明文与 HTTPS，读懂消息长度、连接复用和缓存，再看证书、TLS 握手与会话恢复。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, HTTP, HTTPS, TLS]
category: "计算机网络"
draft: true
lang: "zh-CN"
---

[上一篇](/posts/computer/network/从openwrt到计网十四端口转发/)把包一路追到了服务器，确认 TCP 三次握手能走通。接下来向同一个服务请求 `/hello`：走 HTTP 入口时，抓包里直接能搜到 `GET /hello HTTP/1.1`；走 HTTPS 入口时，客户端照样拿到了 `hello`，抓包里却怎么也找不着这行字。底层用的明明都是 TCP，区别就出在数据交到 HTTP 这一层前多了一道加密和验证。[^http-wire] [^tls13]

## 一条 HTTP 消息长什么样

在 HTTP/1.1 里，客户端发个没有正文的请求，长得跟纯文本差不多——第一行写请求行，接着写首部字段，最后留一行空行收尾：

```http
GET /hello HTTP/1.1
Host: demo.test
Accept: text/plain

```

第一行里 `GET` 是方法，`/hello` 是请求路径；因为同一个 IP 和端口后面可能挂了好几个网站，请求必须带上 `Host` 告诉服务器要找哪个站。传到网线上时，每行末尾其实都是 `\r\n`，最后靠连着的两个换行 `\r\n\r\n` 把消息头和后面的正文切开。[^http-wire]

服务端回包也一样，只是把第一行换成状态行。下面正文 `hello\n` 连末尾的换行符一共 `6 bytes`，所以 `Content-Length` 写 `6`：

```http
HTTP/1.1 200 OK
Content-Type: text/plain
Content-Length: 6

hello
```

状态码看三位数字的门道：`200` 是成功返回，`204` 是成功了但没有正文；`404` 找不到资源，`503` 则是服务暂时忙不过来。遇到跳转时，响应会用 `Location` 给出新地址：`301`（永久）和 `302`（临时）允许浏览器把原来的 `POST` 改成 `GET` 去跳；`303` 专门用来把表单提交后的请求跳去 `GET` 结果页；要是希望跳转后还保持原方法不动，就得用 `307`（临时）和 `308`（永久）。[^http-semantics]

HTTP 方法还有两个常被搞混的词：**安全**指的是「不让服务器改资源」，像 `GET`、`HEAD` 都是（服务器自己顺手记条访问日志不算）；**幂等**指的是「同一件事连干多遍，结果和干一遍一样」，比如 `PUT` 和 `DELETE`——第一次 `DELETE` 返回 `204`，第二次返回 `404`，状态码虽然变了，但资源都是「已被删掉」的状态。`POST` 就不保证幂等：比如提交支付超时了，客户端并不知道服务器到底扣款没有，不能直接自动重发。[^http-semantics]

## TCP 收到一批数据，不等于收完一条消息

TCP 交给应用的是有序数据流，不管哪儿是一条 HTTP 请求的开头、哪儿是结尾。发一次 `send()`，收端可能拆成几次才读完；一次 `recv()` 也可能把消息头末尾和半截正文打包读进来。要切出完整的 HTTP 消息，全靠 HTTP 自己在头部里写明的边界规则。[^tcp] [^http-wire]

![HTTP 响应由状态行、字段、空行和正文组成，应用的三次读取可能跨过这些边界](./images/openwrt/http-tls/http-message-stream.svg)

| 收到什么 | 怎样判断正文结束 |
| --- | --- |
| `HEAD` 的响应，或 `1xx`、`204`、`304` | 消息头后的空行就是结尾；即使 `HEAD` 或 `304` 带有 `Content-Length`，也不能按它读取正文。 |
| `CONNECT` 的 `2xx` 响应 | 空行之后已经进入隧道，不再按这条 HTTP 响应解析。 |
| `Transfer-Encoding: chunked` | 每块先读十六进制长度，再读对应长度的数据；遇到零长度块后，读完可选的尾部字段和最后的空行。 |
| 有有效的 `Content-Length`，且无 `Transfer-Encoding` | 从首部结束处开始，读满声明的长度。 |
| 请求没有这两种长度信息 | HTTP/1.1 将它视为没有正文。 |
| 可以带正文的响应没有明确长度 | 读到连接关闭；不能把同一条连接继续当作下一条响应的输入，客户端也很难区分正常结束和中途断开。 |

发送方不能在同一条消息里同时带 `Transfer-Encoding` 和 `Content-Length`（完整优先级见 RFC 9112 §6.3）。而且中间代理和后端服务器必须按同一套规则切消息，不然同一段数据流在两边切歪了，后面整个连接的请求都会错位。[^http-wire]

要是服务器边算边发、一开始不知道正文有多长，就用 `chunked` 分块编码，把 `hello\n` 拆成几块送出去。下面把 `\r\n` 显式写出来：十六进制的 `2` 和 `4` 只数本块数据本身的长度，换行分隔符不算进去：

```text title="分块编码后的正文"
2\r\nhe\r\n
4\r\nllo\n\r\n
0\r\n\r\n
```

只要边界清楚，不用断开 TCP 就能知道上一条消息结束了，所以 HTTP/1.1 默认开启持久连接，同一条 TCP 连接可以连续收发好几轮。复用有个前提：双方必须把当前这条消息读干净，或者直接关连接。不过在一条 HTTP/1.1 连接上「连续发」不等于「并行回」——就算开了流水线，服务端也必须按请求顺序一条接一条回响应，前面慢的那条照样会把后面的堵死。另外，HTTP 持久连接管的是「复用连接」，跟传输层探测空闲死链的 TCP Keepalive 不是一回事。[^http-wire] [^tcp]

### 用 C 看清读写边界

下面用两段简化的 C 读写代码看清边界处理：服务端一次性写入固定响应，客户端每次故意最多只收 `7 bytes` 把消息头和正文拆散，直到找齐 `\r\n\r\n` 并且攒够后面的 `6 bytes` 才收工。[^http-wire] [^tcp]

```c title="固定响应的服务端写入与客户端读取"
#include <errno.h>
#include <stddef.h>
#include <string.h>
#include <sys/socket.h>

static int send_reply(int fd)
{
    static const char reply[] =
        "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nhello\n";
    size_t sent = 0;
    while (sent < sizeof(reply) - 1) {
        ssize_t n = send(fd, reply + sent, sizeof(reply) - 1 - sent, 0);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            return -1;
        sent += (size_t)n;
    }
    return 0;
}

static int read_reply(int fd, char body[6])
{
    char buf[512];
    size_t used = 0;
    while (used < sizeof(buf)) {
        /* 刻意每次最多读 7 bytes，消息头和正文都可能被拆开。 */
        size_t room = sizeof(buf) - used;
        ssize_t n = recv(fd, buf + used, room < 7 ? room : 7, 0);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            return -1;
        used += (size_t)n;
        for (size_t i = 4; i <= used; i++) {
            if (memcmp(buf + i - 4, "\r\n\r\n", 4) != 0)
                continue;
            if (used - i < 6)
                break;
            memcpy(body, buf + i, 6);
            return 0;
        }
    }
    return -1;
}
```

OpenWrt 里的 `uhttpd` 干的也是同一件事，只不过换成了状态机：回调 `uh_client_read_cb()` 不断从 socket 拿数据，先由 `client_parse_request()` 切出请求行，接着按行吃掉首部字段，最后按 `Content-Length` 或分块状态读正文。底下的 Linux 内核 `tcp_recvmsg()` 只管把接收队列里的数据往外倒，根本不管什么 `\r\n\r\n`。就算给 `uhttpd` 加上 HTTPS，TLS 层解出明文后也还是回到这同一个 HTTP 读取入口。[^uhttpd-client] [^uhttpd-tls] [^linux-tcp]

## 缓存能省一次请求，也能只省正文

比如请求 `/asset` 时，服务器回了 `200`，还附带 `Cache-Control: max-age=60` 和 `ETag: "asset-1"`。只要 60 秒内副本还新鲜，浏览器再次要这个资源时直接读本地缓存，压根不向服务器发包；等副本过期或者需要重新验证时，浏览器就带着 `If-None-Match: "asset-1"` 去问源站。源站核对文件没变就回一个 `304`（不带正文），浏览器继续用旧正文；文件变了才发新的 `200` 和新正文。[^http-cache] [^http-semantics]

![浏览器首次收到 200 后可直接使用仍新鲜的副本；重新验证时发送 If-None-Match，源站返回 304 时继续用旧正文](./images/openwrt/http-tls/http-cache.svg)

所以浏览器连续拿三次 `/asset`，源站其实只见过两次请求：第一次正常取回 `200`，第二次直接吃缓存不发包，第三次才带 `If-None-Match` 过去问一句。抓包或单独发条件请求时，能看到源站确实回了个正文 `0 bytes` 的 `304`；但页面脚本拿到的依然是 `200` 和完整正文，因为浏览器在背后自动把本地缓存和 `304` 拼到了一起。

除了 `ETag` / `If-None-Match`，常见的还有基于时间戳的 `Last-Modified` / `If-Modified-Since`；两者同时出现时以 `If-None-Match` 为准。顺便分清两个容易望文生义的指令：`no-cache` 并不是「不让存」，而是「存下来可以，但下次用之前得先找源站验一下」；`no-store` 才是真正的不让缓存保存。在 OpenWrt 的 `uhttpd/file.c` 里就能找到 `uh_file_if_none_match()` 和 `uh_file_if_modified_since()`，服务器靠它们决定要不要回 `304`，缓存新不新鲜则由缓存那一侧自己算。[^http-cache] [^http-semantics] [^uhttpd-file]

连接复用省的是重新握手的开销，压缩省的是线上传的数据量：同一份重复文本直接发要 `2688 bytes`，打开 `gzip` 后只有 `64 bytes`（像本来就压缩过的图片再用 gzip 就几乎压不动了）。客户端用 `Accept-Encoding` 报上自己支持的格式，服务器用 `Content-Encoding` 告诉对方选了哪种，中间缓存再用 `Vary: Accept-Encoding` 把不同编码的响应分开存。`Content-Length` 算的是压缩后实际发出去的长度；要是边压边发算不出总长，照样可以套一层分块编码。至于少做一次跳转、延迟加载暂不用的资源，省的则是整次请求本身。[^http-semantics] [^http-wire] [^http-cache]

## 加上 TLS，路由器还能看见什么

换成 HTTPS 以后，HTTP 自己该发什么还是发什么，只是在 TCP 和 HTTP 之间夹了一层 TLS：发出去之前先封装成 TLS 记录并加密，对端收到后验过完整性再解密还给 HTTP。对中间的 OpenWrt 路由器来说，它照样按 TCP 转发，IP、端口、包大小和收发时机都看得一清二楚；但请求路径、首部和正文全变成了密文，路由器看不见。唯一还在明文里露脸的，是握手第一包 `ClientHello` 里的域名字段 SNI（Server Name Indication）——除非两端都启用了 ECH（Encrypted ClientHello），把真正的内层 SNI 也一起加密藏起来。[^tls13] [^sni] [^ech]

![TLS 1.3 加密记录由可见的外层头和受保护的内容组成，端点验证解密后才把 HTTP 数据交给应用](./images/openwrt/http-tls/tls-record-stack.svg)

TLS 1.3 每条记录开头都有一个 `5 bytes` 的明文外层头：`1 byte` 内容类型、`2 bytes` 旧版记录版本字段、`2 bytes` 记录长度。加密之后，外层类型统一写成 `application_data`，里面实际装的是握手消息、告警还是应用数据，要等解密之后看内层类型才知道。注意这条长度管的是 TLS 记录自己，跟 HTTP 的长度没关系——一条记录可以跨好几个 TCP 段，解开一条记录也不保证里面刚好是一整条 HTTP 消息。[^tls13] [^http-wire]

在 OpenWrt 上，管理后台的 `uhttpd` 用 `listen_http` 和 `listen_https` 分别开入口，也能配证书、私钥和 `redirect_https`。访问路由器管理页时，OpenWrt 自己就是 TLS 端点；如果是把公网 HTTPS 端口转发给内网服务器，握手和证书都在内网服务器那边做，去改路由器的 `uhttpd` 配置是修不好内网证书报错的。另外 `redirect_https` 本质上还是 HTTP 跳转，浏览器还是得先发一次明文请求、拿到明文响应，再去连 HTTPS 端口。[^uhttpd-config] [^uhttpd-tls] [^http-semantics]

## 证书可信，还要确认它就是那个站点

客户端连 `demo.test` 拿到证书后，必须同时过两关：第一，证书能不能顺着签发链一路查到本机信任的根证书（信任锚）；第二，叶证书里写没写客户端正在访问的这个域名。服务器把叶证书和中间证书一起发过来，客户端逐级验签名、有效期、用途和 CA 约束，再去叶证书的 `subjectAltName` 里核对域名。要是直接用 IP 访问，就得核对证书里的 IP 条目，写成 DNS 条目是不认的。[^pkix] [^identity]

![服务器发送站点证书和中间 CA，客户端用本地信任锚验证证书路径，并单独核对站点名称](./images/openwrt/http-tls/tls-certificate.svg)

这两关在发 HTTP 请求之前就会全部走完，任何一项没过都会当场断掉：域名换个没写进 `subjectAltName` 的 `other.test` 会报名称不匹配；把根证书从信任库移走会报找不到可信签发链；系统时间比证书生效时间还早，则会报证书尚未生效。注意是谁当客户端就看谁的时钟和信任库——浏览器访问 OpenWrt 管理页，用的是浏览器的信任库和电脑时间；OpenWrt 自己跑 HTTPS 客户端（比如更新 DDNS）时，才看路由器自己的时间（比如有没有 NTP 同步好）和信任库。[^pkix] [^identity] [^sysntpd]

握手时还会用到另外两个扩展：SNI 告诉服务器「我要找哪个域名」，方便服务器在还没解密出 HTTP 的时候先挑对证书；ALPN（应用层协议协商）用来提前商量好加密通道建完后跑什么协议，比如 `http/1.1` 还是 `h2`。因为发证书比 HTTP 请求早一步，服务器等不到读出 HTTP `Host` 才决定用哪张证书，这些都必须在握手阶段先定下来。[^sni] [^alpn] [^http-wire]

## TLS 1.2 和 TLS 1.3 怎样拿到密钥

理解 TLS 握手最关键的一步，是把「验证身份（签名）」和「凑出对称密钥（密钥协商）」分开来看。凑密钥靠的是临时椭圆曲线 Diffie–Hellman（ECDHE）：客户端挑个临时私钥 $a$ 把 $aG$ 发过去，服务端挑个临时私钥 $b$ 把 $bG$ 发回来，双方各自算出 $a(bG)$ 和 $b(aG)$——结果一模一样，但 $a$ 和 $b$ 从头到尾都没在网上传过。光靠算出来的共享秘密还不能证明对面不是中间人，所以服务器再用证书对应的私钥对握手内容签名，把这次的临时公钥和服务器身份死死绑在一起。[^ecdhe] [^tls13]

![TLS 1.2 的 ECDHE 握手先明文传服务器证书和临时公钥；TLS 1.3 在 ServerHello 后保护后续握手消息](./images/openwrt/http-tls/tls-handshakes.svg)

**TLS 1.2 的 ECDHE 完整握手**要来回跑两趟：第一趟客户端发 `ClientHello`，服务端回 `ServerHello`、`Certificate`、带签名和临时公钥的 `ServerKeyExchange` 以及 `ServerHelloDone`；第二趟客户端验完证书签名，回传自己的 `ClientKeyExchange`，算出密钥后切到加密状态并发送 `Finished`，服务端也回自己的 `Finished` 确认前面握手没被篡改。从 TCP 连上算起，完整握完得等 2 个往返才能开始发 HTTP 请求。[^tls12] [^ecdhe]

TLS 1.2 早期还允许静态 RSA 密钥交换——客户端直接拿服务器证书里的 RSA 公钥加密一个预主秘密发过去。问题在于一旦服务器那把 RSA 私钥日后泄露，之前被人录下来的全部加密流量都能事后解开；而 ECDHE 每次连接都现挑临时私钥 $a$、$b$，就算长期签名私钥以后漏了，过去的会话也解不开。别把「RSA 证书签名」和「静态 RSA 密钥交换」混了：用 RSA 证书一样可以配合 ECDHE 做身份签名。到了 TLS 1.3，静态 RSA 密钥交换已经被彻底删掉了。[^tls12] [^ecdhe] [^tls13]

**TLS 1.3 的完整握手**把流程压成了一个往返：客户端在 `ClientHello` 里直接带着自己的 `key_share`（临时公钥），服务器回 `ServerHello` 时带上自己的 `key_share`——就这一来一回，双方已经能算出握手密钥，所以服务器紧接着发的 `EncryptedExtensions`、`Certificate`、`CertificateVerify` 和 `Finished` 全都加密传输，连证书本身在网线上都看不见。客户端收到后验过身份，回一个 `Finished` 就可以紧跟着发出 HTTP 请求了（只有客户端初始 `key_share` 不合适、触发 `HelloRetryRequest` 重发时，才会多等一个往返）。[^tls13]

### 共享秘密怎样变成加密用的 key 和 IV

两边凑出来的 ECDHE 共享秘密还不能直接拿去加密，TLS 1.3 会用 HKDF 一层层往下派生：`HKDF-Extract` 把输入材料揉成中间秘密，`HKDF-Expand-Label` 再拼上不同阶段、不同方向的标签和整段握手消息的转录哈希，先后派生出客户端与服务端各自的「握手流量秘密」和「应用流量秘密」，每个方向再从流量秘密细拆出实际加解密用的写入密钥和 IV。因为把握手转录哈希也搅进了派生里，中间但凡有人改过握手消息，两边算出来的密钥就会对不上。最后每条记录都走认证加密（AEAD），收端只有验过认证标签没被篡改，才会解密交给 HTTP。[^tls13]

![TLS 1.3 将 ECDHE 共享秘密和握手转录纳入派生，为客户端和服务端分别生成握手及应用流量密钥](./images/openwrt/http-tls/tls-key-schedule.svg)

对照 OpenSSL 的客户端实现来看，这几步都有明确落点：`tls_process_server_certificate()` 收下服务端证书，`tls_post_process_server_certificate()` 调用 `ssl_verify_cert_chain()` 验完证书链后，还得靠 `SSL_set1_host()` 这类接口把预期主机名一起校验了；等握手算好密钥，`tls13_change_cipher_state()` 按阶段和方向切好读写密钥，应用再从 `SSL_read()` 里直接读出解密后的明文。回到 OpenWrt，代码里的 `uhttpd/tls.c` 其实只对接 `ustream-ssl` 这一层抽象，底下具体跑哪个 TLS 后端取决于固件装了哪套库，别一看到 HTTPS 就默认路由器跑的是 OpenSSL。[^openssl-state] [^openssl-host] [^openssl-keys] [^openssl-read] [^uhttpd-tls]

## 复用旧连接、恢复会话和 0-RTT 是三件事

| 客户端做什么 | 实际省下什么 |
| --- | --- |
| 在还开着的 HTTPS 连接上再发一个请求 | 沿用当前 TCP 和 TLS 连接，没有新的握手。 |
| 新建 TCP，恢复之前的 TLS 1.3 会话 | 根据先前收到的票据建立 PSK，服务端接受恢复就能省去这次证书交换，但仍要等新的 TLS 握手完成。 |
| 在恢复时尝试发送 0-RTT 早期数据 | 客户端可以在收到服务端本次握手确认前送出应用数据；服务端可拒绝，且早期数据有重放风险。 |

实际拿 `demo.test` 测两次新建连接：第一次跑完完整握手拿到服务端下发的票据（PSK），第二次新建 TCP 连接时带上票据恢复会话，客户端确实报告「会话已恢复」、省掉了再验一遍证书的开销，但 `GET /hello` 依然是等握手建好才发出去的，这还不是 0-RTT。想要把 HTTP 请求塞在 `ClientHello` 后面抢跑，得额外开启 0-RTT 早期数据；因为 0-RTT 数据在网线上有被截获重放的风险，服务端遇到不能安全重放的请求时，可以回 `425 Too Early` 让客户端等握手彻底完成再重发。[^tls13] [^early-http]

至于 TCP Fast Open（TFO），它管的是更底下的传输层：双方支持并满足条件时，可以直接把一部分 TLS `ClientHello` 塞进 TCP `SYN` 包里捎带出去，让 TLS 握手更早启动。它装进去的是 TLS 握手数据，跟上层有没有用 TLS 会话恢复或 0-RTT 发 HTTP 数据是不同层面的事。[^tfo] [^tls13]

## 把抓包和端点结果摆在一起看

回到开头那个对比，把同一份 `/hello` 的抓包和两端日志摆一起就全通了：明文 HTTP 在线上就能搜到 `GET /hello HTTP/1.1` 和 `hello`；HTTPS 在路由器抓包里只看得到 TCP 连接、记录头，还有 `ClientHello` 里的 SNI `demo.test`，后面的消息全在加密记录里。到端点这边打开调试跟踪才能看清细节：TLS 1.2 下会看到明文的 `ServerKeyExchange`，套件名 `ECDHE-RSA-AES256-GCM-SHA384` 里写着 `ECDHE` 做密钥协商、`RSA` 做身份签名；TLS 1.3 则在 `ServerHello` 之后直接解出了加密保护着的 `EncryptedExtensions` 和 `CertificateVerify`。[^tls12] [^ecdhe] [^tls13]

排查时按层次一段段剥就行：TCP 没通先查网络，TLS 没过看握手与证书，已经拿到 HTTP 状态码和正文，问题就已经来到应用层了：[^tls13] [^http-semantics]

| 已经看到什么 | 接着看哪里 |
| --- | --- |
| TCP 三次握手没完成 | 先检查监听端口、转发规则、双向路由和防火墙。 |
| TCP 成功，TLS 握手失败 | 看两端的 TLS 告警、版本和协议协商；证书错误再查链、目标名称和验证方的时钟。 |
| TLS 完成，应用返回 `404` 或 `503` | 检查实际访问的站点、路径和上游应用，由 HTTP 响应说明原因。 |
| 页面显示了旧资源，源站又没有新的 `GET` | 看缓存是否仍新鲜、响应的 `Cache-Control` 和缓存键，再确认有没有发送条件请求。 |

下一篇接着看 ALPN 选中 `h2` 后，同样的请求和响应怎样在一条连接里并行传输。[^alpn]

[^http-semantics]: [RFC 9110：HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110.html)，参见方法、条件请求、内容编码和状态码。
[^http-cache]: [RFC 9111：HTTP Caching](https://www.rfc-editor.org/rfc/rfc9111.html)，参见新鲜度、验证和缓存指令。
[^http-wire]: [RFC 9112：HTTP/1.1](https://www.rfc-editor.org/rfc/rfc9112.html)，参见消息格式、正文长度、分块和持久连接。
[^tcp]: [RFC 9293：Transmission Control Protocol](https://www.rfc-editor.org/rfc/rfc9293.html)。
[^uhttpd-client]: [OpenWrt uhttpd：`client.c`](https://github.com/openwrt/uhttpd/blob/master/client.c)。
[^uhttpd-file]: [OpenWrt uhttpd：`file.c`](https://github.com/openwrt/uhttpd/blob/master/file.c)。
[^uhttpd-tls]: [OpenWrt uhttpd：`tls.c`](https://github.com/openwrt/uhttpd/blob/master/tls.c)。
[^uhttpd-config]: [OpenWrt：`uhttpd.config`](https://github.com/openwrt/openwrt/blob/main/package/network/services/uhttpd/files/uhttpd.config)。
[^sysntpd]: [OpenWrt：`sysntpd` 启动脚本读取系统 NTP 配置](https://github.com/openwrt/openwrt/blob/main/package/utils/busybox/files/sysntpd)。
[^linux-tcp]: [Linux：`tcp_recvmsg()`](https://github.com/torvalds/linux/blob/master/net/ipv4/tcp.c)。
[^tls12]: [RFC 5246：TLS 1.2](https://www.rfc-editor.org/rfc/rfc5246.html)。
[^tls13]: [RFC 8446：TLS 1.3](https://www.rfc-editor.org/rfc/rfc8446.html)，参见握手、记录层、密钥派生和早期数据。
[^ecdhe]: [RFC 8422：TLS 1.2 及更早版本的椭圆曲线密码套件](https://www.rfc-editor.org/rfc/rfc8422.html)。
[^pkix]: [RFC 5280：X.509 证书与证书路径验证](https://www.rfc-editor.org/rfc/rfc5280.html)。
[^identity]: [RFC 9525：TLS 服务身份验证](https://www.rfc-editor.org/rfc/rfc9525.html)。
[^sni]: [RFC 6066 §3：Server Name Indication](https://www.rfc-editor.org/rfc/rfc6066.html#section-3)。
[^alpn]: [RFC 7301：Application-Layer Protocol Negotiation](https://www.rfc-editor.org/rfc/rfc7301.html)。
[^ech]: [RFC 9849：TLS Encrypted Client Hello](https://www.rfc-editor.org/rfc/rfc9849.html)。
[^early-http]: [RFC 8470：Using Early Data in HTTP](https://www.rfc-editor.org/rfc/rfc8470.html)。
[^tfo]: [RFC 7413：TCP Fast Open](https://www.rfc-editor.org/rfc/rfc7413.html)。
[^openssl-state]: [OpenSSL：客户端握手状态机和证书链验证入口](https://github.com/openssl/openssl/blob/master/ssl/statem/statem_clnt.c)。
[^openssl-host]: [OpenSSL：`SSL_set1_host()`](https://docs.openssl.org/master/man3/SSL_set1_host/)。
[^openssl-keys]: [OpenSSL：`tls13_change_cipher_state()`](https://github.com/openssl/openssl/blob/master/ssl/tls13_enc.c)。
[^openssl-read]: [OpenSSL：`SSL_read()`](https://github.com/openssl/openssl/blob/master/ssl/ssl_lib.c)。
