---
author: hqu-little-boy
pubDatetime: 2026-12-03T16:28:00Z
title: 多芯片大模型拆分与推理 Infra 全景教程：编译器 vs 运行时职责边界、vLLM 源码级解构与数据流 NPU 架构设计
featured: false
draft: false
tags:
  - 大模型推理
  - 分布式并行
  - AI编译器
  - vLLM
  - TensorRT-LLM
  - OpenXLA
  - MLIR
  - Triton
  - NPU
  - 教程
description: 面向初学者与 AI 编译器/推理系统工程师的全景深度教程。从显存容量墙、Prefill/Decode 双阶段特征与五大集合通信原语（AllReduce/AllGather/ReduceScatter/AllToAll/P2P）讲起；系统拆解 PP、TP（Megatron 列切+行切配对与 GQA 处理）、SP/CP、EP（MoE 动态路由）五大并行策略；从第一性原理厘清“模型拆分到底由编译器还是 Runtime 完成”，深度对比 TensorRT-LLM、vLLM 与 OpenXLA Shardy 三大业界路线，并彻底讲透“为何编译后的单芯片二进制 Engine 无法由 Runtime 直接拆分”；接着下潜至 vLLM 源码级架构，揭秘手写并行层、Triton 算子编译器、torch.compile 自动融合、Pattern Replacement 替换与 CUDA Graph 的协同控制机制；最后面向自研可重构数据流 NPU（TCORE/SCORE/SMEM/AG/DMA/RISC-V），给出分层编译器、execution_plan.json 契约、反馈闭环与算子/子图双轨接入的完整落地方案。文中首次出现的专业术语均附零门槛解释，配备 15 张 Graphviz 与 Mermaid 可视化图表。
---

> **导读**：在多芯片（多 GPU 或多颗自研 NPU）上部署大语言模型（LLM）时，工程师最先撞上的两个灵魂拷问往往是：
>
> 1. **“模型到底是怎么被拆分到各颗单芯片 Engine 上的？这件事究竟归编译器（Compiler）管，还是归运行时（Runtime）管？能不能先编出一个单芯片二进制 Engine，再让 Runtime 把它拆开？”**
> 2. **“像 vLLM 这样主流的大模型推理基础设施（Infra），跑真实模型时究竟是靠图编译器自动算出优化 Kernel，还是靠人工手写的高度定制 Kernel？它又是如何控制 Triton 这类算子编译器的？模型切分到底写在了哪一层？”**
>
> 本教程将从**零基础必备的 LLM 推理物理瓶颈与分布式通信常识**起步，沿着**“为什么要拆 $\to$ 怎么拆（五大并行范式） $\to$ 谁来拆（三大业界路线与职责边界） $\to$ 拆完后如何控制 Kernel（vLLM 源码级拆解） $\to$ 自研 NPU 架构如何落地”**的主线层层推进。
>
> 为了确保初学者无障碍阅读，**文中每一个专业名词在首次出现时都会附带直白解释与工程类比**，并穿插 **15 张 Graphviz 与 Mermaid 可视化图表**（支持交互缩放、平移、全屏与查看源码），帮你建立一套完整、自洽的 AI 编译器与大模型推理系统认知框架。
>
> 若希望进一步夯实本教程涉及的底层编译器与硬件基础，可延伸阅读本博客的姊妹篇：
>
> - [《AI 加速卡运行时（Runtime）与操作系统架构指南》](/posts/ai-accelerator-runtime-vs-operating-system-baremetal-and-host-architecture-guide/)
> - [《AI 芯片编译器架构、IREE Lowering 与硬件代码生成权衡》](/posts/ai-compiler-architecture-iree-lowering-config-and-hardware-codegen-tradeoffs-guide/)
> - [《NPU 芯片架构、算子映射与数据流全景指南》](/posts/npu-chip-architecture-operators-and-dataflow-guide/)
> - [《运行时反馈驱动的 Kernel 融合与自适应算子编译完全指南》](/posts/runtime-feedback-driven-kernel-fusion-and-adaptive-jit-complete-tutorial/)

---

## 目录（Table of contents）

---

## 零、初学者前置术语速查表（Primer）

正式展开前，先快速扫一遍这张“技术地图坐标表”。**不需要死记硬背**——下文每一处术语第一次正式登场时，我们都会结合具体场景重新拆解。

| 术语 / 缩写                        | 英文全称                           | 零门槛通俗解释                                                                                                                                                                               |
| :--------------------------------- | :--------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **LLM 推理双阶段**                 | Prefill & Decode                   | **Prefill（预填充）**：把用户整段提示词一口气并行算完并生成第 1 个字（算力吃紧）；**Decode（解码）**：此后每步只吐 1 个新字，反复读取海量历史缓存（显存带宽吃紧）。                          |
| **Engine（推理引擎）**             | Executable Engine                  | 面向特定芯片编译封装好的“可执行计算包”（包含机器指令、内存规划与重排后权重），拿到就能直接喂数据运行，但通常已丢失高层图结构。                                                               |
| **Compiler vs Runtime**            | 编译器 vs 运行时                   | **Compiler（编译器）**：在程序执行前/动态重编时“读懂数学语义并改写程序、生成机器码”；**Runtime（运行时）**：在真实硬件跑起来后“管设备、分显存、发任务、管通信与调度请求”。                   |
| **AOT vs JIT**                     | Ahead-of-Time vs Just-in-Time      | **AOT（提前编译）**：上线前一次性编译好保存为文件；**JIT（即时编译）**：程序运行过程中遇到新形状或新配置时现场编译并缓存复用。                                                               |
| **IR & Lowering**                  | Intermediate Representation & 降级 | **IR（中间表示）**：编译器内部用来表达计算图的草稿语言（如 MLIR、FX Graph）；**Lowering（降级）**：把高层抽象算子一步步翻译、拆解为贴近硬件指令的底层形式。                                  |
| **Rank & World Size**              | 逻辑进程编号 & 总并行数            | 若 4 颗芯片协同跑一个模型，总协作规模 `world_size = 4`，每颗芯片分配一个唯一逻辑编号 `rank`（0、1、2、3）。                                                                                  |
| **Collective Comm**                | 集合通信                           | 多颗芯片之间按固定套路集体交换数据的原语，最核心的五剑客是 `AllReduce`、`AllGather`、`ReduceScatter`、`AllToAll` 与点对点 `Send/Recv`。                                                      |
| **TP / PP / EP / CP / DP**         | 五大并行范式                       | **PP**：按网络层数分段接力；**TP**：把单层大矩阵拆成几块同时算；**EP**：MoE 模型的不同专家分驻不同芯片；**CP**：把超长文本切分到多芯片；**DP**：每芯片复制完整模型各自处理不同请求。         |
| **SPMD & Device Mesh**             | 单程序多数据 & 设备网格            | **SPMD**：所有芯片跑同一份逻辑程序，但各自只处理分配到的那一份数据分片；**Device Mesh**：把多颗芯片排成二维/多维逻辑矩阵（如 `[2, 4]`），方便分别映射 PP 和 TP。                             |
| **KV Cache & PagedAttention**      | 键值缓存 & 分页注意力              | **KV Cache**：把历史 Token 算过的 Key/Value 存下来免得每步重算；**PagedAttention**：像操作系统分页管理内存一样，把 KV Cache 切成固定大小的块（Block）按需分配，杜绝显存碎片浪费。            |
| **Operator vs Kernel vs Launcher** | 算子 vs 内核 vs 启动器             | **Operator**：数学语义（如“做一次 Attention”）；**Kernel**：跑在设备端计算核心上的具体底层实现函数；**Launcher**：算好线程网格规模（Grid/Block）并把参数递给驱动去发射 Kernel 的胶水代码。   |
| **CUDA Graph**                     | CUDA 图捕获与重放                  | 把一连串 GPU Kernel 的启动动作录制下来，下次让 CPU 一键打包发给 GPU 回放，**减少 CPU 调度延迟，但并没有把多个 Kernel 融合成一个**。                                                          |
| **数据流 NPU 核心部件**            | TCORE / SCORE / SMEM / AG / DMA    | **TCORE**：专用张量矩阵计算核；**SCORE**：标量/向量辅助核；**SMEM**：芯片内部超高速草稿纸（片上共享存储）；**AG**：硬件地址生成器；**DMA**：负责片外内存与片上 SMEM 之间高速搬运数据的引擎。 |

全篇知识的演进脉络如下：

```mermaid
flowchart TD
    Root["多芯片大模型拆分与推理 Infra 全景教程"] --> M1["一、前置基石<br/>显存墙与 Prefill/Decode 特性<br/>五大集合通信原语与等价拆解"]
    M1 --> M2["二、模型怎么拆（上）<br/>PP 流水线气泡 | TP 列切+行切配对<br/>SP/CP 长序列 | EP 动态路由 | 3D 并行拓扑"]
    M2 --> M3["三、谁来完成拆分（中）<br/>编译器 vs Runtime 第一性原理<br/>TRT-LLM vs vLLM vs OpenXLA Shardy<br/>为何编译后 Engine 不能被直接拆开"]
    M3 --> M4["四、推理框架如何控制 Kernel（下）<br/>手写 Kernel vs 算子编译器 vs 图编译器<br/>vLLM 源码级解构 (llama.py / linear.py)<br/>torch.compile 融合与 CUDA Graph 真相"]
    M4 --> M5["五、自研可重构数据流 NPU 落地设计<br/>四层编译+运行时栈 | execution_plan.json<br/>反馈重编译闭环 | 算子级+子图级双轨接入"]
    M5 --> M6["六、全栈六层认知模型、源码导读与思考题"]

    style Root fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style M1 fill:#f8fafc,stroke:#64748b
    style M2 fill:#f0fdf4,stroke:#16a34a
    style M3 fill:#fefce8,stroke:#ca8a04
    style M4 fill:#f3e8ff,stroke:#9333ea
    style M5 fill:#ecfeff,stroke:#0891b2
    style M6 fill:#f1f5f9,stroke:#475569
```

---

## 一、前置基石：为什么大模型必须多芯片拆分？通信原语又是怎么回事？

在讨论“编译器拆还是 Runtime 拆”之前，我们先回答两个最朴素的问题：**单颗芯片为什么搞不定大模型？多颗芯片凑在一起时又是用什么“语言”互传数据的？**

### 1.1 一笔算得清的账：显存墙、算力墙与 Prefill/Decode 双面性格

假设我们要部署一个常见的大语言模型 **Llama-3-70B**（700 亿参数），使用行业最标准的 **FP16 / BF16（半精度浮点，每个参数占 2 字节）**：

1. **静态权重就已经装不下了**：$70 \times 10^9 \times 2\text{ B} \approx 140\text{ GB}$。主流单张算力卡显存常见为 24GB、48GB 或 80GB，连模型权重本身都塞不进单颗芯片（即便使用 INT4 量化压缩到约 35GB，加上运行时内存也往往捉襟见肘）。
2. **动态 KV Cache 还会持续吃掉显存**：
   - 在 **Transformer（现代大模型的基础网络结构）** 中，生成第 $t$ 个词时，模型需要把前面 $1 \sim t-1$ 个词计算出的 **Key（键）和 Value（值）向量**缓存下来，避免每生成一个字都把整篇文章重算一遍——这就是 **KV Cache（键值缓存）**。
   - 当并发请求多、上下文长度达到 32K 甚至 128K Token 时，KV Cache 的体积轻松膨胀到几十甚至上百 GB。
