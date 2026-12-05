---
title: "从OpenWRT到计网（二）：以太网、MAC与网桥：帧怎样经过br-lan"
published: 2026-11-10
section: blog
description: "从 br-lan 的成员端口出发，拆开以太网帧，解释 MAC 学习、FDB 查表与泛洪，再对照 OpenWrt 配置、Linux 网桥源码和实际收帧结果。"
tags: [OpenWrt, Linux, 计算机网络, 以太网, 网桥]
category: "计算机网络"
draft: false
lang: "zh-CN"
---

上一篇把 `lan`、`br-lan`、有线网口和无线 AP 的关系理顺了。接下来顺着看一个最基础的问题：把两台电脑 A 和 B 分别插在路由器的不同 LAN 口上，A 发给 B 的数据，网桥凭什么知道该从 B 所在的那个网口送出去？

要知道，配置文件里的 `list ports` 只是把几个端口拉进了同一个网桥，可没写过「电脑 B 插在 `lan2` 上」。这件事全靠网桥自己边收包边记：每收到一个以太网帧，它就先看一眼**源 MAC**，记下「这个发送者在哪个网口方向」；再看**目的 MAC**，去表里查该往哪个网口转。

## 先把 br-lan 当成一台交换机

还是沿用上一篇的拓扑：电脑 A 插在 `lan1`，电脑 B 插在 `lan2`，手机 C 连在无线 AP 上。这几个端口全都挂在 `br-lan` 网桥下面。

![有线端口与无线 AP 加入 br-lan，本机协议栈通过 br-lan 接入](./images/openwrt/ethernet-bridge/bridge-topology.svg)

Linux 网桥干的核心活，其实跟一台普通的二层交换机一模一样：看着帧头里的 MAC 地址，把帧送到对应的端口去。两者的区别主要在实现方式上——Linux 网桥可以纯靠内核软件转发，而物理交换机靠专门的交换芯片硬件转发；像 OpenWrt 这种带交换芯片的路由器，还可以把同一网桥下有线口之间的转发直接卸载给交换芯片。

顺带提一句：手机和路由器之间无线空口跑的其实是 802.11 帧；上图画的是无线数据经过驱动和 AP 转换、交给 Linux 网桥之后的端口关系，不是说天线上飞的也是下面这种标准 Ethernet II 帧。

另外，二层桥接本身根本不需要 IP 地址。我们给 `br-lan` 配的那个 `192.168.10.1/24`，是让 OpenWrt 自己也能作为一台主机接入这个局域网；哪怕把 `br-lan` 上的 IP 删掉，底下的 `lan1`、`lan2` 和无线 AP 之间照样能正常做二层转发。

所以看数据经过 `br-lan` 时，脑子里要先分清两条路：
- 帧从 `lan1` 进、从 `lan2` 出，这叫**二层桥接**，全程不劳烦路由器的 IP 层；
- 帧的目的 MAC 就是 `br-lan` 自己，被往上交给了 OpenWrt 的内核协议栈，这才会继续看里面的 IP 包到底是访问路由器本机服务（比如开 LuCI），还是要走三层路由转发去外网。

## 帧里到底写了什么

### 从目的 MAC 开始读

现在抓一个最常见的 Ethernet II 以太网帧拆开看：

![以太网的前导码、起始帧分界符、目的与源 MAC、类型、负载及 FCS](./images/openwrt/ethernet-bridge/ethernet-frame.svg)

| 字段 | 长度 | 收到帧时靠它干什么 |
| --- | --- | --- |
| 目的 MAC | 6 字节 | 判断这个帧在二层是发给谁的，也是网桥查表找出口的依据 |
| 源 MAC | 6 字节 | 标明是谁发的，网桥靠它学习「哪个 MAC 在哪个入口方向」 |
| EtherType | 2 字节 | 告诉接收端后面的负载装的是什么协议（如 IPv4、ARP、IPv6） |
| 负载与填充 | 基础格式为 46～1500 字节 | 真正承载的上层数据；如果不够 46 字节，会自动塞零补齐 |
| FCS | 4 字节 | 帧校验序列（CRC），检查这帧在当前链路上传输时有没有算错位 |

开头这两个字段的顺序初学者特别容易背反，记住一句话就行：**永远是目的 MAC 在前，源 MAC 在后**（毕竟交换机刚收到帧头的前 6 个字节，就能马上开始查表找出口了）。
6 字节目的 MAC + 6 字节源 MAC + 2 字节类型，加起来就是大家常背的 **14 字节以太网首部**。去看 Linux 内核的 `struct ethhdr` 定义，也是严丝合缝按这个顺序排的，其中类型字段 `h_proto` 用的是大端网络字节序（`__be16`）：[^ether-header]

```c title="struct ethhdr：以太网首部结构体" frame="code" showLineNumbers
struct ethhdr {
	unsigned char h_dest[ETH_ALEN];   /* 目的 MAC，ETH_ALEN 为 6 */
	unsigned char h_source[ETH_ALEN]; /* 源 MAC */
	__be16 h_proto;                  /* 网络字节序的协议类型字段（EtherType） */
} __attribute__((packed));
```

排在第三位的 `EtherType`（2 字节），最常见的有这么几个值：

| 十六进制值 | 里面装的负载协议 |
| --- | --- |
| `0x0800` | IPv4 |
| `0x0806` | ARP |
| `0x86dd` | IPv6 |

比如抓包里看到第 13、14 字节是 `08 00`，就代表后面跟着一个 IPv4 包。不过对于网桥来说，转发一个普通单播帧时它只关心开头的 MAC 地址和端口关系，根本不需要去拆里面的 IP 头、TCP 端口或者 HTTP 内容。

这里顺便提一个历史遗留的格式边界：第 13、14 字节这个位置，在老的 IEEE 802.3 帧格式里用来表示「负载长度」。为了区分这两种格式，标准规定：当这个双字节的值**小于等于 `1500`** 时，按 802.3 的长度字段解释（后面还会跟着 LLC 等头部）；只有**大于等于 `1536`（即 `0x0600`）**时，才按 Ethernet II 的 `EtherType` 协议类型解释。所以并不是所有的以太网帧都是「14 字节后面直接跟 IP 包」。[^type-length]

### 1500、1518 和 64 各在算什么

学以太网时经常会撞见 1500、1518、64、60 这几个数字，其实只要把「算没算帧头和 FCS」摆清楚，一下就通了：

- **`1500` 字节（MTU）**：指的是中间那段「负载」的最大长度，也就是能塞进去的最大 IP 包大小，**不算**开头的 14 字节以太网首部和末尾的 4 字节 FCS。
- **`1518` 字节（最大帧长）**：把首尾算进去之后，不带 VLAN 标签的标准帧上限，即 `14（首部）+ 1500（最大负载）+ 4（FCS）= 1518`。
- **`64` 字节（最小帧长）**：以太网规定帧不能太短，最少得有 64 字节。扣掉首尾的 18 字节，中间的负载最少也得有 `64 - 14 - 4 = 46` 字节。

