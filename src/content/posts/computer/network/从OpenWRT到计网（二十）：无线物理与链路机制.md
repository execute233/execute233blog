---
title: "从OpenWRT到计网（二十）：无线物理与链路机制"
published: 2026-12-07
section: learning
description: "从 OpenWrt 的信道、带宽、WMM 和 DTIM 设置出发，看一条 802.11 数据帧怎样争用信道、收到确认，以及客户端休眠时数据去哪了。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, Wi-Fi, "802.11", WMM, DTIM]
category: "计算机网络"
draft: false
lang: "zh-CN"
series:
  id: "openwrt-network"
  order: 20
  title: "无线物理与链路机制"
---

## 选了信道 36，为什么还会看到 5210 MHz

频段决定无线电工作在哪片频谱，常见有 2.4 GHz、5 GHz、6 GHz；信道号得配着频段看，而信道宽度决定了每次发包能一口吞多宽的频谱。打个比方，在 5 GHz 下把信道 36 设为主 20 MHz、宽度选成 `VHT80`，这 80 MHz 就会把 36、40、44、48 四个子信道并在一起。主信道的中心频率是 5180 MHz，整块 80 MHz 的中心则落在 5210 MHz，所以用 `iw dev` 会同时看到 `channel 36 (5180 MHz)`、`width: 80 MHz` 和 `center1: 5210 MHz`。下图标出的频率都是各子信道的中心。[^ieee] [^ow-gen] [^iw]

![信道 36 是主 20 MHz，36 至 48 组成中心为 5210 MHz 的 80 MHz 信道](./images/openwrt/wifi-link/wifi-channel.svg)

信道拉宽以后能塞下更多子载波，速率自然往上涨，但也更容易撞上旁边设备的干扰；真遇到次级信道正忙，支持动态带宽的设备也会临时退回更窄的宽度去发，所以配置里写着 80 MHz，并不等于每一帧都用满 80 MHz。另外能选哪些信道、功率能开多大，还卡在硬件能力和地区法规里——像开了 DFS 的信道，雷达一出现就得让路切换；路由器单方面把发射功率拉满，也帮不上手机回传那一程。[^ieee] [^cfg] [^luci] [^ow-schema]

### 433.3 Mbit/s 是怎么算出来的

OFDM 把要发的数据拆到一组互不打架的正交子载波上，一次送出一个“符号”。这些子载波里有的专门传数据，有的充当导频帮忙校准，两头还得留出保护频带。至于每条数据子载波在一个符号里能装下几个 bits，看的是调制方式；纠错编码会占掉一部分冗余，所以还要乘上编码率。常说的 MCS 就是一张组合表的索引，查出对应哪套调制和编码（查表前要先看清设备跑在 HT、VHT 还是 HE 模式）。空间流数（NSS）说的则是同一时刻、同一片频谱里并行发几路独立数据，别拿它直接画等号去数路由器壳外面长了几根天线。[^ieee] [^mac]

![80 MHz 的 VHT MCS 9 单空间流，用 234 条数据子载波、256-QAM 和 5/6 编码率算出 433.3 Mbit/s](./images/openwrt/wifi-link/wifi-phy-rate.svg)

拿 VHT、80 MHz、MCS 9、单空间流算一遍就清楚了：`234 × 8 × 5/6 = 1560 bits`。用短保护间隔的话，每个符号占 `3.6 μs`，算出来就是 `1560 / 3.6 ≈ 433.3 Mbit/s`；换回长保护间隔（`4 μs`），数字降到 `390 Mbit/s`。这算的是物理层纯发数据符号的理论极速。真传起文件来，前导码、退避等信道、MAC 帧头、ACK、重传，外加 TCP 和应用层自己的开销全都要啃掉空口时间，系统里挂着 `433.3 Mbit/s` 的协商速率，下载速度是不可能跑到这个数的。[^ieee] [^vht] [^cfg]

```python title="按符号时长计算 VHT 物理层速率" frame="code"
def vht_rate_mbps(data_tones, bits_per_tone, coding_rate, streams, symbol_us):
    # 1 bit/μs 等于 1 Mbit/s；这里不计前导码和信道等待。
    return data_tones * bits_per_tone * coding_rate * streams / symbol_us

print(round(vht_rate_mbps(234, 8, 5 / 6, 1, 3.6), 1))  # 433.3
print(round(vht_rate_mbps(234, 8, 5 / 6, 1, 4), 1))    # 390.0
```

## 无线帧为什么能有三个地址

