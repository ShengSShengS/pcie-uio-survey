# PCIe Unordered I/O 技术调研

技术调研 · 证据复核 2026-12-04

## 1. UIO 是什么

**PCIe Unordered I/O（UIO）是 PCIe 事务层的一套内存读写协议。** 发起方（Requester）用专门的事务层包（TLP）发出 UIO 读或写，完成方（Completer）返回对应的 Completion。**UIO 写也有事务层完成响应。** 对采用 UIO 的流量，互连可按 UIO 规则重排独立事务。需要先后关系时，发起方利用完成响应，等依赖满足才发下一笔操作。以网卡（NIC）写主存为例，发起方是网卡的 DMA 引擎，完成方是主机侧的 Root Complex（RC）。写对端设备内存时，该设备可以承担完成方角色。 [PCI-SIG UIO ECN][ecn] · [PCI-SIG 讲稿第 16、22、29–30 页][uio-flow]

在产品中，**包类型、转发通道和发包许可要一起配置**。包头 Type 标明这笔操作是 UIO 读、写还是完成。TC 选择流量类别，路径上的端口把它映射到已启用的 UIO 虚拟通道（VC）。Requester 还要获准发 UIO，并由设备按目标地址和业务选择实际使用的事务。普通 Memory Write 加上 Relaxed Ordering（RO）仍属于传统事务。 [Base 6.2 表 2-5、§2.5.2、§7.7.9][spec-id] · [Cadence PCIe 6.1 UIO][cadence]

| 时间 | 公开记录 |
|---|---|
| **2023-04-10，提出规范变更** | PCI-SIG 发布 *Unordered IO (UIO)* ECN，受影响文档是 PCIe Base 6.0.1。 [ECN 官方记录][ecn] |
| **2023-07-24，进入完整 Base 修订版** | PCIe Base **6.1** 发布，包含 UIO。UIO 是可选的事务层能力。参与路径上的链路须运行在 **Flit Mode**，UIO TLP 没有 Non-Flit Mode 的转换格式。 [Base 6.1 官方发布记录][base-61] · [Cadence 的 6.1 说明][cadence] · [PCI-SIG 讲稿第 29 页][enable] |
| **后续 Base 与产品部署** | 字段和规则表以 **Base 6.2** 为准。Linux/QEMU 的公开编程示例参考 **Base 6.4**，正文按开发证据标注。面向 6.4 或更新版实现时，应核对目标版原文及采用的 ECN。具名量产产品何时启用、哪条路径有实际 UIO 流量，见 §11 的公开记录。 [Base 6.2][spec-id] · [PCI-SIG Base 版本索引][base-index] · [Linux/UIO 实验说明][uio-illustrated] |

## 2. UIO 在线上长什么样

### 2.1 两种请求、三种完成

下表的十六进制数是 **Flit Mode 的 8-bit Type 值**。Base Header 的大小按 DW 计，每 DW 为 4 B。P（Posted）、NP（Non-Posted）、Cpl（Completion）是流控信用类别，表示每跳用哪组接收资源。UIOMWr 消耗 P 类信用，同时由完成方返回 UIOWrCpl。 [Base 6.2 表 2-5、§2.2.1.2][spec-id] · [Cadence 事务类型表][cadence]

| TLP | Type | Base Header | 数据区 | 方向与作用 | 信用 |
|---|---|---|---|---|---|
| **UIOMRd** | `0x22` | 4 DW / 16 B | 无 | Requester → Completer。指定 64-bit 地址格式及要读取的范围 | NP |
| **UIOMWr** | `0x61` | 4 DW / 16 B | 有 | Requester → Completer。指定 64-bit 地址格式并带写入数据，随后要得到写完成 | P |
| **UIORdCplD** | `0x48` | 3 DW / 12 B | 有 | Completer → Requester。返回成功读到的一段数据和段起始地址低位 | Cpl |
| **UIORdCpl** | `0x0D` | 3 DW / 12 B | 无 | Completer → Requester。返回未成功读出的范围所对应的状态和 DW 数量 | Cpl |
| **UIOWrCpl** | `0x0C` | 3 DW / 12 B | 无 | Completer → Requester。按事务标识报告被完成计账的写 DW 数量和状态 | Cpl |

### 2.2 TLP 与 256 B Flit 的关系

| 层次 | 组成 |
|---|---|
| **一枚 TLP** | Base Header 后可跟 OHC（Orthogonal Header Content），再跟适用的 payload，最后是 TS 指示的可选 Trailer。Base 6.2 的 Flit TLP 通用语法还容许规范定义的本地前缀。这里的 16 B / 12 B 只数 Base Header。 |
| **一枚链路 Flit** | PCIe 公布的 256 B 布局是 **236 B TLP 区域 + 6 B DLP + 8 B CRC + 6 B FEC**。TLP 区可容纳多个 TLP，也可承接跨 Flit 的 TLP；每条链路独立封装与校验。 |
| **一次地址访问** | 256 B 请求边界用于决定一个 UIO 请求可覆盖哪些内存地址。它与 256 B Flit 的传输边界各自独立。带扩展头的 256 B 写可以跨 Flit 传送，同时满足地址不跨界。 |

例如一笔 64 B 的 UIOMWr，单数 Base Header 与 payload 是 **16 + 64 = 80 B**；如需一个 OHC-A1，再加 **4 B**。实际链路开销还取决于打包、Trailer 和其它同时传送的 TLP。链路层 ACK 确认相邻一跳的传输，UIOWrCpl 回报目的方的事务结果。 [Base 6.2 §2.2.1.2、图 2-7][spec-id] · [PCI-SIG 7.0 讲解第 13 页][gen7-webinar] · [PCI-SIG UIO 讲解第 24 页][request-boundary]

### 2.3 请求头、地址、长度与 Byte Enable

下表以 Base 6.2 的 **Mem64 Flit Header Base** 为准，字节偏移从 Base Header 的第一个字节起算。 [Base 6.2 图 2-45、§2.2.5.2、§2.2.7.2][spec-id]

| 位置 | 字段 | 读法 |
|---|---|---|
| Byte 0；Byte 1[7:5]；Byte 1[4:0] | Type（8 bit）、TC（3 bit）、OHC（5 bit） | Type 选包格式，TC 随事务贯穿路径，OHC 标示后接的扩展头组合。 |
| Byte 2[7:5]；Byte 2[4:2]；Byte 2[1:0] 与 Byte 3 | TS（3 bit）、Attr（3 bit）、Length（10 bit） | TS 指示 Trailer。UIO 请求的 Attr[2:1]（IDO、RO）保留；Attr[0] 为 No Snoop。Length 表示读引用或写携带的 DW 数。表 2-4 的全零编码表示 1024 DW，实际长度还受边界和上限约束。 |
| Byte 4–5；Byte 6[5:0] 与 Byte 7 | Requester ID（16 bit）、Tag（14 bit） | 常规 RID 标识 Bus / Device / Function，使用 ARI 时按 ARI 编码。TC、RID、Tag 加上读或写的完成命名空间确定匹配关系。Byte 6[7] 为 EP，Byte 6[6] 保留。 |
| Byte 8–11；Byte 12–15 | Address[63:32]；Address[31:2] 与 AT[1:0] | 地址字段给出 DW 对齐的起点，Byte 15[1:0] 是 AT（Address Type）。AT=`01b` 对 UIO 请求保留。AT 及可访问地址还须服从所用地址翻译机制，例如 CXL P2P 到 HDM 的 translated-address 条件。 |
| 可选 **OHC-A1**，1 DW | First / Last DW Byte Enable（各 4 bit，在 OHC-A1 Byte 3 的低 / 高四位） | 一位对应首或末 DW 的一个字节。缺省 First BE 为 `1111b`，对长度至少 2 DW 的请求缺省 Last BE 也为 `1111b`。需要非缺省掩码时携带 OHC-A1；单 DW 的 Last BE 按单 DW 规则处理。OHC-A1 也可携带 20-bit PASID 等适用字段。 |

**三个限制在切包时同时检查。** 一般内存请求不得跨自然对齐的 **4 KiB** 边界。UIO 的 **256 B** 地址边界默认生效，只有路径和目标允许时才通过 DevCtl3 控制放宽。读请求长度和带数据的 TLP 分别还要符合适用的 **MRRS**（Max Read Request Size）、**MPS**（Max Payload Size）等限制。以偏移 224 B 开始的 64 B 写为例，默认要按边界拆为 32 B + 32 B，再分别检查各自的目标和完成。 [Base 6.2 §2.2.7、§7.7.9.3][spec-id] · [PCI-SIG 第 24 页][request-boundary] · [CXL 4.0 §9.16][cxl]

### 2.4 完成头、状态与覆盖量

| 范围 | 字段和解码依据 |
|---|---|
| **三种完成共有，3 DW** | Byte 0–3 的 Type、TC、OHC、TS、Attr、Length 位置与请求的公共字段相同。Byte 4–5 是 **Completer ID**（16 bit），Byte 6[5:0] 与 Byte 7 回送 14-bit Tag，Byte 8–9 的 Destination BDF / BF 用于返回 Requester。Requester 按 **完成类别 + TC + 原 RID + Tag** 找到记录。完成的 Attr 保留。 |
| **UIORdCplD** | 有 payload。Lower Address[11:7] 在 Byte 11[4:0]，LA[6] 在 Byte 6[6]，LA[5:2] 在 Byte 10[7:4]，合起来定位本段数据在该 4 KiB 地址区间内的 DW 起点。分段可以乱序返回，Requester 按段地址放数据，按 Length 计账。EP（Byte 6[7]）另按数据 Poison 规则处理。 |
| **UIOWrCpl、UIORdCpl** | 无 payload。适用的 Lower Address 位保留，因而一枚写完成不提供该段写的起始地址。**Length[9:0] 表示该完成覆盖的 DW 数**，包含计账的失败部分，并且不按 Byte Enable 减少。协议未给 UIO Completion 使用传统 Byte Count 字段。 |
| **可选 OHC-A5，1 DW** | Cpl Status 在该 OHC 的 Byte 3[2:0]，包含 `000b` SC（成功）、`001b` UR（不支持请求）、`010b` RRS（请求重试状态）、`100b` CA（Completer Abort）。不成功的完成和部分 Segment 路由场景须携带 OHC-A5。无 OHC-A5 时状态隐含 SC。Segment 字段及 DSV 用于适用的分层路由，UIO 的 LA[1:0] 保留。 |

**完成数量和成功结果分别核对。** 一组只有收到全部应返回的 DW 才结清，且只有所有相关完成都为 SC 才能用于成功发布。Base 6.2 §2.2.9.2 还定义了合并状态的优先级，依次是 **UR（包含收到保留状态时的处理）→ CA → RRS → SC**。读完成可以按 RCB（Read Completion Boundary）和适用的 MPS 分段，成功段带数据，失败段用 UIORdCpl 报状态。写完成可在自然对齐的 **64 B WCB**（Write Completion Boundary）处拆分，Completer 可在 Length 可表达的范围内合并同一事务标识的写完成。Switch 转发 UIO 完成时不得合并。即使两组使用同样的 TC、RID 和 Tag，读和写也由完成类型区分，彼此独立计账。 [Base 6.2 §2.2.6.2、§2.2.9.2、§2.3.1.2–3，图 2-11、2-83、2-84][spec-id]

## 3. 产品怎样配置和使用 UIO

### 3.1 从发现能力到设备发包

以 **NIC DMA 到主存**为例。NIC 是 Requester，主机侧处理该地址的 RC 提供 Completer，途中可能有一台 Switch。目标换成另一设备时，Completer 及实际转发路径也要重新核对。固件与 OS 谁负责配通道由平台交接决定，驱动与设备选择哪些 DMA 真正使用 UIO 则要看该设备的编程接口。

1. **发现角色和路径。** 固件或 OS 枚举 NIC、Root Port 和 Switch，按实际地址路由确认中间端口和目标。读 Device 3 Extended Capability（ID `0x002F`）的 DevCap3（`+0x04`）。bit 11 声明 UIO Requester 能力，可支持读和/或写；bit 10 声明 UIO 读写 Completer 能力；bit 1 表示 14-bit Tag Completer 能力。功能能发哪种业务事务还需查设备资料。
2. **确认链路模式。** 从源到目标逐跳检查已训练为 Flit Mode，并检查用于返回完成的路径。链路支持 Flit 与当前在 Flit 是两件事。Base 6.2 的 Link Status 2 bit 10 是 Flit Mode Status，应结合链路状态和端口类型解释。Non-Flit 段无法接续 UIO。
3. **配置经过的实际端口和链路两端。** 端点端口、所经 Switch 上／下行端口和适用的 Root Port 都要有相应承载能力。按 §3.2 核对 SVC 归属、选定协议、TC→VC 映射和完成协商。若 Fabric Manager 已预配共享 Switch 链路，主机应保持既有分配并使本地 Root Port 匹配。CXL HDM 还要另外配置该地址范围及 decoder，见 §9.2。
4. **允许 Requester 发包，驱动选中流量。** 路径准备好后，配置所有者才开放发包。DevCtl3（`+0x08`）的 bit 7 为 UIO Mem RdWr Requester Enable，缺省为 0；发起功能还要有 Command 寄存器的 Bus Master Enable。DevCtl3 bit 8 是独立的 256 B 边界放宽，缺省为 0。此后设备根据其定义的 DMA 队列、描述符、地址范围或其它策略选择 UIO、选 TC、分配 Tag；Completer 按收到的事务类型回包。没有一项统一的设备接口把所有 DMA 自动改为 UIO。
5. **验证三层证据。** 配置空间的 Supported 位表明能力存在；Enable、VC 状态以及 IOMMU/目标配置表明选定路径具备使用条件；TLP trace 中的 **UIOMWr / UIOWrCpl** 或 **UIOMRd / UIORdCplD** 及其 TC、RID、Tag 才表明这条业务流确实使用了 UIO。核对失败状态、Completion Timeout、复位后的撤销/恢复与传统流量回退。

[Base 6.2 §7.5.3、§7.7.9、§7.9.29][spec-id] · [PCI-SIG 讲稿第 28–30 页][enable] · [Linux 实验实现 §5、§17–20][uio-illustrated]

![逐跳核对 Flit Mode、SVC 和 TC 到 VC 映射，再核对地址范围和实际 UIO TLP](./assets/diagrams/enable-path.svg)

### 3.2 VC3 的必备能力与实际承载

**支持 UIO 的 SVC 端口需要提供 VC3 的 UIO 能力，TC3 → VC3 是标准默认分配。具体一笔事务可以使用路径上另一个合规且已启用的 UIO VC，例如两端都支持的可选 VC4。** TLP 带的是 **TC**，端口根据其映射选用 **VC**。Base 6.2 表 2-46 给出默认分配，§7.9.29.6–8 还规定资源能力、实际选用的协议、映射和启用状态。 [Base 6.2 表 2-46、§7.9.29.6–8][spec-id] · [Cadence SVC][svc]

| 资源 | 标准默认分配 | 上线时的核对项 |
|---|---|---|
| **VC0** | TC0 → VC0，硬件建立默认通道 | 保留给传统事务。不同于非零 VC，SVC 的 VC0 Enable 取决于当前由 SVC 还是 VC/MFVC 管理。 |
| **VC3** | TC3 → VC3，支持 UIO 时要求提供相应资源 | 按 Base 6.2，资源声明支持 UIO，端口选中 `0010b`（UIO 协议）并启用后才能承载 UIO。 |
| **VC4** | TC4 → VC4，UIO 的可选第二资源 | 两端与实际路径均须支持并配置 UIO。资源能力可声明可选两类协议，运行时一个 VC 只选择一种。 |
| **其余编号** | 表 2-46 的这些默认用途是保留项 | 系统配置由资源实际声明、路由和规范约束决定。实现不得把保留编码当成通用 UIO 扩展。 |

**寄存器和顺序。** SVC Extended Capability ID 是 `0x0035`。以 Base 6.2 §7.9.29 为准，若端口同时有 VC/MFVC，Port Status（`+0x10`）bit 0 **Use VC/MFVC** 默认置位，RW1C 切到 SVC 后直到 Conventional Reset 保持清零。只做发现时读取，切换前要处理原有流量。每组资源用 Resource Capability（`+0x14 + n×0x0C`）的 [14:12] 确认识别到的 VC ID，用 [11:8] 查支持协议；Base 6.2 允许具备 UIO 的 VC3/VC4 声明 `0010b` 或 `0011b`。Resource Control（`+0x18 + n×0x0C`）的 [7:0] 是 TC 位图，[11:8] 是协议选择，bit 31 是 VC Enable。**非零 VC 的 Enable 复位为 0，协议选择默认值由实现决定**；默认 TC 映射并不完成启用。置位两端相应资源的 Enable 后，在链路活动时查两端 Resource Status（`+0x1C + n×0x0C`）bit 1 **VC Negotiation Pending** 均清零，再用通道。Port Control（`+0x0C`）bit 0 **VC Enablement Completed** 是可选的软件声明。改映射或关通道前须先让相关流量退出。 [Base 6.2 §7.9.29.4–8][spec-id] · [Cadence SVC][svc]

