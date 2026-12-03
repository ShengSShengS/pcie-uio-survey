# PCIe Unordered I/O 技术调研

技术调研 · 证据复核 2026-12-04

## 1. 从一笔数据和一个就绪标志开始

假设内存里有两个位置，分别叫 **Data** 和 **Flag**。开始时 Data 是旧值，Flag 是 0。生产者先写入新的 Data，再把 Flag 写成 1。消费者反复读 Flag，看到 1 后才读 Data。约定允许消费者暂时看到 Flag 为 0，也允许 Data 提前更新。**一旦消费者按约定看到 Flag 为 1，它就必须能读到这次发布的数据。** 同一约定可以用在网卡和 CPU 之间，也可以用在两个设备之间。 [PCI-SIG 讲解第 9 页][legacy] · [Linux DMA 内存屏障示例][barrier]

实际搬运经常有好几笔 Data 写，几笔写之间可以互不依赖，Flag 却依赖整批写入。传统 PCIe 的普通内存写发出后没有逐笔的事务层完成响应，互连在适用的排序域内维持发布所需的先后关系。**PCIe Unordered I/O（UIO）** 给这类内存写引入写完成响应，让发起方等相关写完成，再发有依赖的操作。于是彼此独立的写可以各自推进，消费者依然按原来的发布约定读数据。UIO ECN 的受影响文档是 Base 6.0.1，PCI-SIG 的公开说明将 UIO 列为 PCIe 6.1 的特性。 [PCI-SIG 讲解第 15–16、22 页][uio-flow] · [PCI-SIG UIO ECN][ecn]

先跟一笔网卡 DMA 在 PCIe 上的来回，再用同一个 Data → Flag 例子理解三类传统排序。之后把场景扩展到两条路径、多个 Socket 和不同的消费者，最后对照 OCP 模型、实际服务器拓扑、专利和 DPDK 实测。PCI-SIG 的 2024 年讲座提供协议与候选拓扑这一条主线。 [PCI-SIG 公开讲座与讲稿][webinar-video]

## 2. DMA 路径与流量分类

### 2.1 从网卡到内存，以及写给设备的另一个地址范围

网卡是 PCIe **端点（Endpoint）**。它可以通过 **DMA（直接内存访问）**向分配好的缓冲区发出写入，CPU 核无须逐字节搬运。写请求以 **TLP（事务层包）**的形式经过 PCIe 链路，到达主机侧的 **Root Complex（RC）**。RC 把请求接入主机内部互连，平台再根据地址和一致性策略处理，数据可能先进入缓存，也可能经内存控制器到达 DRAM。 [PCI-SIG 讲解第 5–9 页][basics] · [Intel DDIO 说明][ddio]

PCIe 为主机和网卡、GPU、SSD 等设备提供高速串行互连。服务器里的 PCIe 链路只覆盖端点、Switch 和主机端口之间的一段。请求进入 CPU 后，可能还要走芯片内或跨 Socket 的主机互连。 [PCI-SIG 讲解第 5–7 页][basics]

![图 1：NIC 的 DMA 请求经 RC、地址翻译和一致性互连到达目标 Home Agent，CPU 按驱动约定消费缓冲区](./assets/diagrams/dma-path.svg)

*PCI-SIG 第 5 页拓扑原图。右侧 PCIe 设备和 Switch 走各自的 Root Port，两个 CPU 间通过一致性链路相连。© 2024 PCI-SIG。[讲稿原件][basics]*

**目标是主存时**，NIC 使用获准访问的 DMA 地址。主机侧可以用 IOMMU 做地址翻译和权限检查，再把请求送到负责相应系统地址的内存归属点。对于有 I/O 一致性的可缓存内存，RC 需要把 PCIe 的发布顺序接到主机一致性域。启用 Intel DDIO 的某些 Xeon 平台上，写可以先更新末级缓存（LLC），CPU 随后可读取缓存行，DRAM 回写再按缓存策略发生。这里的“到达”要按观察者和可见性条件理解。 [PCI-SIG 讲解第 5、9 页][basics] · [Intel DDIO Cookbook，第 72–73 页][ddio] · [OCP 主机地址翻译模型][ocp-model]

**目标是设备时**，地址可能命中其 **BAR** 所映射的窗口。这类 **MMIO（内存映射 I/O）** 地址可以对应设备寄存器或设备暴露的内存，读取和写入会访问设备。Root Port 是主机与 PCIe 层级相连的端口，Switch 将链路分到多个设备，也可能在支持的拓扑和策略下把一笔 P2P 事务直接转给对端。正因为 Data 和 Flag 可以位于不同的地址空间，下节要分开看“Flag 在主存”和“Flag 在设备里”两类发布。 [PCI-SIG 讲解第 5、9、11–13 页][legacy] · [Linux PCI P2PDMA 的设备地址与路径][linux-p2pdma]

### 2.2 一次读写涉及事务、链路可靠传输和流控

| 普通 PCIe 的类型 | 例子 | 发起方看到的响应 |
|---|---|---|
| **P · Posted** | Memory Write，部分 Message | 普通 Memory Write 没有逐笔事务层完成 |
| **NP · Non-Posted** | Memory Read | 发起方要保存这笔读的上下文，直到收到对应 Completion 或处理失败 |
| **Cpl · Completion** | 带数据的 Memory Read Completion，或适用的无数据完成 | 返回给原发起方，用来交付结果或报告状态 |

事务层规定写和读的语义。数据链路层负责相邻端口间的可靠传输，例如校验、确认和重试。物理层负责在这条链路上发送。**链路确认**说明这一跳的传输进度，**事务完成**回答整笔读或 UIO 写的结果。流控又是另一件事：接收端以 **Credit（信用）**告诉相邻发送端还有多少可接收资源，P、NP、Cpl 各有适用的流控资源。某个 VC 的请求有信用，仍可能因上一笔写的顺序约束无法前进。 [PCI-SIG 讲解第 7、9–10、16 页][traffic]

**TC（Traffic Class）** 是 TLP 中的流量类别。**VC（Virtual Channel）** 是同一物理链路上的逻辑通道，TC 到 VC 的映射决定事务使用哪组队列和信用。可以类比为同一条链路上分开排队的两类流量。即使它们用不同 VC，转发后仍可能争用同一个 Home Agent 或内存控制器。 [PCI-SIG 讲解第 7–10 页][traffic] · [Cadence SVC 说明][svc]

### 2.3 链路速率和在途并发

PCI-SIG 第 6 页先区分链路宽度和信号速率。x16 表示 16 条 Lane。PCIe 5.0 和 6.0 的标称信号速率分别是 32 和 64 GT/s。应用吞吐还要扣除协议开销，并受目标服务率、队列深度和完成返回限制。相同的等待时间放在更快的链路上，会消耗更多本可发送数据的时隙。高速网卡、GPU 和 CXL 设备因此既关心链路跑多快，也关心能否让足够多的独立操作同时在途，或是否有多个可用的链路。代际兼容允许共同能力范围内的传统通信，路径是否能用 UIO 仍须按 §6 查端到端支持。 [PCI-SIG UIO 讲解第 6、15、21 页][webinar-motivation] · [PCIe 7.0 讲座的代际与 Flit 说明][gen7-webinar]