（至于最前面的 7 字节前导码 Preamble 和 1 字节帧起始定界符 SFD，只是物理层网卡用来对表同步时钟、识别「帧从哪开始」的信号，从来不计入上面说的 64～1518 字节帧长；如果帧里带了 802.1Q VLAN 标签，帧长上限还会再多出标签占用的字节。）

那如果上层传下来的数据很短（比如一个只有 28 字节的 ARP 包，或者一个很小的 UDP 包），不满 46 字节怎么办？
网卡或驱动会在末尾自动补零（padding），凑够 46 字节再发出去。这段补零纯粹是为了满足以太网的最小帧长要求，到了接收端，IP 层看自己首部里的 `Total Length` 字段就知道真实数据有多长，不会把补出来的零当成应用数据处理。[^ip-over-ethernet]

还有一个新手抓包时常踩的坑：**为什么教材上说最小帧长是 64 字节，但我用 `tcpdump` 或 Wireshark 抓出来的小包经常显示 60 字节？**
因为前导码、SFD 在网卡物理层就被消化掉了，而末尾 4 字节的 FCS 校验码通常也在网卡收包校验通过后直接剥掉了，默认根本不会交给内核抓包程序。Linux 内核专门定义了一个常量 `ETH_ZLEN = 60`，指的就是「扣掉 4 字节 FCS 之后的最小帧长」。所以在抓包里看到 60 字节的帧完全正常，不是链路上出了残帧。

更进一步说，如果你是在 `veth`、`br-lan` 这类纯软件虚拟设备上抓包，或者网卡开了 GRO/TSO/GSO 分段卸载，抓包里看到的长度甚至能突破 1514 字节（因为还没到最后切分或硬件发包那一步）。看包长之前，先得想清楚自己的抓包点到底挂在哪一层。

### FCS 只能管当前这一跳

帧尾的 4 字节 FCS 用的是 CRC 循环冗余校验，作用很纯粹：检查这一帧在当前这根网线上传输时，有没有因为电磁干扰之类的原因发生比特翻转。网卡一旦算出 CRC 对不上，通常直接把这个坏帧丢掉。它既不负责防篡改（谁改了数据重算一遍 CRC 就能过），也不负责丢包重传（重传归上层 TCP 或应用管）。

另外，虽然我们常说「网桥做透明转发时不会改源 MAC 和目的 MAC」，但这绝不意味着网桥是像集线器（Hub）那样把电信号原封不动放大推出去。帧从 `lan1` 进、从 `lan2` 出，在物理层上是两次独立的收发：入口处校验并剥掉旧的同步头和 FCS，出口处重新加上前导码、重新计算并附上 FCS（如果涉及 VLAN 端口转换，连中间的 VLAN 标签都会变，FCS 自然也得重算）。

## MAC 地址标识的是接口

平时常见的 MAC 地址长 48 位（6 个字节），通常写成 6 组十六进制数，比如 `02:00:00:00:00:0a`。
准确地说，MAC 地址标识的是**二层网络接口**，而不是「某台电脑终身绑定的身份证」。一台机器有几张网卡就有几个 MAC，系统里的虚拟网桥、虚拟网卡也都有各自的 MAC，而且在软件里随时能改。

看一个 MAC 地址时，玄机藏在**第一个字节的最低两位**里：[^mac-address]

| 比特位 | 值为 `0` | 值为 `1` |
| --- | --- | --- |
| 最低位（I/G 位） | **单播地址**（Individual）：发给唯一的一个接口 | **组地址**（Group）：发给一组接口（组播或广播） |
| 倒数第二位（U/L 位） | **全局管理**（Universal）：由网卡厂商向 IEEE 申请烧录 | **本地管理**（Local）：管理员或软件自己分配，不用怕撞厂商号 |

举个例子，拿十六进制的 `02` 转成二进制是 `00000010`：最低位是 `0`（单播），倒数第二位是 `1`（本地管理）。
所以像 `02:00:00:00:00:0a` 就是一个标准的「本地管理单播 MAC」——既符合单播规则，又不会跟真实硬件网卡的出厂 MAC 冲突。后面我们做虚拟网络实验时，就专门用 `02:00:00:00:00:0a/0b/0c` 来代表 A、B、C 三台终端。

再看两个特殊的组地址：
- **二层广播地址（`ff:ff:ff:ff:ff:ff`）**：全 1，最低位自然也是 `1`。目的 MAC 写成它，意思是「当前这个二层广播域（网桥/交换机）里的所有设备都请收下」。
- **二层组播地址**：第一个字节最低位为 `1`，但不是全 `ff`。它面向某一组特定的订阅者；如果网桥开了 IGMP/MLD 侦听（Snooping），就能按需只往订阅了该组播的端口转，不用像广播那样全网口乱发。

:::note[别把二层广播和 IPv4 广播混为一谈]
`ff:ff:ff:ff:ff:ff` 填在**以太网首部**的目的 MAC 里，而 `255.255.255.255`（或网段广播如 `192.168.10.255`）填在 **IPv4 首部**的目的 IP 里。
比如局域网里发 ARP 请求找人时，外层以太网帧的目的 MAC 是 `ff:ff:ff:ff:ff:ff`，但里面装的是 ARP 报文（EtherType `0x0806`），压根就没有 IPv4 首部。
:::

最后记住一条铁律：**组地址（包括广播和组播）和全零地址，只能出现在目的 MAC 里，绝不能拿来当源 MAC。** Linux 网桥在入口收帧时第一件事就是检查源 MAC，一旦发现源 MAC 的最低位是 `1` 或者是全零，直接当非法帧丢弃。

## 网桥怎样学会 B 在哪里

### 学的是源地址，查的是目的地址

为了让帧走对门，网桥在内存里维护着一张转发表，叫 **FDB（Forwarding Database，转发数据库）**。抛开其他附加属性，它最核心的记录就两列：

```text title="FDB 中的动态学习关系" frame="none"
MAC 地址                  从哪个桥端口能找到它
02:00:00:00:00:0a          lan1
02:00:00:00:00:0b          lan2
```

注意第二列写的是「从哪个桥端口出去能找到它」，不代表那个网口后面只连了一台设备——假如你在路由器的 `lan2` 口上又接了一台八口小交换机，那小交换机底下所有电脑的 MAC，在 `br-lan` 的 FDB 里指的就全都是 `lan2`。

现在重点来了：当电脑 A（插在 `lan1`）给电脑 B 发第一个帧时，帧头里写着「源 MAC = A，目的 MAC = B」。
网桥从 `lan1` 收到这个帧，它能学到什么？
它**只能学到「A 在 `lan1`」**，而完全没法知道 B 在哪。原因很简单：任何人都可以伪造或填写一个目的地址为 B 的帧发出来，光看目的地址写着 B，可没法证明 B 就在哪个口上。所以网桥永远遵循这八个字：**看源地址学习，看目的地址查表**。

既然查表发现 FDB 里还没有 B 的记录（这种帧叫**未知单播，Unknown Unicast**），网桥怎么办？
它只能把这一帧复制几份，往除了入口 `lan1` 之外、其他所有允许转发的成员端口都发一份——这个动作就叫**泛洪（Flooding）**。

