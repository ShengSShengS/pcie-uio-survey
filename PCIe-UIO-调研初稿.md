# PCIe UIO 调研

技术调研 · 证据复核 2026-12-04

## 1. UIO 是什么

**PCIe UIO（Unordered I/O）是一种 PCIe 内存读写方式。** 它为内存写增加了事务层完成响应，让发起设备知道写操作是否成功完成。 [PCI-SIG UIO ECN][ecn]

![UIO 写增加了由目标返回的事务层完成。](./assets/diagrams/uio-write-loop.svg)

例如网卡先写包数据，再写「数据就绪」标志。传统路径允许网卡提前把标志交给互连，由互连保证消费者看到标志时数据已可读。改用 UIO 后，网卡等这批数据的成功完成，再发就绪标志。独立的读写可以继续推进。 [PCI-SIG 讲稿第 9、16、22 页][source-order] · [Linux DMA 内存屏障][barrier]

这里有三个时点。相邻 PCIe 端口的链路确认表示包走完了这一跳。UIO 写完成由本笔写的完成方返回。CPU 看到就绪标志后，仍按驱动约定同步和读取数据。例如，对一致性 DMA 描述符，驱动可在读到设备交还所有权后执行 `dma_rmb()`，再读取描述符里的其他字段。 [PCI-SIG 讲稿第 7、16 页][uio-flow] · [Linux DMA 内存屏障][barrier]

PCI-SIG 在 2023 年 4 月发布 UIO ECN，同年 7 月纳入 PCIe Base 6.1。它是可选能力，所经链路须运行于 Flit Mode。 [UIO ECN][ecn] · [Base 6.1 发布记录][base-61] · [Cadence 6.1 UIO 说明][cadence]

## 2. UIO 为什么可能有用

### 2.1 慢写从哪里来，为什么会拖住独立快读

同一张网卡可以一边把接收的包写入 **Socket 1 的 RX 缓冲区**，一边读取 **Socket 0 的另一条 TX 队列**，取下一笔发送工作的描述符。两笔访问地址不同，TX 可以继续取描述符，无须等待 RX 数据。以下是用于解释机制的工作负载例子，OCP 公开模型也分别建模了 RX payload 写和 TX 描述符读。 [OCP 第 9–11 页][ocp-model]

| 写延迟为什么不同 | 一笔具体的写会多做什么 |
|---|---|
| **目标位置不同** | NIC 接在 Socket 0，写本地内存可留在本地互连。写 Socket 1 主存则要走 Socket 间互连，并等远端目标接收和处理。即使采用 Direct Home，这一段仍在。 |
| **同一地址的缓存状态不同** | 前一次写目标行时没有其他副本，后一次写只覆盖 16 B，而另一个核心缓存里持有该行的最新脏数据。后一次可能要发 snoop、取回旧行并合并未覆盖的字节，即便地址和拓扑都相同。 |
| **入口或目标的排队不同** | 比如一次 RX 突发写满远端端口或内存控制器的队列，写必须等缓冲或信用释放。某些支持 I/O 写入 LLC 的平台上，命中可直接更新，未命中时还可能要分配新行、逐出旧行并写回脏数据。 |

这些延迟可能同时发生。Intel 在特定双路 Xeon＋40G NIC 的 DDIO 测试中把转发核从本地移到远端，报告的入站 PCIe 写平均延迟从 **135 ns 变为 240 ns**。这是该平台和配置的实测，包含缓存和 NUMA 条件的变化。该数值不能用来推算单次跨 Socket 跳转的开销，测试也没有切换 UIO。 [Intel VTune Cookbook，架构背景与 Remote Socket Accesses][ddio] · [Arm Home Node 与 Snoop Filter][arm-ccn]

**写本身慢，和把别人也拖慢，是两件事。** 在 RX/TX 例中，若本地目标和返回链路已有空闲资源，但现有传统排序规则仍要求 R 的结果等前序慢写推进，就发生了由保序造成的**队头阻塞（HOL）**。这个等待可能发生在读请求放行前，也可能发生在本地数据已准备好、读完成尚未返回时，取决于实现和适用的事务组合。下图画的是后一种。 [PCI-SIG 第 10–13、15–16 页][ordering] · [OCP 第 10–11 页][ocp-model]

![模型机制示意：移除排序等待后，独立快读可以先完成，慢写仍由自己的目标处理。](./assets/diagrams/uio-independent-read.svg)

UIO 能解除的是图里的**顺序等待**。若远端出口已满，而本地读有可走的独立路径，它仍有机会先完成。若两笔事务都堵在同一个已满的队列、出口或返回通道，改排序规则也得等资源。若后面的读就是在读前一笔写的数据，发起方仍须按应用约定满足这条依赖。 [PCI-SIG 讲稿第 16、22、26、31 页][tradeoff]

### 2.2 多条路径可以独立搬运数据

设备可把互不依赖的数据 A、B 分开写。B 即使先完成，只要通知代表「A 和 B 都就绪」，源端就还要等 A。对这样的批次，源端掌握发布时点，路径可以各自调度。两个实际可用的入口或链路仍由设备、平台和软件提供。 [PCI-SIG 讲稿第 18、22、25 页][multi-path]

![B 先完成，覆盖 A 和 B 的通知要等两份数据都写成功。](./assets/diagrams/requester-completion.svg)

例如一块有两个 PCIe 入口的加速器同时写两个 NUMA 域，平台可以把每份数据从离其目标较近的入口发送。两个入口使写可以并行，UIO 写完成使源端能知道何时发布覆盖两份数据的通知。如果两笔写会覆盖同一地址，或第二笔要消费第一笔的结果，源端就需要把这两笔排好再发。 [PCI-SIG 第 18、22、25 页][multi-path] · [Base 6.2 排序与完成规则][spec-id]

### 2.3 保序职责转移到哪里，代价落在哪里

**UIO 把「等数据写好后再发通知」的职责交给请求发起方。** 互连可以少为独立流做顺序协调。发起方则要保存依赖、收齐完成，再放行通知。具体能省多少，要分别看**设计状态放在哪里**、**运行时等待发生在哪里**。 [PCI-SIG 讲稿第 16、22、26、31 页][tradeoff]

#### 设计状态从互连转向请求发起端

固定一条服务器路径。网卡经 Switch 和 Root Complex（RC）访问主存。慢写 **Data** 去远端 Home Agent（HA），本地快读 **R** 读取另一个缓冲区，**Flag** 写入本地供 CPU 轮询。R 与 Data 无业务依赖，Flag 依赖 Data。两种方式使用相同的物理入口和目标。 [PCI-SIG 双 Socket 示例][dual] · [OCP 慢写与独立读模型][ocp-model]

![同一条服务器路径上，传统方式由互连执行适用的保序规则，UIO 由网卡跟踪完成后再发 Flag。](./assets/diagrams/ordering-transfer.svg)

传统方式里，网卡可以先把 Data 和 Flag 都交给互连。沿途的队列和仲裁按适用的 PCIe 规则约束后继事务，RC 把这个顺序接到主机内存的可见性规则上。UIO 方式里，网卡先留住 Flag，收到这批 Data 的成功完成才发它。互连获得的自由度是按资源转发独立的 Data 和 R。 [PCI-SIG 讲稿第 9–11、22、26 页][switch-order]

| 部件 | 可以少做什么 | 要保留或增加什么 |
|---|---|---|
| **PCIe Switch** | 适用的 UIO 流量可以减少为传统顺序做的跨出口协调 | 路由、链路信用、服务仲裁和完成前进仍由 Switch 处理。共享资源仍会造成背压 |
| **RC / 主机桥** | 独立写可以较早送给各自的 Home，减少为跨目标发布顺序做的协调 | 接收内部结果、生成返回给 NIC 的 PCIe 写完成，还要继续支持传统流量。内部确认的形式由平台实现 |
| **Requester / NIC DMA** | 可并行推进互不依赖的批次 | 记录每批依赖和在途写，核销分段或合并的完成，收到失败或超时时走恢复路径 |
| **目标 HA 与返回路径** | 目标可以按自己的资源处理独立工作 | HA 仍按需要执行 snoop、取回脏数据等一致性工作。新增写完成还会占用返回带宽和 Cpl 队列 |

实现验证也随之改变。Switch 和 RC 要验证拥塞时完成仍能向前走。NIC 要验证完成乱序、分段或失败时，Flag 都在正确的时点发出。共享 Tag 的具体计账见 §6.2。现有公开材料能说明局部逻辑有哪些简化机会，整个平台能省多少面积、缓冲和功耗仍缺可复核的产品对照。 [PCI-SIG 第 16、26 页][switch-order] · [Cadence 控制器设计摘要][controller-talk] · [Cadence 验证议题][cadence-talk]

#### 独立快读与本批通知的等待分开看

下图假设两种方式的远端写服务时间相同。传统路径上，R 的结果受先前慢写的排序约束。UIO 路径的本地目标和回程有空余资源。图只比较事件先后。 [PCI-SIG 讲稿第 28、31 页][tradeoff] · [OCP 讲稿第 10–11 页][ocp-model]

![同一笔慢写下，传统路径中的独立读结果会被顺序挡住。UIO 可以提前返回快读，Flag 则在 NIC 处等待写完成。](./assets/diagrams/ordering-timeline.svg)

1. **快读 R 看自己的完成。** 本地目标可以早早读出结果。在图示的严格排序基线里，路径暂未放行这笔读的完成。UIO 放开这项约束后，R 可先回到网卡。
2. **Flag 看最后一笔必要的 Data 写完成。** 传统方式可以提前把 Flag 送进路径，等 Data 可见再放行。UIO 的网卡要等写完成实际返回，然后才把 Flag 发出去。同一批次若写了多个块，等的是最后一笔必要的成功完成。
3. **连续批次看在途量和返回压力。** 假设目标是持续写 64 GB/s，写完成往返 1 μs，仅覆盖这段往返就要维持约 64 KB 数据在途，约合 250 笔 256 B 写。这是流水估算。还要核对 NIC 的跟踪容量、Cpl 信用和写完成对读完成的挤占。若共用出口已满，两种流量仍会争用它。 [PCI-SIG 讲稿第 21、31 页][tags] · [Base 6.2 完成规则][spec-id]

<details class="reading-notes" markdown="1">
<summary>展开原页 · 传统排序、UIO 机制与代价</summary>

##### PCI-SIG 第 9 页 · 两个小表定义要保护的结果

[原件｜PCI-SIG UIO 讲座 · PDF 第 9 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=9) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-9)

左边先讲 CPU 和设备如何访问不同存储，再把 P、NP、Completion 引进来。右上黄色例子是单向发布，B 先读取 Flag 再消费 A 的 Data。最重要的是底下列出的结果组合，旧 Flag 时 Data 可以先变新；看到新 Flag 却读到旧 Data 才会破坏约定。右下绿色例子是双向，X 和 Y 各自先写后读，后文会解释为什么讲座给定的有序场景排除了双方都读到旧值。[讲稿][legacy]

##### PCI-SIG 第 10 页 · 对着原表找 A1a 和 C2

[原件｜PCI-SIG UIO 讲座 · PDF 第 10 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=10) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-10)

上半部分把“有各自信用”与“仍需要排序”放在一起，理由有两个：保护消费者看到的数据、给完成留出前进路径。下半部分把这两个目标落到矩阵。找到行 A、列 1 就是后到 P 对先到 P；找到行 C、列 2 就是后到 C 对先到 NP。观察同一格的 a、b 时还要查它们各自适用的 TLP 和属性条件。[讲稿][ordering]

##### PCI-SIG 第 11 页 · A1a，Flag 写走得过快

