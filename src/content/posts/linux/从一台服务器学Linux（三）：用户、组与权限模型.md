---
title: "从一台服务器学Linux（三）：用户、组与权限模型"
published: 2026-12-19
section: learning
description: "从部署时随手 chmod 777、目录缺 x 导致 403 与非 root 绑定 80/443 端口三个经典现场出发，拆解 Linux 账号文件、权限位与特殊位、umask、进程凭证（ruid/euid/suid/fsuid）、内核权限校验流程，以及 Ubuntu 26.04 LTS 下 sudo-rs、POSIX ACL 与 Capabilities 的最小权限实战。"
tags: [Linux, Ubuntu, 权限, 安全, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 3
  title: "用户、组与权限模型"
---

上一篇看 `stat` 时留了最后一行没聊：`Access: (0644/-rw-r--r--) Uid: (0/root) Gid: (0/root)`。真往服务器上部署服务，权限问题多半最先绊人：

- 静态文件或代码目录报 `Permission denied`，图省事一把 `chmod -R 777 /srv/app`，服务倒是起来了，转头 `sshd` 拒认私钥，或者哪个漏洞让低权限进程把脚本都改了。
- 目录给了 `r--`（`0444`），`ls` 能列出名字，`cd` 和 `cat` 全报无权限；把网页丢在 `/home/ubuntu/` 下面，里面文件权限怎么调 Nginx 都给 `403 Forbidden`。
- 服务要绑 80 或 443，普通用户绑不上，偷懒直接用 `root` 把后端跑起来。

Linux 内核可不认用户名字符串，也不只看文件那 9 个权限位。每次系统调用，它都拿进程的数字凭证（UID / GID / Capabilities）去核对沿途目录、目标 inode 的权限、ACL，还有强制访问控制策略。弄懂这套规则，查 `Permission denied` 不用瞎试，也不必动不动 `chmod 777`。

## 用户、组与账号文件：Linux 眼里只有数字 ID

`ls -l` 里看到的 `ubuntu`、`www-data`，只是工具对照账号表翻出来给人看的。真正写进 inode 和内核进程结构里的，一直都是整数 UID 和 GID。

Ubuntu 26.04 LTS 上 UID 大体分三段（具体阈值看 `/etc/login.defs`）：

- `0`：超级用户 `root`。它的特权来自内核给 UID 0 默认塞的全套 Capabilities（后面会说怎么拆开用）。
- `1–999`：系统账号，留给守护进程和业务服务（像 `www-data`、`systemd-network`、`messagebus`），一般不设密码、也不让登录。
- `1000` 及以上：普通登录用户，日常 SSH 账号从 `1000` 往上排。

本地账号和分组信息分别记在三个文本文件里，字段都用冒号 `:` 隔开：[^passwd-man]

| 文件 | 权限与可见性 | 字段结构与关键位 | 排障重点 |
|---|---|---|---|
| `/etc/passwd` | `0644`（全员可读） | 7 列：`用户名:x:UID:主GID:注释(GECOS):家目录:登录Shell` | 第 2 列的 `x` 只是占位，真正的密码哈希已经搬到 `/etc/shadow`；第 7 列决定能不能交互登录 |
| `/etc/shadow` | `0640`（`root:shadow`） | 9 列：`用户名:密码哈希:上次改密日:最小间隔:最大有效期:警告期:宽限期:过期日:保留` | 第 2 列为 `!` 或 `*` 表示禁止密码登录（锁定或无密码），但不影响 SSH 密钥登录 |
| `/etc/group` | `0644`（全员可读） | 4 列：`组名:x:GID:附加成员列表` | 第 4 列只记附加成员，不会重复列出把该组当主组的用户 |

查当前会话到底是什么身份，别只敲 `whoami`，直接看 `id` 更全：

```sh title="核对当前进程 UID、主组与所有附加组" frame="terminal" showLineNumbers=false
id
getent passwd www-data
```

```text title="id 典型输出结构示意" frame="none"
uid=1000(ubuntu) gid=1000(ubuntu) groups=1000(ubuntu),4(adm),27(sudo)
```

`getent` 会按 `/etc/nsswitch.conf` 里配的顺序去查，既能读本地 `/etc/passwd`，以后接入 LDAP 或 `systemd-userdb` 也照样管用。

### 创建系统服务账号的规范

部署自己的 Go、Python 或 Java 后端时，别拿 `root` 跑业务进程，也别直接用自己平时 SSH 登录的个人账号。给服务单开一个不能登录的系统账号，能把进程的活动范围隔得清清楚楚：

```sh title="创建无交互登录权限的系统服务账号" frame="terminal" showLineNumbers=false
sudo useradd --system --no-create-home --user-group --shell /usr/sbin/nologin myapp
id myapp
```

- `--system`：在系统账号区间（`< 1000`）分一个 UID，不自动套密码过期策略。
- `--user-group`：顺手建个同名主组 `myapp`。
- `--shell /usr/sbin/nologin`：不让这个账号开交互式 Shell（真有人拿它登，会打一行提示直接退出）。不过要注意，`/usr/sbin/nologin` 只拦 Shell 启动，挡不住 SSH 端口转发这类非 Shell 通道，SSH 层面还得在第 16 篇配 `AllowUsers` 白名单时把服务账号排除掉。

## 文件、目录权限与特殊位：为什么目录少个 x 就寸步难行

上一篇聊过，文件名躺在上级目录的数据块里，权限位写在 inode 里。记着这点，文件跟目录上 `r`、`w`、`x` 的区别一下子就顺过来了：

![Linux 文件与目录权限位（r / w / x）及特殊位（SUID / SGID / Sticky）速查矩阵](./images/users-permissions/permission-matrix.svg)

### 普通文件 vs 目录的语义分水岭

最容易踩坑的有三条：

1. 目录的 `x`（搜索 / 穿越）才是门禁：对目录来说，`r` 只让你看里面有哪些「文件名」，`x` 才让你 `cd` 进去，或者顺着路径去读里面文件的 inode 元数据（`stat`、`open`）。目录只有 `r` 没有 `x`（`0444`）时，`ls` 能把名字打出来，但 `ls -l` 全是 `?`，里面文件一个也打不开；反过来只有 `x` 没有 `r`（`0111`），`ls` 会报无权限，可只要你知道里面文件的完整路径，照样能 `cat /dir/known.txt`。
2. 删文件、改名看的是上级目录的 `w + x`，不是文件自己的 `w`：因为 `unlink` 和 `rename` 动的是上级目录的目录项表，压根没改文件数据块。哪怕某个文件权限是 `0444`、属主还是别人，只要你对它所在的目录同时有 `w` 和 `x`（而且目录没设 Sticky Bit），一样能把它删掉。
3. 为什么不能随手 `chmod 777`：
   - 随便哪个低权限进程（比如被上传漏洞打穿的 Web Worker）都能改写原本只读的程序文件、配置或定时脚本，顺手就把权限提上去了。
   - 不少挑权限的系统组件会直接罢工：`sshd` 一看 `~/.ssh` 或 `~/.ssh/authorized_keys` 对组或其他人可写，公钥认证直接不认；`/etc/sudoers.d/` 下的规则文件要不是 `0440` 或 `0400` 且属主为 `root`，`sudo` 根本不加载。
   - 乱给普通文件加 `x` 位，还会放大 `CAP_DAC_OVERRIDE` 下的可执行面（后面看内核校验时会聊到 `S_IXUGO` 条件）。

平时部署项目，目录一般给 `0750`（只让属主和服务组看）或 `0755`，普通配置和静态文件给 `0640` 或 `0644`，带密钥的 `.env`、TLS 私钥和 SSH 私钥收紧到 `0600`。

### `umask` 与 Ubuntu 默认的 `0750` 家目录

新建文件或目录时，初始权限是拿基础上限和进程当前的 `umask`（权限掩码）做按位与非算出来的：

- 普通文件默认上限是 `0666`（内核和常规工具默认绝不给新文件自动加执行位 `x`），实际权限是 `0666 & ~umask`。
- 目录默认上限是 `0777`，实际权限是 `0777 & ~umask`。

注意这是按位扣除，别当成十进制或八进制减法去算。举个常见反例：把 `umask` 设成 `0011`（只挡掉执行位），新建普通文件时 `0666` 本来就没有 `x` 位，按位扣完还是 `0666`，不是「`666 - 11 = 655`」。平时最常见的是 `umask 0022`（新文件 `0644`、新目录 `0755`）、`umask 0027`（新文件 `0640`、新目录 `0750`），再严一点的 `umask 0077` 就只留属主本人可见。

Ubuntu 26.04 LTS 上还有两个默认行为容易让人看懵，提前心里有数就行：

- `USERGROUPS_ENAB` 与 `pam_umask`：`/etc/login.defs` 默认写的是 `UMASK 022` 和 `USERGROUPS_ENAB yes`（每个普通用户都有个同名独立主组），登录时由 `/etc/pam.d/common-session` 里的 `pam_umask.so` 接管。只要满足「用户名等于主组名且 UID 等于 GID」，`pam_umask` 就会把组位掩码放宽成跟属主位一样，所以你在 Ubuntu 交互终端里直接敲 `umask`，多半看到的是 `0002`（新文件 `0664`、新目录 `0775`）。[^umask-man]
- 家目录默认权限为 `0750`：从 Ubuntu 21.04 一直延续到 26.04 LTS，`/etc/adduser.conf` 里的 `DIR_MODE=0750` 和 `/etc/login.defs` 里的 `HOME_MODE 0750` 默认把新用户家目录设成 `drwxr-x---`（`other` 什么权限都没有）。要是图省事把前端构建产物丢在 `/home/ubuntu/site/` 底下让 Nginx（默认跑在 `www-data` 用户）去读，哪怕把 `site/` 改成 `0755`，Nginx 走到 `/home/ubuntu` 这一级就会因为缺目录 `x` 位直接甩 `403 Forbidden`。老老实实把业务代码和静态资源放进 `/srv/` 或 `/var/www/` 这类独立目录，别去扒开家目录的私密边界。

### 三个特殊权限位：SUID、SGID 与 Sticky Bit

除了 9 位基本权限，inode 的 `mode` 字段前面还留了 3 个特殊位，写在四位八进制权限最前头，`ls -l` 里会借用三组 `x` 的位置来显示：小写 `s`/`t` 说明这位置原本就有 `x` 权限，大写 `S`/`T` 说明底下没给 `x`（目录上冒出大写 `T` 或二进制上冒出大写 `S`，八成是配错了）：

1. SUID（`4000`，`u+s`）：加在可执行 ELF 二进制上，不管谁来跑它，进程的有效 UID（`euid`）都会临时变成文件属主。最常见的例子是 `/usr/bin/passwd`（`-rwsr-xr-x`，属主 `root`）：普通用户本来改不了 `/etc/shadow`，但能靠 `passwd` 里的受控逻辑改自己的密码。为了防路径竞争漏洞，Linux 内核会直接无视 `#!` 解释型脚本上的 SUID / SGID 位。[^execve-man]
2. SGID（`2000`，`g+s`）：团队协作时最好用的是目录 SGID。假设运维和研发共用 `/srv/shared`（属组 `ops`），只给普通 `0775` 的话，`alice` 建的文件属组默认还是 `alice`，`bob` 照样改不动；给目录加上 `sudo chmod 2775 /srv/shared`（`drwxrwsr-x`）之后，里面新建的文件和子目录都会自动继承 `ops` 属组，子目录还会把 SGID 位传下去。
3. Sticky Bit（`1000`，`+t`）：专门给所有人都要写的公共目录准备的，比如 `/tmp`（`drwxrwxrwt`，也就是 `1777`）。加上它之后，哪怕目录对所有人放开了 `w` 权限，大家也只能删改自己的文件（目录属主和 `root` 除外），动不了别人正在用的临时文件。

:::note[Sticky 目录里的现代内核加固：`fs.protected_*`]
光靠 Sticky Bit 还挡不住 `/tmp` 里的符号链接劫持和预创建文件投毒。现代 Ubuntu 内核默认开了 `fs.protected_symlinks = 1`、`fs.protected_hardlinks = 1`，还有 `fs.protected_regular` / `fs.protected_fifos`（常见默认值是 `1` 或 `2`，可以敲 `sysctl fs.protected_regular fs.protected_symlinks` 看一眼）。`fs.protected_regular` 开着的时候，在 `/tmp` 这种全局可写的 Sticky 目录里，如果某个普通文件已经被 `alice` 建好了，其他人哪怕是 `root` 带着 `O_CREAT` 标志去打开写它，内核都会直接回 `Permission denied`。线上要是撞见 `root` 往 `/tmp` 写文件都报错，先看这几个内核参数，别急着怀疑文件系统坏了。
:::

## 内核机制：进程凭证、SUID 切换与权限校验流程

文件权限位说到这儿，还有两个线上经常让人犯嘀咕的现象没法光靠表面那 9 个位解释：为什么明明加了提权位却没生效，以及为什么连 `root` 有时候也会吃闭门羹。顺着内核里的进程凭证和校验顺序走一遍，答案就全出来了。

### 进程凭证（`ruid` / `euid` / `suid` / `fsuid`）与 SUID 切换

内核会给每个进程维护四个分工不同的用户标识（组 ID 同样也有这四套）：[^creds-man]

- Real UID（`ruid`）：实际启动进程的用户，说白了就是「你是谁」。
- Effective UID（`euid`）：当前生效的身份，内核拿它来判常规特权操作（比如发信号、操作 IPC 资源）。
- Saved Set-UID（`suid`）：跑 SUID 程序时存一份提权后的 `euid` 备份，程序就能先调 `seteuid()` 临时退回普通身份干活，等真要写敏感文件时再切回特权。
- Filesystem UID（`fsuid`，Linux 特有）：内核核对文件和目录访问权限时真正比对的 UID。平时 `fsuid` 都跟着 `euid` 一起变，只有 NFS 服务端这类守护进程会调 `setfsuid(2)` 单独切文件身份，免得动了 `euid` 之后收到外部未授权的信号。

随时敲一条 `grep -E '^(Uid|Gid|Groups|Cap|NoNewPrivs):' /proc/$$/status`，就能直接把当前进程这四列数字打出来（从左到右就是 Real、Effective、Saved、FS）。[^proc-status-man] 下面拿普通用户 `alice`（UID 1000）跑 `/usr/bin/passwd` 改密码举例，看看 `execve(2)` 时凭证是怎么切换的：

![进程凭证（ruid / euid / suid / fsuid）与 SUID execve 提权切换过程](./images/users-permissions/process-creds-suid.svg)

盯紧图里中间方框写的那三条内核前提。只要撞上任意一条，`execve(2)` 就会默默忽略程序上的 SUID、SGID 和文件 Capabilities，不报错，进程照旧按调用者原来的权限跑：[^execve-man]

1. 目标文件是 `#!` 脚本而非直接执行的 ELF 二进制；
2. 文件所在文件系统挂载时带有 `nosuid` 选项（很多加固环境会对 `/tmp`、`/var/tmp` 或数据盘启用 `nosuid`）；
3. 进程设置了 `NoNewPrivs = 1`（`prctl(PR_SET_NO_NEW_PRIVS)`，常见于容器和加了 `NoNewPrivileges=true` 的 `systemd` 服务），或者正处于 `ptrace` 调试跟踪下。

### 内核文件权限校验的真实顺序（`inode_permission`）

进程调 `openat()`、`execve()`、`unlink()` 这些系统调用碰文件时，VFS 会先沿路查每一级父目录的 `x` 权限，再到目标 inode 上调内核的 `inode_permission()`，按下面四个关卡挨个过：

![Linux 内核文件权限校验流程（inode_permission：DAC / ACL → Capabilities → LSM）](./images/users-permissions/kernel-permission-flow.svg)

排障时最容易看走眼的三条规律，正好对应这几个关卡：

1. 前置的只读和不可变检查连 `root` 也绕不过去：要是分区因为磁盘报错被重新挂成只读（`ro`），或者文件被 `chattr +i` 打了不可变（immutable）属性，第 1 步就直接甩 `EROFS` 或 `EPERM` 了，压根走不到后面的 DAC 和 Capabilities。
2. 第 2 步（DAC / POSIX ACL）讲究「属主优先、命中即止」：`acl_permission_check` 先拿进程 `fsuid` 去比对文件 `i_uid`。只要对上了属主，内核就只看属主那 3 位（`ACL_USER_OBJ`），不够格直接返回 `-EACCES`，绝不回头看 `group` 或 `other`。所以一个属主是 `alice`、权限 `0077`（`----rwxrwx`）的文件，整台机子除了 `alice` 都能读写，偏偏 `alice` 自己打不开。
3. Capabilities 只是 DAC 拒掉之后的旁路，LSM（AppArmor）才握着最终否决权：第 3 步只有在第 2 步返回 `-EACCES` 时才出场，去查 `CAP_DAC_OVERRIDE` 或 `CAP_DAC_READ_SEARCH`。哪怕进程攥着 `CAP_DAC_OVERRIDE`（比如 `root`），想执行一个普通文件时，内核依然要求文件至少带一个 `x` 位（`u`/`g`/`o` 随便哪一位都行，也就是 `S_IXUGO`），免得把纯数据文件当程序跑。更关键的是，就算第 2 步或第 3 步全放行了，最后一步 `security_inode_permission()` 还得过 AppArmor（Ubuntu 默认开的 LSM 模块）这一关；只要进程的 AppArmor Profile 限死了访问路径，哪怕挂着 `root` 照样被拦，同时记进内核审计日志（第 16 篇会细聊 `aa-status` 和 AppArmor 策略）。[^caps-man]

## 最小权限实战：sudo-rs、POSIX ACL 与 Linux Capabilities

摸清内核怎么查权限，平时给服务器授权就不用老在「直接切 `root`」和「一把 `chmod 777`」之间二选一了。运维提权、多人共享文件、非 `root` 进程要特权，Linux 各有各的细粒度工具。

### 1. `sudo` 最小授权与 Ubuntu 26.04 LTS 默认的 `sudo-rs`

给同事或者自动化发布账号临时放权，别一股脑全塞进 `sudo` 组拿 `ALL=(ALL:ALL) ALL`，也别直接拿 `vim` 改 `/etc/sudoers`——写错一个字符真能把自己锁在门外。稳妥的做法是在 `/etc/sudoers.d/` 底下按职责拆成独立文件，用 `visudo` 边改边校验：

```sh title="为部署账号配置仅允许重启单个服务的 sudoers 规则" frame="terminal" showLineNumbers=false
sudo visudo -f /etc/sudoers.d/90-deploy-myapp
```

规则这样写就行，命令必须写绝对路径，参数也尽量写死：

```text title="/etc/sudoers.d/90-deploy-myapp 示例" frame="none"
deploy ALL=(root) NOPASSWD: /usr/bin/systemctl restart myapp.service, /usr/bin/systemctl status myapp.service
```

保存退出时 `visudo` 会自动查语法并把权限设成 `0440`，完事再跑一遍 `sudo visudo -c` 做全量复核，用 `sudo -l -U deploy` 核对一下这个账号实际能跑哪些命令。[^sudoers-man]

切记别在 `NOPASSWD` 里放行交互式编辑器、分页器或者通用查找工具（像 `vim`、`less`、`find`、`tar`、`python3`），这些东西里面都能直接起 Shell 或执行任意命令，放了就等于把完整 `root` 送出去了；命令参数里的通配符 `*` 也得慎用，省得被人靠空格拼出额外子命令，或者用 `../` 做路径穿越。

:::note[Ubuntu 26.04 LTS 默认 `sudo-rs` 的行为差异与回退方式]
从 Ubuntu 25.10 到 26.04 LTS，系统默认换上了 Rust 重写的 `sudo-rs`，原来的 C 版作为 `sudo.ws` / `visudo.ws` 留在了系统里。平时用起来基本无感，但迁老脚本和自动化配置时得留意这五点：

- 强制重置环境变量：`sudo-rs` 把 `env_reset` 锁死了，`Defaults !env_reset` 会被直接跳过，不带变量名的 `sudo -E` 也会受限。真要传环境变量，改用 `sudo --preserve-env=HTTP_PROXY,HTTPS_PROXY <命令>`、命令行里直接写 `sudo VAR=val <命令>`，或者在规则里明确加上 `Defaults env_keep += "VAR1 VAR2"`。
- 输密码默认带星号回显：`sudo-rs` 默认每敲一位回显一个 `*`，不再像老版 `sudo` 那样什么都不显示。
- 通配符和特性精简：不再支持正则表达式命令匹配、`sudoreplay` I/O 录屏和旧式 `sudoers.ldap`（统一走 PAM）；命令参数里不支持中间通配符或字符集（比如 `[0-9]`），只保留末尾独立的 `*`。
- 语法容错不一样：碰到不认的配置指令，`sudo-rs` 可能会打一行报错然后跳过该行继续往下解析，一不留神就漏看了失效规则；改完务必跑一遍 `sudo visudo -c` 把输出看全。
- 回退开关：老自动化脚本实在离不开传统特性的话，先 `sudo --version` 确认一下当前实现，再用 `sudo update-alternatives --config sudo` 切回 `sudo.ws`。
:::

### 2. POSIX ACL：解决「一主一组不够分」

传统的 `u`/`g`/`o` 模型里，一个文件只能挂一个属主、一个属组。真碰到「`myapp` 进程要读写 `/srv/myapp/data`，备份账号 `backup` 只需要只读，又不想把 `backup` 拉进 `myapp` 组，也不想对 `other` 敞开」这种场景，直接上 POSIX ACL 就行（Ubuntu 上装 `acl` 包就有 `getfacl` / `setfacl`）：[^acl-man]

```sh title="用 setfacl 精准授予单用户只读权限与目录默认继承规则" frame="terminal" showLineNumbers=false
# 给 backup 用户授予只读和目录穿越权限（大写 X 只对目录或已有 x 位的文件生效）
sudo setfacl -R -m u:backup:rX /srv/myapp/data

# 给目录设置默认 ACL（-d），让今后新建的子文件与子目录自动继承同一条只读授权
sudo setfacl -R -d -m u:backup:rX /srv/myapp/data

# 查看完整 ACL 与有效权限计算结果
getfacl /srv/myapp/data
```

挂了扩展 ACL 的文件，`ls -l` 权限串末尾会多出一个 `+` 号（比如 `drwxr-x---+`）。用 ACL 时最容易踩的坑是 `ACL_MASK`（掩码上限）：

- 只要有扩展 ACL，所有命名用户（`u:<name>`）、文件属组（`group::`）和命名组（`g:<name>`）实际生效的权限，都得跟 `mask::` 取一次交集（`entry & mask`）；只有文件属主（`user::`）和 `other::` 不归 `mask` 管。
- 给已经带 ACL 的文件跑传统的 `chmod g-w` 或 `chmod 0750`，实际改的是 `ACL_MASK` 而不是 `group::`，一顺手就会把之前用 `setfacl` 给其他命名用户开的 `w` 权限也压没了。查权限时敲 `getfacl`，看条目右边自动算出来的 `#effective:r-x` 注释，一眼就能揪出被 `mask` 截断的项。

### 3. Linux Capabilities：不给 `root` 怎么监听 80 / 443 端口

Linux 把传统 `root` 的全套特权拆成了 40 多项独立的 Capabilities，比如 `CAP_NET_BIND_SERVICE` 管绑定 `< 1024` 的特权端口，`CAP_NET_RAW` 管原始套接字（像 `ping`），`CAP_KILL` 允许绕过 UID 发信号，`CAP_SYS_TIME` 管改系统时钟。进程手里握着哪些能力，会以十六进制位图写在 `/proc/<pid>/status` 的 `CapInh`、`CapPrm`、`CapEff`、`CapBnd`、`CapAmb` 五行里，丢给 `libcap2-bin` 自带的 `capsh --decode=<十六进制值>` 就能翻成人话。[^caps-man]

开头那个问题到这里就能直接落地了：想让非 `root` 后端进程绑上 80 或 443 端口，线上一般就这三种做法，看服务怎么跑来选：

| 方案 | 典型配置方式 | 适用场景 | 必须注意的边界与风险 |
|---|---|---|---|
| `1. systemd AmbientCapabilities（推荐）` | Unit 里写 `User=myapp`、`AmbientCapabilities=CAP_NET_BIND_SERVICE`、`CapabilityBoundingSet=CAP_NET_BIND_SERVICE`、`NoNewPrivileges=true` | 绝大多数归 `systemd` 管的后端服务（Go、Rust、Python、Node.js、Java 都行） | 能力只给这个服务进程树，升级解释器或二进制不会丢，隔离最干净 |
| `2. 文件能力 setcap` | `sudo setcap 'cap_net_bind_service=+ep' /usr/local/bin/myapp`（查用 `getcap`） | 自己编译的独立 Go / Rust / C 二进制，不经 `systemd` 直接起 | 别对 `/usr/bin/python3` 或 `/usr/bin/node` 这种公共解释器用 `setcap`，不然整台机子的脚本全有了；`apt` 升级会清掉扩展属性；也受 `nosuid`、`NoNewPrivs` 限制 |
| `3. 内核参数降特权端口门槛` | `sudo sysctl -w net.ipv4.ip_unprivileged_port_start=80`（持久化写 `/etc/sysctl.d/`） | 单租户主机或容器里，想省事直接绑 80/443 | 对本机所有用户都生效，多租户机器别这么搞（线上也常靠前面 Nginx/Caddy 接 80/443 再反代到高端口，第 13 篇聊） |

顺便解释一下 `setcap 'cap_net_bind_service=+ep'` 里的 `+ep`：`p`（Permitted）允许进程在 `execve` 时把这项能力装进允许集合，`e`（Effective）是个单比特开关，意思是进程一起就自动激活生效，不用在业务代码里自己调 `capset(2)`。

## 排障清单与常见踩坑

真撞上摸不着头脑的 `Permission denied`，顺着这张表从外层路径一路往内核里查，基本能定住位：

| 现象 | 常见根因 | 一步核验命令 |
|---|---|---|
| 文件明明是 `0644`，非属主进程（如 Nginx `www-data`）仍报 `Permission denied` / 403 | 沿途某一级父目录缺少 `x` 权限（Ubuntu 家目录默认 `0750` 是头号元凶） | `namei -l /完整/目标/路径`（逐级打印从 `/` 到目标的属主、属组与权限） |
| 自己是文件属主，权限 `0077` 却打不开 | 内核 DAC「属主优先，命中即止」，不会回退到 `group`/`other` | `stat <文件>` 对照当前进程的 `id` |
| 用 `usermod -aG docker ubuntu` 加组后，当前终端仍报无权限 | 进程的附加组表在登录初始化时加载，旧会话不会热更新（也不要漏写 `-a`，直接 `usermod -G` 会覆盖清空原有全部附加组） | 对比 `id`（当前会话）与 `id ubuntu`（账号表）；重新登录或重启服务生效 |
| 给脚本加了 `chmod u+s` 或在 `/tmp` 下给二进制做了 `setcap` 却不生效 | Linux 忽略 `#!` 脚本的 SUID；挂载项含 `nosuid` 或进程设置了 `NoNewPrivs=1` | `file <目标>`、`findmnt -T <目标>`、`grep NoNewPrivs /proc/<pid>/status` |
| 权限看起来全放行，甚至 `root` 依然被拒 | 只读挂载（`ro`）、不可变属性（`+i`）、`/tmp` 下 `fs.protected_regular`，或 AppArmor Profile 拦截 | `findmnt -T <路径>`、`lsattr <文件>`、`sysctl fs.protected_regular`、`sudo aa-status`、`sudo journalctl -k -g apparmor` |

## 动手试一遍

光看规则容易忘，下面三组小验证全关在独立目录或临时测试账号里，末尾都带清理命令，跑完不留尾巴。跑第 3 组之前，如果机器上还没装 `setcap` / `capsh` 或 `getfacl`，先补一句 `sudo apt update && sudo apt install -y libcap2-bin acl`。

### 实验 1：目录缺 `x` 权限与「属主命中即止」（普通用户就能跑）

```sh title="验证目录 r 与 x 的独立作用，以及属主权限 0044 被拒现象" frame="terminal" showLineNumbers=false
mkdir -p /tmp/linux-lab-03/dir_r /tmp/linux-lab-03/dir_x
echo "inside dir_r" > /tmp/linux-lab-03/dir_r/hello.txt
echo "inside dir_x" > /tmp/linux-lab-03/dir_x/hello.txt
echo "owner trap"   > /tmp/linux-lab-03/owner-trap.txt

# 1. dir_r 只有 r 没有 x（0444）；dir_x 只有 x 没有 r（0111）
chmod 0444 /tmp/linux-lab-03/dir_r
chmod 0111 /tmp/linux-lab-03/dir_x

# 观察差异：dir_r 能 ls 出文件名，但 ls -l 与 cat 全部报 Permission denied
ls /tmp/linux-lab-03/dir_r
ls -l /tmp/linux-lab-03/dir_r
cat /tmp/linux-lab-03/dir_r/hello.txt

# dir_x 不能 ls 列目录，但知道精确路径就能直接读出文件内容
ls /tmp/linux-lab-03/dir_x
cat /tmp/linux-lab-03/dir_x/hello.txt

# 2. 属主位清空但保留 group/other 读权限（0044），属主本人反而被拒
chmod 0044 /tmp/linux-lab-03/owner-trap.txt
cat /tmp/linux-lab-03/owner-trap.txt

# 3. 用 namei -l 逐级查看整条路径的属主与权限
namei -l /tmp/linux-lab-03/dir_r/hello.txt

# 4. 恢复权限并清理实验目录
chmod 0755 /tmp/linux-lab-03/dir_r /tmp/linux-lab-03/dir_x
chmod 0644 /tmp/linux-lab-03/owner-trap.txt
rm -rf /tmp/linux-lab-03
```

跑完能很直观地看到反差：`dir_r` 能列出文件名，但 `ls -l` 拿不到任何 inode 信息，文件内容也读不出来；`dir_x` 刚好反过来，不让 `ls` 扫目录，可知道准确路径就能 `cat`；至于 `owner-trap.txt`，权限设成 `0044` 以后，属主自己反而被挡在了门外。

### 实验 2：用 `/etc/sudoers.d/` 测一下最小授权与 `sudo-rs`

这里建一个临时受限账号 `labdeploy`，只放行它用 `sudo` 查 `systemd-journald.service` 的状态（纯只读命令，不影响线上服务），顺便看看越权命令会不会立刻被拦下来：

```sh title="创建临时受限账号并配置单条只读 sudoers 规则" frame="terminal" showLineNumbers=false
# 1. 查看当前 sudo 实现（Ubuntu 26.04 LTS 默认为 sudo-rs）
sudo --version

# 2. 创建临时测试账号（无密码、无登录 Shell）
sudo useradd --system --no-create-home --user-group --shell /usr/sbin/nologin labdeploy

# 3. 写入单条最小授权规则并通过 visudo 语法检查
printf '%s\n' 'labdeploy ALL=(root) NOPASSWD: /usr/bin/systemctl is-active systemd-journald.service' \
  | sudo tee /etc/sudoers.d/90-labdeploy > /dev/null
sudo chmod 0440 /etc/sudoers.d/90-labdeploy
sudo visudo -c
```

测完放行和拦截两条边界，顺手就把临时账号和规则清掉：

```sh title="验证最小授权边界并彻底清理测试账号与规则" frame="terminal" showLineNumbers=false
# 核对规则列表
sudo -l -U labdeploy

# 允许的精确命令：应正常输出 active
sudo -u labdeploy sudo -n /usr/bin/systemctl is-active systemd-journald.service

# 超出范围的命令（例如查看其他服务或执行 id）：应被拒绝
sudo -u labdeploy sudo -n /usr/bin/id

# 清理：删除规则文件与测试账号
sudo rm -f /etc/sudoers.d/90-labdeploy
sudo userdel labdeploy
```

### 实验 3：不给 `root`，靠 `CAP_NET_BIND_SERVICE` 绑 80 端口

动手前先看一眼测试机的 80 端口有没有被 Nginx 或 Apache 占着（`ss -tlnp 'sport = :80'` 为空就没占；要是占了，把下面命令里的 `80` 换成随便哪个空闲的 `< 1024` 端口，比如 `88`）。

先试 `systemd` 的 `AmbientCapabilities`。不用动任何文件属性，直接拿 `systemd-run` 以低权限用户 `nobody` 临时拉一个只带 `CAP_NET_BIND_SERVICE` 的一次性进程，顺便把 `/proc/<pid>/status` 里的能力位图打出来看看：

```sh title="通过 systemd AmbientCapabilities 让 nobody 绑定 80 端口并检查能力位图" frame="terminal" showLineNumbers=false
# 1. 普通权限直接绑定 80 端口会失败（预期报 PermissionError）
python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 80)); s.close()'

# 2. 用 systemd-run 仅注入 CAP_NET_BIND_SERVICE，以 nobody 身份测试绑定并打印 CapEff
sudo systemd-run --wait --pipe --collect \
  -p User=nobody \
  -p AmbientCapabilities=CAP_NET_BIND_SERVICE \
  -p CapabilityBoundingSet=CAP_NET_BIND_SERVICE \
  -p NoNewPrivileges=true \
  /usr/bin/python3 -c '
import os, socket
for line in open(f"/proc/{os.getpid()}/status"):
    if line.startswith(("Uid:", "CapEff:", "CapBnd:", "NoNewPrivs:")):
        print(line.strip())
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", 80))
print("Successfully bound 127.0.0.1:80 as UID", os.geteuid())
s.close()
'
```

把打出来的 `CapEff` 十六进制值丢给 `capsh --decode=<CapEff值>`（正常是 `0000000000000400`，解出来正好只有 `cap_net_bind_service` 这一项）。

手头要是有自己编译的独立二进制（比如 Go 写的 HTTP 服务，或者放到非 `nosuid` 分区里的测试程序），也可以顺手照下面试一下文件能力 `setcap` 的授予和撤销：

```sh title="对独立二进制授予与撤销文件能力（确认所在分区无 nosuid）" frame="terminal" showLineNumbers=false
# 先检查目录所在挂载点是否带有 nosuid
findmnt -T /usr/local/bin

# 授予并核查（请替换为实际自编独立二进制路径，勿对 /usr/bin/python3 操作）
# sudo setcap 'cap_net_bind_service=+ep' /usr/local/bin/myapp
# getcap /usr/local/bin/myapp

# 撤销文件能力
# sudo setcap -r /usr/local/bin/myapp
```

## 边界对照：操作系统权限与应用业务权限

做完后端业务再来配 Linux 权限，很容易把「系统层的权限控制」和「应用里的 RBAC / ABAC 权限框架」搅到一起。应用层的 ACL、RBAC、多租户 Domains、ABAC 和 Casbin 实现，站内另一篇 [《常见权限模型与 Casbin》](/posts/backend/常见权限模型与casbin/) 已经拆得很细了，这里把两层摆在一起划清边界：

| 项目 | 操作系统层权限（本文范围） | 应用业务层权限（如 Casbin / RBAC / ABAC） |
|---|---|---|
| 鉴权主体 | 操作系统进程（`UID`、`GID`、附加组、Capabilities） | 登录用户、多租户成员、角色、属性 |
| 保护对象 | 内核资源：文件、目录、设备、特权端口、信号、系统调用 | 业务实体：HTTP 接口、工作区文档、订单、数据行 |
| 裁决位置 | 每次系统调用边界，由内核强制检查（DAC / ACL / Capabilities / AppArmor） | 进程内存里，由应用中间件或规则引擎算 |
| 典型问题 | `myapp` 能不能读 `/etc/shadow`、改 `/srv/app`、绑 80 端口？ | 用户 `alice` 在 `ws-alpha` 里能不能删草稿状态的 `doc-42`？ |

这两层互为防线，谁也替不了谁：业务代码里拿 Casbin 把接口鉴权写得再严，只要进程是 `root` 跑的，或者目录随手给过 `chmod 777`，一旦碰上依赖包命令注入或路径穿越，攻击者直接绕开业务鉴权就能读走整台机子的私钥；反过来，Linux 文件权限也根本表达不了「只有文章作者能删草稿」这种动态业务状态。进程这边收进独立系统账号和最小 Capabilities，业务那边交给应用层权限框架，两道门才算真正锁上。

## 小结与下一篇

整篇聊下来，核心其实就一件事：权限别靠猜，也别靠 `root` 和 `chmod 777` 硬顶。往下看，内核拿数字 UID / GID 和进程凭证做判定，顺着只读与不可变检查、DAC / POSIX ACL（属主优先命中即止）、Capabilities 旁路、AppArmor 否决一路过关；往外用，普通目录和文件守住 `x` 位、`umask` 和 `0750` 家目录的边界，运维提权靠 `/etc/sudoers.d/` 加 `visudo -c`（留意 `sudo-rs` 对环境变量的收紧），细粒度共享交给 ACL，低权限服务要绑特权端口就走 `systemd` 的 `AmbientCapabilities` 或针对独立二进制的 `setcap`。

账号和权限理顺了，下一步就该往机器上装软件、跑程序了。下一篇《软件安装与包管理：dpkg、APT 与动态链接》聊聊软件到底是怎么装进系统的：`.deb` 包里装着什么、Ubuntu 26.04 的 Deb822 软件源和 `Signed-By` 密钥隔离怎么配、ELF 二进制启动时动态链接器去哪找共享库（`.so`），以及 `/usr`、`/usr/local`、`/opt` 各自该放些什么东西。

[^passwd-man]: [Linux `passwd(5)`](https://man7.org/linux/man-pages/man5/passwd.5.html)、[`shadow(5)`](https://man7.org/linux/man-pages/man5/shadow.5.html) 与 [`group(5)`](https://man7.org/linux/man-pages/man5/group.5.html)，见账号与分组文件字段格式及锁定标识说明。
[^umask-man]: [Linux `umask(2)`](https://man7.org/linux/man-pages/man2/umask.2.html) 与 [`pam_umask(8)`](https://man7.org/linux/man-pages/man8/pam_umask.8.html)，见新建文件权限按位掩码计算与 `USERGROUPS_ENAB` 行为。
[^execve-man]: [Linux `execve(2)`](https://man7.org/linux/man-pages/man2/execve.2.html)，见 SUID / SGID 生效规则、脚本解释器忽略 SUID，以及 `nosuid` 与 `no_new_privs` 对特权变换的限制。
[^creds-man]: [Linux `credentials(7)`](https://man7.org/linux/man-pages/man7/credentials.7.html) 与 [`setfsuid(2)`](https://man7.org/linux/man-pages/man2/setfsuid.2.html)，见进程 Real / Effective / Saved / Filesystem UID 与 GID 语义。
[^proc-status-man]: [Linux `proc_pid_status(5)`](https://man7.org/linux/man-pages/man5/proc_pid_status.5.html)，见 `/proc/<pid>/status` 中 `Uid`、`Gid`、`CapEff`、`CapPrm` 与 `NoNewPrivs` 字段定义。
[^caps-man]: [Linux `capabilities(7)`](https://man7.org/linux/man-pages/man7/capabilities.7.html)，见 `CAP_NET_BIND_SERVICE`、`CAP_DAC_OVERRIDE`、`CAP_DAC_READ_SEARCH` 与文件能力集合（Permitted / Effective / Inheritable / Ambient）说明。
[^sudoers-man]: [`sudo-rs` 仓库](https://github.com/trifectatechfoundation/sudo-rs)、[`sudo-rs` 的 `sudoers(5)` 手册](https://github.com/trifectatechfoundation/sudo-rs/blob/main/docs/man/sudoers.5.md) 与 [传统 `sudo` 项目主页](https://www.sudo.ws/)，见 `/etc/sudoers.d/` 模块化规则、`visudo` 校验以及 `sudo-rs` 与 `sudo.ws` 的行为差异说明。
[^acl-man]: [Linux `acl(5)`](https://man7.org/linux/man-pages/man5/acl.5.html) 与 [`setfacl(1)`](https://man7.org/linux/man-pages/man1/setfacl.1.html)，见 POSIX ACL 访问校验算法与 `ACL_MASK` 有效权限计算规则。
