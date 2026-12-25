---
title: "从一台服务器学Linux（五）：Shell怎样执行命令：进程、重定向与管道"
published: 2026-12-19
section: learning
description: "从重定向顺序踩坑、脚本改不动当前环境变量和断开 SSH 带走后台任务三个常见现象切入，拆解 Bash 启动配置加载链、展开顺序、fork/dup2/execve 执行流、匿名管道内核缓冲与控制终端 SIGHUP 传播机制。"
tags: [Linux, Ubuntu, Shell, Bash, 进程, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 5
  title: "Shell 怎样执行命令：进程、重定向与管道"
---

软件装好后，平时跟服务器打交道最多的就是终端里的 Shell。管道和重定向谁都用过，但线上还是老碰见这四件怪事：

- 想把输出全塞进日志，敲了 `cmd 2>&1 > out.log`，结果报错照样滚满屏幕，`out.log` 里只有正常输出。
- 写了个 `./env.sh`，里面写 `export APP_ENV=prod` 和 `cd /srv/app`，跑完没报错，回头 `echo "$APP_ENV"`、`pwd` 一看，当前终端啥也没变。
- 明明把自定义工具目录加进了 `~/.bashrc`，SSH 登录后敲着好好的，放进 `cron` 或者 `ssh server "mytool"` 远程跑一条却报 `command not found`。
- 临下班敲 `python3 migrate.py &` 扔后台，合上电脑断开 SSH，第二天一看，断连那会儿任务就没了。

Shell 说到底也就是个普通用户态进程。它按固定顺序解析命令行，再靠 `fork()`、`dup2()`、`execve()`、`pipe()` 和会话信号机制让内核干活。把这几块摸透，上面四个坑自己就解开了。

## 登录与交互模式：为什么 `~/.bashrc` 有时不生效

在 Ubuntu 26.04 LTS 上，用户交互登录默认跑的是 GNU Bash 5.3（系统脚本常用的 `/bin/sh` 还是指向更轻量的 `dash`，启动快）。Bash 起来时读哪些配置文件，就看两个条件：是不是登录 Shell（login shell），是不是交互式 Shell（interactive shell）。[^bash-startup]

| 启动方式 | 典型触发场景 | Ubuntu 26.04 LTS 默认加载顺序 |
|---|---|---|
| 交互式登录 Shell | SSH 正常登录、`su - user`、`bash -l` | `/etc/profile`（顺带加载 `/etc/profile.d/*.sh` 与 `/etc/bash.bashrc`）→ 按序找首个存在的 `~/.bash_profile`、`~/.bash_login` 或 `~/.profile`（Ubuntu 默认 `~/.profile` 内会再加载 `~/.bashrc`） |
| 交互式非登录 Shell | 在终端里再敲 `bash`、桌面新建终端、`tmux` 默认新窗口 | `/etc/bash.bashrc` → `~/.bashrc` |
| 非交互式登录 Shell | `bash -lc "cmd"` | `/etc/profile` → `~/.bash_profile` / `~/.bash_login` / `~/.profile`（受保护语句限制，不执行交互配置） |
| 非交互式非登录 Shell | 运行脚本 `./deploy.sh`、`ssh host "cmd"`、`cron` 任务 | 不读 `/etc/profile`、`/etc/bash.bashrc`、`~/.profile` 或 `~/.bashrc`；仅当环境变量 `BASH_ENV` 非空时读取其指定文件 |

顺着这张表看，开头第 3 个问题就清楚了。Ubuntu 默认用户模板 `/etc/skel/.bashrc` 一开头就藏着一段守卫逻辑：

```sh title="Ubuntu 默认 ~/.bashrc 顶部的交互模式检查" frame="code"
# If not running interactively, don't do anything
case $- in
    *i*) ;;
      *) return;;
esac
```

这里的 `$-` 会展开成当前 Shell 启用的选项字母串，`i` 代表交互模式。只要不是交互式终端，哪怕手动 `source ~/.bashrc`，也会在这儿直接 `return`。所以 `ssh server "mytool"` 这类非交互远程执行既不加载 `~/.profile`，就算碰到 `~/.bashrc` 也会跳过里面的交互配置。

拿不准当前终端属于哪种模式，敲两条命令就能看出来：

```sh title="核验当前 Shell 是否为交互式或登录 Shell" frame="terminal" showLineNumbers=false
echo "flags=$-"
shopt -q login_shell && echo "login shell" || echo "non-login shell"
```

服务器上配环境，按下面这样分开放省心：

- 环境变量与 `PATH`：全局生效放 `/etc/profile.d/*.sh`，单用户放 `~/.profile`；不过给 `cron` 或 `systemd` 服务用的程序，还是写绝对路径或在服务单元里显式写 `Environment=`，别指望登录配置文件。
- 提示符、别名与补全：只放 `~/.bashrc`（比如 `PS1`、`alias`、`bash-completion`），免得干扰非交互脚本。
- 慎建 `~/.bash_profile`：如果原本只有 Ubuntu 默认的 `~/.profile`，后来某些安装脚本顺手建了个 `~/.bash_profile` 却忘了在里面加载 `~/.profile` 和 `~/.bashrc`，Bash 登录时就会只读 `~/.bash_profile`、直接跳过 `~/.profile`，原来配好的环境变量跟着一块失效。

## 敲下回车之后：Bash 展开顺序与命令查找优先级

把命令交给内核之前，Bash 会先把整行字符串翻来覆去处理一遍。很多看着莫名其妙的语法失效（比如 `{1..$n}` 不展开、变量里带个空格就把参数拆碎），根源都是 Bash 的展开顺序定死了，走过这一步不会回头。[^bash-expansions]

![Bash 命令解析、展开顺序与命令查找优先级](./images/shell-execution/bash-expansion-order.svg)

对照上图，从敲下回车到凑出传给内核的参数数组 `argv[]`，Bash 按下面 7 步走：

1. 词法切分与别名替换：先按元字符（空格、`|`、`>`、`;`、`&` 等）和引号边界切分词元（Token）。交互式 Shell 下，命令第一个词会在这儿先做别名（`alias`）替换。非交互脚本默认不展开别名，所以脚本里别用 `ll` 这类个人别名。
2. 花括号展开（Brace Expansion）：最先跑，纯字符串拼接，比如 `cp app.conf{,.bak}` 会变成 `cp app.conf app.conf.bak`。正因为它排在变量展开前面，`echo {1..$n}` 里的 `$n` 到这会儿还是普通字符，花括号不会按数字序列展开。
3. 波浪号展开（Tilde Expansion）：把词首的 `~` 或 `~user` 换成对应用户的家目录。
4. 参数、命令、算术与进程替换（从左到右扫描）：按从左到右的顺序展开 `$VAR` / `${VAR}`、`$(cmd)`、`$((expr))` 以及 `<(cmd)` / `>(cmd)`。
5. 单词拆分（Word Splitting）：把上一步里没加双引号的展开结果，按 `$IFS`（默认空格、制表符、换行）拆成多个独立参数。
6. 路径名展开（Globbing）：把没加双引号词元里的 `*`、`?`、`[...]` 匹配成当前文件系统里的真实路径列表。Glob 是 Bash 提前展开好再塞给程序的，程序本身压根看不到 `*`。
7. 引号移除（Quote Removal）：最后一步才剥掉命令行里起保护作用的 `'`、`"` 和 `\`。

:::warning[为什么变量引用几乎总要加双引号]
引号移除排在最后，所以引号能挡住前面的单词拆分和路径名展开。变量 `file="my report.txt"` 或 `pattern="*"` 要是不加双引号，直接写成 `rm $file`、`echo $pattern`，第 5 步会把它劈成 `my` 和 `report.txt` 两个参数，第 6 步会把 `*` 展开成当前目录所有文件。平时记三条就够了：原样字面量用单引号 `'...'`，带变量或命令替换用双引号 `"..."`，只有明确需要拆分或通配时才不加引号。
:::

### 命令查找顺序：`type -a` 看清真正跑的是谁

展开完拿到命令名后，只要命令名里带斜杠（比如 `./run.sh` 或 `/usr/bin/ls`），Bash 就不查任何表，直接让内核按这个路径去跑。不带斜杠的话，按固定顺序找：[^bash-search]

1. Shell 函数（Function）：优先级高于内建命令和外部程序，直接在当前 Shell 进程里运行。
2. Shell 内建命令（Builtin）：编在 Bash 里面的功能，比如 `cd`、`export`、`echo`、`source`、`read`、`umask`。
3. `$PATH` 中的外部可执行文件：Bash 会拿内置的 hash 表缓存查过的完整路径，免得每次都扫一遍 `$PATH`。如果把同名新二进制装进了 `$PATH` 更靠前的目录，敲出来跑的却还是旧版本，多半是旧缓存还在起作用，敲一下 `hash -r` 清掉就行。
4. 未找到：系统如果定义了 `command_not_found_handle`（Ubuntu 就是靠它提示「可用 `apt install` 安装」），就调这个函数；否则报错，返回退出码 `127`。

碰到同名命令行为怪怪的，别只敲 `which`（它只扫 `$PATH`，看不到别名、函数和内建命令），直接用 Bash 内建的 `type -a` 把同名候选全拉出来看：

```sh title="用 type -a 排查命令优先级与真实来源" frame="terminal" showLineNumbers=false
type -a echo ls cd
```

想临时绕开同名别名或函数，可以用 `command ls` 或 `\ls` 直达内建或外部程序；想明确调 Bash 内建版本（而不是 `/usr/bin/echo`），就写 `builtin echo`。

## `fork()`、`dup2()`、`execve()` 与重定向顺序

拿到程序路径和参数数组后，Shell 怎么把命令真正拉起来？这里正好接上[第 2 篇](/posts/linux/从一台服务器学linux二文件系统inode与链接/)画过的三层关系：进程 fd 表 → 内核打开文件表（`struct file`）→ inode。[^fork-exec]

![外部命令执行流（fork + dup2 + execve）与标准错误重定向顺序对比](./images/shell-execution/fork-dup2-execve.svg)

### 为什么 `./env.sh` 改不了当前终端，而 `source` 可以

跑外部命令或直接执行 `./env.sh` 时，Bash 走的是这套系统调用链：

1. `fork()`：派生出一个子进程。子进程拿到一份独立的内存视图（写时复制），还有父进程环境变量、当前工作目录和文件描述符表的副本。
2. 调整重定向：命令行要是带了 `>`、`<`、`2>&1` 这些重定向，子进程在换掉程序映像前，先挨个调 `open()` 和 `dup2()` 改自己的 fd 表，父进程 Bash 的 fd 0/1/2 不受影响。
3. `execve()`：用目标程序（带 `#!/usr/bin/env bash` 的脚本则由内核拉起对应解释器来读）的代码段和数据段，替换掉当前子进程映像。`execve()` 不会重置已经绑好的标准输入/输出/错误文件描述符（除非带了 `O_CLOEXEC` 标志），所以程序里的 `printf()` 会顺着改好的 fd 1 写进目标文件。
4. `waitpid()`：如果是前台命令，父进程 Bash 就阻塞等子进程跑完，收走退出码并塞进 `$?`（`0` 是成功，非 `0` 是失败）。

回头看开头第 2 个问题，原因就摆在眼前了：

- 跑 `./env.sh` 时，Bash `fork()` 出了一个子 Shell。脚本里的 `cd /srv/app` 和 `export APP_ENV=prod` 改的都是子进程自己的工作目录和环境表，脚本一退出子进程就没了，父进程 Bash 原封不动。
- `cd`、`export`、`umask`、`alias` 这些命令必须做成内建命令，就是因为它们得直接改当前 Bash 进程自己的状态，不能 `fork()` 出去跑。
- 敲 `source env.sh`（POSIX 写法是 `. env.sh`）不会 `fork()` 子 Shell，而是把脚本里的命令直接读进当前 Shell 逐行执行，里面的 `cd` 和 `export` 自然能留下来。

顺手把 Shell 变量和环境变量的边界也分清楚：

```sh title="Shell 局部变量、导出的环境变量与单次命令临时环境变量对比" frame="terminal" showLineNumbers=false
LOCAL_VAR="only-in-bash"        # 仅存在于当前 Bash 内存，子进程看不到
export APP_ENV="production"     # 写入当前进程环境表，随 execve() 传递给所有后续子进程
LOG_LEVEL="debug" ./app         # 仅在本次启动 ./app 时放入该子进程的 envp，不影响当前 Shell
```

### 标准流 `0/1/2` 与 `> out.log 2>&1` 顺序真相

每个新启动的进程默认都带着三个标准文件描述符：

- `0`（`stdin`，标准输入）：默认连着终端键盘。
- `1`（`stdout`，标准输出）：打正常业务数据。
- `2`（`stderr`，标准错误）：打诊断、警告和报错。

一条命令上挂了多个重定向时，Bash 按从左到右的顺序逐个执行。`2>&1` 对应的内核动作是 `dup2(1, 2)`，也就是把 fd 2 复制指向这一刻 fd 1 正在指着的那个打开文件表项，并不会在 fd 2 和 fd 1 之间绑什么「动态联动」。[^bash-redirections]

- `cmd > out.log 2>&1`：先打开 `out.log` 并把 fd 1 指过去（`struct file A`），紧接着 `dup2(1, 2)`，fd 2 也共享 `struct file A`。两条流共用同一个写入偏移量，按产生顺序写进 `out.log`（Bash 4+ 有等价简写 `cmd &> out.log`，追加用 `&>>`）。
- `cmd 2>&1 > out.log`：先跑 `dup2(1, 2)`，这会儿 fd 1 还没改，指着终端 `/dev/pts/0`，所以 fd 2 照样指着终端；下一步 `> out.log` 只改了 fd 1，fd 2 纹丝不动。结果正常输出进了文件，报错还是刷了一屏幕。

这个顺序特性到了管道里反倒能帮大忙：要是想把程序的标准输出扔进 `/dev/null`，只把报错送给下游的 `grep`，就得这么写：

```sh title="丢弃 stdout，仅将 stderr 交给下游管道处理" frame="terminal" showLineNumbers=false
cmd 2>&1 >/dev/null | grep -i "error"
```

管道 `|` 会先把 `cmd` 的 fd 1 接到管道写端，接着才从左到右跑重定向：`2>&1` 先让 fd 2 也指到管道写端，`>/dev/null` 再把 fd 1 扔进黑洞，进管道的就只剩 `stderr` 了。

:::caution[两个高频重定向误区]
1. 别写成 `cmd > out.log 2> out.log`：这么写会两次独立 `open("out.log")`，拿到两个各自算偏移量的 `struct file`。stdout 和 stderr 都从偏移 0 开始写，互相盖，日志准乱。
2. 别把原文件直接当成同一条命令的读写目标：像 `sort data.txt > data.txt` 会把文件直接清空。因为子进程在 `execve("sort")` 之前就会先执行 `>`（带 `O_TRUNC` 截断），等 `sort` 真的打开 `data.txt`，里面已经 0 bytes 了。稳妥写法是先输出到临时文件再 `mv` 替换，或者装个 `moreutils` 用 `sponge`。
:::

### Here-Doc、Here-String 与进程替换

除了普通文件重定向，运维脚本里还有三种写法很常用：

- Here-Doc（`<<'EOF'` vs `<<EOF`）：直接把一段多行文本喂给命令的 `stdin`。给结束标记加上单引号 `<<'EOF'`，就能关掉里面的 `$VAR` 和 `$(cmd)` 展开；生成 Nginx 或 systemd 配置时最好加上单引号，省得 `$host`、`$remote_addr` 被本地 Bash 提前替换成空。
- Here-String（`<<<`）：把单个字符串直接送进 `stdin`，比如 `grep -q "prod" <<< "$APP_ENV"`，省一次多余的 `echo ... |`。
- 进程替换（`<(cmd)` 与 `>(cmd)`）：有些工具只认「文件路径」不认标准输入（比如 `diff` 要对比两份刚排好序的输出），Bash 会在后台起子进程，通过匿名管道或命名管道挂出一个类似 `/dev/fd/63` 的路径递给主命令：

```sh title="用进程替换免临时文件对比两份排序后的配置" frame="terminal" showLineNumbers=false
diff -u <(sort /etc/group) <(sort /etc/group)
```

## 匿名管道 `pipe()`：内核环形缓冲、背压与 `SIGPIPE`

管道 `cmd1 | cmd2` 会在内核内存里开一条单向字节流通道，让上下游同时跑，省得先把上游输出落成临时文件。[^pipe-man]

![匿名管道 pipe() 连接两个进程的内核缓冲机制](./images/shell-execution/pipe-kernel-buffer.svg)

跑 `cmd1 | cmd2` 时，Bash 父进程干了四件事：

1. 调 `pipe(fds)` 向内核要一对关联的匿名管道描述符：读端 `fds[0]`、写端 `fds[1]`。
2. 两次 `fork()` 起两个子进程，并放进同一个前台进程组：子进程 1 把 `fds[1]` 复制到 fd 1（stdout），子进程 2 把 `fds[0]` 复制到 fd 0（stdin）。
3. 关掉所有多余的管道端点：子进程 1 关掉不用的 `fds[0]` 和原来的 `fds[1]`，子进程 2 关掉 `fds[1]` 和原来的 `fds[0]`，父进程 Bash 也必须把自己手里的 `fds[0]` 和 `fds[1]` 全关掉。
4. 两个子进程各自 `execve()` 并行跑起来，父进程等它们结束。

下面四条内核行为在线上最容易碰到：

1. 64 KiB 内核缓冲与天然背压：从 Linux 2.6.11 开始，匿名管道默认缓冲是 16 个内存页（常见 4 KiB 页大小下就是 `65536 bytes` = `64 KiB`，程序可以用 `fcntl` 的 `F_SETPIPE_SZ` 调大，上限看 `/proc/sys/fs/pipe-max-size`）。上游写满 64 KiB、下游还没读走时，上游的 `write()` 会自动睡着阻塞；缓冲区空了，下游的 `read()` 就睡着等。拿管道处理几十 GB 日志也不会撑爆内存，靠的就是这套机制（第 6 篇还会结合 `stdbuf` 聊用户态缓冲）。
2. 原子写边界与 `EOF` 条件：多个进程同时往同一条管道写数据时，单次写入不超过 `PIPE_BUF`（Linux 上是 `4096 bytes`），内核就能保证原子写入、不会串行交错。下游的 `read()` 只有等指向写端的所有文件描述符引用计数都归零，才会返回 `0`（`EOF`）。这也是为什么父进程 Bash 必须关掉自己的写端：不然哪怕 `cmd1` 早跑完了，`cmd2` 也会因为父进程还攥着写端，一直干等下去。
3. 读端提前关闭触发 `SIGPIPE`：像 `yes | head -n 1`，`head` 读完第一行就退出并关了读端；上游 `yes` 下一次 `write()` 往没读端的管道里写时，内核会直接甩过去一个 `SIGPIPE` 把它默认干掉（退出码 `128 + 13 = 141`；要是进程忽略了 `SIGPIPE`，`write()` 就返回 `-1` 并置 `errno = EPIPE`）。
4. 管道子 Shell 陷阱与退出码：Bash 默认把管道的每一段都放进独立子 Shell 里跑（开了作业控制的交互式终端里总是这样）。所以下面这种边读边计数的写法，最后打出来的准是 `0`：

```sh title="管道子 Shell 导致循环内变量修改丢失（反例与正例）" frame="code"
# 反例：while 跑在管道右侧的子 Shell 里，退出后 count 改动全部丢弃
count=0
printf "a\nb\nc\n" | while IFS= read -r line; do
    count=$((count + 1))
done
echo "pipeline count=$count"   # 输出 0

# 正例：用进程替换把输出喂给当前 Shell 中的 while 循环
count=0
while IFS= read -r line; do
    count=$((count + 1))
done < <(printf "a\nb\nc\n")
echo "subproc count=$count"    # 输出 3
```

另一个容易踩的坑是退出码：默认情况下，整条管道的 `$?` 只认最右侧那条命令的状态。哪怕左边 `mysqldump` 早就报错挂了，只要右边 `gzip` 顺手压了个空流出来，`$?` 还是 `0`。临时想看各段真实退出码可以读数组 `"${PIPESTATUS[@]}"`，正经写脚本就得配上下一篇要说的 `set -o pipefail`。

## 控制终端、会话与 `SIGHUP`：后台任务为什么随 SSH 一起消失

最后看开头第 4 个坑：明明加了 `&` 扔到后台，关掉 SSH 窗口任务怎么还是没了？这得看 Linux 内核维护的三层进程关系：进程（PID）→ 进程组（PGID）→ 会话（Session，SID）。[^credentials-man]

![控制终端、会话（Session）与进程组（PGID）中的 SIGHUP 传播路径](./images/shell-execution/session-pgid-sighup.svg)

每次 SSH 连上服务器，`sshd` 都会申请一对伪终端（PTY Master/Slave，比如 `/dev/pts/0`），拉起登录 Bash 当会话首进程（Session Leader，`SID == PID`），再把 `/dev/pts/0` 绑成这个会话的控制终端（Controlling Terminal）。

在这个会话里，Shell 靠作业控制（Job Control）管着多个进程组：

- 前台进程组（唯一）：你在终端里直接敲 `tail -f app.log | grep ERR`，整条管道的两个进程会共用一个新的 `PGID`，成为当前控制终端的前台进程组。按下 `Ctrl+C`（`SIGINT`）或 `Ctrl+Z`（`SIGTSTP`），终端驱动会把信号发给整个前台进程组，而不是只发给其中一个进程。
- 后台进程组（可以有多个）：命令末尾加 `&`（或者先 `Ctrl+Z` 暂停再 `bg %1`），这个作业就进了后台进程组，不会再收到键盘的 `Ctrl+C`。用 `jobs -l` 能看作业表，`fg %1` 能切回前台。如果后台进程试图从控制终端读输入，内核会发 `SIGTTIN` 把它暂停。

### SSH 断开时的真实 `SIGHUP` 传播链

「正常退出 Shell」和「直接断开终端」看着差不多，实际走的路径不太一样：[^bash-signals]

- 直接关终端窗口或 SSH 断网：`sshd` 关掉 PTY 主端，内核向控制终端的会话首进程（登录 Bash）发 `SIGHUP`（挂断信号）。交互式 Bash 收到 `SIGHUP` 准备退出前，会向自己作业表（`jobs`）里的所有作业转发 `SIGHUP`（对暂停态作业还会补发一个 `SIGCONT`，确保它收得到）。前台、后台作业就这么一起被带走了。
- 正常敲 `exit` 或 `Ctrl+D` 登出：如果还有暂停态作业，Bash 第一次会提示 `There are stopped jobs.` 拦住你；要是只有运行中的后台作业，且 `shopt huponexit` 保持默认的 `off`，Bash 正常退出时不会主动往后台作业发 `SIGHUP`。不过 SSH 一断、PTY 跟着消失，进程只要继续读写原本连向 `/dev/pts/0` 的标准输出或输入，还是可能吃到 `EIO` 或 `SIGPIPE` 异常退出。

### 三种防断开手段怎么选，以及 Ubuntu 26.04 的 `logind` 边界

想让长耗时任务扛住 SSH 断连，常见有三种做法，隔离一层比一层深：

| 方案 | 干了什么 | 适合场景 | 局限 |
|---|---|---|---|
| `nohup cmd </dev/null >app.log 2>&1 &` | 启动前把 `SIGHUP` 设成忽略（`SIG_IGN`），顺带把连着终端的 stdio 改到 `nohup.out` 或指定文件[^nohup-man] | 一次性非交互长任务（批量导入、备份脚本） | 得启动前就加上；进程还在原会话里，断连后接不回交互 |
| `disown -h %1`（或 `disown %1`） | `-h` 标记这个作业不接 Bash 转发的 `SIGHUP`；不带参数直接把它从作业表踢出去 | 忘了加 `nohup` 但任务已经跑一半了，先 `Ctrl+Z` → `bg %1` → `disown -h %1` 补救 | 不会改 stdio；要是没重定向输出，PTY 关了往里写还是可能吃 `EIO` |
| `tmux` | 客户端/服务端分开：`tmux server` 调 `setsid()` 另开会话自带 PTY，走 `/tmp/tmux-<uid>/default` Unix 套接字通信[^tmux-man] | 随时要看输出、交互确认、断开还能重连的活儿（首选） | 只适合人工托管会话，不是生产服务管理器，重启不会自己拉起来 |

`tmux` 常用的 5 条命令：

```sh title="tmux 运维高频命令速查" frame="terminal" showLineNumbers=false
tmux new -s migrate         # 新建名为 migrate 的会话并进入
# 在会话内按 Ctrl+b 松手后再按 d（Detach），脱离终端但任务继续在服务端运行
tmux ls                     # 列出当前所有存活会话
tmux attach -t migrate      # 重新接管名为 migrate 的会话
tmux kill-session -t migrate # 确认任务彻底结束后销毁会话
```

:::note[Ubuntu 26.04 LTS 上的 `systemd-logind` 边界]
除了 `SIGHUP`，`systemd-logind` 还管着一层用户登出后的清理策略，由 `/etc/systemd/logind.conf` 里的 `KillUserProcesses` 控制。[^logind-man] Ubuntu 26.04 LTS 默认是 `KillUserProcesses=no`，登出 SSH 后 `tmux` 和后台任务都能接着跑。要是在开了 `KillUserProcesses=yes` 的机器上（比如部分 RHEL/Fedora 或定制镜像），用户一登出，`systemd` 就会把该用户的整个会话 scope 清掉，这时得提前跑 `sudo loginctl enable-linger <user>`，或者用 `systemd-run --user` 启动；至于要长期在线的后端程序，直接交给第 8 篇的 `systemd` 服务托管，别长期挂在 `tmux` 或 `nohup` 里。
:::

## 高频问题排查对照表

Shell 跑出来的结果跟想的不一样时，按下面这张表对照着查就行：

| 现场现象 | 最常见根因 | 核验命令 | 处理办法 |
|---|---|---|---|
| `cmd 2>&1 > out.log` 报错依然打在屏幕上 | 重定向从左到右执行，`2>&1` 拷贝了旧的 fd 1（终端） | 观察 `out.log` 与终端输出差异 | 改为 `cmd > out.log 2>&1` 或 Bash 简写 `cmd &> out.log` |
| `sort file > file` 把文件变成 0 bytes | `>` 在程序 `execve()` 前先以 `O_TRUNC` 截断目标文件 | `stat file` 看体积归零 | 输出到临时文件后再 `mv` 覆盖，避免同文件读写冲突 |
| 脚本里 `export` / `cd` 跑完不生效 | `./script.sh` 在 `fork()` 出的子进程中运行 | 脚本内打印 `echo "$$"` 与当前终端比对 | 改为 `source script.sh`（或 `. script.sh`）在当前 Shell 执行 |
| `ssh host "cmd"` 或 `cron` 报 `command not found` | 非交互非登录 Shell 不加载 `~/.profile` 且触发 `~/.bashrc` 提前 `return` | `ssh host 'echo "flags=$- PATH=$PATH"'` | 在调用侧写绝对路径，或在任务配置里显式设置 `PATH` |
| 新装了同名工具却仍跑旧路径 | Bash `hash` 缓存了旧 `$PATH` 命中结果，或被函数/别名覆盖 | `type -a cmd`、`hash -t cmd` | 执行 `hash -r` 清缓存，或用 `command cmd` 绕过别名/函数 |
| 管道里 `while read` 改变量出来变回原值 | 管道右侧 `while` 运行在独立子 Shell 中 | 在循环内外分别打印 `$BASHPID` | 改用进程替换 `while read ...; do ...; done < <(cmd)` |
| 关掉 SSH 窗口后 `&` 后台任务退出 | PTY 关闭触发内核 `SIGHUP`，Bash 向作业表全部转发 | 查看日志尾行或 `ps -o pid,pgid,sid,tty,cmd` | 交互维护改用 `tmux`，一次性脚本用 `nohup ... </dev/null >log 2>&1 &`，常驻服务交 `systemd` |

## 动手试三件事

下面三组命令全在 `/tmp/linux-lab-05` 里跑，只动临时目录和当前会话，不改系统配置。要是机器上还没装 `tmux`，跑第三组前先 `sudo apt update && sudo apt install -y tmux`。下面说的现象按 Ubuntu 26.04 LTS 默认环境来，你自己跑出来的 PID、SID 和 PTY 编号会跟着会话变。

### 验证 `2>&1` 顺序与管道子 Shell

```sh title="实验一：对比重定向顺序与管道子 Shell 变量作用域" frame="terminal" showLineNumbers=false
mkdir -p /tmp/linux-lab-05
cd /tmp/linux-lab-05

# 1. 构造一条同时写 stdout 与 stderr 的测试命令，对比两种重定向顺序
bash -c 'echo "normal stdout"; echo "broken stderr" >&2' > good.log 2>&1
bash -c 'echo "normal stdout"; echo "broken stderr" >&2' 2>&1 > bad.log

echo "=== good.log ==="
cat good.log
echo "=== bad.log ==="
cat bad.log

# 2. 验证管道右侧的 while 运行在独立子 Shell（$BASHPID 不同）
echo "parent BASHPID=$BASHPID"
count=0
printf "line1\nline2\nline3\n" | while IFS= read -r _; do
    count=$((count + 1))
    [ "$count" -eq 1 ] && echo "pipe-while BASHPID=$BASHPID"
done
echo "after pipeline: count=$count"

# 3. 改用进程替换在当前 Shell 内完成累加
count=0
while IFS= read -r _; do
    count=$((count + 1))
done < <(printf "line1\nline2\nline3\n")
echo "after process substitution: count=$count"
```

跑完第一条时终端干干净净，`good.log` 里同时躺着 `normal stdout` 和 `broken stderr`；跑第二条时 `broken stderr` 直接刷上了屏幕，`bad.log` 里只剩 `normal stdout`。第 2 步里 `pipe-while BASHPID` 跟父 Shell 不一样，循环跑完 `count` 还是 `0`；第 3 步换成 `< <(...)` 以后，`count` 才会变成 `3`。

### 对比 `./script.sh` 和 `source script.sh`

```sh title="实验二：观察子进程执行与当前进程加载对 PID 和环境变量的影响" frame="terminal" showLineNumbers=false
cat > /tmp/linux-lab-05/env-demo.sh <<'EOF'
#!/usr/bin/env bash
export LAB05_TAG="loaded-from-script"
cd /tmp
echo "inside script: PID=$$ BASHPID=$BASHPID PWD=$PWD"
EOF
chmod +x /tmp/linux-lab-05/env-demo.sh

cd /tmp/linux-lab-05
unset LAB05_TAG
echo "before: PID=$$ BASHPID=$BASHPID PWD=$PWD LAB05_TAG=${LAB05_TAG:-<unset>}"

# 方式一：作为外部脚本执行（fork 子进程）
/tmp/linux-lab-05/env-demo.sh
echo "after exec: PWD=$PWD LAB05_TAG=${LAB05_TAG:-<unset>}"

# 方式二：source 读入当前 Shell 执行（不 fork）
source /tmp/linux-lab-05/env-demo.sh
echo "after source: PWD=$PWD LAB05_TAG=${LAB05_TAG:-<unset>}"

# 清理本次实验环境变量与目录
unset LAB05_TAG
cd ~
rm -rf /tmp/linux-lab-05
```

按路径直接执行时，脚本里打出来的 `$$` 和 `BASHPID` 是一个新子进程的 PID，跑完回到父 Shell，`PWD` 还停在 `/tmp/linux-lab-05`，`LAB05_TAG` 依旧是 `<unset>`；换成 `source` 之后，脚本里打出来的 PID 跟父 Shell 一模一样，跑完当前目录切到了 `/tmp`，`LAB05_TAG` 也变成了 `loaded-from-script`。

### 看看 `tmux` 的独立会话和断连存活

```sh title="实验三：对比 SSH 会话与 tmux 会话的 SID / TTY 并验证脱离重连" frame="terminal" showLineNumbers=false
# 1. 记录当前 SSH Shell 的 PID / PGID / SID / TTY
ps -o pid,ppid,pgid,sid,tty,cmd -p "$$"

# 2. 只读核验本机 systemd-logind 的 KillUserProcesses 有效配置
grep -E '^\s*#?\s*KillUserProcesses' /etc/systemd/logind.conf

# 3. 启动一个脱离当前终端的测试 tmux 会话，在内部打印会话信息并持续输出时间戳
tmux new-session -d -s lab05 'ps -o pid,ppid,pgid,sid,tty,cmd -p $$; while true; do date +%T; sleep 2; done'

# 4. 从外部查看 tmux 会话内进程：确认 SID 和 TTY 与当前 SSH 会话完全独立
tmux list-panes -t lab05 -F 'pane_pid=#{pane_pid} pane_tty=#{pane_tty}'
ps -o pid,ppid,pgid,sid,tty,cmd -p "$(tmux list-panes -t lab05 -F '#{pane_pid}')"

# 5. 按需接入观察输出（按 Ctrl+b 再按 d 可随时脱离，也可关闭 SSH 重连后再 attach）
# tmux attach -t lab05

# 6. 实验完成后彻底销毁测试会话，不留后台残留
tmux kill-session -t lab05
```

看 `tmux list-panes` 和 `ps` 的结果，`SID` 和 `TTY`（比如 `pts/1`）跟原 SSH 会话（比如 `pts/0`）完全错开，父进程也是脱离终端的 `tmux` 服务端。就算把 SSH 断开重连，只要本机是 Ubuntu 26.04 LTS 默认的 `KillUserProcesses=no`，敲 `tmux ls` 还是能看到 `lab05` 活着，时间戳也一直没停。

## 小结与下一篇

说到底，Shell 干活的规矩就这几根主线：进门先看是不是登录和交互模式，决定加载哪些配置；拿到命令行先按固定顺序展开、找命令，变量拿不准就包上双引号；跑外部命令就 `fork()` 出去改 fd 再 `execve()`，重定向从左往右生效，管道靠内核 64 KiB 缓冲和 `EOF` / `SIGPIPE` 串起上下游；至于长任务，别指望 `&` 扛断连，要交互上 `tmux`，一次性的用 `nohup`，常驻服务交给 `systemd`。

搞明白管道怎么把上游输出递给下游，接下来就可以拿它真干活了。下一篇《文本处理流与稳健的 Shell 脚本》拿 `grep`、`sed`、`awk`、`xargs` 和 `jq` 处理线上日志，再补上 `set -euo pipefail`、安全引用、`trap` 清理和 `shellcheck` 检查，让脚本出错时别悄悄把故障吞掉。

[^bash-startup]: [GNU Bash Reference Manual: Bash Startup Files](https://www.gnu.org/software/bash/manual/html_node/Bash-Startup-Files.html) 与 Ubuntu [`bash(1)`](https://manpages.ubuntu.com/manpages/latest/en/man1/bash.1.html)，见登录/非登录、交互/非交互 Shell 的配置文件读取顺序与 `BASH_ENV` 规则。
[^bash-expansions]: [GNU Bash Reference Manual: Shell Expansions](https://www.gnu.org/software/bash/manual/html_node/Shell-Expansions.html)，见花括号、波浪号、参数/命令/算术/进程替换、单词拆分、路径名展开与引号移除的严格顺序定义。
[^bash-search]: [GNU Bash Reference Manual: Command Search and Execution](https://www.gnu.org/software/bash/manual/html_node/Command-Search-and-Execution.html)，见函数、内建命令、`$PATH` 与内部 hash 表的查找优先级。
[^fork-exec]: Linux [`fork(2)`](https://www.man7.org/linux/man-pages/man2/fork.2.html)、[`dup2(2)`](https://www.man7.org/linux/man-pages/man2/dup2.2.html)、[`execve(2)`](https://www.man7.org/linux/man-pages/man2/execve.2.html) 与 [`waitpid(2)`](https://www.man7.org/linux/man-pages/man2/waitpid.2.html)，见进程派生、文件描述符复制与程序映像替换语义。
[^bash-redirections]: [GNU Bash Reference Manual: Redirections](https://www.gnu.org/software/bash/manual/html_node/Redirections.html)，见从左到右的重定向求值顺序、`2>&1`、`&>`、Here-Doc 与 Here-String 说明。
[^pipe-man]: Linux [`pipe(2)`](https://man7.org/linux/man-pages/man2/pipe.2.html) 与 [`pipe(7)`](https://www.man7.org/linux/man-pages/man7/pipe.7.html)，见匿名管道 16 页（64 KiB）默认容量、`PIPE_BUF`（4096 bytes）原子写、`EOF` 与 `SIGPIPE` / `EPIPE` 语义。
[^credentials-man]: Linux [`credentials(7)`](https://www.man7.org/linux/man-pages/man7/credentials.7.html)、[`setsid(2)`](https://man7.org/linux/man-pages/man2/setsid.2.html) 与 [`signal(7)`](https://man7.org/linux/man-pages/man7/signal.7.html)，见会话（SID）、进程组（PGID）、控制终端与前台/后台信号分发规则。
[^bash-signals]: [GNU Bash Reference Manual: Signals](https://www.gnu.org/software/bash/manual/html_node/Signals.html)，见交互式 Bash 收到 `SIGHUP` 后向作业表全部作业转发 `SIGHUP` / `SIGCONT` 以及 `huponexit` 选项说明。
[^nohup-man]: Ubuntu [`nohup(1)`](https://manpages.ubuntu.com/manpages/latest/en/man1/nohup.1.html)，见忽略 `SIGHUP` 与终端输入输出重定向至 `nohup.out` 的默认行为。
[^tmux-man]: Ubuntu [`tmux(1)`](https://manpages.ubuntu.com/manpages/latest/en/man1/tmux.1.html)，见客户端/服务端架构与 `/tmp/tmux-<uid>/` Unix 套接字机制。
[^logind-man]: Ubuntu [`logind.conf(5)`](https://manpages.ubuntu.com/manpages/latest/en/man5/logind.conf.5.html)，见 `KillUserProcesses` 对用户登出后残留进程清理策略的定义。