**公开实现例。** Linux/QEMU 开发分支的说明以 Base 6.4 为参照。其 Linux 路由流程先验证目标和各跳，再配置目标 VC、需要的 HDM 门控与链路 VC，最后开放 Requester。它使用 TC3/VC3，撤销时先停止源端发包并回收路径配置。固件或 Fabric Manager 管理的路径可以走校验而非重复配置。这是可审查的实现选择，QEMU 实验验证覆盖发现和配置路径，线上包、完成与真实吞吐仍需硬件确认。 [Linux 实验实现 §17–20][uio-illustrated] · [QEMU 开发投稿][qemu] · [测试范围][tests]

## 4. 排序、完成与可配置边界

### 4.1 两笔写怎么等齐再发布

设同一 NIC 功能以 **TC3、同一 RID、Tag 7** 向同一个支持 UIO 的主存目标写两块独立数据，No Snoop 取值相同。A 在 `0x1000` 写 **128 B（32 DW）**，B 在 `0x1100` 写 **64 B（16 DW）**，默认 256 B 地址边界均满足，首末 DW 全使能。每笔 UIOMWr 都带数据。设备把 `预计 48 DW，已结清 0 DW` 和待发通知绑定到这组事务，开始等待该组结清时停止用这个标识追加写。 [Base 6.2 §2.2.7.2、§2.2.9.2、§2.3.1.3][spec-id]

| 收到的事件 | 在途账目 | 通知动作 |
|---|---|---|
| UIOWrCpl，`Length=0x20`，SC | 32 / 48 DW。它可以代表 A 全部，也可以代表 A 的一段加 B，单凭该包无法区分 | 继续等 |
| UIOWrCpl，`Length=0x10`，SC | 48 / 48 DW，全部成功 | 发 Flag 或适用的 MSI-X。若后续操作依赖一笔 UIO Flag 自身到达，还要等待这笔 Flag 的写完成 |
| 第二个完成改为 CA | 仍是 48 / 48 DW 结清，整组状态失败 | 走错误处理。前一部分数据可能已更新；超时会让账目保持未结清 |

如果 A、B 分别驱动独立通知，就给它们各自的标识或使用能明确隔离依赖的机制。读请求在各自的 UIO 读命名空间中必须有独立的在途事务标识。下面的图画的是**不同 Tag** 的情况，B 完成后可以单独核销 B，覆盖 A+B 的通知仍等两笔都成功。 [Base 6.2 §2.2.6.2、§2.2.9.2][spec-id] · [PCI-SIG 第 22 页][source-order]

![两笔 UIO 写分别取得完成后，同一批的通知才从 Requester 发出](./assets/diagrams/requester-completion.svg)

### 4.2 完成、可见性和混用

- **顺序来自真实的业务依赖。** 若 B 读 A 写出的数据、B 必须覆盖 A，或 B 是宣布 A 可读的 Flag，Requester 必须先等 A 所需的完成。独立事务可以重排。UIO Completion 必须有越过前序请求的前进能力，具体端口及接收依赖按 Base 6.2 表 2-44/45 约束。信用、拥塞、目的端处理和反向带宽仍会影响返回时间。 [Base 6.2 §2.4.2、表 2-44/45][spec-id] · [PCI-SIG 第 16、22 页][uio-flow]
- **写入以自然对齐的 64 B 块为可见性单位。** 每块中被同一笔 UIO 写更新的字节作为一个更新被观察，不同块可以先后可见。Completer 发出覆盖该块的成功写完成后，随后收到的相关 UIO 请求须看到该块已更新。Base 6.2 对采用受限编程模型的 BAR 资源也规定了终止超出其较小更新粒度请求的例外。CPU/GPU 的后续读取仍要满足相应运行时或驱动同步，持久化由持久性契约决定。 [Base 6.2 §2.4.3.2、§2.4.4.2][spec-id] · [Linux DMA 屏障][barrier] · [GPU 可见性要求][gpu-order]
- **混用用显式同步跨域。** 当 UIO 数据写先于传统 Flag/MSI-X，由 Requester 等齐相关的成功完成再发通知。反向若传统 Posted Write 先于 UIO，先使用平台或设备保证能覆盖该传统写的同步，随后才发 UIO。UIO Completion 只核销所属 UIO 事务；CPU 的 DMA 读屏障约束消费者观察顺序。在适用的传统排序域，设备文档可能提供指定读回的 flush 约定。跨 TC、地址或路径时要核对该约定覆盖到哪里。 [Base 6.2 §2.2.5、§2.4、§2.5][spec-id] · [Linux DMA 屏障][barrier] · [Linux MSI/MSI-X][msi]

### 4.3 固定规则、允许配置、实现选择与版本扩展

| 性质 | 谁能改什么 |
|---|---|
| **协议固定** | TLP Type、头部字段、事务标识、成功与失败的计账、端到端 Flit、UIO VC 隔离、适用的对齐/边界与前向进展。接收者按这些规则互操作。 |
| **规范定义的配置** | 软件选择允许的 TC→VC 映射及协议，双方启用并协商；在符合要求的地址路径上授予 Requester 发包许可，可按规定解除 256 B 边界限制。4 KiB、目标解码、Payload 大小等各自的限制继续适用。 |
| **实现选择** | 设备选择哪些业务发 UIOMRd/UIOMWr、如何分配 Tag 与记录依赖。Completer 在规范约束内决定何时拆分或机会性合并写完成；系统选择可用的拓扑和调度。私有描述符、路由策略和完成队列属于实现。 |
| **规范定义的扩展** | 例如 OHC 的 PASID/Segment 表达、CXL 使用的 CDL 与 HDM 管理、特定版本 ECN 的 IDE 规则，须按各自适用条件选用。保留字段和厂商自定义能力没有跨厂商的默认语义。普通 AtomicOps 和 DMWr 有各自的事务语义。 |

[Base 6.2 §2.2、§2.4、§2.5、§7.7.9、§7.9.29][spec-id] · [PCI-SIG 讲稿第 28–33 页][system-limits] · [CXL 4.0 §9.16][cxl] · [PCI-SIG IDE ECN][ide-ecn]

## 5. 从 DMA 路径到传统顺序

以下从 PCI-SIG 公开讲解的原页出发，先说明传统 PCIe 为什么在路径上维持生产者与消费者的顺序，再看 UIO 如何改变路径上的等待和资源占用。 [PCI-SIG 公开讲座与讲稿][webinar-video]

### 5.1 从网卡到内存，以及写给设备的另一个地址范围

网卡是 PCIe **端点（Endpoint）**。它可以通过 **DMA（直接内存访问）**向分配好的缓冲区发出写入，CPU 核无须逐字节搬运。写请求以 **TLP（事务层包）**的形式经过 PCIe 链路，到达主机侧的 **Root Complex（RC）**。RC 把请求接入主机内部互连，平台再根据地址和一致性策略处理，数据可能先进入缓存，也可能经内存控制器到达 DRAM。 [PCI-SIG 讲解第 5–9 页][basics] · [Intel DDIO 说明][ddio]

PCIe 为主机和网卡、GPU、SSD 等设备提供高速串行互连。服务器里的 PCIe 链路只覆盖端点、Switch 和主机端口之间的一段。请求进入 CPU 后，可能还要走芯片内或跨 Socket 的主机互连。 [PCI-SIG 讲解第 5–7 页][basics]

![图 1：NIC 的 DMA 请求经 RC、地址翻译和一致性互连到达目标 Home Agent，CPU 按驱动约定消费缓冲区](./assets/diagrams/dma-path.svg)

##### PCI-SIG 第 5 页 · 从拓扑到地址图

[原件｜PCI-SIG UIO 讲座 · PDF 第 5 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=5) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-5)

左上的文字依次交代 CPU、内存、PCIe 设备，以及 Switch 的扇出作用。下方左图把 CPU、互连和部分设备放在同一 SoC；中图把两个 CPU、各自的内存和 PCIe 设备摊开。中图横向箭头是两颗 CPU 的一致性链路，向下的箭头才是各自的 PCIe 连接。跟着 D1 向上走先到 Switch，再到它所在的 CPU。

最右侧是同一系统的**地址空间**，不是一张布线图。标着设备名称的窗口按 BAR 映射，标着 coherent interleaved memory 的范围通往一致性主存。D2 未映射出 MMIO 窗口这一细节说明，系统枚举出了某个设备，仍要查该设备为其他发起方暴露了什么地址。[讲稿][basics]

**目标是主存时**，NIC 使用获准访问的 DMA 地址。主机侧可以用 IOMMU 做地址翻译和权限检查，再把请求送到负责相应系统地址的内存归属点。对于有 I/O 一致性的可缓存内存，RC 需要把 PCIe 的发布顺序接到主机一致性域。启用 Intel DDIO 的某些 Xeon 平台上，写可以先更新末级缓存（LLC），CPU 随后可读取缓存行，DRAM 回写再按缓存策略发生。这里的“到达”要按观察者和可见性条件理解。 [PCI-SIG 讲解第 5、9 页][basics] · [Intel DDIO Cookbook，第 72–73 页][ddio] · [OCP 主机地址翻译模型][ocp-model]

**目标是设备时**，地址可能命中其 **BAR** 所映射的窗口。这类 **MMIO（内存映射 I/O）** 地址可以对应设备寄存器或设备暴露的内存，读取和写入会访问设备。Root Port 是主机与 PCIe 层级相连的端口，Switch 将链路分到多个设备，也可能在支持的拓扑和策略下把一笔 P2P 事务直接转给对端。正因为 Data 和 Flag 可以位于不同的地址空间，下节要分开看“Flag 在主存”和“Flag 在设备里”两类发布。 [PCI-SIG 讲解第 5、9、11–13 页][legacy] · [Linux PCI P2PDMA 的设备地址与路径][linux-p2pdma]

### 5.2 一次读写涉及事务、链路可靠传输和流控

##### PCI-SIG 第 7 页 · 从层级图找到 UIO 的位置

[原件｜PCI-SIG UIO 讲座 · PDF 第 7 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=7) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-7)

左侧按层列出软件、事务、数据链路和物理部分，右边的短句说明各自职责。事务层那两行同时提到生产者–消费者排序和信用，其下数据链路一行列的是校验、重试和 ACK/NAK。把它们代入网卡写入，当前跳收到了包、接收方还有缓存信用、目标写已经完成，是三个不同事件。UIO 写完成属于事务层。[讲稿][traffic]

| 普通 PCIe 的类型 | 例子 | 发起方看到的响应 |
|---|---|---|
| **P · Posted** | Memory Write，部分 Message | 普通 Memory Write 没有逐笔事务层完成 |
| **NP · Non-Posted** | Memory Read | 发起方要保存这笔读的上下文，直到收到对应 Completion 或处理失败 |
| **Cpl · Completion** | 带数据的 Memory Read Completion，或适用的无数据完成 | 返回给原发起方，用来交付结果或报告状态 |

事务层规定写和读的语义。数据链路层负责相邻端口间的可靠传输，例如校验、确认和重试。物理层负责在这条链路上发送。**链路确认**说明这一跳的传输进度，**事务完成**回答整笔读或 UIO 写的结果。流控又是另一件事：接收端以 **Credit（信用）**告诉相邻发送端还有多少可接收资源，P、NP、Cpl 各有适用的流控资源。某个 VC 的请求有信用，仍可能因上一笔写的顺序约束无法前进。 [PCI-SIG 讲解第 7、9–10、16 页][traffic]

**TC（Traffic Class）** 是 TLP 中的流量类别。**VC（Virtual Channel）** 是同一物理链路上的逻辑通道，TC 到 VC 的映射决定事务使用哪组队列和信用。可以类比为同一条链路上分开排队的两类流量。即使它们用不同 VC，转发后仍可能争用同一个 Home Agent 或内存控制器。 [PCI-SIG 讲解第 7–10 页][traffic] · [Cadence SVC 说明][svc]

### 5.3 链路速率和在途并发

##### PCI-SIG 第 6 页 · 速率表的三列各表示什么

[原件｜PCI-SIG UIO 讲座 · PDF 第 6 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=6) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-6)

先看右表的速率、x16 单向带宽、年份三列。速率是单 Lane 指标，x16 列是整组链路的单向指标。左侧把代际兼容与网络、GPU、CXL 对带宽的需求放在一起。最后一行标注的是 2024 年讲座当时的 PCIe 7.0 工作状态，核对正式发布版本可回看 PCI-SIG Base 索引。[讲稿][webinar-motivation] · [Base 索引][base-index]

PCI-SIG 第 6 页先区分链路宽度和信号速率。x16 表示 16 条 Lane。PCIe 5.0 和 6.0 的标称信号速率分别是 32 和 64 GT/s。应用吞吐还要扣除协议开销，并受目标服务率、队列深度和完成返回限制。相同的等待时间放在更快的链路上，会消耗更多本可发送数据的时隙。高速网卡、GPU 和 CXL 设备因此既关心链路跑多快，也关心能否让足够多的独立操作同时在途，或是否有多个可用的链路。代际兼容允许共同能力范围内的传统通信，路径是否能用 UIO 仍须按 §3 查端到端支持。 [PCI-SIG UIO 讲解第 6、15、21 页][webinar-motivation] · [PCIe 7.0 讲座的代际与 Flit 说明][gen7-webinar]

### 5.4 读懂排序表

假设内存里有两个位置，分别叫 **Data** 和 **Flag**。开始时 Data 是旧值，Flag 是 0。生产者先写入新的 Data，再把 Flag 写成 1。消费者反复读 Flag，看到 1 后才读 Data。约定允许消费者暂时看到 Flag 为 0，也允许 Data 提前更新。**一旦消费者按约定看到 Flag 为 1，它就必须能读到这次发布的数据。** 同一约定可以用在网卡和 CPU 之间，也可以用在两个设备之间。 [PCI-SIG 讲解第 9 页][legacy] · [Linux DMA 内存屏障示例][barrier]

##### PCI-SIG 第 9 页 · 两个小表定义要保护的结果

[原件｜PCI-SIG UIO 讲座 · PDF 第 9 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=9) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-9)

左边先讲 CPU 和设备如何访问不同存储，再把 P、NP、Completion 引进来。右上黄色例子是单向发布，B 先读取 Flag 再消费 A 的 Data。最重要的是底下列出的结果组合，旧 Flag 时 Data 可以先变新；看到新 Flag 却读到旧 Data 才会破坏约定。右下绿色例子是双向，X 和 Y 各自先写后读，后文会解释为什么讲座给定的有序场景排除了双方都读到旧值。[讲稿][legacy]

本节开头 的例子先只考虑一个生产设备和一个 CPU。Data 和 Flag 都由设备 DMA 写入主存，CPU 按驱动约定轮询。传统 PCIe 需要限制 Flag 对前序 Data 写的越过。这里说的**排序域**，指适用的事务类别、属性、TC 和转发路径共同界定的一组顺序保证。CPU 看到标志后仍要执行驱动要求的同步，例如在适用的共享 DMA 描述符路径上使用 DMA 读屏障。 [PCI-SIG 讲解第 9–11 页][legacy] · [Linux DMA 内存屏障示例][barrier]

##### PCI-SIG 第 10 页 · 对着原表找 A1a 和 C2

[原件｜PCI-SIG UIO 讲座 · PDF 第 10 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=10) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-10)

上半部分把“有各自信用”与“仍需要排序”放在一起，理由有两个：保护消费者看到的数据、给完成留出前进路径。下半部分把这两个目标落到矩阵。找到行 A、列 1 就是后到 P 对先到 P；找到行 C、列 2 就是后到 C 对先到 NP。观察同一格的 a、b 时还要查它们各自适用的 TLP 和属性条件。[讲稿][ordering]

先沿**列**找到先到的事务，再沿**行**找到后到的事务。交叉格说明后到的事务能否越过先到的事务。

- **A1a（No）**。Data 和 Flag 都是 Posted Write。在这条严格排序规则下，后发的 Flag 不能越过先发的 Data。
- **A1b（Y/N）**。例如后发的是一笔独立的 payload 写，而且满足 RO 的放宽条件，它可以越过先前的 Posted Write。实现也可以让它继续排队。依赖先前数据的 Flag 仍要遵守发布顺序。
- **C2（Yes）**。后到的 Completion 必须具备越过先到的 Non-Posted Request 的能力。比如一笔 NP 因下一级资源不足而停住，正好有个完成可归还接收方的在途资源。如果队列坚持先发前面的 NP，两个方向可能彼此等资源。必须具备这项绕过能力，转发仍要满足完成自己的信用和仲裁条件。

原图为内存访问的简化表。具体 TLP 和属性组合以所用 PCIe Base Spec 修订版的排序规则为准。 [PCI-SIG 讲解第 10 页][ordering] · [PCIe Base 6.2 官方入口][spec-id]

### 5.5 同一发布约定的三种事务顺序

