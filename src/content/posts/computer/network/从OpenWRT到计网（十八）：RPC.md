---
title: "从OpenWRT到计网（十八）：RPC"
published: 2026-12-07
section: learning
description: "从一条 JSON-RPC 请求拆解远程调用，再用 TCP 分帧、乱序应答和超时重试看清请求 ID、业务操作键与 OpenWrt 的 ubus 调用。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, RPC, JSON-RPC, TCP, ubus]
category: "计算机网络"
draft: false
lang: "zh-CN"
series:
  id: "openwrt-network"
  order: 18
  title: "RPC"
---

## 把 `hello()` 装进一条请求

![本地调用直接进入函数；远程调用先由客户端代理发出方法和参数，服务端分派后送回结果](./images/openwrt/rpc/rpc-call.svg)

远程过程调用（Remote Procedure Call，RPC）干的就是把网络请求包装成「调个方法、传进参数、拿回结果或报错」。本地调 `hello()` 是直接跳进函数代码；换成 RPC，客户端这边的代理（stub）先要把方法名和参数编成网络消息发出去，服务端收到再解码分派给真正的处理函数。两头只要提前对齐好方法名、参数结构和报错格式就行——既可以写份接口定义让工具自动生成两边代码，也可以双方写代码时直接按约定对上。[^oncrpc] [^grpc-core]

HTTP 和 RPC 并不冲突，完全能叠在同一条请求里。比如拿 HTTP 的 `POST /rpc` 把请求送到服务端，正文里写的 RPC 方法照样叫 `hello`——这里 `POST` 管的是 HTTP 怎么传，`hello` 才是服务端要执行的操作。再比如常见的 gRPC，它直接把服务名和方法名写进 HTTP/2 的 `:path`，像 `/example.Greeter/Hello`。路子不同，表达的都是同一次远程调用。[^jsonrpc] [^grpc-wire]

### 一对 JSON-RPC 消息

拿 JSON-RPC 来看最直白，它把协议版本、方法名、参数和请求 ID 都塞进一个 JSON 对象里。`params` 既能写成按字段名传参的对象，也能写成按顺序传参的数组；下面的 `hello` 传一个 `name` 参数：[^jsonrpc]

```json title="请求 hello"
{"jsonrpc":"2.0","method":"hello","params":{"name":"OpenWrt"},"id":41}
```

```json title="hello 的成功响应"
{"jsonrpc":"2.0","result":"hello, OpenWrt","id":41}
```

![JSON-RPC 请求包含协议标记、方法、参数和 ID；响应带回相同的 ID，并返回 result 或 error](./images/openwrt/rpc/json-rpc-message.svg)

回包必须把同一个 `id` 带回来。成功就带 `result`，出错就带 `error`，两个字段不能同时出现——比如找不到方法时，服务端就会在 `error` 里回 `{"code":-32601,"message":"Method not found"}`。要是客户端发请求时故意不带 `id`，这种叫「通知（notification）」，服务端收下执行但不会回包，客户端也就拿不到执行确认。开头的 `"jsonrpc":"2.0"` 是协议版本标记，两边靠它认是不是同一个协议。[^jsonrpc]

## TCP 交出的是连续数据，消息要自己划分

JSON 解决的是「调用怎么编成一串数据」，接下来还得解决「收到哪里才算一条完整消息」。TCP 只管按序交出一整条连续的 byte 流：发送端连着调两次 `send()`，对端可能一次全读出来，也可能第一条都没拿全，连 `PSH` 标志也不管切边界。走 HTTP 时可以直接借 HTTP 自己的消息边界；要是直接裸跑 TCP，就得自己约定怎么切帧。[^tcp] [^jsonrpc]

![两个 JSON 正文各带 4 bytes 长度；发送端的三次写入跨过长度字段与消息分界，接收端仍按长度取出两条消息](./images/openwrt/rpc/tcp-framing.svg)

比如约定每条 UTF-8 编码的 JSON 正文前面都顶一个 `4 bytes` 无符号长度（按网络顺序写）。第一条请求紧凑编码后长 `70 bytes`，前面的长度头就是 `00 00 00 46`；第二条把名字换成 `你好`、`id` 改成 `42`，总长变成了 `69 bytes`（长度头 `00 00 00 45`），因为「你好」在 UTF-8 里占 `6 bytes`，比 7 个字母的 `OpenWrt` 刚好少 `1 byte`。[^json] [^jsonrpc]