3. **推理两个阶段截然不同的硬件脾气**：
   - **Prefill（预填充阶段）**：用户刚发来一段 4000 字的 Prompt，芯片必须一次性把这 4000 个 Token 并行过一遍网络并吐出第 1 个 Token。此时大量矩阵乘加让芯片算力拉满，属于 **Compute-bound（计算密集型）**，瓶颈在算力（FLOPS）。
   - **Decode（解码阶段）**：从第 2 个字开始，每次只输入刚刚生成的这 **1 个 Token**，却要把整个模型 140GB 权重以及全部历史 KV Cache 从高带宽显存（**HBM** 或片外 **DDR**）里读一遍。算力几乎闲置，时间全花在“从主存往计算单元搬运数据”上，属于典型的 **Memory-bound（访存密集型）**，瓶颈在显存带宽（Memory Bandwidth）。

```graphviz
digraph LLMInferencePhases {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  Input [label="用户 Prompt\n(例如 4096 Tokens)", fillcolor="#f8fafc", color="#64748b"];

  subgraph cluster_prefill {
    label="阶段 1：Prefill（预填充）";
    style="rounded"; color="#2563eb"; bgcolor="#eff6ff";
    P1 [label="并行处理全部输入 Tokens\n大矩阵乘 [4096, D] × [D, D]\n生成初始 KV Cache", fillcolor="#ffffff", color="#2563eb"];
    P2 [label="特征：Compute-bound\n算力利用率高，决定首字延迟 TTFT", fillcolor="#dbeafe", color="#2563eb"];
    P1 -> P2;
  }

  subgraph cluster_decode {
    label="阶段 2：Decode（逐字自回归解码）";
    style="rounded"; color="#16a34a"; bgcolor="#f0fdf4";
    D1 [label="每步仅输入 1 个新 Token\n向量-矩阵乘 [1, D] × [D, D]\n读取全部权重 + 不断变长的 KV Cache", fillcolor="#ffffff", color="#16a34a"];
    D2 [label="特征：Memory-bound\n显存带宽与小算子启动开销主导 TPOT", fillcolor="#dcfce7", color="#16a34a"];
    D1 -> D2;
  }

  MultiChip [label="多芯片拆分核心收益：\n1. 分摊静态权重与 KV Cache 显存容量\n2. 聚合多颗芯片的算力（加速 Prefill）\n3. 聚合多颗芯片的 HBM/DDR 带宽（加速 Decode）", fillcolor="#fefce8", color="#ca8a04"];

  Input -> P1;
  P2 -> D1 [label="吐出第 1 个 Token 后切换"];
  D2 -> D1 [label="循环直至 EOS"];
  P2 -> MultiChip [style=dashed];
  D2 -> MultiChip [style=dashed];
}
```

> **核心直觉**：把模型拆到 4 颗芯片上，不仅是“显存容量 $\times 4$”，更重要的是在 Decode 阶段可以同时动用 **4 颗芯片的显存带宽一起搬权重**，直接把吐字速度（TPOT，Time Per Output Token）拉高数倍。

---

### 1.2 多芯片怎么说话？五大集合通信原语零基础图解

一旦把一个模型拆到多个芯片（每个参与计算的逻辑单位称作一个 **Rank**，总数量称为 **World Size**）上，芯片之间就必须频繁交换中间计算结果。这种多卡之间的标准化集体数据传输动作，叫做 **Collective Communication（集合通信）**（在 GPU 上常由 **NCCL** 库实现，在自研 NPU 上则有对应的 **HCCL / XCCL** 或自定义片间互联通信库）。

下面用最直观的方式记住五个核心原语（假设有 4 个 Rank：R0、R1、R2、R3）：

1. **Send / Recv（点对点通信，P2P）**：最简单的一对一快递——Rank 0 把张量直接发给 Rank 2，别人不参与。常用于按层接力的流水线并行（PP）。
2. **AllReduce（全归约）**：每颗芯片手里各有一份同形状的“局部计算结果”（比如 $Y_0, Y_1, Y_2, Y_3$），`AllReduce(SUM)` 会把它们全部相加得到完整结果 $Y = Y_0 + Y_1 + Y_2 + Y_3$，并且让**每一颗芯片最终都拿到完整的 $Y$**。
3. **ReduceScatter（归约散射）**：同样是先把各芯片的局部结果按元素相加求和，但**并不把完整结果发给所有人，而是按维度切分，每人只拿走属于自己的 $1/N$**。
4. **AllGather（全收集）**：与 ReduceScatter 刚好相反——每颗芯片手里只有完整张量的 $1/N$ 分片，通信后**把所有人的分片拼起来，让每颗芯片都拥有完整的张量**。
5. **AllToAll（全对全个性化路由）**：每颗芯片都有 N 份不同的包裹要分别寄给不同的芯片（R0 把第 $j$ 份数据寄给 R$j$），类似于矩阵转置式的交叉分发。它是 **MoE（混合专家模型）** 的命脉。

**极其重要且高频考察的通信等价公式**：
$$\text{AllReduce}(X) \equiv \text{ReduceScatter}(X) \longrightarrow \text{AllGather}(X)$$
即一次 `AllReduce` 在底层工程实现（如 Ring 算法）和数学等价上，正好等于**先做一次 `ReduceScatter` 再做一次 `AllGather`**！假设每个张量大小为 $M$ 字节、有 $N$ 颗芯片，单次 `ReduceScatter` 或 `AllGather` 的逻辑通信量约为 $\frac{N-1}{N} M$，因此一次 `AllReduce` 的总通信量是 $2 \cdot \frac{N-1}{N} M$。理解这个拆分，是后面读懂 **序列并行（SP）** 和性能估算的关键。

```graphviz
digraph CollectivePrimitives {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  subgraph cluster_rs_ag {
    label="AllReduce = ReduceScatter + AllGather（以 4 颗芯片、各持 4 块局部结果为例）";
    style="rounded"; color="#2563eb"; bgcolor="#eff6ff";

    Init [label="初始状态（每芯片持有完整形状的局部和）\nR0: [a0, b0, c0, d0] | R1: [a1, b1, c1, d1]\nR2: [a2, b2, c2, d2] | R3: [a3, b3, c3, d3]", fillcolor="#ffffff", color="#64748b"];
    RS [label="Step 1: ReduceScatter（求和并各自认领 1/4）\nR0 得 A = Σai  |  R1 得 B = Σbi\nR2 得 C = Σci  |  R3 得 D = Σdi", fillcolor="#dcfce7", color="#16a34a"];
    AG [label="Step 2: AllGather（互换分片拼回完整张量）\nR0..R3 均得到完整结果 [A, B, C, D]", fillcolor="#dbeafe", color="#2563eb"];

    Init -> RS [label="通信量 ≈ (N-1)/N · M"];
    RS -> AG [label="通信量 ≈ (N-1)/N · M"];
  }

  subgraph cluster_a2a {
    label="AllToAll（全对全交换：MoE 专家并行的核心）";
    style="rounded"; color="#9333ea"; bgcolor="#f3e8ff";
    A2A_In [label="发送前（按目标芯片分桶）\nR0: [发R0, 发R1, 发R2, 发R3]\nR1: [发R0, 发R1, 发R2, 发R3]", fillcolor="#ffffff", color="#64748b"];
    A2A_Out [label="接收后（各自收齐发往自己的数据）\nR0: [来自R0, 来自R1, 来自R2, 来自R3]\nR1: [来自R0, 来自R1, 来自R2, 来自R3]", fillcolor="#f3e8ff", color="#9333ea"];
    A2A_In -> A2A_Out [label="交叉转置式分发"];
  }
}
```

---

## 二、核心拆解（上）：模型到底是怎么拆分到单芯片 Engine 上的？

假设我们手里有一个 **32 层 Transformer 的大模型**，现在要部署到 **4 颗 NPU / GPU** 上。模型拆分并不是只有一种切法，而是存在从“粗粒度（按层）”到“细粒度（按算子内部维度）”的 **五大并行范式**。

### 2.1 Pipeline Parallelism（PP，流水线并行）：按计算图的层切分

**直觉类比**：把汽车装配线分成 4 个工位。NPU 0 负责 Layer 0–7，NPU 1 负责 Layer 8–15，NPU 2 负责 Layer 16–23，NPU 3 负责 Layer 24–31。每个单芯片 **Engine**（可执行程序包）里只包含全网 $1/4$ 的层和权重。

#### 编译阶段与运行阶段怎么协作？（以 AOT 编译为例）

```cpp
// 编译阶段（AOT 静态切分示意）
Graph full_graph = loadModel("llama_32layer.onnx");
// 将 32 层计算图切成 4 段子图，识别跨段激活张量的输入/输出边界
std::vector<Subgraph> subgraphs = partitionByLayer(full_graph, /*num_stages=*/4);

for (int rank = 0; rank < 4; ++rank) {
    // 单芯片编译器各自独立完成算子融合、内存规划和机器码生成
    engines[rank] = singleChipCompiler.compile(subgraphs[rank]);
}
```

运行阶段（简化同步伪代码，真实 Runtime 会用异步事件和队列）：

```cpp
auto act0 = engine0.execute(input_tokens);
sendRecv(chip0, chip1, act0);   // 传递中间激活值 (Activation Transfer)

auto act1 = engine1.execute(act0);
sendRecv(chip1, chip2, act1);

auto act2 = engine2.execute(act1);
sendRecv(chip2, chip3, act2);

auto logits = engine3.execute(act2);
```

对于纯粹的 PP，**Runtime 甚至不需要理解 Transformer 内部在算什么**——它只需要知道“Engine 0 算完吐出一块张量，通过 P2P 传给 Engine 1，然后唤醒 Engine 1”即可。

#### 扩展进阶：流水线气泡（Pipeline Bubble）与 Micro-batch 调度

如果整批请求（Batch）只当成 1 份数据往里送，那当 NPU 0 在干活时，NPU 1、2、3 全在干瞪眼等数据，**4 颗芯片利用率只有 $25\%$**！这段空闲等待时间就是著名的 **Pipeline Bubble（流水线气泡）**。

为了消除气泡，Runtime 会把一个大 Batch 切成 $m$ 个 **Micro-batch（微批次）**，让 NPU 0 刚把 Micro-batch 0 交给 NPU 1，立刻无缝开始算 Micro-batch 1：

- 设流水线级数（芯片数）为 $p$，Micro-batch 数量为 $m$。在经典的同步推理/前向流水线（或 GPipe 调度）中，前向流水线气泡占比近似为：
  $$\text{Bubble Ratio} \approx \frac{p - 1}{m + p - 1}$$
  可见只有当微批次数量 $m \gg p$ 时，气泡才会被摊薄。而在大模型训练中还会采用 **1F1B（One-Forward-One-Backward）** 调度来压低同时驻留的激活显存峰值；在推理 Prefill 阶段，通过把超长请求或大 Batch 切分成多个 Micro-batch，就能大幅提升多卡吞吐。