讲座第 11–13 页只改动数据、标志与消费者的放置，就得到了三种不同的后到事务。表里的“推进”指相关前序写必须按规则先推进到允许的位置，保护的是消费者看到的结果。 [PCI-SIG 第 11–13 页的三个例子][producer-cases]

| PCI-SIG 示例 | Data → Flag → 消费 的路径 | 排序保护的那一步 |
|---|---|---|
| **A1a · 后到的是写** | 设备写主存 Data，再写主存 Flag。CPU 先读 Flag，再读 Data | 两笔写都是 Posted。Flag 写不能先越过前面的 Data 写，否则 CPU 可能直接看到 Flag=1 和旧 Data |
| **B1a · 后到的是读请求** | 设备 A 写主存 Data，再向设备 B 的 MMIO 写 Flag。B 收到 Flag 后向主存发 Memory Read | 关键次序发生在 B 的 NP 读请求与仍在路径上的 Posted Data 写之间。若这笔读绕过了相关写，B 的读完成可以带回旧数据 |
| **C1a · 后到的是读完成** | 设备把 Data DMA 写到主存，随后更新自己可经 MMIO 读到的 Flag。CPU 读设备 Flag，设备回送携带新 Flag 的 Completion。CPU 再读主存 Data | 这次跨 PCIe 发布的是携带 Flag 的读完成。它要在适用路径上推进此前设备发出的 Data 写，否则 CPU 可在这些写仍排队时拿到新 Flag |

##### PCI-SIG 第 11 页 · A1a，Flag 写走得过快

[原件｜PCI-SIG UIO 讲座 · PDF 第 11 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=11) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-11)

左侧文字先固定地址和初始值，再说设备最后发 Flag。右图从下方设备沿 Posted 队列向上看主机的排序域和一致性域。右侧地址表中，红色的 Flag 已是新值，排在写队列里的尾部 D0…Dn 对应的部分数据仍旧。左下的非树示意把错误归因到两组写分走不同路径，原本共同的门控看不到另一支路的进度。[讲稿][producer-cases]

##### PCI-SIG 第 12 页 · B1a，另一设备的读走得过快

[原件｜PCI-SIG UIO 讲座 · PDF 第 12 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=12) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-12)

左侧文字把 Flag 移到设备 B 的 MMIO。右图先跟底部 A 到 B 的 Flag，再跟从 B 经 Switch 向主机发出的读。红色读线绕到尚未应用的写前面，右侧地址表因此还有旧值。左下小图把 A 写主存与 B 读主存分成不同路径，提示就算 B 确实已收到 Flag，跨路径读仍须覆盖 A 的前序写。[讲稿][producer-cases]

##### PCI-SIG 第 13 页 · C1a，CPU 的读完成走得过快

[原件｜PCI-SIG UIO 讲座 · PDF 第 13 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=13) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-13)

左侧文字换成 CPU 消费者和设备内的 Flag。右图从 CPU 发出的 MMIO 读跟到设备，再沿红色返回线找携带新 Flag 的 Completion。设备先前发的 Data 写还有一部分留在 Posted 队列里，红色完成却先到 CPU。左下图把数据写和 Flag 的读完成放在不同路径。和第 12 页并排看，保护点从“设备 B 发出的读”移到了“返回给 CPU 的读完成”。[讲稿][producer-cases]

第 9 页还有一个双向同步例子。设备 X 先写 A 再读 B，设备 Y 先写 B 再读 A。在讲座给定的传统有序路径上，如果两边都读到对方的旧值，就要求 X 先于 Y 的写完成读，同时又要求 Y 先于 X 的写完成读，与两边各自的先写后读约束形成环。因此两边同时读到旧值在该例中被排除。这个例子说明写与读的相对顺序同样能承载同步，适用范围取决于上面的排序域和各自的同步约定。 [PCI-SIG 第 9 页设备同步例][legacy]

### 5.6 从同一条路径到队头阻塞

##### PCI-SIG 第 15 页 · 传统规则的规模化限制

[原件｜PCI-SIG UIO 讲座 · PDF 第 15 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=15) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-15)

按正文四组问题读：第一组把全路径排序负担追溯到发起端缺少 Posted 写完成；第二组说单上行端口限制聚合带宽；第三组说独立的 P2P 路径可能少走几跳；第四组把并行路径联系到拥塞和可用性。页末仍要求保留生产者–消费者约定，以及与旧流量共存。RO、IDO 仍可在原排序模型里放宽部分条件，评估时要留在基线里。[讲稿][webinar-motivation]

在传统树形 PCIe 层级里，给定可达的两个位置，事务沿层级上的确定路径转发。多个相关请求经过共同的转发点，队列可以在那里实施前面的顺序规则。若把 Data 和 Flag 任意分送给两条独立路径，快速路径可能在完全看不见慢路径进度时交付 Flag。类似地，B1a 的读或 C1a 的读完成也可能沿另一条路径抵达，原来的顺序门控失去可观察的前序写。要保留发布语义，就需要跨路径传递顺序状态，或让源端显式等到依赖满足。 [PCI-SIG 讲解第 10–15、25 页][webinar-motivation]

顺序约束也会作用于部分没有业务依赖的流量。例如先到的 W0 写慢目标，后到的 W1 写快目标。即使快目标空闲，W1 在同一排序域内也可能要等 W0，这就是一种 **队头阻塞（HOL）**。此时要分别确认快目标是否有资源，以及 TLP 能否合法绕过。传统 PCIe 已有几种手段可以缩小这类等待。 [PCI-SIG 讲解第 15 页][webinar-motivation] · [PCI-SIG UIO ECN][ecn]

| 已有机制 | 作用 | 对照时的约束 |
|---|---|---|
| **RO（Relaxed Ordering）** | 让满足条件的事务越过部分先前事务，例如适合放宽顺序的独立 payload 写入 | 带真实数据依赖的 Flag 仍要遵循发布约定，硬件调度也要实际利用放行机会 |
| **IDO（ID-Based Ordering）** | 按适用的事务身份条件放宽部分排序限制 | 同一身份下的独立流量仍可能耦合。具体例外取决于事务类型和身份字段 |
| **多 VC** | 将适合分开的流量映射到不同的链路流控资源 | 同一通道内的等待、共享的后端队列和物理链路依然需要观察。跨通道的数据依赖需要明确的同步 |

RO 和 IDO 会改变适用的排序约束，多 VC 则改变流量使用的链路资源。PCI-SIG 讲座第 15 页强调，适用范围和部署情况会限制这些手段的效果。这是演讲对问题的描述。服务器已有的具体调优仍要按实际 RID、TC、属性与调度去查，§8.2 会回到同一个快慢流例子。 [PCI-SIG 讲解第 15 页][webinar-motivation] · [Synopsys 的 RO/IDO 调优说明][synopsys] · [Cadence SVC 说明][svc]

## 6. PCI-SIG 原页带读：事务、源端与启用

### 6.1 事务、Tag 和地址

##### PCI-SIG 第 16 页 · 新事务沿用 P、NP、Cpl 三类信用

[原件｜PCI-SIG UIO 讲座 · PDF 第 16 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=16) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-16)

> Source enforces the ordering

看中间的项目列表，UIO 写要回完成，仍吃 P 信用；UIO 读吃 NP 信用；完成走 Cpl。再对着下方表，前两行大多是 Y/N，末行 Cpl 对 P、NP 为 Yes。星号在表下解释，如果完成也被前序请求卡住，等完成释放资源的发起方就可能无法继续。上面的原句要结合 Flag 那行读，源端等本批必要完成后再发依赖操作。[讲稿][uio-flow]

##### PCI-SIG 第 21 页 · 先区分 Tag 位数，再区分标识空间

[原件｜PCI-SIG UIO 讲座 · PDF 第 21 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=21) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-21)

上半部分说在相同 RTT 下，多保留在途操作可以让高速链路有活可发。下半部分列出与传统事务分开、UIO 读写分开、不同 TC 分开三件事。位数说明标识空间的大小；能用多少还受硬件上下文和信用限制。共用写 Tag 时也要按完成范围计账。[讲稿][tags]

Tag 可以理解成发起方在一笔事务发出时贴上的编号。传统 PCIe 演进中有 5、8、10-bit Tag 等模式。讲座第 21 页强调，UIO 在 Flit Mode 使用 **14-bit Tag**，UIO 与普通事务、UIO 读与写、不同 TC 的 UIO 事务分别有相应标识空间。§4.1 的共享写 Tag 是按组计账。能同时用多少编号，仍要看端点的上下文和回包处理能力。 [PCI-SIG 讲解第 20–21 页][tags] · [PCIe Base 6.2 §2.2.6.2][spec-id]

例如希望用大小为 256 B 的读维持 64 GB/s，若设备看到的往返是 1 μs，理想估算需在途约 64 KB，也就是约 **250 笔读**。如果只能保留少量在途读，发完一批后链路就可能等响应。这个数仅演示“目标带宽 × 往返时间”的关系。实际还要考虑读完成分段、信用、队列占用和有效负载率。链路越快或路径越长，越需要有足够的在途工作掩盖时延。 [PCI-SIG 讲解第 21 页][tags] · [Synopsys 的 Tag 深度与吞吐分析][synopsys]

##### PCI-SIG 第 23 页 · 64 B 约束块内更新

[原件｜PCI-SIG UIO 讲座 · PDF 第 23 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=23) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-23)

先看上半页对传统更新粒度的对照，再看下半页 UIO 的两点。单个自然对齐 64 B 块中，本次写实际改动的字节一起变得可见。一次写碰到两个块时，两个块则可先后更新。图文说的对象是可见性粒度，应用仍要检查消费方的同步。[讲稿][granularity]

第 23 页用传统 PCIe 的字节级更新保证作对照。以同一笔对齐的 128 B 写为例，传统非 RO 语义可按地址顺序逐步更新，通用软件不能据此假设整笔或整条缓存行同时变新。UIO 允许先更新后面的对齐 64 B 块，同时保证单块内被改动的字节一起可见。这样更贴近按缓存行组织的目标互连，同时允许两个数据块各自推进。 [PCI-SIG 讲解第 23 页][granularity]

##### PCI-SIG 第 24 页 · 256 B 边界约束一个请求覆盖哪些地址

[原件｜PCI-SIG UIO 讲座 · PDF 第 24 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=24) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-24)

> can’t cross a 256-byte boundary

**256 B 请求边界解决地址路由。** 原句前的默认条件很重要。上面两行先说 CXL 的相邻条带可能归不同硬件；中间才给出 UIO 默认禁止跨界，随后说明 Flit 中 CRC 的封装原因；末尾讨论在合适路径上由软件放宽。放宽仍受 4 KiB、请求长度和目标约束。若 256 B 交错到不同设备，源端要按目标拆分。§9.2 会跟一笔具体地址走过 decoder。 [PCI-SIG 讲解第 24 页][request-boundary] · [Linux UIO 实验说明，请求边界][uio-illustrated] · [CXL 4.0 §9.16][cxl]

### 6.2 源端发布

##### PCI-SIG 第 22 页 · DMA 知道哪一笔是 Flag

[原件｜PCI-SIG UIO 讲座 · PDF 第 22 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=22) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-22)

上半部分把一批 payload 写和它的通知分开。标题所说的 DMA 容易，是因为描述符或引擎本来就知道通知归哪个批次。下半部分把问题换成通用 load/store 和 GPU fence：互连只见 TLP，通常无法从地址推导应用依赖；编程模型因此需要给出同步约定和作用范围。[讲稿][source-order]

**DMA 与可编程访问的区别。** 固定功能 DMA 通常拿到的是一条描述符，方向、缓冲区和最后的通知可以一起交给引擎。可编程的 CPU/GPU load/store 则可能来自多个线程，硬件难以仅凭地址和写入大小判断哪一笔是发布，或者哪几笔共享依赖。GPU 的 fence 可以提供显式同步点，但 fence 的作用范围还要和队列、路径和消费方对齐。过宽的 fence 会把无关流量也纳入等待，过窄的 fence 会漏掉真实依赖。PCI-SIG 提到部分程序依赖较强的 Store 顺序，也提到 C++ 有表达同步的工具。是否能把上层语义落实到 UIO、参加等待的线程与地址范围，都需要设备、驱动或运行时提供相应契约。 [PCI-SIG 讲解第 22、28 页][source-order] · [GPUDirect RDMA 可见性与 CUDA 同步示例][gpu-order]

**轮询和中断各自的发布点。** CPU 轮询 Flag 时，仍按驱动和平台约定读取后续数据，例如使用适用的 DMA 读屏障。若改用 MSI-X，控制器在源端等齐所依赖的 UIO 写入，再发 MSI-X 写。若中间还用 UIO 写了一笔 CQE，且中断依赖该 CQE 就绪，CQE 的成功完成也必须计入通知条件。传统 MSI/MSI-X 本来就依赖适用的 PCIe 排序规则先交付数据写入。UIO 方案增加的是设备侧可直接观察的完成与跨独立路径显式发布的手段，同时让一次完成返回进入通知路径。 [Linux DMA 内存屏障示例][barrier] · [Linux MSI/MSI-X 驱动指南][msi] · [SanDisk 专利中的 CQE 与中断序列][sandisk] · [PCI-SIG Flag 延迟，第 31 页][tradeoff]

### 6.3 Flit 链路、启用和注意事项

##### PCI-SIG 第 28 页 · 先认清部署要查哪几件事

[原件｜PCI-SIG UIO 讲座 · PDF 第 28 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=28) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-28)

按项目分三组读。最上面是 Flit 和选用事务的配置问题；中间对照加载时可释放的排队和空闲时 Flag 多等的往返；最后几行提醒编程顺序、AtomicOps／DMWr 和 Stream IDE 的边界。后面几页分别解释这些条件。[讲稿][enable]

##### PCI-SIG 第 29 页 · 按实际路径逐跳核验 Flit

[原件｜PCI-SIG UIO 讲座 · PDF 第 29 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=29) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-29)

先看中间那行写的是完整的源到目的路径，再看最后一行的软件责任。发起端能以 Flit 发包只是第一跳，沿途每跳、回包方向和目标角色仍要一起核对。[讲稿][enable]

##### PCIe 7.0 讲座第 13 页 · Flit 盒子和 TLP 的边界

[原件｜PCI-SIG PCIe 7.0 讲座 · PDF 第 13 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20PCIe%207.0%20Webinar_Rev5_FINAL.pdf#page=13) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-gen7-13)

**先看链路上的 Flit Mode。** 右侧字节布局把帧内的 TLP 区域与链路控制、CRC、FEC 字节分开，左边的步骤按 Flit 单元说明错误处理。TLP 描述一笔事务，Flit 是线上传输单元。§2.3 的 256 B 约束请求覆盖的地址，和这个实体封装尺寸是两层规则。若从设备出发的链路进入 Flit Mode，后面任一跳只按 Non-Flit Mode 工作，端到端仍无法承载 UIO。 [PCI-SIG 讲解第 24、29 页][request-boundary] · [PCI-SIG Flit 格式讲解][gen7-webinar]

##### PCI-SIG 第 30 页 · 可选能力与每次访问的选择

[原件｜PCI-SIG UIO 讲座 · PDF 第 30 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=30) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-30)

**支持、配置和发包是三个状态。** 上半页说可选，接着把“这一笔什么时候选 UIO”交给 Requester 的实现。地址范围后的疑问号表示一种可能的选择依据。下半页讲 Completer 按收到的事务类型生成相应完成。某设备的主存数据缓冲区可走 UIO，同一功能仍可能按传统 PCIe 访问控制寄存器或发通知。旧设备和传统流量能够共存，混用的真依赖按 §4.2 同步。 [PCI-SIG 讲解第 16、28–30 页][enable] · [Cadence SVC 初始化和软件控制][svc]

##### PCI-SIG 第 32 页 · 表外的 AtomicOps 和 DMWr

[原件｜PCI-SIG UIO 讲座 · PDF 第 32 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=32) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-32)

**哪些访问仍用传统事务。** 上半页列传统 AtomicOps 的 Swap、FetchAdd 和 Compare-and-Swap。这些是不可分割的读改写，一笔 UIOMRd 接一笔 UIOMWr 期间可能有第三方插入访问。下一项 DMWr 是具有自身协议语义的传统事务。末尾是当时的后续工作，具体采用的 Base 版次和 ECN 要另核。 [PCI-SIG 讲解第 28、32 页][system-limits] · [PCI-SIG Base 规范索引][base-index]

##### PCI-SIG 第 33 页 · 按哪条保护路径保持顺序

[原件｜PCI-SIG UIO 讲座 · PDF 第 33 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=33) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-33)

页首从加密状态随传输推进讲起，后面两个端口例子才给出作用范围。从 A 去 B、C 是两条路径；X 和 Z 去同一个 Y 也可属于不同路径。读这两例时，先标出 Stream 的两端，再看第 26 页所说穿过或终结于 RC 的区别。[讲稿][switch-order]