## 3. 传统 PCIe 的 Data → Flag 顺序

### 3.1 读懂排序表

§1 的例子先只考虑一个生产设备和一个 CPU。Data 和 Flag 都由设备 DMA 写入主存，CPU 按驱动约定轮询。传统 PCIe 需要限制 Flag 对前序 Data 写的越过。这里说的**排序域**，指适用的事务类别、属性、TC 和转发路径共同界定的一组顺序保证。CPU 看到标志后仍要执行驱动要求的同步，例如在适用的共享 DMA 描述符路径上使用 DMA 读屏障。 [PCI-SIG 讲解第 9–11 页][legacy] · [Linux DMA 内存屏障示例][barrier]

*传统 PCIe 内存访问排序表见公开讲座第 10 页。© 2024 PCI-SIG。[原件入口][ordering]*

先沿**列**找到先到的事务，再沿**行**找到后到的事务。交叉格说明后到的事务能否越过先到的事务。

- **A1a（No）**。Data 和 Flag 都是 Posted Write。在这条严格排序规则下，后发的 Flag 不能越过先发的 Data。
- **A1b（Y/N）**。例如后发的是一笔独立的 payload 写，而且满足 RO 的放宽条件，它可以越过先前的 Posted Write。实现也可以让它继续排队。依赖先前数据的 Flag 仍要遵守发布顺序。
- **C2（Yes）**。后到的 Completion 必须具备越过先到的 Non-Posted Request 的能力。比如一笔 NP 因下一级资源不足而停住，正好有个完成可归还接收方的在途资源。如果队列坚持先发前面的 NP，两个方向可能彼此等资源。必须具备这项绕过能力，转发仍要满足完成自己的信用和仲裁条件。

讲稿的第 10 页是内存访问的简化表。具体 TLP 和属性组合以所用 PCIe Base Spec 修订版的排序规则为准。 [PCI-SIG 讲解第 10 页][ordering] · [PCIe Base 6.2 官方入口][spec-id]

### 3.2 同一发布约定的三种事务顺序

讲座第 11–13 页只改动数据、标志与消费者的放置，就得到了三种不同的后到事务。表里的“推进”指相关前序写必须按规则先推进到允许的位置，保护的是消费者看到的结果。 [PCI-SIG 第 11–13 页的三个例子][producer-cases]

| PCI-SIG 示例 | Data → Flag → 消费 的路径 | 排序保护的那一步 |
|---|---|---|
| **A1a · 后到的是写** | 设备写主存 Data，再写主存 Flag。CPU 先读 Flag，再读 Data | 两笔写都是 Posted。Flag 写不能先越过前面的 Data 写，否则 CPU 可能直接看到 Flag=1 和旧 Data |
| **B1a · 后到的是读请求** | 设备 A 写主存 Data，再向设备 B 的 MMIO 写 Flag。B 收到 Flag 后向主存发 Memory Read | 关键次序发生在 B 的 NP 读请求与仍在路径上的 Posted Data 写之间。若这笔读绕过了相关写，B 的读完成可以带回旧数据 |
| **C1a · 后到的是读完成** | 设备把 Data DMA 写到主存，随后更新自己可经 MMIO 读到的 Flag。CPU 读设备 Flag，设备回送携带新 Flag 的 Completion。CPU 再读主存 Data | 这次跨 PCIe 发布的是携带 Flag 的读完成。它要在适用路径上推进此前设备发出的 Data 写，否则 CPU 可在这些写仍排队时拿到新 Flag |

*PCI-SIG 第 11–12 页原图展示违反排序时的数据错误。第 11 页的消费者是 CPU，红色虚线表示 Flag 先进入可见状态，部分数据还在队列里。第 12 页的消费者是 Device B，它发的读越过仍在排队的写，因此读到部分旧值。© 2024 PCI-SIG。[讲稿原件][producer-cases]*

第 9 页还有一个双向同步例子。设备 X 先写 A 再读 B，设备 Y 先写 B 再读 A。在讲座给定的传统有序路径上，如果两边都读到对方的旧值，就要求 X 先于 Y 的写完成读，同时又要求 Y 先于 X 的写完成读，与两边各自的先写后读约束形成环。因此两边同时读到旧值在该例中被排除。这个例子说明写与读的相对顺序同样能承载同步，适用范围取决于上面的排序域和各自的同步约定。 [PCI-SIG 第 9 页设备同步例][legacy]

### 3.3 从同一条路径到队头阻塞

在传统树形 PCIe 层级里，给定可达的两个位置，事务沿层级上的确定路径转发。多个相关请求经过共同的转发点，队列可以在那里实施前面的顺序规则。若把 Data 和 Flag 任意分送给两条独立路径，快速路径可能在完全看不见慢路径进度时交付 Flag。类似地，B1a 的读或 C1a 的读完成也可能沿另一条路径抵达，原来的顺序门控失去可观察的前序写。要保留发布语义，就需要跨路径传递顺序状态，或让源端显式等到依赖满足。 [PCI-SIG 讲解第 10–15、25 页][webinar-motivation]

顺序约束也会作用于部分没有业务依赖的流量。例如先到的 W0 写慢目标，后到的 W1 写快目标。即使快目标空闲，W1 在同一排序域内也可能要等 W0，这就是一种 **队头阻塞（HOL）**。此时要分别确认快目标是否有资源，以及 TLP 能否合法绕过。传统 PCIe 已有几种手段可以缩小这类等待。 [PCI-SIG 讲解第 15 页][webinar-motivation] · [PCI-SIG UIO ECN][ecn]

| 已有机制 | 作用 | 对照时的约束 |
|---|---|---|
| **RO（Relaxed Ordering）** | 让满足条件的事务越过部分先前事务，例如适合放宽顺序的独立 payload 写入 | 带真实数据依赖的 Flag 仍要遵循发布约定，硬件调度也要实际利用放行机会 |
| **IDO（ID-Based Ordering）** | 按适用的事务身份条件放宽部分排序限制 | 同一身份下的独立流量仍可能耦合。具体例外取决于事务类型和身份字段 |
| **多 VC** | 将适合分开的流量映射到不同的链路流控资源 | 同一通道内的等待、共享的后端队列和物理链路依然需要观察。跨通道的数据依赖需要明确的同步 |

RO 和 IDO 会改变适用的排序约束，多 VC 则改变流量使用的链路资源。PCI-SIG 讲座第 15 页强调，适用范围和部署情况会限制这些手段的效果。这是演讲对问题的描述。服务器已有的具体调优仍要按实际 RID、TC、属性与调度去查，§8.2 会回到同一个快慢流例子。 [PCI-SIG 讲解第 15 页][webinar-motivation] · [Synopsys 的 RO/IDO 调优说明][synopsys] · [Cadence SVC 说明][svc]

