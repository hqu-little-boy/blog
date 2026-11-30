---
author: hqu-little-boy
pubDatetime: 2026-11-30T16:26:00Z
title: MLIR 算子融合与相位排序完全指南：从 E-Graph、DP 规划到 LLVM TrailingObjects 零拷贝优化
featured: false
draft: false
tags:
  - MLIR
  - LLVM
  - 编译原理
  - 算子融合
  - Phase Ordering
  - E-Graph
  - C++
  - 教程
description: 面向初学者的 MLIR 算子融合与编译优化系统教程。从零剖析为什么贪心重写会陷入局部最优（相位排序问题 / Phase Ordering Problem），系统拆解解决全局最优融合的四大架构方案（E-Graph 等价饱和、分析与改写分离 DP/ILP 规划、IR Clone + 束搜索、Pass 分层与 Benefit 调度）；并深入 LLVM/MLIR 底层内存基础设施，手把手讲透 llvm::TrailingObjects 尾随对象、MLIR Operation 前置+尾随一体布局、BumpPtrAllocator、StorageUniquer、侵入式链表 ilist、代理图（Proxy DAG）与增量回滚（Undo Log）如何将海量融合搜索的成本压到极致。
---

> **导读**：在编写 AI 编译器（如基于 MLIR 的张量编译器）时，初学者常常会遇到两个令人头疼的“灵魂拷问”：
>
> 1. **为什么我写好了融合规则，编译器却只融合了“差的那一半”？** —— 当算子 `A -> B -> C` 既可以先把 `A+B` 融掉，也可以把 `B+C` 甚至 `A+B+C` 融成一体时，MLIR 默认的重写引擎只要抓到 `A+B` 就立刻原地改写，把原本的 `B` 销毁了，结果后续更赚的 `B+C` 再也匹配不到。这就是编译器经典的**相位排序问题（Phase Ordering Problem）**。
> 2. **如果我想递归枚举各种融合组合，如何避免“克隆 IR 克隆到内存爆炸、慢到怀疑人生”？** —— 这就需要理解 LLVM 与 MLIR 底层最核心的零开销基础设施：**`llvm::TrailingObjects`（尾随对象机制）**、**线性内存池（`BumpPtrAllocator`）**，以及上层搜索中的**紧凑代理图（Proxy DAG）**与**事务型增量回滚（Undo Log）**。
>
> 本文将把这两大主题彻底打通，**对每一个首次出现的专业术语都提供通俗解释**，并配备 **12 张 Graphviz 与 Mermaid 可视化图表**（支持缩放、拖拽与源码查看），带你从“算子融合的调度困境”一路贯通到“LLVM 底层内存与高性能搜索架构”。

---

## 目录（Table of contents）

---

## 零、初学者前置核心名词速查表

如果你刚接触 LLVM 或 MLIR 编译器开发，可以先花 1 分钟浏览下面这张速查表。正文中每个术语第一次出场时，我们还会结合具体案例再详细拆解：

| 术语 / 缩写                 | 英文全称                     | 一句话通俗解释                                                                                    |
| :-------------------------- | :--------------------------- | :------------------------------------------------------------------------------------------------ |
| **IR**                      | Intermediate Representation  | **中间表示**：编译器在源码和机器码之间用来思考、分析和优化的“通用草稿纸”。                        |
| **Op（算子）**              | Operation                    | MLIR 中最基本的功能单元，既可以表示高层的 `MatMul`（矩阵乘），也可以表示底层的加法指令。          |
| **Dialect（方言）**         | Dialect                      | MLIR 用来给不同抽象层级的算子和类型分组的“命名空间/语言模块”（如 `linalg`、`tosa`、`scf`）。      |
| **Pass（编译遍）**          | Pass                         | 编译器流水线上的“一道加工工序”，比如“死代码消除 Pass”、“算子融合 Pass”。                          |
| **Pattern（重写模式）**     | RewritePattern               | 一条“如果看到形态 X，就把它改写成形态 Y”的局部替换规则。                                          |
| **算子融合**                | Operator Fusion              | 把相邻的多个小算子合并成一个大内核（Kernel），减少中间结果反复读写内存的开销。                    |
| **相位排序问题**            | Phase Ordering Problem       | 不同优化规则的执行顺序会互相干扰，先做了局部小优化，可能永久堵死全局更优的大优化。                |
| **破坏性贪心重写**          | Destructive Greedy Rewriting | 见到一条能用的规则就立刻原地覆盖旧代码，不留备份、不回头看，因此极易陷入局部最优。                |
| **E-Graph / 等价类**        | Equivalence Graph / E-Class  | 一种“既保留旧写法、又把新写法塞进同一个等价集合里”的图结构，专门用来破解相位排序。                |
| **Cost Model（代价模型）**  | Cost Model                   | 编译器用来给不同写法打分的“估算尺”（估算访存字节数、计算周期、寄存器压力等）。                    |
| **DAG**                     | Directed Acyclic Graph       | **有向无环图**：箭头只往前指、不绕回形成环的依赖图，是表达张量计算依赖的标准结构。                |
| **Lowering（降级）**        | Lowering                     | 把高层抽象（如矩阵乘法）一步步翻译拆解成底层循环、向量指令或硬件汇编的过程。                      |
| **`llvm::TrailingObjects`** | Trailing Objects             | LLVM 的底层内存黑科技：把主对象和多个变长数组紧挨着塞进同一块连续内存，一次分配、零额外指针跳转。 |
| **Cache Miss**              | Cache Miss（缓存未命中）     | CPU 找数据时在高速缓存（L1/L2）里没找到，被迫去慢速主存里捞，导致程序大幅卡顿。                   |
| **`BumpPtrAllocator`**      | Bump Pointer Allocator       | **指针碰撞分配器（线性内存池）**：申请内存只需把游标指针往后推一格，结束时整块释放，几乎零开销。  |
| **Proxy DAG（代理图）**     | Proxy Directed Acyclic Graph | 从庞大 IR 里抽出来的极轻量“整数骨架图”，专门用来高速跑搜索算法，避免频繁复制重型 IR。             |

下面是全文的知识脉络全景图：

```mermaid
flowchart TD
    Start["核心难题：MLIR 算子融合如何求全局最优且开销极低？"] --> P1["第一部分：相位排序困境<br/>为什么 GreedyPatternRewriteDriver 会错过最优融合？"]
    P1 --> P2["第二部分：全局探索四大架构<br/>E-Graph / DP 规划 / Clone 搜索 / 分层调度"]
    P2 --> P3["第三部分：LLVM 底层内存基石<br/>TrailingObjects 与 MLIR Operation 前置+尾随布局"]
    P3 --> P4["第四部分：海量 Fuse 计算廉价化<br/>BumpPtrAllocator + ilist + Proxy DAG + Undo Log"]
    P4 --> P5["第五部分：工程落地蓝图<br/>零 Clone Fusion 搜索器设计与选型指南"]

    style Start fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style P1 fill:#fef2f2,stroke:#dc2626
    style P2 fill:#f0fdf4,stroke:#16a34a
    style P3 fill:#fefce8,stroke:#ca8a04
    style P4 fill:#f3e8ff,stroke:#9333ea
    style P5 fill:#ecfeff,stroke:#0891b2
```