先把“连上 Wi-Fi”和“开始传数据”拆开看。AP 定期广播 Beacon，宣告网络和自身能力；客户端可以蹲在信道上被动听，也可以在允许主动扫描的信道里发 Probe Request 主动打听。挑中目标后，双方还要过一遍认证（Authentication）和关联（Association）管理帧，关联成功才算正式加入了这个 BSS。不过关联上了，在加密网络里还不代表普通业务帧就能通行，密钥和授权要留到下一篇细讲。[^ieee]

| 帧类别 | 常见例子 | 解决的问题 |
| --- | --- | --- |
| 管理帧 | Beacon、Probe、Authentication、Association | 找到 BSS、通告能力、建立和维护无线关系。 |
| 控制帧 | RTS、CTS、ACK、Block Ack | 协调什么时候发，以及哪些帧已收到。 |
| 数据帧 | Data、QoS Data、Null / QoS Null | 承载业务数据，或用无数据载荷的帧传递链路状态。 |

拿[以太网和网桥篇](/posts/computer/network/从openwrt到计网二以太网mac与网桥/)的场景打个比方：有线电脑 H 给手机 S 发包，AP 从网桥收到后转到无线口。这一跳无线帧的发送者虽然是 AP，但源头其实是 H，两个地址都得记在帧里。于是帧头的 `To DS` 和 `From DS` 两位用来标明数据相对于分布系统（Distribution System，DS）的方向，顺带告诉接收方该怎么解读那几个地址栏。DS 虽然常接到有线网上，但本身是个逻辑概念，不一定专指网线。[^ieee] [^mac-h]

![有线主机 H 发给无线站点 S，AP 写入无线接收地址、AP 的发送地址和原始源地址](./images/openwrt/wifi-link/wifi-addresses.svg)

| 基础设施 BSS 的数据方向 | To DS / From DS | Addr 1 | Addr 2 | Addr 3 |
| --- | --- | --- | --- | --- |
| 站点 S 发给有线主机 H | `1 / 0` | AP 的 BSSID，RA | S，TA 与 SA | H，DA |
| AP 把 H 的数据发给 S | `0 / 1` | S，RA 与 DA | AP 的 BSSID，TA | H，SA |

RA 和 TA 是无线这一跳的收发双方，DA 和 SA 则是头尾两端的最终目的和源头。当 `To DS` 和 `From DS` 同时为 `1`（比如无线中继场景），帧里还会多出第四个地址，把这一跳收发和原始头尾写得明明白白。常见的三地址数据帧基础 MAC 头占 `24 bytes`，加上 QoS、第四个地址等字段后会变长。至于普通 ACK 这种控制帧本身更精简，往往只塞一个接收地址就行。[^ieee] [^mac-h]

## 别人发的时候，倒数先停住

Wi-Fi 抢信道靠的是 CSMA/CA。发帧之前，设备一边靠物理载波侦听看空口里有没有能量信号，一边看虚拟的 NAV——NAV 会根据刚才偷听到的别人帧里的时长字段，记下空口还要被占用多久。以最基础的 DCF 来说：设备等到空口彻底空闲并熬过一个 DIFS，再从随机退避值开始倒数。要是倒数从 `3` 掉到 `2` 时被别人抢先开口，它会先把 `2` 冻结存好，等这波吵完了、再空出一个 DIFS，才接着从 `2` 往下数到 `0` 发送。[^ieee] [^hostap]

![介质忙时退避冻结，恢复空闲后继续倒数；普通单播数据后，对端等 SIFS 回 ACK](./images/openwrt/wifi-link/wifi-backoff.svg)

常规单播数据发出去之后，接收方只要等一个比 DIFS 更短的 SIFS 就立马回 ACK，刚好插在新一轮抢信道之前把回执送掉。发端要是等不到 ACK 就会重试，同时通常把随机退避的窗口翻倍放大；不过没等到 ACK 也不代表包一定没送到——完全可能是对方收到了也回了 ACK，只是回程那个 ACK 撞丢了。重发帧会带上 `Retry` 标记，接收端配合发送地址、序号、分片号和 QoS 的 TID 就能把重复包挑出去。记住，无线 ACK 只保这一跳空口送达，不代表对端 TCP 或程序已经收下。[^ieee] [^mac-h] [^mac-rx]

### RTS/CTS 能缓解什么