## 4. UIO 的源端依赖控制

把 §1 的单笔 Data 拆成 A 和 B。网卡是 **Requester（发起方）**，接受写并返回结果的一端是 **Completer（完成方）**。A、B 写不同的缓冲区，先写好哪一份都可以。Flag 代表整批就绪，两份都需要完成。DMA 引擎知道这个依赖，可以让 A、B 同时发出，甚至走各自合法的路径。收到 B 的完成时只能发布只依赖 B 的工作；这次整批 Flag 还要等 A。这样既给了数据重排的自由，又保留了消费者原来的读取约定。 [PCI-SIG 讲解第 16、22 页][uio-flow] · [DMA 编程模型][source-order]

1. **建立依赖记录并发包。** DMA 引擎记录该批的待完成写入、覆盖范围和要发布的通知，然后发出 A、B。图 2 采用相同 TC、相同 Requester ID（RID）、不同 Tag，A、B 各占独立的完成记录。若两路的 TC 不同，完成记录也必须按各自的事务标识关联，再由内部的批次状态汇总。
2. **按成功覆盖推进。** B 的完成返回得早，就先累计 B 的成功覆盖量，A 仍保持待完成。若一笔写的完成按规范分段返回，要等该笔返回完整成功覆盖后再结清。另一个独立批次若已经收齐，可以先进入它自己的发布步骤，具体还受队列的通知契约约束。
3. **结清后再发通知。** A、B 的全部必要覆盖都成功后，Requester 才发 Flag。若 Flag 本身用 UIOMWr，只有后续操作也依赖 Flag 已经到达，才需要为那条后续依赖等待 Flag 自己的完成。若有失败完成、异常或超时，成功通知应保持关闭，由设备的错误与恢复路径处置。此时部分数据可能已可见，恢复需要遵守该工作负载的覆盖、重试和缓冲区复用规则。

![图 2：A、B 使用不同 Tag，B 先完成，直到两笔写成功覆盖后才从 Requester 发出 Flag 或 MSI-X](./assets/diagrams/requester-completion.svg)

**共用事务标识的情形。** Base 6.2 允许同一事务标识内存在多笔合规的 UIO 写入。此时 Requester 应按目标修订版的写完成拆分、合并和计数规则核销已发出的工作量，共享标识本身无法区分 A 与 B。例如同一个 TC、RID 和 Tag 下发出两笔对齐的完整写，A 写 128 B，B 写 64 B，总计 48 DW（每 DW 为 4 B）。先收到一笔计入 16 DW 的成功完成时，尚不能断定是 B 完成，还是 A 的一部分完成。该组累积到完整的 48 DW 成功覆盖、且无异常时，才满足整组 Flag 的发布条件。若 A 与 B 分别驱动两个通知，需要足以区分依赖的标识或其他由架构保证的隔离。若写入有真正的 WAW 依赖，例如同一位置必须由 B 覆盖 A，应在源端建立相应串行关系。 [PCIe Base 6.2 §2.2.6.2、§2.2.9.2][spec-id] · [Linux UIO 实验分支的完成计数示例，基于 Base 6.4][uio-illustrated] · [PCI-SIG DMA 与源端排序，第 22 页][source-order]

**DMA 与可编程访问的区别。** 固定功能 DMA 通常拿到的是一条描述符，方向、缓冲区和最后的通知可以一起交给引擎。可编程的 CPU/GPU load/store 则可能来自多个线程，硬件难以仅凭地址和写入大小判断哪一笔是发布，或者哪几笔共享依赖。GPU 的 fence 可以提供显式同步点，但 fence 的作用范围还要和队列、路径和消费方对齐。过宽的 fence 会把无关流量也纳入等待，过窄的 fence 会漏掉真实依赖。PCI-SIG 提到部分程序依赖较强的 Store 顺序，也提到 C++ 有表达同步的工具。是否能把上层语义落实到 UIO、参加等待的线程与地址范围，都需要设备、驱动或运行时提供相应契约。 [PCI-SIG 讲解第 22、28 页][source-order] · [GPUDirect RDMA 可见性与 CUDA 同步示例][gpu-order]

**轮询和中断各自的发布点。** CPU 轮询 Flag 时，仍按驱动和平台约定读取后续数据，例如使用适用的 DMA 读屏障。若改用 MSI-X，控制器在源端等齐所依赖的 UIO 写入，再发 MSI-X 写。若中间还用 UIO 写了一笔 CQE，且中断依赖该 CQE 就绪，CQE 的成功完成也必须计入通知条件。传统 MSI/MSI-X 本来就依赖适用的 PCIe 排序规则先交付数据写入。UIO 方案增加的是设备侧可直接观察的完成与跨独立路径显式发布的手段，同时让一次完成返回进入通知路径。 [Linux DMA 内存屏障示例][barrier] · [Linux MSI/MSI-X 驱动指南][msi] · [SanDisk 专利中的 CQE 与中断序列][sandisk] · [PCI-SIG Flag 延迟，第 31 页][tradeoff]

**UIO 与 Legacy 混用时的同步。** 即使两类事务由同一功能发出，依赖双方也可能分别走 UIO VC 和传统 VC。较早进入发送队列不保证较早对消费者可见。**UIO → Legacy** 可以由 Requester 等齐所依赖的 UIO 写完成，再发 Legacy Flag 或 MSI-X。**Legacy → UIO** 若依赖在先的 Posted Write，Requester 需要通过设备或平台文档明确保证覆盖这些写入的同步机制，再发后续 UIO 事务。后续 UIO Completion 仅覆盖它关联的 UIO 事务，CPU 的 DMA 读屏障作用在消费者端。独立流允许混用，真依赖需要逐段核对发起方、地址范围、排序域和发布事件。这是依据公开排序机制做的实现分析。所查讲稿没有给出一个可以跨设备、VC、路径通用的 Legacy → UIO flush 序列。 [PCI-SIG 讲解第 16、22、28–31 页][uio-flow] · [Arm / Broadcom OCP 讲稿，第 13 页][ocp-model] · [NVIDIA 混用与多路径设计议题][nvidia-uio] · [Linux DMA 内存屏障示例][barrier]

## 5. 事务、流控与完成语义

### 5.1 五种事务与流控资源

| 事务 | 用途 | 流控类别 |
|---|---|---|
| UIOMWr | UIO 内存写入，期望写完成响应 | P |
| UIOMRd | UIO 内存读取，期待读完成响应 | NP |
| UIOWrCpl | UIO 写完成 | Cpl |
| UIORdCpl | 不带数据的 UIO 读完成 | Cpl |
| UIORdCplD | 带数据的 UIO 读完成 | Cpl |