---

## 一、为什么“局部最优融合”会毁掉“全局最优”？

### 1.1 先搞懂几个基础概念：IR、Op、Pattern 与算子融合

在深度学习编译器里，模型（比如 PyTorch 导出的计算图）会先被翻译成 **IR（Intermediate Representation，中间表示）**。**MLIR（Multi-Level Intermediate Representation）** 是 LLVM 社区推出的一套多层级 IR 框架。在 MLIR 里：

- 每一条计算指令都叫一个 **Op（Operation，算子）**，比如矩阵乘法 `MatMul`、加偏置 `BiasAdd`、激活函数 `ReLU` 或 `GeLU`。
- 为了避免计算 `MatMul` 后把巨大的中间结果写回主内存（DRAM/HBM），再让 `BiasAdd` 和 `ReLU` 重新从内存里读出来，编译器会执行 **Operator Fusion（算子融合）**：把几个相邻 Op 合并成一个更大的融合算子，让中间数据全程呆在极快的片上缓存或寄存器里。
- 在 MLIR 中，实现变形的常见方式是编写 **Pattern（`RewritePattern`，重写模式）**——它本质上是一句“匹配条件 + 改写动作”的规则，例如：“如果你看到了 `OpA` 连着 `OpB`，就用 `FusedAB` 替换掉它们”。

### 1.2 真实冲突案例：`A -> B -> C` 的“早婚陷阱”

假设我们有一段连着执行的计算链 `A -> B -> C`（例如：`A = MatMul`，`B = Add(Bias)`，`C = GeLU`），并且编译器里注册了两条都很合理的融合规则：

- **规则 1（局部融合）**：看到 `A -> B` 时，把它们融合成 `FusedAB`（收益 +3）。
- **规则 2（更大收益的融合）**：看到 `B -> C` 时，先合成 `FusedBC`（收益 +2），而只有保留 `B` 原始结构或存在 `FusedBC` 时，后续才能继续触发 `A + FusedBC -> FusedABC`（总收益 +10）！或者硬件只提供 `Fused(B, C)` 的专用指令，而不支持 `Fused(FusedAB, C)`。

现在看看 MLIR 默认的重写驱动引擎 **`GreedyPatternRewriteDriver`** 会怎么处理这段代码：

```graphviz
digraph PhaseOrderingTrap {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_orig {
    label="1. 初始计算图 (原图信息完整)";
    style="rounded,dashed";
    color="#64748b";
    A1 [label="Op A\n(MatMul)", fillcolor="#eff6ff", color="#2563eb"];
    B1 [label="Op B\n(BiasAdd)", fillcolor="#eff6ff", color="#2563eb"];
    C1 [label="Op C\n(GeLU)", fillcolor="#eff6ff", color="#2563eb"];
    A1 -> B1 -> C1;
  }

  subgraph cluster_greedy {
    label="2. 贪心路径：先匹配了 Pattern(A, B) -> 原地擦除 A 和 B";
    style="rounded,filled";
    fillcolor="#fef2f2";
    color="#dc2626";
    FAB [label="FusedAB\n(+3 收益)", fillcolor="#fee2e2", color="#dc2626"];
    C2 [label="Op C\n(GeLU)", fillcolor="#eff6ff", color="#2563eb"];
    FAB -> C2 [label=" B 已丢失\n无法匹配 (B, C)!", color="#dc2626", fontcolor="#b91c1c"];
  }

  subgraph cluster_opt {
    label="3. 全局最优路径：先保留/融合 (B, C) -> 达成大融合";
    style="rounded,filled";
    fillcolor="#f0fdf4";
    color="#16a34a";
    FABC [label="FusedABC\n(+10 全局最优!)", fillcolor="#dcfce7", color="#16a34a"];
  }

  C1 -> FAB [label=" Greedy 默认先改写", style=dashed, color="#dc2626"];
  C1 -> FABC [label=" 理想全局视角", style=dashed, color="#16a34a"];
}
```

### 1.3 根本病因：破坏性贪心重写（Destructive Greedy Rewriting）

为什么 `GreedyPatternRewriteDriver` 无法递归反悔并尝试另一条路？核心原因在于它是**破坏性（Destructive）**且**贪心（Greedy）**的：

1. **原地擦除，不可逆转**：`PatternRewriter` 一旦匹配成功并调用 `rewriter.replaceOp(...)` 或 `eraseOp(...)`，旧的 `Op A` 和 `Op B` 就从当前 IR 中被**物理销毁**了。
2. **信息丢失，无法回溯**：当旧结构消失后，重写引擎手里只剩下 `FusedAB -> C`。它既不知道历史上曾经存在过 `A -> B -> C`，也没有任何机制能“撤销刚才那一步，改试 `B + C`”。

下面这张流程图展示了贪心引擎是如何一步步把自己锁死在局部最优里的：

```mermaid
flowchart TD
    S["当前 IR 状态: A -> B -> C"] --> M{"Worklist 扫描可匹配 Pattern"}
    M -->|"先抓到局部规则: Fuse(A, B)"| R["执行破坏性改写: 删除 A, B 并生成 FusedAB"]
    R --> N["新 IR 状态: FusedAB -> C"]
    N --> Check{"还能匹配 Fuse(B, C) 或 Fuse(A, B, C) 吗?"}
    Check -->|"不能! Op B 已被销毁"| Dead["停机: 被锁死在局部最优 (+3)"]

    style S fill:#eff6ff,stroke:#2563eb
    style R fill:#fef2f2,stroke:#dc2626
    style Dead fill:#fee2e2,stroke:#b91c1c,stroke-width:2px
```

在编译原理中，这种“**先执行哪个优化（或哪个 Pattern），会导致后续另一批优化彻底失效，从而使最终结果强烈依赖执行顺序**”的现象，就叫做**相位排序问题（Phase Ordering Problem）**。

---

## 二、跳出贪心陷阱：MLIR 全局最优探索的四大架构方案

要实现**非贪心、可递归探索全局最优**的重写与融合，在 MLIR 生态与现代编译器工程中，主要有以下 4 种成熟架构方案。先看一张总览对比表：

| 方案                                   | 核心思路                                                        | 能否彻底解决 Phase Ordering | 工程复杂度 | 适用场景                                             |
| :------------------------------------- | :-------------------------------------------------------------- | :-------------------------- | :--------- | :--------------------------------------------------- |
| **1. E-Graph / 等价饱和**              | 非破坏性重写，同时保留所有等价形态，最后按 Cost 提取            | **能**（理论最完备）        | 中高       | 代数化简、多路局部 Fuse、指令选择、子图等价变换      |
| **2. 分析与改写分离（DP / ILP 规划）** | 只读遍历 IR，先用 DP/图划分算出全局最优 Fuse 方案，再一次性改写 | **能**（针对 Fusion 边界）  | 中         | Tensor / Linalg 算子融合（IREE、XLA 等工业主流方案） |
| **3. IR Clone + 分支搜索**             | 克隆 Region/Func，递归尝试不同 Pattern 组合，剪枝并评估代价     | **能**（受限于搜索空间）    | 低中       | 局部热点子图、Transform Dialect 调度搜索             |
| **4. 分层 Pass + Benefit 调度**        | 拆解 Pass 顺序，高收益大 Pattern 优先，低收益通用 Fuse 垫底     | **不能**（仅缓解）          | 低         | 规则较少、冲突模式可枚举的轻量级编译器               |