注意，泛洪只是网桥在「不知道往哪走」时采取的广撒网转发手段，**帧头里的目的 MAC 依然是 B，并没有被篡改成广播地址 `ff:ff:ff:ff:ff:ff`**。所以挂在旁边端口上的终端 C 虽然在网线上也能收到这份泛洪过来的帧，但 C 的网卡或协议栈一看目的 MAC 不是自己，直接就丢掉了，不会往上层应用交。

### 三帧就能看清整个学习过程

把上面说的过程连起来，只要三个帧就能看明白网桥是怎么从「两眼一抹黑」变成「精准点对点转发」的：

![A 首次发送时泛洪，B 回帧后被学到，随后按 FDB 定向转发](./images/openwrt/ethernet-bridge/fdb-learning.svg)

假设网桥刚启动，FDB 里还没有 A 和 B 的动态记录：

1. **A 首次发给 B**：帧从 `lan1` 进。网桥一看源 MAC 是 A，立刻在 FDB 记下 `A → lan1`；再查目的 MAC B，表里没有（未知单播），于是把帧泛洪给 `lan2` 和无线 AP。
2. **B 回复 A**：帧从 `lan2` 进。网桥一看源 MAC 是 B，顺手记下 `B → lan2`；再查目的 MAC A，表里已经有 `A → lan1` 了，于是直接单点转发给 `lan1`，旁边的无线 AP 不会再收到这份回复。
3. **A 再次发给 B**：帧从 `lan1` 进。网桥刷新一下 `A → lan1` 的活跃时间，一查目的 MAC B 指向 `lan2`，直接精准送到 `lan2`，不再泛洪。

当然，上面拿「B 回复 A」举例只是为了看着直观。实际上网桥根本不管这两个帧之间有没有因果关系，也不要求之前先跑过一遍 ARP——只要 B 主动往外发过任何一个合法的帧（哪怕是发广播、发 IPv6 邻居发现），网桥一看到源 MAC 是 B，就已经把它记进 FDB 了。

反过来想，你也能明白为什么有时候「电脑明明已经配好了静态 IP、甚至连 ARP 缓存都有，抓包却还是能看到单播泛洪」：因为 IP 地址、内核 ARP 邻居表和网桥的二层 FDB 是三套各管各的账本，如果 B 一直没发过帧，或者 FDB 表项先过期了，发往 B 的单播帧照样会变成未知单播触发泛洪。

### 学到以后不是一劳永逸的

如果电脑 B 关机拔网线了，或者你把 B 的网线从 `lan2` 拔下来换插到了 `lan3`，原来的 `B → lan2` 记录岂不是要把包引向死胡同？
所以 FDB 里学出来的动态表项都有一个**老化时间（Ageing Time，默认通常是 300 秒）**。

- **怎么续命？** 只要网桥不断从 `lan2` 收到**以 B 为源 MAC** 的帧，就会刷新这条记录的时间戳；如果超过老化时间一直没再收到 B 发出的帧，这条动态记录就会被自动清理掉。注意：**光靠 A 不停地往 B 单向发包，是不能帮 B 的 FDB 记录续命的**——因为 A 发包只能证明 A 还在 `lan1`，不能证明 B 还在 `lan2`。在 Linux 内核的 FDB 实现里，专门区分了 `updated`（最后一次作为源 MAC 被学到/刷新的时间）和 `used`（最后一次作为目的 MAC 被查表命中的时间），判断动态表项过不过期，看的是 `updated`。[^fdb-impl]
- **换网口了怎么办？** 只要把 B 换插到 `lan3` 后 B 发出一帧，网桥在 `lan3` 看到源 MAC 是 B，就会直接把 FDB 里的端口更新成 `B → lan3`，不用傻等 300 秒过期。而如果你在日志里发现同一个 MAC 在两个端口之间来回横跳（MAC Flapping），那八成是局域网里有人撞了相同的 MAC 地址，或者网线接出了二层环路。
- **表项过期了就断网吗？** 不会。动态记录被清理后，无非是退回到了最开始的状态：下一帧发往 B 时再次作为未知单播泛洪出去，只要 B 还在网里并回一帧，学习关系瞬间就又建好了。

### 汇总：网桥收到一帧后的五种去向

把前面的情况理一理，网桥收到一个合法帧后，按目的 MAC 查表会有下面五种处理结果：

| 遇到的情况 | 普通网桥怎么处理 |
| --- | --- |
| **已知单播**（目的 MAC 在另一个允许转发的端口） | 直接单点转发到那个目标端口 |
| **未知单播**（FDB 里查不到这个目的 MAC） | 复制并泛洪到其他开启了未知单播泛洪的合格端口 |
| **广播帧**（`ff:ff:ff:ff:ff:ff`） | 复制并泛洪到其他开启了广播泛洪的合格端口，同时给网桥本机也交一份 |
| **发给本机**（目的 MAC 就是 `br-lan` 或成员口自己的本地 MAC） | 不往其他端口转，直接往上交给路由器本机的网络协议栈 |
| **进出口相同**（目的 MAC 查出来就在刚收包进来的那个端口） | 默认直接丢弃，不从原端口倒推回去（除非专门开了 hairpin 模式） |

最后这一条「进出口相同不回送」非常关键，平时却很容易被忽略：
设想 `lan2` 后面接了一台小交换机，电脑 A 和电脑 B 都插在那台小交换机上。当 A 发帧给 B 时，那台小交换机自己就已经把帧转给 B 了，顺带可能也有一份进了上级路由器的 `lan2`。如果 `br-lan` 查表发现 B 也在 `lan2`，又傻乎乎地从 `lan2` 把帧推回去，线上就会凭空多出一份重复的帧。所以网桥默认严禁「从哪个口进又从同一个口出」。

但唯独有一个例外：**无线 Wi-Fi（AP 接口）**。
连在同一个 5GHz Wi-Fi（比如 `phy1-ap0`）下的两部手机互相传文件时，在 `br-lan` 看来，它们都在 `phy1-ap0` 这同一个桥端口后面。如果死守「同口进不出」的规矩，或者无线驱动内部没做直接转发，两部手机就通信不了。这时候就需要开启端口的 **发夹模式（hairpin mode）**，允许帧从同一个桥端口折返回去。[^bridge-forward]

## 邻居表、FDB 和路由表各管什么

平时在 Linux / OpenWrt 上排查网络，最容易把**路由表**、**ARP 邻居表**和**网桥 FDB** 搞混。其实把它们放在一起对比，职责边界非常清晰：