UIOMWr **有完成响应，流控仍使用 P 类请求信用**。信用是接收侧向发送侧公布的可接收资源额度。Requester 用 TC、Requester ID 和 Tag 关联请求与 Completion。以 Base 6.2 §2.2.6.2 为例，UIO 读和写各有独立的事务标识空间。UIO 读在相应事务组内的在途标识须唯一，写允许在规范约束下有多笔在途请求共用事务标识。UIO 通道须让 Completion 有能力越过前序 P/NP 请求，避免协议层相互等待。实际完成延迟仍受 Cpl 信用、仲裁以及反向链路负载影响。数据链路层 ACK 用于链路可靠传输，UIOWrCpl 则是 Requester 核销写依赖的事务层事件。 [PCI-SIG 讲解第 16 页][uio-flow] · [PCIe Base 6.2 §2.2.6.2][spec-id] · [Cadence 6.1 事务说明][cadence]

*PCI-SIG 第 16 页原始矩阵。按 §3 相同的行列读法，两行请求大多是 Y/N，可以根据目标和资源各自调度。Cpl 行对 P、NP 是 Yes。当端点正等 Cpl 来释放在途空间时，回包需要能继续推进。© 2024 PCI-SIG。[讲稿原件][uio-flow]*

### 5.2 14-bit Tag 和可维持的在途量

Tag 可以理解成发起方在一笔事务发出时贴上的编号。传统 PCIe 演进中有 5、8、10-bit Tag 等模式。讲座第 21 页强调，UIO 在 Flit Mode 使用 **14-bit Tag**，UIO 与普通事务、UIO 读与写、不同 TC 的 UIO 事务分别有相应标识空间。§4 的共享写 Tag 是按组计账。能同时用多少编号，仍要看端点的上下文和回包处理能力。 [PCI-SIG 讲解第 20–21 页][tags] · [PCIe Base 6.2 §2.2.6.2][spec-id]

例如希望用大小为 256 B 的读维持 64 GB/s，若设备看到的往返是 1 μs，理想估算需在途约 64 KB，也就是约 **250 笔读**。如果只能保留少量在途读，发完一批后链路就可能等响应。这个数仅演示“目标带宽 × 往返时间”的关系。实际还要考虑读完成分段、信用、队列占用和有效负载率。链路越快或路径越长，越需要有足够的在途工作掩盖时延。 [PCI-SIG 讲解第 21 页][tags] · [Synopsys 的 Tag 深度与吞吐分析][synopsys]

### 5.3 64 B 的可见性与 256 B 的地址边界

**成功完成与 64 B 更新粒度。** PCI-SIG 讲稿第 23 页以自然对齐的 64 B 块解释可见性。同一次 UIOMWr 在一个块内改动的字节作为一次更新被观察。例如写入横跨两个对齐的 64 B 块时，两个块可先后更新，观察者可能先看到其中一个块的新值。部分写入只覆盖被修改的字节，目标端仍可能合并原有数据。Linux UIO 实验实现说明将该规则定位到 **Base 6.4 §2.4.4.2**，并说明在目标发出覆盖某块的成功写完成后，随后对该目标发出的相关 UIO 访问可以观察到该次更新。§4 以 Requester 收到相关成功覆盖作为发出依赖事务的触发点。CPU 或 GPU 消费方仍按目标的同步与可见性规则访问，持久化按目标的持久性契约处理。这里核对到的是 PCI-SIG 公开讲稿与实验实现对条款的定位。各修订版的精确条文和适用例外仍需以正式规范核对。 [PCI-SIG 讲解第 23 页][granularity] · [Linux UIO 实验说明，完成与更新粒度][uio-illustrated] · [NVIDIA GPUDirect 可见性与排序示例][gpu-order]

第 23 页用传统 PCIe 的字节级更新保证作对照。以同一笔对齐的 128 B 写为例，传统非 RO 语义可按地址顺序逐步更新，通用软件不能据此假设整笔或整条缓存行同时变新。UIO 允许先更新后面的对齐 64 B 块，同时保证单块内被改动的字节一起可见。这样更贴近按缓存行组织的目标互连，同时允许两个数据块各自推进。 [PCI-SIG 讲解第 23 页][granularity]

**256 B 请求边界解决地址路由。** 若设备把一段 CXL Type 3 内存按 256 B 条带交给多个目标，跨边界的一笔请求可能没有单个目标能完整处理。因此 UIO 请求默认不跨自然对齐的 256 B 边界。讲座说，合适路径可由软件配置放宽这项限制，允许在仍然适用的 4 KiB、请求长度和目标约束下构造更大的请求。当前路径若按 256 B 交错到不同设备，源端仍需按目标拆分。§9.2 会跟一笔具体地址走过 decoder。 [PCI-SIG 讲解第 24 页][request-boundary] · [Linux UIO 实验说明，请求边界][uio-illustrated] · [CXL 4.0 §9.16][cxl]

## 6. UIO 的端到端启用条件

以网卡写主机内存为例，网卡侧是 **Requester（发起方）**，主机侧路径需要提供 **Completer（完成方）**能力。若有 Switch，沿途端口也要支持并正确配置承载这种流量的通道。实际核对可以顺着这四步走。 [PCI-SIG 讲解第 27–30 页][enable] · [Cadence SVC 说明][svc]

**先看链路上的 Flit Mode。** TLP 描述一笔事务，Flit 是链路传输单元。PCIe 6.0 引入的 Flit 长度为 256 B，可承载 TLP 字节及链路开销，CRC 和 FEC 按 Flit 工作。因此大 TLP 的开销取舍与 Non-Flit 模式有所不同。§5.3 的 256 B 是 UIO 请求所覆盖的地址边界，和这个线上封装的 256 B 分属两个层级。若从设备出发的链路进入 Flit Mode，后面任一跳只按 Non-Flit Mode 工作，这条端到端路径仍无法承载 UIO。 [PCI-SIG 讲解第 24、29 页][request-boundary] · [PCI-SIG Flit 格式讲解][gen7-webinar]

1. **看角色和链路。** 确认目标功能的 Requester / Completer 能力，并检查实际路径上的链路都以 Flit Mode 运行。记录产品、端口和固件版本。
2. **看通道和映射。** 确认沿途端口的 SVC（Streamlined Virtual Channel）能力、所选 VC 支持的协议、TC 到 VC 的映射和协商状态。VC0 保留给传统流量。
3. **看谁选择发包。** 平台软件配置路径后，还需要 Requester 在适用的地址和业务上选择发 UIO TLP。以目标设备文档确认固件、OS、驱动与设备各自的责任。
4. **看实际运行。** 用配置状态与 TLP trace 确认选定的读写确实走 UIO。测试超时、复位和回退，以及 Completion 压力下能否继续前进。

**支持、配置和发包是三个状态。** 例如某设备的主存数据缓冲区可走 UIO，同一功能仍可能按传统 PCIe 访问控制寄存器或发通知。PCI-SIG 讲座把每次访问何时选 UIO 留给实现，地址范围只是可能的选择依据。Completer 依收到的事务类型生成相应的完成。已有配置、枚举和控制路径可继续用传统通道，UIO 通道另行协商。旧设备和传统流量能够共存，混用的真依赖仍要按 §4 同步。 [PCI-SIG 讲解第 16、28–30 页][enable] · [Cadence SVC 初始化和软件控制][svc]