把两条帧依次写到一条连接里，可以故意把第一条切开：

| 写入 | 内容 | 接收端此时能做什么 |
| --- | --- | --- |
| 第一次，`2 bytes` | 第一条长度的前半段 | 继续读首部 |
| 第二次，`11 bytes` | 剩下的首部和正文开头 | 已知正文长 `70 bytes`，继续读 |
| 第三次，`134 bytes` | 第一条剩余正文和完整的第二条 | 取出 `id: 41`，再取出 `id: 42` |

不管接收端分几次 `recv()`、每次拿到几 bytes，只要严格按照「先收齐 4 bytes 长度，再收够对应长度的正文」去读，就能不多不少切出这两条消息。下面用两个简短函数演示这套读法：半路碰到连接断开就返回错误，正文超过缓冲区上限也直接拒绝。[^tcp]

```c title="读取带 4 bytes 长度的消息" frame="code" showLineNumbers
#include <arpa/inet.h>
#include <errno.h>
#include <stdint.h>
#include <sys/socket.h>

/* 1：读满；0：尚未读到数据就遇到 EOF；-1：失败或中途遇到 EOF。 */
static int recv_exact(int fd, void *buf, size_t size)
{
    unsigned char *p = buf;
    size_t used = 0;

    while (used < size) {
        ssize_t n = recv(fd, p + used, size - used, 0);
        if (n > 0)
            used += (size_t)n;
        else if (n == 0)
            return used == 0 ? 0 : -1;
        else if (errno != EINTR)
            return -1;
    }
    return 1;
}

int recv_frame(int fd, void *body, size_t cap, uint32_t *len)
{
    uint32_t network_len;
    int rc = recv_exact(fd, &network_len, sizeof(network_len));
    if (rc != 1)
        return rc;

    /* 长度只算正文；先检查上限，再用这个长度读数据。 */
    uint32_t n = ntohl(network_len);
    if (n == 0 || n > cap || recv_exact(fd, body, n) != 1)
        return -1;

    *len = n;
    return 1;
}
```

发送端也是一样，调 `send()` 同样可能只写出去一部分，得按实际写出的偏移循环补齐，先把 4 bytes 长度写完再写正文。还要注意一点：如果有多个工作线程同时往同一条连接上回包，要么排进同一个发送队列，要么把「写长度 + 写正文」整帧锁住，不然 A 线程刚写了 4 bytes 长度、B 线程插进来写包，对端就会把 B 的包当成 A 的正文吞掉。[^tcp]

## 后发的请求可以先返回

![同一连接上先发送请求 41，再发送请求 42；42 先完成，41 在客户端停止等待后才返回](./images/openwrt/rpc/rpc-pending.svg)

在一条连接上先后发出 `id: 41` 和 `id: 42`：服务端把 `41` 先挂着慢处理，让 `42` 先算完回包；客户端等不及 `41` 超时了，直接把它从待等表里删掉，接着再发的 `43` 也正常收到了 `Method not found`；等最后 `41` 慢悠悠回到客户端时，接收循环一查表发现已经没这个登记项了，顺手丢掉就行。整趟下来，响应回来的次序是 `42 → 43 → 41`，底层 TCP 依然严丝合缝地按服务端写出的顺序送达，靠的就是上层的 `id` 把乱序结果对回原主。[^tcp] [^jsonrpc]

实现上通常是在发包前把 `id` 和等待句柄记进一张表，后台一个接收循环拆出一帧就查表唤醒谁；某条调用超时只剔除它自己，不影响整条连接继续给别的请求用。不过旧 `id` 在迟到响应还没消化完前别急着复用，免得张冠李戴；就算用 JSON-RPC 的批量请求把多条塞进一个数组，回来的响应数组也不保证按原位置排列，照样得拿 `id` 认领。[^jsonrpc]

### 方法名找对了，还要找到承载它的服务

消息格式定好了，客户端还得先找到服务端在哪。简单场景下直接写死 IP 和端口就行；要是后端挂了一排实例，就得先通过服务名（或者 DNS）解析出一组候选地址，再按负载均衡挑一个连上去。连上机器之后，服务端再根据请求里的 `method` 分派到具体的 `hello` 函数。[^jsonrpc] [^grpc-discovery]