| 表名 | 记录的映射关系 | 回答的核心问题 | 常用查看命令 |
| --- | --- | --- | --- |
| **路由表**（三层） | `目的 IP 网段 → 出口设备、下一跳 IP` | 这个 IP 包接下来该往哪个网卡、找哪个下一跳走？ | `ip route show` |
| **邻居表 / ARP 表**（三层到二层） | `当前链路下一跳 IP → 对应的 MAC 地址` | 准备把 IP 包封装成帧发给下一跳时，目的 MAC 该填谁？ | `ip neigh show` |
| **网桥 FDB**（二层） | `MAC 地址 (+ VLAN) → 所属的网桥成员口` | 收到这个以太网帧后，该从网桥的哪个物理/AP 端口送出去？ | `bridge fdb show` |

你看：
- **邻居表（ARP）** 是给三层发包服务的：只有当路由器自己要跟局域网里的某台机器做 IP 通信（比如 ping 它、给它发包）时，内核才需要发 ARP 请求去问「这个 IP 对应的 MAC 是多少」，并记进 `ip neigh`。
- **FDB** 则是给二层桥接服务的：当电脑 A 和电脑 B 之间通过 `br-lan` 传数据时，路由器只是个二层过路网桥，全程只看以太网帧头里的 MAC 地址查 FDB，**根本不需要知道 A 和 B 的 IP 是多少，也不需要在路由器自己的 `ip neigh` 邻居表里存一份 B 的 ARP 记录**。（哪怕网桥刚好收到一个 ARP 请求帧，它也只是顺手从以太网帧头里学一下源 MAC，不会去拆里面的 ARP 负载。）

另外，在 Linux 内核的 `struct net_bridge_fdb_key` 里，FDB 的查询主键其实是 **`(MAC 地址, VLAN ID)` 二元组**。也就是说，如果开启了网桥 VLAN 过滤，同一个 MAC 地址在不同的 VLAN 里可以有各自独立的转发记录。本文先聚焦在没开 VLAN 过滤的默认单桥场景，把 VLAN 这个维度留到后面专门再聊。[^bridge-structures]

## 对照 LuCI，配置决定了哪些事

### 成员端口决定谁能进入这个桥

回到 OpenWrt 的 LuCI 界面，点开「网络 → 接口 → 设备」找到 `br-lan` 点配置，看到的就是前面熟悉的那张网桥属性页：

![LuCI 的 br-lan 设备类型、设备名与有线成员端口](./images/from-openwrt-to-network-1/network-map/luci-bridge.webp)

它对应 `/etc/config/network` 里的这两段配置：

```text title="/etc/config/network：网桥与三层接口" frame="code" showLineNumbers
config device
	option name 'br-lan'
	option type 'bridge'
	list ports 'lan1'
	list ports 'lan2'
	list ports 'lan3'

# lan 逻辑接口通过 br-lan 接入三层网络
# 只需要给 br-lan 配一个 IP，底下的成员端口不用各自配 IP
config interface 'lan'
	option device 'br-lan'
	option proto 'static'
	option ipaddr '192.168.10.1'
	option netmask '255.255.255.0'
```

和上一篇强调的一样，看配置时要注意两点：
1. 无线 AP 接口是在 `/etc/config/wireless` 里通过 `option network 'lan'` 动态挂进来的，所以光看这里的 `list ports` 看不到 `phy0-ap0`，得结合运行时的成员列表一起看；
2. 端口写在配置里只代表「归这个网桥管」，至于网线插没插、端口当前能不能转发，得去命令行看实时状态（比如没插网线的口在网桥里会处于 `disabled` 状态）。

### 网桥 MAC、老化时间和其他高级选项

在 LuCI 的网桥配置弹窗里，往下翻还能看到一堆高级选项（老化时间、STP、VLAN 过滤、IGMP 侦听、MTU 等）。
首先，`br-lan` 作为一个虚拟网卡，它自己也有一个 MAC 地址（默认通常继承自第一个有线成员口，也可以手动指定）。这个 MAC 只有在「数据包是发给 OpenWrt 路由器本机（比如访问 `192.168.10.1`）」时才派上用场；而当 A 和 B 之间通过网桥二层互访时，帧头里写的是 A 和 B 的 MAC，不会改成 `br-lan` 的 MAC。

弹窗里的其他几个开关，可以用下面这张表快速理清它们到底管什么、不管什么：

| 配置项 | 真正控制的是什么 | 别跟什么概念搞混 |
| --- | --- | --- |
| **老化时间**（`ageing_time`） | 网桥动态 FDB 表项多久不刷新就过期清理 | 内核 ARP 缓存过期时间、DHCP 租期时间 |
| **STP（生成树协议）** | 在二层存在冗余网线环路时，自动阻塞多余端口防环 | 三层路由表的多路径选路 |
| **VLAN 过滤** | 在同一个网桥内部按 VLAN ID 隔离二层广播域和转发表 | 仅仅在同一个接口上绑两个不同网段的 IP |
| **IGMP 侦听**（Snooping） | 旁听 IPv4 组播加群报文，让组播帧只往有订阅者的端口发 | 控制普通广播帧（`ff:ff:ff:ff:ff:ff`）或未知单播的泛洪 |
| **MTU** | 该设备允许通过的最大三层包字节数（默认 1500） | FDB 表能存多少条 MAC、或者 TCP 滑动窗口大小 |

:::warning[千万别拿一根网线把两个 LAN 口直接连起来]
有些朋友想在真机上测试「泛洪」，会随手拿一根网线一头插 `lan1`、一头插 `lan2`。
在默认没开 STP（生成树协议）的家用路由器上，这么干会瞬间制造出一个**二层死循环（广播风暴）**：因为以太网帧头里没有 IP 层那种每过一跳减一的 `TTL` 字段，只要网里出现一个广播帧或未知单播帧，就会在 `lan1` 和 `lan2` 之间无限复制、相互倒灌，几秒钟内就能把交换芯片和 CPU 彻底跑死。想安全地做二层转发实验，用本文最后那一节的 Linux 虚拟网络（`netns` + `veth`）最稳妥。
:::

## 配置怎样变成内核里的网桥和端口

上一篇我们跟过了 `proto 'static'` 是怎么把 IP 地址写进内核的。那 `option type 'bridge'` 又是怎么让 `netifd` 在内核里建出 `br-lan`、再把各个端口塞进去的呢？

打开 `netifd` 的 `bridge.c`，核心逻辑就串在这四个函数里：

| 函数入口 | 干什么活 |
| --- | --- |
| `bridge_create()` | 在 `netifd` 内存里创建网桥设备对象，挂好网桥专属的回调操作函数 |
| `bridge_reload()` / `bridge_apply_settings()` | 从 UCI 配置里读出成员端口列表，以及 STP、老化时间、VLAN 等参数 |
| `bridge_enable_interface()` | 调底层系统接口，在 Linux 内核里真正创建出 `br-lan` 网桥设备 |
| `bridge_enable_member()` | 认领（claim）某个成员网络设备（如 `lan1`），把它塞进内核网桥里 |

为什么 `netifd` 要把「建桥」和「加成员」拆成异步的事件驱动逻辑，而不是写成一个从头跑到尾的简单脚本？
因为开机启动时，各个硬件端口（尤其是需要等 `hostapd` 初始化完才冒出来的无线 AP 接口 `phy0-ap0`）并不是同一毫秒准备好的。`netifd` 必须能处理「网桥建好了但某个成员口还没出现」、「等无线口一注册出来就立刻认领并拉进网桥」、「已有网桥改配置时只做增量更新」这些动态情况。