想想两台电脑都能听见路由器，彼此却隔着墙听不见的情况：两边各自听空口都以为没人说话，同时向路由器发包就撞在了一起，这就是隐藏节点。开着保护机制时，发送端先发短小的 RTS，路由器回一帧广播性质的 CTS，然后才发正经数据。其他能听见路由器的设备收到 CTS，哪怕没听见最初的 RTS，也会乖乖记下时长让出空口。不过 RTS/CTS 自己也消耗空口时间，解决不了所有冲突，具体几时生效要看设备和驱动。这个阈值留着排查特定干扰问题就行，别一看见重试计数上升就急着把它调低。[^ieee] [^ow-schema] [^ow-driver]

### 让一批数据一起上空口

如果每次抢到一次发送机会只送一个小包，大量空口都白白耗在退避和帧头上。A-MSDU 把多份上层载荷捆进同一个大 MPDU，整捆共用一次确认；A-MPDU 则是把多个自带边界和 FCS 校验的 MPDU 串在一次物理层发射里送出去，配合 Block Ack 用一张位图告诉发端哪几个小帧没收到，缺哪个补发哪个。帧聚合、无线分片和 TCP 分段工作在完全不同的层级，拧其中一个的阈值顶替不了另外两个。[^ieee] [^mac]

## WMM 让不同类型的帧分开排队

![语音、视频、尽力而为和后台四个访问类别各自使用竞争参数，最终争用同一无线介质](./images/openwrt/wifi-link/wifi-edca.svg)

WMM 把无线流量切进四个优先级队列：语音 `AC_VO`、视频 `AC_VI`、尽力而为 `AC_BE` 和后台 `AC_BK`。EDCA 给这四个队列配了不同的抢信道参数：**AIFS** 决定开始倒数前得干等几拍，**CWmin / CWmax** 划出随机退避窗口的大小，**TXOP** 则是抢到一次信道后能连续发多久的上限——`TXOP` 为 0 一样能发帧，只是抢到一次就发这一把，不给连续占用的窗口期。说到底，WMM 是让高优先级队列更容易抢先发，不是给它保底带宽或固定延迟。[^ieee] [^hostap] [^mac]

比如 hostapd 默认示例里，语音队列的 AIFSN 是 `2`、`ECWmin` 是 `2`，尽力而为则是 `3` 和 `4`。按 `CWmin = 2^ECWmin − 1` 来算，两边分别在 `0..3` 和 `0..15` 里抽签退避。语音确实更快出手，但照样得和别人抢空口。同一台设备里面万一两个队列凑巧同时数到 0，高优先级先上，低优先级老实重新抽签退避。LuCI 里的 WMM 开关只管无线这一跳的队列，代替不了 WAN 口的 SQM；另外千万别随手把 WMM 关掉，很多客户端一旦发现 AP 没开 WMM，会直接掉回很慢的旧无线速率模式。[^hostap] [^ieee] [^mac] [^luci]

## Beacon、TIM、DTIM 各说一件事

AP 会定期广播 Beacon 管理帧，报出 BSSID、自身支持的能力和时间信息。Beacon 周期以 TU 为单位，`1 TU = 1024 μs`，常配的 `100 TU` 折算下来就是 `102.4 ms`。真到点该发时，如果空口正好有人在占着，这一帧 Beacon 也会顺延一点再发。为了省电，客户端不用每时每刻竖着耳朵听空口；AP 会帮休眠中的客户端暂存下行包，并在 Beacon 里的 TIM 位图上按关联 ID（AID）点名，等客户端按规律醒来看到自己上榜了再去取。[^ieee] [^hostap] [^mac]

![DTIM Period 为 3 时，计数从 2 到 0；计数为 0 的 Beacon 若告知有待发组播，AP 随后争用信道发送](./images/openwrt/wifi-link/wifi-dtim.svg)

DTIM 专门管广播和组播怎么唤醒接收：`DTIM Count = 0` 的那一帧 Beacon 就是 DTIM Beacon，`DTIM Period` 则定了隔几个 Beacon 来一次 DTIM。要是有缓存的广播或组播要发，AP 会在 DTIM Beacon 里标明，紧跟着抢到信道就把它们送出去。比如配成 `beacon_int=100`、`dtim_period=3`，相邻两次 DTIM 间隔约 `307.2 ms`，抓包就能依次看到 Count 走到 `2、1、0`。当然这不代表单播全得憋够 `307.2 ms`，也不是卡着表准点必达——客户端几时醒、空口挤不挤、开没开组播转单播都会改写结果。[^ieee] [^hostap] [^mac] [^ow-ap]

## 在 OpenWrt 上，从配置对到实际状态

LuCI 的「网络 → 无线 → 编辑」把射频硬件和无线接口设在了两块不同区域。一块无线网卡上能挂好几个 SSID（BSS），所以信道、带宽归硬件管，DTIM 归各个接口管，对象不一样。下面把界面字段、UCI 选项和核对方向对一下：[^luci] [^ow-schema]