[原件｜PCI-SIG UIO 讲座 · PDF 第 11 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=11) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-11)

左侧文字先固定地址和初始值，再说设备最后发 Flag。右图从下方设备沿 Posted 队列向上看主机的排序域和一致性域。右侧地址表中，红色的 Flag 已是新值，排在写队列里的尾部 D0…Dn 对应的部分数据仍旧。左下的非树示意把错误归因到两组写分走不同路径，原本共同的门控看不到另一支路的进度。[讲稿][producer-cases]

##### PCI-SIG 第 12 页 · B1a，另一设备的读走得过快

[原件｜PCI-SIG UIO 讲座 · PDF 第 12 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=12) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-12)

左侧文字把 Flag 移到设备 B 的 MMIO。右图先跟底部 A 到 B 的 Flag，再跟从 B 经 Switch 向主机发出的读。红色读线绕到尚未应用的写前面，右侧地址表因此还有旧值。左下小图把 A 写主存与 B 读主存分成不同路径，提示就算 B 确实已收到 Flag，跨路径读仍须覆盖 A 的前序写。[讲稿][producer-cases]

##### PCI-SIG 第 13 页 · C1a，CPU 的读完成走得过快

[原件｜PCI-SIG UIO 讲座 · PDF 第 13 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=13) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-13)

左侧文字换成 CPU 消费者和设备内的 Flag。右图从 CPU 发出的 MMIO 读跟到设备，再沿红色返回线找携带新 Flag 的 Completion。设备先前发的 Data 写还有一部分留在 Posted 队列里，红色完成却先到 CPU。左下图把数据写和 Flag 的读完成放在不同路径。和第 12 页并排看，保护点从“设备 B 发出的读”移到了“返回给 CPU 的读完成”。[讲稿][producer-cases]

##### PCI-SIG 第 15 页 · 传统规则的规模化限制

[原件｜PCI-SIG UIO 讲座 · PDF 第 15 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=15) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-15)

按正文四组问题读：第一组把全路径排序负担追溯到发起端缺少 Posted 写完成；第二组说单上行端口限制聚合带宽；第三组说独立的 P2P 路径可能少走几跳；第四组把并行路径联系到拥塞和可用性。页末仍要求保留生产者–消费者约定，以及与旧流量共存。RO、IDO 仍可在原排序模型里放宽部分条件，评估时要留在基线里。[讲稿][webinar-motivation]

##### PCI-SIG 第 16 页 · 新事务沿用 P、NP、Cpl 三类信用

[原件｜PCI-SIG UIO 讲座 · PDF 第 16 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=16) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-16)

> Source enforces the ordering

看中间的项目列表，UIO 写要回完成，仍吃 P 信用；UIO 读吃 NP 信用；完成走 Cpl。再对着下方表，前两行大多是 Y/N，末行 Cpl 对 P、NP 为 Yes。星号在表下解释，如果完成也被前序请求卡住，等完成释放资源的发起方就可能无法继续。上面的原句要结合 Flag 那行读，源端等本批必要完成后再发依赖操作。[讲稿][uio-flow]

##### PCI-SIG 第 20 页 · 先看收益各落在哪一层

[原件｜PCI-SIG UIO 讲座 · PDF 第 20 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=20) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-20)

这页是后面几页的目录式总结。Tag 解决在途并发，64 B 是单块可见性，256 B 交错涉及地址路由。DMA 能用描述符识别依赖，而多路径与 Switch/RC 简化涉及互连实现。把每项对应到不同部件，才能看清加快一段时会不会给另一段增加压力。[讲稿][tags]

##### PCI-SIG 第 22 页 · DMA 知道哪一笔是 Flag

[原件｜PCI-SIG UIO 讲座 · PDF 第 22 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=22) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-22)

上半部分把一批 payload 写和它的通知分开。标题所说的 DMA 容易，是因为描述符或引擎本来就知道通知归哪个批次。下半部分把问题换成通用 load/store 和 GPU fence：互连只见 TLP，通常无法从地址推导应用依赖；编程模型因此需要给出同步约定和作用范围。[讲稿][source-order]

##### PCI-SIG 第 26 页 · Switch 的顺序门控与 RC 的内部翻译

[原件｜PCI-SIG UIO 讲座 · PDF 第 26 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=26) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-26)

上半页的共享总线比喻描述传统 Switch 必须维护可观察的先后关系。下半页换到多 Socket RC，外部 PCIe 排序与 CPU/GPU 内部一致性规则要衔接。最后两个缩进按 Stream IDE 是否穿过或终结于 RC 分情况。逐笔算主机内部往返时，要保留一致性工作，并把入口写缓存当成实现选择。[讲稿][switch-order]

##### PCI-SIG 第 31 页 · 本批 Flag 与其他流量看到不同的延迟

[原件｜PCI-SIG UIO 讲座 · PDF 第 31 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=31) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-31)

> UIO moves this latency around

上半页比较等待位置，传统路径较早接收 Flag，继而在互连或目标保证次序；UIO 要等数据完成返回后才发 Flag。末尾转到并行度与目标端实现。因此本批空载通知可能更晚，另一条独立流却能先前进。[讲稿][tradeoff]

</details>

## 3. 服务器 CPU：路由和排序分开算

### 3.1 同一笔跨 Socket 写的三条路

#### 进入 Socket 0 的端口，与在 Socket 0 写缓存

**可以直接把写交给 Socket 1 的 Home Agent（HA1）。** 如果 NIC 的物理链路只接 Socket 0 的 Root Port（RP0），PCIe 包仍从 RP0 入站。主机可以在入站后立即把写转发给 HA1，Socket 0 的 CPU 核无需参与搬运，入口也无需取得该行的写所有权。下文把这条内部路径称作 **Direct Home**。 [PCI-SIG 讲稿第 17–18 页][dual] · [Arm CHI 地址映射][arm]

![第一行从 Socket 0 的 PCIe 端口入站后直达 HA1。第二行使用接在 Socket 1 的独立 PCIe 入口。第三行访问的是对端设备的 BAR。](./assets/diagrams/socket-ingress-topologies.svg)

从 NIC 看，它发的是一笔**按地址路由的内存写**。驱动给设备可用的 DMA 地址，主机按平台的映射和地址解码确定目标 Home。NIC 在哪条物理链路发包，由拓扑和设备配置决定。图的第二行在 Socket 1 有另一条实际可用的 PCIe 入口。只有让业务走那条路径，包才会从 Socket 1 入站。第三行的 Switch 内直转是写对端设备的 BAR，走的是另一个地址目标及路由规则。 [Linux DMA 地址与 IOMMU][linux-dma-api] · [Arm CHI 地址映射][arm] · [Linux PCI P2PDMA][linux-p2pdma] · [PCI-SIG 第 18 页][multi-path]

#### PCI-SIG 左图为什么先取数据，再写回

因为图中的平台选择了**在 Socket 0 的 I/O 写缓存里修改这条远端 cache line**。假如 NIC 只写一条 64 B 线里的 16 B，执行合并的地方得保留另外 48 B。左图的做法是入口向 HA1 取到可写所有权和该行数据，在入口合并新字节，再把更新写回 HA1。原图还写明，如果正式更新前该行被 snoop 取走，入口会重新获取所有权及数据。左图画出的两趟分别是**取所有权与数据**和**写回与确认**。讲稿给的是这个写缓存实现的流程，未说明该实现选择入口分配的产品动机。 [PCI-SIG 第 17 页，左图步骤 2–4][dual] · [Arm Home Node 与 Snoop Filter][arm-ccn]

从实现上看，入口缓存可以先收住突发中的小写。若几笔写命中同一行且规则允许合并，它也可以把多个字节更新汇成一次目标写回。对于分散到不同远端行的写，合并机会少，每行却可能都要取所有权、占用缓存项并等待写回。讲稿未测量这两种负载。对支持直接传递字节掩码并在目标合并的平台，下面的 B 路径是有意义的对照。 [PCI-SIG 第 17、26 页][dual] · [PCI-SIG 第 23 页，部分写的更新粒度][granularity]

另一种实现可把 DMA 的新字节和掩码直接交给 HA1，在目标侧完成合并。下图固定 NIC 的入站端口和写地址，只改变入口是否分配写缓存，以及用传统 PCIe 还是 UIO。 **A、C 是 PCI-SIG 的示例，B 是本文的架构对照。** [PCI-SIG 第 17、26 页][dual] · [Arm CHI 地址映射][arm]

![三条路径使用同一个 RP0 和 HA1，只有 A 在入口取所有权并写回，只有 C 给 NIC 回 UIO 写完成。](./assets/diagrams/socket-three-paths.svg)

| 路径 | 数据怎么走 | 谁处理发布顺序 |
|---|---|---|
| **A · Legacy + 入口写缓存** | S0 向 HA1 取所有权及数据，在 S0 更新，再写回 HA1。PCI-SIG 示例画了两组跨 Socket 请求和返回 | 传统路径维持顺序，NIC 没有逐笔写完成 |
| **B · Legacy + Direct Home** | S0 把写本身送到 HA1。内部确认和消息数由实现决定 | 传统路径仍要保证发布顺序。此行是同拓扑的架构对照 |
| **C · UIO + Direct Home** | 写直达 HA1，图中内部完成回到 S0，由 RC 给 NIC 回 UIO 写完成 | NIC 等本批相关成功完成，再发通知 |

**A → B 剩下多少跨 Socket 事务，取决于目标行当时的状态。** 三条路径里，HA1 都要主持对这个地址的一致性。以 B 为例，主数据已经直达 HA1。如果 Socket 0 的核心恰好持有该行的脏副本，HA1 仍可能发 snoop 回 Socket 0。这趟是为了处理**实际存在的缓存副本**，与 A 中为了让入口写缓存先取得所有权的那趟有不同原因。 [Arm CoreLink Home Node][arm-ccn] · [Intel DDIO Cookbook，入站写命中与未命中][ddio]

| HA1 看到的状态 | Direct Home 到达 HA1 后还要做什么 |
|---|---|
| **整行覆盖，且无其他缓存副本** | 在允许该快路径的实现里，HA1 可提交新行，省去取旧字节和向别的 Socket 发 snoop。 |
| **有共享的干净副本** | 按实现的一致性协议失效或更新这些副本。若一次写只覆盖部分字节，目标仍要保留其余字节。 |
| **Socket 0 有最新脏副本，且是部分写** | HA1 可能要向当前持有者取最新旧字节，再合并新数据。这个额外的跨 Socket 交互在 B、C 都可能发生。 |

**B 已经去掉了入口取行和写回。** 讲稿里的“两趟对一趟”是 A → C 的整条路径对照。B 是否还要回内部确认、确认何时发生，要看平台怎么兑现传统顺序。B → C 要比较的是**剩余的顺序等待**，以及**UIO 写完成和源端发布所增加的工作**。 [PCI-SIG 第 17、26、31 页][tradeoff]

<details class="reading-notes" markdown="1">
<summary>展开原页和补图 · 双 Socket、入口位置与 snoop</summary>

![无副本、共享副本和脏 owner 三种一致性路径。](./assets/diagrams/socket-home-coherency.svg)

##### PCI-SIG 第 17 页 · 左图数两个往返，右图跟完成返回

[原件｜PCI-SIG UIO 讲座 · PDF 第 17 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=17) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-17)

> Write Cache (Wr $)

两图都从各自底部的 **PCIe Device A** 开始，D0 归 CPU 1。Device B 画的是另一个根端口上的设备，本笔路径不经过它。左图的 CPU 0 中，灰色 Posted Queue 模拟传统排序域，黄色 Wr$ 是入口写缓存，LLC 和 DRAM 标的是处理一致性和存储的部件。沿编号读，① 入队，② 向 CPU 1 取得所有权和数据，③ 在 CPU 0 更新，④ 写回 CPU 1，等内部完成释放写缓存。下方的“两次”数的是②和④。