再往下看 `system-linux.c` 里跟 Linux 内核打交道的两步操作（很有意思的是，这两步用的内核接口还不一样）：[^netifd-system]
1. **创建网桥（`system_bridge_addbr()`）**：走的是现代的 **Netlink（`RTM_NEWLINK`）** 消息，指定设备类型为 `"bridge"`，并把配置里的 `ageing_time`（转换成内核用的 `clock_t` 滴答数）等桥属性一并传过去。
2. **把端口塞进网桥（`system_bridge_addif()`）**：走的是传统的 **`ioctl(SIOCBRADDIF)`** 接口，把成员口的 `ifindex` 交给网桥。

当内核收到 `SIOCBRADDIF` 请求后，就会跳进内核 `net/bridge/br_if.c` 的 `br_add_if()` 函数：在内核里分配一个 `struct net_bridge_port` 结构体代表这个桥端口，把它跟成员网卡的 `struct net_device` 绑在一起，最后调用 `netdev_rx_handler_register()` 在这张成员网卡上挂一个收包钩子——`br_handle_frame`。[^bridge-members]

从这一刻起，只要 `lan1` 收到以太网帧，内核通用收包路径就会自动触发这个钩子，把 `skb` 拐进网桥的处理流程里，再也不需要用户态的 LuCI 或 `netifd` 插手了。

## 沿着一帧读 Linux 网桥源码

既然钩子已经挂上了，我们就顺着内核 `net/bridge/` 的源码，亲眼看看一个帧在软件网桥里是怎么走完「收包 → 学习 → 查表 → 转发 / 上交本机」全过程的。（注：如果两个有线口之间的流量已经被硬件交换芯片直接转走了，就不会走完下面这套 CPU 软件路径。）

先认识一下源码里的三个核心结构体，它们跟前面讲的概念是一一对应的：
- `struct net_bridge`：代表整个网桥（比如 `br-lan`）；
- `struct net_bridge_port`：代表挂在网桥下的某个成员端口（比如 `lan1`），里面指着底层网卡的 `struct net_device`；
- `struct net_bridge_fdb_entry`：代表 FDB 转发表里的一行记录，里面的 `key` 存着 `(MAC, VLAN)`，`dst` 指针指向目标 `net_bridge_port`，`flags` 标记它是本机地址（`BR_FDB_LOCAL`）还是静态项，还有前面提过的 `updated` 和 `used` 时间戳。

整条软件收发路径画出来就是这样：

![Linux 软件网桥接收、学习、查表、本机交付与出口发送的关键路径](./images/openwrt/ethernet-bridge/bridge-kernel-path.svg)

### 第一站：`br_handle_frame()` 入口安检

当成员口收到一个帧，首先进入 `br_input.c` 的 `br_handle_frame()`：
1. **检查源 MAC**：拿到以太网头，先用 `is_valid_ether_addr()` 检查源 MAC 是不是合法的单播地址；要是发现源 MAC 是全零或者组播/广播地址，直接丢弃。
2. **挑出特殊控制帧**：看看目的 MAC 是不是 `01:80:c2:00:00:0x` 这一段 IEEE 保留的链路本地组播地址（比如 STP 生成树协议用的 BPDU 帧、LLDP 帧等）。这类帧控制的是当前这一段链路或网桥自身，有专门的处理分支，不能按普通数据包随便泛洪出去。
3. **检查端口状态与钩子**：如果端口允许收包，经过桥接的 `NF_BR_PRE_ROUTING` 钩子后，就正式交棒给下一站 `br_handle_frame_finish()`。[^bridge-input]

这里顺便区分源码里名字很像的两个东西：端口标志里的 `BR_LEARNING` 是一个功能开关，决定「这个口到底开不开 MAC 学习」；而端口状态 `BR_STATE_LEARNING` 是 STP 生成树状态机里的一个过渡阶段——处于这个阶段时，端口**只学习源 MAC、但暂时还不转发普通数据帧**，直到切进 `BR_STATE_FORWARDING` 状态才正式放行流量。

### 第二站：`br_handle_frame_finish()` 先学习，再查表分流

进了 `br_handle_frame_finish()` 并通过入口 VLAN 检查后，网桥最核心的「看源 MAC 学习、看目的 MAC 查表」就在这里发生。
把里面的主干逻辑剥掉组播细节和错误处理，翻译成中文伪代码，结构非常清晰：

```text title="br_handle_frame_finish() 核心分支（伪代码）" frame="code"
1. 检查入口端口和 VLAN 是否放行该帧

2. 如果该端口开启了学习功能（BR_LEARNING）：
       调用 br_fdb_update()，在 FDB 里记录或刷新：FDB[源 MAC, VLAN] = 入口端口

3. 如果该端口当前还处于 LEARNING 过渡状态（尚未进入 FORWARDING）：
       到此为止，丢弃该帧（只学习，不转发）

4. 查看目的 MAC 的类型：
   ├─ 如果是单播地址：
   │      去 FDB 里查 dst = FDB[目的 MAC, VLAN]
   │      ├─ 命中本机项（带 BR_FDB_LOCAL 标志） → 调用 br_pass_frame_up() 上交本机协议栈
   │      ├─ 命中普通远端端口                   → 调用 br_forward() 往目标端口转发
   │      └─ 没查到（dst 为空，即未知单播）     → 调用 br_flood() 向其他合格端口泛洪
   │
   └─ 如果是广播地址（ff:ff:ff:ff:ff:ff）：
          既标记需要泛洪给其他端口（br_flood），也安排交一份给本机协议栈（br_pass_frame_up）
```

注意看单播命中 `BR_FDB_LOCAL`（比如目的 MAC 就是 `br-lan` 自己的 MAC）时的动作：`br_pass_frame_up()` 会做一件关键的事——**把 `skb->dev`（报文所属的接收网卡）从原来的物理成员口（如 `lan1`）改写成网桥设备 `br-lan`**，然后再重新送回内核通用收包路径。
这就是为什么上层 IP 协议栈看到的数据包全都是从 `br-lan` 进来的，也是为什么我们的局域网 IP（`192.168.10.1`）要配在 `br-lan` 上，而不是配在 `lan1` 上！
（当然，交给 `br-lan` 进入 IP 层之后，还得由 IP 层看目的 IP 是 `192.168.10.1` 还是外网地址，再决定是交给本机 `uhttpd` 还是走 `ip_forward()` 路由出去。）

### 第三站：`br_forward()` 与 `br_flood()` 出口放行检查

假如在上面第二步里查到了目标端口（比如 `lan2`），调用了 `br_forward()`，是不是就能闭着眼睛直接发了？
还没完。`br_forward()` 会先调 `should_deliver(p, skb)` 做最后一轮出口资格审查：
- 目标端口是不是就是刚才收包的入口？（如果是，且没开 `BR_HAIRPIN_MODE`，拦下！）
- 目标端口当前是不是处于 `BR_STATE_FORWARDING` 转发状态？
- VLAN 规则和端口隔离（`BR_ISOLATED`）允不允许从这个口出去？