以常用的 gRPC 为例，客户端会先对着目标服务名建一个 channel（连接池和负载均衡就在这一层管），再从它上面生成 stub 来发调用。底层复用了 HTTP/2，每条调用各自占一条 HTTP/2 流同时推进；gRPC 自己还在消息前头包了 `1 byte` 压缩标志和 `4 bytes` 长度头，照样不指望 HTTP/2 的 `DATA` 帧正好一帧装一条消息。至于哪条连接断了怎么收尾、哪些失败能重试，也都交给 RPC 这一层统一处理。[^grpc-core] [^grpc-discovery] [^grpc-wire] [^grpc-retry]

## 回包没到，计数器可能已经加过了

`hello` 多问两次无所谓，可要是把方法换成 `counter.add(1)`，多发一次计数就会多加 1。假设遇到这种倒霉情况：服务端其实已经把 `+1` 写入数据库提交了，偏偏回包半路丢了。客户端死等超时后停下来，手里什么结果都没有——哪怕底层 TCP 早就确认过请求包送达，也只证明对方内核收到了数据，绝不等于业务办成了；反过来，没收到 RPC 回包，更不能以为服务端什么都没干。[^tcp] [^oncrpc]

![第一次计数提交后响应未送达；重试如果没有业务操作键会再次累加，复用同一操作键时返回已有结果](./images/openwrt/rpc/rpc-retry.svg)

两组计数都从 `0` 开始。第一次用 `id: 51`，重连后用 `id: 52` 再请求一次，然后用 `counter.get` 读回状态。

| 次序 | 没有操作键 | 两次都带 `key: "op-7"` |
| --- | --- | --- |
| `51` 提交后不回包 | 计数变为 `1` | 计数变为 `1`，同时保存操作键和结果 |
| `52` 再发 `counter.add` | 再加一次，返回 `2` | 找到已有记录，返回 `1` |
| `53` 调用 `counter.get` | 读到 `2` | 读到 `1` |

把 `id` 和 `key` 的分工拎清楚：`id` 只负责把这次请求和这次回包配成对，重发请求时要换新 `id`；`key` 标记的则是「同一件业务操作」，重试必须带着同一个 `"op-7"` 上去。就算重试时把 `id` 照抄成 `51`，JSON-RPC 协议本身也不会替你去重。只要服务端在同一个 SQLite 事务里顺手记下「`op-7` 已经做过、结果是 1」，重连后再收到 `"op-7"` 就能直接把老结果退回去——要是有人拿同一个 `"op-7"` 改个不同的增量再试，直接返回冲突错误。当然，真到多服务链路里，本地这一张去重表只能兜住自己这步，管不着下游发出去的外部调用。[^jsonrpc] [^sqlite]

一个操作执行一遍跟执行十遍结果一样，就叫**幂等**——「把值设成 1」是幂等的，「在原值上加 1」就不是。再看几个容易搞混的控制手段：设截止时间只是告诉调用方最多等多久；发取消请求也只能让服务端停下还没干完的活，已经提交的修改不会自动撤销。真要重发，得配上重试次数上限和等待间隔，并且所有重试共享最初的总时间预算；实在拿不准到底成功没有，还可以拿着操作键去反查一次状态。[^http-retry] [^grpc-deadline] [^grpc-retry]

## OpenWrt：LuCI 的 `call` 怎样到达 ubus

![LuCI 发出 HTTP 上的 JSON-RPC call，uhttpd 按会话检查权限，经 ubusd 把调用交给 system 对象](./images/openwrt/rpc/luci-ubus.svg)

OpenWrt 的 Web 管理界面 LuCI 就是一套现成的 HTTP + JSON-RPC 实战。前端用 `rpc.declare()` 把远端方法包成一个本地 JavaScript 函数：比如想查设备信息，目标对象是 `system`、方法是 `board`。浏览器发出去的外层 JSON-RPC 方法统一叫 `call`，`params` 里依次放会话标识、对象名、方法名和参数：[^luci] [^uhttpd] [^procd]

```json title="LuCI 对 system.board 的调用"
{
  "jsonrpc": "2.0",
  "id": 17,
  "method": "call",
  "params": ["<session-id>", "system", "board", {}]
}
```

路由器收到请求后，先由 `uhttpd` 的 `uh_ubus_handle_request_object()` 解开 `call`，拿 `ubus_lookup_id()` 查出 `system` 的对象 ID；开启会话鉴权时，`uh_ubus_allowed()` 会问一下 `rpcd` 的 `session.access`，确认当前会话有没有权限调用这个对象和方法。放行后，`uh_ubus_send_request()` 调 `ubus_invoke_async()`，由 `libubus` 顺着本机 Unix 域 socket 把 `UBUS_MSG_INVOKE` 交给 `ubusd`，再转给注册了 `system.board` 的 `procd` 进程执行。整条链上，`rpcd` 管会话和权限，`procd` 才真正提供 `system.board`。[^uhttpd] [^rpcd] [^libubus] [^ubusd] [^procd]