**SVC 默认映射和生效状态。** Cadence 的 PCIe 6.1 说明确认 Legacy 流量保留 VC0，支持 UIO 的端口使用 SVC，且 VC3 是 UIO 所需资源。Linux UIO 实验实现说明引用 **Base 6.4 表 2-46、§7.9.29**，列出 SVC 的默认用途：TC0 → VC0 承载传统有序流量，TC3 → VC3 用于 UIO，TC4 → VC4 在具备相应可选能力并选择 UIO 协议时可作为第二条 UIO VC。默认映射描述资源及默认用途。端到端生效还需要两端使用 SVC、启用并完成 VC 协商，核对实际 TC 映射和所选协议，并确认业务发出了 UIO TLP。PCI-SIG 公开讲稿第 16 页给出的是非零 VC 的概览。具体可用的 VC、默认值和初始化顺序取决于端口支持和采用的 Base 修订版。6.4 的编号与细节来自公开实验实现对规范的引用，正式原文仍需核对。 [Cadence 6.1 UIO 说明][cadence] · [Cadence SVC 初始化和软件控制][svc] · [Linux UIO 实验说明，SVC 与 TC/VC][uio-illustrated] · [PCI-SIG 讲解第 16 页][uio-flow]

**哪些访问仍用传统事务。** 第 32 页列出当时 UIO 定义的范围。传统 PCIe 的 AtomicOps 包括 Swap、FetchAdd 和 Compare-and-Swap，目标要以单个不可分割的读改写语义完成操作，用一笔 UIOMRd 接一笔 UIOMWr 无法提供同样的保证。DMWr（Deferrable Memory Write）也是具有自身协议语义的传统事务。讲座把向 UIO 扩展这类操作列作后续工作。本文据此把它们保留为兼容路径上的检查项，具体采用的 Base 修订版和 ECN 另查 PCI-SIG 的规范索引与正式条文。 [PCI-SIG 讲解第 28、32 页][system-limits] · [PCI-SIG Base 规范索引][base-index]

**启用 IDE 时还要按保护路径核对重排。** 讲稿第 26、33 页说明，当时的 Stream IDE 对同一受保护路径有顺序约束。它举例说，从端口 A 分去端口 B、C 的不同路径可以各自排序。若受保护的 Stream 穿过 RC，相应约束仍要跨 RC 保持。若 Stream 在 RC 终结，讲稿不要求将同一个 Stream 的逐路径约束继续带进这个 RC 后端。2026-03-19 的 *IDE TLP Reordering Enhancements* ECN 列出的受影响文档为 **PCIe Base 7.0**。公开索引说明 IDE Escort 为按 Stream 控制的可选机制，会对适用事务增加顺序约束。实现时还要按目标版本核对是否采用该 ECN，以及实际 Stream、事务类型和 Sub-Stream 的放行条件。 [PCI-SIG 讲解第 26、33 页][switch-order] · [PCI-SIG IDE 重排 ECN 官方索引][ide-ecn]

![图 3：逐跳核对 Flit Mode、SVC 和 TC 到 VC 映射，再核对地址范围和实际 UIO TLP](./assets/diagrams/enable-path.svg)

## 7. 排序职责、设计复杂度与资源转移

传统 Posted Write 把 Data → Flag 顺序的一部分交给了路径上的组件。一个 Switch 即便有相互独立的输出端口，也可能必须限制后到事务的转发，以免形成可见性错误。UIO 允许数据请求在不同队列和路径上独立推进，由 Requester 在最终发出依赖操作前收齐所需 Completion。**转移的是依赖执行权和部分排队压力。目标缓存行的一致性所有权仍由目标一致性协议决定。** [PCI-SIG 讲解第 16、26、31 页][uio-flow] · [Switch 与 RC 排序][switch-order] · [源端等待][tradeoff]

讲座说 Legacy Switch 从排序角度像共享总线，指的是相关事务要满足一个可观察的先后关系，即使实现有多个物理出端口和并行缓冲。举例说，若一个出口的慢写和另一出口的后继写受同一顺序约束，仲裁必须知道慢写是否已经推进到所需的位置。UIO 写 A、B 的完成分别返回，转发器可以在各自有资源的情况下先送出 B。若目标换成主机内存，RC 还要把 PCIe 事务映射到 CPU/GPU 的内部一致性消息。省下的可能是跨出口或跨 Die 的顺序协调，下一节会逐笔数它和缓存一致性各自的消息。 [PCI-SIG 讲解第 16、26 页][switch-order] · [PCI-SIG 双 Socket 案例，第 17 页][dual]

| 部件 | 可能简化或加速的工作 | 转入的状态、资源或约束 |
|---|---|---|
| **PCIe Switch** | UIO 通道里的独立流可由各 egress 自行调度，减少需要跨端口协调的排序门控。慢端口有机会只拖住经过自己的流 | 需要 UIO VC 的映射、流控和混流验证，保证请求拥塞时 Completion 仍能前进。物理缓冲和仲裁策略决定背压能否继续蔓延。启用 IDE 时还需检查 §6 的版本和 Stream 条件。 |
| **RC / I/O Bridge** | 允许减少为传统 PCIe 顺序语义做的跨 Home、跨 Die 协调，把请求更早送到目的地。收益取决于原有 RC 的排序范围和内部路由 | 需要衔接 PCIe 请求与内部完成，在满足目标可见性条件后返回 Completion。回包排队、错误状态、IOMMU 和内部一致性路径仍需处理，传统流量仍走其既有语义 |
| **Requester / DMA 引擎** | 已知依赖的 DMA 批次可并行发出，某批数据处理完即可推进该批的通知。独立批次可以相互重叠，隐藏部分 RTT | 增加请求关联、完成计数、错误与超时处理，以及发布依赖的状态。小批次或频繁 fence 直接暴露完成往返，批量并发则增加在途占用 |
| **Completer 与软件** | Completer 可以按目标的可见性条件完成各笔独立事务，软件能根据设备角色和地址选择适用路径 | Completer 需要处理写回包和读返回的拆分规则。软件或固件需要发现并配置路径、选择使用范围，并协调异常、复位及回退 |

PCI-SIG 的公开材料同时列出了 Switch/RC 排序简化和更长的源端 Flag 关键路径。Cadence 的控制器设计摘要给出了一个具体工程方案：用链表组织共享流控下的接收缓冲，减少接收缓冲的容量需求，并分析数据通路宽度和实现时钟。另一份验证摘要列出了完成拆分/合并和事务 ID 的检查项。这些资料支持**局部排序逻辑有简化空间，端点和验证承担新增工作**的判断。摘要缺少可复核的硅面积、缓冲大小或量产功耗对照。 [PCI-SIG 讲解第 26–33 页][switch-order] · [Cadence 控制器设计摘要][controller-talk] · [UIO 验证议题][cadence-talk]