右图保留 CPU 0 的 PCIe 入口，正向②直接把写送给 CPU 1，③由目标写入并向入口返回完成，④再经 PCIe 回 Device A。网卡在发 Flag 前跟踪这批完成。讲稿的比较同时改变了写入位置和排序方案，正文中的路径 B 用来单独对照路由。[讲稿][dual]

</details>

### 3.2 已有 Direct Home、RO、IDO 和多 VC 的基线

**有时仍有意义。具体看 Direct Home 之后，互连是否还让互不依赖的流量彼此等待。** 以 §2.1 的 RX/TX 为例，假定同一 NIC 功能、同一流量类别（TC）中的远端 RX 写 **W0** 和本地 TX 描述符读 **R1** 仍受传统保序约束。RC 已把 W0 直送 HA1，R1 的数据也已在 HA0 准备好，但返回结果必须等 W0 达到有序放行点。UIO 此时可让 R1 先回 NIC。若 RX 的通知 **Flag** 要告诉软件 W0 已写好，NIC 仍须等 W0 的成功完成才发 Flag。下面的门画的是这个对照里放在读返回端的逻辑约束，具体芯片也可能在请求侧执行。 [PCI-SIG 第 10、16、22 页][uio-flow] · [OCP 第 10–11 页][ocp-model]

![两笔访问已经由 Direct Home 分送两个 HA。传统排序仍可能把本地读结果挂在远端写进度上，UIO 发起方只把 RX 通知绑定到写完成。](./assets/diagrams/direct-home-ordering.svg)

| 已有手段 | 在 W0/R1 例子里具体怎么用 | 仍需核对什么 |
|---|---|---|
| **Direct Home** | W0 直送 HA1，R1 直送 HA0 | 不同目标地址消除了入口绕路。还要查现有排序规则允许 R1 在 W0 的哪个时点放行 |
| **RO**（Relaxed Ordering） | 若事务类型和属性允许，可给独立流量放宽顺序。Vera 指南给出了跨 Socket 和按注册内存区选用 RO 的例子 | 业务真实依赖仍需保证。查这对实际 TLP 和完成属性，确认 R1 是否**已经**可以越过 W0 |
| **IDO**（ID-Based Ordering） | 允许符合规则的不同 ID 流量减少耦合 | 本例两笔来自同一 NIC 功能。仅打开 IDO 不会凭空给它们不同的 ID |
| **多 VC**（Virtual Channel） | 如果网卡和路径允许，可把独立流分配给不同 TC，并映射到合适的 VC，使排队和流控部分隔离 | 两个逻辑队列仍可共享物理端口或 HA。把有依赖的业务分散到不同 TC 时，还要显式保证发布 |

以下几种结果来自上述路径推导，分别对应不同的流量和限制。

| 运行场景 | UIO 可能改变的那一段 |
|---|---|
| **有空闲本地路径，R1 仍等 W0 保序** | 可以让 R1 提前完成。也可能发生在同一 Socket 的不同 Home 或同一个 Home 上不冲突的访问，前提是留下来的等待确实由顺序造成。 |
| **RO／IDO／独立 TC 已让 R1 及时返回** | 这组流量可进一步消除的顺序等待很小。如果设备另有确认多笔写已到达的需求，UIO 写完成还能作为观察点，代价是完成流量和状态。 |
| **共同资源打满，或本批每步都有真依赖** | 若两笔都在等同一个出口或返回队列，带宽上限仍在。若 R1 改为读取 W0 的数据，或下一步是发布 W0 的 Flag，需要等 W0 满足依赖。低并发时更容易暴露回包往返。 |

判定基线时可把三类观测放在同一份 trace。① W0 到目标的时间和目标服务时间是否变了。② R1 是没有信用、队列满，还是明明可处理却被排序条件挡住。③ NIC 从提交 W0 到收到写完成，再到发 Flag 各花了多久。若平台暴露相应迹线或计数器，再对照独立流的 P99 和返回侧 Cpl 占用。现有的 AMD 拓扑和 NVIDIA Vera 文档可帮助定位真实平台的接线、带宽上限与 RO 策略，尚未给出这一组 Legacy/UIO 对照。 [PCI-SIG 第 26、31 页][tradeoff] · [RO/IDO 说明][synopsys] · [AMD 拓扑][amd-topology] · [Vera 带宽与 RO][vera-ro]

<details class="reading-notes" markdown="1">
<summary>展开原页 · AMD EPYC 和 NVIDIA Vera 的公开平台对照</summary>