同理，未知单播和广播帧走 `br_flood()` 遍历所有成员端口时，除了挨个跑一遍 `should_deliver()`，还会分别检查端口上的泛洪开关——未知单播看的是 `BR_FLOOD`，广播看的是 `BR_BCAST_FLOOD`，两个开关各管各的。

只有顺利通过了所有检查的帧，才会走 `__br_forward()` → `br_forward_finish()`（过 `NF_BR_FORWARD` 钩子）→ `br_dev_queue_push_xmit()`（过 `NF_BR_POST_ROUTING` 钩子），最后把 `skb->dev` 设为目标出口网卡，调 `dev_queue_xmit()` 真正从网卡驱动发出去。
注意这里改 `skb->dev` 只是告诉内核「接下来让哪个网卡把这份数据发出去」，帧头里的源 MAC 依然保持发送者 A 的地址不变。[^bridge-forward]

## 在 OpenWrt 上先看状态

源码读完了，回到 OpenWrt 终端上，看看平时用哪几条命令直接检查网桥和 FDB 的状态（注：`bridge`、完整版 `ip` 和 `tcpdump` 属于独立软件包，精简固件里如果没预装可以自己用 `opkg` 装上）：

```sh title="查看 br-lan 的运行状态" frame="terminal" showLineNumbers=false
# 查看哪些设备加入了 br-lan，以及各端口的 STP 状态、开关标志
ip -d link show master br-lan
bridge link show master br-lan

# 查看 br-lan 的 FDB 转发表；加 -s 会一并打出 updated/used 秒数统计
bridge -s fdb show br br-lan

# 对照看一眼：这是三层 IPv4 的 ARP 邻居表，跟二层 FDB 不是一回事
ip -4 neigh show dev br-lan

# 这是三层路由表
ip -4 route show
```

如果手头的精简系统没装 `bridge` 命令，也可以先用 `ip -d link` 看端口信息，或者读 `/sys/class/net/br-lan/brif/` 目录看成员列表（不过这俩没法替代 `bridge fdb show` 看完整的 MAC 学习表）。

在读 `bridge -s fdb show br br-lan` 的输出时，你会看到除了局域网里手机、电脑的 MAC 之外，还有很多带特殊标记的行，别把它们全当成连上来的外部客户端：
- **`permanent`**：永久表项，最典型的就是 `br-lan` 和各个成员口自己的本机 MAC（也就是源码里带 `BR_FDB_LOCAL`、收到后直接上交本机的那些地址），它们不会老化过期；
- **`static`**：管理员手动写死的静态转发记录，同样不参与自动老化；
- **`offload`**：表示这条转发记录已经通过 `switchdev` 同步下发给了硬件交换芯片；
- **`extern_learn`**：由外部机制（如硬件或无线驱动）学到并塞进来的记录；
- 至于行尾常见的 **`master`** 和 **`self`**：`master` 表示这条记录归属于软件网桥（`br-lan`）维护，`self` 则表示由成员网卡硬件自身维护。[^bridge-command]

### 为什么抓包时要盯准成员端口，而不是只抓 br-lan？

假设你想在路由器上抓包观察电脑 A（`lan1`）发给电脑 B（`lan2`）的帧，正确的姿势是开两个终端，**分别去抓对应的物理成员口**：

```sh title="在两个成员端口分别抓指定源 MAC 的帧" frame="terminal" showLineNumbers=false
# 在两个终端窗口分别运行（网卡名按自己机器的实际端口替换）
# -e 打印二层以太网帧头（MAC 地址），-n 禁用域名/端口反查以加快显示
tcpdump -eni lan1 'ether src 02:00:00:00:00:0a'
tcpdump -eni lan2 'ether src 02:00:00:00:00:0a'
```

为什么不建议直接抓 `-i br-lan` 呢？原因有两个：
1. **软件路径上，纯二层转发本来就不走 `br-lan` 本机**：前面看源码已经知道了，只有命中 `BR_FDB_LOCAL`（发给本机）或者广播帧，才会调 `br_pass_frame_up()` 把接收设备改成 `br-lan` 往上交；A 发给 B 的已知单播在 `br_forward()` 就直接拐去 `lan2` 了。（虽然后面 `tcpdump -i br-lan` 默认会把网桥设成混杂模式强行拷一份上来，但那本身就已经改变了网桥的默认行为。）
2. **硬件交换芯片可能会直接绕过 CPU**：在像 360T7（内置 MT7531AE 交换芯片）这样的路由器上，Linux 的 `switchdev` 机制会把 `lan1`、`lan2` 之间的二层桥接直接卸载给交换芯片硬件完成。也就是说，A 发给 B 的单播帧在交换芯片内部直接从 1 口跳到了 2 口，压根没往 CPU 的 `eth0` 通道送！这时候你在路由器 CPU 上不管抓 `br-lan` 还是抓 `lan1`，都可能什么也抓不到（或者只抓到最开始的广播和未知单播）。
   注意，这种底层的「二层交换芯片硬件桥接」，跟 LuCI 防火墙页面里那个「流量卸载（Flow Offloading，管三层路由/NAT 快转）」根本不是同一个开关——就算你在网页里关掉了防火墙流量卸载，有线 LAN 口之间的二层流量往往照样由交换芯片直接硬件转发。[^switchdev]

所以排查二层问题时，如果在路由器上没抓到包，别急着下结论说「包没发出来」或「网桥坏了」，最好同时去发送端 A 和接收端 B 自己的网卡上看一眼收发记录。

## 动手实验：用三个虚拟端口亲眼看一遍学习与泛洪

既然真机上有交换芯片硬件卸载，平时又混杂着大量的 ARP、IPv6 邻居发现（NDP）、mDNS 广播包，很难干净地抓出「第一帧未知单播泛洪、第二帧回包学习、第三帧精准单播」的完整过程。
最痛快的办法，就是在支持 `network namespace`、`veth` 和 `bridge` 的 Linux 机器（比如电脑上的 WSL 或虚拟机，或者装齐了工具的 OpenWrt）里，**搭一个完全不配 IP 地址、纯二层的最小虚拟交换网**。

我们建四个独立的网络命名空间：让 `ow2-sw` 充当中间的网桥交换机，`ow2-a`、`ow2-b`、`ow2-c` 充当三台终端；网桥上的三个端口起名叫 `p1`、`p2`、`p3`（故意跟真机网卡名错开，绝不影响主机现有的网络）。

### 1. 搭好纯二层的虚拟拓扑

下面的命令需要 `root` 权限，并用到 `iproute2`、`python3` 和 `tcpdump`。动手前先跑一眼 `ip netns list`，确认机器上没有同名的 `ow2-*` 命名空间：