看回包也得一层一层剥：最外层 HTTP 返回 `200`，只说明请求送到了 `uhttpd`；里面有没有 `error` 归 JSON-RPC 管；至于 `system.board` 本身成没成功，还得看 LuCI 这套桥接的 `result` 数组第一项——ubus 状态码是 `0` 才算成功，后面才是业务数据。不像前面 `hello` 成功时直接返回字符串。[^luci] [^uhttpd] [^jsonrpc]

在路由器 shell 里用下面两条命令，能直接跳过浏览器和 HTTP，在本地查看对象和调接口——不过本地能通，只能证明 `ubusd` 和 `procd` 正常，证明不了 Web 会话里的 `rpcd` 权限也放行了：[^ubus-cli] [^ubusd] [^uhttpd]

```bash title="查看并调用本地 ubus 对象"
ubus -v list system
ubus call system board
```

[^jsonrpc]: [JSON-RPC 2.0 规范：请求、通知、响应、错误和批量调用](https://www.jsonrpc.org/specification)。
[^oncrpc]: [RFC 5531 §4–5：远程调用模型、传输与无法收到应答时的执行语义](https://www.rfc-editor.org/rfc/rfc5531.html#section-4)。
[^tcp]: [RFC 9293 §2：TCP 提供可靠、有序的 byte 流](https://www.rfc-editor.org/rfc/rfc9293.html#section-2)，[§3.9.1：发送和接收接口，PSH 不划分记录](https://www.rfc-editor.org/rfc/rfc9293.html#section-3.9.1)。
[^json]: [RFC 8259 §8.1：JSON 的字符编码与 UTF-8](https://www.rfc-editor.org/rfc/rfc8259.html#section-8.1)。
[^grpc-core]: [gRPC 核心概念：服务定义、stub、RPC 生命周期与 channel](https://grpc.io/docs/what-is-grpc/core-concepts/)。
[^grpc-wire]: [gRPC over HTTP/2：请求路径、带长度的消息和 DATA 帧关系](https://github.com/grpc/grpc/blob/master/doc/PROTOCOL-HTTP2.md)。
[^grpc-discovery]: [gRPC：名称解析](https://grpc.io/docs/guides/custom-name-resolution/)，[服务配置与负载均衡策略](https://grpc.io/docs/guides/service-config/)。
[^grpc-deadline]: [gRPC：截止时间、取消与服务端处理](https://grpc.io/docs/guides/deadlines/)。
[^grpc-retry]: [gRPC：重试策略、退避与透明重试](https://grpc.io/docs/guides/retry/)。
[^http-retry]: [RFC 9110 §9.2.2：幂等方法和重试条件](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2)。
[^sqlite]: [SQLite：事务如何开始、提交和回滚](https://sqlite.org/lang_transaction.html)。
[^luci]: [LuCI `rpc.js`：`declare()`、HTTP POST 和 ubus 返回值处理](https://github.com/openwrt/luci/blob/master/modules/luci-base/htdocs/luci-static/resources/rpc.js)。
[^uhttpd]: [uhttpd `ubus.c`：解析 JSON-RPC、检查会话、调用 ubus 并构造响应](https://github.com/openwrt/uhttpd/blob/master/ubus.c)。
[^rpcd]: [rpcd `session.c`：`session.access` 和会话访问控制](https://github.com/openwrt/rpcd/blob/master/session.c)。
[^libubus]: [libubus 请求发送与应答分派](https://github.com/openwrt/ubus/blob/master/libubus-req.c)，[Unix 域 socket 的收发](https://github.com/openwrt/ubus/blob/master/libubus-io.c)。
[^ubusd]: [ubusd 协议处理：对象查找与转发 `UBUS_MSG_INVOKE`](https://github.com/openwrt/ubus/blob/master/ubusd_proto.c)。
[^procd]: [procd `system.c`：`system` 对象和 `board` 方法](https://github.com/openwrt/procd/blob/master/system.c)。
[^ubus-cli]: [ubus 命令：`list` 与 `call`](https://github.com/openwrt/ubus/blob/master/cli.c)。