如果你在为自己的编译器做技术选型，可以先参考下面这棵决策树：

```mermaid
flowchart TD
    Q1{"你的核心痛点是什么？"} -->|"代数等价变换 / 局部子图多种拆合方式 / 指令选择"| A1["方案 1：E-Graph 等价饱和<br/>(egg / egglog / eqsat Dialect)"]
    Q1 -->|"大规模 Tensor 计算图算子融合<br/>(决定谁和谁合在一个 Kernel)"| A2["方案 2：分析与改写分离<br/>(Proxy DAG + DP / ILP 规划)"]
    Q1 -->|"循环分块 Tiling + 向量化 + 融合联合调优<br/>且子图规模不大"| A3["方案 3：分支搜索<br/>(Transform Dialect + Beam Search / MCTS)"]
    Q1 -->|"工期紧、规则少、冲突路径清晰可控"| A4["方案 4：Greedy 内分层缓解<br/>(Pass Staging + PatternBenefit)"]

    style A1 fill:#eff6ff,stroke:#2563eb
    style A2 fill:#f0fdf4,stroke:#16a34a
    style A3 fill:#fefce8,stroke:#ca8a04
    style A4 fill:#fff7ed,stroke:#ea580c
```

下面我们逐一拆解这 4 种方案的底层原理与 MLIR 落地姿势。

---

### 2.1 方案一：E-Graph 与等价饱和（Equality Saturation）——最彻底的递归探索

如果你想让 Pattern 真正地**递归展开所有可能组合，并且绝不因为提前 Fuse 而破坏其他融合机会**，最经典、最优雅的数据结构就是 **E-Graph（Equivalence Graph，等价图）**。

#### 初学者先懂三个核心词

1. **E-Node（等价节点）**：代表具体的某个运算，比如 `Add`、`MatMul` 或 `FusedAB`。但它的输入不是指向某个死板的节点，而是指向一个**等价类**。
2. **E-Class（等价类）**：用虚线框表示的一个“集合容器”。框里面装着的所有 E-Node，在数学语义上**计算结果完全等价**（例如 `x * 2` 和 `x << 1` 住在同一个 E-Class 里）。
3. **饱和（Saturation）与提取（Extraction）**：
   - **饱和**：不断把规则往图里套。每当匹配到一个新形态，**不删旧的**，而是把新生成的 E-Node **直接追加放进同一个 E-Class**！如果发现两个原本分开的等价类其实相等，就借助 **Congruence Closure（同余闭包，一种自动传递合并等价性的图算法）** 把它们合并。直到再也没有新节点或新合并产生，图就“饱和”了。
   - **提取**：图饱和后，它同时压缩存储了指数级数量的等价程序。此时结合硬件 **Cost Model（代价模型，估算耗时/访存量）**，在 E-Graph 上跑一遍**自底向上动态规划（DP）**或**整数线性规划（ILP）**，从每个等价类里挑出总代价最低的那一个代表节点，还原回最终的 MLIR。

用刚才的 `A -> B -> C` 来看看 E-Graph 是如何完美化解冲突的：

```graphviz
digraph EGraphExample {
  rankdir=TB;
  compound=true;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_e0 {
    label="E-Class 0 (输入源)";
    style="dashed,rounded,filled";
    fillcolor="#f8fafc";
    color="#64748b";
    A_node [label="E-Node: Op A\n(MatMul, cost=5)", fillcolor="#eff6ff", color="#2563eb"];
  }

  subgraph cluster_e1 {
    label="E-Class 1 (包含 A->B 的所有等价形态!)";
    style="dashed,rounded,filled";
    fillcolor="#fefce8";
    color="#ca8a04";
    B_node [label="E-Node: Op B\n(BiasAdd, cost=2)", fillcolor="#fef9c3", color="#ca8a04"];
    FAB_node [label="E-Node: FusedAB\n(非破坏性加入! cost=4)", fillcolor="#fee2e2", color="#dc2626"];
  }

  subgraph cluster_e2 {
    label="E-Class 2 (最终输出等价类)";
    style="dashed,rounded,filled";
    fillcolor="#f0fdf4";
    color="#16a34a";
    C_node [label="E-Node: Op C\n(GeLU, cost=3)", fillcolor="#dcfce7", color="#16a34a"];
    FBC_node [label="E-Node: Fused(A, FusedBC)\n(未删 B 故仍可匹配! cost=3)", fillcolor="#bbf7d0", color="#15803d", penwidth=2];
  }

  B_node -> A_node [label=" 依赖 E-Class 0"];
  C_node -> B_node [label=" 依赖 E-Class 1", lhead=cluster_e1];
  FBC_node -> A_node [label=" 直接引用 E-Class 0", color="#15803d"];
}
```

> [!TIP] 看懂这张图的关键
> 当规则把 `A + B` 融合成 `FusedAB` 时，**`Op B` 并没有被删掉**，它依然稳稳地躺在 `E-Class 1` 里！因此，`Op C` 的规则依然能透过 `E-Class 1` 看到原始的 `Op B`，顺利展开 `Fused(A, FusedBC)` 放进 `E-Class 2`。最后提取器一算总账：选 `Fused(A, FusedBC)` 代价最低，直接胜出！

#### MLIR 中的两条工程落地路径

1. **桥接外部专精引擎（适合快速验证与重型代数搜索）**：
   把需要优化的 MLIR 子图导出成 S-表达式，交给 Rust 生态成熟的 E-Graph 引擎 **`egg`** 或 **`egglog`** 完成等价饱和与提取，再翻译回 MLIR。社区代表项目有 **DialEgg**、**SEER**。
2. **原生 SSA 内嵌（`eqsat` Dialect 思路）**：
   先补充两个术语：**SSA（Static Single Assignment，静态单赋值，每个变量只被赋值一次）**、**Graph Region（图区域，MLIR 允许内部算子互相环状引用的特殊代码块）**、**CSE（公共子表达式消除）**、**PDL（Pattern Descriptor Language，MLIR 用来声明式描述重写规则的方言）**。
   `eqsat` 方案直接利用 MLIR 原生支持的 Graph Region，设计 `eqsat.egraph` 容器和 `eqsat.eclass` 算子，把“等价类”直接嵌入到 MLIR 的 SSA IR 里。这样连外部转换层都省了，可以直接复用 MLIR 现成的 CSE（天然充当 Hash-Consing 去重）和 PDL 模式匹配引擎来完成等价饱和！

---

### 2.2 方案二：分析与改写分离（DP / ILP 规划）——工业界张量算子融合的主流

#### 为什么不能把整张深度学习大模型丢进 E-Graph？

如果一张神经网络计算图有几千个 `linalg` / `stablehlo` / `tosa` 张量算子（`linalg` 是 MLIR 线性代数方言，`stablehlo` / `tosa` 是常见的高层神经网络算子方言），算子融合的组合数是天文数字。直接把整张图丢进 E-Graph，往往会触发**状态空间爆炸**。

