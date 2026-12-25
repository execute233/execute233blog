---
title: "从一台服务器学Linux（四）：软件安装与包管理：dpkg、APT与动态链接"
published: 2026-12-19
section: learning
description: "从 dpkg -i 缺依赖报错、第三方源 GPG 密钥隔离，以及二进制运行报 error while loading shared libraries 三个真实场景出发，讲清 .deb 内部结构、Ubuntu 26.04 LTS 的 APT 3.x 与 Deb822 配置、版本锁定、ELF 动态链接查找顺序及目录边界。"
tags: [Linux, Ubuntu, APT, dpkg, ELF, 运维]
category: "Linux"
draft: false
lang: "zh-CN"
series:
  id: "linux-server"
  order: 4
  title: "软件安装与包管理：dpkg、APT 与动态链接"
---

摸清了启动骨架、文件系统和权限边界，接下来就是往机器里装软件。在 Ubuntu 服务器上折腾几轮，这三件事迟早会撞上：

- 从官网下了一个 `.deb`，`sudo dpkg -i app.deb` 一敲，滚出半屏 `dependency problems - leaving unconfigured`，连带着后面跑 `apt install` 也全卡死。
- 照着旧教程用 `apt-key add` 接 Docker 或 PostgreSQL 的第三方源，在 Ubuntu 26.04 LTS 上直接报错。把第三方密钥扔进全局信任库，相当于把整台机子的包签名权顺手交出去了。
- 自己编好或从 GitHub Releases 下回来的二进制，一跑就报 `error while loading shared libraries: libxxx.so.x: cannot open shared object file` 或者 `GLIBC_2.xx not found`，连 `main()` 都没进去就退了。

装软件这事其实分两头：装的时候归包管理器（APT 和 `dpkg`）管，跑起来之后归内核和动态链接器（`ld-linux`）管。下面沿着这两头拆开讲。

## APT 与 `dpkg` 的分工：先拆开一个 `.deb` 看里面有什么

`apt install` 和 `dpkg -i` 干的不是同一段活，先看一眼它们怎么配合：

![APT 仓库索引校验、依赖求解与 dpkg 本地安装流程（Ubuntu 26.04 LTS）](./images/apt-elf/apt-dpkg-flow.svg)

APT 管的是外面那一摊：拉索引、验签名、算依赖、把 `.deb` 下回来。`dpkg` 只管本机落地：拆包、按顺序跑维护脚本、把文件摆进目录树，再往本地账本记一笔。正因为 `dpkg` 压根不知道远端仓库在哪，直接敲 `dpkg -i` 撞上缺依赖，它没法自己去拉，只能把包停在半安装状态报错退出。

### `.deb` 文件内部结构与维护脚本

说到底，`.deb` 就是个标准的 Unix `ar` 归档文件，拆开里面固定是三样东西：[^deb-man]

```text title="现代 Ubuntu .deb 包的 ar 内部结构" frame="none"
package.deb (ar archive)
├── debian-binary    # 纯文本版本号，固定为 2.0
├── control.tar.zst  # 元数据与控制脚本（control、conffiles、md5sums、preinst/postinst/prerm/postrm）
└── data.tar.zst     # 实际要解压到根目录 / 的文件树（二进制、共享库、配置、man 手册）
```

现在的 Ubuntu 默认用 Zstandard（`zstd`）压里面的 `control.tar.zst` 和 `data.tar.zst`（老版本或部分 Debian 包常见 `.tar.xz` / `.tar.gz`）。`control.tar.zst` 里面装着两类东西：

- 声明文件：`control` 记包名、版本、架构和依赖（`Depends` / `Recommends`）；`conffiles` 列受保护的配置文件（升级时要是发现你改过 `/etc/` 下的配置，`dpkg` 会保留修改或提示对比，不会闷声盖掉）；`md5sums` 记包内文件的校验哈希。
- 四个维护脚本：`dpkg` 在安装卸载的关键节点自动调用。解包前跑 `preinst`（停旧服务、查前置条件），解压完跑 `postinst`（建系统服务账号、跑 `ldconfig` 刷共享库缓存、启用 `systemd` 单元）；卸载时先跑 `prerm`（停服务）、删文件，最后跑 `postrm`（`purge` 时连配置和运行目录一起清掉）。