| 设置 | 常见 UCI 位置 | 排查时怎么看 |
| --- | --- | --- |
| 频段、信道、宽度 | `wifi-device`：`band`、`channel`、`htmode` | 先拿 `iw phy` 看硬件支持啥，再用 `iw dev` 核对现在跑的主信道、宽度和中心频率。 |
| 国家代码、最大功率 | `wifi-device`：`country`、`txpower` | 对照 `iw reg get` 和当前状态看，填得再大也破不了地区法规和硬件天花板。 |
| 兼容速率 | `wifi-device`：`legacy_rates` 等 | 关系到旧设备能不能连上；只要有一帧用低速率发，就会把空口拖住好半天。 |
| RTS/CTS 阈值 | `wifi-device`：LuCI 的 `rts` | 查驱动到底采没采纳，空口抓包里是不是真出现了 RTS/CTS。 |
| WMM | `wifi-iface`：LuCI 的 `wmm` | 决定这个 BSS 宣不宣布支持 QoS，对照客户端连上后的实际模式看。 |
| Beacon、DTIM | `wifi-device`：`beacon_int`；`wifi-iface`：`dtim_period` | 前者单位是 TU，后者按 Beacon 次数算；抓 Beacon 帧里固定字段和 TIM 就能对上。 |

### 配置和数据走的不是一条路

![LuCI 和 UCI 的配置经 hostapd 与 nl80211 交给内核；普通数据经无线设备、mac80211 和驱动发出](./images/openwrt/wifi-link/wifi-stack.svg)

顺着 OpenWrt 常见的 mac80211 路径往下摸，设备里的 `htmode`、`channel`、`beacon_int` 和接口下的 `dtim_period` 都会写进生成出来的 hostapd 配置；`txpower`、`rts` 之类射频参数还会由配置脚本调用 `iw` 下发。随后 hostapd 通过 `nl80211` 和内核的 `cfg80211` 把 AP 规则交给驱动。普通数据可不会一帧帧穿过 hostapd：发包时网桥或路由把帧交给无线网卡，穿过内核 mac80211 的 `ieee80211_subif_start_xmit()` 等入口进到驱动；收包则能从 `ieee80211_rx_napi()` 往回找。不过遇到 FullMAC 芯片或带硬件加速路径的方案，队列调度、速率选择甚至部分收发都可能卸载到网卡固件里，未必完整经过 mac80211。[^ow-gen] [^ow-ap] [^ow-driver] [^hostap-nl] [^cfg] [^mac-tx] [^mac-rx]

### 先对照站点统计，再去空口找原因

先在 OpenWrt 上跑下面几条 `iw` 命令拉现场数据，把 `phy0` 和 `wlan0` 换成 `iw dev` 实际列出的名字就行。注意 `tx bitrate` 和 `rx bitrate` 是站在这台设备视角看的方向，所以在 AP 上看到的 `tx` 指下行速度，而且这只是驱动上报的当前链路速率，别拿它当平均吞吐。看 `tx retries` 和 `tx failed` 时，最好在测速前后各记一次求增量，比盯着累计值靠谱。具体吐出哪些字段取决于驱动，比如 mt7915 就在 `sta_statistics` 里填进重试与失败计数，经 nl80211 交上来。[^iw] [^cfg] [^nl] [^mt76]

```bash title="查看信道、能力与站点统计"
iw dev
iw phy phy0 info
iw dev wlan0 station dump   # 从 AP 视角看各站点的收发方向
iw dev wlan0 survey dump    # 驱动上报了信道负载才有数据
```

真要测吞吐，让手机或笔记本对着同一网段里的有线主机跑 `iperf3`（正测一次，加 `-R` 反测一次），记下摆位和信道条件。每轮测完都对照前后两次 `station dump`：吞吐掉下去、重试数往上蹿，确实说明链路层在使劲重发，但单靠计数还分不清是同频干扰、隐藏节点还是信号弱了；顺便也瞄一眼有线端协商速率，别让百兆网线替 Wi-Fi 背锅。[^iperf] [^iw] [^cfg]

想直接看到空口 ACK、Retry 或 TIM，得上监控模式抓包；如果在 AP 的有线网桥口抓，只能看见转成了以太网的流量，ACK 和 Beacon 早就被脱掉了。即使开了监控口，抓包机站位不对也可能漏听一端。拿 Wireshark 的两个公开样本对一下，就能明白抓包里该看哪儿：[^iw] [^radiotap] [^captures]