**启用 IDE 时还要按保护路径核对重排。** 讲稿第 26、33 页说明，当时的 Stream IDE 对同一受保护路径有顺序约束。它举例说，从端口 A 分去端口 B、C 的不同路径可以各自排序。若受保护的 Stream 穿过 RC，相应约束仍要跨 RC 保持。若 Stream 在 RC 终结，讲稿不要求将同一个 Stream 的逐路径约束继续带进这个 RC 后端。2026-03-19 的 *IDE TLP Reordering Enhancements* ECN 列出的受影响文档为 **PCIe Base 7.0**。公开索引说明 IDE Escort 为按 Stream 控制的可选机制，会对适用事务增加顺序约束。实现时还要按目标版本核对是否采用该 ECN，以及实际 Stream、事务类型和 Sub-Stream 的放行条件。 [PCI-SIG 讲解第 26、33 页][switch-order] · [PCI-SIG IDE 重排 ECN 官方索引][ide-ecn]

## 7. 排序职责、设计复杂度与资源转移

##### PCI-SIG 第 20 页 · 先看收益各落在哪一层

[原件｜PCI-SIG UIO 讲座 · PDF 第 20 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=20) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-20)

这页是后面几页的目录式总结。Tag 解决在途并发，64 B 是单块可见性，256 B 交错涉及地址路由。DMA 能用描述符识别依赖，而多路径与 Switch/RC 简化涉及互连实现。把每项对应到不同部件，才能看清加快一段时会不会给另一段增加压力。[讲稿][tags]

##### PCI-SIG 第 26 页 · Switch 的顺序门控与 RC 的内部翻译

[原件｜PCI-SIG UIO 讲座 · PDF 第 26 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=26) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-26)

上半页的共享总线比喻描述传统 Switch 必须维护可观察的先后关系。下半页换到多 Socket RC，外部 PCIe 排序与 CPU/GPU 内部一致性规则要衔接。最后两个缩进按 Stream IDE 是否穿过或终结于 RC 分情况。逐笔算主机内部往返时，要保留一致性工作，并把入口写缓存当成实现选择。[讲稿][switch-order]

传统 Posted Write 把 Data → Flag 顺序的一部分交给了路径上的组件。一个 Switch 即便有相互独立的输出端口，也可能必须限制后到事务的转发，以免形成可见性错误。UIO 允许数据请求在不同队列和路径上独立推进，由 Requester 在最终发出依赖操作前收齐所需 Completion。**转移的是依赖执行权和部分排队压力。目标缓存行的一致性所有权仍由目标一致性协议决定。** [PCI-SIG 讲解第 16、26、31 页][uio-flow] · [Switch 与 RC 排序][switch-order] · [源端等待][tradeoff]

讲座说 Legacy Switch 从排序角度像共享总线，指的是相关事务要满足一个可观察的先后关系，即使实现有多个物理出端口和并行缓冲。举例说，若一个出口的慢写和另一出口的后继写受同一顺序约束，仲裁必须知道慢写是否已经推进到所需的位置。UIO 写 A、B 的完成分别返回，转发器可以在各自有资源的情况下先送出 B。若目标换成主机内存，RC 还要把 PCIe 事务映射到 CPU/GPU 的内部一致性消息。省下的可能是跨出口或跨 Die 的顺序协调，下一节会逐笔数它和缓存一致性各自的消息。 [PCI-SIG 讲解第 16、26 页][switch-order] · [PCI-SIG 双 Socket 案例，第 17 页][dual]

| 部件 | 可能简化或加速的工作 | 转入的状态、资源或约束 |
|---|---|---|
| **PCIe Switch** | UIO 通道里的独立流可由各 egress 自行调度，减少需要跨端口协调的排序门控。慢端口有机会只拖住经过自己的流 | 需要 UIO VC 的映射、流控和混流验证，保证请求拥塞时 Completion 仍能前进。物理缓冲和仲裁策略决定背压能否继续蔓延。启用 IDE 时还需检查 §3 的版本和 Stream 条件。 |
| **RC / I/O Bridge** | 允许减少为传统 PCIe 顺序语义做的跨 Home、跨 Die 协调，把请求更早送到目的地。收益取决于原有 RC 的排序范围和内部路由 | 需要衔接 PCIe 请求与内部完成，在满足目标可见性条件后返回 Completion。回包排队、错误状态、IOMMU 和内部一致性路径仍需处理，传统流量仍走其既有语义 |
| **Requester / DMA 引擎** | 已知依赖的 DMA 批次可并行发出，某批数据处理完即可推进该批的通知。独立批次可以相互重叠，隐藏部分 RTT | 增加请求关联、完成计数、错误与超时处理，以及发布依赖的状态。小批次或频繁 fence 直接暴露完成往返，批量并发则增加在途占用 |
| **Completer 与软件** | Completer 可以按目标的可见性条件完成各笔独立事务，软件能根据设备角色和地址选择适用路径 | Completer 需要处理写回包和读返回的拆分规则。软件或固件需要发现并配置路径、选择使用范围，并协调异常、复位及回退 |

PCI-SIG 的公开材料同时列出了 Switch/RC 排序简化和更长的源端 Flag 关键路径。Cadence 的控制器设计摘要给出了一个具体工程方案：用链表组织共享流控下的接收缓冲，减少接收缓冲的容量需求，并分析数据通路宽度和实现时钟。另一份验证摘要列出了完成拆分/合并和事务 ID 的检查项。这些资料支持**局部排序逻辑有简化空间，端点和验证承担新增工作**的判断。摘要缺少可复核的硅面积、缓冲大小或量产功耗对照。 [PCI-SIG 讲解第 26–33 页][switch-order] · [Cadence 控制器设计摘要][controller-talk] · [UIO 验证议题][cadence-talk]

**性能收益的条件。** 在快慢目标混流下，只有快流确实在等待慢流的顺序条件，去掉该约束才可能降低快流的尾延迟。若快流等的是同一个饱和的内存控制器、全局共享缓冲或物理出端口，UIO 仍会遇到资源冲突。读取跃过无关写入有机会降低加载后的读延迟。与此同时，写 Completion 和读 Completion 竞争反向链路，可能让回包端成为新的瓶颈。批次足够多时，可用独立事务覆盖往返。14-bit Tag 及读写、TC 间的独立标识空间提供了发挥空间，实际并发还受端点上下文、链路信用和返回吞吐限制。 [PCI-SIG 讲解第 21、28、31 页][tags] · [UIO 的系统限制][enable] · [Synopsys 的 RTT 与 Tag 深度说明][synopsys]

![图 4：UIO 将发布依赖与回包跟踪交给 Requester，目标 HA 继续处理一致性](./assets/diagrams/ordering-transfer.svg)

##### PCI-SIG 第 31 页 · 本批 Flag 与其他流量看到不同的延迟

[原件｜PCI-SIG UIO 讲座 · PDF 第 31 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=31) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-31)

> UIO moves this latency around

上半页比较等待位置，传统路径较早接收 Flag，继而在互连或目标保证次序；UIO 要等数据完成返回后才发 Flag。末尾转到并行度与目标端实现。因此本批空载通知可能更晚，另一条独立流却能先前进。[讲稿][tradeoff]

单独看一批 Data → Flag，UIO 的发布最早要等到本批**最晚一笔必要成功完成到达 Requester**，再经历 Flag 自己的传输。Legacy 可以在源端早送出 Flag，由互连或目标约束它何时对消费者可见。收益因此可能出现在另一条独立流上，例如本地读先返回，当前批次的通知却更晚。评估总带宽时，给请求端留出大致为“目标吞吐 × 需要覆盖的往返时间”的在途数据量只是流水估算，还要校验 Tag、处理状态、Credit 以及反向链路上实际返回多少 Cpl。 [PCI-SIG 讲解第 21、31 页][tags] · [Requester 等待 Flag 的分析][tradeoff]

## 8. 服务器 CPU、跨 Socket 与 Chiplet

先固定 §7 的慢写与快流，再把慢写的目标地址放到另一颗 CPU 的内存域。§8.1 逐笔对照同一写的三条路，§8.2 把快流加回来，§8.3 再看公开模型给出的负载结果。 [PCI-SIG 讲解第 17、26 页][dual] · [Arm / Broadcom OCP 讲稿][ocp-model]

### 8.1 PCI-SIG 双 Socket 示例与 Direct Home 对照

先固定一张双路服务器拓扑和一笔写。NIC 的这条 PCIe 链路训练在 **Socket 0 的 Root Port**，DMA 目标 D0 经地址翻译后由 **Socket 1 的 Home Agent（HA）** 负责。Root Port/Root Complex（RC）接收进入主机的 PCIe 事务，并将主存访问转换为内部请求。HA 按系统地址负责该行的一致性事务，可以借助目录或 snoop filter 确定应访问哪些代理。D0 的 Home 决定请求由哪里主持，当前持有 D0 最新数据的缓存代理则可能在另一个 Socket。 [PCI-SIG 双 Socket 示例，第 17 页][dual] · [Arm CHI 按地址选择 Home Node 示例][arm] · [Arm CoreLink Home Node 手册][arm-ccn]

#### 同样经过 Socket 0 的入口，后端可以走不同路径

![双路拓扑对照，展示 Socket 0 单入口直达 Home、Socket 1 独立入口和 PCIe P2P 三种连接](./assets/diagrams/socket-ingress-topologies.svg)

| 拓扑或地址条件 | D0 如何到达目标 | 必须保留的路径或前提 |
|---|---|---|
| **同一条 NIC 链路接到 Socket 0，目标仍是 Socket 1 主存** | NIC → RP0 / RC0 → 地址翻译与访问控制 → Socket 0 的 I/O 互连入口 → 跨 Socket fabric → HA1 | 固定这条物理链路就固定了 PCIe 首跳。Socket 0 可只做协议终结、地址处理和转发。CPU0 核无需搬运数据，也无需在 Socket 0 分配一致性写缓存 |
| **NIC 的另一条独立主机链路接到 Socket 1，业务走该入口** | NIC 的该功能或端口 → RP1 / RC1 → HA1 | 这是从物理入口开始就靠近 Home 的另一种拓扑。需要 NIC、板级布线、相应主机功能或域以及软件选路支持。包由接在 RP0 的那条链路发出时，不能靠目标地址自动切换到 RP1 |
| **NIC 仍接 Socket 0，缓冲区改为归 HA0** | NIC → RP0 / RC0 → HA0。若消费核在 Socket 1，远端访问发生在后续 CPU 一侧 | NUMA 放置改变了 DMA 数据的归属。在同一地址、同一消费拓扑下谈 UIO 增量时，应固定这项条件 |
| **目标换成另一设备的 BAR，拓扑支持 Switch 内 P2P** | NIC → PCIe Switch → 对端 Endpoint。若策略重定向上行，路径随 ACS、路由及主机支持而变 | 此时目的地是对端设备地址。原例的 Socket 1 主存由系统地址归属及主机互连访问，Switch 本地转发需要另一个可达目标 |

首行就是“从 Socket 0 入口直接去 Socket 1”的设计。入口与 Home 间可以有暂存和流控，关键是是否在 Socket 0 **取得缓存行所有权并更新一份可写副本**。这个决策和 NIC 发出 Legacy MWr 还是 UIOMWr 是两项不同的设计变量。下面的三种实现都固定同一个 RP0 和 HA1。换成独立入口或重新放置内存时，比较变量也随之改变。 [PCI-SIG 双 Socket 与多端口例图，第 17–18 页][dual] · [Arm CHI 地址映射示例][arm] · [Linux PCI P2PDMA 的设备侧路由条件][linux-p2pdma]

#### 固定 RP0 与 HA1 后，逐笔追踪同一写

##### PCI-SIG 第 17 页 · 左图数两个往返，右图跟完成返回

[原件｜PCI-SIG UIO 讲座 · PDF 第 17 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=17) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-17)

> Write Cache (Wr $)

两图都从各自底部的 **PCIe Device A** 开始，D0 归 CPU 1。Device B 画的是另一个根端口上的设备，本笔路径不经过它。左图的 CPU 0 中，灰色 Posted Queue 模拟传统排序域，黄色 Wr$ 是入口写缓存，LLC 和 DRAM 标的是处理一致性和存储的部件。沿编号读，① 入队，② 向 CPU 1 取得所有权和数据，③ 在 CPU 0 更新，④ 写回 CPU 1，等内部完成释放写缓存。下方的“两次”数的是②和④。

右图保留 CPU 0 的 PCIe 入口，正向②却把写送给 CPU 1，③由目标写入并向入口返回完成，④再经 PCIe 回 Device A。下方说明把 Flag 的在途跟踪留给设备。讲稿的比较同时改变了写入位置和排序方案，下面加入 Legacy Direct Home 作为同路由对照。[讲稿][dual]

左图的黄色 **Wr$** 是入口侧的一致性写缓存。既然设计选在 Socket 0 修改 D0 的缓存副本，Socket 0 就必须先向 Home 取得准许写入的所有权。图中还返回了旧数据，供本地修改副本使用。获取所有权也可能发生在这笔写真正获得 Posted 队列释放资格以前。若在更新前因竞争失去该副本，示例要求重做获取。之后这份本地更新再按该例的缓存策略写回 Home，由内部完成释放入口项。PCI-SIG 没有给出选择这种写缓存的产品动机。吸收入站突发或合并小写是可能的设计理由，属于推断。**Legacy PCIe 规定对外的排序和可见性条件，入口 Wr$ 和何时写回由平台设计决定。** [PCI-SIG 双 Socket 示例，第 17 页][dual] · [PCI-SIG RC 与 Switch 排序讨论，第 26 页][switch-order]

右图的关键变化是 Socket 0 发送的是写本身。由 Socket 1 的一致性路径更新 D0，再把内部完成传回 RC0，RC0 向 NIC 回 UIOWrCpl。Root Port 仍在 Socket 0。下表的 B 也把写直接交给 HA1，但保留 Legacy 对外语义。A、C 来自公开案例，B 是同拓扑下的架构推断。图中的跨 Socket 往返只数明确画出的数据与返回。 [PCI-SIG 双 Socket 示例，第 17 页][dual]

| 观察点 | A · Legacy + 入口 Write Cache（PCI-SIG 示例） | B · Legacy + Direct Home（架构推断） | C · UIO + Direct Home（PCI-SIG 示例） |
|---|---|---|---|
| **1. NIC → Socket 0** | Posted MWr 进入传统队列，Socket 0 为 D0 分配入口 Write Cache 项 | 同样是 Posted MWr，RC 确定目标 HA 并保留适用的 Legacy 排序约束 | UIOMWr 进入 UIO 请求队列，NIC 建立在途完成记录 |
| **2. 首笔跨 Socket 请求** | Socket 0 请求所有权，Socket 1 回所有权及数据 → **往返 1** | Socket 0 把写本身送到 Socket 1 HA。内部确认和顺序协调由实现决定 | Socket 0 把 UIO 写对应的内部请求直接送到 Socket 1 |
| **3. 更新位置** | 等到满足顺序且仍持有可写副本时更新 Socket 0 的入口缓存。示例中该副本若被 snoop 取走，可能重新获取 | HA1 主持一致性操作，写入在目标可见性路径上推进 | HA1 同样主持一致性操作，写完成按 UIO 条件返回 |
| **4. 返回与资源释放** | Socket 0 向 Socket 1 写回 → Socket 1 回内部完成 → **往返 2**，Socket 0 释放入口缓存项 | 无入口缓存写回步骤。平台仍可能需要内部完成、信用返回或可见性同步。跨 Socket 消息数需要实测或内部设计资料 | Socket 1 完成写入后返回 Socket 0 → **示例中的一组写与返回**，Socket 0 再把 UIOWrCpl 发给 NIC |
| **5. 后续通知** | NIC 发出的 Legacy 写无逐笔事务层 Completion，路径按照适用的顺序规则约束通知 | 同 A。Release 的实现位置可以改变，顺序契约仍由平台兑现 | NIC 等该通知所依赖的 UIO 写成功完成，再发 Flag 或 MSI-X |

![图 5：同一笔远端写的三种流向，Legacy Direct Home 的内部返回以虚线表示](./assets/diagrams/socket-three-paths.svg)

#### 同步的三个层级

**地址处理。** 先把该 NIC 功能发出的 I/O 地址解释为平台允许访问的系统地址。某些路径可能在发包前已获得翻译，也可能在 Root Complex 侧命中翻译缓存或发起翻译。之后按系统地址选 Home。PCIe 首跳的 RC 和一致性域内的终点由两套规则决定。本文的 S0、S1 都指 Socket，RC0、HA1 是各自功能的逻辑位置。HA 在芯片内具体分布仍取决于产品。 [Arm CHI 地址映射示例][arm] · [Arm / Broadcom OCP 第 9 页的地址翻译与主机互连模块][ocp-model]

**缓存一致性。** 在本例的可缓存目标、平台提供 I/O 一致性的前提下，HA 需要让相应写入与 CPU 等其他代理对同一行的访问正确串行化。必要时，HA 向可能持有这行的缓存代理发 **snoop**，询问状态、要求副本失效，或取得最新数据。下面三种初始状态属于一致性机制推演。公开讲稿只画了入口取所有权、写回及目标侧完成，精确的 snoop opcode、返回路由和取数点需查平台实现。 [PCI-SIG 双 Socket 示例，第 17 页][dual] · [Arm CoreLink Home Node 与 snoop filter][arm-ccn] · [Intel DDIO 一致性与 LLC 路径资料][ddio]