因此，工业界主力编译器（如 Google 的 **IREE**、**XLA**）采取了一套非常务实的哲学：**绝对不让 `PatternRewriter` 自己做融合决策！** 而是把过程拆成完全独立的两阶段：

```mermaid
flowchart LR
    IR1["原始 MLIR 计算图<br/>(linalg / stablehlo / tosa)"] --> S1["阶段一：只读规划 (Planning)<br/>不修改任何 IR!"]
    subgraph S1_Detail["规划阶段内部流程"]
        direction TB
        D1["1. 提取轻量算子依赖 DAG"] --> D2["2. 运行记忆化递归 DP / DAG Covering / ILP"]
        D2 --> D3["3. 评估融合 vs 单独执行 vs 重计算代价"]
        D3 --> D4["4. 产出全局 Fusion Plan (分组方案)"]
    end
    S1 --> S1_Detail --> S2["阶段二：确定性改写 (Materialization)<br/>按 Plan 一次性融合边界内算子"]
    S2 --> IR2["最终融合后 MLIR<br/>(生成清晰 Dispatch Region)"]

    style S1 fill:#eff6ff,stroke:#2563eb
    style S2 fill:#f0fdf4,stroke:#16a34a
```

#### 两阶段核心拆解

1. **只读规划阶段（Planning / Cost-based DP）**：
   - **完全只读，不修改 MLIR**。先扫一遍计算图，提取一个极轻量的算子依赖 **DAG（有向无环图）**。
   - 在这张 DAG 上运行**带记忆化的递归动态规划（DP）**、**DAG Covering（图覆盖算法）**或 **ILP（整数线性规划）求解器**。对每个节点评估多种选择：
     - 单独作为一个 Kernel 执行；
     - 与上游 **Producer（生产者，产出数据的算子）** 融合；
     - 与下游 **Consumer（消费者，使用数据的算子）** 融合；
     - 或者做 **算子切分 / 重计算（Rematerialization）**——即宁可把某个极廉价的算子算两遍，也不要把它存回主内存再读出来。
   - 最终算出每个 Op 最优的归属编号（即 **Fusion Group** 或 **Dispatch Region，调度分发区**）。
2. **确定性改写阶段（Materialization，物化）**：
   - 拿着算好的全局 Fusion Plan，运行一个**确定性 Pass**（或者直接驱动 `linalg::fuseElementwiseOps` 等转换工具），按既定分组一次性把同组算子缝合起来。

> [!IMPORTANT] 工业界黄金法则
> **Pattern 只负责“合法且准确地变形”（How to fuse），全局最优决策交给专门的 Analysis / Planner（What & Whom to fuse）。** 把“执行者”和“决策者”解耦，是解决大规模算子融合相位排序最稳健的工程原则。

---

### 2.3 方案三：IR Clone + 分支搜索（Beam Search / MCTS）——中小规模子图与 Transform Dialect

如果你的候选 Pattern 数量有限，或者正处于循环优化层——例如在 `scf`（结构化控制流方言）或 `linalg` 上结合 MLIR 的 **Transform Dialect**（一种专门用“元程序”去精确指挥底层做 **Tiling 循环分块**、**Vectorize 向量化** 和 **Fusion** 的方言）做联合调优，这时因为融合和循环分块强耦合，静态 DP 公式很难算准代价。你可以直接做**状态空间分支搜索**：

```graphviz
digraph BeamSearchTree {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  Root [label="初始子图 IR\n(Hash: H0)", fillcolor="#eff6ff", color="#2563eb"];

  S1A [label="分支 1: Fuse(A,B)\nCost=7 | Hash: H1", fillcolor="#f0fdf4", color="#16a34a"];
  S1B [label="分支 2: Fuse(B,C)\nCost=5 | Hash: H2", fillcolor="#dcfce7", color="#15803d", penwidth=2];
  S1C [label="分支 3: Tile(A)\nCost=12 | Hash: H3\n[Beam K=2 剪枝淘汰]", fillcolor="#f1f5f9", color="#94a3b8", style="dashed,rounded,filled"];

  S2A [label="Fuse(A,B)+C\nCost=6 | Hash: H4", fillcolor="#f0fdf4", color="#16a34a"];
  S2B [label="Fuse(A, FusedBC)\nCost=3 | Hash: H5 (全局最优!)", fillcolor="#bbf7d0", color="#15803d", penwidth=2];
  S2Dup [label="另一顺序到达相同 IR\nHash: H4 (哈希去重跳过!)", fillcolor="#fefce8", color="#ca8a04", style="dotted,rounded,filled"];

  Root -> S1A [label=" Clone+P1"];
  Root -> S1B [label=" Clone+P2"];
  Root -> S1C [label=" Clone+P3"];

  S1A -> S2A [label=" Clone+P4"];
  S1A -> S2Dup [label=" 路径重叠"];
  S1B -> S2B [label=" Clone+P5"];
}
```

#### 三大实现支柱

1. **状态隔离**：在递归分支前，调用 `Operation::clone()`（克隆目标 `func.func` 或包含该子图的 **Region 区域**），或在独立的 `MLIRContext` 沙箱中执行改写，确保不同分支互不污染。
2. **递归展开与两级剪枝**：
   - 在当前 IR 状态上收集**所有**可匹配的候选 Pattern（不要只应用第一个就返回），逐个分支克隆并递归下去。
   - **Beam Search（束搜索）**：每一层只保留 Cost Model 评分排名前 $K$ 个的候选 IR，直接砍掉劣质分支（如果希望带随机探索与长期回报评估，也可以用 **MCTS，蒙特卡洛树搜索**）。
   - **IR 结构哈希去重（Memoization，记忆化）**：不同改写顺序常常会走到一模一样的 IR。给子图算一个结构哈希，遇到见过的状态直接剪枝。
3. **叶子评估**：到达搜索深度或无规则可配时，通过静态 Cost Model 打分，甚至直接下沉编译并在真实硬件上做 **Profiling（性能实测）**，回溯保留最优分支。

---

### 2.4 方案四：必须留在 Greedy Driver 内的工程缓解手段

如果项目周期非常紧张，暂时不允许引入 E-Graph 或独立 Planner，仍然必须依赖 `GreedyPatternRewriteDriver`，你可以通过以下三条工程规范把局部最优风险压到最低：

1. **Pass 显式分层（Pass Staging）**：
   **千万不要把所有 Fusion Pattern 一股脑全塞进同一个 `RewritePatternSet`！** 必须按“收益与结构复杂度从高到低”拆成多个独立的 Pass 依次执行：

```mermaid
flowchart LR
    P1["Pass 1: 高收益宏融合<br/>MatMul+Bias+Gelu / FlashAttention / Conv+BN+ReLU"] --> P2["Pass 2: 通用逐元素与生产者-消费者融合<br/>Elementwise / Producer-Consumer Fusion"]
    P2 --> P3["Pass 3: 细粒度规范化<br/>Canonicalization & 代数化简"]
    P3 --> P4["Pass 4: 最终降级<br/>Lowering 到循环/向量/LLVM"]

    style P1 fill:#dcfce7,stroke:#16a34a,stroke-width:2px
    style P2 fill:#eff6ff,stroke:#2563eb
    style P3 fill:#fefce8,stroke:#ca8a04
    style P4 fill:#f3e8ff,stroke:#9333ea
```

