---
title: "从OpenWRT到计网（二十一）：无线接入、安全与漫游"
published: 2026-12-07
section: learning
description: "沿着扫描、关联、四次握手和漫游看 OpenWrt 无线接入，区分 WPA2、WPA3、PMF 与 802.11r、k、v，并用公开抓包核对帧序。"
image: ""
tags: [OpenWrt, Linux, 计算机网络, Wi-Fi, "802.11", WPA3, 无线漫游]
category: "计算机网络"
draft: false
lang: "zh-CN"
series:
  id: "openwrt-network"
  order: 21
  title: "无线接入、安全与漫游"
---

## 扫描找到的是 BSS，SSID 只是名字

AP 定期广播 Beacon，客户端既可以蹲着等，也可以在允许主动扫描的信道里发 Probe Request 主动打听，等对方回 Probe Response。扫出来的每条记录里都有 SSID 和 BSSID：SSID 是人看的网络名，BSSID 才真正唯一标出具体的接入点接口（基本服务集，BSS）。双频合一的路由器或者装了多台 AP 的房子里，同一个 Wi-Fi 名字背后往往对应着好几个不同的 BSSID。[^ieee]

选好要连的 BSSID 后，客户端通常先过一遍 802.11 Authentication 管理帧，再发 Association Request。最常见的 WPA2-PSK 下，前面那轮 Open System Authentication 根本不查密码，密码要留到后面的四次握手才验。换成 WPA3-Personal，Authentication 帧就会直接扛起 SAE 的 Commit 和 Confirm 消息，双方先商量出成对主密钥再去关联。关联成功只意味着路由器给你分好了关联 ID（AID），受保护的无线网里，普通流量（包括拿 IP 的 DHCP）全得憋到密钥握手做完、端口放行后才能过去。[^ieee] [^dragonfly] [^ap-mlme] [^wpa-auth]

![WPA3-Personal 初次接入：发现 BSS、两端交换 SAE Commit 和 Confirm、关联，再用 EAPOL-Key 完成密钥握手](./images/openwrt/wifi-access/wifi-join.svg)

### RSN 信息里有什么

点开 Beacon 或 Probe Response，找到 Robust Security Network（RSN）这一项，里面躺着组数据加密套件、单播加密套件列表和 AKM 列表。`CCMP` 属于加密套件，回答的是「数据怎么加密」；`PSK`、`SAE`、`FT-SAE` 属于 AKM，回答的是「两边怎么验身份、密钥材料打哪来」。此外 RSN Capabilities 里还带有和保护管理帧相关的 MFPC 与 MFPR 两位。[^ieee] [^hostap-conf]

![RSN 信息元素包含组数据加密套件、单播加密套件、AKM 列表与 MFPC、MFPR 等能力位](./images/openwrt/wifi-access/wifi-rsn.svg)

开启 WPA2/WPA3 混合模式时，AP 会在 Beacon 里把 PSK 和 SAE 都亮出来，最后用哪套取决于客户端在关联请求里选了谁。所以单看 Beacon 只能知道 AP 敞开了哪些门，想确认某台手机实际走的是 WPA2 还是 WPA3，还得顺着抓它发出的 Authentication / Association Request，或者直接去查它的在线状态。[^ieee] [^hostap-conf]

## PSK、SAE 和 EAP 怎样得到 PMK

不管前面用什么模式接入，走到配对密钥这一步时都会用到 PMK（成对主密钥），差别只在于它打哪儿算出来的。[^ieee] [^eap-key] [^hostap-conf]

| 接入方式 | 初次接入时 PMK 的来源 | 常见报文线索 |
| --- | --- | --- |
| WPA2-Personal（PSK） | 拿输入的密码和 SSID 派生出 `32 bytes` 的 PSK，直接充当 PMK；也能直接配原始密钥。 | Open System Authentication、关联、EAPOL-Key。 |
| WPA3-Personal（SAE） | 双方用共享密码跑 SAE（Simultaneous Authentication of Equals），经过 Commit 和 Confirm 建立 PMK。 | SAE Authentication、关联、EAPOL-Key。 |
| WPA2 / WPA3-Enterprise | 客户端与认证服务器跑能导出密钥的 EAP 方法（比如 EAP-TLS），802.11 再从导出的 MSK 取得 PMK 材料。 | 关联后先走一轮 EAPOL 里的 EAP 认证，跟着才是 EAPOL-Key。 |