**性能收益的条件。** 在快慢目标混流下，只有快流确实在等待慢流的顺序条件，去掉该约束才可能降低快流的尾延迟。若快流等的是同一个饱和的内存控制器、全局共享缓冲或物理出端口，UIO 仍会遇到资源冲突。读取跃过无关写入有机会降低加载后的读延迟。与此同时，写 Completion 和读 Completion 竞争反向链路，可能让回包端成为新的瓶颈。批次足够多时，可用独立事务覆盖往返。14-bit Tag 及读写、TC 间的独立标识空间提供了发挥空间，实际并发还受端点上下文、链路信用和返回吞吐限制。 [PCI-SIG 讲解第 21、28、31 页][tags] · [UIO 的系统限制][enable] · [Synopsys 的 RTT 与 Tag 深度说明][synopsys]

![图 4：UIO 将发布依赖与回包跟踪交给 Requester，目标 HA 继续处理一致性](./assets/diagrams/ordering-transfer.svg)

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

*PCI-SIG 第 17 页原图节选。左侧画的是采用入口 Wr$ 的传统实现，右侧画的是直达远端的 UIO 实现。© 2024 PCI-SIG。[讲稿原件入口][dual]*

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

*AMD 白皮书原图，第 12 页图 7 和第 13 页图 8。图 7 中上方连接两个 I/O Die 的 G 链路承担跨 Socket 互连，外接 PCIe 与 DDR5 都落在各自的 I/O Die 上。图 8 的 NPS=4 展示单 Socket 内也有地址与计算核的不同局部性。这两张图用于定位真实产品的链路和内存拓扑。内部逐笔写的完成与排序实现仍需平台证据。[AMD 白皮书][amd-topology]*

**具名平台的传统对照。** NVIDIA Vera 指南公开用每个目的端 x16 实例 **54 GB/s** 描述其远端 Socket P2P 写入的上限，并说明 local P2P 与 remote P2P 的路径差异，还讨论跨 Socket NVMe 流量的 RO 配置。这是平台文档给出的限制，与实际事务选择、路由和传输方向有关。单一物理通路的带宽上限应与是否有残余排序阻塞分别看。该资料的 UIO 启用和对照数据待核实。 [NVIDIA Vera I/O 手册，PCIe P2P Bandwidth 与 Relaxed Ordering][vera]

### 8.3 Arm / Broadcom OCP 模型的基线与限制

**工作负载和对照组。** 2025 OCP 讲稿将设备端 TX / RX 引擎接到包含 Root Port、地址翻译、一致性互连和内存的主机模型。TX 包括顺序小读 WQE、随机且大小可变的 payload 读、顺序小写完成条目。RX 包括顺序小读 WQE、随机且大小可变的 payload 写、顺序小写 CQE。第 10–12 页的两组标签为 **Strict** 和 **UIO**。Strict 模型让较慢的写入约束无关读请求的返回，UIO 模型让这些引擎按独立的顺序流推进。这是一组设备加主机的模型对照。讲稿也把 UIO VC3 与保留的严格流量 VC0 并存列为系统约束。 [Arm / Broadcom OCP 讲稿，第 9–13 页][ocp-model]

这里可以把 §8.2 的 W0 理解为图中的慢 RX Payload Write，把 R2 理解为另一引擎读取下一份工作或发送数据的请求。设备处理不同的包或工作项时，下一份工作项不一定依赖上一份 RX 数据完成。Strict 中这种无关读仍可能受顺序门控。把流量拆成独立顺序流后，等待仍会落在本批必须完成的数据和通知上，但另一引擎有机会继续取数。这是为什么模型要同时看读应答延迟、写可见性和总吞吐。 [Arm / Broadcom OCP 讲稿，第 9–13 页][ocp-model]

*OCP 讲稿第 9 页原图。可沿 TX 的 WQE → payload → completion，或 RX 的 WQE → payload → CQE 看设备在何处向主机发读或写。WQE 是队列工作项，CQE 是对软件发布的完成条目。[模型讲稿][ocp-model]*

**延迟与吞吐的观测口径。** 延迟图给读标的是设备看到的 RTT，给传统 Posted Write 标的是从交付到 **Global Observability** 的区间。两者的起止点不同。图中值得关注的是 **慢写是否拖住无关读的返回**。吞吐图横轴是总缓冲区地址空间（MiB），表示这次模型扫描的地址范围。小地址范围时两条曲线都在约 107–108 GB/s。靠近图中 60K MiB 刻度时，UIO 约 90 GB/s，Strict 约 73 GB/s。这些是按图估读的模型吞吐。横轴表示地址范围，讲稿未给出发生瓶颈的某一级硬件缓冲容量。讲稿同时指出，WAW 依赖较多时，UIO 性能可能下降，端点的流水需要覆盖写返回延迟。 [Arm / Broadcom OCP 讲稿，第 10–13 页][ocp-model]

*OCP 第 10–12 页原图。第一张的绿色箭头标的是模型中的等待关系。第二张对照相同事务流，第三张才是总吞吐曲线。三图均为模型结果。[模型讲稿][ocp-model]*

**可外推的边界。** 模型支持一种可检查的机制：严格排序域里，慢写的可见性长尾能传播到独立读。公开页没有给出足够信息重建请求分布、队列和完成预算，也没有以 §8.1 的 Legacy Direct Home 为基线逐项控制 RO、IDO、多 VC、NUMA 和目的地调度。在优化 Legacy 上仍有多少负载触发同类门控，需要目标平台证据。讲稿中的曲线归为**模型结果**，当前没有从这组曲线推导产品收益、DPDK 包速率或跨 Socket 增量。 [Arm / Broadcom OCP 讲稿，第 9–13 页][ocp-model]

## 9. 有明确机制或公开案例的工作负载

主存案例中，Home 位于 CPU 互连内。下面依次把目标换成另一块 GPU 的显存、CXL 设备上的 HDM，以及 SSD 写回的主机队列。判断顺序相同：先定位发起端和地址，再找通知交给了谁、该等哪种完成。

### 9.1 GPU ↔ GPU 的 PCIe 多路径传输与完成通知

这是**候选用例**。两块 GPU 之间搬运权重或张量时，参与方是源 GPU 的传输引擎、可能存在的 PCIe Switch 和目标 GPU 的显存。先固定复制方向、地址可达性以及实际使用的互连，再判断是否有两条可用路径，以及分片到达后由谁通知消费者。

![两种 GPU 数据路径，PCIe P2P 经 Switch 转向对端地址窗口，NVLink 经 GPU 自身互连](./assets/diagrams/gpu-p2p-path-options.svg)

**从一条可用路径开始。** 在 GPU A 的复制引擎向 GPU B 写这一实现里，驱动先建立对端可达的地址窗口。复制引擎读源显存后，把写 TLP 发往映射到 GPU B 的地址。若 Switch 和平台允许下游端口间转发，数据可以在 Switch 内转向 GPU B，最终由 GPU B 的 I/O 与内存路径更新目标缓冲区。若实际路径被配置为上行，或两个设备跨不同 Root Port，要求 Host Bridge 的 P2P 路由与访问控制也支持该目标。设备、驱动还可以选源端写、目的端拉读，或者按拓扑选 NVLink。后面的分片完成图只对应**源端以 UIO 写推送**这一情形。 [NCCL GPU P2P 与拓扑][nccl] · [NVIDIA GPUDirect 地址映射及拓扑说明][gpu-order] · [Linux PCI P2PDMA 的路径条件][linux-p2pdma]