2. **调控 `PatternBenefit` 与遍历方向**：
   - **Canonicalization（规范化）**：把等价但凌乱的写法统一成唯一标准形式（比如把 `x + 0` 化简为 `x`）。
   - 对覆盖范围更大的复合 Pattern，在 `RewritePattern` 构造函数中传入更高的 **`PatternBenefit`（模式收益权重）**，让贪心引擎优先挑“大块头”匹配。
   - 合理配置 `GreedyRewriteConfig::useTopDownTraversal`：默认的 **Bottom-Up（自底向上）** 遍历在存在匹配歧义的 Pattern 集合中，往往更容易先抓到包裹范围更大的子图模式（反之，某些前向传播折叠更适合 Top-Down）。
3. **避免过早 Lowering（降级）**：
   只要还处于高层方言（如 `linalg` / `tosa`），就**绝对不要提前把带高层语义的算子拆碎成底层循环或标量指令**。一旦 `MatMul` 被拆成三层 `scf.for` 循环，原有的矩阵结构语义就丢失了，后续所有依赖矩阵模式的宏融合都将失效。

---

## 三、底层基石揭秘：为什么递归搜索一跑就慢？——`llvm::TrailingObjects` 深度解析

搞定了“如何搜索全局最优”，立刻会迎来第二个致命的工程问题：**性能**。

不管你用 E-Graph、分支搜索还是依赖分析，编译器每秒都要创建、遍历、比对成千上万个算子节点。很多人随口说的“LLVM 那个叫 _training object_ 的核心机制”，其实准确名字叫做 **`llvm::TrailingObjects`（尾随对象机制）**。它是 LLVM、Clang 和 MLIR 把海量 IR 节点的内存占用和 **Cache Miss（CPU 缓存未命中）** 压到极致的底层王牌。

### 3.1 先看传统写法的痛点：指针追逐与 Cache Miss

假设我们要在 C++ 里表示一个典型的算子节点 `Op`，它有几个固定字段，外加几个**长度不固定**的数组：操作数列表（`Operands`）、属性列表（`Attributes`）、后继基本块等。

初学者最自然的写法是用 `std::vector`：

```cpp
// 传统直观但低效的写法
struct NaiveOp {
  OpMetadata meta;
  std::vector<Operand> operands;   // 堆分配 1
  std::vector<Attribute> attrs;    // 堆分配 2
  std::vector<Region*> regions;    // 堆分配 3
};
```

这在工程上会引发灾难性的开销：

- **频繁系统分配**：每建一个算子，就要触发 **4 次独立的 `malloc`**（对象本身 1 次 + 3 个 `vector` 的内部数组各 1 次），每次 `std::vector` 对象本身还白占 24 字节控制头。
- **Pointer Chasing（指针追逐）与 Cache Miss**：现代 CPU 从内存读数据不是 1 字节 1 字节读的，而是一次拉回一整条 **Cache Line（缓存行，通常 64 字节）**。如果这 4 块内存东一块西一块地散落在堆里，CPU 访问完 `Op` 本体再读 `operands` 时，缓存里根本没有，只能停下来去主存重新拉一条新 Cache Line——这就是极其昂贵的 **Cache Miss**！

### 3.2 `llvm::TrailingObjects` 的核心思想：单次连续内存布局

`llvm::TrailingObjects` 的思路非常干脆：**把主对象和它后面跟着的所有变长数组，全部紧挨着塞进同一块连续堆内存里！**

对比两者的内存图，差距一目了然：

```graphviz
digraph TrailingVsVector {
  rankdir=LR;
  node [shape=record, fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  subgraph cluster_naive {
    label="传统 std::vector 写法：多次 malloc + 指针跳转 (易 Cache Miss)";
    style="rounded,filled";
    fillcolor="#fef2f2";
    color="#dc2626";

    N_Obj [label="{NaiveOp (堆块 1)|meta|vec_ops (ptr, size, cap)|vec_attrs (ptr, size, cap)}", fillcolor="#fee2e2", color="#dc2626"];
    N_Ops [label="{堆块 2 (随机地址)|Operand 0|Operand 1|...}", fillcolor="#ffffff", color="#ef4444"];
    N_Attrs [label="{堆块 3 (另一处随机地址)|Attr 0|Attr 1}", fillcolor="#ffffff", color="#ef4444"];

    N_Obj -> N_Ops [label=" 指针跳转 1"];
    N_Obj -> N_Attrs [label=" 指针跳转 2"];
  }

  subgraph cluster_trailing {
    label="llvm::TrailingObjects：单次分配 + 连续紧邻 (大概率命中同一 L1 Cache Line)";
    style="rounded,filled";
    fillcolor="#f0fdf4";
    color="#16a34a";

    T_Mem [label="{单块连续内存 (仅 1 次分配!)|MyFusionOp 本体\n(numOperands, numAttrs)|[对齐填充 Padding]|Operand 0 | Operand 1 | ...|[对齐填充 Padding]|Attr 0 | Attr 1}", fillcolor="#dcfce7", color="#16a34a"];
  }
}
```

### 3.3 四大核心 C++ 实现机制拆解

在 C 里老派程序员可能会写长度为 `0` 或 `1` 的柔性数组（Flexible Array Member），但 C++ 对象有构造函数、虚表和严格的**内存对齐（Alignment）**要求，而且如果有**多个**紧挨着的变长数组，后面的数组位置全依赖前面的动态长度。`llvm::TrailingObjects` 用现代 C++ 模板技巧完美解决了这些问题：

1. **CRTP + 变参模板声明布局**
   先解释一个 C++ 术语：**CRTP（Curiously Recurring Template Pattern，奇异递归模板模式）**，就是“子类把自己作为模板参数传给父类”（如 `class Child : public Base<Child>`），让父类在**编译期**就能知道子类的类型信息，完全不需要虚函数表的运行时开销。
   主类私有继承 `llvm::TrailingObjects<BaseTy, TrailingT1, TrailingT2, ...>`，把所有尾随数组的类型按顺序注册进变参模板列表里。
2. **编译期对齐检查与总字节数计算**
   不同类型对地址对齐要求不同（比如 8 字节指针要求地址是 8 的倍数）。`TrailingObjects` 内部在编译期递归计算每一段尾随数组所需的 **`alignof` 对齐填充（Padding）** 和总字节长度，并通过 `static_assert` 强制要求主类的对齐度不能低于任何尾随类型（防止整体首地址对齐不够）。外部只要调用 `totalSizeToAlloc<T1, T2>(n1, n2)`，就能精准拿到总字节数。
3. **一次分配 + Placement New 就地构造**
   先解释 **Placement New（定位 new）**：普通 `new` 会“向系统申请内存 + 调用构造函数”，而 `new (mem) MyClass(...)` 只做后半步——直接在你已经提前申请好、指定的 `mem` 地址上原地构造对象！
   工厂函数只需调用一次分配器拿到整块内存，首地址用 Placement New 构造主对象，再用 `getTrailingObjects<T>()` 拿到各段尾部区域的精确指针，通过 `std::uninitialized_copy` 等原地构造元素。