企业网里，AP 通常只做 802.1X 中间传话的 authenticator：无线这边走 EAPOL 裹着 EAP，AP 到后端则用 RADIUS 转手。具体怎么校验身份和证书（比如 EAP-TLS 核对服务端证书）由 EAP 方法自己定。注意 Personal 模式下也会出现 EAPOL-Key 帧，它只是四次握手在换密钥，跟企业网那种接了 RADIUS 服务器的认证并不是一回事。[^eap] [^eap-key] [^eap-tls]

### 四条 EAPOL-Key 消息在确认什么

以非 FT 的常见初始接入为例，双方已经持有 PMK。AP 和客户端各提供一个随机数（ANonce、SNonce），再结合双方地址，分别派生本次连接用的 PTK（Pairwise Transient Key）。PMK 和 PTK 不随这四条消息直接发送。PTK 里用于校验握手消息、保护密钥材料和保护单播数据的部分，通常分别称为 KCK、KEK 和 TK。[^ieee] [^eap-key] [^wpa-auth]

![四次握手顺序：AP 发 ANonce，客户端回 SNonce 和 MIC，AP 下发受保护的组密钥材料，客户端确认](./images/openwrt/wifi-access/wifi-four-way.svg)

| 消息 | 方向 | 接收方据此做什么 |
| --- | --- | --- |
| M1 | AP → 客户端 | 取得 ANonce，用自己的 SNonce 和已知材料派生 PTK。 |
| M2 | 客户端 → AP | 取得 SNonce，派生 PTK，校验消息完整性码（MIC）。 |
| M3 | AP → 客户端 | 校验 MIC 和重放计数，处理受保护的密钥数据。其中可有 GTK（组数据密钥），启用 PMF 时还有用于组地址管理帧的 IGTK。 |
| M4 | 客户端 → AP | 校验确认消息，完成 AP 侧的初始握手与授权。 |

GTK 管的是 AP 发给整个 BSS 的广播和组播数据，和单播用的 PTK 是分开的。OpenWrt 的 `wpa_group_rekey` 设的就是定期换 GTK 的时间；平时换一把 GTK 只要走独立的组密钥握手就行，不用让手机重新扫频、断开重连。抓包时还要注意分清两个“重传”：802.11 帧头里的 `Retry` 管的是空口这一帧有没有重发，EAPOL-Key 里的重放计数则是防密钥协议重放用的。[^ieee] [^wpa-auth] [^hostap-conf]

## PMF 保护哪些管理帧

PMF（Protected Management Frames，管理帧保护）就是常说的 802.11w。密钥装妥之后，PMF 会把解除认证、解除关联以及特定 Action 管理帧（Robust Management Frames）保起来，防着别人伪造“踢下线”报文。其中单播管理帧用成对密钥加密保护，组播管理帧则靠 BIP 算法和 IGTK 做完整性校验（不加密内容）。平时广播出来的 Beacon、Probe 以及最初那几步关联帧不在它的管辖之内——Beacon 防伪造那是另一项叫 Beacon Protection 的机制。[^ieee] [^hostap-conf]

| `ieee80211w` | BSS 的常见设置 | 关联条件 |
| --- | --- | --- |
| `0` | 关闭 | 不与客户端协商 PMF。 |
| `1` | 可选（MFPC） | 支持 PMF；强不强制还要看客户端选了哪种 AKM。 |
| `2` | 必需（MFPC 和 MFPR） | 所有客户端都必须支持并协商 PMF。 |

比如 WPA3-Personal 强制开启 PMF；到了 WPA2/WPA3 混合模式（`sae-mixed`），AP 既得把 PMF 标成可选给老 WPA2 设备留条活路，又得要求走 SAE 的设备必须带 PMF——hostapd 里的 `sae_require_mfp` 管的就是这事。[^hostap-conf] [^ow-ap]