```mermaid
gantt
    title Pipeline Parallelism (PP=4) 流水线与气泡对比（横轴为时间步）
    dateFormat X
    axisFormat %s

    section 朴素串行（无 Micro-batch）
    NPU0 (Layer 0-7)   :active, 0, 1
    NPU1 (Layer 8-15)  :active, 1, 2
    NPU2 (Layer 16-23) :active, 2, 3
    NPU3 (Layer 24-31) :active, 3, 4

    section Micro-batch 流水线 (m=4)
    NPU0 MB0~MB3 :done, 5, 9
    NPU1 MB0~MB3 :done, 6, 10
    NPU2 MB0~MB3 :done, 7, 11
    NPU3 MB0~MB3 :done, 8, 12
```

- **PP 的优缺点**：通信量极小（只在 stage 边界传一次激活张量，适合低带宽的跨机网络），但存在流水线气泡，且**无法降低单条请求的最短延迟**（单条请求还是得老老实实串行经过 4 颗芯片）。

---

### 2.2 Tensor Parallelism（TP，张量并行）：将一个算子拆到多颗芯片

如果单条请求也想让 4 颗芯片“同时动起来压低延迟”，或者单个权重矩阵大到单颗芯片都放不下，就必须下沉到算子内部——把**一个矩阵乘（MatMul / GEMM）劈成多份并行算**。

#### 数学第一性原理：矩阵乘法的两种切法

考虑线性层计算 $Y = XW$，其中输入 $X \in \mathbb{R}^{B \times K}$，权重 $W \in \mathbb{R}^{K \times N}$，输出 $Y \in \mathbb{R}^{B \times N}$。

##### 切法一：沿输出维度 $N$ 切分（Column-wise / 列切分）

把权重 $W$ 按列切成 $P$ 份：$W = [W_0, W_1, \dots, W_{P-1}]$，其中每份 $W_i \in \mathbb{R}^{K \times (N/P)}$。每颗芯片都持有完整的输入 $X$：
$$Y = X [W_0 \mid W_1 \mid \dots \mid W_{P-1}] = [XW_0 \mid XW_1 \mid \dots \mid XW_{P-1}] = [Y_0 \mid Y_1 \mid \dots \mid Y_{P-1}]$$
**惊人的性质**：每颗芯片独立算出 $Y_i = X W_i$ 之后，**不需要任何通信**！拼起来的 $[Y_0, \dots, Y_{P-1}]$ 就是完整结果。如果需要把完整结果给下一层不切分的算子，末尾补一次 `AllGather` 即可；但更妙的是——如果下一层刚好用第二种切法，连 `AllGather` 都能省掉！

##### 切法二：沿归约维度 $K$ 切分（Row-wise / 行切分）

把输入 $X$ 按列切、把权重 $W$ 按行切：
$$X = [X_0 \mid X_1 \mid \dots \mid X_{P-1}], \quad W = \begin{bmatrix} W_0 \\ W_1 \\ \vdots \\ W_{P-1} \end{bmatrix}$$
其中 $X_i \in \mathbb{R}^{B \times (K/P)}$，$W_i \in \mathbb{R}^{(K/P) \times N}$。根据分块矩阵乘法：
$$Y = XW = \sum_{i=0}^{P-1} X_i W_i$$
每颗芯片 $i$ 算出局部结果 $Y_i = X_i W_i$（注意此时每颗芯片算出的 $Y_i$ 形状已经是完整的 $[B, N]$，但数值只是部分和），最后必须通过一次 **`AllReduce(SUM)`** 跨芯片累加，才能得到最终的 $Y$！

#### 扩展核心技巧：Megatron-LM 的“列切 + 行切”经典配对

在 Transformer 的 **MLP（多层感知机）** 或 **Attention（注意力）** 块里，总是“两个线性层夹着一个逐元素激活函数或注意力计算”。Megatron-LM 提出了一个天才的配对设计：

1. **第一层用列切（ColumnParallel）**：因为激活函数 $f(\cdot)$（如 SiLU / GeLU）是逐元素（Element-wise）计算的，满足 $f([Y_0 \mid Y_1]) = [f(Y_0) \mid f(Y_1)]$，所以算完第一层完全**不用通信**，直接各自算完激活函数！
2. **第一层的分片输出，正好就是第二层行切（RowParallel）想要的输入分片 $X_i$**！于是第二层接手直接做局部矩阵乘，只在最后做 **1 次 `AllReduce(SUM)`**！

```graphviz
digraph MegatronTPPair {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  X [label="完整输入 X [B, 4096]\n(每颗芯片持有相同副本)", fillcolor="#f8fafc", color="#64748b"];

  subgraph cluster_c0 {
    label="Chip 0 (Rank 0)";
    style="rounded"; color="#2563eb"; bgcolor="#eff6ff";
    W0_col [label="ColumnParallel (Gate/Up)\nW0_col: [4096, 2048]\n本地算出 Y0_half [B, 2048]", fillcolor="#ffffff", color="#2563eb"];
    Act0 [label="逐元素激活 SiLU / GeLU\n无需跨芯片通信！", fillcolor="#dbeafe", color="#2563eb"];
    W0_row [label="RowParallel (Down)\nW0_row: [2048, 4096]\n本地算出部分和 Z0 [B, 4096]", fillcolor="#ffffff", color="#2563eb"];
    W0_col -> Act0 -> W0_row;
  }

  subgraph cluster_c1 {
    label="Chip 1 (Rank 1)";
    style="rounded"; color="#9333ea"; bgcolor="#f3e8ff";
    W1_col [label="ColumnParallel (Gate/Up)\nW1_col: [4096, 2048]\n本地算出 Y1_half [B, 2048]", fillcolor="#ffffff", color="#9333ea"];
    Act1 [label="逐元素激活 SiLU / GeLU\n无需跨芯片通信！", fillcolor="#f3e8ff", color="#9333ea"];
    W1_row [label="RowParallel (Down)\nW1_row: [2048, 4096]\n本地算出部分和 Z1 [B, 4096]", fillcolor="#ffffff", color="#9333ea"];
    W1_col -> Act1 -> W1_row;
  }

  AR [label="AllReduce (SUM): Z = Z0 + Z1\n整个 MLP 仅需这一次跨芯片通信！", fillcolor="#dcfce7", color="#16a34a"];

  X -> W0_col;
  X -> W1_col;
  W0_row -> AR;
  W1_row -> AR;
}
```

同理，在 **Multi-Head Attention** 中，不同注意力头（Attention Head）之间是互相独立的！因此：

- `Q/K/V Projection` 用列切——每颗芯片分到 $\frac{H}{P}$ 个完整的注意力头；
- `Attention`（算 $\text{Softmax}(QK^T)V$）在各芯片本地独立完成，**0 通信**；
- `Output Projection` 用行切——把各头的输出合回隐藏维度，最后做 **1 次 `AllReduce`**。
  所以一个完整的 Transformer Decoder Layer（Attention + MLP），在 TP 下每一层**总共只需要 2 次 `AllReduce`**！

> **工程细节补充（GQA 场景怎么办？）**：现代大模型（如 Llama-3、Qwen-2.5）广泛使用 **GQA（Grouped-Query Attention，分组查询注意力）**，例如有 32 个 Q Head，但只有 8 个甚至 4 个 KV Head。如果设置 `TP = 8` 没问题（每卡 1 个 KV Head）；但如果设置 `TP = 16`（超过了 KV Head 总数 8），KV Head 就没法继续切分了，此时通常需要把 KV Head 权重**按组复制（Replicate）**到多张卡上，保证每张卡依然能独立完成本地 Attention 计算，代价是 KV Cache 占用按复制倍数增加。

#### 从编译器 IR（MLIR）视角看 TP 变换

如果让通用图编译器（例如基于 **MLIR** 的编译器）自动做 TP 切分，原本在单芯片上的矩阵乘 **IR（Intermediate Representation，中间表示）** 可能是：

```mlir
%y = linalg.matmul
    ins(%x, %w : tensor<1x4096xf16>, tensor<4096x4096xf16>)
    outs(%init : tensor<1x4096xf16>) -> tensor<1x4096xf16>
```

经过分布式切分 Pass（Compilation Pass）沿 $K$ 轴切分到 4 颗芯片后，IR 会被改写为类似下面的分布式形态（示意 Dialect 语法，用来说明语义变化）：

```mlir
// 1. 声明输入与权重沿对应轴分片（Tensor Shape 与分布语义改变）
%x_local = dist.shard %x {axis = 1, mesh = @mesh4} : tensor<1x4096xf16> -> tensor<1x1024xf16>
%w_local = dist.shard %w {axis = 0, mesh = @mesh4} : tensor<4096x4096xf16> -> tensor<1024x4096xf16>

// 2. 算子计算范围缩小为局部 MatMul
%partial = linalg.matmul
    ins(%x_local, %w_local : tensor<1x1024xf16>, tensor<1024x4096xf16>)
    outs(%init : tensor<1x4096xf16>) -> tensor<1x4096xf16>

// 3. 编译器推导局部归约依赖，主动插入跨芯片通信 Op
%y = dist.all_reduce %partial {
    reduction = "sum",
    group = [0, 1, 2, 3]
} : tensor<1x4096xf16>
```

这清晰地说明了：**编译器负责“推导为什么需要 `AllReduce`、算子形状怎么改、在哪里插入 `AllReduce`”；Runtime 或通信库负责“在真实硬件上把 `AllReduce` 跑起来”。**

---

### 2.3 Sequence Parallelism（SP）与 Context Parallelism（CP）：把“长序列”拆开

当输入文本暴涨到 64K 甚至 1M Token 时，不仅权重装不下，连中间激活张量（Activation）和 KV Cache 也成了灾难。

1. **Sequence Parallelism（Megatron SP）**：在前面 TP 里，虽然 Attention 和 MLP 切开了，但每层中间的 `RMSNorm` / `LayerNorm` 和 `Residual Add` 还在每张卡上拿着完整激活复制着算（显存重复存了 $P$ 份）。利用前面讲的等价式 $\text{AllReduce} = \text{ReduceScatter} + \text{AllGather}$：
   - 把 RowParallel 末尾的 `AllReduce` 拆成 `ReduceScatter`（沿着 Sequence 序列长度维度切分），于是每张卡只拿着 $\frac{1}{P}$ 长度的序列去做 `RMSNorm` 和残差加（激活显存直接降为 $1/P$！）；
   - 到下一层需要完整输入时，再用一次 `AllGather` 拼回来。总通信量**完全没变**，白白省下大量激活显存！
2. **Context Parallelism（CP，上下文并行）**：面向超长上下文推理/训练，把输入序列本身沿 Sequence 维度切到多张卡，各卡只保存自己那一段的 KV Cache。做 Attention 时，通过 **Ring Attention**（把 K/V 块沿着环形拓扑一站站轮流接力传给下一颗芯片，并利用 **Online Softmax** 增量更新输出）或 **DeepSpeed Ulysses**（用 `AllToAll` 把“按序列切”转成“按注意力头切”）来完成跨卡全局注意力计算。

