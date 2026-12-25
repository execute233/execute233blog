---
title: "从一台服务器学Linux（六）：文本处理流与稳健的Shell脚本"
published: 2026-12-19
section: learning
description: "用 8 条 Nginx 访问日志复现一次 5xx 误报，按字段统计来源 IP 和状态码，再用 strace 观察管道缓冲，写一个能处理特殊文件名、失败时不覆盖旧归档的 Bash 脚本。"
tags: [Linux, Ubuntu, Shell, Bash, 文本处理, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 6
  title: "文本处理流与稳健的 Shell 脚本"
---

## 明明只返回了 4 次 5xx，怎么数出了 5 次？

支付接口刚发完版，同事问：「刚才有多少请求失败了？是不是同一个客户端在重试？」翻开 Nginx 访问日志，先看两行：

```text
192.0.2.10 - - [19/Dec/2026:10:00:01 +0000] "GET /pay HTTP/1.1" 200 502 "-" "app/1"
192.0.2.10 - - [19/Dec/2026:10:00:02 +0000] "POST /pay HTTP/1.1" 502 157 "-" "app/1"
```

拿 `grep -E ' 5[0-9]{2} '` 一搜，两行全都会被拎出来。其实第一行的 `502` 是响应体大小（单位是 bytes），真正的 HTTP 状态码是 `200`；只有第二行的 `502` 才是状态码。就算你在数字前后补上空格，`grep` 依然不知道你想盯的是哪一列。

[上一篇](/posts/linux/从一台服务器学linux五shell怎样执行命令进程重定向与管道/)聊了 Bash 怎么把上一条命令的标准输出接到下一条命令的标准输入。真拿去干活，还得再多问两句：管道里传的每条记录到底对应哪个字段？上游没吐出数据，到底是真没有，还是读日志的时候报错了？前一个问题决定了统计靠不靠谱，后一个决定了这条命令敢不敢塞进定时任务里自己跑。

### 准备一份能手算的访问日志

后面的实验用普通用户的 Bash 就行，在同一个终端里按顺序往下跑。建议先敲一行 `bash` 回车开个子 Shell，等新提示符出来再粘贴下面的命令，做完直接 `exit` 退回原终端，环境变量和工作目录都不会乱。整个过程只折腾自己造的模拟数据，不会碰 `/var/log/nginx/`。

```bash title="生成 8 条模拟请求" frame="terminal" showLineNumbers=false
lab=$(mktemp -d) || exit 1
cd "$lab" || exit 1
printf '实验目录：%s\n' "$PWD"
cat > access.log <<'LOG'
192.0.2.10 - - [19/Dec/2026:10:00:01 +0000] "GET /pay HTTP/1.1" 200 502 "-" "app/1"
192.0.2.10 - - [19/Dec/2026:10:00:02 +0000] "POST /pay HTTP/1.1" 502 157 "-" "app/1"
192.0.2.20 - - [19/Dec/2026:10:00:03 +0000] "GET /cart HTTP/1.1" 503 162 "-" "app/2"
192.0.2.10 - - [19/Dec/2026:10:00:04 +0000] "GET /pay?id=17 HTTP/1.1" 200 351 "-" "app/1"
192.0.2.20 - - [19/Dec/2026:10:00:05 +0000] "POST /pay HTTP/1.1" 502 157 "-" "app/2"
192.0.2.30 - - [19/Dec/2026:10:00:06 +0000] "GET /old HTTP/1.1" 404 153 "-" "bot/1"
192.0.2.10 - - [19/Dec/2026:10:00:07 +0000] "POST /pay HTTP/1.1" 500 112 "-" "app/1"
192.0.2.20 - - [19/Dec/2026:10:00:08 +0000] "GET /cart HTTP/1.1" 200 320 "-" "app/2"
LOG
wc -l < access.log
grep -nE ' 5[0-9]{2} ' access.log
```

`wc -l` 数的其实是换行符。这里每条请求占一行，末尾也带换行符，所以数出来是 `8`；`grep -n` 命中的行号是 `1、2、3、5、7`。第 1 行这个反例先留着，后面每改一次命令，拿它一眼就能看出有没有混进误报。

:::note[实验准备]
基础示例用普通用户的 Bash，搭配系统自带的 `mawk` 或 `gawk` 就能跑完。后面的对照实验会用到 `rg`、`jq`、`gawk`、`strace` 和 `shellcheck`，测试机上缺哪个按需执行 `sudo apt install ripgrep jq gawk strace shellcheck` 装一下就行。下文给出的 `strace` 输出和系统调用耗时来自 Ubuntu 26.04 LTS 上的实测，换一台内核版本或负载不同的机器跑，具体耗时和时间戳肯定会有出入，重点看现象和对比。
:::

## 从原始行到统计结果

Nginx 允许给不同的 `access_log` 配不同的 `log_format`。上面这份样本用的是默认的 `combined` 格式，依次是来源地址、身份信息、时间、带双引号的请求行、状态码、响应体大小、Referer 和 User-Agent。线上排查前，记得先核对一下站点实际配的日志格式，特别是开头有没有被顺手塞进域名或反代地址。[^nginx]

![根据输入是整行、字段、JSON 还是路径，选择 grep、sed、awk、jq 或 NUL 分隔的文件名管道](./images/shell-scripting/text-tools.svg)

### `grep` 找候选行，`sed` 截取和改写样本

排查通常先缩范围。这里只想按字面量找 `/pay`，带个 `-F` 当普通字符串匹配就够了，没必要动用正则。`rg` 是 ripgrep 的命令名，直接指明文件名去搜，它和 `grep` 在这份样本里都能找出 5 行。

```bash title="筛选和改写样本" frame="terminal" showLineNumbers=false
grep -nF '/pay' access.log
rg -nF '/pay' access.log
sed -n '2,4p' access.log
sed -nE '2,4{s#\?[^ ]* HTTP/#?MASKED HTTP/#;p;}' access.log
```

`sed` 默认每处理完一行就往标准输出吐一行，加上 `-n` 把默认输出关掉，`2,4` 圈出第 2 到第 4 行（含首尾），再靠 `p` 手动打出来。最后一条特意拿 `#` 当替换分隔符，省得给 `HTTP/` 里的斜杠挨个加反斜杠转义。跑完能看到第 4 行变成了 `GET /pay?MASKED HTTP/1.1`，原来的 `access.log` 纹丝未动。

不过别太高估这两条命令。`grep -F '/pay'` 同样会把 `/payment` 或者 Referer 里夹着 `/pay` 的行一块儿捞出来；上面那条 `sed` 也只盖掉了请求行里的查询串，离整行脱敏差得远。真要把日志贴给别人看，最稳妥的还是只拎出排障真正需要的几个字段。

正则语法本身可以看站内的[《正则表达式完全指南》](/posts/backend/正则表达式完全指南/)。在命令行里敲正则，真正容易踩坑的是搞不清手里的表达式归谁解析。[^regex]

| 工具 | 默认规则 | 需要注意的开关 |
|---|---|---|
| GNU `grep` | 基本正则 BRE | `-E` 用扩展正则 ERE，`-F` 按固定字符串找，支持 PCRE2 的构建可用 `-P` |
| GNU `sed` | BRE | `-E` 切换到 ERE，不提供 `grep -P` 那样的开关 |
| `awk` | `/表达式/` 和 `~` 使用 ERE 语法 | 不必加 `-E`，也不能直接照搬 PCRE 的前后查找 |
| `rg` | 默认使用 Rust 正则引擎 | `-F` 查字面量，`-P` 需要编译时包含 PCRE2，可用 `rg --pcre2-version` 核对 |

比如匹配连续 3 位数字，BRE 要写成 `'[0-9]\{3\}'`，ERE 直接写 `'[0-9]{3}'` 就行。最外面记得套单引号，让 Bash 别乱动里面的反斜杠和花括号，原封不动交给工具去解析。

### `awk` 按请求行的边界取状态码

网上到处流传的 `awk '{print $1, $9}' access.log` 在这 8 行里确实能跑对，但你得想想：第 9 列是怎么数出来的？默认情况下 `awk` 只认连续空白，时间和时区占两列，`"GET /pay HTTP/1.1"` 又拆成三列，双引号在它眼里就是个普通字符，根本不管分组。[^awk]

给它塞一条不带完整请求行的异常记录试试：

```bash title="对比两种分隔符" frame="terminal" showLineNumbers=false
sample='192.0.2.40 - - [19/Dec/2026:10:00:09 +0000] "-" 400 0 "-" "-"'
printf '%s\n' "$sample" | awk '{print $9}'
printf '%s\n' "$sample" | awk -F'"' '{print "[" $3 "]"}'
```

第一条直接吐出了 `"-"`，列都串到 Referer 上去了；第二条输出 `[ 400 0 ]`。拿双引号当分隔符之后，`$2` 是整段请求，`$3` 是请求和 Referer 中间那截文本。不管请求行里到底有几个词，状态码稳稳落在 `$3` 开头。

把这个法子用到样本上，先洗出一份只有两列的中间文件。留着它既方便肉眼逐行核对，后面做统计也不用一遍遍重解析原日志。

```bash title="提取 IP 和状态码" frame="terminal" showLineNumbers=false
awk -F'"' '{
    split($1, client, " ")
    split($3, reply, " ")
    print client[1], reply[1]
}' access.log > requests.txt
cat requests.txt
```

```text
192.0.2.10 200
192.0.2.10 502
192.0.2.20 503
192.0.2.10 200
192.0.2.20 502
192.0.2.30 404
192.0.2.10 500
192.0.2.20 200
```

`split()` 的第三个参数传单个空格时，`awk` 有个挺省心的约定：自动跳过首尾空白，把连续空白当成一个分隔符处理。这样 `client[1]` 和 `reply[1]` 就刚好拿到各自的第一列。`print` 默认拿一个空格拼接两列，正好给后面的 `cut` 留好了边界。

当然，这套切法前提是日志遵循这个引号排布和 Nginx 默认转义规则。要是换了 `log_format`、日志里混进了别的格式，或者配了 `escape=none`，就得重新核对一遍。真用来出正式报表时，解析失败的行最好单独记账，别糊里糊涂把缺了状态码的请求算成成功。

### `sort` 和 `uniq` 统计来源，`awk` 汇总错误

```bash title="按来源和状态码统计" frame="terminal" showLineNumbers=false
cut -d ' ' -f 1 requests.txt | sort | uniq -c | sort -nr | sed -n '1,3p'
grep -E ' 5[0-9]{2}$' requests.txt | awk '{print $1}' | sort | uniq -c | sort -nr
awk '$2 ~ /^5[0-9][0-9]$/ { count[$2]++ }
     END { for (code in count) print code, count[code] }' requests.txt | sort
```

| 统计口径 | 结果 |
|---|---|
| 全部 8 条请求 | `192.0.2.10` 有 4 条，`192.0.2.20` 有 3 条，`192.0.2.30` 有 1 条 |
| 只保留 5xx | `192.0.2.10` 和 `192.0.2.20` 各有 2 条 |
| 按状态码分组 | `500` 有 1 条，`502` 有 2 条，`503` 有 1 条 |

第一条命令里两次 `sort` 排的不是同一样东西。第一次按 IP 排，目的是把相同地址凑到一块儿——因为 `uniq -c` 只会合并挨在一起的重复行；第二次则是按 `uniq -c` 贴在行首的次数排，`-n` 按数字比大小，`-r` 从大到小倒序。要是省掉第一次 `sort`，隔了几行又冒出来的 `192.0.2.10` 就会被拆成好几组各自计数。[^sort]

第二条虽然还是用 `grep`，但这次不会误报了——前面已经把输入洗成了两列，行尾的三位数只可能是状态码。第三条直接拿状态码当 `awk` 关联数组的键，撞见一条 5xx 就加一，整份文件扫完再进 `END` 块打印。因为 `awk` 遍历数组不保证顺序，末尾顺手再 `sort` 一下。

回到开头同事问的事：所有接口加起来一共 4 次 5xx，但里面有一次 `503` 是 `/cart` 的。只想盯 `POST /pay`，还得把请求行重新加回过滤条件里：

```bash title="筛选 POST /pay 的 5xx" frame="terminal" showLineNumbers=false
awk -F'"' '$2 ~ /^POST \/pay(\?[^ ]*)? HTTP\// {
    split($1, client, " ")
    split($3, reply, " ")
    if (reply[1] ~ /^5[0-9][0-9]$/) print client[1], reply[1]
}' access.log
```

结果很清楚：`192.0.2.10` 拿到一次 `502`、一次 `500`，`192.0.2.20` 拿到一次 `502`。这时候你可以放心回同事「支付接口有 3 次服务端错误」，但千万别直接拍板说「同一笔支付重试了 3 次」——一个出口 IP 后面可能挂着一大批用户，到底是不是重试，还得翻业务请求 ID 或幂等键才能定。

### JSON 日志直接交给 `jq`

要是日志本来就是一行一个 JSON 对象，就别再跟引号较劲了，直接上 `jq`。下面两行故意把键的顺序倒了一下：

```bash title="从 JSON 提取两列" frame="terminal" showLineNumbers=false
jq -r 'select(.status >= 500 and .status < 600) | [.ip, .status] | @tsv' <<'JSON'
{"ip":"192.0.2.10","status":200,"bytes":502}
{"status":502,"ip":"192.0.2.20","bytes":157}
JSON
```

结果只剩 `192.0.2.20` 和 `502`，中间隔着一个制表符。`-r` 让 `jq` 直接吐纯文本（不带 JSON 引号），`@tsv` 帮你把字段边界对齐。这里默认 `.status` 是数字；要是日志采集器把它写成了字符串 `"502"`，记得先在过滤器开头补一句 `.status |= tonumber |` 再比大小，因为 `jq` 不会像某些脚本语言那样帮你悄悄把字符串转成数字。[^jq]

## 管道为什么时快时慢

把静态文件换成实时刷新的日志，画风马上就变了。下面这条命令挂在终端里，明明日志文件已经多了一行，屏幕却可能干等半天，然后突然哗啦一下吐出一整批：

```bash title="按 Ctrl+C 结束" frame="terminal" showLineNumbers=false
tail -n 0 -f access.log | grep -F '/pay' | awk '{print $1}'
```

![grep 的用户态输出缓冲、write 系统调用、有限容量的内核管道与 awk 的 read 调用，区分攒批延迟和下游背压](./images/shell-scripting/pipe-backpressure.svg)

### 先看 `grep` 有没有调用 `write()`

GNU `grep` 的标准输出连着终端时，一般遇换行就刷出去；一旦后面接了管道，默认会切成全缓冲——攒够一大块才往外写。也就是说，`grep` 其实早就读到并匹配了那条请求，只是还扣在自己的用户态缓冲区里，压根没交给内核。下游就算死盯着 `read()` 等，也读不到还卡在 `grep` 肚子里的那几行。[^grep]

验证这个现象不用开两个终端。写个小函数隔 1 秒吐一行，用 `strace` 只盯 `grep` 的 `write()` 系统调用。注意末尾的管道不能省，省了输出就直接连到终端，触发不了全缓冲。

```bash title="对比 grep 缓冲方式" frame="terminal" showLineNumbers=false
emit() {
    printf '502\n'
    sleep 1
    printf '503\n'
}
emit | strace -tt -e write grep -E '^5' | awk '{print $1}'
emit | strace -tt -e write grep --line-buffered -E '^5' | awk '{print $1}'
```

跑完能看到两组 `write()` 记录（省掉了进程退出那几行）：

```text
06:28:07.333107 write(1, "502\n503\n", 8) = 8

06:28:07.345037 write(1, "502\n", 4)    = 4
06:28:08.338402 write(1, "503\n", 4)    = 4
```

第一组憋到输入彻底结束才一次性写出，第二组则隔了约 1 秒各写一次。两边总共写的都是 8 bytes，差别全在第一条记录什么时候能露面。所以在线上实时跟日志时，顺手把缓冲关掉会舒服很多：

```bash title="逐行刷新，Ctrl+C 结束" frame="terminal" showLineNumbers=false
tail -n 0 -f access.log |
    grep --line-buffered -F '/pay' |
    gawk -F'"' '{print $2, $3; fflush()}'
```

碰到没提供 `--line-buffered` 这类选项的命令，还可以试试 `stdbuf -oL`。把上面例子里的 `grep --line-buffered` 换成 `stdbuf -oL grep`，同样能看到两次独立的 `write()`。不过 `stdbuf` 不是万能的，它依赖目标程序走兼容的 C 标准 I/O 流，而且自己没去重设缓冲。如果程序直接调 `write()`、自己在内存里攒批，或者像 `awk` 那样压根要等到 `END` 块才打印，`stdbuf` 也拿它没办法。[^buffer]

### 再看下游有没有及时读走数据

还有一种卡顿刚好反过来：`grep` 已经使劲在写了，下游却消化不过来。Linux 的匿名管道缓冲区容量有限，里面跑的是纯粹的字节流，并没有「一行对应一次系统调用」这种约定。普通阻塞模式下，管道塞满了、读端又还活着，写的那一头就只能干等读端把数据抽走、腾出空位。`grep` 一卡住，自然也没法继续从 `tail` 读新日志，这种等待顺着管道一路顶回上游，就是**背压**。[^pipe]

把 `strace` 的 `-tt` 换成 `-T`，就能顺手看每次系统调用卡了多久。让 `dd` 从 `/dev/zero` 拿 1 MiB 数据往管道里灌，第一组让 `wc` 立刻读，第二组让读端先睡 1 秒再动手：

```bash title="对比写入耗时" frame="terminal" showLineNumbers=false
strace -T -e write -s 8 dd if=/dev/zero bs=1M count=1 status=none | wc -c
strace -T -e write -s 8 dd if=/dev/zero bs=1M count=1 status=none |
    { sleep 1; wc -c; }
```

两组最后都稳稳读到了 `1048576` bytes。实测里 `dd` 都是靠一次 `write()` 把这 1 MiB 写完的，但第一组只花了 `0.000765` 秒，第二组拖到了 `0.983893` 秒。多出来的是读端的睡眠时间，记到账上的却是写端的耗时。顺带一提，一次 `write()` 能送完 1 MiB，可不是说内核管道一口气能塞下 1 MiB——只要这次调用还没返回，读端就能一边往外抽数据，一边给写端腾空位。

想亲眼看看两个进程是不是真的接在同一根管道上，直接查 `/proc` 就行。注意左边先把当前子进程的 PID 存下来，再把 `readlink` 的输出转到标准错误，免得把诊断信息也冲进管道里：

```bash title="核对两端的管道编号" frame="terminal" showLineNumbers=false
{ writer=$BASHPID; readlink "/proc/$writer/fd/1" >&2; printf 'ok\n'; } |
    { reader=$BASHPID; readlink "/proc/$reader/fd/0"; cat; }
```

跑完会看到两行一模一样的 `pipe:[编号]`，末尾照常吐出 `ok`。这个编号只能说明两边接的是同一根管道，至于里面现在塞了多少数据，单靠它是看不出来的。

### 几 GB 的日志能不能直接过管道

只要单行大小可控，逐行过滤根本不用把整份大日志读进内存。不过管道只能卡住正在路上流动的那一点数据，管不着各个程序自己往内存里攒的状态。

| 操作 | 需要保留什么 | 能否在输入结束前看到结果 |
|---|---|---|
| `grep` 过滤、`sed` 单行替换、`awk` 逐行打印 | 当前处理的记录及缓冲 | 可以，受刷新时机影响 |
| `uniq -c` | 当前连续的一组及计数 | 遇到下一组才能输出上一组 |
| `awk` 按 IP 累计并在 `END` 打印 | 每个不同 IP 的计数 | 这段写法要等到输入结束 |
| 普通全局 `sort` | 待排序的数据，必要时借助临时文件 | 要读完输入才能确定完整顺序 |

所以拿 `awk` 数组统计 5xx 分布很稳，状态码顶多也就 100 种，内存根本涨不起来；可要是把键换成每条请求都不一样的请求 ID，这个数组就会跟着日志一路飙大。至于 `tail -f` 后面直接挂全局 `sort`，那就更尴尬了——日志源源不断没有尽头，`sort` 等不到 EOF，排名也就永远出不来。想做实时榜单，得先划出时间窗口。

:::tip[Ubuntu 26.04 上先认清工具实现]
在 Ubuntu 26.04 LTS 默认环境里，`sort`、`uniq`、`cut`、`wc`、`mktemp` 和 `stdbuf` 走的是 uutils 0.10.0，而 `rm` 保留了 GNU coreutils 9.7。不确定的话，敲一下 `type -a sort`、`sort --version` 和 `dpkg -L gnu-coreutils` 就能看明白。系统同时也带着 `gnusort`、`gnuuniq`、`gnustdbuf` 这些带 `gnu` 前缀的命令，哪天想核对某个冷门参数的行为，直接调它们对照就行，用不着把整台机器的工具换掉。上面用的 `sort | uniq -c` 都是两边共通的基础用法，不挑实现。
:::

## 从临时命令到 Bash 脚本

### 「今天没有错误」不等于「今天没有日志」

假设每天都要巡检 `requests.txt` 里有没有冒出 `504`。手头这份样本确实没有 `504`，所以下面的管道会打个 `0`。坏就坏在，哪怕文件压根不存在，`grep` 往标准错误报了一句错，下游的 `wc -l` 照样收到空输入，老老实实给你回一个 `0`。

```bash title="对比管道退出状态" frame="terminal" showLineNumbers=false
(
    set +o pipefail
    grep -E ' 504$' requests.txt | wc -l
    printf '整体=%s 各段=%s\n' "$?" "${PIPESTATUS[*]}"

    set -o pipefail
    grep -E ' 504$' requests.txt | wc -l
    printf '整体=%s 各段=%s\n' "$?" "${PIPESTATUS[*]}"

    grep -E ' 504$' missing.txt | wc -l
    printf '整体=%s 各段=%s\n' "$?" "${PIPESTATUS[*]}"
)
```

| 场景 | `grep` | `wc` | 管道整体 |
|---|---:|---:|---:|
| 没有匹配，默认规则 | 1 | 0 | 0 |
| 没有匹配，开启 `pipefail` | 1 | 0 | 1 |
| 文件不存在，开启 `pipefail` | 2 | 0 | 2 |

默认情况下，Bash 只认管道最后一段的退出码。打开 `pipefail` 之后，只要管道里有任何一段失败，整体就取最靠右的那个非零退出码，全员成功才返回 `0`。各段各自的退出码放在 `PIPESTATUS` 数组里，但只要再跑下一条普通命令它就会被刷掉，所以这里在同一个 `printf` 里把 `$?` 和它一口气读出来。[^bash]

写脚本经常顺手在开头放一行 `set -euo pipefail`，但它不是护身符，三个开关各有各的盲区：

- `-e` 会在多数未处理报错时直接停掉脚本，但放在 `if` 条件、`while` 判断，或者 `&&`、`||` 列表的非末尾位置时不会触发。更隐蔽的是，只要把整个函数放进 `if 函数名` 里调用，函数体内部的 `-e` 也会跟着受影响。
- `-u` 只拦未定义的变量，遇到 `dest=''` 这种已经定义、只是值为空的情况直接放行。要防空字符串，得用 `[[ -n $dest ]]` 判断，或者干脆写 `${dest:?目标目录不能为空}`，把未定义和空串一块儿拦掉。
- `pipefail` 只管把非零状态透传出来，不管它算不算业务出错。像 `grep` 没搜到东西会返回 `1`，`head` 读够行数提前退场时，上游还可能吃个 `SIGPIPE` 跟着返回非零。这些都得结合业务自己接住。

比如巡检脚本把「没有 504」算正常，那就放进 `if` 里专门拆开判断 `grep` 的退出码。千万别图省事写 `grep ... || true`，那会把「文件不存在」这种真故障也一块儿吞了。

```bash title="区分无匹配和读取失败" frame="code"
count_504() {
    local total status
    if total=$(grep -cE ' 504$' -- "$1"); then
        printf '%s\n' "$total"
    else
        status=$?
        if (( status == 1 )); then
            printf '0\n'
        else
            return "$status"
        fi
    fi
}
count_504 requests.txt
```

`local total status` 把两个变量圈在函数内部。这里故意把声明和赋值拆开写，是有讲究的：如果图快写成 `local total=$(grep ...)`，拿到的其实是 `local` 这条内建命令的退出码，直接把 `grep` 的报错给盖掉了。拆开后用普通赋值接住输出，一掉进 `else` 马上把 `$?` 存下来，状态才不会丢。

### 文件名不是按空格拼接的字符串

下面假装这批日志已经轮转完了，不会再有新内容写入。我们专门造三个难伺候的副本，把空格、换行符和开头的短横线全安排上：

```bash title="保留文件名边界" frame="terminal" showLineNumbers=false
mkdir 'rotated logs' archives
files=('access 01.log' $'access\n02.log' '-old.log')
for name in "${files[@]}"; do
    cp -- access.log "rotated logs/$name"
done
find 'rotated logs' -type f -name '*.log' -print0 |
    xargs -0 -r wc -l --
```

`"${files[@]}"` 会把每个数组元素原样展开成独立参数，加上双引号的 `"$name"` 也不会让里面的空格、换行或通配符被 Bash 二次切分或展开；`--` 则是跟 `cp`、`wc` 打个招呼：后面的全当文件路径处理，别再把 `-old.log` 当成命令行选项了。双引号和 `--` 各守一摊，缺一不可。

跨进程递文件名的时候，`find -print0` 用 NUL 字符做分隔，`xargs -0` 按同样的约定还原参数——Linux 文件名里连换行符都能塞，唯独不能出现 NUL。顺手带上 `-r`，免得没找到文件时 `xargs` 还空跑一次 `wc`。这里三个文件各有 8 行，加起来一共 24 行；顺带提醒一句，别靠数屏幕上打了几行来猜有几个文件，文件名自己就可能带换行。[^paths]

另外别忘了，`xargs` 遇到参数太长会自动分批跑。分批跑 `wc` 顶多出几段汇总，要是分批跑 `tar -czf logs.tar.gz`，每一批都会把同名归档重新覆盖一遍，最后包里只剩最后一批文件。下面干脆换种思路，直接让 GNU `tar` 读一份完整的文件清单。

## 实验：写一个不覆盖旧结果的日志归档脚本

先定好脚本的规矩：接收两个目录参数，第一个放已经停写的 `.log` 文件，第二个放打好的归档包。两个目录都由自己管控，目标目录别套在源目录里面，并且所在文件系统支持硬链接。找不到日志就返回非零；成功时只往标准输出打一行最终路径；重复跑的时候，绝不能把上一次的 `logs.tar.gz` 给盖掉。

![校验参数后创建私有临时目录，用 find 和 tar 生成并试读归档，ln 成功后输出路径，退出时清理临时文件](./images/shell-scripting/archive-flow.svg)

把下面这份脚本存到实验目录里，起名叫 `archive-logs.sh`。直接 `bash archive-logs.sh` 跑就行，用不着 `sudo`，也别用 `source` 把它加载进当前终端。

```bash title="archive-logs.sh" frame="code"
#!/usr/bin/env bash
set -euo pipefail
umask 077

if (( $# != 2 )); then
    printf '用法：%s 源目录 目标目录\n' "$0" >&2
    exit 2
fi

source_dir=$1
dest_dir=$2
if [[ ! -d $source_dir || ! -d $dest_dir ]]; then
    printf '源目录和目标目录都必须存在\n' >&2
    exit 2
fi
[[ $source_dir == /* ]] || source_dir=./$source_dir

work=$(mktemp -d -- "$dest_dir/.archive.XXXXXXXX")
trap 'rm -rf -- "${work:?}"' EXIT

pack_logs() {
    local list="$work/files" archive="$work/logs.tar.gz"
    (cd -- "$source_dir" && find . -type f -name '*.log' -print0) > "$list"
    if [[ ! -s $list ]]; then
        printf '没有可归档的 .log 文件\n' >&2
        return 1
    fi

    tar -czf "$archive" -C "$source_dir" --null -T "$list"
    tar -tzf "$archive" > /dev/null
    ln -T -- "$archive" "$dest_dir/logs.tar.gz"
    printf '%s\n' "$dest_dir/logs.tar.gz"
}

pack_logs
```

### 为什么要多写一个临时目录

如果直接把正式路径塞给 `tar -czf`，打包刚起头，外面就能看见这个文件名；万一写到一半崩了，目录里还会留个看着像成品、其实残缺不全的坏包。多建一个临时目录，就是为了把「正在写」和「正式对外交付」拆开。

1. 先检查参数，再动目录。`#!/usr/bin/env bash` 从 `PATH` 里找 Bash，后面的 `[[ ... ]]` 和 `pipefail` 都离不开 Bash 语义。先看 `$#` 对不对再读 `$1`、`$2`，`umask 077` 顺手把新建文件的默认权限收紧。
2. 只清理自己建的临时目录。`mktemp -d` 在目标目录里开一个私有工作目录，`trap` 故意用单引号包住命令，等脚本退出时再去展开变量。`${work:?}` 用来兜底拒绝空路径，确保删的永远是这个临时目录，不会波及调用方传进来的源目录。不过碰上 `SIGKILL` 或者直接断电，`EXIT` 钩子也没法保证执行。[^trap]
3. 先让 `find` 完整跑完。给相对路径补上 `./`，能挡掉 `cd` 按 `CDPATH` 乱找目录并把路径印进清单的坑；把 `cd` 放进子 Shell 里，也不会改变脚本外层的工作目录。要是 `find` 中途撞上无权访问的目录，非零退出码会直接拦停脚本，不会拿着半份清单继续打包。后面 `tar -C` 切到同一个源目录来认这些相对路径，注意 `--null` 一定要写在 `-T` 前面。[^tar]
4. 打完包、试读通过，再挂出正式文件名。`tar -tzf` 能测一遍归档能不能正常遍历，但真要做恢复演练还得实打实解压。`ln -T` 把目标当成确切的文件名，且故意不加 `-f`——只要同名文件已经存在，直接报错退出。因为临时目录和目标文件就在同一个文件系统上，硬链接建好后两边指着同一个 inode；退出时清理临时目录只是摘掉其中一个名字，正式的归档稳稳留着。[^link]

这招其实就是把[第二篇的硬链接实验](/posts/linux/从一台服务器学linux二文件系统inode与链接/)搬进了脚本。它解决的是「不提前露半成品，也不误盖旧归档」，但拦不住你去打正在写入的活跃日志——那样没法保证包里所有文件来自同一时刻。真要归档活跃日志，老老实实先做日志轮转，等写入方切到新文件再动手。

### 跑一次成功流程，再故意让它失败

```bash title="归档与恢复验证" frame="terminal" showLineNumbers=false
bash -n archive-logs.sh
shellcheck archive-logs.sh
bash archive-logs.sh 'rotated logs' archives
mkdir restored
tar -xzf archives/logs.tar.gz -C restored
diff -r -- 'rotated logs' restored
```

`bash -n` 只查语法，ShellCheck 能帮你揪出不少容易踩坑的变量展开和状态处理问题。但静态检查再干净，也没法替你确认打包有没有漏文件，所以最后还是把归档解到一个空目录里，拿 `diff -r` 把文件名和内容逐一比一遍。顺畅跑通的话，ShellCheck 0.11.0 不会报错，脚本只吐出 `archives/logs.tar.gz`，`diff` 没有任何输出且退出码为 `0`。[^shellcheck]

正常路子走通了，再把三个失败分支挨个点一遍。每次都是单独起脚本跑，外层还是交互式 Bash，哪怕脚本非零退出，当前终端也不会跟着关：

```bash title="验证三个失败分支" frame="terminal" showLineNumbers=false
mkdir empty
sha256sum archives/logs.tar.gz > before.sha256
bash archive-logs.sh '' archives
printf '空路径：%s\n' "$?"
bash archive-logs.sh empty archives
printf '空目录：%s\n' "$?"
bash archive-logs.sh 'rotated logs' archives
printf '目标已存在：%s\n' "$?"
sha256sum -c before.sha256
find archives -maxdepth 1 -name '.archive.*' -print
```

跑完对照一下结果：传空路径会返回 `2`，传空目录返回 `1`，重复归档时 `ln` 报错目标已存在并返回 `1`。紧接着的 `sha256sum -c` 应该显示 `OK`，证明旧归档内容原封未动；最后那条 `find` 什么都不输出，说明临时目录也被清理得干干净净。退出码、旧文件和临时残留三件事一起验完，才算真踏实。

做完实验先拿 `pwd` 和 `ls -la` 确认一眼位置。要是这些模拟样本用不着了，在当前子 Shell 里跑下面这几行清场就行；想把 `archive-logs.sh` 留下来，记得提前拷到实验目录外面。

```bash title="清理本次实验目录" frame="terminal" showLineNumbers=false
if [[ -n ${lab:-} && $PWD == "$lab" && $lab == /tmp/tmp.* ]]; then
    cd / && rm -rf -- "$lab"
fi
exit
```

## 小结与下一篇

开头那次误报，根源其实很小：`502` 既可能是状态码，也可能是响应体大小。先把日志按字段边界理清，才算看明白那 5 条文本命中里，真正的服务端错误只有 4 次，落在 `POST /pay` 上的只有 3 次。把这套思路写进脚本，还得再多守一条底线：真没搜到错误，和压根没读到文件，不能都糊成同一个 `0`。

说到底，要是活儿主要是把现成命令串起来、输入格式规矩、挂了也能整批重来，Bash 依然最顺手。一旦要跨文件拼请求 ID、按时间窗口去重、持久化跑批进度，或者给一堆并发任务分别设超时和重试，就别跟 Shell 死磕了，直接换 Python 或 Go。分界线其实很实在：看你要在内存和磁盘里维护多少状态，以及中途挂了以后得从哪一步接着恢复。

这篇写到管道和脚本时，已经反复碰到进程互相干等的场面：`grep` 堵着等写，`awk` 悬着等读，外层脚本还得等着它们挨个退场。下一篇《进程、信号与内存》就接着顺藤摸瓜，用 `ps` 和 `/proc/<pid>/` 把这些进程翻出来看个明白：它此刻到底在跑、在睡，还是在等 I/O？收到信号后为什么没退？看到的内存占用，又有多少是它自己独占的？

[^nginx]: Nginx [ngx_http_log_module](https://nginx.org/en/docs/http/ngx_http_log_module.html)，见 `access_log`、`log_format`、默认转义和 `combined` 的字段顺序。
[^regex]: [GNU grep 手册](https://www.gnu.org/software/grep/manual/grep.html)、[GNU sed 手册](https://www.gnu.org/software/sed/manual/sed.html)与 [ripgrep 使用指南](https://github.com/BurntSushi/ripgrep/blob/master/GUIDE.md)，见匹配引擎、固定字符串和行地址。
[^awk]: GNU Awk [Specifying How Fields Are Separated](https://www.gnu.org/software/gawk/manual/html_node/Field-Separators.html)，见单个空格作为分隔符时的特殊规则。
[^sort]: GNU Coreutils [`uniq`](https://www.gnu.org/software/coreutils/manual/html_node/uniq-invocation.html) 与 [`sort`](https://www.gnu.org/software/coreutils/manual/html_node/sort-invocation.html)，见连续重复行、数值排序和临时文件。
[^jq]: [jq 手册](https://jqlang.org/manual/)，见 `select`、`tonumber`、比较运算和 `@tsv`。
[^grep]: [GNU grep 手册](https://www.gnu.org/software/grep/manual/grep.html)，见 `--line-buffered` 和 Exit Status。
[^buffer]: GNU Coreutils [`stdbuf`](https://www.gnu.org/software/coreutils/manual/html_node/stdbuf-invocation.html) 与 GNU Awk [Input/Output Functions](https://www.gnu.org/software/gawk/manual/html_node/I_002fO-Functions.html)，见标准流缓冲的适用条件和 `fflush()`。
[^pipe]: Linux [`pipe(7)`](https://man7.org/linux/man-pages/man7/pipe.7.html) 和 [`proc_pid_fd(5)`](https://man7.org/linux/man-pages/man5/proc_pid_fd.5.html)，见管道容量、阻塞读写和文件描述符链接。
[^bash]: GNU Bash [Pipelines](https://www.gnu.org/software/bash/manual/html_node/Pipelines.html) 与 [The Set Builtin](https://www.gnu.org/software/bash/manual/html_node/The-Set-Builtin.html)，见管道状态以及 `errexit` 的例外。
[^paths]: GNU Bash [Arrays](https://www.gnu.org/software/bash/manual/html_node/Arrays.html) 与 GNU findutils [`xargs(1)`](https://man7.org/linux/man-pages/man1/xargs.1.html)，见带双引号的数组展开、`-0` 和 `-r`。
[^trap]: GNU Bash [Bourne Shell Builtins](https://www.gnu.org/software/bash/manual/html_node/Bourne-Shell-Builtins.html)，见 `trap` 的 `EXIT` 处理。
[^tar]: GNU tar [NUL-Terminated File Names](https://www.gnu.org/software/tar/manual/html_node/nul.html)，见 `--null` 和 `--files-from` 如何配合。
[^link]: Linux [`link(2)`](https://man7.org/linux/man-pages/man2/link.2.html)，见目标已存在时的 `EEXIST` 和跨挂载点的 `EXDEV`。
[^shellcheck]: [ShellCheck](https://www.shellcheck.net/)，Shell 脚本静态分析工具。