PMF 还配了个叫 SA Query（安全关联查询）的防顶号小动作。要是某台已经开了 PMF 的设备突然又发来一次“我想重新关联”的请求（很可能是旁人伪造 MAC 想把原设备挤掉），AP 不会立刻覆盖旧连接，而是先用 Association Comeback Time 暂拒新请求，转身给老连接发一帧带保护的 SA Query Request。只要老设备能拿原有密钥回上有效的 Response，就证明本尊还在正常通信，AP 也就不会理那份新请求；全过程既没重跑 SAE，也没重新拿 IP。[^ieee] [^ap-mlme]

![AP 暂拒可能覆盖原关联的请求，再向已关联客户端发送受保护的 SA Query，核实已有安全关联](./images/openwrt/wifi-access/wifi-pmf.svg)

## 漫游时，k 给线索，v 给建议，r 缩短认证

假如手机现在连着客厅的 AP A，同时也能听见卧室外同名的 AP B。就算下面这几个漫游开关一个不开，手机照样能自己扫描切换过去。`k`、`v`、`r` 各自省掉的是不同阶段的开销，至于什么时候动手扫频、最后究竟连哪台，拍板的还是客户端自己。[^ieee] [^apple] [^ow-wireless]

| 功能 | 可以看的消息 | 解决的问题 |
| --- | --- | --- |
| 802.11k：无线资源测量 | Neighbor Report Request / Response；Measurement Request / Report。 | 邻居报告直接递给客户端一张周边 BSSID、信道列表，省得满世界盲扫；Beacon 测量还能让客户端帮 AP 上报自己周围听到的信号情况。 |
| 802.11v：BSS Transition Management（BTM） | BTM Query、Request 和 Response。 | AP 觉得对面那台更合适时发一份“建议切换”清单（客户端也能主动要）；就算客户端嘴上回了接受，事后还是得看它 BSSID 到底变没变。 |
| 802.11r：Fast BSS Transition（FT） | FT Authentication 或 FT Action，随后是 Reassociation。 | 客户端拿定主意切换时，直接用域内上层密钥派生新密钥，把完整重连和独立四次握手的来回省掉。 |

![当前 AP 提供 802.11k 邻居信息或发出 802.11v BSS 切换建议，由客户端评估是否切换](./images/openwrt/wifi-access/wifi-candidates.svg)

打开 `rrm_neighbor_report` 是给 AP 加上邻居报告能力，打开 `bss_transition` 则是通告自己会发 BTM 建议；不过候选单里填谁、几时开口劝客户端走，还得靠邻接信息和引导策略决定。OpenWrt 上的 `usteer` 干的就是这层的活。顺带分清一件事：BTM 说到底是个“劝退加指路”，就算带上即将断开（Disassociation Imminent）的倒计时，旧 AP 到点也只能把旧链接掐掉，没本事替手机去新 AP 那头把关联办了。[^hostap-conf] [^rrm] [^wnm] [^usteer]

### FT 怎样减少重新接入的往返

手机第一次进到这片漫游域时，老规矩还是得完整认一次证、建好初始密钥。在 802.11r 的多层密钥结构里，它会先派生出一个给 R0 Key Holder 管的 `PMK-R0`，再往下按目标 AP（R1 Key Holder）派生出各自的 `PMK-R1`；等真换到目标 AP 时，两边就拿对应的 `PMK-R1` 混上这回的随机数和双方地址，直接算出新链路的 `PTK`。注意它复用的是上层材料，不是拿旧 AP 的旧 PTK 硬套过去；具体走哪种方式则看 RSN 里的 `FT-PSK`、`FT-SAE`、`FT-EAP`。[^ieee] [^ft] [^hostap-conf]