---

### 2.4 Expert Parallelism（EP，专家并行）：静态编译与动态运行时的交界地带

现代前沿大模型（如 DeepSeek-V3、Mixtral、Qwen-MoE）广泛采用 **MoE（Mixture of Experts，混合专家模型）** 架构：一个层里放了 64 个或 256 个小型 FFN“专家”，但每个 Token 来的时候，经过一个轻量级的 **Router（门控路由器）**，只动态挑选得分最高的 Top-$K$（比如 2 个或 8 个）专家来计算。

- **静态放置（可由编译器/配置决定）**：比如 64 个专家分到 8 颗芯片上，每颗芯片常驻 8 个专家权重。
- **动态路由（必须由 Runtime/动态 Kernel 决定）**：Token A 到底该发去 Chip 2 还是 Chip 5，**在编译期根本不可能知道**，必须等运行时 Router 算出路由表之后才能确定！

因此 EP 的典型执行流是：**Router 计算路由 $\to$ `AllToAll` Dispatch（按目标专家把 Token 分发到对应芯片） $\to$ 芯片本地跑 Grouped GEMM $\to$ `AllToAll` Combine（把结果按原路汇聚并加权求和）**。并且运行时还会面临 **Load Imbalance（负载不均）**——某个热门专家突然涌入大量 Token 造成单卡拖尾，需要结合容量因子（Capacity Factor）或动态负载均衡策略。**EP 是编译器和 Runtime 必须深度协作的最典型场景。**

```graphviz
digraph ExpertParallelism {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  Tokens [label="Chip 0 / Chip 1\n当前 Batch Tokens\n经过 Router 算出 Top-K 路由", fillcolor="#f8fafc", color="#64748b"];
  Dispatch [label="AllToAll (Dispatch)\n运行时动态搬运\n将 Token 送往对应专家所在芯片", fillcolor="#fefce8", color="#ca8a04"];

  subgraph cluster_c0 {
    label="Chip 0 (持有 Expert 0, 1)";
    style="rounded"; color="#2563eb"; bgcolor="#eff6ff";
    E0 [label="Grouped GEMM\n计算分配到 E0, E1 的 Tokens", fillcolor="#ffffff", color="#2563eb"];
  }

  subgraph cluster_c1 {
    label="Chip 1 (持有 Expert 2, 3)";
    style="rounded"; color="#9333ea"; bgcolor="#f3e8ff";
    E1 [label="Grouped GEMM\n计算分配到 E2, E3 的 Tokens", fillcolor="#ffffff", color="#9333ea"];
  }

  Combine [label="AllToAll (Combine)\n按原路径传回并按权重累加", fillcolor="#dcfce7", color="#16a34a"];

  Tokens -> Dispatch;
  Dispatch -> E0 [label="动态长度切片"];
  Dispatch -> E1 [label="动态长度切片"];
  E0 -> Combine;
  E1 -> Combine;
}
```

---

### 2.5 Data Parallelism（DP）与 3D/4D 混合并行拓扑

**Data Parallelism（数据并行）** 本身并不拆分模型——每颗芯片复制一份完整模型（或完整的 TP+PP 副本），各自接管不同的用户请求，在推理时副本之间通常不需要计算通信（只由上层负载均衡器分派请求；在 MoE 推理中常见“Attention 走 DP、MoE 走 EP”的混合策略来降低 KV Cache 冗余）。

### 五大并行模式核心对比矩阵

| 并行模式    | 英文全称                       | 拆分对象                        | 通信频率与原语                                   | 硬件互联偏好                            | 是否真正拆分单份模型 |
| :---------- | :----------------------------- | :------------------------------ | :----------------------------------------------- | :-------------------------------------- | :------------------- |
| **PP**      | Pipeline Parallelism           | Transformer 层（Stage）         | 每 Stage 边界 `Send / Recv`（通信量小）          | 可走跨节点/较低带宽链路                 | 是（按层纵向切）     |
| **TP**      | Tensor Parallelism             | 算子内部权重与张量维度          | 每层 2 次 `AllReduce`（通信极频繁）              | 必须超高带宽低延迟片间互联（如 NVLink） | 是（按算子横向切）   |
| **SP / CP** | Sequence / Context Parallelism | 序列长度维度（Activation / KV） | `ReduceScatter/AllGather` 或 `Ring P2P/AllToAll` | 较高带宽互联                            | 辅助分摊长序列显存   |
| **EP**      | Expert Parallelism             | MoE 层中的各个 Expert           | 每 MoE 层 2 次 `AllToAll`（Dispatch + Combine）  | 高带宽、低延迟点对点/全互联             | 是（按专家分驻）     |
| **DP**      | Data Parallelism               | 用户请求 / Batch                | 推理期几乎无模型通信（仅调度分发）               | 普通网络即可                            | 否（复制模型副本）   |

当芯片数量变多时（例如 8 卡或 4 卡），业界通常会把它们正交组合起来（**混合并行**）。下图展示了 `TP = 2, PP = 2`（共 4 颗芯片）的通信域划分：

```graphviz
digraph HybridTPPP {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  subgraph cluster_pp0 {
    label="PP Stage 0 (Layer 0 ~ 15)";
    style="rounded,dashed"; color="#64748b"; bgcolor="#f8fafc";
    R0 [label="Rank 0\n(pp=0, tp=0)", fillcolor="#dbeafe", color="#2563eb"];
    R1 [label="Rank 1\n(pp=0, tp=1)", fillcolor="#f3e8ff", color="#9333ea"];
    R0 -> R1 [dir=both, color="#9333ea", label="TP Group [0, 1]\nAllReduce (高带宽)"];
  }

  subgraph cluster_pp1 {
    label="PP Stage 1 (Layer 16 ~ 31)";
    style="rounded,dashed"; color="#64748b"; bgcolor="#f8fafc";
    R2 [label="Rank 2\n(pp=1, tp=0)", fillcolor="#dbeafe", color="#2563eb"];
    R3 [label="Rank 3\n(pp=1, tp=1)", fillcolor="#f3e8ff", color="#9333ea"];
    R2 -> R3 [dir=both, color="#9333ea", label="TP Group [2, 3]\nAllReduce (高带宽)"];
  }

  R0 -> R2 [color="#2563eb", label="PP Edge: Send / Recv\n(激活值接力)"];
  R1 -> R3 [color="#2563eb", label="PP Edge: Send / Recv\n(激活值接力)"];
}
```

---

## 三、核心拆解（中）：模型拆分究竟由编译器做，还是由 Runtime 做？

现在我们回到最核心的问题：**将模型拆分到各单芯片 Engine 上，是编译器完成，还是运行时实现？**

**标准答案是：本质上是“编译器（或模型规划层）与分布式 Runtime 共同完成的工作”，但不同技术栈对中间环节——Distributed Planner（分布式规划器/切分器）——的归属截然不同。**

### 3.1 打破误区：从第一性原理划分职责边界

很多初学者容易用“时间线”去切分：“编译期干的叫编译器，运行期干的叫 Runtime”。**这是错的！** 因为 JIT 编译器本身就工作在程序运行期，却依然干着典型的编译器活（分析 IR、做算子融合、生成机器码）。

从第一性原理出发，真正合理的职责划分标准是**“是否需要理解与变换计算语义”**以及**“是否需要维护动态执行状态”**：

```
问题 1：模型如何拆分？（哪些 Layer、Tensor 归哪颗芯片？何时需要插入 AllReduce？）
       ──▶ 分布式并行策略与图变换（可在图编译器完成，也可由推理框架模型层完成）

问题 2：拆分后如何变成可执行的单芯片程序？（算子融合、片上内存分配、硬件指令生成）
       ──▶ 单芯片编译器（Compiler Lowering & CodeGen）

问题 3：多个芯片跑起来后怎么协同？（硬件探测、通信组初始化、事件依赖、KV Cache 与批调度）
       ──▶ 分布式 Runtime（与集合通信库）
```

| 核心职责判断依据                             | 合理归属模块                             | 典型任务示例                                                 |
| :------------------------------------------- | :--------------------------------------- | :----------------------------------------------------------- |
| 是否需要决定全局并行策略（选 TP/PP/EP 组合） | **Distributed Planner（分布式规划器）**  | 结合模型体积、芯片拓扑与延迟目标搜索切分方案                 |
| 是否需要理解并改写计算图的计算语义与形状     | **Compiler / Model Transformation**      | 改变 Tensor Shape、改写算子循环边界、推导并插入通信 Op       |
| 是否需要将算子降级为目标芯片机器指令         | **Single-chip Compiler（单芯片编译器）** | 算子融合、SMEM 分配、DMA 调度、RISC-V/SASS 代码生成          |
| 是否需要维护实际运行状态与物理资源分配       | **Distributed Runtime（分布式运行时）**  | KV Cache 分页管理、Continuous Batching、物理卡映射、异步队列 |
| 是否需要实现跨芯片数据搬运算法               | **Communication Library / Runtime**      | Ring/Tree AllReduce、AllToAll、P2P DMA 传输                  |

---

### 3.2 业界三大主流架构路线深度对决

带着上面的框架，我们来看看今天真实工业界的三条代表路线，它们各自把“拆分”放在了完全不同的位置：

```graphviz
digraph ThreeArchitectures {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  subgraph cluster_trt {
    label="路线 A：TensorRT-LLM (传统 Engine Build 路线)";
    style="rounded"; color="#2563eb"; bgcolor="#eff6ff";
    T1 [label="HuggingFace 权重\n+ Checkpoint Converter\n(指定 --tp_size 4 --pp_size 2)", fillcolor="#ffffff", color="#2563eb"];
    T2 [label="按 Rank 切分权重\n+ TensorRT Builder AOT 编译", fillcolor="#dbeafe", color="#2563eb"];
    T3 [label="生成序列化产物\nrank0.engine ... rank7.engine", fillcolor="#ffffff", color="#2563eb"];
    T4 [label="Distributed Runtime\n直接加载各自 Engine 执行与通信", fillcolor="#dcfce7", color="#16a34a"];
    T1 -> T2 -> T3 -> T4;
  }

  subgraph cluster_vllm {
    label="路线 B：vLLM (推理框架 Model Executor 路线)";
    style="rounded"; color="#9333ea"; bgcolor="#f3e8ff";
    V1 [label="Model + TP/PP 启动配置\n各 Worker 启动后自行构建局部模型", fillcolor="#ffffff", color="#9333ea"];
    V2 [label="Model Executor 手写并行层\n(QKVParallelLinear / RowParallelLinear)\nWeight Loader 按 Rank 切片加载", fillcolor="#f3e8ff", color="#9333ea"];
    V3 [label="Device-local Forward 图\n(调用手写 Kernel + torch.compile 局部编译)", fillcolor="#ffffff", color="#9333ea"];
    V4 [label="vLLM Runtime\n调度 Batch、管理 Paged KV Cache、执行 NCCL", fillcolor="#dcfce7", color="#16a34a"];
    V1 -> V2 -> V3 -> V4;
  }

  subgraph cluster_shardy {
    label="路线 C：OpenXLA Shardy / GSPMD (通用图编译器路线)";
    style="rounded"; color="#ca8a04"; bgcolor="#fefce8";
    S1 [label="Global Computation Graph\n(完整单图全局计算语义，用户无感知并行)", fillcolor="#ffffff", color="#ca8a04"];
    S2 [label="Sharding Annotation + Propagation\n(在 MLIR 上指定 Device Mesh 与分片约束，跨算子传播)", fillcolor="#fefce8", color="#ca8a04"];
    S3 [label="SPMD Partitioner\n全局计算转局部计算 + 自动插入通信 Op", fillcolor="#fefce8", color="#ca8a04"];
    S4 [label="Device-local CodeGen -> Distributed Runtime", fillcolor="#dcfce7", color="#16a34a"];
    S1 -> S2 -> S3 -> S4;
  }
}
```