```sh title="创建独立的虚拟网桥与三台终端" frame="terminal" showLineNumbers=false
# 先确认没有重名的 netns
ip netns list

for ns in ow2-sw ow2-a ow2-b ow2-c; do
    ip netns add "$ns"
    # 关掉这几个新命名空间里的 IPv6，防止内核一上来自动发 RS/NS 报文把 MAC 提前学了
    ip netns exec "$ns" sysctl -qw net.ipv6.conf.all.disable_ipv6=1
    ip netns exec "$ns" sysctl -qw net.ipv6.conf.default.disable_ipv6=1
    ip -n "$ns" link set lo up
done

# 在 ow2-sw 里建网桥 br-demo，关闭 STP（因为是星型末端拓扑，没有环路，省去等待端口收敛的时间）
ip -n ow2-sw link add br-demo type bridge stp_state 0
ip -n ow2-sw link set br-demo up

# 用三对 veth 虚拟网线，把 a/b/c 三台终端分别连到网桥的 p1/p2/p3 口上
for spec in '1 a 0a' '2 b 0b' '3 c 0c'; do
    set -- $spec
    port="p$1"
    peer="v$1"
    ns="ow2-$2"
    mac="02:00:00:00:00:$3"

    ip -n ow2-sw link add "$port" type veth peer name "$peer"
    ip -n ow2-sw link set "$peer" netns "$ns"
    ip -n "$ns" link set "$peer" name eth0
    ip -n "$ns" link set eth0 address "$mac"
    ip -n "$ns" link set eth0 up
    ip -n ow2-sw link set "$port" master br-demo
    ip -n ow2-sw link set "$port" up
done
```

注意看：我们只给 A、B、C 的 `eth0` 设了 MAC 地址（分别是 `...:0a`、`...:0b`、`...:0c`），**全程没有配任何 IPv4/IPv6 地址**。这样整张网安静得像一根针掉在地上都能听见，不会有任何背景流量干扰我们的观察。

### 2. 写个十几行的 Python 脚本手工发以太网帧

既然没有 IP，我们就写一个极简的 `send-frame.py` 脚本，直接用 Linux 的 `AF_PACKET` 原始套接字往网卡上发裸以太网帧：

```python title="send-frame.py" frame="code" showLineNumbers
import socket
import sys

interface, destination, message = sys.argv[1:]
ethertype = 0x88B5

with socket.socket(
    socket.AF_PACKET, socket.SOCK_RAW, socket.htons(ethertype)
) as sock:
    sock.bind((interface, 0))
    source = sock.getsockname()[4]
    destination = bytes.fromhex(destination.replace(":", ""))
    payload = message.encode("utf-8")
    if len(destination) != 6 or len(payload) > 1500:
        raise ValueError("需要 6 字节目的 MAC，负载不能超过 1500 字节")

    # 14 字节帧头：6 字节目的 MAC + 6 字节源 MAC + 2 字节大端 EtherType
    header = destination + source + ethertype.to_bytes(2, "big")
    # 负载不足 46 字节时补零，凑够 60 字节（不含 FCS 的最小帧长）
    sock.send(header + payload.ljust(46, b"\x00"))
```

代码里的 `0x88B5` 是 IEEE 专门预留给本地实验用的 EtherType（Linux 内核头文件里叫 `ETH_P_802_EX1`），用它的好处是接收端内核不会试图把它当成 IPv4 或 ARP 去解析。脚本把负载补齐到 46 字节，加上 14 字节帧头，发出去正好是 60 字节。[^experimental-type]

现在先打开两个终端窗口，分别在 **终端 B** 和 **旁观者 C** 上挂起 `tcpdump` 抓包：

```sh title="分别在 B 和 C 上监听实验帧" frame="terminal" showLineNumbers=false
# 窗口 1：在 B 上抓包
ip netns exec ow2-b tcpdump -eni eth0 -XX 'ether proto 0x88b5'

# 窗口 2：在 C 上抓包（观察未知单播泛洪时，C 能不能收到发给 B 的帧）
ip netns exec ow2-c tcpdump -eni eth0 -XX 'ether proto 0x88b5'
```

再开第 3 个终端窗口（在保存了 `send-frame.py` 的目录下），按顺序一步步执行下面四条发包命令，每发完一步就看一眼网桥的 FDB 表和 B、C 两个窗口的反应：

```sh title="依次测试：未知单播 → 回包学习 → 已知单播 → 广播" frame="terminal" showLineNumbers=false
# 第 1 步：A 单播发给 B（此时 B 还没发过任何帧，网桥不认识 B）
ip netns exec ow2-a python3 "$PWD/send-frame.py" eth0 02:00:00:00:00:0b first
ip netns exec ow2-sw bridge fdb show br br-demo

# 第 2 步：B 单播回给 A（让网桥从源 MAC 学到 B 在 p2）
ip netns exec ow2-b python3 "$PWD/send-frame.py" eth0 02:00:00:00:00:0a reply
ip netns exec ow2-sw bridge fdb show br br-demo

# 第 3 步：A 再次单播发给 B（此时网桥已经认识 B 了）
ip netns exec ow2-a python3 "$PWD/send-frame.py" eth0 02:00:00:00:00:0b second

# 第 4 步：A 改发二层广播帧（ff:ff:ff:ff:ff:ff）
ip netns exec ow2-a python3 "$PWD/send-frame.py" eth0 ff:ff:ff:ff:ff:ff broadcast
```

跑完这四步，你亲眼看到的抓包结果和 FDB 变化会跟前面的理论丝毫不差（下表只列学到的终端动态项，省去了网桥自己的 `permanent` 本机项）：

| 步骤与动作 | B 和 C 的抓包窗口看到了什么 | 网桥 `br-demo` 的动态 FDB 记录 |
| --- | --- | --- |
| **1. A 首次单播给 B**（`first`） | **B 和 C 都收到了！**（因为还不认识 B，触发了未知单播泛洪） | 只学到了 `A (0a) → p1` |
| **2. B 单播回给 A**（`reply`） | 帧直接送去了 A，**C 窗口毫无动静**（因为第 1 步已经学到了 A） | 新增 `B (0b) → p2`（现在 A、B 都在表里了） |
| **3. A 再次单播给 B**（`second`） | **只有 B 收到，C 窗口毫无动静！**（查表命中 `p2`，精准转发） | 依然保留 `A → p1`、`B → p2` |
| **4. A 发送广播**（`broadcast`） | **B 和 C 都收到了！**（广播帧本来就要发给所有端口） | 依然是 `A → p1`、`B → p2` |

仔细看第 1 步 C 抓到的那个 `first` 帧：它的目的 MAC 明明白白写着 `02:00:00:00:00:0b`（B 的地址），并没有变成 `ff:ff:ff:ff:ff:ff`。这直观印证了「未知单播泛洪不会篡改目的 MAC」。

最后我们再做一个小验证：**人为把网桥脑子里关于 B 的记忆抹掉**，看看会发生什么：

```sh title="手动删掉 B 的 FDB 记录，再让 A 给 B 发一次单播" frame="terminal" showLineNumbers=false
ip netns exec ow2-sw bridge fdb del 02:00:00:00:00:0b dev p2 master
ip netns exec ow2-a python3 "$PWD/send-frame.py" eth0 02:00:00:00:00:0b unknown-again
```

