# PCIe UIO 调研证据库

证据条目提供来源类型、原件入口、章节或页码。源文件归档范围见公开仓库说明。本地可读的许可原件放在 open/。

[返回调研正文](../PCIe-UIO-调研初稿.md) · [资料清单 TSV](./catalog.tsv) · [引用清单 JSON](./manifest.json)

## 协议与架构

<a id="pcisig-uio-webinar"></a>
### PCI-SIG Unordered I/O 技术讲解

**原件定位。** 2024-10-25；技术内容见第 5–7、9–13、15–18、20–26、28–34 页

传统排序、UIO 事务与流控、双 Socket 路径、源端发布与负载延迟。双 Socket 是架构示例。

[原站或官方入口](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf) · [basics · PDF 第 5 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=5) · [traffic · PDF 第 7 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=7) · [legacy · PDF 第 9 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=9) · [ordering · PDF 第 10 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=10) · [uio-flow · PDF 第 16 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=16) · [dual · PDF 第 17 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=17) · [multi-path · PDF 第 18 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=18) · [tags · PDF 第 21 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=21) · [source-order · PDF 第 22 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=22) · [granularity · PDF 第 23 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=23) · [switch-order · PDF 第 26 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=26) · [enable · PDF 第 27 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=27) · [tradeoff · PDF 第 31 页](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=31)