走 FT over the Air 时，手机直接对着目标 AP 发 FT Authentication，紧接着就 Reassociation 切换完成；走 FT over the DS 时，手机先借着脚下这台旧 AP 的无线口把 FT Action 递给分布系统转交对面，然后再对目标 AP 发个 Reassociation 收尾。看抓包排查时，顺手把 Mobility Domain IE、FT IE、关联状态码和实际切换后的 BSSID 对一遍——可别看到 Beacon 里带了个 MDIE 就以为刚才那次切换一定走了 FT。[^ieee] [^ft] [^apple]

![FT over the Air：客户端直接与目标 AP 交换 FT Authentication，再完成 Reassociation](./images/openwrt/wifi-access/wifi-ft.svg)

还要提醒一句：把几台 AP 配成同一个 SSID 和同一个移动域 ID，并不能替你把两个隔开的 IP 网段拧成一条网。如果 A 和 B 桥进的是同一套 VLAN，手机换过去之后原先的 IP 还能用，短暂停顿后 TCP 重传接着就续上了；万一 B 把它扔进了另一个 VLAN，哪怕空口漫游切得再快，手机还是得重新找 DHCP 要地址，旧 TCP 连接照样要断。802.11r 省的只是无线重连那几毫秒，上层不断线还得靠底层网段相通。[^ieee] [^tcp]

## 在 OpenWrt 上把界面字段对回实现

打开 LuCI 的「网络 → 无线 → 编辑」，这页填进去的参数都会写进 `/etc/config/wireless` 的 `wifi-iface` 段。平时配加密、防篡改和漫游主要动下面这几块（有些老驱动或精简包可能会隐藏掉不支持的选项）：[^luci] [^ow-wireless]

![LuCI 无线接口的配置页签，无线安全页选中 WPA2-PSK/WPA3-SAE 混合模式](./images/openwrt/wifi-access/luci-security.png)

- **常规设置。** `ssid` 就是广播出去的名字，`network` 决定这个无线口桥接进哪块逻辑网络（比如 `lan` 或 `guest`）。
- **无线安全。** `encryption` 常见有 `psk2`、`sae`、`sae-mixed`，管理帧保护看 `ieee80211w`。这里定下 AP 放行哪些方式，具体客户端用了哪一种得去它的关联请求里看。
- **高级设置。** `wpa_group_rekey` 控制多久换一次 GTK；`isolate` 控制连在同一个无线接口上的两台设备能不能直接互通，至于跨接口或对有线网的隔离，归网桥、VLAN 和防火墙管。
- **WLAN 漫游。** `ieee80211r` 打开 FT，`mobility_domain` 标明同一个移动域，`ft_over_ds` 选择能不能绕分布系统传 FT 消息；`rrm_neighbor_report`、`rrm_beacon_report` 和 `bss_transition` 则分别对应 11k 邻居报告、Beacon 测量和 11v BTM 能力——它们配完真发没发消息，还得去空口抓包或日志里确认。

配 FT 时留意 `ft_psk_generate_local` 是专门给 FT-PSK 算本地密钥用的偷懒开关；换成 SAE 或企业认证时，跨 AP 分发得老老实实查对 `r0kh`、`r1kh` 和对应的 AKM。真怕旧物联网设备挑食连不上，别一上来就改主 SSID：另开一个测试 SSID，确认关掉漫游稳连之后，一次只动一个变量（比如开 `r` 或者切纯 SAE），哪一关掉了链子一眼就能揪出来。[^hostap-conf] [^ow-ap] [^ow-wireless]

![LuCI 与 UCI 提供配置，OpenWrt 生成 BSS 配置，由 hostapd 处理认证和授权，再经 nl80211 与 cfg80211 下发站点和密钥操作](./images/openwrt/wifi-access/wifi-auth-stack.svg)

在代码层面，OpenWrt 的 `ap.uc` 会把无线配置翻成 `hostapd` 认识的参数：`iface_auth_type()` 拼装 AKM 和 PMF 条件，`iface_roaming()` 生成 FT 选项。AP 收到管理帧后，认证和关联进到 `hostapd` 的 `handle_auth()` 与 `handle_assoc()`，EAPOL-Key 由 `wpa_receive()` 接住并推进 `wpa_auth.c` 里的 `WPA_PTK` 状态机；走 FT 时则会拐去 `wpa_ft_process_auth()` 和 `wpa_ft_validate_reassoc()`。客户端那边则由 `wpa_supplicant` 或系统自己的组件跑对应状态机。[^ow-ap] [^ap-mlme] [^wpa-auth] [^ft]