### 排障高频：`dpkg` 本地账本与破损恢复

`dpkg` 把全机已安装包的状态记在 `/var/lib/dpkg/status`，每个包往系统里装了哪些文件则单独列在 `/var/lib/dpkg/info/<包名>.list`。平时查文件归属或清残留，这三条命令最常用：

```sh title="查询文件归属、包文件清单与已安装状态" frame="terminal" showLineNumbers=false
# 反查某个系统文件属于哪个安装包（注意 merged-usr 下优先查 /usr/bin/...）
dpkg -S /usr/bin/curl

# 列出指定包往系统里装了哪些文件
dpkg -L curl

# 查看包状态：ii 表示正常安装，rc 表示已 remove 卸载但保留了 /etc 配置文件
dpkg -l 'nginx*'
```

这里顺带分清 `apt remove` 和 `apt purge`：`remove` 只删程序文件，保留 `/etc/` 下的配置文件（状态变成 `rc`）；`purge` 连同 `conffiles` 一起彻底清掉。

手里拿到本地 `.deb` 文件时，优先敲 `sudo apt install ./foo.deb`（记得带路径前缀 `./`，不然 `apt` 会把它当仓库包名去搜），别直接 `sudo dpkg -i foo.deb`。`apt` 会先拉齐缺失依赖，再转手交给 `dpkg` 装。万一断网、强行中断或者手快敲了 `dpkg -i` 把状态卡死，按这两步救回来：

```sh title="修复半安装或依赖缺损的 dpkg / APT 状态" frame="terminal" showLineNumbers=false
sudo dpkg --configure -a
sudo apt --fix-broken install
```

## Ubuntu 26.04 LTS 的 APT 软件源、密钥隔离与版本控制

本地账本理顺了，再往上看 APT 这层怎么管软件源、签名信任链和版本挑选。

### Deb822 `.sources` 与 `Signed-By` 密钥隔离

从 Ubuntu 24.04 一路延续到 26.04 LTS，官方软件源都换成了多行键值结构的 Deb822 格式，默认写在 `/etc/apt/sources.list.d/ubuntu.sources`（老的单行 `/etc/apt/sources.list` 里只剩一段注释说明）：[^sources-man]

```text title="/etc/apt/sources.list.d/ubuntu.sources 结构示意（Ubuntu 26.04 LTS）" frame="none"
Types: deb
URIs: http://archive.ubuntu.com/ubuntu/
Suites: resolute resolute-updates resolute-backports
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: http://security.ubuntu.com/ubuntu/
Suites: resolute-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
```

接 Docker、PostgreSQL、Nginx 这类第三方官方源时，为什么不能像老教程那样 `apt-key add`，而必须把公钥单独放好、再用 `Signed-By` 一对一绑定？

问题出在信任范围太大：老的 `apt-key add` 会把第三方公钥直接塞进全局信任库（`/etc/apt/trusted.gpg` 或 `/etc/apt/trusted.gpg.d/`），全系统所有源都认它。万一这个第三方仓库的私钥漏了或被劫持，攻击者完全可以用这把钥匙签一个高版本的假 `openssh-server` 或 `sudo` 包，把系统核心组件顶掉。Ubuntu 26.04 LTS 已经彻底删掉了 `apt-key`，要求每个 `.sources` 区块通过 `Signed-By` 显式指明自己的公钥文件（一般放在 `/etc/apt/keyrings/`，二进制 `.gpg` 和 ASCII 封装的 `.asc` 都行），把这把钥匙的信任范围死死关在它自己的仓库里。

:::note[Ubuntu 26.04 LTS 的 APT 3.x 新变化：`solver3`、`sqv` 与 `apt why`]
Ubuntu 26.04 LTS 带的 APT 3.x 有三处平时挺能感知到的改动：