4. **零指针开销的 $O(1)$ 偏移寻址**
   注意：主对象里**一个指向尾随数组的指针都不存**！子类只需实现 `numTrailingObjects(OverloadToken<T>)` 告诉父类前一段数组有几个元素；访问第 $k$ 段数组时，直接从 `this` 指针出发，做编译期展开的指针加法，就能 $O(1)$ 定位到准确位置。

来看一段完整、直观的 C++ 实现骨架：

```cpp
#include "llvm/Support/TrailingObjects.h"
#include "llvm/Support/Allocator.h"
#include "llvm/ADT/ArrayRef.h"
#include <memory>

class MyFusionOp final
    : private llvm::TrailingObjects<MyFusionOp, Operand, Attribute> {
  // 允许基类访问私有成员与 numTrailingObjects
  friend TrailingObjects;

  unsigned numOperands;
  unsigned numAttrs;

  // 私有构造函数：强制外部通过 create() 在连续内存上构造
  MyFusionOp(unsigned nOps, unsigned nAttrs)
      : numOperands(nOps), numAttrs(nAttrs) {}

  // 核心契约：告诉基类“前一段数组有多长”，基类才能算准下一段从哪里开始
  size_t numTrailingObjects(OverloadToken<Operand>) const {
    return numOperands;
  }

public:
  static MyFusionOp *create(llvm::BumpPtrAllocator &alloc,
                            llvm::ArrayRef<Operand> ops,
                            llvm::ArrayRef<Attribute> attrs) {
    // 1. 编译期结合运行时长度，一次性算清含对齐填充的总字节数
    size_t size = totalSizeToAlloc<Operand, Attribute>(ops.size(), attrs.size());

    // 2. 向线性分配器单次申请整块连续内存
    void *mem = alloc.Allocate(size, alignof(MyFusionOp));

    // 3. 在首地址使用 Placement New 构造主对象
    auto *obj = new (mem) MyFusionOp(ops.size(), attrs.size());

    // 4. 在紧邻主对象的尾部区域原地构造各段变长数组
    std::uninitialized_copy(ops.begin(), ops.end(),
                            obj->getTrailingObjects<Operand>());
    std::uninitialized_copy(attrs.begin(), attrs.end(),
                            obj->getTrailingObjects<Attribute>());
    return obj;
  }

  // O(1) 零指针跳转访问尾随数组
  llvm::ArrayRef<Operand> getOperands() const {
    return {getTrailingObjects<Operand>(), numOperands};
  }
  llvm::ArrayRef<Attribute> getAttributes() const {
    return {getTrailingObjects<Attribute>(), numAttrs};
  }
};
```

### 3.4 MLIR `Operation` 的极致扩展：前置 + 主对象 + 尾随一体布局

MLIR 中的核心基石类 **`mlir::Operation`** 把这个理念压榨到了令人惊叹的极致：它不仅在尾部通过 `TrailingObjects` 紧贴存放操作数存储（`OperandStorage`）、基本块引用（`BlockOperand`）、子区域（`Region`）和属性存储，还把算子的输出结果（`OpResult`）**反向前置（Prefix）**塞在了同一个连续内存块的 `Operation` 指针之前！

```graphviz
digraph MLIROpMemoryLayout {
  rankdir=TB;
  node [shape=record, fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  Mem [label="{<out> 前置区 (负偏移: 低地址)\nOutOfLineOpResult[N] + InlineOpResult[0..5]|<op> 主对象区 (this 指针指向此处!)\nmlir::Operation 本体 (ilist 节点 / Location / OpName)|<trail> 尾随区 (正偏移: 高地址，由 TrailingObjects 管理)\nOperandStorage + BlockOperand[] + Region[] + OpProperties}", fillcolor="#eff6ff", color="#2563eb"];

  Note1 [label="神级优化：每个 OpResult 不必存 8 字节的 Operation* 回指指针!\n调用 Value::getDefiningOp() 时只需向高地址做 O(1) 步长偏移即可找回 Operation", shape=box, style="filled,rounded", fillcolor="#f0fdf4", color="#16a34a"];
  Note2 [label="高 Cache 命中率：遍历操作数输入和属性时\n大概率直接命中同一条 L1 Cache Line!", shape=box, style="filled,rounded", fillcolor="#fefce8", color="#ca8a04"];

  Mem:out -> Note1 [style=dashed, color="#16a34a"];
  Mem:trail -> Note2 [style=dashed, color="#ca8a04"];
}
```

| 内存区域（从低地址到高地址）    | 存放内容                                                                    | 核心工程目的                                                                                                                                   |
| :------------------------------ | :-------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------- |
| **前置区（负偏移）**            | `OutOfLineOpResult` + `InlineOpResult`                                      | 省去每个结果里保存 `Operation*` 指针的 8 字节空间；调用 `Value::getDefiningOp()` 时直接按结果编号向后做固定步长偏移，**$O(1)$** 找回所属算子。 |
| **主对象区（`this`）**          | `Operation` 本体（含 `ilist` 链表节点、源码位置 `Location`、名称 `OpName`） | 整个算子节点的身份元信息。                                                                                                                     |
| **尾随区（`TrailingObjects`）** | `OperandStorage`、`BlockOperand`、`Region`、`OpProperties`                  | 紧邻主对象，高频遍历算子的输入操作数与属性时大概率命中同一条 L1 Cache Line。                                                                   |

---

## 四、面向海量 Fuse 计算：把探索与改写成本“廉价化”的两套组合拳

回到算子融合的场景：无论是 E-Graph 饱和、DP 规划还是分支搜索，为什么大家总担心它慢？因为算子融合的探索过程会产生大量“短命鬼”候选节点、中间分组和尝试性变形。

LLVM 与 MLIR 生态通过**底层内存与数据结构层**和**上层搜索与改写层**两套组合拳，把原本极其昂贵的计算彻底“廉价化”。

### 4.1 底层内存与数据结构层（让单次节点操作极廉价）

#### 1. `TrailingObjects` + `BumpPtrAllocator`（Arena 线性分配器）

- **是什么**：**`BumpPtrAllocator`** 是一种 Arena（区域）分配器。它预先向操作系统批发一大块内存（Slab），里面只维护一个“当前空闲游标指针 `curPtr`”。
- **为什么快**：每次申请内存（`Allocate`）**不需要加锁、不需要翻找空闲链表（Free List）**，只需把 `curPtr` 往后加一个字节数即可（几条 CPU 指令搞定）！在融合搜索产生海量短生命周期节点时，单次探索结束只需调用一次 `allocator.Reset()`，瞬间整片回收，彻底绕开 `malloc/free` 的锁竞争与内存碎片。

#### 2. `StorageUniquer` 不可变对象驻留（Flyweight 享元模式）

- **是什么**：**享元模式（Flyweight / Interning）** 指“所有内容相同的不可变对象，在全局只存唯一一份实例”。
- **怎么加速 Fuse**：在 MLIR 中，所有的 **`Type`**（例如 `tensor<1024x1024xf16>`）和 **`Attribute`**（包括常量权重、布局、`AffineMap`）全部由 `MLIRContext` 内部的 **`StorageUniquer`** 做全局哈希去重且**只读不可变**。无论你递归探索 100 条还是 10,000 条 Fusion 分支，复制算子的类型与属性信息都**只是拷贝一个 8 字节指针**，零深拷贝！