1. **路线 A（TensorRT-LLM 传统 Engine Build 路线：预拆分后再 AOT 编译）**：
   - 在上线前的构建阶段，通过 Checkpoint Converter 和模型构建配置指定 `--tp_size 4 --pp_size 2`，切好权重并用 TensorRT Builder 提前编出 `rank0.engine` ~ `rank7.engine`。
   - 运行时（Runtime）不需要重新分析模型并思考如何拆分，只需加载对应 Rank 的 Engine 跑起来即可。（注：这是 TensorRT-LLM 经典的序列化 Engine 路线；模型拆分也有相当一部分写在模型定义与权重转换逻辑中，而非纯靠底层 TensorRT 自动图切分。）
2. **路线 B（vLLM：框架的模型代码直接表达并行语义）**：
   - vLLM 根本不把“完整未拆分的 Llama”交给某个全自动图编译器去切。它的模型开发者在源码里直接手写了带分布式语义的并行层（如 `ColumnParallelLinear`、`RowParallelLinear`），初始化时每个 Worker 根据自己的 `tp_rank` 和 `pp_rank` **直接构造出属于自己的局部模型并加载对应的切片权重**。
   - **关键细节**：这并不代表 vLLM 在每生成一个 Token 时才临时决定拆分！TP/PP 的结构划分在**服务启动初始化阶段**就已经定死，只是不用先落盘为静态 `.engine` 文件罢了。
3. **路线 C（OpenXLA Shardy：最纯正的通用 MLIR 图编译器路线）**：
   - **Shardy** 是 OpenXLA 基于 **MLIR** 构建的新一代 Tensor Partitioning（张量分片）系统。开发者只需写单卡视角的全局计算图，加上少量 **Device Mesh（设备网格）** 和 **Sharding Annotation（分片标注）**，编译器通过 **Sharding Propagation（分片传播）** 推导出全图每个张量的分布方式，再由 **SPMD Partitioner** 自动改写局部算子形状并插入 `AllReduce` / `AllGather` 等通信节点，最后各自 CodeGen。

#### 三大路线职责对比总表

| 核心环节           | TensorRT-LLM (Engine 路线) | vLLM (框架模型路线)           | OpenXLA Shardy / XLA          |
| :----------------- | :------------------------- | :---------------------------- | :---------------------------- |
| **并行策略指定**   | 构建期 CLI/配置指定        | 启动期 CLI/配置指定           | 用户标注 Mesh + 编译器推导    |
| **模型切分实施**   | Checkpoint 转换 + 模型构建 | Model Executor 并行层         | 通用图编译器 Pass             |
| **权重切分**       | Build 前切好并存盘         | Worker 初始化加载时切         | 依据分片计划由系统切分        |
| **通信语义插入**   | 并行模型定义内含           | 并行 Layer 代码内含           | SPMD Partitioner 自动推导插入 |
| **局部计算优化**   | TensorRT Compiler          | 手写 Kernel + `torch.compile` | XLA / LLVM 后端               |
| **跨芯片通信执行** | Distributed Runtime (NCCL) | Distributed Runtime (NCCL)    | Distributed Runtime           |

---

### 3.3 灵魂拷问：能不能让 Runtime 把“已编译好的单芯片 Engine”直接拆成多芯片？

很多刚接触系统架构的同学常会想一个“偷懒方案”：**“我单芯片编译器已经能把整个 Llama 编成一个完整可执行的 `full_model.engine` 了。能不能让多芯片 Runtime 拿到这个编好的单芯片 Engine，在运行时直接把它一劈四，分给 4 颗芯片跑？”**

**答案是：在常规 AOT 二进制 Engine 接口下，几乎完全不可行！**

原因在于，单芯片编译器为了榨干硬件性能，在生成最终可执行二进制文件（Engine）的过程中，已经执行了 **7 项高度破坏上层结构边界的不可逆优化**：

| 编译器已完成的底层优化                                | 为什么会彻底阻断 Runtime 事后拆分？                                                                                                                        |
| :---------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 算子融合（Operator Fusion）**                    | 本来属于两层甚至不同角色的算子（比如 `MatMul + Bias + Residual + RMSNorm`）已经被焊死在同一个循环或同一个 Kernel 里，**原始层边界已消失**。                |
| **2. 静态内存复用（Memory Aliasing）**                | 编译器算出张量 A 用完后生命周期结束，直接让不相关的张量 B 复用了同一块物理内存地址。Runtime 从外部无法判断某块内存里此刻到底存的是谁。                     |
| **3. 权重重排（Layout Swizzling）**                   | 为了迎合 Tensor Core 或 NPU 阵列硬件的访存交错规律，权重矩阵 `[4096, 4096]` 早已被打碎重排成如 `[64, 64, 16, 16]` 的私有硬件布局，按普通行列切片直接失效。 |
| **4. 跨算子指令调度**                                 | 为了掩盖指令延迟，编译器把第 $k+1$ 个算子的加载指令提前插到了第 $k$ 个算子的计算缝隙中，**二进制指令流已经交织**。                                         |
| **5. DMA 异步预取依赖**                               | 编译器静态规划好了哪一步触发哪块片上缓存（SMEM）的双缓冲切换，拆开后所有硬件同步屏障（Barrier）和地址偏移全部错乱。                                        |
| **6. 寄存器分配（Register Allocation）**              | 多个局部计算的中间值全程只待在硬件寄存器里传递，指令之间存在隐式寄存器依赖。                                                                               |
| **7. 中间张量消除（Elimination of Materialization）** | 很多中间张量压根从未真正分配过显存地址（从未物化到 HBM/DDR），Runtime 想在半路截胡把它通过网络发给另一颗芯片，根本找不到内存指针！                         |

```graphviz
digraph WhyPostCompileSplitFails {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  subgraph cluster_good {
    label="正确路径：编译前拆分（拥有完整计算语义）";
    style="rounded"; color="#16a34a"; bgcolor="#f0fdf4";
    G1 [label="Graph IR\n完整计算语义 · 明确张量形状 · 合法算子边界", fillcolor="#ffffff", color="#16a34a"];
    G2 [label="切分 Subgraph 0 & Subgraph 1\n重写局部 Shape · 插入合法通信原语", fillcolor="#dcfce7", color="#16a34a"];
    G3 [label="单芯片编译器分别优化\nEngine 0  |  Engine 1", fillcolor="#ffffff", color="#16a34a"];
    G1 -> G2 -> G3;
  }

  subgraph cluster_bad {
    label="不可行路径：编译后强行拆分";
    style="rounded"; color="#dc2626"; bgcolor="#fef2f2";
    B1 [label="Graph IR", fillcolor="#ffffff", color="#64748b"];
    B2 [label="单芯片二进制 Binary Engine\n算子已融合 / 内存已复用 / 权重已重排\n中间张量甚至未落盘！", fillcolor="#fee2e2", color="#dc2626"];
    B3 [label="Runtime 尝试强行劈开\n✗ 找不到切分点  ✗ 找不到中间张量指针\n✗ 同步与布局全毁", fillcolor="#fef2f2", color="#dc2626"];
    B1 -> B2 [label="单芯片编译器过度优化"];
    B2 -> B3;
  }
}
```

**例外情况**：除非这个 Engine 从第一天起就被设计成**“可切分模块化格式”**——例如在 Engine 内部保留独立的可重定位子程序、显式的跨模块张量依赖表、未重排权重元信息，或者干脆在包裹里内嵌一份高层次 IR 留待 Runtime 触发 **JIT 重编译**。否则，Runtime 拿到的只是一坨优化到极致的执行产物，而不是可以随便拿剪刀剪开的计算图。

---

## 四、核心拆解（下）：深入 vLLM 源码级解剖——图优化、手写 Kernel 与 Runtime 如何协同？

理解了多芯片拆分的整体分工后，我们进一步深入目前最主流的大模型推理框架 **vLLM**，回答一个极容易把初学者绕晕的工程问题：

> **“算子编译器（比如 Triton）编出来的 Kernel，推理框架到底是怎么控制的？vLLM 跑真实大模型时，用的是图编译器自动搜出来的优化 Kernel，还是工程师手写的高度定制 Kernel？模型切分又是在哪一层代码实现的？”**

### 4.1 一锤定音：vLLM 是“手工模型结构 + 定制 Kernel + 图编译自动优化 + 分布式 Runtime”的混合体

很多初学者误以为：把 Hugging Face 上的模型扔给一个“AI 编译器黑盒”，编译器就会自动做 TP 切分、自动发明出 FlashAttention、自动生成最优机器码。

**真实世界完全不是这样！** 以 vLLM 运行原生 Llama / Qwen 模型为例，真实分工如下表：

| 核心能力                  | vLLM 的真实实现方式                                                                          |
| :------------------------ | :------------------------------------------------------------------------------------------- |
| **模型计算图构建**        | 推理框架开发者**手工重写**适配推理的 Python 模型代码（不是直接导出 ONNX）                    |
| **TP / PP / EP 模型切分** | 模型代码内部的**并行 Layer**（如 `QKVParallelLinear`）+ 分布式初始化逻辑                     |
| **模型权重切片**          | 模型内建的 **Weight Loader**（加载权重时按 Rank 直接切片并合并）                             |
| **Attention 核心算子**    | **高度定制的手写算法 Kernel**（FlashAttention CUDA/CuTe、FlashInfer、手写 Triton Attention） |
| **GEMM 矩阵乘与量化**     | 高性能厂商库（cuBLAS、CUTLASS）或专用手写量化 Kernel（如 Marlin）                            |
| **局部小算子融合**        | 手工合并大 Layer **与** `torch.compile` 图编译器自动融合（如 Inductor 生成 Triton）并存      |
| **Kernel 动态选择**       | Attention Backend、Dispatcher、运行时环境变量及配置策略                                      |
| **KV Cache 与批调度**     | **Runtime**（PagedAttention Block Manager + Continuous Batching Scheduler）                  |
| **跨芯片通信**            | **Distributed Runtime** + NCCL / 自定义高并发通信 Kernel                                     |

这里一定要辨析清楚一个最核心的概念差：

> **“手写高性能算法 Kernel” 和 “使用算子编译器生成设备代码” 并不矛盾！**
> 当工程师用 Triton DSL（`@triton.jit`）亲自设计并写完一个包含分块 Tiling、Online Softmax 和内存流水线的 FlashAttention Kernel，再交给 Triton 编译器把它编译成 GPU 机器指令（PTX/SASS）时，这仍然叫 **手写定制算法 Kernel**；而不是图编译器对着一串孤立的 `MatMul -> Softmax -> MatMul` 自动推导发明出了 FlashAttention！