- 默认启用 `solver3` 依赖求解器：换掉了老的启发式求解逻辑，改用支持回溯的 SAT 风格求解器，碰上复杂依赖冲突稳不少；还多了 `apt why <包名>` 和 `apt why-not <包名>`，直接追出某个依赖是谁拉进来的、为什么装不上（实在遇上奇怪老问题，也能临时加 `--solver internal` 退回旧求解器）。
- `sqv`（Sequoia PGP）严格签名校验：校验 `InRelease` / `Release.gpg` 改用 `sqv`，老旧的 v3 签名、弱算法（SHA-1、太短的 RSA-1024）和超前于本机时间的签名都会被直接拒掉。老第三方源报 `Sub-process /usr/bin/sqv returned an error code (1)` 时，先 `timedatectl` 对下表；时间没错的话，就是上游签名太老，得等上游升级。
- `apt modernize-sources` 迁移辅助：机器上还留着旧的单行 `.list` 文件时，跑一下 `apt modernize-sources` 就能预览并转成 Deb822 的 `.sources` 格式。
:::

### 版本核查、锁定（`hold`）与 Pin 优先级

像 `postgresql`、`nginx`、`docker-ce` 这类软件，Ubuntu 官方源和第三方源里经常同时挂着好几个版本。动手装或者升级前，先跑一眼 `apt-cache policy`，看清候选版本从哪个源来、优先级是多少：[^pin-man]

```sh title="查看包当前已安装版本、候选版本与来源仓库优先级" frame="terminal" showLineNumbers=false
apt-cache policy curl
```

APT 按 Pin-Priority（数值越大越优先）决定挑哪个版本，记住这四个分界值就够用了：

| 优先级分界 | 默认含义 | 实际行为 |
|---|---|---|
| `100` | 本机当前已安装版本；`backports` 仓库默认值 | 低于普通源（`500`），因此 `backports` 不会在常规 `apt upgrade` 中自动升级全机 |
| `500` | 常规已配置软件源的默认优先级 | 同为 `500` 时选取版本号更高的包 |
| `990` | 目标发行版（`APT::Default-Release` 或 `-t` 指定） | 高于普通源，但不会降级已安装的更高版本 |
| `>= 1000` | 强制优先（允许降级） | 即便候选版本比本机已装版本更旧，也会执行降级安装 |

平时在服务器上控版本、理依赖，这几招最常用：

- 锁死单个包不跟着常规升级走：用 `apt-mark hold` 在本地状态库打个标（比如锁住内核或数据库大版本，省得 `unattended-upgrades` 半夜悄悄升完把服务重启了）：
  ```sh title="锁定、查看与解除单个软件包的版本冻结" frame="terminal" showLineNumbers=false
  sudo apt-mark hold nginx
  apt-mark showhold
  sudo apt-mark unhold nginx
  ```
- 限制整个第三方源只装指定包（APT Pinning）：在 `/etc/apt/preferences.d/` 里写优先级规则，比如把某个第三方源整体压到 `100`，只把你要的那个包抬到 `600`，免得里面顺手打包的同名基础库盖掉 Ubuntu 官方库。
- 分清手动装的包和自动拉进来的依赖：用 `apt-mark showmanual` 看手动装过的列表，清无用依赖用 `sudo apt autoremove`。敲回车前先扫一眼待删清单，免得某个早年当依赖装进来、后来你自己一直在用的工具被顺手清掉（想留下来就先跑 `sudo apt-mark manual <包名>`）。

## 内核与运行时视角：ELF 动态链接与 `.so` 查找顺序

文件落盘只是第一步，程序真要跑起来还得过动态链接这关。Linux 上的可执行文件和共享库（`.so`，Shared Object）用的都是 ELF（Executable and Linkable Format）格式。[^elf-man]

按链接方式，二进制分两类：

- 静态链接（Statically Linked）：编译时直接把 C 标准库和所有依赖代码打包进单个可执行文件（比如 `CGO_ENABLED=0` 编出来的 Go 程序，或者 musl 静态构建的 Rust 程序）。好处是拷到同架构的 Linux 机器上抬手就能跑，不挑宿主机共享库；代价是体积偏大，而且底层库爆了漏洞没法靠系统 `apt upgrade` 顺手修掉，得重新编译发版。
- 动态链接（Dynamically Linked）：Ubuntu 上绝大多数系统命令和 C/C++ 程序默认走这条路。二进制里只记着一份需要哪些 `.so` 文件名（`DT_NEEDED`）的清单，跑起来大家共享内存里同一份只读代码页。