#### 3. 侵入式链表 `llvm::ilist` 实现 $O(1)$ 零拷贝算子迁移

- **什么是侵入式链表**：传统链表 `std::list<T>` 会把 `T` 包裹进一个新分配的 `ListNode{prev, next, T}` 里（又是一次堆分配）；而**侵入式链表（Intrusive List）** 直接让 `T` 自己继承链表指针字段（`prev`/`next` 就长在 `Operation` 身体里）。
- **怎么加速 Fuse**：`mlir::Operation` 继承了 `llvm::ilist_node_with_parent`。当你决定把 5 个散落的算子融合进一个新的 `Region` 或 `Dispatch` 容器块时，**不需要克隆或重建这 5 个算子**，直接调用 `op->moveBefore(...)` 修改前后两个指针，就能在 **$O(1)$ 时间内原地摘链并重挂**！

#### 4. `SmallVector` 与 `PointerIntPair` 消除小对象开销

- **`SmallVector<T, N>`**：先在当前函数栈帧里预留 `N` 个元素的“小缓冲区”。在 Fusion 依赖分析中，绝大多数算子的输入/使用者只有 1~4 个，使用 `SmallVector<Value, 4>` 在 99% 的常见路径下**完全零堆分配**，只有极少数超多输入的算子才会自动无缝退化到堆内存。
- **`PointerIntPair`**：现代 64 位机器上，8 字节对齐的指针，其最低 3 个二进制位永远是 `000`。LLVM 的 `PointerIntPair` 巧妙地把枚举状态或标记位（如“是否已融合”、“当前所属方向”）直接**塞进指针最低的这几个空闲 bit 里**，不增加哪怕 1 字节的内存带宽占用！

下面这张图直观展示了 `ilist` 与 `PointerIntPair` 的精妙布局：

```graphviz
digraph LowLevelTricks {
  rankdir=TB;
  node [shape=record, fontname="sans-serif", fontsize=10];

  ilist [label="{侵入式链表 llvm::ilist：无额外 Node 包装分配|Op A 本体 (prev \| next \| payload)|Op B 本体 (prev \| next \| payload)|Op C 本体 (prev \| next \| payload)}", fillcolor="#eff6ff", color="#2563eb"];

  pip [label="{PointerIntPair (总共仅占 8 字节!)|bit 63 ... bit 3：真实对齐指针地址 (Op*)|bit 2 ... bit 0：偷塞 3 个 Flag (如: Fused/Visited 标记)}", fillcolor="#fefce8", color="#ca8a04"];
}
```

---

### 4.2 上层 Fuse 搜索与改写层（避免不必要的 IR 拷贝与重建）

光有底层省内存还不够，上层搜索算法如果动不动就克隆整个 MLIR 函数，再快的分配器也扛不住。现代编译器在上层有四大降本杀招：

#### 1. 用紧凑代理图（Proxy DAG）替代真实 IR Clone

在评估成百上千种融合组合时，**绝对不要在递归分支里直接 `Operation::clone()` 整个 MLIR 子图**！

- **高效做法**：先只读扫一遍 MLIR，把算子提取成极其紧凑的整数索引数组（**POD，Plain Old Data** 纯数据结构体，仅记录 `opId`、算子类型、输入输出形状、访存字节数、依赖边 ID）。
- 所有的递归 DP、束搜索或 E-Graph 饱和全部在这张**纯数组构成的 Proxy DAG** 上跑完（CPU 硬件预取器与 L1/L2 Cache 命中率极高），只在算出全局最优分组方案后，回头对真实的 MLIR 执行**唯一一次**改写。

#### 2. 事务型重写 + 增量回滚（Undo Log）

如果某些融合规则的合法性实在太复杂（比如必须调用真实的 `Linalg` 或 `Affine` 接口做下标越界验证），没法脱离真实 IR，那可以参考 MLIR 官方 `DialectConversion` 框架中 **`ConversionPatternRewriter`** 的设计：

- 改写时不立刻物理销毁旧算子，而是把“移动了谁、替换了哪个使用点、新建了哪个算子”记录成一条轻量级的 **Undo Action（撤销动作）** 压入栈中。
- 当某条 Fusion 分支探索到一半发现不合法或者 Cost 太差时，直接按逆序把 Undo Action 弹栈恢复原状。这比全量克隆 IR 廉价几个数量级！

#### 3. 延迟物化（Lazy Materialization / 逻辑分组）

参考 **IREE** 的融合流水线设计：

- 在规划探索阶段，先**不急着**把两个算子真正合并生成复杂的底层嵌套循环（`scf.for`）或向量化指令，而是仅仅在图上打一个 Group ID，或者用极轻量的容器算子（例如 `flow.dispatch.region`）把融合边界“框”起来。
- 等全局调度与 Cost Model 彻底收敛、边界完全敲定后，再统一把同组算子物化（Materialize）成融合后的底层代码。

#### 4. 结构哈希去重（Hash-Consing / Memoization）

在算子融合里，不同先后顺序往往会殊途同归地收敛到同一个子图（例如 `(A + B) + C` 与 `A + (B + C)` 最终都是同一个三元融合块）。给轻量代理子图或 E-Class 计算结构哈希，并把已经算过的 Cost Model 分数缓存进哈希表里，可以直接剪掉指数级的重复递归分支！

将上下两层结合起来，我们就得到了一套极速的“零 Clone Fusion 搜索流水线”：

```mermaid
sequenceDiagram
    participant IR as 真实 MLIR IR
    participant Alloc as BumpPtrAllocator (线性内存池)
    participant Proxy as 紧凑 Proxy DAG + Hash 表
    participant Search as DP / Beam Search 求解器
    participant Mat as 确定性 Materialize Pass

    IR->>Alloc: 1. 分配 ProxyNode 与边数组 (指针碰撞 O(1))
    IR->>Proxy: 2. 只读提取拓扑与 Cost 特征 (零 Operation::clone)
    loop 递归探索融合组合
        Search->>Proxy: 读取候选分组与结构哈希
        alt 哈希表命中 (Hash-Consing)
            Proxy-->>Search: 直接返回缓存 Cost (剪枝!)
        else 未命中
            Search->>Proxy: 评估访存节约与寄存器压力
            Proxy-->>Search: 写入记忆化缓存
        end
    end
    Search->>Mat: 3. 输出唯一全局最优 Fusion Plan
    Mat->>IR: 4. 利用 ilist::moveBefore() 原地迁移并融合 (仅改写 1 次)
    Alloc->>Alloc: 5. Reset() 一键清零整片搜索内存
```

---

## 五、工程落地蓝图：用 `BumpPtrAllocator` + `Proxy DAG` 设计零 Clone 搜索器

为了把前面的概念串联成可直接落地的工程设计，下面给出一份**概念级 C++17 架构骨架**，展示如何把 `BumpPtrAllocator`、`SmallVector`、`Proxy DAG` 和**基于结构哈希的记忆化搜索**整合在一起（真实接入 MLIR 时只需在提取和物化边界对接 `mlir::Operation*` 即可）：