---

### 4.2 真实 Llama 模型在 vLLM 里的运行真相（源码级拆解）

当你敲下命令：

```bash
vllm serve meta-llama/Llama-3.1-8B-Instruct --tensor-parallel-size 4
```

vLLM 原生路径并不是把 Hugging Face `transformers` 里的 `LlamaForCausalLM` 原封不动拿来编译，而是运行 vLLM 自己重写的模型实现（源码位于 [vllm/model_executor/models/llama.py](https://github.com/vllm-project/vllm/blob/main/vllm/model_executor/models/llama.py)）。

#### 真相一：模型结构在“写 Python 代码时”就已经手工融合并嵌入了并行语义

在原生 PyTorch / Hugging Face 实现中，Attention 的投影和 MLP 通常是分开写的：

```python
# Hugging Face 原版风格：6 个零散的 nn.Linear，无并行语义
self.q_proj = nn.Linear(...)
self.k_proj = nn.Linear(...)
self.v_proj = nn.Linear(...)

# MLP 也是分开的
gate = self.gate_proj(x)
up = self.up_proj(x)
x = silu(gate) * up
x = self.down_proj(x)
```

而在 vLLM 的模型实现里，工程师已经**提前手工做好了两件事**：① **合并相邻线性层**（减少 Kernel 启动次数并提高矩阵尺寸利用率）；② **直接用分布式并行 Layer 替换普通 `nn.Linear`**（源码在 [vllm/model_executor/layers/linear.py](https://github.com/vllm-project/vllm/blob/main/vllm/model_executor/layers/linear.py)）：

```python
# vLLM 原生实现风格（简化示意）：
# 1. 把 Q, K, V 三个投影合并，并按列切分（ColumnParallel）
self.qkv_proj = QKVParallelLinear(...)
# 2. 输出投影按行切分，内部自带 AllReduce
self.o_proj = RowParallelLinear(...)

# 3. 把 Gate 和 Up 合并为单个 MergedColumnParallelLinear
self.gate_up_proj = MergedColumnParallelLinear(...)
self.act_fn = SiluAndMul()          # 专用融合激活 Kernel
self.down_proj = RowParallelLinear(...)
```

看看它的权重切分和前向计算有多直白（以 `ColumnParallelLinear` 和 `RowParallelLinear` 简化核心逻辑为例）：

```python
class ColumnParallelLinear:
    def __init__(self, input_size, output_size):
        tp_size = get_tp_world_size()
        tp_rank = get_tp_rank()
        # 每张卡只分配 1/tp_size 的输出通道权重
        self.local_output_size = output_size // tp_size
        self.weight = allocate_weight(self.local_output_size, input_size)

    def load_weight(self, full_weight):
        # PyTorch Linear 权重布局为 [out_features, in_features]，沿第 0 维切片
        offset = self.tp_rank * self.local_output_size
        self.weight.copy_(full_weight[offset : offset + self.local_output_size])

    def forward(self, x):
        return local_gemm(x, self.weight)  # 算子编译器/GEMM库只看到局部小矩阵！

class RowParallelLinear:
    def forward(self, x_local):
        output_parallel = self.quant_method.apply(self, x_local)
        # 通信是开发者在并行 Layer 里显式写死的，而不是编译器猜出来的！
        output = tensor_model_parallel_all_reduce(output_parallel)
        return output
```

#### 真相二：Pipeline Parallelism（PP）直接在构图时“跳过不属于自己的层”

看一眼 [vllm/model_executor/models/utils.py](https://github.com/vllm-project/vllm/blob/main/vllm/model_executor/models/utils.py) 里的 `make_layers`：

```python
start_layer, end_layer = get_pp_indices(num_hidden_layers, pp_rank, pp_world_size)

layers = (
    [PPMissingLayer() for _ in range(start_layer)]
    + [create_layer(i) for i in range(start_layer, end_layer)]
    + [PPMissingLayer() for _ in range(end_layer, num_hidden_layers)]
)
```

每个 Worker 在启动初始化时，直接只实例化属于自己 `pp_rank` 的那几层，其余层放一个空占位对象 `PPMissingLayer()`。

#### 真相三：TP/PP 切分发生在 `torch.compile` 捕获计算图**之前**！

```mermaid
flowchart TD
    HF["Hugging Face 模型配置与权重<br/>(config.json / safetensors)"] --> Executor["vLLM Model Executor<br/>手工实现的并行模型 + Weight Loader"]
    Executor -->|"先完成 TP/PP 切分与权重切片"| LocalGraph["Device-local Forward Graph<br/>(每个 Rank 各自只看到自己的局部图 + 显式 AllReduce)"]
    LocalGraph --> HandPath["路径 A：手工优化路径<br/>Attention Backend (FlashAttention / FlashInfer)<br/>CUTLASS / Marlin 量化 GEMM"]
    LocalGraph --> AutoPath["路径 B：自动编译路径 (torch.compile)<br/>TorchDynamo -> FX Graph -> Inductor<br/>生成 Triton 融合 Kernel + Pattern 替换"]
    HandPath --> Kernels["可执行的设备端 Kernels / 库调用"]
    AutoPath --> Kernels
    Kernels --> Runtime["vLLM Runtime<br/>Scheduler / KV Cache Manager / Model Runner / CUDA Graph / NCCL"]
    Runtime --> GPUs["GPU 0 / GPU 1 / GPU 2 / GPU 3"]

    style LocalGraph fill:#fefce8,stroke:#ca8a04,stroke-width:2px
    style HandPath fill:#f3e8ff,stroke:#9333ea
    style AutoPath fill:#eff6ff,stroke:#2563eb
```

这是一个极为关键的架构认知：**因为切分在构图前就已经在 Python 并行层里完成，所以 `torch.compile`（图编译器）和 `Triton`（算子编译器）根本不需要理解什么是 TP/PP！它们看到的永远只是一个普通单卡形状的局部矩阵乘。**

---

### 4.3 推理框架到底如何控制“算子编译器”编出来的 Kernel？

很多做底层编译器开发的同学会好奇：“我写好了一个能把算子编成机器码的编译器，vLLM 这样的推理框架会来操作我的编译器 IR 吗？”

**答案是否定的：推理框架通常不碰算子编译器的内部 IR，而是通过统一的“四层控制契约”来驾驭 Kernel。**

初学者必须分清这四个经常混用的词：

1. **Operator（算子）**：定义“要算什么数学语义”（如 `vllm.unified_attention`），并规定输入输出张量契约。
2. **Kernel（内核函数）**：具体跑在芯片上的设备端实现代码（如一段 CUDA C++ 或 `@triton.jit` 函数）。
3. **Launcher（启动器）**：跑在 CPU Host 侧的胶水函数，负责根据当前动态输入的 Batch/序列长度，算出硬件启动参数（比如 Triton/CUDA 的 `Grid` 网格维度、`Block Size`、`Shared Memory` 大小），然后把指针塞给驱动发射。
4. **Dispatcher / Backend Selector（分发器/后端选择器）**：在多个同语义 Kernel 实现之间做路由选择（比如当前是 Ampere GPU 选 FlashAttention，还是 Hopper GPU 选 FlashAttention-3 或 FlashInfer）。

#### 以 Triton Attention Kernel 为例的全链路控制流

```graphviz
digraph TritonControlChain {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  Model [label="LlamaAttention.forward()\n调用统一的 vLLM Attention Operator", fillcolor="#f8fafc", color="#64748b"];
  Selector [label="Attention Backend Selector (Dispatcher)\n依据硬件架构 / 数据类型 / CLI 参数 (--attention-backend) 选择后端", fillcolor="#fefce8", color="#ca8a04"];

  FA [label="FlashAttention Backend\n(手写 CUDA / CuTe 预编译库)", fillcolor="#f3e8ff", color="#9333ea"];
  FI [label="FlashInfer Backend\n(专用推理变长 Kernel)", fillcolor="#f3e8ff", color="#9333ea"];
  TritonBE [label="Triton Attention Backend\n调用 Host 侧 Python Launcher", fillcolor="#dbeafe", color="#2563eb"];

  Launcher [label="Triton Launcher (Host 侧)\n1. 接收 Runtime 传入的 Q, K, V 与动态 Metadata (block_table, seq_lens)\n2. 计算 grid = (batch, num_heads, ...) 与 BLOCK_SIZE", fillcolor="#eff6ff", color="#2563eb"];
  Compiler [label="Triton Operator Compiler (按需 JIT)\n若未命中二进制缓存，则将 @triton.jit 编译为 GPU PTX/CUBIN 并缓存\n命中缓存则直接跳过编译！", fillcolor="#dcfce7", color="#16a34a"];
  Driver [label="CUDA Driver / NPU Host Runtime\n在指定 Stream 上异步发射 Kernel Binary 执行", fillcolor="#ffffff", color="#475569"];

  Model -> Selector;
  Selector -> FA;
  Selector -> FI;
  Selector -> TritonBE;
  TritonBE -> Launcher -> Compiler -> Driver;
}
```

看看这中间**推理框架 Runtime 真正控制了什么，而算子编译器又负责什么**：

- **算子编译器只管“算对且算快”**：给定一段带调度提示的算法（分块 Tile 怎么切、怎么用片上 SMEM 掩盖延迟），把它 Lowering 成目标芯片的最高效指令序列并缓存。
- **Runtime 掌控一切动态上下文**：
  1. 本轮有哪些请求凑成了一个 Batch（**Continuous Batching**）？
  2. 每个请求处于 Prefill 还是 Decode？长度各是多少？
  3. 它们的 KV Cache 零散存放在哪些显存物理块里（由 Runtime KV Cache Manager 维护的 **`block_table` 页表**）？
  4. 这一步该走普通的异步 Launch，还是走录制好的 **CUDA Graph Replay**？
  5. 算完这个 Kernel 后，哪个 Stream/Event 通知通信引擎开始做 `AllReduce`？

**Kernel 本身根本不知道外面有几个用户在发请求、谁退出了、谁新进来了**——它只是乖乖顺着 Runtime 递过来的 `block_table` 和 `seq_lens` 指针去干活！

---

### 4.4 vLLM 图编译器（`torch.compile`）的真实角色：三类 Kernel 优化路径与黑盒边界

既然很多重型算子都手写了，那现代 vLLM 为什么还要大力集成 PyTorch 的 `torch.compile`（底层包含 **TorchDynamo** 字节码抓图 + **FX Graph** 静态图表示 + **TorchInductor** 代码生成）？

因为大模型里除了重型 MatMul/Attention，还夹杂着大量琐碎却极吃显存带宽的“胶水小算子”（如 `Residual Add`、`RMSNorm`、`RoPE` 旋转位置编码、`SiLU * Mul`、动态激活值量化 `Quantize`）。在 vLLM 内部，实际上**同时并存着三条完全不同的 Kernel 优化路径**：

```mermaid
flowchart LR
    subgraph P1["路径 A：纯手写高性能算法 Kernel"]
        direction TB
        A1["QK^T + Softmax + PV"] -->|"专家设计 Online Softmax 与片上调度"| A2["FlashAttention / FlashInfer<br/>CUDA / CuTe / Triton 手写实现"]
    end

    subgraph P2["路径 B：图编译器自动融合生成"]
        direction TB
        B1["x = x + residual<br/>x = rms_norm(x)<br/>x = x * weight"] -->|"TorchDynamo 捕获 FX 图<br/>Inductor 自动内存规划与循环融合"| B2["自动生成全新 Triton Kernel<br/>(无需人工手写该组合源码)"]
    end

    subgraph P3["路径 C：图编译期模式匹配替换 (Pattern Replacement)"]
        direction TB
        C1["FX Graph 中相邻的:<br/>AllReduce -> Residual -> RMSNorm"] -->|"vLLM 自定义 Fusion Pass<br/>检查 Shape/DType/硬件条件"| C2["直接替换为预写好的黑盒超融合内核:<br/>fused_allreduce_rms(...)"]
    end
```

**特别值得注意的是路径 C（Pattern Matching & Replacement）**！vLLM 官方就在 `vllm/compilation` 下内置了一系列编译期自定义融合 Pass，例如：

- `fuse_allreduce_rms`：把通信 `AllReduce` 与紧随其后的 `Residual Add + RMSNorm` 融在一起，省掉显存往返；
- `fuse_rope_kvcache`：把旋转位置编码计算与写入 KV Cache 融合；
- `fuse_attn_quant`、`fuse_norm_quant`、`fuse_act_quant`：把归一化或激活输出直接量化为 FP8/INT8 写入，避免先写 FP16 到显存再读出来量化。

> **架构前沿痛点：CustomOp 不透明边界（Opaque Boundary）**
> 当手写的 `FlashAttention` 以 **CustomOp（自定义不透明算子）** 的形式注册进图编译器时，图编译器为了安全，只能看到它的输入输出接口，就像面对一个**上了锁的黑盒**：它可以帮黑盒前后两端的零碎算子（如 `RMSNorm -> Linear -> RoPE` 和 `Linear -> Add -> RMSNorm`）各自合并优化，却**无法拆开黑盒内部**把 `RoPE` 或 `Quantize` 真正塞进 Attention 的片上共享内存流水线里——除非自己显式编写路径 C 那样的匹配替换规则，或者让图编译器具备打破跨算子边界重新编译的能力。

---

### 4.5 vLLM 初始化与请求循环全时序（顺便击碎 CUDA Graph 的常见误解）

把前面所有的模块串起来，一个 vLLM 节点从启动到处理用户请求的完整时序如下：

```mermaid
sequenceDiagram
    autonumber
    participant User as 用户 / API Gateway
    participant Sched as Scheduler & KV Manager (Runtime)
    participant Exec as Model Executor (Parallel Layers)
    participant Comp as torch.compile & Kernel Backend
    participant GPU as GPU / CUDA Graph / NCCL

    rect rgb(239, 246, 255)
        Note over Exec,GPU: 阶段一：服务部署与初始化（静态并行切分在此确定）
        Exec->>Exec: 1. 建通信组，按 rank 构造 QKVParallel/RowParallel 与 PP 层
        Exec->>Exec: 2. Weight Loader 加载并切片局部权重
        Exec->>Comp: 3. 选择 Attention Backend，Warmup 触发 Triton/Inductor JIT 编译
        Exec->>GPU: 4. 针对典型 Batch Size 录制 CUDA Graph（减少后续 CPU Launch 延迟）
    end

    rect rgb(240, 253, 244)
        Note over User,GPU: 阶段二：在线推理循环（Continuous Batching 步进执行）
        User->>Sched: 提交推理请求
        loop 每一步调度迭代 (Step)
            Sched->>Sched: 5. 调度本轮 Tokens，分配物理 KV Cache Block，生成 block_table
            Sched->>Exec: 6. Model Runner 组装输入张量与 Attention Metadata
            alt Decode 小 Batch 命中录制尺寸
                Exec->>GPU: 7a. 一键 Replay CUDA Graph（CPU 零逐个 Launch 开销）
            else Prefill 或变长路径
                Exec->>GPU: 7b. 逐个发射 Hand-written + Compiled Kernels
            end
            GPU->>GPU: 8. RowParallel 内触发 NCCL AllReduce / PP Send-Recv 同步
            GPU-->>Sched: 9. 采样生成本轮新 Token，更新 KV Cache 与请求状态
        end
    end
```

**极易混淆概念澄清：CUDA Graph Capture $\ne$ Kernel Fusion！**

- **不开 CUDA Graph**：CPU 像个忙碌的包工头，每跑完一个 Kernel，CPU 都要花 3~15 微秒调用驱动去发下一个 Kernel（`CPU Launch 1 -> Kernel 1 -> CPU Launch 2 -> Kernel 2 ...`）。在 Decode 阶段每个 Kernel 自己可能只算 5 微秒，CPU 下指令居然比 GPU 干活还慢！
- **开启 CUDA Graph Replay**：CPU 把 100 个 Kernel 的启动清单提前录成一张图，运行时 CPU 只需喊一声“按图纸开跑！”，**省掉了 99 次 CPU Launch 的行政排队延迟**。但是！这 100 个 Kernel 在 GPU 上**依然是 100 个独立执行的 Kernel**，中间结果依然老老实实写回 HBM 显存再读出来——**它绝不等于把几个 Kernel 融合成一个的 Kernel Fusion！**

---

## 五、架构落地：自研可重构数据流 NPU 的多芯片拆分与推理 Infra 设计

如果你正在自研一款**可重构数据流 NPU（例如通过 MLIR Lowering 到 RISC-V 自定义指令，再由片上控制核心调度 TCORE 矩阵计算、SCORE 标量/向量计算、SMEM 片上共享存储、AG 地址生成器与 DMA 搬运引擎）**，把前面学到的所有原理落地到自己的软硬件栈上，应该如何设计？

### 5.1 推荐总体架构：分层编译器 + 分层 Runtime 的四层体系

切忌让当前的单芯片编译器去硬扛多芯片逻辑，也切忌让 Runtime 去强拆编好的单芯片 ELF。最稳健的工程设计是清晰切分出**四个层次**：

```graphviz
digraph DataflowNPUStack {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  GlobalGraph [label="LLM Global Graph (完整大模型计算语义)", fillcolor="#f8fafc", color="#64748b"];

  subgraph cluster_mc {
    label="Layer 1: 多芯片编译器 (Multi-chip Compiler / Partitioner)";
    style="rounded"; color="#9333ea"; bgcolor="#f3e8ff";
    MC [label="DeviceMeshAnalysis -> ShardingPropagation -> GraphPartition\n-> CommunicationInsertion -> Compute/Comm Overlap -> DeviceGraphExtraction", fillcolor="#ffffff", color="#9333ea"];
  }

  Contract [label="中间契约产物：ModelPackage (含 execution_plan.json + 各 Rank Device-local MLIR)", fillcolor="#fefce8", color="#ca8a04"];

  subgraph cluster_sc {
    label="Layer 2: 单芯片编译器 (Single-chip Compiler，复用现有核心)";
    style="rounded"; color="#2563eb"; bgcolor="#eff6ff";
    SC [label="Device-local MLIR -> TCORE / SCORE Lowering -> SMEM Allocation\n-> AG Configuration -> DMA Pipeline Scheduling -> RISC-V Custom ISA -> ELF", fillcolor="#ffffff", color="#2563eb"];
  }

  subgraph cluster_hr {
    label="Layer 3: Host 侧分布式 Runtime (Distributed Host Runtime)";
    style="rounded"; color="#16a34a"; bgcolor="#f0fdf4";
    HR [label="物理芯片拓扑发现 -> Logical Rank 映射物理 NPU ID -> 请求与 KV Cache 调度\n-> 全局 Event 依赖管理 -> 跨芯片通信协调与动态重编译触发", fillcolor="#ffffff", color="#16a34a"];
  }

  subgraph cluster_dr {
    label="Layer 4: 设备端裸机 Runtime (Device Runtime on RISC-V)";
    style="rounded"; color="#0891b2"; bgcolor="#ecfeff";
    DR0 [label="NPU 0\nRISC-V Bare-metal\nTCORE | SCORE | SMEM/AG/DMA", fillcolor="#ffffff", color="#0891b2"];
    DR1 [label="NPU 1\nRISC-V Bare-metal\nTCORE | SCORE | SMEM/AG/DMA", fillcolor="#ffffff", color="#0891b2"];
    DR2 [label="NPU 2\nRISC-V Bare-metal\nTCORE | SCORE | SMEM/AG/DMA", fillcolor="#ffffff", color="#0891b2"];
    DR0 -> DR1 [dir=both, label="Chip-to-Chip Interconnect", color="#0891b2"];
    DR1 -> DR2 [dir=both, label="Chip-to-Chip Interconnect", color="#0891b2"];
  }

  GlobalGraph -> MC -> Contract -> SC -> HR;
  HR -> DR0;
  HR -> DR1;
  HR -> DR2;
}
```

### 5.2 编译器与 Runtime 之间的核心契约：`ModelPackage` 与 `execution_plan.json`

Multi-chip Compiler 与 Single-chip Compiler 编译结束后，交给 Host Distributed Runtime 的不应该只是一堆散乱的 `.elf` 文件，而应该是一个自描述的 **ModelPackage**，核心是一个 **`execution_plan.json`** 契约文件：

```text
ModelPackage/
├── execution_plan.json      # 逻辑 Rank 拓扑、通信域、流水边、Buffer 需求与元数据
├── rank0/
│   ├── program.elf          # NPU 0 单芯片可执行程序
│   └── weights.bin          # 已切片且按硬件格式重排好的本地权重
├── rank1/
│   ├── program.elf
│   └── weights.bin
...
```

一个典型的契约示例设计如下（工程示意）：

```json
{
  "world_size": 4,
  "tensor_parallel_size": 2,
  "pipeline_parallel_size": 2,
  "ranks": [
    { "rank": 0, "pp": 0, "tp": 0, "smem_peak_kb": 1024 },
    { "rank": 1, "pp": 0, "tp": 1, "smem_peak_kb": 1024 },
    { "rank": 2, "pp": 1, "tp": 0, "smem_peak_kb": 1024 },
    { "rank": 3, "pp": 1, "tp": 1, "smem_peak_kb": 1024 }
  ],
  "collective_groups": [
    { "id": "tp_stage0", "type": "TP", "ranks": [0, 1] },
    { "id": "tp_stage1", "type": "TP", "ranks": [2, 3] }
  ],
  "pipeline_edges": [
    {
      "src_rank": 0,
      "dst_rank": 2,
      "tensor": "hidden_15",
      "shape": ["B", "S", 4096],
      "dtype": "bf16"
    },
    {
      "src_rank": 1,
      "dst_rank": 3,
      "tensor": "hidden_15",
      "shape": ["B", "S", 4096],
      "dtype": "bf16"
    }
  ]
}
```

**极其关键的工程解耦原则**：**`Logical Rank` 绝对不要写死等于 `Physical Chip ID`！**
编译器只负责定义“逻辑 Rank 0 和 Rank 1 需要高频做 AllReduce”；具体哪两颗物理芯片之间片间直连带宽最高、哪颗芯片温度正常或没发生故障，由 **Runtime 在加载阶段把逻辑 Rank 动态绑定到最佳物理芯片**（拓扑感知调度 Topology-aware Placement）。

### 5.3 进阶玩法：Runtime 性能反馈 + Distributed Planner + JIT 重编译闭环

因为编译器编前可能不知道线上真实的并发特征和片间拥塞情况，可以让 Runtime 保留一条**观测-反馈-重编译闭环**：

1. **Runtime Profiler**：持续采集真实执行时的算力耗时、通信带宽阻塞、显存/SMEM 占用；
2. **Distributed Planner**：当工作负载模式发生剧变（比如从短文本高并发变为超长文本低延迟）时，代价模型对比不同的并行方案（例如 8 卡下 `[TP=8, PP=1]` vs `[TP=4, PP=2]` vs `[TP=2, PP=4]`）；
3. **JIT Recompile & Safe Switching**：触发编译器重新拆分并下发新的 `ModelPackage`。

> **切换代价警示**：改变 TP/PP 配置需要**重新切分加载权重、迁移 KV Cache、重建通信域并付出 JIT 编译时间**。因此绝不能每吐一个 Token 就重拆一次，而只适合在**服务冷启动预热、阶段性负载切换或请求排空后的安全边界（Draining Boundary）**进行。

### 5.4 最重要接口决策：NPU 编译器如何同时兼顾“生态接入”与“数据流硬件红利”？

站在推理框架（vLLM / SGLang / 自研引擎）的视角，面对可重构数据流 NPU，切忌只做一条死路，而应该**同时提供两条互补的接入轨道**：

```graphviz
digraph DualTrackNPU {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  Infra [label="上层 LLM 推理框架 (vLLM / SGLang / 自研框架)\n负责请求调度、KV Cache、Model Executor 并行层", fillcolor="#f8fafc", color="#64748b"];

  subgraph cluster_op {
    label="轨道 A：算子级接入 (Kernel Library / CustomOp)";
    style="rounded"; color="#9333ea"; bgcolor="#f3e8ff";
    O1 [label="CustomOp / Attention Backend 接口", fillcolor="#ffffff", color="#9333ea"];
    O2 [label="Operator Compiler\n单独编译 GEMM / FlashAttn / MoE Kernel", fillcolor="#f3e8ff", color="#9333ea"];
    O1 -> O2;
  }

  subgraph cluster_sub {
    label="轨道 B：子图级接入 (Subgraph Engine，释放数据流极限)";
    style="rounded"; color="#2563eb"; bgcolor="#eff6ff";
    S1 [label="FX Graph / 连续局部子图 IR\n(例如整个 Transformer Block 或多算子链)", fillcolor="#ffffff", color="#2563eb"];
    S2 [label="Subgraph Compiler\nTCORE/SCORE 流水线 + SMEM 跨算子复用\n中间结果不落 DDR + AG/DMA 合并调度", fillcolor="#dbeafe", color="#2563eb"];
    S1 -> S2;
  }

  Hybrid [label="最佳工程混合态：连续子图 A→B→C→D→E\n[Engine AB (自动数据流)] → [手写极致 Kernel C] → [Engine DE (自动数据流)]", fillcolor="#dcfce7", color="#16a34a"];

  Infra -> O1 [label="标准生态快速接入"];
  Infra -> S1 [label="整块卸载获得片上数据流红利"];
  O2 -> Hybrid;
  S2 -> Hybrid;
}
```

- **轨道 A（算子级 Kernel Library）**：像 Triton 一样，提供 `gemm`、`rmsnorm`、`flash_attention` 等原子高性能算子。优点是能最快跑通 vLLM 生态接入；缺点是每个算子结束都要把结果写回片外 DDR，丢失数据流优势。
- **轨道 B（子图级 Subgraph Engine）**：让推理框架把连续的一整段局部计算子图（例如 `RMSNorm -> QKV Proj -> RoPE` 或整个非黑盒段）整块交给 NPU 图编译器。对于可重构数据流 NPU，**片上数据流连续性才是性能胜负手**——能让 TCORE 与 SCORE 形成直连流水线，让 SMEM 在多个算子间无缝复用、**中间张量零落盘片外 DDR**、并合并 AG 与 DMA 配置。
- **混合共存**：当遇到 `A -> B -> C -> D -> E` 中间夹着一个高度手写优化的 `Custom Kernel C`（例如定制 FlashAttention）时，允许图编译器自动将前后融合编译为 `Engine AB` 与 `Engine DE`，中间无缝衔接手写 `Kernel C`，兼顾生态灵活性与硬件极限性能！

---

## 六、全栈认知总览、推荐源码阅读路线与进阶思考题

### 6.1 AI 编译器 + 大模型推理 Infra 六层认知模型

最终，我们可以把整个大模型推理软硬件栈收束为一张清晰的六层全景图（注意：各层并非死板的单向严格上下级，而是存在跨层协同）：

| 架构层次                          | 核心职责                                                   | 业界代表技术 / 组件                                         |
| :-------------------------------- | :--------------------------------------------------------- | :---------------------------------------------------------- |
| **1. Serving Runtime**            | 请求排队、Continuous Batching、KV Cache 分页、Sampling     | vLLM Scheduler & KV Manager、SGLang RadixAttention          |
| **2. Distributed Model Executor** | 模型并行结构构造、Rank 管理、权重切片与通信协调            | vLLM Parallel Layers、TRT-LLM Builder、Shardy Partitioner   |
| **3. Graph Compiler**             | 局部图捕获、自动算子融合、Pattern Replacement 替换         | `torch.compile` (Dynamo + FX + Inductor)、MLIR Graph Passes |
| **4. Kernel Library**             | 人工设计的高难度极限算法实现                               | FlashAttention、FlashInfer、CUTLASS、Marlin                 |
| **5. Operator Compiler**          | 将 Kernel DSL 算法降低为硬件可执行的调度与指令流           | Triton、TileLang、自研 NPU 单芯片编译器                     |
| **6. Device / Host Runtime**      | 显存管理、异步 Stream/Event、Kernel 启动、CUDA Graph、NCCL | CUDA Runtime、NCCL、NPU Host + Bare-metal RISC-V Runtime    |

### 6.2 推荐源码阅读顺序（按架构认知效率排序）

如果你想从零建立对主流 LLM 推理系统的掌控力，强烈建议按照**“先看业务模型与并行拆分 $\to$ 再看算子接口抽象 $\to$ 最后看图编译与底层调度”**的顺序阅读 vLLM 源码，而不是一头扎进 Triton CodeGen 细节里：

1. [model_executor/models/llama.py](https://github.com/vllm-project/vllm/blob/main/vllm/model_executor/models/llama.py)：看清真实模型 `forward()` 是如何被手工组织优化的；
2. [model_executor/layers/linear.py](https://github.com/vllm-project/vllm/blob/main/vllm/model_executor/layers/linear.py)：看透 `ColumnParallelLinear` / `RowParallelLinear` 的权重切分与 AllReduce 触发点；
3. [model_executor/models/utils.py](https://github.com/vllm-project/vllm/blob/main/vllm/model_executor/models/utils.py)：看懂 `make_layers` 与 `get_pp_indices` 的 PP 构图逻辑；
4. [model_executor/layers/attention](https://github.com/vllm-project/vllm/tree/main/vllm/model_executor/layers/attention) 与 [v1/attention/backends](https://github.com/vllm-project/vllm/tree/main/vllm/v1/attention/backends)：理解 Operator 抽象如何对接不同的手写/Triton 后端；
5. [distributed](https://github.com/vllm-project/vllm/tree/main/vllm/distributed)：看多卡通信域初始化与自定义集合通信优化；
6. [compilation](https://github.com/vllm-project/vllm/tree/main/vllm/compilation) 及官方文档 [vLLM torch.compile Integration](https://docs.vllm.ai/en/latest/design/torch_compile/)、[vLLM Fusion Passes](https://docs.vllm.ai/en/latest/design/fusions/)：看图捕获与 Pattern Replacement 融合实现；
7. [v1/worker](https://github.com/vllm-project/vllm/tree/main/vllm/v1/worker) 与 [v1/core](https://github.com/vllm-project/vllm/tree/main/vllm/v1/core)：把 Model Runner、CUDA Graph、Scheduler 与 KV Cache 闭环串联起来。

---

### 6.3 进阶思考题（自检是否真正吃透）

1. **为什么在 Transformer 的一个标准 Decoder Layer 中，采用 `ColumnParallel -> RowParallel` 配对后，TP 通信次数能压低到每层仅 2 次 AllReduce？如果反过来先写 `RowParallel` 再写 `ColumnParallel` 会发生什么？**
   - _参考思路_：先 `RowParallel` 必须在中间立刻做 `AllReduce` 才能得到正确的非线性激活输入（否则 $f(A+B) \ne f(A) + f(B)$）；而末尾如果是 `ColumnParallel`，输出的又是分片张量，为了进下一层 `LayerNorm` 要么再 `AllGather` 要么破坏后续对齐，通信次数与显存协调都会恶化。
2. **某位工程师宣称“我们开启了 CUDA Graph，所以我们的 30 个小算子融合成了一个大 Kernel，HBM 访存减少了 30 倍”。这句话错在哪里？**
   - _参考思路_：混淆了 **CUDA Graph Capture/Replay** 与 **Kernel Fusion**。CUDA Graph 消除的是 CPU 端多次发射 Kernel 的调度延迟（Launch Overhead），但那 30 个 Kernel 依然按顺序逐个运行，每个 Kernel 结束后依然必须把中间张量写回 HBM 显存，下一个 Kernel 再从 HBM 读出来，访存量并没有减少。
3. **假设一个 8 卡系统跑着 MoE 模型，为什么专家放置策略（EP Placement）可以静态决定，但跨卡的通信负载却只有到了运行时才真正暴露？这给 NPU 编译器与 Runtime 协同提出了什么要求？**
   - _参考思路_：专家权重归哪张卡在初始化时是静态固定的，但每个请求里成千上万个 Token 会经过门控网络（Router）算出动态分数，造成不同专家收到的 Token 数目剧烈波动。编译器生成的分组矩阵乘和通信 Buffer 必须支持动态 Shape 或容量上限保护（Capacity Factor），Runtime 则负责动态组装 Dispatch/Combine 索引表和负载均衡监控。
4. **对于自研数据流 NPU，如果既想快速跑起 vLLM 的海量现成模型，又不想因为算子级接口频繁写回 DDR 而丢掉片上数据流红利，最务实的演进路线是什么？**
   - _参考思路_：先通过**轨道 A（CustomOp / Attention & Linear Backend）**跑通端到端正确性与生态兼容性；随后在 `torch.compile` FX 图层或局部子图层切入**轨道 B（Subgraph Engine）**，把相邻的 Norm / Linear / Act / RoPE 等非黑盒算子整段卸载给数据流图编译器，实现 SMEM 片上复用、中间张量不落 DDR，并与不可透明拆解的手写重型 Kernel 共存。