![同一远端 HA 上无已缓存副本、有干净共享副本和远端存在脏 owner 三种一致性情形](./assets/diagrams/socket-home-coherency.svg)

| HA1 处理 D0 时的状态 | 直达 HA1 后还可能发生的工作 | 跨 Socket 含义 |
|---|---|---|
| **目录确认无相关缓存副本，且写完整行** | 若平台能直接接收全行覆盖，可能无需为旧字节取数。仍要让这笔写在 Home 正确串行化，并按规则提交到缓存或内存 | 往往更接近原图右侧。请求跨 Socket，内部完成和协议返回是否各自跨越按实现追踪 |
| **存在干净共享副本** | 写入前后按协议失效相关副本并收齐所需响应。全行覆盖可以避免取旧数据，已有共享副本仍可能需要处理 | 若共享者在 Socket 0，HA1 可能向 Socket 0 发 snoop。只在 Socket 1 也可能增加目标侧延迟 |
| **另一代理持有脏副本，写仅覆盖部分字节** | 旧的未覆盖字节必须保留。HA 可能需要让脏 owner 交回数据或参与合并，并处理对应的权限变化 | 脏 owner 若在 Socket 0，可能另有跨 Socket snoop 与数据或确认返回。全行写能否省掉旧数据转移取决于协议和竞争状态 |

**发布顺序。** 即便 HA1 能独立处理 D0，DMA 写入与后发的 Flag 仍有依赖。对 B，RC/互连可用按排序域的跟踪、目标确认或其他等效设计，让必要依赖成立。内部确认的形式和次数是实现细节，PCIe 线上对 Legacy MWr 无逐笔写 Completion。对 C，Requester 等该批 UIO 写成功完成再发 Flag。消费者还要按 CPU/GPU 的同步契约读取。snoop 是为同一地址的缓存协议服务，收齐依赖完成是为了让不同地址或路径上的生产者与消费者正确交接。 [PCI-SIG 第 16、22、26、31 页][uio-flow] · [Legacy 与 UIO 发布时序][tradeoff] · [Linux DMA 同步][barrier]

**对照时的归因。** A → B 去掉了原例中 Socket 0 的远端取所有权和本地更新后的写回，改送写请求本身。B → C 共同保留这项路由优势。剩余差异来自 Legacy 顺序域能否让独立事务推进、内部可见性确认怎样传播，以及 UIO 完成返回和通知新增多少关键路径。若同一个 HA、链路或内存控制器已经饱和，或长尾来自上述脏 owner 处理，改用 UIO 仍需支付这些代价。PCI-SIG 的两次往返对一组请求与返回只描述图中这两套实现。 [PCI-SIG 双 Socket 示例，第 17 页][dual] · [§8.3 的负载模型][ocp-model]

### 8.2 Direct Home、RO、IDO、多 VC 已有时的残余场景

**同 RID、同 TC 的快慢写混合（架构推断）。** 例如同一 NIC 功能交错发出远端 payload 写 W0、本地队列写 W1 和本地 WQE 读 R2。三者的缓冲区独立。Direct Home 选对目标 HA 后，如果 RC 仍让 W1 或 R2 等 W0 达到某个有序释放点，就会出现可归因于排序的 HOL。RO 能否放行取决于 TLP 组合、属性和实际调度。若因设备队列的发布契约无法为相关流量分配合适的 RO，且同一 RID/TC 无法利用 IDO 或 VC 再隔离，§4 的显式依赖才可能释放余量。如果 W1 和 R2 早已绕过 W0，或它们卡在同一个共享物理出口与信用队列，就应把剩余等待归到相应资源。好区分的观测量是快流 P99、入口有资源但被排序门控的周期，以及返回侧 Cpl 占用。 [PCI-SIG ECN][ecn] · [传统排序示例][ordering] · [Synopsys RO/IDO 说明][synopsys]

| 固定同一组快慢流后改变什么 | 关键路径会怎样改变 |
|---|---|
| **保留同一 RC，按目的地排队，并让可放宽的事务使用 RO** | 已具备合法绕过机会的独立快流可以立即进入本地目标。若剩的是共用入口或网络资源，给请求另分队列也要看是否真有独立的调度与信用 |
| **改变流量身份或通道** | 对可以分属不同功能或通道的流，IDO 与多 VC 可能解除部分耦合。若原来共享同一条工作队列且通知覆盖多类数据，跨通道以后仍要建立发布依赖 |
| **维持现有放置，把具备依赖跟踪的流改用 UIO** | 独立的 W1、R2 有机会不再等待 W0 的传统顺序释放。若 W1 实际是 W0 的 Flag，它就有真依赖，Requester 仍应等 W0 完成后才发 |
| **改变 NIC 入口或缓冲区放置** | 有机会直接去掉远端 DMA 的一段物理路径，但可能把流量推到远端消费者或失去原来的内存局部性。比较这项优化时，单独记它改变了哪些位置 |

这些是同一场景的设计对照。区分原因的一种办法是同时看 W0 的目标服务延迟、W1/R2 在 RC 有可用资源时仍被排序门控的周期、以及 NIC 上从最后一个 Data Cpl 到发出 Flag 的时间。单个总吞吐值无法给这三段归因。 [PCI-SIG 排序规则与双 Socket 案例][ordering] · [Arm / Broadcom 慢写与独立读建模][ocp-model]

**分布式 I/O Die 或多 Chiplet。** 当多个入口或 HA 之间需要维持同一传统排序域，顺序标记和可见性确认可能跨 Die 传播。UIO 可以缩小适用流量的协调范围，但把更多完成压力放到目标及返回网络上。如果瓶颈已经落在共用的 Die-to-Die 物理出口，或者同一个 HA 的数据端口，单独改顺序规则对吞吐帮助有限。PCI-SIG 把 Chiplet/SMP 列为排序简化方向。PCI-SIG 2025 议程还记录了 Arm 工程师用设备＋主机模型分析内存路径，公开摘要提供研究方向，未公开可引用的模型结果或产品实测。 [PCI-SIG 讲解第 26 页][switch-order] · [Arm 内存路径模型议程][arm-model]

##### AMD 白皮书第 12 页 · 图 6 的单路与图 7 的双路