![Vera 指南原图，两个远端来源写入同一个目的端](https://docs.nvidia.com/dccpu/vera-perf-tuning-guide/_images/vera-pcie-p2p-remote-write-shared-dest.png)

**同一个目的端。** 先在 Socket 0 一侧找两条写流，沿两样颜色的路径越过中间 C2C，再看 Socket 1 一侧的收敛点。两条流写同一个 x16 实例时，54 GB/s 是到达该实例的合计上限。 [NVIDIA Vera 手册，汇聚图][vera-shared]

![Vera 指南原图，两个远端来源写入不同的目的端](https://docs.nvidia.com/dccpu/vera-perf-tuning-guide/_images/vera-pcie-p2p-remote-write-separate-dest.png)

**不同的目的端。** 前半仍需经过 C2C，右侧路径各自到不同 x16 实例。对照上一图，变化在接收端的归属，指南按目的端分别计算上限。 [NVIDIA Vera 手册，分流图][vera-separate]

![Vera 指南原图，同 Socket 内的对等写不越过 C2C](https://docs.nvidia.com/dccpu/vera-perf-tuning-guide/_images/vera-pcie-p2p-local-write.png)

**同 Socket 对照。** 第三图的起点和终点都在 Socket 1，从 PCIE_5 的 OCU 经片上 UCF_SOC 接到 PCIE_0 的 EPOC。路径留在一侧，指南列为可跑满 x16 Gen6。紧接着的表也把远端读单独列出，54 GB/s 这个限制只写在远端写那一行。下一节 Relaxed Ordering 才讨论跨 Socket 如何维护排序、RO 怎么配置。先读两节各自定义的量，再对照物理路由上限与事务排序开销。具名平台的 UIO 启用和对照数据待核实。 [NVIDIA Vera 手册，本地写图][vera-local] · [NVIDIA Vera 手册，PCIe Relaxed Ordering][vera-ro]

##### AMD 白皮书第 12 页 · 图 6 的单路与图 7 的双路

[原件｜AMD EPYC 9005 白皮书 · PDF 第 12 页](https://docs.amd.com/api/khub/documents/UIqhAbjRhgnzgzzdVU4pUw/content#page=12) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-amd-12)

先看左侧图 6，单个 I/O Die 把 DDR5、CCD 与 PCIe 入口连在一起。再看右侧图 7，上方 G 链路接到另一颗处理器，两侧外接 PCIe 与 DDR5 仍落在各自的 I/O Die。页上的端口分配说明了连线可用资源，未给出某笔 DMA 的内部顺序或完成位置。[AMD 白皮书][amd-topology]

##### AMD 白皮书第 13 页 · 图 8 的四个 NUMA 局部域

[原件｜AMD EPYC 9005 白皮书 · PDF 第 13 页](https://docs.amd.com/api/khub/documents/UIqhAbjRhgnzgzzdVU4pUw/content#page=13) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-amd-13)

左上图用不同颜色标出 NPS=4 的区域。沿单一区域看 CCD、I/O Die 与它更近的 DDR5 控制器，就能理解同一 Socket 内也有距离差异。邻近说明讨论的是内存局部性；右栏进一步讨论可靠性等平台特征。图能为布线和放置提供真实产品对照，UIO 启用和事务路径仍需另查。[AMD 白皮书][amd-topology]

</details>

### 3.3 OCP 模型能说明什么

Arm / Broadcom 建模了 NIC 的发送（TX）、接收（RX）和主机内存路径。Strict 组中，较慢的 RX 数据写拖住独立的读。UIO 组让多个引擎各自推进。下图只取原吞吐曲线的两处估读。 [OCP 讲稿第 9–12 页][ocp-model]

![OCP 模型按源图估读：小地址范围两组都约 108 GB/s，接近 60K MiB 时 Strict 约 73、UIO 约 90 GB/s。](./assets/diagrams/ocp-throughput-comparison.svg)

| 模型中的量 | 应怎样读 |
|---|---|
| 读延迟 | NIC 发读到收回结果的往返时间 |
| 传统 Posted 写延迟 | 从交付写到写全局可见的时间，与读往返的起止点不同 |
| 60K MiB | 模型扫描的总缓冲区地址范围 |
| Strict 对照 | 指定的传统严格顺序模型。讲稿未给出 Direct Home、RO、IDO、多 VC 都调优后的同平台对照，也未给出硅片实测 |

模型说明写延迟**可以通过排序规则传播给独立读**。曲线扫描改变的是地址范围。公开页没有逐项测量 Socket 间网络、一致性 snoop、缓存或目标队列各自贡献了多少。所以可以用它理解 §3.2 的机制，平台上是否存在同样的瓶颈还要查本机路径。 [OCP 第 9–13 页][ocp-model]

<details class="reading-notes" markdown="1">
<summary>展开 OCP 第 9–13 页 · 六类事务和两种测量口径</summary>

##### OCP 第 9 页 · 左侧是主机模型，右侧是六类事务

[原件｜Arm / Broadcom OCP 讲稿 · PDF 第 9 页](https://www.dropbox.com/scl/fi/03wvntautchmpb5kz46kv/7236-PCIe-7.0-Enhancements-for-high-speed-I-O-connectivity-for-OCP-server-Infrastructure.pdf?rlkey=7q7mba52hpqk1vgxnk4jl2dkb&raw=1#page=9) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ocp-9)

先看左半，设备经 Root Port、地址翻译、一致性互连访问内存，也画了另一根端口和目标设备。右半绿色框才是被比较的工作流。TX 紫箭头自上向下，先读 WQE，再读 payload，最后写完成。RX 紫箭头自下向上，先读 WQE，再写 payload，最后写 CQE。绿箭头区分读写方向，框内的大小和顺序属性解释了为何六项流的延迟表现会不同。[模型讲稿][ocp-model]

##### OCP 第 10 页 · 先认横轴测的是哪一段

[原件｜Arm / Broadcom OCP 讲稿 · PDF 第 10 页](https://www.dropbox.com/scl/fi/03wvntautchmpb5kz46kv/7236-PCIe-7.0-Enhancements-for-high-speed-I-O-connectivity-for-OCP-server-Infrastructure.pdf?rlkey=7q7mba52hpqk1vgxnk4jl2dkb&raw=1#page=10) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ocp-10)

从表头逐列看六项流。中间绿色箭头从慢 RX payload 写指向多个读，表示 Strict 模型里写的延迟约束本来独立的读。下方两个绿色框是不同计时口径：设备端读 RTT、Posted 写从交付到全局可见。先在同类读之间比较，别把两种口径当成同一个 RTT。[模型讲稿][ocp-model]

##### OCP 第 11 页 · 用同一列比较 Strict 与 UIO

[原件｜Arm / Broadcom OCP 讲稿 · PDF 第 11 页](https://www.dropbox.com/scl/fi/03wvntautchmpb5kz46kv/7236-PCIe-7.0-Enhancements-for-high-speed-I-O-connectivity-for-OCP-server-Infrastructure.pdf?rlkey=7q7mba52hpqk1vgxnk4jl2dkb&raw=1#page=11) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ocp-11)

上排蓝色是 Strict，下排橙色是 UIO。选例如左端 TX WQE Fetch，沿同一列从上往下比较延迟分布。右侧绿色说明框把变化归到各引擎可以独立推进。Write 栏仍要按讲稿给出的可见性或完成范围解释。[模型讲稿][ocp-model]

##### OCP 第 12 页 · 地址范围扩大后再看吞吐差距

[原件｜Arm / Broadcom OCP 讲稿 · PDF 第 12 页](https://www.dropbox.com/scl/fi/03wvntautchmpb5kz46kv/7236-PCIe-7.0-Enhancements-for-high-speed-I-O-connectivity-for-OCP-server-Infrastructure.pdf?rlkey=7q7mba52hpqk1vgxnk4jl2dkb&raw=1#page=12) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ocp-12)

横轴是总缓冲区地址空间 MiB，纵轴是模型带宽 GB/s。先看左侧较小地址范围的两条线重合，再看右侧蓝色 Strict 更早下降。正文数值来自此图的估读，地址空间不等于硬件缓冲容量，也不能直接说明 NUMA、缓存、队列或链路哪一个先饱和。[模型讲稿][ocp-model]

##### OCP 第 13 页 · 把代价放回模型收益旁边

[原件｜Arm / Broadcom OCP 讲稿 · PDF 第 13 页](https://www.dropbox.com/scl/fi/03wvntautchmpb5kz46kv/7236-PCIe-7.0-Enhancements-for-high-speed-I-O-connectivity-for-OCP-server-Infrastructure.pdf?rlkey=7q7mba52hpqk1vgxnk4jl2dkb&raw=1#page=13) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-ocp-13)

> Endpoints now track reads and writes

上半页说端点新增写入完成跟踪，VC3 与 VC0 并存。下面两组分别提醒混合拓扑的系统配置复杂度，以及写后写依赖多时可能出现性能下降。读完这一页，再区分第 12 页选定负载的结果与目标平台尚待验证的增量。[模型讲稿][ocp-model]

</details>

## 4. GPU、CXL、存储与网络

### 4.1 GPU 到 GPU：两条 PCIe 路径同时搬分片

设两个 GPU 之间确实有两条可用 PCIe 路径。源 GPU 可以让它们分别搬两个独立分片，最后等两路完成再发布。这样才有机会同时用到两条链路的带宽。如果路径共用一个已经饱和的上联，或程序每写一小段就必须确认，收益会收窄。PCI-SIG 给出的是拓扑和机制案例。 [PCI-SIG 讲稿第 18、25 页][multi-path]

![GPU 将独立分片写到对端，覆盖两个分片的通知等两路完成。](./assets/diagrams/gpu-p2p.svg)

例如分片 A 走低负载的分支，分片 B 的分支正排队。若消费方能先处理 A，源端可为 A 单独发就绪通知。若消费方需要两份数据一起运行，就必须等 B。路径也要确实可用。驱动需要能映射对端设备的地址，系统的交换机与 Root Complex 策略要允许相应的 P2P 路由。NCCL 选了 GPU P2P 或平台使用 NVLink，单凭这些信息无法判断 PCIe UIO 是否在线上启用。 [Linux P2PDMA 路由][linux-p2pdma] · [NCCL 路径选择][nccl] · [PCI-SIG 第 18、22、25 页][multi-path]

<details class="reading-notes" markdown="1">
<summary>展开原页和拓扑 · 多入口、多链路与多路径</summary>

![多入口、多 Switch 与独立设备链路是不同的布线方案。](./assets/diagrams/gpu-p2p-path-options.svg)

[原件｜PCI-SIG PCIe 7.0 讲座 · PDF 第 6 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20PCIe%207.0%20Webinar_Rev5_FINAL.pdf#page=6) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-gen7-6)

**先读 PCIe 7.0 讲座对 AI 流量的分层。** 右侧列出四种边界。第 1 类是节点内 CPU、GPU、内存和 I/O 设备，常见事务是 DMA。第 2 类是多颗 CPU 的 SMP 一致性互连，讲稿在此提到的是 PHY。第 3 类是机架内 **scale-up**，强调 load/store 或内存语义。第 4 类是经 NIC 走网络的 **scale-out**，其上可运行 RDMA 或 MPI。左图中相应编号定位四类连接。这样读，才能把板内多链路传输与软件通过网络获得的完成语义分开。 [PCIe 7.0 讲解第 6 页][gen7-webinar]

##### PCI-SIG 第 18 页 · 左图多入口，右图多路径交换

[原件｜PCI-SIG UIO 讲座 · PDF 第 18 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=18) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-18)

左上同一设备分别连 CPU 0 与 CPU 1，选择就近入口可能省掉一段主机互连。右边 CPU 在顶层，中间设备既接 CPU 又接两台 Switch，底部是更多对端。先用页底图例辨认 CPU 一致性链路、传统 PCIe 和 UIO PCIe，再跟中间到下层的交叉线看哪些是候选 P2P 路径。右侧文字说明多跳、绕行和拥塞是设计目标。这些方框未标成具体量产 GPU。[讲稿][multi-path]

[原件｜PCI-SIG PCIe 7.0 讲座 · PDF 第 21 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20PCIe%207.0%20Webinar_Rev5_FINAL.pdf#page=21) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-gen7-21)

**再读第 21 页的两类扩展。** 左边文字的第一个挑战是单条链路提速后，内部数据通路既要够宽，又要在分布的缓存与内存目标间兑现传统顺序。第二个挑战是树形层级只有一条给定路径。右上图先把多入口接到主机与设备，右下图再增加对等连接。跟图例区分一致性链路、只承载 UIO 的 PCIe 路径，以及传统和 UIO 共用的路径。页脚附近的原文 “Multi-path: with UIO – still WIP” 是讲座标明的当时状态。比较具体产品时，还需要确认由谁选择及聚合路径。 [PCIe 7.0 讲解第 21 页][gen7-webinar]

##### PCI-SIG 第 25 页 · 拆开动机和实际需要实现的功能

[原件｜PCI-SIG UIO 讲座 · PDF 第 25 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=25) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-25)

第一项说传统树上的有效路径；中间的宽度、容错、功耗是提出多链路的原因。下半页列出各个提案用词，最后说不同路径本来没有共同顺序，所以能从源端等完成的 UIO 可以作为一层底座。具体设备仍要另有配置、选路和恢复实现。[讲稿][webinar-motivation]

</details>

### 4.2 CXL：数据可以绕开主机，一致性仍可能回主机

在 CXL 4.0 的规范用例中，NIC 或加速器可通过 **CXL.io UIO** 写 CXL 内存扩展设备上的主机管理设备内存（HDM）。下面两条路径由目标地址、端口和 decoder 的配置决定。图中的目标 1、2 位于同一 Switch，可在交换机内直转。写目标 3、4 则经 Host Bridge 去另一分支。 [CXL 4.0 §9.16，图 9-25 和表 9-18][cxl]

![目标 1、2 的访问可留在同一 Switch 下，目标 3、4 的访问经 Host Bridge。](./assets/diagrams/cxl-direct-route.svg)

| 走哪条路 | 处理什么 |
|---|---|
| **CXL.io 数据路** | 送 UIOMWr，返回对应写完成。地址落到不同交错目标时，源端按边界拆请求 |
| **CXL.mem 一致性路** | HDM-DB 有主机缓存冲突时，内存设备用 Back-Invalidate（BI）去主机处理，可能进入完成的关键路径 |

[CXL 4.0 §2.2.1 与 §9.16][cxl] · [CXL Consortium 讲稿第 17–18 页][cxl-webinar]

例如目标的地址交错粒度是 256 B。偏移 224 B 起的 64 B 跨了两个目标，源端按边界拆成两个 32 B 请求。两段数据即使都走同一台 Switch，接收它们的内存设备也可能不同。某一段命中 HDM-DB 且有主机缓存冲突时，由**该内存设备**发起 Back-Invalidate。协议允许数据就地在交换机下转发，一致性消息仍可能返回主机，写完成时间要计入这段交互。 [CXL 4.0 §2.2.1、§9.16.1 与表 9-18][cxl]

<details class="reading-notes" markdown="1">
<summary>展开原页和补图 · HDM 解码、BI 与 SK hynix 专利</summary>

![UIO 请求留在 Switch 下；目标需要时发 CXL.mem BI。](./assets/diagrams/cxl-hdm-backing.svg)

正文例子如果没有正确拆请求，具备该路径配置的 Switch 可能先按起始地址把越界包转发。目标还会检查访问范围，判定部分匹配时，按表 9-18 返回 Completer Abort，写不提交。 [CXL 4.0 表 9-18 与注释][cxl]

[原件｜CXL 3.0 公开讲座 · PDF 第 17 页](https://computeexpresslink.org/wp-content/uploads/2023/12/CXL_3.0-Webinar_FINAL.pdf#page=17) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-cxl-17)

**读第 17 页。** 左图最上排 H1、H2 等是主机，中间长框是交换结构，最下排 D1、D2 等是设备。绿色横线连到的下行口表示图示的对等路径，设备可以在 Switch 下直接访问同一虚拟层级内其他设备的 HDM。右上文字把虚拟层级和一致性域联系起来，图里画出多个 Host 和设备，具体哪两个允许互访要看配置。右下写着 “P2P to HDM-DB memory is I/O Coherent”，并说明数据和一致性走两条协议流。发起设备用 **CXL.io UIO** 发访问请求。若有缓存冲突，由拥有 HDM-DB 的目标设备发起 **CXL.mem BI**，回主机解决缓存状态。 [CXL Consortium 公开讲稿第 17 页][cxl-webinar]

[原件｜CXL 4.0 规范评估版 · PDF 第 895 页](https://computeexpresslink.org/wp-content/uploads/2026/02/CXL-Specification_rev4p0_ver1p0_2026February26_clean_evalcopy_v2.pdf#page=895) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-cxlspec-895)

**读 §9.16 和图 9-25。** 页上半的第一段列出谁要声明能力，依次是目标 CXL.mem 设备、转发所经 Switch 和适用的 Host Bridge。图中从左下的 Requester 出发，访问同一 Switch 下的 Target 1、2，在交换机内转向对应下行端口。若地址解码选中右边的 Target 3、4，请求从左支上行，经过顶部 Host Bridge，走另一 Root Port，再经右支下行。最底下三个括号标出两组 2-way 和一组跨分支 4-way 交错，同一组里不同地址落到不同目标。图下段落进一步限定交错方式，也说明为何 Switch 和 Host Bridge 需获知上游执行过的交错计算。正文的路径图把左右两条路单独拉开。 [CXL 4.0 评估版 §9.16，图 9-25][cxl]

[原件｜CXL 4.0 规范评估版 · PDF 第 896 页](https://computeexpresslink.org/wp-content/uploads/2026/02/CXL-Specification_rev4p0_ver1p0_2026February26_clean_evalcopy_v2.pdf#page=896) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-cxlspec-896)

**读表 9-18。** 第一列先认接收者，分别是目标 CXL.mem 设备、Switch 上行口入口（USP）、Switch 下行口入口（DSP）。第二列再看地址匹配程度和启用位，第三列给出动作。对这里的 P2P 来说，Requester 从 Switch 的 **DSP 入口**进来。该口启用且 decoder 允许 UIO 时，表中完整匹配行指向对端 DSP。端口启用但命中 UIO=0 的范围时，对应行指向 Host。若请求已经到目标设备，目标按完整地址范围检查。页下脚注专门解释为何 Switch 可能在跨交错边界的访问上先按起始地址转发，随后由设备中止写入。 [CXL 4.0 评估版 §9.16.1，表 9-18][cxl]

[原件｜CXL 3.0 公开讲座 · PDF 第 18 页](https://computeexpresslink.org/wp-content/uploads/2023/12/CXL_3.0-Webinar_FINAL.pdf#page=18) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-cxl-18)

**读第 18 页。** 页首先解释为何 Type 2 设备的旧 Bias Flip 方案需要完整追踪 HDM。在设备无法反向 snoop 主机时，切换缓存偏向需要知道哪些地址还受主机侧约束。CXL 3.0 引入 BI 后，设备可以用 snoop filter 追踪可能有主机缓存副本的缓存行，帮助扩大可映射为 HDM 的容量。左图上方是加速器，里面有 DA Mem、设备缓存以及设备侧最终 Home Agent。下方是主机 Socket 0、主机的 Home Agent 和它追踪的 L3、核心缓存，Socket 1 经 CPU 互连与之相连。左右分图共用这些角色。 [CXL Consortium 公开讲稿第 18 页][cxl-webinar]

右侧时序从上向下。主机读取 **X**，设备端 DCOH 在 snoop filter 满的示例里选择回收 **Y** 的条目，向 Host/HA 发 BI。主机追查左侧 Peer Cache，发现 Y 处于 Modified，取回脏数据，并写回设备。BI 确认回来后，图底才向主机返回 X 的读完成和数据。红线是设备内部的内存访问，绿色路径覆盖 BI、主机 snoop 和脏数据写回。这个具体序列是 **Type 2 的一笔主机读受 BI 约束**。对本文的 Type 3 对等写，借用的是目标设备可能得先处理 Host 侧冲突这一点，逐条消息要按 Type 3 写场景核对。 [CXL Consortium 公开讲稿第 18 页][cxl-webinar]

[原件｜CXL 4.0 规范评估版 · PDF 第 82 页](https://computeexpresslink.org/wp-content/uploads/2026/02/CXL-Specification_rev4p0_ver1p0_2026February26_clean_evalcopy_v2.pdf#page=82) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-cxlspec-82)

**对照规范 §2.2.1。** 页顶区分 HDM-D 的 CXL.cache 一致性机制和 HDM-DB 的 CXL.mem BI。中间两条通道分别为设备发往主机的 **BISnp** 与返回设备的 **BIRsp**。部署使用逐缓存行的 inclusive snoop filter 时，设备可以等待主机处理 BISnp 后再推进相关请求。下半的 §2.2.2 切换到旧的 HDM-D，Host Bias 和 Device Bias 描述的是两种缓存一致性状态。 [CXL 4.0 评估版 §2.2.1、§2.2.2][cxl-bi]

[原件｜SK hynix 美国专利 · PDF 第 6 页](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12579068#page=6) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-sk-6)

**读专利图 5 的布线。** 上面是 Host Processor 及其核心缓存、一致性控制单元和 Root Complex。下面是 PCIe Device 以及有自己内存的 CXL.mem Device，中间是两者共用的 CXL Switch。专利说明书把 **502** 标为 PCIe Device 经 Switch 和 Root Complex 上行的代理 BI 写准备请求，**504** 是在主机缓存执行失效。**506** 则从左下发 UIO DMA 写，经 Switch 到右下，**508** 沿 Switch 回左下，报告该写完成。数据走后两条，主机参与的是前一阶段。 [SK hynix 专利图 5 与对应说明][skhynix]

[原件｜SK hynix 美国专利 · PDF 第 5 页](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12579068#page=5) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-sk-5)

**读图 4 的时间顺序。** 左列 412 发起地址范围的准备，中央 422 接收，424 使对应缓存副本失效，426 把准备完成反馈到左列 414。其后左列 416 才向右列 434 发带新数据的 UIO DMA 写。右列 436 更新目标地址，438 再独立回报左列 418。两次确认的对象不同，一个确认一致性准备，一个确认实际写完成。提前发第一段准备可以覆盖部分等待，但增加了代理请求和状态，且需要实现明确规定准备期间如何处理对同一地址的新访问。图和说明呈现的是专利方案。 [SK hynix 专利图 4 与对应说明][skhynix]

</details>

### 4.3 NVMe 和 RDMA：先分清哪一种「完成」

| 场景 | 数据与通知的路径 | UIO 可增加的能力 |
|---|---|---|
| **NVMe SSD** | SSD 把数据写到主存，再写 NVMe 完成队列条目（CQE），CPU 轮询或由 MSI-X 通知 | SanDisk 专利设计让 SSD 等 **CQE 这笔 PCIe 写**的完成，再发 MSI-X。若 payload 先走 Legacy，仍需要覆盖 payload 的同步。 [SanDisk 专利图 2、4、5][sandisk] · [NVMe 队列说明][nvme-queues] |
| **RDMA 到 GPU** | 本机 NIC 把 payload 写到 GPU 显存，把 CQE 写到主存 | PCIe 写完成、网络层确认、CPU 观察 CQE、GPU 可消费是不同事件。还要按提供方与 GPU 运行时要求同步。 [libfabric EFA 完成语义][efa] · [GPUDirect 可见性][gpu-order] |

![NVMe 专利思路中的三件事：SSD 写 CQE、收到 PCIe 写完成、再发 MSI-X。](./assets/diagrams/nvme-cqe-notification.svg)

**通知先到为什么会出问题。** 以 NVMe 读命令为例，CPU 看到这条 CQE，通常就可以按驱动约定读取对应的主存数据。SSD 因此要先保证 payload 写入的发布顺序。专利里的 UIO 写完成确认的是 **CQE 这笔写**。如果 payload 走传统 Posted Write，就要另用适用的同步保证 payload 已可供消费，再发布 CQE。RDMA 的对应问题是，CPU 在主存里看到 CQE 时，GPU 可能正运行另一个 kernel。PCIe 写完成只覆盖所匹配的 DMA 事务，GPU 何时能安全使用数据仍须满足 CUDA 或传输提供方的同步契约。 [SanDisk 专利图 4–5][sandisk] · [Linux DMA 屏障][barrier] · [GPUDirect RDMA 同步与内存排序][gpu-order] · [libfabric EFA][efa]

<details class="reading-notes" markdown="1">
<summary>展开原页和补图 · SanDisk 专利与 RDMA 消费路径</summary>

![NIC 写显存与主存 CQ，CPU 和 GPU 各自按对应的同步契约消费。](./assets/diagrams/rdma-gpu-visibility.svg)

[原件｜SanDisk 美国专利 · PDF 第 4 页](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12625828#page=4) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-sandisk-4)

**先读图 2。** 横看两块大框，左边 Host Complex 内有 DRAM、CPU 和 PCIe 接口，右边 Controller 有 Completions 和 MSI-X 模块。编号 1 是 SSD 经 PCIe 把 CQE 发往主机 DRAM，2 是控制器内部触发 MSI-X 模块，3 是 MSI-X 到主机 CPU，4 是 CPU 去 DRAM 处理 CQ。图里的 Completions 是控制器生成 NVMe 完成记录的模块。 [SanDisk 专利图 2 与对应说明][sandisk]

[原件｜SanDisk 美国专利 · PDF 第 6 页](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12625828#page=6) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-sandisk-6)

**再读图 4。** 两侧组件和原来的方向基本相同。编号 1 现在通过 **UIOMWr** 发 CQE。原图在同一条上弧线标出 1 和 2，正文用这两个编号区分发写和主机反馈，表达控制器能够在进入编号 3 前观察到写完成。此后 3 仍是控制器内部触发，4 是 MSI-X 到 CPU，5 是 CPU 读取 CQ。用这个变化来定位新增的依赖和 RTT，避免把整条 CQ 路径都归到 UIO。 [SanDisk 专利图 4 与对应说明][sandisk]

[原件｜SanDisk 美国专利 · PDF 第 7 页](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12625828#page=7) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-sandisk-7)

**最后读图 5。** 四个方框从上到下依次是 502 写 NVMe 完成并携带专利所述的 MSI-X 关联标识，504 收到带对应标识的 PCIe Completion，506 指示中断模块，508 发送中断。此方案将对应了多个 SQ 的待通知状态与 MSI-X 关联，同时仍需要端点按照实际 PCIe Tag 和写完成状态追踪在途写。正文的时序图补出原专利拓扑图省略的 *payload → CQE* 先后关系。 [SanDisk 专利图 5 与对应说明][sandisk]

</details>

### 4.4 DPDK：哪一段访问跨 Socket

常见的 NUMA-local 收发把网卡、包缓冲区和轮询核运行在同一侧。网卡写包和队列状态，核心轮询后读包。如果瓶颈是每包 CPU 时间、缓存局部性或网口，改变 PCIe 顺序无法解除这类限制。按包等写完成还可能增加队列通知的等待。 [DPDK PMD 指南][dpdk] · [mlx5 PMD 优化][mlx5] · [PCI-SIG 第 31 页][tradeoff]

![远端 worker 使后续 CPU 访问跨 Socket，远端包缓冲区则使 NIC 的 DMA 跨 Socket。](./assets/diagrams/dpdk-numa-paths.svg)

例如网卡和包缓冲区都在 Socket 0，只把处理核移到 Socket 1。此时可能是 CPU 去读远端描述符或包数据，或缓存行在两个域之间移动。再看另一个配置，核留在 Socket 0，包缓冲区却分配在 Socket 1，此时是网卡的写本身走远端路径。还可能出现第三种情况，即页的 Home 位置不变，远端核心持有了缓存副本，于是 **本地 DMA 也触发了跨 Socket 一致性消息**。光看到互连有流量，还要追发起者、地址和消息类型才能分辨。 [DPDK 的 NUMA 与私有缓冲池原则][dpdk] · [Intel VTune Cookbook 的远端处理核与 DDIO 路径][ddio]

两项公开硬件实测给出了局部性和核心处理能力的对照。两份报告都没有切换 UIO。

| 实测 | 改了什么 | 观察 |
|---|---|---|
| Intel VTune DDIO 对照 | 40G NIC 接线不变，移动转发核 | 本地 **21.1 Mpps**，远端 **17.1 Mpps** |
| Intel DPDK 25.11 Test #8 | 同一处理器下两张 E830，比较报告的 1C1T 与 1C2T 分组 | **64 B**：142.42 与 210.98 Mpps。**256 B**：两组均为 90.58 Mpps。报告的 BIOS 表与 HT 分组标注有出入 |

若同一 NIC 同时写近、远两个目标，且远端慢写挡住无关的本地访问，这才与 OCP 模型里的排序问题相近。远端 worker 引起的 CPU 缓存流量需要用 CPU/NUMA 路径解释。 [Intel VTune 第 73、75–77 页][ddio] · [Intel DPDK Test #8，第 27–29 页][dpdk-perf] · [OCP 讲稿][ocp-model]

<details class="reading-notes" markdown="1">
<summary>展开 Intel 实测原页 · DDIO 第 72–77 页选页、DPDK 第 27–29 页</summary>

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

[原件｜Intel DPDK 25.11 实测报告 · PDF 第 27 页](https://fast.dpdk.org/doc/perf/DPDK_25_11_Intel_NIC_performance_report.pdf#page=27) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-dpdk-27)

**读第 27 页。** 上方表 23 记载双路平台、两张 PCIe 5.0 x8 E830、固件和 DPDK 版本。看表尾的测试配置，两张卡接同一处理器，每卡只启用一个端口，每端口一条队列。下方图 18 的两条线分别是 IXIA 和两张卡使用端口之间的外部以太网链路。物理核如何运行队列，要读表和下一页命令。 [Intel DPDK 25.11 实测第 27 页][dpdk-perf]

[原件｜Intel DPDK 25.11 实测报告 · PDF 第 28 页](https://fast.dpdk.org/doc/perf/DPDK_25_11_Intel_NIC_performance_report.pdf#page=28) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-dpdk-28)

**读第 28 页。** 上方表 24 记录 BIOS 和两套命令。在命令的注释里，逻辑核 6、126 被注明同属一个物理核，而 BIOS 行却写 Hyper-Threading Disabled。下方表 25 从左到右是帧长、理论线速、两组实测、两组差值。64 B 时两组都低于所列 297.62 Mpps，128 B 时 1C2T 已碰到线速，256 B 起两组均碰到线速。配置表的疑点影响归因，表中原始分组和观察本身仍可引用。 [Intel DPDK 25.11 实测第 28 页][dpdk-perf]

[原件｜Intel DPDK 25.11 实测报告 · PDF 第 29 页](https://fast.dpdk.org/doc/perf/DPDK_25_11_Intel_NIC_performance_report.pdf#page=29) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-dpdk-29)

**读第 29 页的图 19。** 横轴是帧长，以字节计，纵轴是吞吐，以 Mpps 计。蓝色是报告标为 HT OFF 的 1C1T，黄色是标为 HT ON 的 1C2T。先对比相同帧长下的两根柱，再用上一页的 Line Rate 判断是否已经被链路上限截平。这个对照用于说明小包转发为什么值得先核对 CPU 处理能力，报告未给 UIO 的开关、请求或完成记录。 [Intel DPDK 25.11 实测第 29 页][dpdk-perf]

</details>

## 5. 业界现状与证据强度

| 公开对象 | 已看到什么 | 证据能走到哪一步 |
|---|---|---|
| **PCI-SIG、CXL Consortium** | 规范条款、支持条件、公开拓扑示例 | 说明协议允许什么及路径如何工作。 [PCI-SIG ECN][ecn] · [CXL 4.0][cxl] |
| **Arm / Broadcom** | Strict 与 UIO 的 NIC＋主机模型 | 支持慢写拖住快读的机制，尚缺优化 Legacy 与 UIO 的硅片对照。 [OCP 讲稿][ocp-model] |
| **Astera Scorpio P-Series、Broadcom PEX90104** | 具名 PCIe 6.0 Switch，Astera 还有 PCIe 6 互操作展示 | 所查资料未给出对应端口的 UIO 能力记录和实际 UIO 链路事务。 [Astera][astera] · [Broadcom][broadcom] |
| **NVIDIA Vera / ConnectX-9** | 具名平台的跨路 P2P 和 RO 文档 | 文档确认的是 RO 及平台路径。UIO 端口能力、路径启用和抓包待核。 [Vera I/O 指南][vera] |
| **QEMU / Linux 开发分支** | 在模拟环境验证能力发现、SVC 配置、路由、回退和撤销 | 测试仓说明模拟只覆盖控制路径，完成计数和真实 UIO 链路流量待硬件验证。 [QEMU 投稿][qemu] · [测试范围][tests] |
| **SanDisk、SK hynix** | NVMe 通知与一致性准备的专利设计 | 可追踪事务方案，量产启用及收益待核。 [SanDisk][sandisk] · [SK hynix][skhynix] |
| **Intel DDIO、E830 / DPDK** | 真实平台的本地性、缓存与转发包速率对照 | 实测了其它变量。没有 UIO 开关对照。 [Intel VTune][ddio] · [DPDK Test #8][dpdk-perf] |

目前仍缺**具名平台的 UIO 链路抓包**，以及**同一平台、同一优化 Legacy 基线下的 UIO 开关实测**。对目标服务器，先从 §3 的三条路径确认哪里改变了路由、哪里还在等顺序，再看快流变化是否足以抵消新增回包和通知等待。 [证据目录](./evidence/README.md)

这个对照至少要固定 NIC 所接 Root Port、DMA 缓冲区放置、读写比例，以及适用的 RO、IDO 和 VC 配置。若打开 UIO 时一同改变了路由或内存亲和性，端到端数据仍能描述整体变化，具体哪段变化来自保序需要另做归因。 [PCI-SIG 双 Socket 对照][dual] · [OCP 模型基线][ocp-model] · [Intel NUMA 对照][ddio]

<details class="reading-notes" markdown="1">
<summary>展开原页 · PCI-SIG 对收益和后续方向的总结</summary>

[原件｜PCI-SIG UIO 讲座 · PDF 第 34 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=34) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-34)

**读第 34 页的结语。** 顶部几行把传统发布模型与多路径需求放在一起，回扣 §1 的 Data → Flag。居中的三条分别列出较大的 Tag 空间、64 B 更新粒度，以及扩展、功耗和成本目标。最后两条把系统软件启用和多链路非树形拓扑列为后续方向。前两项协议特性可以对着第 21、23 页查机制，下面两类系统目标要以具体平台的配置和测量核实。 [PCI-SIG 讲解第 34 页][webinar-motivation]

</details>

## 6. 协议细节与配置

字段和规则表以 PCIe Base 6.2 为准。涉及 Base 6.4 的 Linux/QEMU 案例按公开开发实现标注。

### 6.1 报文格式

UIO 有两种请求和三种完成。写请求使用 P 类信用，同时需要写完成。无数据的写完成用 Length 表示覆盖了多少个 DW，每 DW 为 4 B。 [Base 6.2][spec-id]

<details class="reading-notes" markdown="1">
<summary>展开字段表 · 请求、完成与 Flit 封装</summary>

#### 两种请求、三种完成

下表的十六进制数是 **Flit Mode 的 8-bit Type 值**。Base Header 的大小按 DW 计，每 DW 为 4 B。P（Posted）、NP（Non-Posted）、Cpl（Completion）是流控信用类别，表示每跳用哪组接收资源。UIOMWr 消耗 P 类信用，同时由完成方返回 UIOWrCpl。 [Base 6.2 表 2-5、§2.2.1.2][spec-id] · [Cadence 事务类型表][cadence]

| TLP | Type | Base Header | 数据区 | 方向与作用 | 信用 |
|---|---|---|---|---|---|
| **UIOMRd** | `0x22` | 4 DW / 16 B | 无 | Requester → Completer。指定 64-bit 地址格式及要读取的范围 | NP |
| **UIOMWr** | `0x61` | 4 DW / 16 B | 有 | Requester → Completer。指定 64-bit 地址格式并带写入数据，随后要得到写完成 | P |
| **UIORdCplD** | `0x48` | 3 DW / 12 B | 有 | Completer → Requester。返回成功读到的一段数据和段起始地址低位 | Cpl |
| **UIORdCpl** | `0x0D` | 3 DW / 12 B | 无 | Completer → Requester。返回未成功读出的范围所对应的状态和 DW 数量 | Cpl |
| **UIOWrCpl** | `0x0C` | 3 DW / 12 B | 无 | Completer → Requester。按事务标识报告被完成计账的写 DW 数量和状态 | Cpl |

#### TLP 与 256 B Flit 的关系

| 层次 | 组成 |
|---|---|
| **一枚 TLP** | Base Header 后可跟 OHC（Orthogonal Header Content），再跟适用的 payload，最后是 TS 指示的可选 Trailer。Base 6.2 的 Flit TLP 通用语法还容许规范定义的本地前缀。这里的 16 B / 12 B 只数 Base Header。 |
| **一枚链路 Flit** | PCIe 公布的 256 B 布局是 **236 B TLP 区域 + 6 B DLP + 8 B CRC + 6 B FEC**。TLP 区可容纳多个 TLP，也可承接跨 Flit 的 TLP；每条链路独立封装与校验。 |
| **一次地址访问** | 256 B 请求边界用于决定一个 UIO 请求可覆盖哪些内存地址。它与 256 B Flit 的传输边界各自独立。带扩展头的 256 B 写可以跨 Flit 传送，同时满足地址不跨界。 |

例如一笔 64 B 的 UIOMWr，单数 Base Header 与 payload 是 **16 + 64 = 80 B**；如需一个 OHC-A1，再加 **4 B**。实际链路开销还取决于打包、Trailer 和其它同时传送的 TLP。链路层 ACK 确认相邻一跳的传输，UIOWrCpl 回报目的方的事务结果。 [Base 6.2 §2.2.1.2、图 2-7][spec-id] · [PCI-SIG 7.0 讲解第 13 页][gen7-webinar] · [PCI-SIG UIO 讲解第 24 页][request-boundary]

#### 请求头、地址、长度与 Byte Enable

下表以 Base 6.2 的 **Mem64 Flit Header Base** 为准，字节偏移从 Base Header 的第一个字节起算。 [Base 6.2 图 2-45、§2.2.5.2、§2.2.7.2][spec-id]

| 位置 | 字段 | 读法 |
|---|---|---|
| Byte 0；Byte 1[7:5]；Byte 1[4:0] | Type（8 bit）、TC（3 bit）、OHC（5 bit） | Type 选包格式，TC 随事务贯穿路径，OHC 标示后接的扩展头组合。 |
| Byte 2[7:5]；Byte 2[4:2]；Byte 2[1:0] 与 Byte 3 | TS（3 bit）、Attr（3 bit）、Length（10 bit） | TS 指示 Trailer。UIO 请求的 Attr[2:1]（IDO、RO）保留；Attr[0] 为 No Snoop。Length 表示读引用或写携带的 DW 数。表 2-4 的全零编码表示 1024 DW，实际长度还受边界和上限约束。 |
| Byte 4–5；Byte 6[5:0] 与 Byte 7 | Requester ID（16 bit）、Tag（14 bit） | 常规 RID 标识 Bus / Device / Function，使用 ARI 时按 ARI 编码。TC、RID、Tag 加上读或写的完成命名空间确定匹配关系。Byte 6[7] 为 EP，Byte 6[6] 保留。 |
| Byte 8–11；Byte 12–15 | Address[63:32]；Address[31:2] 与 AT[1:0] | 地址字段给出 DW 对齐的起点，Byte 15[1:0] 是 AT（Address Type）。AT=`01b` 对 UIO 请求保留。AT 及可访问地址还须服从所用地址翻译机制，例如 CXL P2P 到 HDM 的 translated-address 条件。 |
| 可选 **OHC-A1**，1 DW | First / Last DW Byte Enable（各 4 bit，在 OHC-A1 Byte 3 的低 / 高四位） | 一位对应首或末 DW 的一个字节。缺省 First BE 为 `1111b`，对长度至少 2 DW 的请求缺省 Last BE 也为 `1111b`。需要非缺省掩码时携带 OHC-A1；单 DW 的 Last BE 按单 DW 规则处理。OHC-A1 也可携带 20-bit PASID 等适用字段。 |

**三个限制在切包时同时检查。** 一般内存请求不得跨自然对齐的 **4 KiB** 边界。UIO 的 **256 B** 地址边界默认生效，只有路径和目标允许时才通过 DevCtl3 控制放宽。读请求长度和带数据的 TLP 分别还要符合适用的 **MRRS**（Max Read Request Size）、**MPS**（Max Payload Size）等限制。以偏移 224 B 开始的 64 B 写为例，默认要按边界拆为 32 B + 32 B，再分别检查各自的目标和完成。 [Base 6.2 §2.2.7、§7.7.9.3][spec-id] · [PCI-SIG 第 24 页][request-boundary] · [CXL 4.0 §9.16][cxl]

#### 完成头、状态与覆盖量

| 范围 | 字段和解码依据 |
|---|---|
| **三种完成共有，3 DW** | Byte 0–3 的 Type、TC、OHC、TS、Attr、Length 位置与请求的公共字段相同。Byte 4–5 是 **Completer ID**（16 bit），Byte 6[5:0] 与 Byte 7 回送 14-bit Tag，Byte 8–9 的 Destination BDF / BF 用于返回 Requester。Requester 按 **完成类别 + TC + 原 RID + Tag** 找到记录。完成的 Attr 保留。 |
| **UIORdCplD** | 有 payload。Lower Address[11:7] 在 Byte 11[4:0]，LA[6] 在 Byte 6[6]，LA[5:2] 在 Byte 10[7:4]，合起来定位本段数据在该 4 KiB 地址区间内的 DW 起点。分段可以乱序返回，Requester 按段地址放数据，按 Length 计账。EP（Byte 6[7]）另按数据 Poison 规则处理。 |
| **UIOWrCpl、UIORdCpl** | 无 payload。适用的 Lower Address 位保留，因而一枚写完成不提供该段写的起始地址。**Length[9:0] 表示该完成覆盖的 DW 数**，包含计账的失败部分，并且不按 Byte Enable 减少。协议未给 UIO Completion 使用传统 Byte Count 字段。 |
| **可选 OHC-A5，1 DW** | Cpl Status 在该 OHC 的 Byte 3[2:0]，包含 `000b` SC（成功）、`001b` UR（不支持请求）、`010b` RRS（请求重试状态）、`100b` CA（Completer Abort）。不成功的完成和部分 Segment 路由场景须携带 OHC-A5。无 OHC-A5 时状态隐含 SC。Segment 字段及 DSV 用于适用的分层路由，UIO 的 LA[1:0] 保留。 |

**完成数量和成功结果分别核对。** 一组只有收到全部应返回的 DW 才结清，且只有所有相关完成都为 SC 才能用于成功发布。Base 6.2 §2.2.9.2 还定义了合并状态的优先级，依次是 **UR（包含收到保留状态时的处理）→ CA → RRS → SC**。读完成可以按 RCB（Read Completion Boundary）和适用的 MPS 分段，成功段带数据，失败段用 UIORdCpl 报状态。写完成可在自然对齐的 **64 B WCB**（Write Completion Boundary）处拆分，Completer 可在 Length 可表达的范围内合并同一事务标识的写完成。Switch 转发 UIO 完成时不得合并。即使两组使用同样的 TC、RID 和 Tag，读和写也由完成类型区分，彼此独立计账。 [Base 6.2 §2.2.6.2、§2.2.9.2、§2.3.1.2–3，图 2-11、2-83、2-84][spec-id]

</details>

### 6.2 完成计账、可见性和混用

一组请求需要同时满足两个条件才可用于成功发布：应返回的覆盖全部收齐，相关完成均成功。64 B 更新粒度、256 B 默认地址边界与 256 B 链路 Flit 是三条不同的规则。 [Base 6.2][spec-id]

例如，从偏移 64 B 开始写 128 B，仍落在同一个自然对齐的 256 B 地址区间，但跨两个 64 B 块。两个块各自满足更新粒度要求，观察者可能只看到其中一块先变新。应用若要发布覆盖两块的 Flag，要等两块对应的成功完成都已计入。Flit 怎样装这些请求与数据由链路编码决定。 [Base 6.2 §2.2.9.2、§2.4.4.2、§7.7.9][spec-id]

<details class="reading-notes" markdown="1">
<summary>展开 48 DW 算例、同步规则与可扩展边界</summary>

#### 两笔写怎么等齐再发布

设同一 NIC 功能以 **TC3、同一 RID、Tag 7** 向同一个支持 UIO 的主存目标写两块独立数据，No Snoop 取值相同。A 在 `0x1000` 写 **128 B（32 DW）**，B 在 `0x1100` 写 **64 B（16 DW）**，默认 256 B 地址边界均满足，首末 DW 全使能。每笔 UIOMWr 都带数据。设备把 `预计 48 DW，已结清 0 DW` 和待发通知绑定到这组事务，开始等待该组结清时停止用这个标识追加写。 [Base 6.2 §2.2.7.2、§2.2.9.2、§2.3.1.3][spec-id]

| 收到的事件 | 在途账目 | 通知动作 |
|---|---|---|
| UIOWrCpl，`Length=0x20`，SC | 32 / 48 DW。它可以代表 A 全部，也可以代表 A 的一段加 B，单凭该包无法区分 | 继续等 |
| UIOWrCpl，`Length=0x10`，SC | 48 / 48 DW，全部成功 | 发 Flag 或适用的 MSI-X。若后续操作依赖一笔 UIO Flag 自身到达，还要等待这笔 Flag 的写完成 |
| 第二个完成改为 CA | 仍是 48 / 48 DW 结清，整组状态失败 | 走错误处理。前一部分数据可能已更新；超时会让账目保持未结清 |

如果 A、B 分别驱动独立通知，就给它们各自的标识或使用能明确隔离依赖的机制。读请求在各自的 UIO 读命名空间中必须有独立的在途事务标识。§2.2 的示意使用不同 Tag，完成可按各自的记录核销。 [Base 6.2 §2.2.6.2、§2.2.9.2][spec-id] · [PCI-SIG 第 22 页][source-order]

#### 完成、可见性和混用

- **顺序来自真实的业务依赖。** 若 B 读 A 写出的数据、B 必须覆盖 A，或 B 是宣布 A 可读的 Flag，Requester 必须先等 A 所需的完成。独立事务可以重排。UIO Completion 必须有越过前序请求的前进能力，具体端口及接收依赖按 Base 6.2 表 2-44/45 约束。信用、拥塞、目的端处理和反向带宽仍会影响返回时间。 [Base 6.2 §2.4.2、表 2-44/45][spec-id] · [PCI-SIG 第 16、22 页][uio-flow]
- **写入以自然对齐的 64 B 块为可见性单位。** 每块中被同一笔 UIO 写更新的字节作为一个更新被观察，不同块可以先后可见。Completer 发出覆盖该块的成功写完成后，随后收到的相关 UIO 请求须看到该块已更新。Base 6.2 对采用受限编程模型的 BAR 资源也规定了终止超出其较小更新粒度请求的例外。CPU/GPU 的后续读取仍要满足相应运行时或驱动同步，持久化由持久性契约决定。 [Base 6.2 §2.4.3.2、§2.4.4.2][spec-id] · [Linux DMA 屏障][barrier] · [GPU 可见性要求][gpu-order]
- **混用用显式同步跨域。** 当 UIO 数据写先于传统 Flag/MSI-X，由 Requester 等齐相关的成功完成再发通知。反向若传统 Posted Write 先于 UIO，先使用平台或设备保证能覆盖该传统写的同步，随后才发 UIO。UIO Completion 只核销所属 UIO 事务；CPU 的 DMA 读屏障约束消费者观察顺序。在适用的传统排序域，设备文档可能提供指定读回的 flush 约定。跨 TC、地址或路径时要核对该约定覆盖到哪里。 [Base 6.2 §2.2.5、§2.4、§2.5][spec-id] · [Linux DMA 屏障][barrier] · [Linux MSI/MSI-X][msi]

#### 固定规则、允许配置、实现选择与版本扩展

| 性质 | 谁能改什么 |
|---|---|
| **协议固定** | TLP Type、头部字段、事务标识、成功与失败的计账、端到端 Flit、UIO VC 隔离、适用的对齐/边界与前向进展。接收者按这些规则互操作。 |
| **规范定义的配置** | 软件选择允许的 TC→VC 映射及协议，双方启用并协商；在符合要求的地址路径上授予 Requester 发包许可，可按规定解除 256 B 边界限制。4 KiB、目标解码、Payload 大小等各自的限制继续适用。 |
| **实现选择** | 设备选择哪些业务发 UIOMRd/UIOMWr、如何分配 Tag 与记录依赖。Completer 在规范约束内决定何时拆分或机会性合并写完成；系统选择可用的拓扑和调度。私有描述符、路由策略和完成队列属于实现。 |
| **规范定义的扩展** | 例如 OHC 的 PASID/Segment 表达、CXL 使用的 CDL 与 HDM 管理、特定版本 ECN 的 IDE 规则，须按各自适用条件选用。保留字段和厂商自定义能力没有跨厂商的默认语义。普通 AtomicOps 和 DMWr 有各自的事务语义。 |

[Base 6.2 §2.2、§2.4、§2.5、§7.7.9、§7.9.29][spec-id] · [PCI-SIG 讲稿第 28–33 页][system-limits] · [CXL 4.0 §9.16][cxl] · [PCI-SIG IDE ECN][ide-ecn]

</details>

### 6.3 路径启用与 VC3

配置链条是**发现角色 → 检查每跳 Flit → 启用并协商 UIO 通道 → 允许设备发包 → 看实际 TLP**。VC3 是支持 UIO 的端口必须提供的资源，VC4 是可选资源。业务使用哪条 VC 取决于全路径的实际配置。 [Base 6.2][spec-id]

<details class="reading-notes" markdown="1">
<summary>展开配置流程、寄存器和 Linux/QEMU 开发实例</summary>

![逐跳检查 Flit、通道和映射，再确认设备实际发包。](./assets/diagrams/enable-path.svg)

#### 从发现能力到设备发包

以 **NIC DMA 到主存**为例。NIC 是 Requester，主机侧处理该地址的 RC 提供 Completer，途中可能有一台 Switch。目标换成另一设备时，Completer 及实际转发路径也要重新核对。固件与 OS 谁负责配通道由平台交接决定，驱动与设备选择哪些 DMA 真正使用 UIO 则要看该设备的编程接口。

1. **发现角色和路径。** 固件或 OS 枚举 NIC、Root Port 和 Switch，按实际地址路由确认中间端口和目标。读 Device 3 Extended Capability（ID `0x002F`）的 DevCap3（`+0x04`）。bit 11 声明 UIO Requester 能力，可支持读和/或写；bit 10 声明 UIO 读写 Completer 能力；bit 1 表示 14-bit Tag Completer 能力。功能能发哪种业务事务还需查设备资料。
2. **确认链路模式。** 从源到目标逐跳检查已训练为 Flit Mode，并检查用于返回完成的路径。链路支持 Flit 与当前在 Flit 是两件事。Base 6.2 的 Link Status 2 bit 10 是 Flit Mode Status，应结合链路状态和端口类型解释。Non-Flit 段无法接续 UIO。
3. **配置经过的实际端口和链路两端。** 端点端口、所经 Switch 上／下行端口和适用的 Root Port 都要有相应承载能力。按下文核对 SVC 归属、选定协议、TC→VC 映射和完成协商。若 Fabric Manager 已预配共享 Switch 链路，主机应保持既有分配并使本地 Root Port 匹配。CXL HDM 还要另外配置该地址范围及 decoder，见 §4.2。
4. **允许 Requester 发包，驱动选中流量。** 路径准备好后，配置所有者才开放发包。DevCtl3（`+0x08`）的 bit 7 为 UIO Mem RdWr Requester Enable，缺省为 0；发起功能还要有 Command 寄存器的 Bus Master Enable。DevCtl3 bit 8 是独立的 256 B 边界放宽，缺省为 0。此后设备根据其定义的 DMA 队列、描述符、地址范围或其它策略选择 UIO、选 TC、分配 Tag；Completer 按收到的事务类型回包。没有一项统一的设备接口把所有 DMA 自动改为 UIO。
5. **验证三层证据。** 配置空间的 Supported 位表明能力存在；Enable、VC 状态以及 IOMMU/目标配置表明选定路径具备使用条件；TLP trace 中的 **UIOMWr / UIOWrCpl** 或 **UIOMRd / UIORdCplD** 及其 TC、RID、Tag 才表明这条业务流确实使用了 UIO。核对失败状态、Completion Timeout、复位后的撤销/恢复与传统流量回退。

[Base 6.2 §7.5.3、§7.7.9、§7.9.29][spec-id] · [PCI-SIG 讲稿第 28–30 页][enable] · [Linux 实验实现 §5、§17–20][uio-illustrated]

#### VC3 的必备能力与实际承载

**支持 UIO 的 SVC 端口需要提供 VC3 的 UIO 能力，TC3 → VC3 是标准默认分配。具体一笔事务可以使用路径上另一个合规且已启用的 UIO VC，例如两端都支持的可选 VC4。** TLP 带的是 **TC**，端口根据其映射选用 **VC**。Base 6.2 表 2-46 给出默认分配，§7.9.29.6–8 还规定资源能力、实际选用的协议、映射和启用状态。 [Base 6.2 表 2-46、§7.9.29.6–8][spec-id] · [Cadence SVC][svc]

| 资源 | 标准默认分配 | 上线时的核对项 |
|---|---|---|
| **VC0** | TC0 → VC0，硬件建立默认通道 | 保留给传统事务。不同于非零 VC，SVC 的 VC0 Enable 取决于当前由 SVC 还是 VC/MFVC 管理。 |
| **VC3** | TC3 → VC3，支持 UIO 时要求提供相应资源 | 按 Base 6.2，资源声明支持 UIO，端口选中 `0010b`（UIO 协议）并启用后才能承载 UIO。 |
| **VC4** | TC4 → VC4，UIO 的可选第二资源 | 两端与实际路径均须支持并配置 UIO。资源能力可声明可选两类协议，运行时一个 VC 只选择一种。 |
| **其余编号** | 表 2-46 的这些默认用途是保留项 | 系统配置由资源实际声明、路由和规范约束决定。实现不得把保留编码当成通用 UIO 扩展。 |

**SVC Extended Capability ID 是 `0x0035`。** 下表偏移相对于此能力结构起始地址，(n) 是资源组编号。 [Base 6.2 §7.9.29.4–8][spec-id] · [Cadence SVC][svc]

| 寄存器 | 查什么 |
|---|---|
| Port Status `+0x10` | bit 0 是 **Use VC/MFVC**。同时有 VC/MFVC 时默认置位。切换到 SVC 前先处理原有流量，RW1C 清零后直到 Conventional Reset 都保持清零。 |
| Resource Capability `+0x14 + n×0x0C` | [14:12] 是 VC ID，[11:8] 是支持协议。Base 6.2 允许具备 UIO 能力的 VC3/VC4 声明 `0010b` 或 `0011b`。 |
| Resource Control `+0x18 + n×0x0C` | [7:0] 为 TC 位图，[11:8] 为协议选择，bit 31 为 VC Enable。非零 VC 的 Enable 复位为 0。协议选择的默认值由实现决定。 |
| Resource Status `+0x1C + n×0x0C` | 启用链路两端的对应 VC 后，在链路活动时查两端 bit 1 **VC Negotiation Pending** 均为 0。改映射或关通道前先停止相关流量。 |
| Port Control `+0x0C` | bit 0 **VC Enablement Completed** 是可选的软件声明。 |

**公开实现例。** Linux/QEMU 开发分支的说明以 Base 6.4 为参照。其 Linux 路由流程先验证目标和各跳，再配置目标 VC、需要的 HDM 门控与链路 VC，最后开放 Requester。它使用 TC3/VC3，撤销时先停止源端发包并回收路径配置。固件或 Fabric Manager 管理的路径可以走校验而非重复配置。这是可审查的实现选择，QEMU 实验验证覆盖发现和配置路径，线上包、完成与真实吞吐仍需硬件确认。 [Linux 实验实现 §17–20][uio-illustrated] · [QEMU 开发投稿][qemu] · [测试范围][tests]

</details>

### 6.4 PCI-SIG 协议原页

<details class="reading-notes" markdown="1">
<summary>展开原页 · 拓扑、Flit、Tag、边界和软件启用</summary>

![主存 DMA 经 RC 和地址翻译到达目标 Home Agent。](./assets/diagrams/dma-path.svg)

##### PCI-SIG 第 5 页 · 从拓扑到地址图

[原件｜PCI-SIG UIO 讲座 · PDF 第 5 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=5) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-5)

左上的文字依次交代 CPU、内存、PCIe 设备，以及 Switch 的扇出作用。下方左图把 CPU、互连和部分设备放在同一 SoC；中图把两个 CPU、各自的内存和 PCIe 设备摊开。中图横向箭头是两颗 CPU 的一致性链路，向下的箭头才是各自的 PCIe 连接。跟着 D1 向上走先到 Switch，再到它所在的 CPU。

最右侧是同一系统的**地址空间**，不是一张布线图。标着设备名称的窗口按 BAR 映射，标着 coherent interleaved memory 的范围通往一致性主存。D2 未映射出 MMIO 窗口这一细节说明，系统枚举出了某个设备，仍要查该设备为其他发起方暴露了什么地址。[讲稿][basics]

##### PCI-SIG 第 6 页 · 速率表的三列各表示什么

[原件｜PCI-SIG UIO 讲座 · PDF 第 6 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=6) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-6)

先看右表的速率、x16 单向带宽、年份三列。速率是单 Lane 指标，x16 列是整组链路的单向指标。左侧把代际兼容与网络、GPU、CXL 对带宽的需求放在一起。最后一行标注的是 2024 年讲座当时的 PCIe 7.0 工作状态，核对正式发布版本可回看 PCI-SIG Base 索引。[讲稿][webinar-motivation] · [Base 索引][base-index]

##### PCI-SIG 第 7 页 · 从层级图找到 UIO 的位置

[原件｜PCI-SIG UIO 讲座 · PDF 第 7 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=7) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-7)

左侧按层列出软件、事务、数据链路和物理部分，右边的短句说明各自职责。事务层那两行同时提到生产者–消费者排序和信用，其下数据链路一行列的是校验、重试和 ACK/NAK。把它们代入网卡写入，当前跳收到了包、接收方还有缓存信用、目标写已经完成，是三个不同事件。UIO 写完成属于事务层。[讲稿][traffic]

##### PCIe 7.0 讲座第 13 页 · Flit 盒子和 TLP 的边界

[原件｜PCI-SIG PCIe 7.0 讲座 · PDF 第 13 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20PCIe%207.0%20Webinar_Rev5_FINAL.pdf#page=13) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-gen7-13)

**先看链路上的 Flit Mode。** 右侧字节布局把帧内的 TLP 区域与链路控制、CRC、FEC 字节分开，左边的步骤按 Flit 单元说明错误处理。TLP 描述一笔事务，Flit 是线上传输单元。§6.1 的 256 B 约束请求覆盖的地址，和这个实体封装尺寸是两层规则。若从设备出发的链路进入 Flit Mode，后面任一跳只按 Non-Flit Mode 工作，端到端仍无法承载 UIO。 [PCI-SIG 讲解第 24、29 页][request-boundary] · [PCI-SIG Flit 格式讲解][gen7-webinar]

##### PCI-SIG 第 21 页 · 先区分 Tag 位数，再区分标识空间

[原件｜PCI-SIG UIO 讲座 · PDF 第 21 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=21) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-21)

上半部分说在相同 RTT 下，多保留在途操作可以让高速链路有活可发。下半部分列出与传统事务分开、UIO 读写分开、不同 TC 分开三件事。位数说明标识空间的大小；能用多少还受硬件上下文和信用限制。共用写 Tag 时也要按完成范围计账。[讲稿][tags]

##### PCI-SIG 第 23 页 · 64 B 约束块内更新

[原件｜PCI-SIG UIO 讲座 · PDF 第 23 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=23) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-23)

先看上半页对传统更新粒度的对照，再看下半页 UIO 的两点。单个自然对齐 64 B 块中，本次写实际改动的字节一起变得可见。一次写碰到两个块时，两个块则可先后更新。图文说的对象是可见性粒度，应用仍要检查消费方的同步。[讲稿][granularity]

##### PCI-SIG 第 24 页 · 256 B 边界约束一个请求覆盖哪些地址

[原件｜PCI-SIG UIO 讲座 · PDF 第 24 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=24) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-24)

> can’t cross a 256-byte boundary

**256 B 请求边界解决地址路由。** 页首先说 CXL 的相邻条带可能归不同硬件，中间给出 UIO 默认不得跨界的规则，末尾讨论在合适路径上由软件放宽。放宽后仍须满足 4 KiB 边界、请求长度和目标约束。§4.2 的展开部分用一笔具体地址演示拆包。 [PCI-SIG 讲解第 24 页][request-boundary] · [Linux UIO 实验说明，请求边界][uio-illustrated] · [CXL 4.0 §9.16][cxl]

##### PCI-SIG 第 28 页 · 先认清部署要查哪几件事

[原件｜PCI-SIG UIO 讲座 · PDF 第 28 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=28) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-28)

按项目分三组读。最上面是 Flit 和选用事务的配置问题；中间对照加载时可释放的排队和空闲时 Flag 多等的往返；最后几行提醒编程顺序、AtomicOps／DMWr 和 Stream IDE 的边界。后面几页分别解释这些条件。[讲稿][enable]

##### PCI-SIG 第 29 页 · 按实际路径逐跳核验 Flit

[原件｜PCI-SIG UIO 讲座 · PDF 第 29 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=29) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-29)

先看中间那行写的是完整的源到目的路径，再看最后一行的软件责任。发起端能以 Flit 发包只是第一跳，沿途每跳、回包方向和目标角色仍要一起核对。[讲稿][enable]

##### PCI-SIG 第 30 页 · 可选能力与每次访问的选择

[原件｜PCI-SIG UIO 讲座 · PDF 第 30 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=30) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-30)

**支持、配置和发包是三个状态。** 上半页说可选，接着把“这一笔什么时候选 UIO”交给 Requester 的实现。地址范围后的疑问号表示一种可能的选择依据。下半页讲 Completer 按收到的事务类型生成相应完成。某设备的主存数据缓冲区可走 UIO，同一功能仍可能按传统 PCIe 访问控制寄存器或发通知。旧设备和传统流量能够共存，混用的真依赖按 §6.2 同步。 [PCI-SIG 讲解第 16、28–30 页][enable] · [Cadence SVC 初始化和软件控制][svc]

##### PCI-SIG 第 32 页 · 表外的 AtomicOps 和 DMWr

[原件｜PCI-SIG UIO 讲座 · PDF 第 32 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=32) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-32)

**哪些访问仍用传统事务。** 上半页列传统 AtomicOps 的 Swap、FetchAdd 和 Compare-and-Swap。这些是不可分割的读改写，一笔 UIOMRd 接一笔 UIOMWr 期间可能有第三方插入访问。下一项 DMWr 是具有自身协议语义的传统事务。末尾是当时的后续工作，具体采用的 Base 版次和 ECN 要另核。 [PCI-SIG 讲解第 28、32 页][system-limits] · [PCI-SIG Base 规范索引][base-index]

##### PCI-SIG 第 33 页 · 按哪条保护路径保持顺序

[原件｜PCI-SIG UIO 讲座 · PDF 第 33 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=33) · [在网页版对照阅读](https://shengsshengs.github.io/pcie-uio-survey/#original-pcisig-33)

页首从加密状态随传输推进讲起，后面两个端口例子才给出作用范围。从 A 去 B、C 是两条路径；X 和 Z 去同一个 Y 也可属于不同路径。读这两例时，先标出 Stream 的两端，再看第 26 页所说穿过或终结于 RC 的区别。[讲稿][switch-order]

</details>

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
[linux-dma-api]: ./evidence/README.md#linux-dma-api-howto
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
