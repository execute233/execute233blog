---
title: "从一台服务器学Linux（十六）：服务器安全基线：SSH、防火墙与审计"
published: 2026-12-21
section: learning
description: "新服务器连上公网很快就会被扫。本文顺着 SSH 防锁死加固与端口转发、UFW 与 Docker 绕过 INPUT 的 Netfilter 分流、fail2ban 与 unattended-upgrades，以及 auditd 和 AppArmor 的 LSM 拦截位置，搭一套实用且可核验的安全基线。"
tags: [Linux, Ubuntu, SSH, 防火墙, nftables, AppArmor, 安全, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 16
  title: "服务器安全基线：SSH、防火墙与审计"
---

## 公网服务器刚开机，为什么日志里全是陌生登录？

一台新机刚挂上公网 IP，哪怕业务还没跑起来，过几分钟去翻 `journalctl -u ssh`，大概率就已经刷出一堆陌生 IP 的密码试探。不少人会顺手装个 UFW、关掉密码登录，觉得这就差不多了。真动手时，偏偏有两个坑最容易踩：

一个是改完 SSH 配置顺手重启，敲错一行或公钥路径没对上，当场把自己锁门外；另一个是明明开了 `ufw` 默认拒绝入站，Docker 用 `-p 8080:80` 映射出来的容器端口，公网照样能直连。

后面几节基于 Ubuntu 26.04 LTS，顺着这两个坑往下把单机安全基线搭起来，先从最容易出事故的 SSH 下手。

## SSH 加固：先把钥匙配好，再把门锁上

Ubuntu 26.04 LTS 自带 OpenSSH 10.2。从 10.0 起，弱算法 DSA 已经被彻底移除，默认密钥交换也换成了抗量子混合算法 `mlkem768x25519-sha256`，只有连旧设备时才会回退并打弱加密提醒。[^openssh-10] 底层默认项已经替我们省了不少心，真容易出岔子的，还是自己动手改配置这一步。

### 先做 Ed25519 密钥登录

先在本地电脑生成 Ed25519 密钥对，再把公钥传给服务器上的普通管理账号（提前确认这个账号能 `sudo`）：

```bash title="本地生成 Ed25519 密钥对并上传公钥" frame="terminal" showLineNumbers=false
ssh-keygen -t ed25519 -C "ops@laptop"
ssh-copy-id -i ~/.ssh/id_ed25519.pub ops@<服务器IP>
```

传完别急着改服务端，先新开一个终端测免密登录，能正常进去了再动手。要是手动贴的公钥，记得核对权限：`~/.ssh` 得是 `700`，`~/.ssh/authorized_keys` 得是 `600`。

### 小心 `50-cloud-init.conf` 抢先匹配

不少人给 Ubuntu 云服务器加固时，直接在 `/etc/ssh/sshd_config` 末尾补一行 `PasswordAuthentication no`，重启完一测，发现密码还是能登。坑在 OpenSSH 的解析顺序里。[^sshd-config]

主配置文件靠前的位置一般有一行 `Include /etc/ssh/sshd_config.d/*.conf`，而 OpenSSH 对同名参数认「先读到的那个生效」。很多云镜像会往 `/etc/ssh/sshd_config.d/50-cloud-init.conf` 里塞一条 `PasswordAuthentication yes`，它不仅排在主文件正文前头，还排在你随手建的 `99-hardening.conf` 前头。

自己写加固配置时，文件名起个更小的数字前缀最稳，比如 `/etc/ssh/sshd_config.d/00-hardening.conf`，让它最先被读进去。确认不再依赖 cloud-init 重置 SSH 配置的话，也可以顺手检查并清理掉对应的片段：

```bash title="检查现有 drop-in 并写入高优先级加固配置" frame="terminal" showLineNumbers=false
ls -la /etc/ssh/sshd_config.d/
sudo tee /etc/ssh/sshd_config.d/00-hardening.conf >/dev/null <<'EOF'
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowUsers ops
X11Forwarding no
LogLevel VERBOSE
EOF
```

顺手把 `LogLevel` 调成 `VERBOSE`，公钥被拒、预认证断开这类细节都会记进日志，后面接 `fail2ban` 时好抓得多。

### 防锁死五步流程与 `ssh.socket`

改完别急着重启，更别手滑关掉手里正连着的 SSH 窗口。按下面五步来最稳：

![SSH 加固防锁死五步流程与三种端口转发方向](./images/security-hardening/ssh-hardening-flow.svg)

```bash title="校验语法、核对最终生效值并重启 SSH 组件" frame="terminal" showLineNumbers=false
sudo sshd -t
sudo sshd -T | grep -E '^(passwordauthentication|kbdinteractiveauthentication|permitrootlogin|allowusers|loglevel) '
```

`sshd -t` 没报错说明语法过关；`sshd -T` 会把所有 `Include` 合并后的最终生效配置打出来，亲眼看到 `passwordauthentication no` 和 `permitrootlogin no` 才算数。

另外，现代 Ubuntu 默认启用了 systemd socket activation（`ssh.socket`）。改完配置后，特别是动过监听端口或地址时，把 `ssh.socket` 和 `ssh.service` 一起重启更保险：

```bash title="重启 ssh.socket 与 ssh.service，全程保留当前终端" frame="terminal" showLineNumbers=false
sudo systemctl restart ssh.socket ssh.service
```

重启完千万留着当前终端别关。另开一个新窗口测两件事：密钥登录能不能正常进，强制走密码（`ssh -o PubkeyAuthentication=no ops@<服务器IP>`）是不是直接被拒。两边都没问题，再放心关老窗口。

## 日常最省心的 SSH 技巧：`config`、`ProxyJump` 和端口转发

平时管几台内网机器，没必要次次敲一长串用户名、端口和跳板参数，更别把私钥拷到跳板机上。在本地 `~/.ssh/config` 里写一份就省事多了：

```txt title="本地 ~/.ssh/config 示例" showLineNumbers=false
Host bastion
    HostName 203.0.113.10
    User ops
    IdentityFile ~/.ssh/id_ed25519
    IdentitiesOnly yes
    ServerAliveInterval 30

Host app-internal
    HostName 10.0.1.20
    User ops
    IdentityFile ~/.ssh/id_ed25519
    IdentitiesOnly yes
    ProxyJump bastion
```

配好直接 `ssh app-internal`，流量会借道 `bastion`，但认证一直在本地完成，私钥始终不出你的电脑。临时用一回不想改配置，命令行直接敲 `ssh -J bastion ops@10.0.1.20` 也行。

至于 `-L`、`-R`、`-D` 这三种端口转发，方向一时混了可以翻回上面那张图对照着看：

- `-L` 本地转发（把远端拉到本地）：`ssh -N -L 127.0.0.1:5432:127.0.0.1:5432 app-internal`，本地客户端连服务器回环地址上的数据库或后台最顺手。
- `-R` 远程转发（把本地推到远端）：`ssh -N -R 8080:127.0.0.1:3000 bastion`，把内网测试服务临时挂到跳板机上调 webhook 回调时常用（默认只绑远端回环地址）。
- `-D` 动态转发（SOCKS5 代理）：`ssh -N -D 127.0.0.1:1080 bastion`，需要经跳板机顺便逛几个内网 Web 管理页时省得一条条配 `-L`。

带上 `-N` 只拉隧道、不开远端 Shell，调试完一个 `Ctrl+C` 就收摊。

## 主机防火墙最小白名单，以及为什么 Docker 能绕开 UFW

Netfilter 的表、链，以及数据包什么时候走 `input`、`forward` 或 `output`，之前在[《从 OpenWRT 到计网（十三）：防火墙》](/posts/computer/network/从openwrt到计网十三防火墙/)里画图拆过了，这里直接聊实战：Ubuntu 服务器上怎么配最小白名单，还有上了 Docker 之后 UFW 为什么会「看起来不管用」。

### 用 `ufw` 配最小入站规则，再用 `nft list ruleset` 验真身

单机配防火墙用 `ufw` 最省事，但切记先放行 SSH 再 `enable`，不然管理通道自己就被截断了：[^ufw]

```bash title="配置最小入站白名单并查看底层 nftables 规则" frame="terminal" showLineNumbers=false
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable

sudo ufw status verbose
sudo nft list ruleset
```

现代 Ubuntu 底层早就切到 `nftables` 了，平常用的 `iptables` 多半也是 `iptables-nft` 兼容层。[^nftables] `ufw status` 只展示 UFW 自己管的那一层，包到底放没放行、在哪条链被拦的，得看 `sudo nft list ruleset` 打出来的内核规则。

### Docker 暴露端口为什么没被 UFW 拦住？

实际跑业务时经常撞见一个反直觉的现象：`ufw status` 里明明只放行了 22、80、443，可只要起一个 `docker run -p 8080:80 nginx`，公网照样能直连 `服务器IP:8080`。原因看下面这张分流图就一目了然：

![UFW（INPUT）与 Docker（PREROUTING / FORWARD）在 Netfilter 中的分流](./images/security-hardening/netfilter-ufw-docker.svg)

数据包从 `eth0` 进来，第一站是 `nat` 表的 `PREROUTING`。找宿主机自己的流量（比如 22、443 端口）目的地址不会被改，路由判成「发给本机」，送进 `filter INPUT`，UFW 的白名单就在这里卡人。

可一旦命中 Docker `-p 8080:80` 写下的 DNAT 规则，目的地址在 `PREROUTING` 阶段就已经被改成了容器内网 IP（比如 `172.17.0.2:80`）。路由一看目标不是宿主机，顺手就把包转进了 `filter FORWARD` 链，压根不进 UFW 守着的 `INPUT` 链，接着被 Docker 自己插进去的放行规则一路送进容器。[^docker-fw]

堵住这个口子，通常走这两条路就够了：

1. 容器前面本来就有本机 Nginx 或 Caddy 反代的话，直接把端口绑死在回环地址上：`-p 127.0.0.1:8080:80`。外网网卡碰都碰不到，绕过问题自然不存在。
2. 确实要跨网卡暴露、同时又得限制来源 IP，在默认的 iptables 后端下把规则插进 `DOCKER-USER` 链就行，它排在 Docker 自动规则前头，重启 Docker 也不会被冲掉。这里有个细节：走到 `DOCKER-USER` 时包已经过完 DNAT，目的端口被改成了容器内部端口，所以得配合 `conntrack` 匹配原始目的端口：

```bash title="在 DOCKER-USER 链最前面限制映射端口 8080 的访问来源" frame="terminal" showLineNumbers=false
# Docker 默认在 DOCKER-USER 末尾放一条 RETURN，所以用 -I 插到前面
sudo iptables -I DOCKER-USER 1 -i eth0 -s 192.0.2.10 -p tcp -m conntrack --ctorigdstport 8080 --ctdir ORIGINAL -j RETURN
sudo iptables -I DOCKER-USER 2 -i eth0 -p tcp -m conntrack --ctorigdstport 8080 --ctdir ORIGINAL -j DROP
```

把上面的 `eth0` 换成机器实际的外网网卡名，敲完用 `sudo iptables -L DOCKER-USER -n --line-numbers` 确认这两条确实排在默认 `RETURN` 前头。要是以后在 `/etc/docker/daemon.json` 里切到了原生 `nftables` 后端（`"firewall-backend": "nftables"`，目前仍是实验特性），`DOCKER-USER` 链就不复存在了，过滤规则得改写进自己的原生 `nftables` 基链里。[^docker-fw]

## 自动防爆破与安全更新：`fail2ban` 和 `unattended-upgrades`

关掉密码登录后，暴力猜密码基本没戏了，但公网扫描器还是会没完没了地往日志里灌垃圾。挂个 `fail2ban` 自动封掉反复试错的 IP，日志能清净不少。

现代 Ubuntu 上配 `fail2ban` 有个常见坑：系统默认不再预装 `rsyslog`，磁盘上大概率根本没有 `/var/log/auth.log`（第 9 篇提过这个变化）。照老教程直接拉起服务，十有八九报错找不到日志文件。新建 `/etc/fail2ban/jail.local`，把日志后端指到 `systemd`、封禁动作换成 `nftables` 就行：

```ini title="/etc/fail2ban/jail.local" showLineNumbers=false
[DEFAULT]
bantime = 1h
findtime = 10m
maxretry = 5
backend = systemd
banaction = nftables-multiport
banaction_allports = nftables-allports

[sshd]
enabled = true
backend = systemd
journalmatch = _SYSTEMD_UNIT=ssh.service + _COMM=sshd
```

起服务并看一眼状态：

```bash title="启动 fail2ban 并确认 sshd jail 读取 journald" frame="terminal" showLineNumbers=false
sudo systemctl enable --now fail2ban
sudo fail2ban-client status sshd
```

输出里看到 `sshd` 的 `Journal matches` 正常挂上、也没报缺文件，就跑通了。

安全补丁这边，Ubuntu 默认带了 `unattended-upgrades` 自动拉取安全更新，策略在 `/etc/apt/apt.conf.d/50unattended-upgrades`，周期开关在 `/etc/apt/apt.conf.d/20auto-upgrades`。想确认它到底会动哪些包，跑一次 dry-run 就能看清楚：

```bash title="模拟检查自动安全更新规则与待重启标记" frame="terminal" showLineNumbers=false
sudo unattended-upgrade --dry-run --debug
ls -l /var/run/reboot-required 2>/dev/null || echo "当前无需重启"
```

有一点别漏了：内核或 glibc 这类底层组件更完，必须重启才真正生效。不想机器半夜自己重启，就定期瞄一眼 `/var/run/reboot-required`，等维护窗口再手动重启。

## 纵深防护、`auditd` 与 AppArmor：被绕过一层后怎么拦、怎么查

防火墙和 SSH 顶多拦住门外的试探。真要碰上对外服务爆了漏洞、被人拿到代码执行权，能不能扛住就看后面几层：普通用户配合 `sudo-rs` / Capabilities 压低常规权限，AppArmor 守在内核 LSM 钩子这一层限制进程能碰的文件、能力和网络，`auditd` 则把敏感文件的变动记死，方便事后翻账。

![Linux 纵深防护分层与 LSM / AppArmor 拦截位置](./images/security-hardening/defense-in-depth.svg)

### 用 `auditd` 盯住敏感配置文件

要查清「谁、什么时候、用什么命令动了 `/etc/sudoers` 或 SSH 配置」，普通业务日志多半给不出答案，这活儿得交给 `auditd`。装好后把规则写进 `/etc/audit/rules.d/50-baseline.rules`：[^audit-rules]

```txt title="/etc/audit/rules.d/50-baseline.rules" showLineNumbers=false
-w /etc/sudoers -p wa -k sudoers_changes
-w /etc/sudoers.d/ -p wa -k sudoers_changes
-w /etc/ssh/sshd_config -p wa -k sshd_config_changes
-w /etc/ssh/sshd_config.d/ -p wa -k sshd_config_changes
```

`-w` 填要盯的路径，`-p wa` 盯写入（`w`）和属性变更（`a`），`-k` 打一个方便检索的标签。保存后拿 `augenrules --load` 编译加载，再敲 `auditctl -l` 确认规则已经进内核：[^auditctl]

```bash title="加载持久化审计规则并查询事件" frame="terminal" showLineNumbers=false
sudo augenrules --load
sudo auditctl -l
sudo ausearch -k sshd_config_changes -i
```

`ausearch` 带上 `-i`（interpret）会自动把数字 UID 和时间戳翻译成用户名和可读时间，排查起来顺眼得多。[^ausearch]

### 看懂 Ubuntu 默认启用的 AppArmor

Linux Security Modules（LSM）是内核里预留的安全钩子框架。[^lsm] 进程调 `openat()`、`execve()`、`bind()` 这类系统调用时，内核先查传统的 DAC 权限位和 Capabilities，接着再过 LSM 钩子，交给 AppArmor 核对 profile。[^apparmor]

跟 SELinux 给文件打安全标签的做法不同，AppArmor 主要按进程对应的 profile 约束它能访问的路径、Capabilities 和网络操作。Ubuntu 默认开着 AppArmor，敲一句 `aa-status` 就能看到加载了多少策略、哪些进程正在受管：[^aa-status]

```bash title="查看 AppArmor profile 与进程受限状态" frame="terminal" showLineNumbers=false
sudo aa-status
```

输出分上下两块：上面是加载的 profile 总数，以及各有多少条跑在 `enforce`（直接拦截并记日志）和 `complain`（只记日志不拦截）模式；下面是当前正在运行的受限进程。要喂给脚本或监控的话，还可以加个 `--json`。

平时遇到「文件权限看着全对，服务偏偏报 Permission denied」，别急着一把 `chmod 777`，先查查是不是撞在 AppArmor 上了：

```bash title="检索 AppArmor 拒绝记录" frame="terminal" showLineNumbers=false
sudo ausearch -m AVC -i
# 没有安装 auditd 时，也可以直接翻内核日志：
sudo journalctl -k | grep -i 'apparmor="DENIED"'
```

只要翻到 `type=1400` / `type=AVC` 且带 `apparmor="DENIED"` 的记录，里头会写得明明白白：哪个 `profile`、执行什么 `operation`、动了哪个 `name` 被拒。真要临时放行排查，拿 `apparmor-utils` 里的 `sudo aa-complain <路径>` 切到仅记录模式，摸清原因补齐规则后再用 `sudo aa-enforce <路径>` 切回来，别动不动就把整个 AppArmor 关掉。

## 在虚拟机上动手验三遍

下面三组练习建议都在带快照的 Ubuntu 26.04 LTS 虚拟机里跑，动 SSH 之前先留好快照或控制台入口，免得练着练着把自己锁死。

### 1. 走一遍防锁死 SSH 加固，顺便确认能回退

开两个 SSH 终端（窗口 A、窗口 B）连上虚拟机，先确认本地 Ed25519 公钥能免密登录。

在窗口 A 写好 `/etc/ssh/sshd_config.d/00-hardening.conf`（把里面的 `ops` 换成你自己的账号），走完语法校验和终值核对再重启：

```bash title="窗口 A：校验并应用 SSH 禁密配置" frame="terminal" showLineNumbers=false
sudo sshd -t
sudo sshd -T | grep -E '^(passwordauthentication|permitrootlogin|allowusers) '
sudo systemctl restart ssh.socket ssh.service
```

切到窗口 B（或者新开一个窗口 C），分别测密钥登录和禁用公钥走密码：

```bash title="新窗口：确认密钥可通、密码被拒" frame="terminal" showLineNumbers=false
ssh -o BatchMode=yes ops@<虚拟机IP> 'whoami'
ssh -o PubkeyAuthentication=no -o PreferredAuthentications=password ops@<虚拟机IP>
```

正常的话，第一条直接回显你的用户名，第二条会被直接挡回来（`Permission denied (publickey)`）。要是哪一步改歪了也不用慌，窗口 A 的旧会话还在，删掉 `00-hardening.conf` 再跑一遍 `sudo sshd -t && sudo systemctl restart ssh.socket ssh.service` 立马还原。

### 2. 配最小 `ufw` 白名单，对照底层 `nftables`

```bash title="开启 ufw 并对照底层 nftables 规则" frame="terminal" showLineNumbers=false
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw enable
sudo ufw status verbose
sudo nft list ruleset | head -n 80
```

敲完对照两份输出：`ufw status verbose` 里默认入站是 `deny`、只放行了 `OpenSSH`，`nft list ruleset` 则能看到 UFW 真正落地到 `input` 路径的底层规则。练完如果这台虚拟机还要放其他测试端口，按需 `sudo ufw allow <端口>/tcp` 或直接回滚就行。

### 3. 拿测试文件试一条 `auditd` 规则

不想拿线上配置试手，随便在 `/tmp` 下建个测试文件就行（提前 `sudo apt install auditd` 装好工具）：

```bash title="临时监控测试文件并触发写入和权限变更" frame="terminal" showLineNumbers=false
touch /tmp/audit-lab.conf
sudo auditctl -w /tmp/audit-lab.conf -p wa -k lab_watch
echo "port=8080" >> /tmp/audit-lab.conf
chmod 600 /tmp/audit-lab.conf
sudo ausearch -k lab_watch -i
```

这一通操作下来，`ausearch -k lab_watch -i` 会把刚才的追加写入和 `chmod` 全揪出来，时间、账号、调用的程序名、动过的文件路径一条不落。验完顺手把临时规则和测试文件清干净：

```bash title="清理临时 audit 规则与测试文件" frame="terminal" showLineNumbers=false
sudo auditctl -W /tmp/audit-lab.conf -p wa -k lab_watch
rm -f /tmp/audit-lab.conf
```

## 上线前快速过一遍

新机器对外暴露前，花两分钟把下面几条过一遍就行：

- `sudo sshd -T` 里 `passwordauthentication` 和 `permitrootlogin` 都是 `no`，且用新窗口实测过「密钥能进、密码被拒」再关老终端。
- `sudo nft list ruleset` 里的入站策略跟预期一致；跑了 Docker 时确认反代后端绑在 `127.0.0.1`，或已在 `DOCKER-USER` / 原生 `nftables` 链里限好了来源。
- `sudo fail2ban-client status sshd` 正常挂在 `systemd` 日志上，`/var/run/reboot-required` 有更新提示时记得排维护窗口重启。
- 遇到莫名其妙的 `Permission denied`，先查 `sudo ausearch -m AVC -i` 或 `journalctl -k`，定位清楚再改规则，别直接关 AppArmor 或给 `777`。

## 小结与下一篇

单机安全没那么多玄学，核心就两件事：别把自己锁门外，也别把不该露的口子露出去。把入口收紧、内核规则验实、日志和审计留好底，真被捅破一层时手里也还有牌可打。

安全加固这一篇先告一段落，接下来进入系列的最后一部分：容器底层原理。下一篇《容器的底层真相（上）：Namespace 与隔离手搓》不碰 Docker，直接拿 `unshare`、`pivot_root`、`ip netns` 和 `veth pair` 从零搓出一个独立进程树加独立网络的隔离环境，顺带实测一下 Ubuntu 26.04 里 `kernel.apparmor_restrict_unprivileged_userns = 1` 是怎么拦住普通用户建 User Namespace 的。

[^openssh-10]: [OpenSSH Release Notes](https://www.openssh.com/releasenotes.html)，见 OpenSSH 10.0 移除弱算法 DSA、默认启用混合后量子密钥交换 `mlkem768x25519-sha256` 及后续 10.2 更新说明。
[^sshd-config]: OpenBSD [`sshd_config(5)`](https://man.openbsd.org/sshd_config)，见 `Include` 目录加载顺序与「首个匹配参数生效」规则，以及 `PasswordAuthentication`、`PermitRootLogin`、`AllowUsers`、`LogLevel` 说明。
[^ufw]: Ubuntu [`ufw(8)`](https://manpages.ubuntu.com/manpages/latest/en/man8/ufw.8.html)，见默认策略与常见应用配置说明。
[^nftables]: [nftables 官方 Wiki](https://wiki.nftables.org/)，见现代 Linux 包过滤规则集查看与语法参考。
[^docker-fw]: Docker 官方文档 [`Packet filtering and firewalls`](https://docs.docker.com/engine/network/packet-filtering-firewalls/)，见容器端口发布绕过宿主机 `INPUT`、`DOCKER-USER` 自定义链以及实验性原生 `nftables` 后端说明。
[^audit-rules]: [`audit.rules(7)`](https://man7.org/linux/man-pages/man7/audit.rules.7.html)，见 `-w` 文件监控、`-p` 权限掩码与 `-k` 检索标签规则。
[^auditctl]: [`auditctl(8)`](https://man7.org/linux/man-pages/man8/auditctl.8.html)，见运行时加载/删除规则与查看内核审计状态说明。
[^ausearch]: [`ausearch(8)`](https://man7.org/linux/man-pages/man8/ausearch.8.html)，见 `-k`、`-m AVC` 与 `-i` 可读化输出选项说明。
[^lsm]: Linux Kernel [`Linux Security Module Usage`](https://docs.kernel.org/admin-guide/LSM/index.html)，见 LSM 安全钩子架构与叠加配置方式。
[^apparmor]: Linux Kernel [`AppArmor Documentation`](https://docs.kernel.org/admin-guide/LSM/apparmor.html)，见以任务为中心的强制访问控制模型与 `CONFIG_SECURITY_APPARMOR` 说明。
[^aa-status]: Ubuntu [`aa-status(8)`](https://manpages.ubuntu.com/manpages/latest/en/man8/aa-status.8.html)，见 `enforce` / `complain` 状态统计与 `--json` 输出说明。