进程调 `execve()` 起一个动态链接 ELF 时，内核不会一头扎进 `main()`，而是先翻出 ELF 里的 `PT_INTERP` 段（x86_64 上是 `/lib64/ld-linux-x86-64.so.2`，ARM64 上是 `/lib/ld-linux-aarch64.so.1`），把程序和动态链接器一起映射进内存，让 `ld-linux` 先把所有 `.so` 找齐、做完符号重定位，之后才轮到程序自己的代码跑：

![ELF 动态链接加载过程与 ld-linux 共享库（.so）查找顺序](./images/apt-elf/elf-dynamic-linking.svg)

### `ld-linux` 查找 `.so` 的 5 级严格顺序

只要 `DT_NEEDED` 里写的是库名（比如 `libssl.so.3`，不带路径斜杠），`ld.so(8)` 就会按下面这 5 级顺序一路往下找，先撞上哪个就用哪个：[^ldso-man]

1. `DT_RPATH`（已弃用）：编译时写死在动态段里的路径，只有二进制没设 `DT_RUNPATH` 才会生效，而且会往下传，影响间接依赖查找。
2. `LD_LIBRARY_PATH`：运行时环境变量，临时调试或包一层启动脚本挺顺手。注意一个安全边界：程序进了 `AT_SECURE=1` 安全执行模式（就是上一篇讲的 SUID / SGID，或者非 `root` 跑带文件 Capabilities 的二进制）时，动态链接器会直接忽略 `LD_LIBRARY_PATH` 和 `LD_PRELOAD`，省得有人往里塞恶意 `.so` 劫持特权进程。
3. `DT_RUNPATH`（现代默认）：现在的 GCC / 链接器传 `-Wl,-rpath` 默认生成 `DT_RUNPATH`（`--enable-new-dtags`）。优先级排在 `LD_LIBRARY_PATH` 下面，测试时方便临时覆盖，而且只管当前二进制自己的直接依赖，不牵连子依赖；配合相对令牌 `$ORIGIN`（比如 `$ORIGIN/../lib`），特别适合放在 `/opt/<app>/` 的独立套件。
4. `/etc/ld.so.cache`：`sudo ldconfig` 扫完 `/etc/ld.so.conf` 和 `/etc/ld.so.conf.d/*.conf` 生成的索引缓存，省得每次起程序都去硬盘挨个目录翻。[^ldconfig-man]
5. 系统默认目录：缓存没命中（编译时也没加 `-z nodefaultlib`），最后才回退去 `/lib` 和 `/usr/lib` 找（Ubuntu 的 Multiarch 路径如 `/usr/lib/x86_64-linux-gnu` 已经通过 `/etc/ld.so.conf.d/` 收进第 4 步缓存了）。

### 排查「找不到共享库」与 `GLIBC` 版本报错

撞上 `error while loading shared libraries: libfoo.so.2: cannot open shared object file`，先拿这四条命令摸底：

```sh title="检查 ELF 架构、动态段依赖与系统共享库缓存" frame="terminal" showLineNumbers=false
file /usr/bin/curl
readelf -d /usr/bin/curl | grep -E 'NEEDED|RPATH|RUNPATH'
ldd /usr/bin/curl
ldconfig -p | grep libssl
```

:::warning[不要对来路不明的二进制直接执行 `ldd`]
`ldd(1)` 的部分实现会设上 `LD_TRACE_LOADED_OBJECTS=1`，再直接调用目标 ELF 里声明的解释器来打印依赖。要是有人把 ELF 的 `PT_INTERP` 篡改成恶意程序，你一跑 `ldd` 等于直接帮它执行代码。[^ldd-man] 检查来路不明或不可信的二进制，改用纯静态只读的 `readelf -d` 或 `objdump -p`，别直接敲 `ldd`。
:::

找到缺的库名后，按情况对号修：

- 系统源里就有：装对应的运行时包（装个 `apt-file`，`apt-file search libfoo.so.2` 反查归属包，再 `sudo apt install <库包名>`）。
- 自己编的私有 `.so` 放在 `/usr/local/lib` 或 `/opt/myapp/lib`：把目录写进 `/etc/ld.so.conf.d/myapp.conf`，再敲 `sudo ldconfig` 刷新缓存（或者编译时加 `-Wl,-rpath,'$ORIGIN/../lib'` 写进 `DT_RUNPATH`）。别往 `/etc/profile` 里全局导 `LD_LIBRARY_PATH`，不然系统自带工具可能误加载你装的同名旧库，直接炸一片。
- 报 `version 'GLIBC_2.39' not found`：说明二进制是在更高版本系统（更新的 `glibc`）上编的，这台机器的 `glibc` 太旧。千万别手动换系统的 `/lib/x86_64-linux-gnu/libc.so.6`，换坏了连 `ls`、`cp`、`sudo` 全都起不来。老实点在与目标机相同或更旧的镜像里重编，或者静态链接 / 容器交付。