```cpp
#include <cstdint>
#include <unordered_map>
#include <vector>
// 真实项目中引入: "llvm/Support/Allocator.h", "llvm/ADT/SmallVector.h"

namespace fusion_planner {

// 1. 极轻量代理算子节点 (纯 POD，体积小、缓存极其友好)
struct ProxyNode {
  uint32_t id;
  uint32_t opKind;          // 算子类别编码 (如 MatMul, BiasAdd, GeLU)
  uint64_t memoryBytes;     // 单独执行时的输入输出访存字节数
  uint64_t computeCycles;   // 估算计算周期
  uint32_t groupId;         // 当前所属的融合分组编号

  // 绝不用 std::vector！绝大多数算子输入/输出边不超过 4 条，栈/池内联存储
  // 真实 LLVM 中可用 llvm::SmallVector<uint32_t, 4>
  uint32_t numUsers;
  uint32_t *userIds;        // 指向 BumpPtrAllocator 分配的连续 ID 数组
};

// 2. 融合分组状态的结构哈希 (用于 Hash-Consing 去重)
struct PlanStateHash {
  static uint64_t compute(const std::vector<uint32_t> &groupAssignments) {
    uint64_t h = 14695981039346656037ULL; // FNV-1a offset basis
    for (uint32_t g : groupAssignments) {
      h ^= g;
      h *= 1099511628211ULL;
    }
    return h;
  }
};

class ZeroCloneFusionSearcher {
public:
  // 真实项目中传入 llvm::BumpPtrAllocator &arena
  explicit ZeroCloneFusionSearcher(std::vector<ProxyNode> nodes)
      : nodes_(std::move(nodes)) {
    currentGroups_.resize(nodes_.size());
    for (size_t i = 0; i < nodes_.size(); ++i) {
      currentGroups_[i] = static_cast<uint32_t>(i); // 初始：各自独立成组
    }
  }

  // 3. 递归搜索全局最优分组（全程零 MLIR Operation::clone）
  void search(uint32_t idx, uint64_t currentCost) {
    // 剪枝 1：下界估价剪枝 (Bound Pruning)
    if (currentCost >= bestCost_) return;

    // 剪枝 2：结构哈希记忆化去重 (Memoization)
    uint64_t sig = PlanStateHash::compute(currentGroups_);
    auto it = memoBestCost_.find(sig);
    if (it != memoBestCost_.end() && it->second <= currentCost) {
      return; // 相同分组状态已经用更低或相等代价访问过
    }
    memoBestCost_[sig] = currentCost;

    // 递归终点：记录全局最优 Fusion Plan
    if (idx == nodes_.size()) {
      bestCost_ = currentCost;
      bestGroups_ = currentGroups_;
      return;
    }

    // 分支 A：节点 idx 保持独立（不与下游融合）
    search(idx + 1, currentCost + nodes_[idx].memoryBytes);

    // 分支 B：尝试与合法的下游消费者合并同一 Group（节省一次中间张量落盘访存）
    uint32_t savedGroup = currentGroups_[idx];
    for (uint32_t i = 0; i < nodes_[idx].numUsers; ++i) {
      uint32_t userId = nodes_[idx].userIds[i];
      if (!isLegalToFuse(idx, userId)) continue;

      currentGroups_[idx] = currentGroups_[userId];
      // 融合后省去中间张量写回+重读的访存代价
      uint64_t fusedStepCost = estimateFusedStepCost(idx, userId);
      search(idx + 1, currentCost + fusedStepCost);
      currentGroups_[idx] = savedGroup; // O(1) 原地回溯，比 Clone 廉价万倍！
    }
  }

  const std::vector<uint32_t> &getBestPlan() const { return bestGroups_; }

private:
  bool isLegalToFuse(uint32_t producer, uint32_t consumer) const {
    // 检查迭代空间兼容、无环约束、硬件共享内存/寄存器容量上限等
    return producer < consumer;
  }

  uint64_t estimateFusedStepCost(uint32_t producer, uint32_t consumer) const {
    // 简化模型：融合后仅保留计算开销与少量控制开销，大幅削减 memoryBytes
    return nodes_[producer].computeCycles / 4;
  }

  std::vector<ProxyNode> nodes_;
  std::vector<uint32_t> currentGroups_;
  std::vector<uint32_t> bestGroups_;
  uint64_t bestCost_ = UINT64_MAX;
  std::unordered_map<uint64_t, uint64_t> memoBestCost_;
};

} // namespace fusion_planner
```

> [!NOTE] 从代码里看“为什么快”
>
> 1. **回溯只要一行整数赋值**（`currentGroups_[idx] = savedGroup;`），彻底消灭了搜索过程中昂贵的 `Operation::clone()` 和堆内存抖动。
> 2. **ProxyNode 全部按索引平铺**：`nodes_` 和由 `BumpPtrAllocator` 分配的 `userIds` 全在连续内存里，CPU 缓存命中率极高。
> 3. **搜索结束后只改写 1 次**：拿到 `bestGroups_` 后，在真实 MLIR 中用 `ilist::moveBefore()` 把同组 `Operation*` 搬进同一个 `DispatchRegion` 即可，整个搜索器跑完直接 `arena.Reset()` 清场。

---

## 六、总结与落地选型速查卡

### 6.1 场景选型速查

- **偏向代数化简、指令选择、多路等价子图替换**：
  优先用 **E-Graph（桥接 `egg`/`egglog`，或实现轻量 `eqsat` Dialect）**，用非破坏性饱和从根源消灭相位排序。
- **偏向深度学习 / 张量算子融合（决定谁和谁合在一个 Kernel）**：
  优先用 **分析与改写分离（只读提取 Proxy DAG -> 跑 DP / ILP 算出 Fusion Plan -> 一次性确定性改写 IR）**。
- **偏向融合 + Tiling / Vectorize 联合调优**：
  优先用 **Transform Dialect + Beam Search / Auto-tuner**，配合结构哈希去重控制搜索空间。
- **必须留在 `GreedyPatternRewriteDriver` 内**：
  严格实行 **Pass 显式分层**（宏融合 -> 通用融合 -> 规范化 -> Lowering）+ **`PatternBenefit` 权重分级**，避免过早破坏高层语义。

### 6.2 高性能编译器开发自查清单

在编写自己的 MLIR Fusion Pass 或搜索器之前，不妨逐条核对这 5 个问题：

1. **决策与变形解耦了吗？** 我是在 `RewritePattern` 里一边匹配一边猜全局最优，还是先做了只读全局分析再改写？
2. **是否陷入了破坏性改写陷阱？** 先触发的局部 Pattern 会不会把下游更大融合依赖的原始 Op 擦除？
3. **搜索过程在克隆重型对象吗？** 能不能把搜索逻辑抽离到只包含 ID 与 Cost 特征的 **Proxy DAG** 上运行？
4. **用好 LLVM 内存基础设施了吗？** 短生命周期对象是否放进了 **`BumpPtrAllocator`**？变长数组是否使用了 **`SmallVector`** 或 **`llvm::TrailingObjects`**？
5. **搬移算子时在重建还是在摘链？** 把同组算子装进融合块时，是否直接复用了基于 `llvm::ilist` 的 **`moveBefore()`** 原地零拷贝迁移？