`hostapd` 的 `nl80211` 后端把密钥安装和放行站点授权拆成了两个动作，经内核 `cfg80211` 转交给驱动。用 mac80211 架构的网卡能顺着内核继续往下查，不过也有些芯片会把部分管理帧回复、密钥安装甚至整个握手卸载给固件自己跑，未必步步都经过 `hostapd`。[^driver] [^cfg] [^mac]

## 把日志、空口帧和业务中断放在一起看

先挑 Wireshark 的公开样本把这几类无线帧认个脸熟（帧号按各自抓包文件从头算）：[^captures]

| 抓包 | 可以核对的帧 |
| --- | --- |
| `wpa3-sae.pcapng.gz` | 第 5、6 帧是 SAE Commit，第 8、9 帧是 SAE Confirm，第 10、11 帧是关联交换，第 12 至 15 帧是四次 EAPOL-Key 握手；关联请求里挑中的 AKM 是 `00:0f:ac:08`（SAE）。 |
| `wpa3-ft-sae-h2e.pcapng.gz` | 第 10 至 13 帧是初始接入的四次握手，第 23、24 帧走 FT Authentication，第 25、26 帧是带着 MDIE 与 FTIE 的 Reassociation。留意里面前后连的其实是同一个 BSSID，适合拿来认 FT 帧顺序，算不上真正的跨 AP 漫游。 |

放到自己家的网络里，客户端可以用 `iw` 看当前连着哪个 BSSID，用 `wpa_cli` 查 AKM；OpenWrt AP 上就看日志和站点列表交叉对。需要往网上贴排查记录时，只把这几行关键字段截出来就好，记得别顺手把带着 Wi-Fi 密码的配置文件整段贴出去。[^iw] [^client-ctrl]

```sh title="在使用 wpa_supplicant 的 Linux 客户端观察接入" frame="code"
iw dev wlan0 link               # 记录连接的 BSSID、频率和信号
iw event -t                    # 持续观察内核的连接和断开事件
# 另开终端查询；接口名换成 iw dev 列出的实际接口
wpa_cli -i wlan0 status        # 对照 bssid、key_mgmt 与 wpa_state
```

```sh title="在 OpenWrt 上观察站点" frame="code"
logread -f                     # 查找 hostapd 的关联、授权与断开日志
# 另开终端执行，把接口名换成对应 BSS 的无线接口
iw dev phy0-ap0 station dump    # 核对实际出现的站点和授权状态
```

家里有两台同网段（同一个 VLAN）的 AP 时，可以做个直观对照：先记下两边的 BSSID，让手机对着有线端持续发包探测，人拿着手机走动触发自然漫游。先对比手机事件和两头 AP 日志确认换过了 BSSID，再去空口抓包里看这回走的是完整重新认证还是 FT，最后结合探测丢包数大致算出业务断流时间。想对比开不开 802.11r 的效果，尽量拿同一台手机、同一路线和固定探测频率测。[^ieee] [^iw] [^apple]

最后提一嘴抓包位置：想看见 Beacon、FT Authentication 或 SA Query 这类管理帧，必须上监控模式监听对应的信道（如果两台 AP 不在一个信道，单张抓包网卡一次只能盯住一边）。网桥口抓包只能看到业务包几时恢复过来，看不见前面的无线切换过程。要是确认 BSSID 早就切过去了，业务却死活不通，下一步就该怀疑两个无线接口被分进了不同的 VLAN，或者网桥根本没往正确的端口转。[^ieee] [^iw]