## 软件安装目录边界：`/usr`、`/usr/local`、`/opt` 与语言虚拟环境

服务器跑久了容易乱成一锅粥，多半是几套包管理器往同一个目录里互相覆盖文件。把这四块地盘划清，系统升级和应用迭代才不会打架：

![Ubuntu 服务器软件安装目录边界：/usr、/usr/local、/opt 与隔离运行时](./images/apt-elf/software-dir-boundaries.svg)

### 为什么 Ubuntu 上全局 `pip install` 会报错（PEP 668）

在 Ubuntu 24.04 和 26.04 LTS 上直接敲 `pip install requests`，会立刻蹦出 `error: externally-managed-environment`。这是发行版落地 PEP 668 的护栏：系统自带 Python 目录下放了个标记文件 `/usr/lib/python3.x/EXTERNALLY-MANAGED`。[^pep668]

因为 Ubuntu 自己的不少管理工具靠 `apt` 维护 Python 模块，以前 `sudo pip install` 直接往 `/usr` 里写，后续系统一更新就容易打架报错。现在按下面分开装就行：

- 业务项目依赖：用虚拟环境（`python3 -m venv .venv` 或 `uv`），代码和包都关在项目目录里，不碰 `/usr`。
- 全局 Python 命令行工具：用 `pipx`（`sudo apt install pipx && pipx install <工具>`），它给每个工具单独建虚拟环境，再把入口软链到 `~/.local/bin`。
- Node.js / Rust / Go 工具链：业务运行时用 `nvm`/`fnm`、`rustup`，或者直接解压官方二进制到 `/usr/local` / `/opt`，别往 `dpkg` 里硬塞业务依赖。
- `--break-system-packages` 仅限一次性容器：只有单用途、不滚动升级的 Docker 镜像构建阶段才考虑跳过 PEP 668 检查，宿主机别这么干。

## 常见踩坑与排障对照

| 现象 | 常见根因 | 一步核验与处理方式 |
|---|---|---|
| `sudo dpkg -i foo.deb` 后提示缺依赖，后续 `apt` 命令全部报错 | `dpkg` 不自动拉依赖，包停留在未配置状态 | 改用 `sudo apt install ./foo.deb`；已卡住时运行 `sudo dpkg --configure -a` 与 `sudo apt --fix-broken install` |
| `sudo apt update` 报 `sqv` 签名错误或密钥被拒 | 第三方源仍用旧式 v3 签名 / 弱密钥，或本机时间偏差 | 先用 `timedatectl` 核对时间；检查 `.sources` 中 `Signed-By` 路径权限（须全局可读 `0644`），旧源需待上游更换现代签名 |
| 往 `/usr/local/lib` 放了新 `.so`，程序仍报 `cannot open shared object file` | 新增共享库后未刷新 `/etc/ld.so.cache` | 确认目录在 `/etc/ld.so.conf.d/*.conf` 中并执行 `sudo ldconfig`，再用 `ldconfig -p` 检索库名核验 |
| 给 SUID 或带 `setcap` 的二进制设了 `LD_LIBRARY_PATH` 却不生效 | 内核触发 `AT_SECURE=1` 安全模式，动态链接器主动忽略 `LD_LIBRARY_PATH` | 改用 `/etc/ld.so.conf.d/` + `sudo ldconfig`，或在编译期配置可信路径的 `DT_RUNPATH` |
| 刚装好的新版工具放进 `/usr/local/bin`，敲命令跑的却是旧版或反之 | `PATH` 顺序差异或 Shell 哈希缓存未刷新 | 执行 `type -a <命令>` 核查查找顺序，必要时执行 `hash -r` 清除 Bash 命令路径缓存 |

## 动手做三组小实验

下面三组实验要么关在 `/tmp/linux-lab-04` 里，要么附带了回滚命令，跑完不留垃圾，也不破坏现有配置。