具名系统上，要区分 **GPU 间走 NVLink/NVSwitch** 与 **GPU 间实际走 PCIe P2P**。NCCL 的平台文档说明两者都可作为 P2P 路径，选择取决于拓扑与运行时。若代表性流量已经走 NVLink，PCIe UIO 对这段传输缺少直接作用点。若通过 PCIe 且只有一条有效路径，收益要从该路径上仍存在的排序阻塞或显式完成需求中找。 [NCCL GPU P2P 与拓扑][nccl]

**从一条路径扩展到两个可传输的分支。** PCI-SIG 第 18 页给出两个尺度。一是设备有多个主机端口，可以就近走去目标的链路，从源头减少部分跨 Socket 或跨 Die 流量。二是加入独立的设备间链路或多台 Switch，让两端有潜在的对等路径，省掉中间跳数或分摊流量。套到 GPU ↔ GPU 搬运，可以让两个引擎或端口分别写独立的 tensor 分片。 [PCI-SIG 讲解第 18、25 页][multi-path]

*PCI-SIG 第 18 页原图。设备和 Switch 之间画出了独立的链路，图中设备未绑定某个已量产的 GPU 型号。© 2024 PCI-SIG。[讲稿原件][multi-path]*

**两条路径能并行的条件。** 两个合法地址映射都能到达目标，而且带宽瓶颈没有收敛到同一条上联、同一接收端口或同一显存服务点时，分片才可能提高有效吞吐。若 A、B 分片必须齐备才能启动消费 kernel，源端要按各自端口的 Requester 及事务标识收齐两路成功完成，再发整批通知。目标 kernel 仍按运行时提供的可见性和同步契约消费数据。若消费可以按分片启动，依赖可细分到分片一级。 [PCI-SIG DMA 依赖示例][source-order] · [NVIDIA 多链路设计摘要][nvidia-uio] · [GPUDirect RDMA 的有序与可见性说明][gpu-order]

**多链路的几种目标。** 第 15、25 页讨论的不止聚合带宽。独立路径有机会绕开拥塞，降低尾延迟。多条路径也为故障切换、路径可用性和低负载下按需保留链路提供设计空间。这里要看不同路径是否真的避开同一瓶颈、故障后怎样处理已发事务、低功耗链路如何恢复，以及由谁决定分流。UIO 提供独立事务和完成这一层能力，链路发现、选路、聚合和故障恢复仍要由相应的系统设计实现。讲座当时把 Multi-Path、Multi-Link、Bundling 和 Link Aggregation 当作相关方向。NVIDIA 的 2025 年会议摘要讨论了实际设计中混用和多链路的顺序问题。具名 GPU 的 UIO 开关和实测仍待确认。 [PCI-SIG 讲解第 15、18、25、34 页][webinar-motivation] · [NVIDIA 的 UIO 系统设计议题][nvidia-uio]

对于 **NIC → GPU 的 GPUDirect RDMA**，还需确认 GPU 消费方的可见性范围。NVIDIA 的 CUDA Driver API 明确把部分支持硬件上同时使用的多条 GPUDirect 写路径视为不同排序域，并指出跨路径的顺序由使用方另行保证。这是存在真实跨路径同步需求的产品文档证据，适合用来检验 UIO 能提供哪一段确认，以及 CUDA 或传输层仍需提供哪一段同步。 [CUDA Driver API，cuFlushGPUDirectRDMAWrites][cuda-flush] · [GPUDirect RDMA 可见性][gpu-order]

![图 6：GPU 的两个独立分片经两条有效 PCIe 路径写入，覆盖两个分片的通知等待两路完成](./assets/diagrams/gpu-p2p.svg)

### 9.2 CXL.io UIO 访问对端 HDM

这是 **CXL 4.0 规范允许的用例**。一块 NIC 或加速器需要向内存扩展设备写缓冲区，数据可在条件满足时留在 Switch 下。GPU 例子访问的是对端设备窗口，这里把目标换成 **CXL Type 3 内存扩展设备**上的 **HDM（主机管理的设备内存）**。“主机管理”描述地址范围由主机软件配置，数据经哪条路由拓扑和地址解码决定。Requester 发 **CXL.io UIOMWr**，写数据和回 UIO Completion 使用该协议。下文讨论这一条访问机制，CXL 还定义了适用于其他条件的 Direct CXL.mem。 [CXL 4.0 §9.16、§1][cxl] · [CXL Consortium 公开技术讲解][cxl-webinar]

CXL 4.0 §9.16 图 9-25 给出四个目标。Target 1 / 2 构成可在同一 Switch 内直达的 2-way 交错集合。访问另一分支上的 Target 3 / 4 时，请求上行到 Host Bridge，再经另一个 Root Port 下行。在第一种情形，数据请求和相应完成可留在 Switch 下方，减少主机上联流量。软件配置仍需要主机参与。 [CXL 4.0 §9.16、图 9-25][cxl]

*CXL Consortium 公开讲稿第 17 页原图，展示 Switch 下的对等访问概念。下方四目标路线图为本文示意。CXL 4.0 评估版图 9-25 可从证据目录直接打开 PDF 第 895 页。[公开讲稿][cxl-webinar] · [CXL 4.0 图 9-25 原件入口][cxl]*

![图 7：同 Switch 的 Target 1、2 可直转，另一分支上的 Target 3、4 经过 Host Bridge](./assets/diagrams/cxl-direct-route.svg)

**能力、地址与错误返回。** 软件核对目标、Switch、Host Bridge 的 UIO 能力，配置路径与选定 HDM 范围。Switch 的同虚拟层级（VH）路由、下游端口的 UIO To HDM Enable、HDM decoder 的 UIO 位，以及目标地址对应的交错位置共同决定下一跳。该 P2P UIO 用例要求 1、2、4、8 或 16 路交错，地址从使用 Standard Modulo 的 CFMWS 窗口划出。表 9-18 区分 Switch 和目标设备的行为。例如在启用相应端口的 Switch 上，完整匹配且 decoder 对该范围允许 UIO 时可转发到对等端口。到了设备，完整匹配启用 UIO 的 decoder 才按 PCIe Base 的 UIO 规则响应。若命中目标 decoder 但该 decoder 禁用 UIO，或在目标处只有部分匹配，则返回 Completer Abort，UIO 写不会提交。 [CXL 4.0 §9.16、表 9-18][cxl]