[^ieee]: [IEEE 802.11：无线局域网 MAC 与 PHY 标准](https://standards.ieee.org/ieee/802.11/10548/)。
[^dragonfly]: [RFC 7664：Dragonfly 密钥交换的 Commit 与 Confirm](https://datatracker.ietf.org/doc/html/rfc7664)。
[^eap]: [RFC 3748：EAP 框架与角色](https://www.rfc-editor.org/rfc/rfc3748.html)。
[^eap-key]: [RFC 5247：EAP 密钥管理、MSK 和 802.11 四次握手](https://datatracker.ietf.org/doc/html/rfc5247)。
[^eap-tls]: [RFC 9190：EAP-TLS 的证书认证与密钥导出](https://www.rfc-editor.org/rfc/rfc9190.html)。
[^tcp]: [RFC 9293：TCP 的连接状态与重传](https://www.rfc-editor.org/rfc/rfc9293.html)。
[^hostap-conf]: [hostapd 示例配置：WPA、SAE、PMF、FT 与测量能力](https://w1.fi/cgit/hostap/plain/hostapd/hostapd.conf)。
[^ap-mlme]: [hostapd `ieee802_11.c`：认证、关联、安全关联查询和管理帧分派](https://w1.fi/cgit/hostap/tree/src/ap/ieee802_11.c)。
[^wpa-auth]: [hostapd `wpa_auth.c`：EAPOL-Key、PTK 与组密钥状态机](https://w1.fi/cgit/hostap/tree/src/ap/wpa_auth.c)。
[^ft]: [hostapd `wpa_auth_ft.c`：FT 密钥与重新关联校验](https://w1.fi/cgit/hostap/tree/src/ap/wpa_auth_ft.c)。
[^rrm]: [hostapd `rrm.c`：Neighbor Report 与无线测量](https://w1.fi/cgit/hostap/tree/src/ap/rrm.c)。
[^wnm]: [hostapd `wnm_ap.c`：BSS Transition Management 消息](https://w1.fi/cgit/hostap/tree/src/ap/wnm_ap.c)。
[^apple]: [Apple 部署手册：客户端的 Wi-Fi 漫游决策和 802.11k、r、v](https://support.apple.com/guide/deployment/dep98f116c0f/web)。
[^ow-wireless]: [OpenWrt 无线配置：`/etc/config/wireless`](https://openwrt.org/docs/guide-user/network/wifi/basic)，[无线漫游](https://openwrt.org/docs/guide-user/network/wifi/roaming)。
[^ow-ap]: [OpenWrt `ap.uc`：AP 安全与漫游配置生成](https://github.com/openwrt/openwrt/blob/main/package/network/config/wifi-scripts/files-ucode/usr/share/ucode/wifi/ap.uc)。
[^luci]: [LuCI `wireless.js`：无线接口的安全、隔离与漫游字段](https://github.com/openwrt/luci/blob/master/modules/luci-mod-network/htdocs/luci-static/resources/view/network/wireless.js)。
[^usteer]: [OpenWrt `usteer`：客户端引导服务](https://github.com/openwrt/usteer/blob/master/README.md)。
[^driver]: [hostap 项目：nl80211 后端的密钥和站点管理](https://w1.fi/cgit/hostap/tree/src/drivers/driver_nl80211.c)。
[^cfg]: [Linux cfg80211 文档：密钥、站点与 AP 操作](https://docs.kernel.org/driver-api/80211/cfg80211.html)。
[^mac]: [Linux mac80211 文档：无线驱动接口与密钥操作](https://docs.kernel.org/driver-api/80211/mac80211.html)。
[^captures]: [Wireshark 的无线解密测试入口](https://github.com/wireshark/wireshark/blob/master/test/suite_decryption.py)，以及 [SAE 样本](https://github.com/wireshark/wireshark/blob/master/test/captures/wpa3-sae.pcapng.gz) 和 [FT-SAE 样本](https://github.com/wireshark/wireshark/blob/master/test/captures/wpa3-ft-sae-h2e.pcapng.gz)。
[^iw]: [Linux Wireless：`iw` 与无线监控接口](https://wireless.docs.kernel.org/en/latest/en/users/documentation/iw.html)。
[^client-ctrl]: [wpa_supplicant 控制接口：`STATUS` 与异步事件](https://w1.fi/wpa_supplicant/devel/ctrl_iface_page.html)。