敲完你会发现：B 和 C 的窗口又同时跳出了 `unknown-again` 这个帧，而且网桥的 FDB 里依然只有 A、没有 B！
这一下子同时证明了两件事：
1. 就算 B 的 FDB 记录老化消失了，只要网桥开着未知单播泛洪，A 发给 B 的帧照样能靠泛洪送达，不会直接丢包断网；
2. 哪怕 A 刚刚又给 B 发了一帧，只要 B 自己不开口回包，网桥就永远学不到 B 在哪（再次印证「只学源 MAC，不学目的 MAC」）。

实验做完，关掉 `tcpdump`，用下面这条命令把四个临时命名空间清理干净，系统就恢复原样了：

```sh title="清理实验用的虚拟网络命名空间" frame="terminal" showLineNumbers=false
for ns in ow2-a ow2-b ow2-c ow2-sw; do
    ip netns del "$ns"
done
```

## 回到 br-lan，做一次收尾判断

现在回到你的 OpenWrt 路由器上。假设电脑 A 从 `lan1` 发来一帧，目的 MAC 写着电脑 B，而 `br-lan` 的 FDB 里已经有 `B → lan2`。对下面这几个问题，现在应该能脱口而出了：

| 问题 | 结论与原因 |
| --- | --- |
| 网桥转发这一帧之前，必须先知道 B 的 IP 地址吗？ | **不需要**。二层桥接只看以太网帧头的目的 MAC 查 FDB，完全不关心里面装的是什么 IP。 |
| 帧从 `lan2` 出去时，源 MAC 会被改成 `br-lan` 的 MAC 吗？ | **不会**。透明网桥转发时原样保留发送者 A 的源 MAC（只有跨网段走三层路由转发时才会改源/目的 MAC）。 |
| 只要 FDB 里查到了 `B → lan2`，就百分百会从 `lan2` 发出去吗？ | **不一定**。还得过 `should_deliver()` 和桥接钩子这关，检查端口是不是 `FORWARDING` 状态、VLAN 放不放行、有没有开端口隔离或过滤规则。 |
| 如果 B 很久没发包，FDB 里的记录过期被清了，A 发给 B 的帧会丢吗？ | **不会丢**。在默认允许未知单播泛洪的网络里，这一帧会泛洪到所有合格端口，B 照样能收到。 |
| 在 OpenWrt 上跑 `ip neigh` 查不到 B，能说明网桥坏了吗？ | **不能**。`ip neigh` 看的是路由器本机的三层 ARP 邻居表；A 和 B 之间纯二层互访根本不经过路由器三层协议栈，邻居表里没有 B 再正常不过了。 |

到这里，二层网桥的故事就讲清楚了：`br-lan` 靠着源 MAC 学习和目的 MAC 查表，把以太网帧准确送到了目标端口。
但还有一个问题没回答：**发包端 A 一开始是怎么知道「目的 MAC 该填 B 自己的 MAC，还是填网关 `192.168.10.1` 的 MAC」的？**
要回答这个问题，就得往上走一层，先看懂 IPv4 地址、子网掩码怎么判断「目标跟我在不在同一个网段」，再看路由表和 ARP 协议是怎么打配合的——这就是我们下一篇要拆解的内容。

[^ether-header]: Linux 的 [`if_ether.h`](https://github.com/gregkh/linux/blob/v5.15.167/include/uapi/linux/if_ether.h)，包括基本长度常量、EtherType 与 `struct ethhdr`；以太网同步及帧格式另见 [IEEE 802.3 资料入口](https://www.ieee802.org/3/)。
[^type-length]: IEEE Registration Authority 的 [EtherType 说明](https://standards.ieee.org/products-programs/regauth/ethertype/)，区分长度字段与 EtherType 范围。
[^ip-over-ethernet]: [RFC 894：IP over Ethernet](https://www.rfc-editor.org/rfc/rfc894.html#page-1)，说明 IPv4 的以太网类型和最小负载填充；填充不计入 IP 总长度。
[^mac-address]: IEEE RA 的 [EUI、OUI 与 CID 使用指南](https://standards.ieee.org/wp-content/uploads/import/documents/tutorials/eui.pdf)，说明首字节 I/G、U/L 位和地址管理方式。
[^fdb-impl]: Linux 的 [`br_fdb.c`](https://github.com/gregkh/linux/blob/v5.15.167/net/bridge/br_fdb.c)，关注 `br_fdb_update()`、`has_expired()` 与 `br_fdb_find_rcu()`。
[^bridge-forward]: Linux 的 [`br_forward.c`](https://github.com/gregkh/linux/blob/v5.15.167/net/bridge/br_forward.c)，关注 `should_deliver()`、`br_forward()`、`br_flood()` 与出口钩子。
[^bridge-structures]: Linux 的 [`br_private.h`](https://github.com/gregkh/linux/blob/v5.15.167/net/bridge/br_private.h) 中的 FDB 键与表项；[网桥文档](https://docs.kernel.org/networking/bridge.html)说明 VLAN、端口状态等接口。
[^netifd-bridge]: netifd 的 [`bridge.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/bridge.c)，包括桥参数解析、设备建立与成员启用逻辑。
[^netifd-system]: netifd 的 [`system-linux.c`](https://github.com/openwrt/netifd/blob/c18cc79d50002ab8529c21184aceb016c61ac61c/system-linux.c)，关注 `system_bridge_addbr()`、`system_bridge_addif()` 与计时单位转换。
[^bridge-members]: Linux 的 [`br_if.c`](https://github.com/gregkh/linux/blob/v5.15.167/net/bridge/br_if.c) 与 [`br_input.c`](https://github.com/gregkh/linux/blob/v5.15.167/net/bridge/br_input.c)，分别提供端口加入和接收处理器选择逻辑。
[^bridge-input]: Linux 的 [`br_input.c`](https://github.com/gregkh/linux/blob/v5.15.167/net/bridge/br_input.c)，关注 `br_handle_frame()`、`br_handle_frame_finish()` 与 `br_pass_frame_up()`。
[^bridge-command]: iproute2 的 [`bridge(8)` 手册源码](https://git.kernel.org/pub/scm/network/iproute2/iproute2.git/tree/man/man8/bridge.8)，包括端口开关、FDB 查询及标志的含义。
[^switchdev]: Linux 的 [switchdev 文档](https://www.kernel.org/doc/html/v5.15/networking/switchdev.html)，说明硬件学习、FDB 同步、老化与防止重复泛洪的处理。
[^experimental-type]: Linux 的 [`if_ether.h`](https://github.com/gregkh/linux/blob/v5.15.167/include/uapi/linux/if_ether.h) 将 `0x88B5` 定义为本地实验类型 `ETH_P_802_EX1`；[`packet(7)` 手册](https://www.kernel.org/doc/man-pages/online/pages/man7/packet.7.html)说明 `AF_PACKET` 的原始帧收发。