设同一 Switch 的二路交错窗口每 256 B 换一次目标，从窗口基址开始依次把 0–255 B、256–511 B、512–767 B 分给 Target 1、Target 2、Target 1。这是辅助理解的地址例。假设路由器收到一个从偏移 224 B 开始、长度 64 B 的 TLP，这个范围会覆盖两个目标。规范表的注释说明，Switch 的相应下游入口可按起始地址转发，由目标检查访问长度并中止横跨交错边界的写。按 Base 6.4 公开实验实现援引的默认 256 B 请求边界，源端本就应拆开这笔请求，也要遵守实际交错边界。Requester 收齐分片的成功完成再发布对应依赖。例子里的交错粒度用于**选择目标**，§5 的 64 B 用于判断**对齐块内的更新可见性**。 [CXL 4.0 §9.16.1、表 9-18 注释][cxl] · [Base 6.4 请求边界的实验实现说明][uio-illustrated] · [PCI-SIG 讲解第 23 页][granularity]

**目标一致性与软件证据。** 若目标是 HDM-DB，且 CPU 缓存中的副本需要失效或取回，目标设备通过 **CXL.mem Back-Invalidate** 与主机交换所需的 snoop / 响应，按一致性条件推进写入。CXL.io 数据面直转节省的是经主机中转的路径，CXL.mem 回主机的一致性交互仍可能进入完成关键路径。SK hynix NAND Product Solutions 的公开专利提出先触发一致性准备、再发 UIO DMA，可看作针对这段延迟的候选方案。Linux/QEMU 公开分支与测试覆盖枚举、路由配置、回退和撤销，物理链路吞吐及 HDM 一致性代价仍需硬件数据。 [CXL 4.0 §2.2.1][cxl-bi] · [SK hynix 公开专利 US12579068B2][skhynix] · [Linux/QEMU 测试仓][tests]

![CXL.io 同 Switch 直转至 Type 3 目标，目标在有冲突时经 CXL.mem 与主机缓存交互，然后返回写完成](./assets/diagrams/cxl-hdm-backing.svg)

*CXL Consortium 第 18 页原图。右侧以 Type 2 设备示范如何由端点发起 BI 并与主机缓存交互。图对应公开讲稿里的该种访问序列。本文的 Type 3 UIO 写沿用的是“数据可以直转，缓存冲突仍要处理”的机制，精确消息序列需按访问类型和实现核对。[公开讲稿][cxl-webinar] · [CXL 4.0 §2.2.1][cxl-bi]*

*SK hynix 专利图 5 给出拓扑，图 4 把写流程分成两段。先由 PCIe 设备发代理 Back-Invalidate 请求，让主机一致性控制单元处理指定地址范围。收到此阶段的确认后，才经 Switch 把 UIO 写送到 CXL.mem 设备，并由目标回写完成。这是一种把一致性准备提前的专利方案，其额外确认和适用条件需要和普通 CXL.mem BI 路径分别判断。[专利原件图 4、5][skhynix]*

### 9.3 NVMe CQ 更新与 MSI-X 的显式写确认

§1 的 Flag 在这里变成主机内存中**完成队列（CQ）的一条记录（CQE）**。以主机读 SSD 为例，SSD 把读出的数据写回主机缓冲区，再写 CQE。CPU 可以轮询队列，也可以等 MSI-X 后再检查。SanDisk 的公开专利描述了一类实现，让控制器用 UIOMWr 写 CQE，等主机返回对应写完成，然后发 MSI-X。这样 SSD 端可以观察到 CQE 写完成，同时要承担回包和通知前等待。专利还讨论合并通知，属于设计实例。具名 SSD 的量产启用和实测对照待核实。 [NVM Express PCIe Transport][nvme] · [NVM Express 队列说明][nvme-queues] · [SanDisk 公开专利 US12625828B2][sandisk]

*SanDisk 专利原图，按图 2、4、5 排列。图 2 是原有通知流程。图 4 在 CQE 写入与 MSI-X 通知之间增加了控制器观察到的 PCIe 完成。图 5 展示专利中的内部关联方法。设备如何关联 CQE 写与待发中断取决于实现。[专利原件图 2、4、5][sandisk]*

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

这是 §3.2 的 A1a 在真实系统里的近似应用：packet buffer 是 Data，RX 队列的就绪状态是 Flag。收包时，轮询核看到的是 NIC 按队列协议发布的状态。是否需要 RC 跨多个 Home 维持顺序、是否有不相关事务正在被拖住，则取决于网卡对缓冲区和队列的实际放置。Intel 的两项硬件对照分别改变 CPU 与 NIC 的相对位置、同核线程数，可以用来理解这条路径上还有哪些独立变量。 [PCI-SIG 第 11 页生产者与消费者示例][producer-cases] · [DPDK PMD 指南][dpdk] · [Intel DDIO 对照][ddio] · [DPDK Test #8][dpdk-perf]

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

*Intel VTune Cookbook 的本地与远端硬件对照，第 75、77 页。原图的 Socket 编号与上面的抽象图相反。[原件入口][ddio]*

**公开硬件实测二 · 报告标为 1C1T 与 1C2T 的转发对照。** Intel DPDK 25.11 报告 Test #8 在同一处理器下挂两张 PCIe 5.0 x8 E830，每张用一条队列。原报告表 25 中，64 B 帧分别为 **142.42** 和 **210.98 Mpps**，256 B 的两组结果均为 **90.58 Mpps**，达到所列线速。表 24 同时把 BIOS Hyper-Threading 列为 Disabled，命令说明却给出同一物理核的两个逻辑核，图 19 也区分 HT OFF 与 ON。报告未解释配置表与图例的差异，因此这里保留报告分组与数值，避免把差值单独归因于某个 BIOS 设置。该组实测没有切换 UIO。 [Intel NIC 25.11 Test #8，第 27–29 页，表 23–25、图 19][dpdk-perf]

*Intel DPDK 25.11 报告的图 18、表 25 和图 19。第一张确定网卡与仪表怎么接，后两张给出同一组线程对照的数值和曲线。[实测报告][dpdk-perf]*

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

回到最初的 Data → Flag，UIO 让路径能够独立转发数据，由生产者等实际依赖的完成再发布。这项改变可以与已有的 Direct Home 共用。它能省多少取决于互连还有多少排序等待，源端则要支付写回包、在途状态和通知往返。PCI-SIG 讲座还把功耗效率和实现成本列为多路径扩展的目标。少走几跳、减少跨 Socket 往返或在低负载时停用部分链路都有可能降低代价，公开讲稿没有产品功耗或面积对照。 [PCI-SIG 讲解第 17、25–26、31、34 页][webinar-motivation] · [OCP 性能模型][ocp-model]

[ecn]: ./evidence/README.md#pcisig-uio-ecn
[webinar-video]: ./evidence/README.md#pcisig-uio-video
[basics]: ./evidence/README.md#pcisig-uio-webinar
[traffic]: ./evidence/README.md#pcisig-uio-webinar
[legacy]: ./evidence/README.md#pcisig-uio-webinar
[producer-cases]: ./evidence/README.md#pcisig-uio-webinar
[webinar-motivation]: ./evidence/README.md#pcisig-uio-webinar
[gen7-webinar]: ./evidence/README.md#pcisig-gen7-webinar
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