### 实验 1：下载并拆解真实 `.deb` 包，核对 `dpkg` 本地账本（普通用户可做，零改动）

这里用 `apt download` 把 `.deb` 下到临时目录里拆开看，不装进系统，普通用户就能跑：

```sh title="拆解 curl 的 .deb 包结构并核对本机 dpkg 状态" frame="terminal" showLineNumbers=false
mkdir -p /tmp/linux-lab-04/unpacked
cd /tmp/linux-lab-04

# 1. 仅下载 .deb 到当前目录（不安装）
apt download curl

# 2. 查看 ar 外层归档成员（可看到 debian-binary、control.tar.zst、data.tar.zst）
ar tv curl_*.deb

# 3. 读取包元数据与内含文件列表
dpkg-deb -I curl_*.deb
dpkg-deb -c curl_*.deb | head -n 20

# 4. 完整解包到临时目录，观察 DEBIAN/ 下的 control 与校验文件
dpkg-deb -R curl_*.deb /tmp/linux-lab-04/unpacked
ls -la /tmp/linux-lab-04/unpacked/DEBIAN

# 5. 对照本机 dpkg 账本与 APT 3.x 依赖溯源（若本机已安装 curl）
dpkg -S /usr/bin/curl
apt-cache policy curl
apt why curl

# 6. 清理实验目录
cd ~
rm -rf /tmp/linux-lab-04
```

跑完能看到，`ar tv` 列出 `debian-binary`、`control.tar.zst`（或 `.xz`）和 `data.tar.zst` 三个成员；`unpacked/DEBIAN/` 里躺着完整的 `control` 和 `md5sums`；`apt why curl` 则直接告诉你系统为什么要装或者留着 `curl`。

### 实验 2：用 Deb822 + `Signed-By` 规范接入官方第三方源（以 Docker 源为例，附回滚）

以 Docker 源为例，走一遍 Ubuntu 26.04 LTS 上接第三方源的完整流程（只配源、查候选版本，不装任何软件，测完直接删掉）：

```sh title="规范配置 Docker 官方 Deb822 软件源与独立密钥环" frame="terminal" showLineNumbers=false
# 1. 准备独立密钥目录并下载转换 Docker 官方 GPG 公钥（仅用于验证 Docker 源）
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
  | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
sudo chmod a+r /etc/apt/keyrings/docker.gpg

# 2. 按当前系统代号与架构生成 Deb822 .sources 文件
. /etc/os-release
sudo tee /etc/apt/sources.list.d/docker.sources > /dev/null <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $VERSION_CODENAME
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.gpg
EOF

# 3. 刷新索引并核对候选包来源（预期 Candidate 来自 download.docker.com）
sudo apt update
apt-cache policy docker-ce
```

要是只练个手、不打算留着这个源，敲下面两行就能清干净：

```sh title="回滚清理测试接入的第三方源与密钥" frame="terminal" showLineNumbers=false
sudo rm -f /etc/apt/sources.list.d/docker.sources /etc/apt/keyrings/docker.gpg
sudo apt update
```

### 实验 3：对比动态链接与静态链接 ELF 的加载差异

先拿系统自带的 `/usr/bin/ls` 练手，看看动态链接程序的解释器、依赖段和缓存映射长什么样：

```sh title="只读检查系统动态链接二进制的 ELF 结构与共享库解析" frame="terminal" showLineNumbers=false
file /usr/bin/ls
readelf -l /usr/bin/ls | grep -A 1 INTERP
readelf -d /usr/bin/ls | grep -E 'NEEDED|RPATH|RUNPATH'
ldd /usr/bin/ls
ldconfig -p | grep -m 3 'libc\.so\.6'
```

如果机器上装了 `gcc`（或者 `go`），干脆在 `/tmp/linux-lab-04` 里把同一段几行代码分别动态编译和静态编译一次，直接放一块儿比：