| 讲稿技术内容 | 调研正文 | 原件页码入口 |
|---|---|---|
| PCIe 拓扑、主存与设备 MMIO、代际和分层 | §6.4 | [第 5 页，拓扑与地址](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=5) · [第 6–7 页，代际与分层](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=6) |
| 生产者与消费者、双向设备同步、排序与前进性、A1a/B1a/C1a | §1–2 | [第 9–10 页，排序模型](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=9) · [第 11 页，A1a](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=11) · [第 12 页，B1a](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=12) · [第 13 页，C1a](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=13) |
| 扩展动机、五种事务、双 Socket 与多端口 | §2、§3.1、§4.1、§6.1 | [第 15–16 页，动机与事务](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=15) · [第 17–18 页，拓扑](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=17) |
| Tag、DMA 与可编程访问、64 B 更新、256 B 请求边界、非树拓扑与排序开销 | §2、§4.1–4.2、§6.1–6.4 | [第 20–23 页，Tag 与更新](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=20) · [第 24 页，CXL 交错边界](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=24) · [第 25–26 页，非树拓扑和 Switch/RC](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=25) |
| Flit、选择发包、通知延迟、AtomicOps/DMWr、Stream IDE、收益和后续方向 | §2.3、§5、§6.3–6.4 | [第 28–30 页，系统启用](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=28) · [第 31–34 页，取舍与边界](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20Unordered%20IO%20Webinar_Rev4_FINAL.pdf#page=31) |

<a id="pcisig-uio-ecn"></a>
### PCI-SIG Unordered IO ECN

**原件定位。** 2023-04-10；受影响文档 Base 6.0.1

官方 ECN 页面记载源端排序、多路径和写入确认的动机。ECN 正文下载由 PCI-SIG 管理。

[原站或官方入口](https://pcisig.com/PCIExpress/ECN/Base/UnorderedIO)

<a id="pcisig-uio-video"></a>
### PCI-SIG UIO 讲解录像

**线上原站。** 2024-10-25

录像入口。离线对照使用同一讲解的幻灯片，第 16–31 页覆盖核心议题。

[原站或官方入口](https://www.youtube.com/watch?v=-GJzE7zwX4c)

关联资料 [PCI-SIG UIO 讲稿](#pcisig-uio-webinar)

录像在原平台播放。对应幻灯片见 PCI-SIG UIO 技术讲解。

<a id="pcisig-base-62"></a>
### PCI Express Base Specification 6.2 官方入口

**原件定位。** 本条指向 PCI-SIG 的 Base 6.2 官方入口。以下为该版规范正文中的定位。

| 正文章节 | Base 6.2 定位 |
|---|---|
| §6.1，Type 和请求头 | 表 2-5，§2.2.1.2、§2.2.5.2、§2.2.7.2，图 2-7、2-45 |
| §6.1–6.2，完成格式及计账 | §2.2.6.2、§2.2.9.2、§2.3.1.2–3，图 2-11、2-83、2-84 |
| §6.2，重排和可见性 | §2.4.2–4，表 2-44、2-45 |
| §6.3，配置空间和实际启用 | 表 2-46，§7.5.3、§7.7.9、§7.9.29 |

[原站或官方入口](https://pcisig.com/PCIExpress/Specs/Base/_6.2)

<a id="pcisig-base-index"></a>
### PCI-SIG Base 版本与 ECN 索引

**原件定位。** Base 6.x、7.x 与 ECN

可定位版本、变更稿和测试规范。目录本身不包含全部条款。

[Base 版本索引](https://pcisig.com/specification-overview/pci-express-base) · [Base 6.1 发布入口，2023-07-24](https://pcisig.com/PCIExpress/Specs/Base/_6.1)

<a id="pcisig-ide-ecn"></a>
### PCI-SIG IDE TLP Reordering Enhancements

**原件定位。** 2026-03-19；Base 7.0

PCI-SIG 官方索引列出可选 IDE Escort、按 Stream 的控制、相关 NP/Cpl Sub-Stream 和追加重排约束。逐项适用条件需查 ECN 正文。

[原站或官方入口](https://pcisig.com/PCIExpress/ECN/Base/IDE_TLP_Reordering_Enhancements/Published)

<a id="pcisig-gen7-webinar"></a>
### PCI-SIG PCIe 7.0 技术讲解

**原件定位。** 2025-07-15；第 6、13、20–21 页

用于核对代际带宽、Flit 的事务层与链路层字段，以及 GPU/I/O 的多链路动机。

[原站或官方入口](https://pcisig.com/sites/default/files/2026-01/PCI-SIG%20PCIe%207.0%20Webinar_Rev5_FINAL.pdf)

<a id="cadence-uio"></a>
### Cadence UIO 技术说明

**原件定位。** 2024-06-27；PCIe 6.1

UIO TLP、Transaction ID、Device 3 与 SVC/VC3。厂商技术说明。

[原站或官方入口](https://community.cadence.com/cadence_blogs_8/b/fv/posts/unraveling-the-pcie-ecn-unordered-io-uio-feature)

<a id="cadence-svc"></a>
### Cadence Streamlined Virtual Channel 说明

**原件定位。** 2026-10-27；能力、资源与初始化

核对协议选择、TC 映射、SVC 与 VC/MFVC 的活动模式。

[原站或官方入口](https://community.cadence.com/cadence_blogs_8/b/fv/posts/unraveling-streamlined-virtual-channel-extended-capability-svc)

<a id="pcisig-devcon-2024"></a>
### PCI-SIG DevCon 2024 议程与摘要

**原件定位。** Impact of UIO ECN on PCIe Controller Design and Performance

Cadence 的共享流控、链表接收缓冲及控制器设计议题。公开证据范围为会议摘要。

[原站或官方入口](https://pcisig.com/events/pci-sig-developers-conference-2024-agenda/pci-sig)

<a id="pcisig-devcon-2025"></a>
### PCI-SIG DevCon 2025 议程与摘要

**原件定位。** Arm 内存路径建模；NVIDIA UIO 系统优化

会议摘要记录模型与混用风险。讲稿原件入口另见会员资料目录。

[原站或官方入口](https://pcisig.com/events/pci-sig-developers-conference-2025/pci-sig-developers-conference-2025-agenda)

<a id="pcisig-devcon-2026-tw"></a>
### PCI-SIG DevCon Taiwan 2026 议程与摘要

**原件定位。** Un-Ordered IO: A Verification-Centric Exploration

Cadence 讨论完成合并、拆分与事务标识的验证。

[原站或官方入口](https://pcisig.com/events/pci-sig/pci-sig-developers-conference-taiwan-2026)

<a id="pcisig-arm-member"></a>
### Arm Breaking Bottlenecks 会员讲稿

**线上原站。** DevCon 2025；Travis Hamilton

原件入口要求 PCI-SIG 登录。公开建模对照可读 Arm/Broadcom OCP 讲稿。

[原站或官方入口](https://members.pcisig.com/wg/PCI-SIG/document/22416)

关联资料 [DevCon 2025 公开摘要](#pcisig-devcon-2025) · [Arm/Broadcom OCP 建模讲稿](#ocp-arm-broadcom-model)

原讲稿通过 PCI-SIG 会员入口获取。

<a id="pcisig-nvidia-member"></a>
### NVIDIA Design Principles for Unordered IO 会员讲稿

**线上原站。** DevCon 2025；Eric Tyson

原件入口要求 PCI-SIG 登录。公开议程提供摘要。

[原站或官方入口](https://members.pcisig.com/wg/PCI-SIG/document/22418)

关联资料 [DevCon 2025 公开摘要](#pcisig-devcon-2025)

原讲稿通过 PCI-SIG 会员入口获取。

## 性能与服务器基线

<a id="ocp-arm-broadcom-model"></a>
### Arm/Broadcom OCP PCIe 7.0 与 UIO 建模讲稿

**原件定位。** 2025 OCP Global Summit；PDF 第 9–13 页

第 9 页为 NIC 流模型，第 10–12 页是 Strict 与 UIO 的延迟、吞吐图，第 13 页讨论代价。证据类型为模型，基线为 Strict。

[原站或官方入口](https://drive.google.com/file/d/1W8R_n3w9UZthgn9GYoO59OxgXVsINz3r/view)

关联资料 [OCP 官方会议目录](#ocp-summit-2025)

<a id="ocp-summit-2025"></a>
### OCP 2025 Global Summit 原始资料目录

**原件定位。** Server: AI HW SW Co-Design/NIC/HPC；Arm/Broadcom 议题

会议官方目录列出讲稿的 Google Drive、Dropbox 和录像。

[原站或官方入口](https://www.opencompute.org/events/ocp-summit/2025-ocp-global-summit/)

<a id="ocp-arm-broadcom-video"></a>
### Arm/Broadcom OCP UIO 建模录像

**线上原站。** 2025-10-22；配套讲稿第 9–13 页

录像入口。离线可读同场讲稿的模型和图表。

[原站或官方入口](https://www.youtube.com/watch?v=FXQxrB1JalU)

关联资料 [Arm/Broadcom OCP 建模讲稿](#ocp-arm-broadcom-model)

录像在原平台播放。对应幻灯片见 Arm/Broadcom OCP 建模讲稿。

<a id="synopsys-ro-ido"></a>
### Synopsys PCIe 6.0 带宽与 RO/IDO

**原件定位。** Ordering、RTT、Tags

优化传统基线时的 payload RO、IDO、并发深度和带宽讨论。

[原站或官方入口](https://www.synopsys.com/articles/designing-effective-use-pcie6-bandwidth.html)

<a id="intel-ddio"></a>
### Intel VTune DDIO 效率分析

**原件定位。** 2024.2 Cookbook 第 72–77 页；DDIO、LLC 与 NUMA

缓存注入和内存路径的具名平台资料。本机存档采用 Intel 发布的同版 Cookbook PDF。第 75、77 页为本地和远端转发核心的 VTune 拓扑和硬件对照。

[原站或官方入口](https://www.intel.com/content/www/us/en/docs/vtune-profiler/cookbook/2024-2/effective-utilization-of-intel-ddio-technology.html)

<a id="amd-epyc-9005"></a>
### AMD EPYC 9005 架构白皮书

**原件定位。** 58462 第 7 页；本机配套 AMD 架构白皮书第 12 页图 7、第 13 页图 8

构造服务器拓扑对照。若 58462 分发端不可达，本机归档采用 AMD 官方 5th Gen EPYC Processor Architecture 白皮书。

[AMD 58462 架构概览](https://www.amd.com/content/dam/amd/en/documents/epyc-technical-docs/user-guides/58462_amd-epyc-9005-tg-architecture-overview.pdf#page=7) · [AMD 同版本白皮书原图 PDF 第 12–13 页](https://docs.amd.com/api/khub/documents/UIqhAbjRhgnzgzzdVU4pUw/content#page=12)

<a id="arm-chi-sam"></a>
### Arm CHI System Address Map

**原站入口。** CCN-504；Home Node

按地址选择 Home Node 的参考，服务器 Direct Home 路径仍需目标平台证据。

[原站或官方入口](https://developer.arm.com/community/arm-community-blogs/b/soc-design-and-simulation-blog/posts/system-address-map-sam-configuration-for-amba-5-chi-systems-with-ccn-504)

<a id="arm-ccn-home-node"></a>
### Arm CoreLink CCN-508 技术手册的 Fully-coherent Home Node

**线上官方手册。** 具体 Arm 互连中的地址归属、Home Node 和 snoop filter。用于说明 Home 与被 snoop 的缓存代理是不同角色。

[Arm 技术手册原文](https://developer.arm.com/documentation/100020/0001/functional-description/about-the-functions/fully-coherent-home-node?lang=en)

<a id="linux-pci-p2pdma"></a>
### Linux PCI Peer-to-Peer DMA Support

**线上内核文档。** PCIe Switch 的 P2P 转发、ACS 重定向以及 Host Bridge 跨层级路由条件。属于 Linux 所记录的路径能力与策略。

[Linux 内核文档原文](https://docs.kernel.org/next/driver-api/pci/p2pdma.html)

<a id="nvidia-vera-io"></a>
### NVIDIA Vera I/O 调优指南

**原件定位。** NUMA Affinity；P2P Bandwidth；Relaxed Ordering

远端 P2P 写限制和 RO 配置属于厂商公开的传统路径对照。

[原站或官方入口](https://docs.nvidia.com/dccpu/vera-perf-tuning-guide/optimize-io-perf.html)

<a id="intel-dpdk"></a>
### Intel DPDK 性能调优白皮书

**原件定位。** Intel DPDK Cookbook 第 31 页起；NUMA、亲和性、内存与 I/O 瓶颈

对照 NUMA 局部性及 CPU 瓶颈。存档为含该章的 Intel DPDK Cookbook。

[原站或官方入口](https://www.intel.com/content/www/us/en/developer/articles/guide/dpdk-performance-optimization-guidelines-white-paper.html)

关联资料 [DPDK 官方性能报告](#dpdk-perf-reports) · [DPDK PMD 指南](#dpdk-pmd)

<a id="dpdk-pmd"></a>
### DPDK Poll Mode Driver 指南

**可随仓库提供的许可原件。** 逻辑核、内存、NIC 队列

本地 mbuf、run-to-completion 与 pipeline。原始 RST 与许可证见许可原件目录。

[原站或官方入口](https://doc.dpdk.org/guides/prog_guide/ethdev/ethdev.html) · [dpdk-pmd.rst](./open/dpdk-pmd.rst) · [dpdk-bsd-3-clause.txt](./open/dpdk-bsd-3-clause.txt)

<a id="dpdk-mlx5"></a>
### DPDK mlx5 PMD 指南

**可随仓库提供的许可原件。** Rx/Tx Packet Burst；CQE 压缩、MPRQ

现有链路与 CPU 开销优化的公开实现文档。

[原站或官方入口](https://doc.dpdk.org/guides/nics/mlx5.html) · [dpdk-mlx5.rst](./open/dpdk-mlx5.rst) · [dpdk-bsd-3-clause.txt](./open/dpdk-bsd-3-clause.txt)

<a id="dpdk-perf-reports"></a>
### DPDK 官方性能报告目录

**原件定位。** 按 DPDK 版本与厂商

公开 DPDK 基线测试入口。需逐份区分拓扑、包长和功能配置。

[原站或官方入口](https://core.dpdk.org/perf-reports/)

[Intel DPDK 25.11 NIC 性能报告，第 27–29 页，Test #8](https://fast.dpdk.org/doc/perf/DPDK_25_11_Intel_NIC_performance_report.pdf#page=27)。E830 / PCIe 5.0 的硬件吞吐对照，改变单核线程配置。

## 应用与产品

<a id="gpu-gpudirect"></a>
### NVIDIA GPUDirect RDMA 指南

**原件定位。** 3.7 Synchronization and Memory Ordering

GPU 消费者可见性与 CUDA 同步的边界。

[原站或官方入口](https://docs.nvidia.com/cuda/gpudirect-rdma/index.html#synchronization-and-memory-ordering) · [gpu-order](https://docs.nvidia.com/cuda/gpudirect-rdma/index.html#synchronization-and-memory-ordering)

<a id="gpu-cuda-flush"></a>
### NVIDIA CUDA Driver API

**原件定位。** cuFlushGPUDirectRDMAWrites

针对公开 API 的可见性范围与多路径排序域约束。

[原站或官方入口](https://docs.nvidia.com/cuda/archive/13.2.2/cuda-driver-api/group__CUDA__DEVICE.html)

<a id="gpu-nccl"></a>
### NVIDIA NCCL GPU 拓扑与问题排查

**原件定位。** GPU-to-GPU communication

现有 GPU P2P 支持需要区分 PCIe 路径、NVLink 路径与相关拓扑条件。

[原站或官方入口](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting/gpu_troubleshooting.html)

<a id="cxl-4-spec"></a>
### CXL 4.0 规范评估版

**评估原件入口。** §2.2.1、§9.16、图 9-25、表 9-18；PDF 第 82、895–896 页

HDM-DB 一致性和 CXL.io UIO 到 HDM 的直达条件。第 895 页有完整的图 9-25。正文引用原件页码，直接嵌入的 CXL 原图来自公开讲稿。© 2019–2025 Compute Express Link Consortium, Inc. All rights reserved.

[原站或官方入口](https://computeexpresslink.org/cxl-specification/) · [cxl · PDF 第 895 页](https://computeexpresslink.org/wp-content/uploads/2026/02/CXL-Specification_rev4p0_ver1p0_2026February26_clean_evalcopy_v2.pdf#page=895) · [cxl-bi · PDF 第 82 页](https://computeexpresslink.org/wp-content/uploads/2026/02/CXL-Specification_rev4p0_ver1p0_2026February26_clean_evalcopy_v2.pdf#page=82)

关联资料 [CXL Consortium 公开技术讲解](#cxl-3-webinar) · [QEMU UIO 投稿](#qemu-uio-patch)

正文通过 CXL 评估协议入口获取。项目随附引用定位与自撰摘记。

<a id="cxl-3-webinar"></a>
### CXL Consortium CXL 3.0 技术讲解

**原件定位。** 2022-08；第 17 页

讲解 CXL.io UIO P2P 与 CXL.mem Back-Invalidate。正式约束以相应规范版本为准。

[原站或官方入口](https://computeexpresslink.org/wp-content/uploads/2023/12/CXL_3.0-Webinar_FINAL.pdf#page=17)

<a id="nvme-transport"></a>
### NVM Express PCIe Transport 规范索引

**原件定位。** Transport binding

区分 NVMe 命令与底层 PCIe 事务的规范入口。

[原站或官方入口](https://nvmexpress.org/specification/nvme-over-pcie-transport-specification/)

<a id="nvme-queues"></a>
### NVM Express 队列与基础架构

**原件定位。** SQ、CQ、MMIO

用于定位传统命令提交、队列以及 NVMe 命令完成。

[原站或官方入口](https://nvmexpress.org/base-nvm-express-part-one/)

<a id="sandisk-patent"></a>
### SanDisk NVMe completion and interrupt

**原件定位。** US12625828B2；2026-05-12

用写 Completion 关联 CQ 更新与中断通知的专利方案。正文嵌入图 2、图 4 和图 5，分别见 PDF 第 4、6、7 页。

[专利全文](https://patents.google.com/patent/US12625828B2/en) · [USPTO 原件 PDF](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12625828#page=6)

<a id="skhynix-patent"></a>
### SK hynix UIO DMA 专利

**原件定位。** US12579068B2；2026-03-17

围绕 CXL 设备提前发起一致性准备的候选设计。正文嵌入写流程图 4 和写拓扑图 5，见 PDF 第 5、6 页。

[专利全文](https://patents.google.com/patent/US12579068B2/en) · [USPTO 原件 PDF](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12579068#page=5)

<a id="uio-translation-patent"></a>
### PCIe UIO / 非 UIO 转换专利申请

**原件定位。** US20260220068A1；2026-07-30

异构互连转换的专利申请，供研究边界和同步开销时参考。

[原站或官方入口](https://patents.google.com/patent/US20260220068A1/en)

<a id="astera-scorpio"></a>
### Astera Labs Scorpio 产品页与互操作演示

**原件定位。** P-Series；PCIe 6 SSD 展示

具名交换机和 PCIe 6 互操作线索；UIO 角色、启用及流量待核实。

[原站或官方入口](https://www.asteralabs.com/products/scorpio-smart-fabric-switch/)

<a id="broadcom-pex90104"></a>
### Broadcom PEX90104 产品页

**原站入口。** PEX90000 系列；PCIe 6.0

具名交换机规格；UIO 路径配置及实测待核实。

[原站或官方入口](https://www.broadcom.com/products/pcie-switches-retimers/expressfabric/gen6/pex90104)

## 软件与验证

<a id="linux-dma-api-howto"></a>
### Linux Dynamic DMA Mapping Guide

**线上内核文档。** CPU and DMA addresses；Types of DMA mappings。

区分设备用于 DMA 的地址、主机物理地址、可选的 IOMMU 映射及驱动侧同步。用于解释设备选择 PCIe 物理入口和主机按地址选择 Home 属于不同环节。

[Linux DMA Mapping Guide 原文](https://docs.kernel.org/core-api/dma-api-howto.html)

<a id="linux-memory-barriers"></a>
### Linux memory barriers

**原件定位。** DMA 描述符与 dma_rmb 示例

驱动的 DMA 可见性和同步，用于区别 CPU 屏障与 PCIe Completion。

[原站或官方入口](https://docs.kernel.org/core-api/wrappers/memory-barriers.html)

<a id="linux-msi"></a>
### Linux MSI Driver Guide

**原件定位。** Why use MSIs?

说明现有 MSI/MSI-X 路径依靠适用的 PCI 排序约束发布数据。

[原站或官方入口](https://docs.kernel.org/PCI/msi-howto.html)

<a id="linux-device-io"></a>
### Linux Bus-Independent Device Accesses

**原件定位。** PCI posted writes 与适用的读回

传统 MMIO 写入和特定条件下的读回刷新。

[原站或官方入口](https://docs.kernel.org/driver-api/device-io.html)

<a id="rdma-core-mr"></a>
### rdma-core ibv_reg_mr(3)

**可随仓库提供的许可原件。** IBV_ACCESS_RELAXED_ORDERING

适用 MR 的排序放宽与完成语义，原始 man 文档附许可证。

[原站或官方入口](https://github.com/linux-rdma/rdma-core/blob/master/libibverbs/man/ibv_reg_mr.3) · [rdma-core-ibv_reg_mr.3.txt](./open/rdma-core-ibv_reg_mr.3.txt) · [rdma-core-openib-bsd.txt](./open/rdma-core-openib-bsd.txt)

<a id="libfabric-efa"></a>
### libfabric EFA man page

**可随仓库提供的许可原件。** COMPLETION SEMANTICS

异构内存的完成通知和数据可见性范围，原始 Markdown 附许可证。

[原站或官方入口](https://github.com/ofiwg/libfabric/blob/main/man/fi_efa.7.md#completion-semantics) · [libfabric-fi_efa.7.md](./open/libfabric-fi_efa.7.md) · [libfabric-copying.txt](./open/libfabric-copying.txt) · [efa](https://github.com/ofiwg/libfabric/blob/main/man/fi_efa.7.md#completion-semantics)

<a id="qemu-uio-patch"></a>
### QEMU UIO 8 补丁投稿

**原件定位。** 2026-11-05；[PATCH qemu v1 0/8]

枚举和配置实验投稿；证据不等同于发行版合入或物理链路测试。

[原站或官方入口](https://mid.mail-archive.com/qemu-devel%40nongnu.org/msg1242007.html)

<a id="qemu-uio-rfc"></a>
### QEMU UIO RFC v2

**原件定位。** 2026-08；公开邮件线程

记录较早的 RFC、数据路径工作与讨论。

[原站或官方入口](https://lore-kernel.gnuweeb.org/linux-pci/20260830072144.399508-1-junjie.cao%40intel.com/T/)

<a id="linux-uio-tests"></a>
### Linux/QEMU UIO 实验仓

**原件定位。** README Scope；开发分支

验证枚举、路径配置、回退与撤销；该实验仓不覆盖线速数据面。

[原站或官方入口](https://github.com/davidlohr/uio-tests)

<a id="linux-uio-illustrated"></a>
### Linux PCIe UIO 实验实现说明

**原件定位。** 实验分支；附规范条款交叉引用

实验作者的说明引用 Base 6.4 §2.2.6.2、§2.4.4.2、表 2-46 和 §7.9.29 等条款，包含共享 Tag 计账、64 B 更新及 SVC 映射示例。所列编号用于定位，精确协议语义以正式规范为准。

[原站或官方入口](https://github.com/davidlohr/uio-tests/blob/main/docs/linux-uio-illustrated.md)