[原件｜AMD EPYC 9005 白皮书 · PDF 第 12 页](https://docs.amd.com/api/khub/documents/UIqhAbjRhgnzgzzdVU4pUw/content#page=12) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-amd-12)

先看左侧图 6，单个 I/O Die 把 DDR5、CCD 与 PCIe 入口连在一起。再看右侧图 7，上方 G 链路接到另一颗处理器，两侧外接 PCIe 与 DDR5 仍落在各自的 I/O Die。页上的端口分配说明了连线可用资源，未给出某笔 DMA 的内部顺序或完成位置。[AMD 白皮书][amd-topology]

##### AMD 白皮书第 13 页 · 图 8 的四个 NUMA 局部域

[原件｜AMD EPYC 9005 白皮书 · PDF 第 13 页](https://docs.amd.com/api/khub/documents/UIqhAbjRhgnzgzzdVU4pUw/content#page=13) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-amd-13)

左上图用不同颜色标出 NPS=4 的区域。沿单一区域看 CCD、I/O Die 与它更近的 DDR5 控制器，就能理解同一 Socket 内也有距离差异。邻近说明讨论的是内存局部性；右栏进一步讨论可靠性等平台特征。图能为布线和放置提供真实产品对照，UIO 启用和事务路径仍需另查。[AMD 白皮书][amd-topology]

**具名平台的传统对照。** NVIDIA Vera 指南给出远端 Socket P2P 写的上限。原句里的关键限定是 “54 GB/s per destination x16 PCIe instance”。图里的来源和目标都是 PCIe 端点，所以这里对照的是**写设备窗口**，而 §8.1 研究的是**写 CPU 一侧的主存**。 [NVIDIA Vera I/O 手册，PCIe Peer-to-Peer Bandwidth][vera-bandwidth]

![Vera 指南原图，两个远端来源写入同一个目的端](https://docs.nvidia.com/dccpu/vera-perf-tuning-guide/_images/vera-pcie-p2p-remote-write-shared-dest.png)

**同一个目的端。** 先在 Socket 0 一侧找两条写流，沿两样颜色的路径越过中间 C2C，再看 Socket 1 一侧的收敛点。两条流写同一个 x16 实例时，54 GB/s 是到达该实例的合计上限。 [NVIDIA Vera 手册，汇聚图][vera-shared]

![Vera 指南原图，两个远端来源写入不同的目的端](https://docs.nvidia.com/dccpu/vera-perf-tuning-guide/_images/vera-pcie-p2p-remote-write-separate-dest.png)

**不同的目的端。** 前半仍需经过 C2C，右侧路径各自到不同 x16 实例。对照上一图，变化在接收端的归属，指南按目的端分别计算上限。 [NVIDIA Vera 手册，分流图][vera-separate]

![Vera 指南原图，同 Socket 内的对等写不越过 C2C](https://docs.nvidia.com/dccpu/vera-perf-tuning-guide/_images/vera-pcie-p2p-local-write.png)

**同 Socket 对照。** 第三图的起点和终点都在 Socket 1，从 PCIE_5 的 OCU 经片上 UCF_SOC 接到 PCIE_0 的 EPOC。路径留在一侧，指南列为可跑满 x16 Gen6。紧接着的表也把远端读单独列出，54 GB/s 这个限制只写在远端写那一行。下一节 Relaxed Ordering 才讨论跨 Socket 如何维护排序、RO 怎么配置。先读两节各自定义的量，再对照物理路由上限与事务排序开销。具名平台的 UIO 启用和对照数据待核实。 [NVIDIA Vera 手册，本地写图][vera-local] · [NVIDIA Vera 手册，PCIe Relaxed Ordering][vera-ro]

### 8.3 Arm / Broadcom OCP 模型的基线与限制

**工作负载和对照组。** 2025 OCP 讲稿将设备端 TX / RX 引擎接到包含 Root Port、地址翻译、一致性互连和内存的主机模型。TX 包括顺序小读 WQE、随机且大小可变的 payload 读、顺序小写完成条目。RX 包括顺序小读 WQE、随机且大小可变的 payload 写、顺序小写 CQE。第 10–12 页的两组标签为 **Strict** 和 **UIO**。Strict 模型让较慢的写入约束无关读请求的返回，UIO 模型让这些引擎按独立的顺序流推进。这是一组设备加主机的模型对照。讲稿也把 UIO VC3 与保留的严格流量 VC0 并存列为系统约束。 [Arm / Broadcom OCP 讲稿，第 9–13 页][ocp-model]

这里可以把 §8.2 的 W0 理解为图中的慢 RX Payload Write，把 R2 理解为另一引擎读取下一份工作或发送数据的请求。设备处理不同的包或工作项时，下一份工作项不一定依赖上一份 RX 数据完成。Strict 中这种无关读仍可能受顺序门控。把流量拆成独立顺序流后，等待仍会落在本批必须完成的数据和通知上，但另一引擎有机会继续取数。这是为什么模型要同时看读应答延迟、写可见性和总吞吐。 [Arm / Broadcom OCP 讲稿，第 9–13 页][ocp-model]

##### OCP 第 9 页 · 左侧是主机模型，右侧是六类事务

[原件｜Arm / Broadcom OCP 讲稿 · PDF 第 9 页](https://www.dropbox.com/scl/fi/03wvntautchmpb5kz46kv/7236-PCIe-7.0-Enhancements-for-high-speed-I-O-connectivity-for-OCP-server-Infrastructure.pdf?rlkey=7q7mba52hpqk1vgxnk4jl2dkb&raw=1#page=9) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ocp-9)

先看左半，设备经 Root Port、地址翻译、一致性互连访问内存，也画了另一根端口和目标设备。右半绿色框才是被比较的工作流。TX 紫箭头自上向下，先读 WQE，再读 payload，最后写完成。RX 紫箭头自下向上，先读 WQE，再写 payload，最后写 CQE。绿箭头区分读写方向，框内的大小和顺序属性解释了为何六项流的延迟表现会不同。[模型讲稿][ocp-model]

**延迟与吞吐的观测口径。** 延迟图给读标的是设备看到的 RTT，给传统 Posted Write 标的是从交付到 **Global Observability** 的区间。两者的起止点不同。图中值得关注的是 **慢写是否拖住无关读的返回**。吞吐图横轴是总缓冲区地址空间（MiB），表示这次模型扫描的地址范围。小地址范围时两条曲线都在约 107–108 GB/s。靠近图中 60K MiB 刻度时，UIO 约 90 GB/s，Strict 约 73 GB/s。这些是按图估读的模型吞吐。横轴表示地址范围，讲稿未给出发生瓶颈的某一级硬件缓冲容量。讲稿同时指出，WAW 依赖较多时，UIO 性能可能下降，端点的流水需要覆盖写返回延迟。 [Arm / Broadcom OCP 讲稿，第 10–13 页][ocp-model]

##### OCP 第 10 页 · 先认横轴测的是哪一段

[原件｜Arm / Broadcom OCP 讲稿 · PDF 第 10 页](https://www.dropbox.com/scl/fi/03wvntautchmpb5kz46kv/7236-PCIe-7.0-Enhancements-for-high-speed-I-O-connectivity-for-OCP-server-Infrastructure.pdf?rlkey=7q7mba52hpqk1vgxnk4jl2dkb&raw=1#page=10) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ocp-10)

从表头逐列看六项流。中间绿色箭头从慢 RX payload 写指向多个读，表示 Strict 模型里写的延迟约束本来独立的读。下方两个绿色框是不同计时口径：设备端读 RTT、Posted 写从交付到全局可见。先在同类读之间比较，别把两种口径当成同一个 RTT。[模型讲稿][ocp-model]

##### OCP 第 11 页 · 用同一列比较 Strict 与 UIO

[原件｜Arm / Broadcom OCP 讲稿 · PDF 第 11 页](https://www.dropbox.com/scl/fi/03wvntautchmpb5kz46kv/7236-PCIe-7.0-Enhancements-for-high-speed-I-O-connectivity-for-OCP-server-Infrastructure.pdf?rlkey=7q7mba52hpqk1vgxnk4jl2dkb&raw=1#page=11) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ocp-11)

上排蓝色是 Strict，下排橙色是 UIO。选例如左端 TX WQE Fetch，沿同一列从上往下比较延迟分布。右侧绿色说明框把变化归到各引擎可以独立推进。Write 栏仍要按讲稿给出的可见性或完成范围解释。[模型讲稿][ocp-model]

##### OCP 第 12 页 · 地址范围扩大后再看吞吐差距

[原件｜Arm / Broadcom OCP 讲稿 · PDF 第 12 页](https://www.dropbox.com/scl/fi/03wvntautchmpb5kz46kv/7236-PCIe-7.0-Enhancements-for-high-speed-I-O-connectivity-for-OCP-server-Infrastructure.pdf?rlkey=7q7mba52hpqk1vgxnk4jl2dkb&raw=1#page=12) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ocp-12)

横轴是总缓冲区地址空间 MiB，纵轴是模型带宽 GB/s。先看左侧较小地址范围的两条线重合，再看右侧蓝色 Strict 更早下降。前文数值来自这个轴的估读，地址空间不等于硬件缓冲容量，也不能直接说明 NUMA、缓存、队列或链路哪一个先饱和。[模型讲稿][ocp-model]

##### OCP 第 13 页 · 把代价放回模型收益旁边

[原件｜Arm / Broadcom OCP 讲稿 · PDF 第 13 页](https://www.dropbox.com/scl/fi/03wvntautchmpb5kz46kv/7236-PCIe-7.0-Enhancements-for-high-speed-I-O-connectivity-for-OCP-server-Infrastructure.pdf?rlkey=7q7mba52hpqk1vgxnk4jl2dkb&raw=1#page=13) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ocp-13)

> Endpoints now track reads and writes

上半页说端点新增写入完成跟踪，VC3 与 VC0 并存。下面两组分别提醒混合拓扑的系统配置复杂度，以及写后写依赖多时可能出现性能下降。读完这一页，再区分第 12 页选定负载的结果与目标平台尚待验证的增量。[模型讲稿][ocp-model]

**可外推的边界。** 模型支持一种可检查的机制：严格排序域里，慢写的可见性长尾能传播到独立读。公开页没有给出足够信息重建请求分布、队列和完成预算，也没有以 §8.1 的 Legacy Direct Home 为基线逐项控制 RO、IDO、多 VC、NUMA 和目的地调度。在优化 Legacy 上仍有多少负载触发同类门控，需要目标平台证据。讲稿中的曲线归为**模型结果**，当前没有从这组曲线推导产品收益、DPDK 包速率或跨 Socket 增量。 [Arm / Broadcom OCP 讲稿，第 9–13 页][ocp-model]

## 9. 有明确机制或公开案例的工作负载

主存案例中，Home 位于 CPU 互连内。下面依次把目标换成另一块 GPU 的显存、CXL 设备上的 HDM，以及 SSD 写回的主机队列。判断顺序相同：先定位发起端和地址，再找通知交给了谁、该等哪种完成。

### 9.1 GPU ↔ GPU 的 PCIe 多路径传输与完成通知

这是**候选用例**。两块 GPU 之间搬运权重或张量时，参与方是源 GPU 的传输引擎、可能存在的 PCIe Switch 和目标 GPU 的显存。先固定复制方向、地址可达性以及实际使用的互连，再判断是否有两条可用路径，以及分片到达后由谁通知消费者。

![两种 GPU 数据路径，PCIe P2P 经 Switch 转向对端地址窗口，NVLink 经 GPU 自身互连](./assets/diagrams/gpu-p2p-path-options.svg)

**从一条可用路径开始。** 在 GPU A 的复制引擎向 GPU B 写这一实现里，驱动先建立对端可达的地址窗口。复制引擎读源显存后，把写 TLP 发往映射到 GPU B 的地址。若 Switch 和平台允许下游端口间转发，数据可以在 Switch 内转向 GPU B，最终由 GPU B 的 I/O 与内存路径更新目标缓冲区。若实际路径被配置为上行，或两个设备跨不同 Root Port，要求 Host Bridge 的 P2P 路由与访问控制也支持该目标。设备、驱动还可以选源端写、目的端拉读，或者按拓扑选 NVLink。后面的分片完成图只对应**源端以 UIO 写推送**这一情形。 [NCCL GPU P2P 与拓扑][nccl] · [NVIDIA GPUDirect 地址映射及拓扑说明][gpu-order] · [Linux PCI P2PDMA 的路径条件][linux-p2pdma]

具名系统上，要区分 **GPU 间走 NVLink/NVSwitch** 与 **GPU 间实际走 PCIe P2P**。NCCL 的平台文档说明两者都可作为 P2P 路径，选择取决于拓扑与运行时。若代表性流量已经走 NVLink，PCIe UIO 对这段传输缺少直接作用点。若通过 PCIe 且只有一条有效路径，收益要从该路径上仍存在的排序阻塞或显式完成需求中找。 [NCCL GPU P2P 与拓扑][nccl]

**从一条路径扩展到两个可传输的分支。** PCI-SIG 第 18 页给出两个尺度。一是设备有多个主机端口，可以就近走去目标的链路，从源头减少部分跨 Socket 或跨 Die 流量。二是加入独立的设备间链路或多台 Switch，让两端有潜在的对等路径，省掉中间跳数或分摊流量。套到 GPU ↔ GPU 搬运，可以让两个引擎或端口分别写独立的 tensor 分片。 [PCI-SIG 讲解第 18、25 页][multi-path]

[原件｜PCI-SIG PCIe 7.0 讲座 · PDF 第 6 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20PCIe%207.0%20Webinar_Rev5_FINAL.pdf#page=6) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-gen7-6)

**先读 PCIe 7.0 讲座对 AI 流量的分层。** 右侧列出四种边界。第 1 类是节点内 CPU、GPU、内存和 I/O 设备，常见事务是 DMA。第 2 类是多颗 CPU 的 SMP 一致性互连，讲稿在此提到的是 PHY。第 3 类是机架内 **scale-up**，强调 load/store 或内存语义。第 4 类是经 NIC 走网络的 **scale-out**，其上可运行 RDMA 或 MPI。左图中相应编号定位四类连接。这样读，才能把板内多链路传输与软件通过网络获得的完成语义分开。 [PCIe 7.0 讲解第 6 页][gen7-webinar]

##### PCI-SIG 第 18 页 · 左图多入口，右图多路径交换

[原件｜PCI-SIG UIO 讲座 · PDF 第 18 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=18) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-18)

左上同一设备分别连 CPU 0 与 CPU 1，选择就近入口可能省掉一段主机互连。右边 CPU 在顶层，中间设备既接 CPU 又接两台 Switch，底部是更多对端。先用页底图例辨认 CPU 一致性链路、传统 PCIe 和 UIO PCIe，再跟中间到下层的交叉线看哪些是候选 P2P 路径。右侧文字说明多跳、绕行和拥塞是设计目标。这些方框未标成具体量产 GPU。[讲稿][multi-path]

**两条路径能并行的条件。** 两个合法地址映射都能到达目标，而且带宽瓶颈没有收敛到同一条上联、同一接收端口或同一显存服务点时，分片才可能提高有效吞吐。若 A、B 分片必须齐备才能启动消费 kernel，源端要按各自端口的 Requester 及事务标识收齐两路成功完成，再发整批通知。目标 kernel 仍按运行时提供的可见性和同步契约消费数据。若消费可以按分片启动，依赖可细分到分片一级。 [PCI-SIG DMA 依赖示例][source-order] · [NVIDIA 多链路设计摘要][nvidia-uio] · [GPUDirect RDMA 的有序与可见性说明][gpu-order]

**多链路的几种目标。** 第 15、25 页讨论的不止聚合带宽。独立路径有机会绕开拥塞，降低尾延迟。多条路径也为故障切换、路径可用性和低负载下按需保留链路提供设计空间。这里要看不同路径是否真的避开同一瓶颈、故障后怎样处理已发事务、低功耗链路如何恢复，以及由谁决定分流。UIO 提供独立事务和完成这一层能力，链路发现、选路、聚合和故障恢复仍要由相应的系统设计实现。讲座当时把 Multi-Path、Multi-Link、Bundling 和 Link Aggregation 当作相关方向。NVIDIA 的 2025 年会议摘要讨论了实际设计中混用和多链路的顺序问题。具名 GPU 的 UIO 开关和实测仍待确认。 [PCI-SIG 讲解第 15、18、25、34 页][webinar-motivation] · [NVIDIA 的 UIO 系统设计议题][nvidia-uio]

[原件｜PCI-SIG PCIe 7.0 讲座 · PDF 第 21 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20PCIe%207.0%20Webinar_Rev5_FINAL.pdf#page=21) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-gen7-21)

**再读第 21 页的两类扩展。** 左边文字的第一个挑战是单条链路提速后，内部数据通路既要够宽，又要在分布的缓存与内存目标间兑现传统顺序。第二个挑战是树形层级只有一条给定路径。右上图先把多入口接到主机与设备，右下图再增加对等连接。跟图例区分一致性链路、只承载 UIO 的 PCIe 路径，以及传统和 UIO 共用的路径。页脚附近的原文 “Multi-path: with UIO – still WIP” 是讲座标明的当时状态。比较具体产品时，还需要确认由谁选择及聚合路径。 [PCIe 7.0 讲解第 21 页][gen7-webinar]

##### PCI-SIG 第 25 页 · 拆开动机和实际需要实现的功能

[原件｜PCI-SIG UIO 讲座 · PDF 第 25 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=25) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-25)

第一项说传统树上的有效路径；中间的宽度、容错、功耗是提出多链路的原因。下半页列出各个提案用词，最后说不同路径本来没有共同顺序，所以能从源端等完成的 UIO 可以作为一层底座。具体设备仍要另有配置、选路和恢复实现。[讲稿][webinar-motivation]

对于 **NIC → GPU 的 GPUDirect RDMA**，还需确认 GPU 消费方的可见性范围。NVIDIA 的 CUDA Driver API 明确把部分支持硬件上同时使用的多条 GPUDirect 写路径视为不同排序域，并指出跨路径的顺序由使用方另行保证。这是存在真实跨路径同步需求的产品文档证据，适合用来检验 UIO 能提供哪一段确认，以及 CUDA 或传输层仍需提供哪一段同步。 [CUDA Driver API，cuFlushGPUDirectRDMAWrites][cuda-flush] · [GPUDirect RDMA 可见性][gpu-order]

![图 6：GPU 的两个独立分片经两条有效 PCIe 路径写入，覆盖两个分片的通知等待两路完成](./assets/diagrams/gpu-p2p.svg)

### 9.2 CXL.io UIO 访问对端 HDM

这是 **CXL 4.0 规范允许的用例**。一块 NIC 或加速器需要向内存扩展设备写缓冲区，数据可在条件满足时留在 Switch 下。GPU 例子访问的是对端设备窗口，这里把目标换成 **CXL Type 3 内存扩展设备**上的 **HDM（主机管理的设备内存）**。“主机管理”描述地址范围由主机软件配置，数据经哪条路由拓扑和地址解码决定。Requester 发 **CXL.io UIOMWr**，写数据和回 UIO Completion 使用该协议。下文讨论这一条访问机制，CXL 还定义了适用于其他条件的 Direct CXL.mem。 [CXL 4.0 §9.16、§5.4][cxl] · [CXL Consortium 公开技术讲解][cxl-webinar]

CXL 4.0 §9.16 图 9-25 给出四个目标。Target 1 / 2 构成可在同一 Switch 内直达的 2-way 交错集合。访问另一分支上的 Target 3 / 4 时，请求上行到 Host Bridge，再经另一个 Root Port 下行。在第一种情形，数据请求和相应完成可留在 Switch 下方，减少主机上联流量。软件配置仍需要主机参与。 [CXL 4.0 §9.16、图 9-25][cxl]

[原件｜CXL 3.0 公开讲座 · PDF 第 17 页](https://computeexpresslink.org/wp-content/uploads/2023/12/CXL_3.0-Webinar_FINAL.pdf#page=17) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-cxl-17)

**读第 17 页。** 左图最上排 H1、H2 等是主机，中间长框是交换结构，最下排 D1、D2 等是设备。绿色横线连到的下行口表示图示的对等路径，设备可以在 Switch 下直接访问同一虚拟层级内其他设备的 HDM。右上文字把虚拟层级和一致性域联系起来，图里画出多个 Host 和设备，具体哪两个允许互访要看配置。右下写着 “P2P to HDM-DB memory is I/O Coherent”，并说明数据和一致性走两条协议流。发起设备用 **CXL.io UIO** 发访问请求。若有缓存冲突，由拥有 HDM-DB 的目标设备发起 **CXL.mem BI**，回主机解决缓存状态。 [CXL Consortium 公开讲稿第 17 页][cxl-webinar]

[原件｜CXL 4.0 规范评估版 · PDF 第 895 页](https://computeexpresslink.org/wp-content/uploads/2026/02/CXL-Specification_rev4p0_ver1p0_2026February26_clean_evalcopy_v2.pdf#page=895) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-cxlspec-895)

**读 §9.16 和图 9-25。** 页上半的第一段列出谁要声明能力，依次是目标 CXL.mem 设备、转发所经 Switch 和适用的 Host Bridge。图中从左下的 Requester 出发，访问同一 Switch 下的 Target 1、2，在交换机内转向对应下行端口。若地址解码选中右边的 Target 3、4，请求从左支上行，经过顶部 Host Bridge，走另一 Root Port，再经右支下行。最底下三个括号标出两组 2-way 和一组跨分支 4-way 交错，同一组里不同地址落到不同目标。图下段落进一步限定交错方式，也说明为何 Switch 和 Host Bridge 需获知上游执行过的交错计算。下面用本文图把左右两条路单独拉开。 [CXL 4.0 评估版 §9.16，图 9-25][cxl]

![图 7：同 Switch 的 Target 1、2 可直转，另一分支上的 Target 3、4 经过 Host Bridge](./assets/diagrams/cxl-direct-route.svg)

**能力、地址与错误返回。** 软件核对目标、Switch、Host Bridge 的 UIO 能力，配置路径与选定 HDM 范围。Switch 的同虚拟层级（VH）路由、下游端口的 UIO To HDM Enable、HDM decoder 的 UIO 位，以及目标地址对应的交错位置共同决定下一跳。该 P2P UIO 用例要求 1、2、4、8 或 16 路交错，地址从使用 Standard Modulo 的 CFMWS 窗口划出。表 9-18 区分 Switch 和目标设备的行为。例如在启用相应端口的 Switch 上，完整匹配且 decoder 对该范围允许 UIO 时可转发到对等端口。到了设备，完整匹配启用 UIO 的 decoder 才按 PCIe Base 的 UIO 规则响应。若命中目标 decoder 但该 decoder 禁用 UIO，或在目标处只有部分匹配，则返回 Completer Abort，UIO 写不会提交。 [CXL 4.0 §9.16、表 9-18][cxl]

[原件｜CXL 4.0 规范评估版 · PDF 第 896 页](https://computeexpresslink.org/wp-content/uploads/2026/02/CXL-Specification_rev4p0_ver1p0_2026February26_clean_evalcopy_v2.pdf#page=896) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-cxlspec-896)

**读表 9-18。** 第一列先认接收者，分别是目标 CXL.mem 设备、Switch 上行口入口（USP）、Switch 下行口入口（DSP）。第二列再看地址匹配程度和启用位，第三列给出动作。对这里的 P2P 来说，Requester 从 Switch 的 **DSP 入口**进来。该口启用且 decoder 允许 UIO 时，表中完整匹配行指向对端 DSP。端口启用但命中 UIO=0 的范围时，对应行指向 Host。若请求已经到目标设备，目标按完整地址范围检查。页下脚注专门解释为何 Switch 可能在跨交错边界的访问上先按起始地址转发，随后由设备中止写入。 [CXL 4.0 评估版 §9.16.1，表 9-18][cxl]

设同一 Switch 的二路交错窗口每 256 B 换一次目标，从窗口基址开始依次把 0–255 B、256–511 B、512–767 B 分给 Target 1、Target 2、Target 1。这是辅助理解的地址例。假设路由器收到一个从偏移 224 B 开始、长度 64 B 的 TLP，这个范围会覆盖两个目标。规范表的注释说明，Switch 的相应下游入口可按起始地址转发，由目标检查访问长度并中止横跨交错边界的写。按 Base 6.4 公开实验实现援引的默认 256 B 请求边界，源端本就应拆开这笔请求，也要遵守实际交错边界。Requester 收齐分片的成功完成再发布对应依赖。例子里的交错粒度用于**选择目标**，§4.2 的 64 B 用于判断**对齐块内的更新可见性**。 [CXL 4.0 §9.16.1、表 9-18 注释][cxl] · [Base 6.4 请求边界的实验实现说明][uio-illustrated] · [PCI-SIG 讲解第 23 页][granularity]

**目标一致性与软件证据。** 若目标是 HDM-DB，且 CPU 缓存中的副本需要失效或取回，目标设备通过 **CXL.mem Back-Invalidate** 与主机交换所需的 snoop / 响应，按一致性条件推进写入。CXL.io 数据面直转节省的是经主机中转的路径，CXL.mem 回主机的一致性交互仍可能进入完成关键路径。SK hynix NAND Product Solutions 的公开专利提出先触发一致性准备、再发 UIO DMA，可看作针对这段延迟的候选方案。Linux/QEMU 公开分支与测试覆盖枚举、路由配置、回退和撤销，物理链路吞吐及 HDM 一致性代价仍需硬件数据。 [CXL 4.0 §2.2.1][cxl-bi] · [SK hynix 公开专利 US12579068B2][skhynix] · [Linux/QEMU 测试仓][tests]

![CXL.io 同 Switch 直转至 Type 3 目标，目标在有冲突时经 CXL.mem 与主机缓存交互，然后返回写完成](./assets/diagrams/cxl-hdm-backing.svg)

[原件｜CXL 3.0 公开讲座 · PDF 第 18 页](https://computeexpresslink.org/wp-content/uploads/2023/12/CXL_3.0-Webinar_FINAL.pdf#page=18) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-cxl-18)

**读第 18 页。** 页首先解释为何 Type 2 设备的旧 Bias Flip 方案需要完整追踪 HDM。在设备无法反向 snoop 主机时，切换缓存偏向需要知道哪些地址还受主机侧约束。CXL 3.0 引入 BI 后，设备可以用 snoop filter 追踪可能有主机缓存副本的缓存行，帮助扩大可映射为 HDM 的容量。左图上方是加速器，里面有 DA Mem、设备缓存以及设备侧最终 Home Agent。下方是主机 Socket 0、主机的 Home Agent 和它追踪的 L3、核心缓存，Socket 1 经 CPU 互连与之相连。左右分图共用这些角色。 [CXL Consortium 公开讲稿第 18 页][cxl-webinar]

右侧时序从上向下。主机读取 **X**，设备端 DCOH 在 snoop filter 满的示例里选择回收 **Y** 的条目，向 Host/HA 发 BI。主机追查左侧 Peer Cache，发现 Y 处于 Modified，取回脏数据，并写回设备。BI 确认回来后，图底才向主机返回 X 的读完成和数据。红线是设备内部的内存访问，绿色路径覆盖 BI、主机 snoop 和脏数据写回。这个具体序列是 **Type 2 的一笔主机读受 BI 约束**。对本文的 Type 3 对等写，借用的是目标设备可能得先处理 Host 侧冲突这一点，逐条消息要按 Type 3 写场景核对。 [CXL Consortium 公开讲稿第 18 页][cxl-webinar]

[原件｜CXL 4.0 规范评估版 · PDF 第 82 页](https://computeexpresslink.org/wp-content/uploads/2026/02/CXL-Specification_rev4p0_ver1p0_2026February26_clean_evalcopy_v2.pdf#page=82) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-cxlspec-82)

**对照规范 §2.2.1。** 页顶区分 HDM-D 的 CXL.cache 一致性机制和 HDM-DB 的 CXL.mem BI。中间两条通道分别为设备发往主机的 **BISnp** 与返回设备的 **BIRsp**。部署使用逐缓存行的 inclusive snoop filter 时，设备可以等待主机处理 BISnp 后再推进相关请求。下半的 §2.2.2 切换到旧的 HDM-D，Host Bias 和 Device Bias 描述的是两种缓存一致性状态。 [CXL 4.0 评估版 §2.2.1、§2.2.2][cxl-bi]

[原件｜SK hynix 美国专利 · PDF 第 6 页](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12579068#page=6) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-sk-6)

**读专利图 5 的布线。** 上面是 Host Processor 及其核心缓存、一致性控制单元和 Root Complex。下面是 PCIe Device 以及有自己内存的 CXL.mem Device，中间是两者共用的 CXL Switch。专利说明书把 **502** 标为 PCIe Device 经 Switch 和 Root Complex 上行的代理 BI 写准备请求，**504** 是在主机缓存执行失效。**506** 则从左下发 UIO DMA 写，经 Switch 到右下，**508** 沿 Switch 回左下，报告该写完成。数据走后两条，主机参与的是前一阶段。 [SK hynix 专利图 5 与对应说明][skhynix]

[原件｜SK hynix 美国专利 · PDF 第 5 页](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12579068#page=5) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-sk-5)

**读图 4 的时间顺序。** 左列 412 发起地址范围的准备，中央 422 接收，424 使对应缓存副本失效，426 把准备完成反馈到左列 414。其后左列 416 才向右列 434 发带新数据的 UIO DMA 写。右列 436 更新目标地址，438 再独立回报左列 418。两次确认的对象不同，一个确认一致性准备，一个确认实际写完成。提前发第一段准备可以覆盖部分等待，但增加了代理请求和状态，且需要实现明确规定准备期间如何处理对同一地址的新访问。图和说明呈现的是专利方案。 [SK hynix 专利图 4 与对应说明][skhynix]

### 9.3 NVMe CQ 更新与 MSI-X 的显式写确认

§5.4 的 Flag 在这里变成主机内存中**完成队列（CQ）的一条记录（CQE）**。以主机读 SSD 为例，SSD 把读出的数据写回主机缓冲区，再写 CQE。CPU 可以轮询队列，也可以等 MSI-X 后再检查。SanDisk 的公开专利描述了一类实现，让控制器用 UIOMWr 写 CQE，等主机返回对应写完成，然后发 MSI-X。这样 SSD 端可以观察到 CQE 写完成，同时要承担回包和通知前等待。专利还讨论合并通知，属于设计实例。具名 SSD 的量产启用和实测对照待核实。 [NVM Express PCIe Transport][nvme] · [NVM Express 队列说明][nvme-queues] · [SanDisk 公开专利 US12625828B2][sandisk]

[原件｜SanDisk 美国专利 · PDF 第 4 页](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12625828#page=4) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-sandisk-4)

**先读图 2。** 横看两块大框，左边 Host Complex 内有 DRAM、CPU 和 PCIe 接口，右边 Controller 有 Completions 和 MSI-X 模块。编号 1 是 SSD 经 PCIe 把 CQE 发往主机 DRAM，2 是控制器内部触发 MSI-X 模块，3 是 MSI-X 到主机 CPU，4 是 CPU 去 DRAM 处理 CQ。图里的 Completions 是控制器生成 NVMe 完成记录的模块。 [SanDisk 专利图 2 与对应说明][sandisk]

[原件｜SanDisk 美国专利 · PDF 第 6 页](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12625828#page=6) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-sandisk-6)

**再读图 4。** 两侧组件和原来的方向基本相同。编号 1 现在通过 **UIOMWr** 发 CQE。原图在同一条上弧线标出 1 和 2，正文用这两个编号区分发写和主机反馈，表达控制器能够在进入编号 3 前观察到写完成。此后 3 仍是控制器内部触发，4 是 MSI-X 到 CPU，5 是 CPU 读取 CQ。用这个变化来定位新增的依赖和 RTT，避免把整条 CQ 路径都归到 UIO。 [SanDisk 专利图 4 与对应说明][sandisk]

[原件｜SanDisk 美国专利 · PDF 第 7 页](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12625828#page=7) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-sandisk-7)

**最后读图 5。** 四个方框从上到下依次是 502 写 NVMe 完成并携带专利所述的 MSI-X 关联标识，504 收到带对应标识的 PCIe Completion，506 指示中断模块，508 发送中断。此方案将对应了多个 SQ 的待通知状态与 MSI-X 关联，同时仍需要端点按照实际 PCIe Tag 和写完成状态追踪在途写。下图单独补出原专利拓扑图省略的 *payload → CQE* 先后关系。 [SanDisk 专利图 5 与对应说明][sandisk]

![按 SanDisk 专利思路重绘的 NVMe 读请求发布顺序，SSD 写 payload、写 CQE、收 UIOWrCpl，再发 MSI-X](./assets/diagrams/nvme-cqe-notification.svg)

以 **主机读 SSD** 为例，主机通过 SQ 提交命令并敲 doorbell，SSD 拉取 SQE，并把读出的 payload DMA 写入主机缓冲区。此后才发布 CQE。若 payload 和 CQE 都走 UIO，SSD 应先收齐 payload 的必要成功完成，再写具有发布语义的 CQE。若选用 Legacy payload 加 UIO CQE，则需要 §4 的混用同步，否则 CQE 的成功完成只确认 CQE 这笔写。轮询时 CPU 可以在 CQE 可见后按驱动约定消费。中断模式下，专利方案让 SSD 等 CQE 写完成，再发 MSI-X。 [NVM Express PCIe Transport][nvme] · [SanDisk 专利图 4][sandisk] · [PCI-SIG 第 22、31 页][source-order]

适用边界包括低队列深度、每请求即通知以及 host polling。低队列深度下，每次通知更容易暴露返回 RTT。Polling 直接观察 CQ，评估的重点是数据到 CQE 的发布时序。高队列深度下，可以同时考察中断合并、队列规则和 Cpl 预算。这里有三项独立的事件：**NVMe CQE** 表示命令完成，**PCIe UIO Completion** 表示 CQE 那笔写入的事务完成，**MSI-X** 通知主机处理队列。传统 MSI-X 也有适用的顺序保证。专利示例给控制器增加了一个显式的 CQE 写完成观测点。 [NVM Express 队列说明][nvme-queues] · [Linux MSI/MSI-X 指南][msi] · [SanDisk 专利][sandisk] · [PCI-SIG Flag 延迟分析][tradeoff]

### 9.4 RDMA 与异构内存的同步边界

这里分析一个**有条件的 RDMA 路径**。远端主机经网络写入本机，接收端 NIC 把 payload DMA 到 GPU，把 CQ 更新写到系统内存，消费方需要知道两段访问各自何时可见。若已有 per-memory-region RO 或传输提供方定义的完成语义，UIO 的增量要从剩余的跨域等待、需要的显式完成或路径并行中说明。rdma-core 的 MR 文档把放宽写入顺序与保留完成语义分开。libfabric 的 EFA 文档把异构内存下的同步责任按完成范围说明。EFA 资料用于定义这个同步问题，图示为抽象拓扑。 [rdma-core，IBV_ACCESS_RELAXED_ORDERING][rdma] · [libfabric EFA，Completion Semantics][efa] · [NVIDIA Vera per-mkey RO][vera]

![RDMA 数据到账后由本机 NIC 分别写 GPU 显存和主机内存 CQ，CPU 与 GPU 消费路径分开](./assets/diagrams/rdma-gpu-visibility.svg)

例如远端主机的 RDMA 写经网络到本机 NIC 后，本机 NIC 可以把 payload DMA 到 GPU 显存，把通知写到主机 CQ。网络到达、GPU 缓冲区更新、CPU 在主机内存中观察到 CQE、GPU 消费 kernel 开始读取，是四个不同的事件。即使 NIC 在 PCIe 上获得某笔写完成，仍需核对提供方所承诺的 CQ 完成范围，以及 GPU 运行时规定的消费同步。若 payload 和通知本来落在同一个有序域，且既有 CQ 契约已覆盖该依赖，已有协议可以解决这项发布。UIO 的候选收益来自剩余的跨目标排队或多路径完成，而网络协议的确认仍由网络传输负责。 [libfabric EFA 异构内存说明][efa] · [CUDA GPUDirect 写入与可见性][cuda-flush] · [NVIDIA GPUDirect RDMA 排序说明][gpu-order]

## 10. 低收益或可能负收益的场景

### 10.1 DPDK 的典型 NUMA-local 收发

以 **run-to-completion 的 host-memory 转发**为例。NIC 通过 DMA 把包写到本地 NUMA 的 mbuf，随后按设备的队列协议更新 RX descriptor 或 CQE。绑在同一个 NUMA 节点的 PMD 核轮询这些条目，用 burst 提取和处理多个包。TX 侧还有设备读描述符、读 payload 以及软件回收缓冲区的阶段。DPDK 的 PMD 指南明确推荐 NIC、队列数据、mbuf 和处理核保持本地性。mlx5 PMD 的设备文档则描述了 CQE 压缩、MPRQ（多包接收队列）和向量化 burst 等已有优化，直接针对 PCIe 控制开销或 CPU 处理成本。 [DPDK PMD 指南][dpdk] · [mlx5 PMD 收发与 CQE 压缩][mlx5] · [Intel DPDK 优化指南][intel-dpdk]

这是 §5.5 的 A1a 在真实系统里的近似应用：packet buffer 是 Data，RX 队列的就绪状态是 Flag。收包时，轮询核看到的是 NIC 按队列协议发布的状态。是否需要 RC 跨多个 Home 维持顺序、是否有不相关事务正在被拖住，则取决于网卡对缓冲区和队列的实际放置。Intel 的两项硬件对照分别改变 CPU 与 NIC 的相对位置、同核线程数，可以用来理解这条路径上还有哪些独立变量。 [PCI-SIG 第 11 页生产者与消费者示例][producer-cases] · [DPDK PMD 指南][dpdk] · [Intel DDIO 对照][ddio] · [DPDK Test #8][dpdk-perf]

在这样的基线中，UIO 收益偏低有三条具体原因。

1. **常见的远端慢目标已经被拓扑规避。** 典型本地收发没有连续的跨 Socket DMA 绕路可省。同一条 RX 队列的 payload 与 CQE 存在真实的发布依赖，放松无关事务顺序所得的自由度也要看实际队列是否存在可绕过的慢请求。
2. **应用关心的是 CPU 见到 CQE，未必需要 NIC 逐笔观察主存写完成。** 传统的队列写入和轮询配合既有顺序约定。若某实现把每包或很小批次的 payload DMA 改为 UIO，并让 NIC 等写完成后才发布相应 CQE，则未被并行覆盖的 RTT 和回包处理落在接收路径上。这个代价由 UIO 机制推导，是否外显取决于批次和 NIC 内部流水。
3. **常见的瓶颈在别处。** 如果包速率由轮询核的 cycles/packet、LLC / mbuf 局部性、队列热点或物理端口限制，仅更改 PCIe 顺序不会解除这些限制。小 payload、高包率下，把回包字节和事务处理次数算进预算尤其重要。 [DPDK PMD 指南][dpdk] · [Intel DDIO 调优][ddio] · [PCI-SIG 讲解第 28–31 页][enable]

**相同的跨 Socket 流量计数可以来自不同路径。** 下面固定 NIC 在 Socket 0，并分别移动 worker、DMA 目标或两者。最后一列是根据事务路径作出的推断。 [DPDK 的 run-to-completion 与 pipeline 模式][dpdk] · [Intel DPDK 优化指南][intel-dpdk] · [PCI-SIG 双 Socket 路径][dual]

![DPDK 两种跨 Socket 路径，远端 worker 由 CPU 发起访问，远端 mbuf 由 NIC 发起跨 Socket DMA](./assets/diagrams/dpdk-numa-paths.svg)

| 部署 | 逐段数据路径 | 与 UIO 的关系 |
|---|---|---|
| **本地 mbuf、本地 PMD** | NIC 经本地 RC 写 payload 和队列状态。PMD 轮询队列，读取本地 mbuf 后继续转发 | 容易先受 PMD 每包开销、队列或端口限制。若现有顺序满足发布，等待每包 UIOMWr 完成可能把 RTT 加到 CQE 关键路径 |
| **本地 mbuf，远端 worker** | NIC 的 DMA 仍写本地。软件把指针或工作项交给远端核，远端 CPU 读缓存行或参与共享队列同步 | 热点可能在 CPU 缓存互连、共享 ring 和所有权迁移。改变 NIC 的 PCIe 事务类型无法移走这段 CPU 流量 |
| **远端 mbuf 或远端队列** | NIC 的写穿过 Socket 互连到远端 HA。worker 在哪边运行会另外影响 CPU 读取位置 | 与 §8.1 的 I/O 路径直接相关。若 RC 已做 Direct Home，仍需观察数据或队列更新在何处因 PCIe 顺序等待 |
| **同一 NIC 混合快慢目标** | 本地与远端或异构目标的 DMA 交错进入同一功能，短本地读、写可能排在慢远端写之后 | 带有残余排序 HOL 的场景更接近 OCP 模型中的竞争。可看快流 P99 是否随慢流上升，以及 RC 排序停顿、Cpl 占用和丢包是否同步变化 |

**公开硬件实测一 · 移动转发核。** Intel DDIO Cookbook 在双路 Xeon 上，把接在 Socket 1 的同一张 40G NIC 配给本地或远端转发核。VTune 的本地图里活动核和 NIC 都在 Socket 1。远端图里，NIC 仍接 Socket 1，活动核在 Socket 0，UPI 与 DRAM 有额外活动。报告测得本地 **21.1 Mpps**、远端 **17.1 Mpps**，并记录入站读写的 LLC miss 与延迟变化。这组结果说明 NUMA 与缓存路径实实在在能改变转发性能。仅凭移动核心的对照，无法把变化分摊到上图 A、B 两种数据路径各自的字节数。 [Intel VTune DDIO Cookbook，第 73、75–77 页][ddio]

[原件｜Intel VTune Cookbook · PDF 第 72 页](https://cdrdv2-public.intel.com/824399/vtune-profiler_cookbook_2024.2-766316-824399.pdf#page=72) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ddio-72)

**读第 72 页的出发点。** 页中央介绍 DDIO，它允许入站 PCIe 读写由 LLC 服务，减少先到 DRAM 再由核心取回的机会。往下的两条调优建议分别是设备、核和内存的 NUMA 局部性，以及 LLC 管理。页中用 100G 和 64 B 数据帧估算包到达间隔，目的是说明为什么数据路径要有足够吞吐。对流水和批量收发，应比较持续服务率、排队和每包 CPU 开销。 [Intel VTune Cookbook 第 72 页][ddio]

[原件｜Intel VTune Cookbook · PDF 第 73 页](https://cdrdv2-public.intel.com/824399/vtune-profiler_cookbook_2024.2-766316-824399.pdf#page=73) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ddio-73)

**读第 73 页的硬件边界。** 页顶固定平台为双路第二代 Xeon，40G NIC 接 Socket 1。往下分四支读，分别是入站写 L3 命中、写未命中、读命中、读未命中。以写未命中为例，新行可能逐出已有行并写回脏行，远端 Socket 若缓存目标行，还可能通过 UPI 处理一致性。读未命中则读取本地 DRAM 或远端内存子系统。这样就能区分 VTune 的入站读写延迟和应用看到的转发速率。 [Intel VTune Cookbook 第 73 页][ddio]

[原件｜Intel VTune Cookbook · PDF 第 75 页](https://cdrdv2-public.intel.com/824399/vtune-profiler_cookbook_2024.2-766316-824399.pdf#page=75) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ddio-75)

**读第 75 页的本地对照图。** 上部命令把转发核放在 Socket 1。下方 Platform Diagram 的右半也是 Socket 1，从右上的 40G NIC 经 PCIe 接入，活动转发核在同一个大框内。两路间的 UPI 在这份本地截图中显示 0.0%。图下说明按有效 PCIe 载荷统计链路利用率，以及如何看 LLC 命中和平均访问延迟。文中拓扑图用 Socket 0 作 NIC 本地侧，阅读 Intel 原图时以 Intel 的编号为准。 [Intel VTune Cookbook 第 75 页][ddio]

[原件｜Intel VTune Cookbook · PDF 第 76 页](https://cdrdv2-public.intel.com/824399/vtune-profiler_cookbook_2024.2-766316-824399.pdf#page=76) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ddio-76)

**读第 76 页的测量层级。** 上表按 Package/M2PCIe 分组，Socket 1 的 XL710 是转发流量的工具视图行。中表把该行展开到命中、未命中及延迟列，基线的 XL710 入站读写 LLC 命中接近 100%。下部换到远端配置并给出命令，转发核移开，网卡接线保留。 [Intel VTune Cookbook 第 76 页][ddio]

[原件｜Intel VTune Cookbook · PDF 第 77 页](https://cdrdv2-public.intel.com/824399/vtune-profiler_cookbook_2024.2-766316-824399.pdf#page=77) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ddio-77)

**读第 77 页的远端对照图。** NIC 仍在右侧 Socket 1，转发负载在左侧 Socket 0，图下的 UPI 和旁边的 DRAM 出现活动。下面的小表把核 ID 25 与 1 放在两行。随转发率由 21.1 降至 17.1 Mpps，入站读平均延迟由 112 升到 320 ns，入站写由 135 升到 240 ns。图和表展示这个配置里的平台活动与延迟，不能单靠 UPI 百分比确定是哪一条需求流走了多少字节。 [Intel VTune Cookbook 第 77 页][ddio]

**公开硬件实测二 · 报告标为 1C1T 与 1C2T 的转发对照。** Intel DPDK 25.11 报告 Test #8 在同一处理器下挂两张 PCIe 5.0 x8 E830，每张用一条队列。原报告表 25 中，64 B 帧分别为 **142.42** 和 **210.98 Mpps**，256 B 的两组结果均为 **90.58 Mpps**，达到所列线速。表 24 同时把 BIOS Hyper-Threading 列为 Disabled，命令说明却给出同一物理核的两个逻辑核，图 19 也区分 HT OFF 与 ON。报告未解释配置表与图例的差异，因此这里保留报告分组与数值，避免把差值单独归因于某个 BIOS 设置。该组实测没有切换 UIO。 [Intel NIC 25.11 Test #8，第 27–29 页，表 23–25、图 19][dpdk-perf]

[原件｜Intel DPDK 25.11 实测报告 · PDF 第 27 页](https://fast.dpdk.org/doc/perf/DPDK_25_11_Intel_NIC_performance_report.pdf#page=27) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-dpdk-27)

**读第 27 页。** 上方表 23 记载双路平台、两张 PCIe 5.0 x8 E830、固件和 DPDK 版本。看表尾的测试配置，两张卡接同一处理器，每卡只启用一个端口，每端口一条队列。下方图 18 的两条线分别是 IXIA 和两张卡使用端口之间的外部以太网链路。物理核如何运行队列，要读表和下一页命令。 [Intel DPDK 25.11 实测第 27 页][dpdk-perf]

[原件｜Intel DPDK 25.11 实测报告 · PDF 第 28 页](https://fast.dpdk.org/doc/perf/DPDK_25_11_Intel_NIC_performance_report.pdf#page=28) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-dpdk-28)

**读第 28 页。** 上方表 24 记录 BIOS 和两套命令。在命令的注释里，逻辑核 6、126 被注明同属一个物理核，而 BIOS 行却写 Hyper-Threading Disabled。下方表 25 从左到右是帧长、理论线速、两组实测、两组差值。64 B 时两组都低于所列 297.62 Mpps，128 B 时 1C2T 已碰到线速，256 B 起两组均碰到线速。配置表的疑点影响归因，表中原始分组和观察本身仍可引用。 [Intel DPDK 25.11 实测第 28 页][dpdk-perf]

[原件｜Intel DPDK 25.11 实测报告 · PDF 第 29 页](https://fast.dpdk.org/doc/perf/DPDK_25_11_Intel_NIC_performance_report.pdf#page=29) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-dpdk-29)

**读第 29 页的图 19。** 横轴是帧长，以字节计，纵轴是吞吐，以 Mpps 计。蓝色是报告标为 HT OFF 的 1C1T，黄色是标为 HT ON 的 1C2T。先对比相同帧长下的两根柱，再用上一页的 Line Rate 判断是否已经被链路上限截平。这个对照用于说明小包转发为什么值得先核对 CPU 处理能力，报告未给 UIO 的开关、请求或完成记录。 [Intel DPDK 25.11 实测第 29 页][dpdk-perf]

### 10.2 其他边界

| 条件 | 对应的技术限制 |
|---|---|
| **低并发、强依赖、频繁 fence** | 前一组数据的完成位于下一组操作的关键路径，端点缺少可并行工作来掩盖 RTT。即使写请求能更早入队，Flag 或屏障仍可能更晚到达 |
| **反向已有大量读完成** | 若前向写量大，新增写 Completion 可能压缩同方向读完成的带宽，造成 Cpl 信用或回包队列压力，进而限制请求并行度 |
| **跨链路的数据面原本就有独立路径与同步** | 已有机制若能明确确认依赖并行完成，UIO 的增量需从更细的依赖控制或更少的额外路径操作中取得 |
| **控制事务与数据混用，或目标路径缺少能力** | 配置、控制、通知和数据事务各有排序契约，混用时要逐条验证依赖与允许的 TLP 类型。全路径 Flit/SVC、终端角色和适用的安全、路由策略是先决条件 |
| **瓶颈在固定服务率或一致性动作** | 已饱和的 DRAM 通道、Socket 互连出口、脏 owner 处理或目标设备服务率不会因改变 PCIe 排序而自动增加。排队改善要与这些服务时间分开归因 |

这里的正负收益都是有条件的技术推导。PCI-SIG 公开讲解支持“减轻等待与并行化”和“源端新增等待”可同时出现。 [PCI-SIG 系统约束及 Flag 等待][enable] · [Requester/Completer 延迟][tradeoff]

## 11. 业界使用情况与证据范围

| 对象 | 已核对的公开信息 | 证据类型与范围 |
|---|---|---|
| PCI-SIG / CXL Consortium | PCI-SIG 给出双 Socket 和多路径示例。CXL 4.0 §9.16 规定可用的 P2P UIO 到 HDM 拓扑、能力和解码条件 | **规范索引、机构示例、规范用例。** 可定位协议动机和具体场景。 [ECN][ecn] · [PCI-SIG 示例][dual] · [CXL §9.16][cxl] |
| Arm / Broadcom 的 OCP 2025 讲稿 | 设备 TX/RX 与主机模型比较 Strict 与 UIO，公开给出延迟观察和随缓冲区地址范围变化的吞吐曲线 | **模型结果。** 反映指定排序条件和工作负载。优化 Legacy Direct Home 基线、完整参数和硅片 A/B 未给出。 [OCP 讲稿，第 9–13 页][ocp-model] |
| Arm / NVIDIA 的 PCI-SIG 2025 议题 | Arm 讨论设备加主机的内存路径模型。NVIDIA 讨论 UIO 混用、P2P 和多链路风险 | **公开会议摘要。** 可定位讨论问题。具名产品的启用待核实。 [PCI-SIG 会议议程][arm-model] |
| Cadence | 公开 6.1 UIO 与 SVC 技术说明，并在 PCI-SIG 会议介绍完成合并、分段与事务标识的验证问题 | **厂商技术资料、验证议题。** 适用于理解验证对象。 [Cadence 技术说明][cadence] · [PCI-SIG 2026 会议议程][cadence-talk] |
| SanDisk / SK hynix NAND Product Solutions | 公开专利分别涉及 NVMe CQ 更新后发中断、预先准备一致性操作的 UIO DMA | **公开专利。** 可分析具体事务与设计动机，量产和吞吐数据待补。 [SanDisk][sandisk] · [SK hynix][skhynix] |

下表按 UIO 证据的四个环节展开。具名能力需要确认该组件的 UIO 角色或交换端口能力。实际启用看所查路径中已生效的 Requester Enable、SVC/VC 配置和适用的目标地址范围。链路事务需要看到 UIO 请求及对应完成。同平台实测需要控制拓扑、固件、驱动、NUMA、路由和 Legacy 调优。表中的「未见」限于已核对的资料。 [PCI-SIG 讲解第 27–30 页][enable] · [Cadence SVC 配置说明][svc]

| 产品或项目 | 具名能力 | 实际启用 | 链路事务 | 同平台 UIO 对照实测 |
|---|---|---|---|---|
| **Astera Labs Scorpio P-Series** [产品与展示][astera] | 公开 PCIe 6 交换机系列，以及与 Micron PCIe 6 数据中心 SSD 的互操作展示。未见对应端口的 UIO SVC/VC 能力记录 | 展示未交代 UIO 路径配置 | 未见展示中的 UIO TLP / Cpl | 未见 |
| **Broadcom PEX90104** [产品规格入口][broadcom] | 具名 PCIe 6.0 交换机。现有产品索引及摘记未确认具体端口的 UIO SVC/VC 能力 | 未见 | 未见 | 未见。上表 Arm / Broadcom 数据属于设备加主机模型 |
| **NVIDIA Vera / ConnectX-9 相关平台** [Vera I/O 指南][vera] | 指南给出具名平台的 NUMA、跨 Socket P2P 路径和 RO 调优。未见 RC 或 NIC 的 UIO 角色配置与端口能力记录 | 确认文档覆盖 RO 配置。UIO 启用状态未见 | 未见可归属于该路径的 UIO TLP / Cpl | 未见。54 GB/s 是指南给出的远端 P2P 写入上限 |
| **QEMU / Linux 开发分支** [QEMU 投稿][qemu] · [Linux/QEMU 测试仓][tests] | QEMU 投稿公开模拟 PCIe/CXL 能力的发现与枚举。Linux 测试基于开发分支 | 在模拟环境验证 SVC 配置寄存器、路径提交、回退和撤销。标准发行版合入状态待核 | 测试仓声明 QEMU 缺少 UIO 数据面，覆盖范围止于控制路径。完成计数、64 B 更新和对等端流量未验证 | 未见硬件对照 |
| **Intel E830 / DPDK 25.11** [DPDK 性能报告][dpdk-perf] | 公开 Test #8 的具名平台、NIC 和 PCIe 5.0 x8 配置 | 给出 ice PMD 命令与 1C1T／1C2T 分组。HT 配置标注有差异，见 §10.1 | 报告注明 PCIe 5.0，未提供 UIO 事务 | 测量转发包速率。未做 UIO 开关对照 |

**当前证据缺口**是具名平台的量产 UIO 路径启用、可核对的真实链路 UIO 请求及完成，以及在同一优化 Legacy 基线上的开关实测。§8.1 的 Legacy Direct Home 是架构对照，§8.2 的残余 HOL 和 §10.1 的部署分析是路径推断。 [公开证据目录](./evidence/README.md)

**读测试仓库的 Scope 原文。** Linux/UIO 测试仓库把 QEMU 模拟范围写为 “enumeration only”。同一个 Scope 段落先列发现、配置、路由和撤销，再明确排除写完成计数、64 B 更新粒度和真实对等流量。这里的配置测试和链路行为属于两层证据。 [Linux/UIO 测试仓 README][tests]

[原件｜PCI-SIG UIO 讲座 · PDF 第 34 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=34) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-34)

**读第 34 页的结语。** 顶部几行把传统发布模型与多路径需求放在一起，回扣 §5 的 Data → Flag。居中的三条分别列出较大的 Tag 空间、64 B 更新粒度，以及扩展、功耗和成本目标。最后两条把系统软件启用和多链路非树形拓扑列为后续方向。前两项协议特性可以对着第 21、23 页查机制，下面两类系统目标要以具体平台的配置和测量核实。 [PCI-SIG 讲解第 34 页][webinar-motivation]

回到最初的 Data → Flag，UIO 让路径能够独立转发数据，由生产者等实际依赖的完成再发布。这项改变可以与已有的 Direct Home 共用。它能省多少取决于互连还有多少排序等待，源端则要支付写回包、在途状态和通知往返。PCI-SIG 讲座还把功耗效率和实现成本列为多路径扩展的目标。少走几跳、减少跨 Socket 往返或在低负载时停用部分链路都有可能降低代价，公开讲稿没有产品功耗或面积对照。 [PCI-SIG 讲解第 17、25–26、31、34 页][webinar-motivation] · [OCP 性能模型][ocp-model]

[ecn]: ./evidence/README.md#pcisig-uio-ecn
[webinar-video]: ./evidence/README.md#pcisig-uio-video
[basics]: ./evidence/README.md#pcisig-uio-webinar
[traffic]: ./evidence/README.md#pcisig-uio-webinar
[legacy]: ./evidence/README.md#pcisig-uio-webinar
[producer-cases]: ./evidence/README.md#pcisig-uio-webinar
[webinar-motivation]: ./evidence/README.md#pcisig-uio-webinar
[gen7-webinar]: ./evidence/README.md#pcisig-gen7-webinar
[base-61]: ./evidence/README.md#pcisig-base-index
[base-index]: ./evidence/README.md#pcisig-base-index
[ordering]: ./evidence/README.md#pcisig-uio-webinar
[uio-flow]: ./evidence/README.md#pcisig-uio-webinar
[dual]: ./evidence/README.md#pcisig-uio-webinar
[multi-path]: ./evidence/README.md#pcisig-uio-webinar
[tags]: ./evidence/README.md#pcisig-uio-webinar
[source-order]: ./evidence/README.md#pcisig-uio-webinar
[granularity]: ./evidence/README.md#pcisig-uio-webinar
[request-boundary]: ./evidence/README.md#pcisig-uio-webinar
[switch-order]: ./evidence/README.md#pcisig-uio-webinar
[enable]: ./evidence/README.md#pcisig-uio-webinar
[system-limits]: ./evidence/README.md#pcisig-uio-webinar
[tradeoff]: ./evidence/README.md#pcisig-uio-webinar
[spec-id]: ./evidence/README.md#pcisig-base-62
[uio-illustrated]: ./evidence/README.md#linux-uio-illustrated
[cadence]: ./evidence/README.md#cadence-uio
[svc]: ./evidence/README.md#cadence-svc
[cadence-talk]: ./evidence/README.md#pcisig-devcon-2026-tw
[controller-talk]: ./evidence/README.md#pcisig-devcon-2024
[arm-model]: ./evidence/README.md#pcisig-devcon-2025
[ocp-model]: ./evidence/README.md#ocp-arm-broadcom-model
[nvidia-uio]: ./evidence/README.md#pcisig-devcon-2025
[synopsys]: ./evidence/README.md#synopsys-ro-ido
[ddio]: ./evidence/README.md#intel-ddio
[barrier]: ./evidence/README.md#linux-memory-barriers
[msi]: ./evidence/README.md#linux-msi
[ide-ecn]: ./evidence/README.md#pcisig-ide-ecn
[arm]: ./evidence/README.md#arm-chi-sam
[arm-ccn]: ./evidence/README.md#arm-ccn-home-node
[linux-p2pdma]: ./evidence/README.md#linux-pci-p2pdma
[amd-topology]: ./evidence/README.md#amd-epyc-9005
[vera]: ./evidence/README.md#nvidia-vera-io
[vera-bandwidth]: https://docs.nvidia.com/dccpu/vera-perf-tuning-guide/optimize-io-perf.html#pcie-peer-to-peer-bandwidth
[vera-shared]: https://docs.nvidia.com/dccpu/vera-perf-tuning-guide/optimize-io-perf.html#fig-vera-pcie-p2p-remote-write-shared-dest
[vera-separate]: https://docs.nvidia.com/dccpu/vera-perf-tuning-guide/optimize-io-perf.html#fig-vera-pcie-p2p-remote-write-separate-dest
[vera-local]: https://docs.nvidia.com/dccpu/vera-perf-tuning-guide/optimize-io-perf.html#fig-vera-pcie-p2p-local-write
[vera-ro]: https://docs.nvidia.com/dccpu/vera-perf-tuning-guide/optimize-io-perf.html#pcie-relaxed-ordering
[gpu-order]: ./evidence/README.md#gpu-gpudirect
[cuda-flush]: ./evidence/README.md#gpu-cuda-flush
[nccl]: ./evidence/README.md#gpu-nccl
[nvme]: ./evidence/README.md#nvme-transport
[nvme-queues]: ./evidence/README.md#nvme-queues
[sandisk]: ./evidence/README.md#sandisk-patent
[skhynix]: ./evidence/README.md#skhynix-patent
[cxl]: ./evidence/README.md#cxl-4-spec
[cxl-bi]: ./evidence/README.md#cxl-4-spec
[cxl-webinar]: ./evidence/README.md#cxl-3-webinar
[dpdk]: ./evidence/README.md#dpdk-pmd
[mlx5]: ./evidence/README.md#dpdk-mlx5
[intel-dpdk]: ./evidence/README.md#intel-dpdk
[dpdk-perf]: ./evidence/README.md#dpdk-perf-reports
[rdma]: ./evidence/README.md#rdma-core-mr
[efa]: ./evidence/README.md#libfabric-efa
[astera]: ./evidence/README.md#astera-scorpio
[broadcom]: ./evidence/README.md#broadcom-pex90104
[qemu]: ./evidence/README.md#qemu-uio-patch
[tests]: ./evidence/README.md#linux-uio-tests