| 公开抓包 | 能从帧里核对的内容 |
| --- | --- |
| `Network_Join_Nokia_Mobile.pcap` | 第 229 帧是 ACK；第 723、724 帧收发地址和 Sequence Control（序号 `440`、分片号 `0`）一模一样，第 724 帧亮起了 `Retry` 标志。 |
| `wpa-Induction.pcap` | 第 1、2 帧是同一 BSS 的 Beacon，间隔字段都是 `100 TU`，TIM 的 Count 为 `0`、Period 为 `1`；第 2 帧的 Bitmap Control 最低位为 `1`，说明有组播等着发。 |

[^ieee]: [IEEE 802.11：无线局域网 MAC 与 PHY 标准](https://standards.ieee.org/ieee/802.11/10548/)。
[^vht]: [MathWorks：VHT OFDM 子载波和保护间隔](https://www.mathworks.com/help/wlan/ref/wlanvhtofdminfo.html)，[VHT 的调制、编码和传输参数](https://www.mathworks.com/help/wlan/ref/wlanvhtconfig.html)。
[^hostap]: [hostapd 示例配置：Beacon、DTIM、RTS 与 WMM 参数](https://w1.fi/cgit/hostap/plain/hostapd/hostapd.conf)。
[^hostap-nl]: [hostap 项目：nl80211 驱动后端](https://w1.fi/cgit/hostap/tree/src/drivers/driver_nl80211.c)。
[^cfg]: [Linux cfg80211：驱动配置、信道与站点统计](https://docs.kernel.org/driver-api/80211/cfg80211.html)。
[^mac]: [Linux mac80211：聚合、队列、AP 省电和 Beacon 处理](https://docs.kernel.org/driver-api/80211/mac80211.html)。
[^mac-h]: [Linux `ieee80211.h`：帧控制、首部和地址辅助函数](https://github.com/torvalds/linux/blob/master/include/linux/ieee80211.h)。
[^mac-tx]: [Linux mac80211：无线网络设备发送路径](https://github.com/torvalds/linux/blob/master/net/mac80211/tx.c)。
[^mac-rx]: [Linux mac80211：收包、序号和重复检测](https://github.com/torvalds/linux/blob/master/net/mac80211/rx.c)。
[^nl]: [Linux nl80211：站点查询和统计属性编码](https://github.com/torvalds/linux/blob/master/net/wireless/nl80211.c)。
[^mt76]: [OpenWrt mt76：mt7915 的 `sta_statistics()`](https://github.com/openwrt/mt76/blob/master/mt7915/main.c)。
[^iw]: [Linux Wireless：`iw`、站点统计与监控接口](https://wireless.docs.kernel.org/en/latest/en/users/documentation/iw.html)。
[^luci]: [LuCI 无线配置页：设备设置与 BSS 字段](https://github.com/openwrt/luci/blob/master/modules/luci-mod-network/htdocs/luci-static/resources/view/network/wireless.js)。
[^ow-gen]: [OpenWrt `hostapd.uc`：设备配置生成](https://github.com/openwrt/openwrt/blob/main/package/network/config/wifi-scripts/files-ucode/usr/share/ucode/wifi/hostapd.uc)。
[^ow-ap]: [OpenWrt `ap.uc`：BSS 配置生成](https://github.com/openwrt/openwrt/blob/main/package/network/config/wifi-scripts/files-ucode/usr/share/ucode/wifi/ap.uc)。
[^ow-driver]: [OpenWrt mac80211 配置脚本：PHY 的功率与 RTS 设置](https://github.com/openwrt/openwrt/blob/main/package/network/config/wifi-scripts/files-ucode/lib/netifd/wireless/mac80211.sh)。
[^ow-schema]: [OpenWrt 无线设备字段](https://github.com/openwrt/openwrt/blob/main/package/network/config/wifi-scripts/files-ucode/usr/share/schema/wireless.wifi-device.json)，[无线接口字段](https://github.com/openwrt/openwrt/blob/main/package/network/config/wifi-scripts/files-ucode/usr/share/schema/wireless.wifi-iface.json)。
[^radiotap]: [Radiotap：802.11 抓包附带的接收与发送信息](https://www.radiotap.org/)。
[^captures]: [Wireshark 示例抓包的 802.11 条目](https://wiki.wireshark.org/SampleCaptures#wifi--wireless-lan-captures--80211)，正文帧号按各自文件读取。
[^iperf]: [ESnet：iperf3 使用说明](https://software.es.net/iperf/invoking.html)。