```sh title="对比动态链接与静态链接可执行文件的体积与动态段" frame="terminal" showLineNumbers=false
mkdir -p /tmp/linux-lab-04
cat > /tmp/linux-lab-04/hello.c <<'EOF'
#include <stdio.h>
int main(void) { puts("hello elf"); return 0; }
EOF

gcc -o /tmp/linux-lab-04/hello-dyn /tmp/linux-lab-04/hello.c
gcc -static -o /tmp/linux-lab-04/hello-static /tmp/linux-lab-04/hello.c

ls -lh /tmp/linux-lab-04/hello-dyn /tmp/linux-lab-04/hello-static
file /tmp/linux-lab-04/hello-dyn /tmp/linux-lab-04/hello-static
readelf -d /tmp/linux-lab-04/hello-dyn | grep NEEDED
readelf -d /tmp/linux-lab-04/hello-static

# 清理实验文件
rm -rf /tmp/linux-lab-04
```

对照输出一眼就能看出区别：`hello-dyn` 只有十几 KB，`file` 显示 `dynamically linked`，`readelf -d` 里挂着 `libc.so.6`；`hello-static` 一下胀到几百 KB 以上，`file` 显示 `statically linked`，`readelf -d` 直接回一句 `There is no dynamic section in this file`——启动时压根不找 `ld-linux`，也不依赖宿主机上任何 `.so`。

## 小结与下一篇

装软件踩的坑，大多逃不出这三件事：把 APT（远端源、密钥与依赖求解）和 `dpkg`（本地拆包与账本）搞混，没摸清 `ld-linux` 找 `.so` 的顺序，或者让两套包管理器往 `/usr` 里互相打架。把仓库信任链锁进 `Signed-By`、查陌生二进制坚持用 `readelf -d` 而不是 `ldd`、给系统包和语言虚拟环境划清地盘，日常装卸和排障基本就稳住了。

软件装好了，平时跟服务器打交道最多的还是在终端里敲命令。下一篇《Shell 怎样执行命令：进程、重定向与管道》就盯着回车敲下去之后发生的事：Bash 怎么按顺序展开命令，`cmd > out.log 2>&1` 和 `cmd 2>&1 > out.log` 为什么差着十万八千里，以及 `fork()`、`dup2()`、`execve()` 和匿名管道在内核里怎么打配合。

[^deb-man]: [`dpkg(1)`](https://manpages.ubuntu.com/manpages/latest/man1/dpkg.1.html) 与 [`dpkg-deb(1)`](https://manpages.ubuntu.com/manpages/latest/man1/dpkg-deb.1.html)，见 `.deb` 归档格式、维护脚本执行阶段与本地状态库说明。
[^sources-man]: [`sources.list(5)`](https://manpages.ubuntu.com/manpages/latest/man5/sources.list.5.html)，见 Deb822 `.sources` 区块字段、`Signed-By` 独立密钥绑定与旧式单行格式对照。
[^pin-man]: [`apt_preferences(5)`](https://manpages.ubuntu.com/manpages/latest/man5/apt_preferences.5.html) 与 [`apt-mark(8)`](https://manpages.ubuntu.com/manpages/latest/man8/apt-mark.8.html)，见仓库 Pin 优先级分界值（100 / 500 / 990 / 1000）与 `hold` / `manual` / `auto` 标记机制。
[^elf-man]: [Linux `elf(5)`](https://man7.org/linux/man-pages/man5/elf.5.html) 与 [`readelf(1)`](https://man7.org/linux/man-pages/man1/readelf.1.html)，见 ELF 程序头（`PT_INTERP`）与动态段（`DT_NEEDED`、`DT_RPATH`、`DT_RUNPATH`）定义。
[^ldso-man]: [Linux `ld.so(8)`](https://man7.org/linux/man-pages/man8/ld.so.8.html)，见动态链接器共享库搜索优先级与 `AT_SECURE` 安全执行模式对环境变量的限制。
[^ldconfig-man]: [Linux `ldconfig(8)`](https://man7.org/linux/man-pages/man8/ldconfig.8.html)，见 `/etc/ld.so.conf.d/` 与 `/etc/ld.so.cache` 缓存刷新机制。
[^ldd-man]: [Linux `ldd(1)`](https://man7.org/linux/man-pages/man1/ldd.1.html)，见 Security 章节关于切勿对不可信可执行文件直接运行 `ldd` 的说明。
[^pep668]: [PEP 668 – Marking Python base environments as “externally managed”](https://peps.python.org/pep-0668/)，见 `EXTERNALLY-MANAGED` 保护机制及与系统包管理器的边界约定。
