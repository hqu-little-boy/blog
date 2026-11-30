---
author: hqu-little-boy
pubDatetime: 2026-11-30T16:26:00Z
title: MLIR 算子融合与相位排序完全指南：从硬件访存第一性原理、E-Graph、DP 规划到 LLVM TrailingObjects 零拷贝基础设施
featured: false
draft: false
tags:
  - MLIR
  - LLVM
  - 编译原理
  - 算子融合
  - Phase Ordering
  - E-Graph
  - 内存优化
  - C++
  - 教程
description: 面向编译器初学者与 AI 编译器工程师的系统性深度教程。从硬件内存墙与 Roofline 计算密度出发，讲透算子融合的四大拓扑与合法性边界；深入 MLIR 重写引擎（PatternRewriter / GreedyPatternRewriteDriver / PDL / DRR），剖析相位排序问题（Phase Ordering Problem）与过早 Bufferize/Lowering 的灾难；手把手推演 E-Graph（并查集 + 同余闭包 + 环路提取）、分析与改写分离（菱形依赖成环检测 + ILP 数学模型 + 重计算）、Transform Dialect + 束搜索与 Pass 分层四大架构；并从 CPU Cache Line 与 C++ 对象模型出发，源码级拆解 llvm::TrailingObjects、mlir::Operation 前置+尾随一体布局、BumpPtrAllocator、StorageUniquer、侵入式链表 ilist、SmallVector/PointerIntPair 与事务型 Undo Log，文末附带本地编译实测通过的完整 C++17 零 Clone 融合规划器源码与自查思考题。
---

> **导读**：在开发 AI 编译器（例如基于 MLIR 的深度学习或 NPU 编译器）时，你很可能会被两个看似毫不相干、实则紧紧咬合的问题卡住：
>
> 1. **算子融合的“调度困境”（上层优化层）**：明明写好了各种 `RewritePattern`（重写模式），可面对 `A -> B -> C` 或复杂分支图时，MLIR 默认的 `GreedyPatternRewriteDriver` 只要抓到一个局部规则就立刻原地销毁旧算子，导致后续全局收益更大的融合机会彻底丧失——这就是编译器经典的**相位排序问题（Phase Ordering Problem）**。
> 2. **海量搜索的“内存与性能陷阱”（底层基础设施层）**：一旦你想跳出贪心重写，去递归尝试多种融合组合（比如 E-Graph 饱和或分支搜索），如果每试探一步就去 `clone()` 整个 MLIR 子图或用 `std::vector` 建节点，内存分配和 CPU 缓存未命中（Cache Miss）会瞬间拖垮编译速度。LLVM 与 MLIR 之所以能在每秒处理数十万个 IR 节点时依然快如闪电，靠的正是 **`llvm::TrailingObjects`（尾随对象机制）**、**线性内存池（`BumpPtrAllocator`）**、**代理图（Proxy DAG）** 与 **增量回滚（Undo Log）** 等一整套工程体系。
>
> 真正掌握这部分的知识，不能只背“四种方案的名字”或“TrailingObjects 的 API”。本文将**补齐背后所有必须掌握的前置与关联知识**——从硬件内存墙、算子融合拓扑与合法性约束，到 MLIR 模式匹配引擎内部机制、E-Graph 手算推演、菱形依赖死锁与 ILP 数学建模，再到 CPU Cache Line、内存对齐手算、`mlir::Operation` 字节级布局与完整可编译运行的 C++17 实战源码。
>
> 全文**对每一个首次出现的专业术语都提供通俗解释**，配备 **15 张 Graphviz 与 Mermaid 可视化图表**（支持缩放、拖拽与源码查看），并附带**本地 `g++ -std=c++17` 编译实测通过的完整代码**与自查思考题。

---

## 目录（Table of contents）

---

## 零、初学者前置核心名词速查表

在进入正文之前，先花 2 分钟快速过一遍下表。这里汇集了串联**硬件算子融合 + MLIR 编译框架 + LLVM C++ 底层内存机制**的全部核心术语；正文中每个词首次出场时，我们还会结合实例再细讲一遍：

| 术语 / 缩写                  | 英文全称                                          | 通俗解释                                                                                                                                           |
| :--------------------------- | :------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------- |
| **内存墙 / 计算密度**        | Memory Wall / Arithmetic Intensity                | 芯片算得飞快但从显存（HBM）搬数据极慢的瓶颈；每搬 1 字节数据能做多少次计算叫**计算密度**。                                                         |
| **IR / Op / Dialect**        | Intermediate Representation / Operation / Dialect | **IR** 是编译器的“草稿纸”；**Op** 是上面的单条算子（如矩阵乘）；**Dialect（方言）** 是给不同层级算子分组的语言模块（如 `linalg`、`scf`、`llvm`）。 |
| **SSA**                      | Static Single Assignment                          | **静态单赋值**：IR 里规定每个虚拟变量只能被赋值一次，数据依赖线一目了然。                                                                          |
| **值语义 vs 引用语义**       | Value vs Reference Semantics                      | `tensor` 是纯数学值（只读不改原内存）；`memref` 是带指针的物理内存块（可能出现多个指针指向同一块内存的**别名 Alias**）。                           |
| **Bufferization**            | Bufferization（缓冲区化）                         | 把高层的抽象 `tensor` 分配成真实可读写的底层内存 `memref` 的编译步骤。                                                                             |
| **Pattern / Pass**           | RewritePattern / Pass                             | **Pattern** 是“看到形态 X 就改成形态 Y”的局部规则；**Pass** 是编译器流水线上的一整道工序。                                                         |
| **算子融合**                 | Operator Fusion                                   | 把多个相邻小算子合并成一个大内核，让中间张量呆在片上高速缓存（SRAM/寄存器）里，不再来回读写慢速显存。                                              |
| **相位排序问题**             | Phase Ordering Problem                            | 多个优化规则或 Pass 的先后顺序会互相干扰，先做了局部小优化可能永久堵死全局大优化。                                                                 |
| **破坏性贪心重写**           | Destructive Greedy Rewriting                      | 抓到一条规则就原地覆盖并销毁旧 Op，丢失历史信息、无法反悔回溯，因此极易陷入局部最优。                                                              |
| **E-Graph / E-Class**        | Equivalence Graph / Equivalence Class             | **等价图 / 等价类**：非破坏性图结构，把原写法与改写后的等价写法放进同一个虚线集合框里共存。                                                        |
| **并查集 / 同余闭包**        | Union-Find / Congruence Closure                   | 并查集用来快速合并两个等价类；同余闭包保证“若参数 $x \equiv y$，则计算结果 $f(x) \equiv f(y)$ 也自动合并”。                                        |
| **Graph Region**             | Graph Region                                      | MLIR 中一种特殊的无序代码块，允许内部算子产生环状 SSA 引用（天然适合嵌放 E-Graph）。                                                               |
| **DAG / Rematerialization**  | Directed Acyclic Graph / 重计算                   | **DAG** 是无环有向依赖图；**重计算**指宁可把廉价小算子重算一遍，也省得把它写回慢速显存再读出来。                                                   |
| **Transform Dialect**        | MLIR Transform Dialect                            | 用一段专门的“元调度 IR”去精确指挥编译器做循环分块（Tiling）、融合（Fusion）和向量化。                                                              |
| **Cache Line / 指针追逐**    | Cache Line / Pointer Chasing                      | CPU 每次从内存一次拉取 64 字节（一条缓存行）；沿着分散指针跳来跳去导致频频缓存未命中叫指针追逐。                                                   |
| **`llvm::TrailingObjects`**  | Trailing Objects                                  | LLVM 底层核心类模板：把主对象和后面多个变长数组紧挨着塞进**单块连续内存**，零指针跳转、一次分配。                                                  |
| **CRTP / Placement New**     | Curiously Recurring Template Pattern / 定位 new   | **CRTP** 是“子类把自身类型传给父类模板”的零虚表编译期多态；**Placement New** 是在已申请好的指定内存地址上直接构造对象。                            |
| **内存对齐 / Padding**       | Alignment / Padding                               | CPU 要求 `uint64_t` 等变量的地址必须是 8 的倍数，因此在变长数组之间插入的空白补齐字节叫 Padding。                                                  |
| **`BumpPtrAllocator`**       | Bump Pointer Allocator                            | **线性内存池（Arena）**：申请内存只需把游标指针往后推，结束时整片一次性清零回收。                                                                  |
| **`StorageUniquer`**         | Storage Uniquer（享元模式）                       | 全局哈希驻留器：把内容相同的不可变 `Type`/`Attribute` 只存一份，复制时只需拷贝 8 字节指针。                                                        |
| **侵入式链表 `ilist`**       | Intrusive Linked List                             | 把 `prev`/`next` 指针直接嵌在节点本体内部，无需额外包装节点分配，摘链迁移只需 $O(1)$ 改指针。                                                      |
| **`Proxy DAG` / `Undo Log`** | Proxy DAG / 增量回滚日志                          | **代理图**是抽出来的纯整数骨架图（避免克隆重型 IR）；**Undo Log** 是记录改写动作的撤销栈，失败时可逆序回退。                                       |

下面是全文的知识推进全景图：

```mermaid
flowchart TD
    M1["一、硬件第一性原理<br/>内存墙 / Roofline / 4大融合拓扑 / 合法性边界"] --> M2["二、MLIR 重写引擎与相位排序<br/>Pattern / Greedy 机制 / 过早 Bufferize & Lowering 陷阱"]
    M2 --> M3["三、破解全局最优四大架构<br/>E-Graph 演练 / DP+ILP 规划 / Transform+Beam / Pass 分层"]
    M3 --> M4["四、LLVM 底层内存基石<br/>Cache Line / TrailingObjects 对齐手算 / Operation 布局"]
    M4 --> M5["五、海量 Fuse 廉价化八大武器<br/>BumpPtr / StorageUniquer / ilist / Proxy DAG / Undo Log"]
    M5 --> M6["六、C++17 完整实战 + 实测<br/>手写 TrailingObjects + 零 Clone 融合规划器 + 自查题"]

    style M1 fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style M2 fill:#fef2f2,stroke:#dc2626
    style M3 fill:#f0fdf4,stroke:#16a34a
    style M4 fill:#fefce8,stroke:#ca8a04
    style M5 fill:#f3e8ff,stroke:#9333ea
    style M6 fill:#ecfeff,stroke:#0891b2
```

---

## 一、算子融合的硬件第一性原理：为什么编译器拼命要做 Fusion？

在讨论“怎么找出最优融合方案”之前，我们必须先回答一个根本问题：**算子融合（Operator Fusion）到底省了什么钱？又在什么情况下会亏钱？** 不懂硬件代价，就不可能设计出靠谱的 Cost Model（代价模型）。

### 1.1 内存墙（Memory Wall）与计算密度（Arithmetic Intensity）

现代 AI 芯片（GPU / NPU）的算力（FLOPS）增长速度远远甩开了显存带宽（Memory Bandwidth，比如 HBM）。这种“计算单元饿着肚子等内存送数据”的困境，就是著名的**内存墙（Memory Wall）**。

衡量一个算子是“被算力卡住（Compute-Bound）”还是“被内存带宽卡住（Memory-Bound）”的核心指标叫**计算密度（Arithmetic Intensity, AI）**，定义为：

$$\text{Arithmetic Intensity} = \frac{\text{总浮点运算次数 (FLOPs)}}{\text{进出主内存（HBM）的总字节数 (Bytes)}}$$

以最经典的序列 **`MatMul -> BiasAdd -> GeLU`** 为例（设张量尺寸均为 $1024 \times 1024$ 的 `fp16`，每个元素占 $2$ 字节，即单张量大小 $= 1024 \times 1024 \times 2 \approx 2\text{ MB}$）：

- **如果不融合（Unfused，拆成 3 个独立 Kernel 启动）**：
  1. `MatMul` 算完输出 $Y_1$，必须把 $2\text{ MB}$ **写回 HBM**；
  2. `BiasAdd` 启动，先从 HBM **读回** $2\text{ MB}$ 的 $Y_1$（外加 Bias），加上去后再把 $Y_2$（$2\text{ MB}$）**写回 HBM**；
  3. `GeLU` 启动，再从 HBM **读回** $2\text{ MB}$ 的 $Y_2$，算完激活后把 $Y_3$（$2\text{ MB}$）**写回 HBM**。
  - **额外浪费**：中间张量 $Y_1, Y_2$ 平白多出了 $4 \times 2 = 8\text{ MB}$ 的慢速 HBM 读写，再加上 3 次 Kernel 启动延迟！而且 `BiasAdd` 和 `GeLU` 每个元素只做几次运算却要读写 $4$ 字节，计算密度极低，完全浪费了昂贵的算力单元。
- **如果融合（Fused，合并成 1 个大 Kernel）**：
  - `MatMul` 在片上高速缓存（SRAM / Shared Memory / 寄存器）里刚算出一块局部结果，**不出片**，直接就地加上 Bias、过一遍 `GeLU`，最后只把最终成品 $Y_3$ 写回 HBM 一次！
  - 中间张量 HBM 读写直接从 $8\text{ MB}$ **暴降到 $0$**！

```graphviz
digraph MemoryWallFusion {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  subgraph cluster_unfused {
    label="未融合 (Unfused): 3 个独立 Kernel，中间结果反复进出慢速 HBM";
    style="rounded,filled";
    fillcolor="#fef2f2";
    color="#dc2626";

    K1 [label="Kernel 1: MatMul", fillcolor="#fee2e2", color="#dc2626"];
    HBM1 [label="慢速 HBM 显存\n写入 Y1 (2MB) -> 再读出 Y1 (2MB)", shape=cylinder, fillcolor="#ffffff", color="#b91c1c"];
    K2 [label="Kernel 2: BiasAdd", fillcolor="#fee2e2", color="#dc2626"];
    HBM2 [label="慢速 HBM 显存\n写入 Y2 (2MB) -> 再读出 Y2 (2MB)", shape=cylinder, fillcolor="#ffffff", color="#b91c1c"];
    K3 [label="Kernel 3: GeLU", fillcolor="#fee2e2", color="#dc2626"];

    K1 -> HBM1 -> K2 -> HBM2 -> K3;
  }

  subgraph cluster_fused {
    label="融合后 (Fused): 1 个 Kernel，中间数据全程留在片上高速 SRAM / 寄存器!";
    style="rounded,filled";
    fillcolor="#f0fdf4";
    color="#16a34a";

    FK [label="Fused Kernel: MatMul + BiasAdd + GeLU\n(中间 Y1, Y2 仅在寄存器流转，0 次 HBM 往返!)", fillcolor="#dcfce7", color="#16a34a"];
    HBM_Out [label="仅最终结果 Y3 写回 HBM 1 次 (2MB)", shape=cylinder, fillcolor="#ffffff", color="#15803d"];
    FK -> HBM_Out;
  }
}
```

### 1.2 算子融合的四大拓扑分类（远不止 `A -> B -> C`）

很多初学者以为算子融合就是“把串联在一起的箭头并起来”。实际上，工业界 AI 编译器处理的融合拓扑分为四大类：

1. **纵向融合（Vertical / Producer-Consumer Fusion）**：
   上游**生产者（Producer）**算出的结果喂给下游**消费者（Consumer）**，如 `MatMul -> Bias -> ReLU`、`Conv -> BN -> SiLU`。这是最经典的融合。
2. **横向 / 同源兄弟融合（Horizontal / Sibling Fusion）**：
   算子 `B` 和算子 `C` **并没有前后依赖**，但它们都读取同一个巨大输入张量 `A`（比如 Transformer 注意力机制里同一个 `HiddenState` 同时乘以 $W_Q, W_K, W_V$ 三个权重矩阵）。把 `B` 和 `C` 横向融合成一个大 Kernel，就能把输入 `A` 从 HBM **只读 1 次**喂给两路计算，节省一半输入带宽！
3. **归约融合（Reduction / Online Fusion）**：
   包含求最大值 `Max`、求和 `Sum` 等跨维度归约操作。例如 **Softmax** 原本需要 3 遍扫表（求 `max` -> 求 `exp` 和 `sum` -> 逐元素除 `sum`）；通过数学变换改成 **Online Softmax** 并与前后矩阵乘融合（即大名鼎鼎的 **FlashAttention**），可以把原本 $O(N^2)$ 级别的注意力分数矩阵完全消除在片上 SRAM 中，不落盘 HBM！
4. **循环级分块融合（Loop-level Tile-and-Fuse）**：
   在 MLIR 的 `linalg` 层，如果直接把两个整张大矩阵算子融合，片上 SRAM 装不下整张中间矩阵！因此必须先对消费者做 **Tiling（循环分块，切出一个个 $64 \times 64$ 小块）**，再把生产者的对应小块计算**拉进**消费者的分块循环体内部——这就是现代张量编译器的核心策略 **Tile-and-Fuse**。

```graphviz
digraph FusionTopologies {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];

  subgraph cluster_v {
    label="1. 纵向融合 (Producer-Consumer)";
    style="rounded,dashed"; color="#2563eb";
    vA [label="MatMul", fillcolor="#eff6ff"];
    vB [label="BiasAdd", fillcolor="#eff6ff"];
    vC [label="ReLU", fillcolor="#eff6ff"];
    vA -> vB -> vC;
  }

  subgraph cluster_h {
    label="2. 横向兄弟融合 (Sibling)";
    style="rounded,dashed"; color="#16a34a";
    hX [label="Input X\n(仅读 1 次!)", fillcolor="#dcfce7"];
    hQ [label="MatMul Q", fillcolor="#f0fdf4"];
    hK [label="MatMul K", fillcolor="#f0fdf4"];
    hX -> hQ;
    hX -> hK;
  }

  subgraph cluster_r {
    label="3. 归约与 Tile-and-Fuse";
    style="rounded,dashed"; color="#9333ea";
    rT [label="For Tile (i, j):\n  Producer_Tile\n  -> Reduction / Consumer_Tile", fillcolor="#f3e8ff"];
  }
}
```

### 1.3 不是融得越多越好：合法性约束与负收益陷阱

如果“融合越多越快”，那编译器把整个大模型融成 1 个超级 Kernel 不就完了？现实中有三大铁律拦着你：

1. **合法性铁律：绝对不能把有向无环图（DAG）融出“死锁环”（Cycle-producing Fusion Illegal）**
   看下面这个极经典的反例：假设算子 `A` 同时喂给 `B` 和 `C`，且 `B` 也喂给 `C`（即边集为 `A -> B`、`B -> C`、`A -> C`）。
   如果我们脑子一热，想把 `A` 和 `C` 融合成同一个不可分割的 Kernel `Group(AC)`，而不把 `B` 拉进来，会发生什么？
   - `Group(AC)` 里的 `A` 必须先算完，才能执行 `B`（`Group(AC) -> B`）；
   - `B` 必须先算完，才能执行 `Group(AC)` 里的 `C`（`B -> Group(AC)`）！
     这就形成了 **`Group(AC) -> B -> Group(AC)`** 的鸡生蛋、蛋生鸡死锁循环！任何融合规划器都必须做**缩点判环检测**来拦截这种非法融合。

```graphviz
digraph CycleIllegalFusion {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  subgraph cluster_dag {
    label="原图：合法的 DAG";
    style="rounded,dashed"; color="#64748b";
    A [label="Op A", fillcolor="#eff6ff"];
    B [label="Op B", fillcolor="#eff6ff"];
    C [label="Op C", fillcolor="#eff6ff"];
    A -> B;
    B -> C;
    A -> C;
  }

  subgraph cluster_bad {
    label="非法融合：强行合并 {A, C} 而跳过 B";
    style="rounded,filled"; fillcolor="#fef2f2"; color="#dc2626";
    GAC [label="Group(A, C)", fillcolor="#fee2e2", color="#dc2626"];
    GB [label="Group(B)", fillcolor="#eff6ff", color="#2563eb"];
    GAC -> GB [label=" A 产出给 B", color="#dc2626"];
    GB -> GAC [label=" B 产出给 C (形成死锁环!)", color="#dc2626", fontcolor="#b91c1c"];
  }
}
```

2. **硬件资源负收益：寄存器溢出（Register Spilling）与 SRAM 爆炸**
   每个线程（或 NPU 核心）拥有的物理寄存器和片上 SRAM 容量是有限的。如果你把 20 个大算子硬塞进同一个 Kernel，活跃变量过多会导致编译器把多出来的寄存器变量**倒腾回慢速显存（Register Spilling）**，或者导致 GPU 每个 SM 上能同时驻留的线程束大幅下降（**Occupancy 暴跌**），结果跑得比不融合还要慢！
3. **迭代空间不兼容与调度冲突**
   比如一个算子需要全局广播（Broadcast）或全规约（All-Reduce），而另一个算子是按局部块（Tile）流水的；如果强行融合，可能需要重计算大量数据或引入全核同步屏障（Barrier），得不偿失。

---

## 二、MLIR 重写引擎内幕与相位排序问题（Phase Ordering Problem）

理解了融合的“物理目标”，我们把镜头切回编译器内部，看看 MLIR 是如何做图改写的，以及**为什么它默认会栽进局部最优的坑里**。

### 2.1 MLIR 模式匹配三件套：Pattern 长什么样？

在 MLIR 里，一条**重写模式（`RewritePattern`）**负责两件事：**`match`（检查周围 Op 长得符不符合某形状）**和 **`rewrite`（用新 Op 替换旧 Op）**。工程中主要有三种写法：

1. **C++ `OpRewritePattern<RootOp>`（最常用、最灵活）**：
   以某个根算子为锚点，向上追查它的输入定义 Op（`getDefiningOp()`），合法就用 `PatternRewriter` 改写。下面是一段典型骨架：

```cpp
// 示例：匹配 BiasAdd(MatMul(lhs, rhs), bias) -> FusedMatMulBias(lhs, rhs, bias)
struct FuseMatMulBiasPattern : public mlir::OpRewritePattern<BiasAddOp> {
  // 注意构造函数里的 benefit 参数：权重越高，在 GreedyDriver 中越优先被尝试！
  FuseMatMulBiasPattern(mlir::MLIRContext *ctx)
      : OpRewritePattern<BiasAddOp>(ctx, /*benefit=*/2) {}

  mlir::LogicalResult
  matchAndRewrite(BiasAddOp biasOp,
                  mlir::PatternRewriter &rewriter) const override {
    // 1. 检查 BiasAdd 的输入是不是由 MatMulOp 产生的
    auto matmulOp = biasOp.getInput().getDefiningOp<MatMulOp>();
    // 2. 合法性检查：如果 MatMul 结果还被其他算子使用(hasOneUse()为假)，
    //    直接删除 MatMul 会导致别的消费者断粮，除非允许重计算或保留原值！
    if (!matmulOp || !matmulOp->hasOneUse())
      return mlir::failure();

    // 3. 破坏性改写：在 biasOp 位置生成新 Op 并原地替换掉旧的 biasOp
    //    (若旧 matmulOp 变成死代码，GreedyDriver 会随即将其擦除!)
    rewriter.replaceOpWithNewOp<FusedMatMulBiasOp>(
        biasOp, biasOp.getType(), matmulOp.getLhs(), matmulOp.getRhs(),
        biasOp.getBias());
    return mlir::success();
  }
};
```

2. **TableGen DRR（Declarative Rewrite Rules）**：在 `.td` 文件里用声明式树形规则描述 `Pat<(BiasAdd (MatMul $lhs, $rhs), $bias), (FusedMatMulBias $lhs, $rhs, $bias)>`，编译期自动生成上面的 C++ 代码。
3. **PDL（Pattern Descriptor Language）**：MLIR 原生的“用 IR 描述 Pattern 的方言”，支持运行时动态加载/解释模式匹配，也是后文 E-Graph 原生化的重要积木。

### 2.2 `GreedyPatternRewriteDriver` 内部引擎深度解剖

当你在 Pass 里写下 `applyPatternsAndFoldGreedily(getOperation(), patterns)` 时，MLIR 启动的就是 **`GreedyPatternRewriteDriver`**。初学者一定要看懂它内部的五步工作循环：

1. **构建初始 Worklist（工作列表）**：把目标区域内所有 Op 塞进一个待处理队列（具体顺序取决于 `useTopDownTraversal` 配置：默认 **Bottom-Up 自底向上**，按逆序入栈使消费者或外层根先处理；若设为 `true` 则是 **Top-Down 自顶向下**，按程序执行顺序从上往下）。
2. **模式预处理与 `PatternBenefit` 排序**：引擎把你注册的所有 Pattern 按“根算子名称”分组，并且**严格按 `benefit`（收益权重）从大到小排序**。匹配某个 Op 时，谁的 `benefit` 高就先问谁！
3. **尝试局部折叠（Folding）与 DCE**：弹出一个 Op，先看它能不能直接折叠（比如 `2 + 3 -> 5`），以及它是不是一个已经没人使用的死代码（**DCE, Dead Code Elimination**，若没有副作用且结果无人用，直接原地删除！）。
4. **破坏性贪心重写（Match & Replace）**：按 `benefit` 顺序依次试探匹配的 Pattern。**一旦第一个 Pattern 返回 `success()`，立刻停止尝试其余 Pattern**，原地修改 IR，把受影响的新 Op 和邻近相关 Op 重新塞回 Worklist。
5. **迭代至不动点或超限退出**：重复弹出直到 Worklist 为空（收敛），或超过 `maxIterations` 上限报错/停止。

> [!WARNING] 新手经典踩坑：Pattern 互相打架导致的无限震荡（Ping-Pong Oscillation）
> 如果你写了 Pattern 1：`A + B -> FusedAB`，又在某个规范化规则里写了 Pattern 2：`FusedAB -> A + B`（或两个方向相反的代数变形），`GreedyPatternRewriteDriver` 就会像打乒乓球一样在两者之间无限循环，直到撞上 `maxIterations` 报错退出！因此，贪心规则集合必须保证总体向**单一简化方向（收敛势能函数）**单调推进。

下面这张流程图揭露了 `GreedyPatternRewriteDriver` 的内部运转细节：

```mermaid
flowchart TD
    Init["1. 按 Bottom-Up 或 Top-Down 收集所有 Op 进 Worklist<br/>按 PatternBenefit 从高到低排序规则"] --> Pop{"2. Worklist 为空或超 maxIterations?"}
    Pop -->|"是"| Done["停机退出"]
    Pop -->|"否"| Fold["3. 弹出 Op：先试 Fold 常量折叠 & 检查 DCE 死代码删除"]
    Fold -->|"被删除"| Pop
    Fold -->|"存活"| Try["4. 按 Benefit 降序试探匹配的 RewritePattern"]
    Try -->|"匹配成功!"| Mutate["原地破坏性改写: replaceOp / eraseOp<br/>旧 Op 结构永久丢失!<br/>将新 Op 与相邻受影响 Op 塞回 Worklist"]
    Mutate --> Pop
    Try -->|"全部失败"| Pop

    style Mutate fill:#fef2f2,stroke:#dc2626,stroke-width:2px
```

### 2.3 相位排序问题（Phase Ordering Problem）全景图

现在，把前面两节拼在一起，你就能看清**相位排序问题**的全貌了——它不仅发生在两个 Pattern 之间，也发生在两个 Pass 之间：

#### 1. Pattern 之间的“早婚陷阱”（`A -> B -> C`）

假设有链式算子 `Op A -> Op B -> Op C`，且硬件或规则体系存在如下结构：

- `Fuse(A, B)` 代价收益 `+3`；
- `Fuse(B, C)` 收益 `+2`，但形成 `FusedBC` 后可进一步触发宏融合 `A + FusedBC -> FusedABC`，总收益 `+10`（或者硬件只有 `Fused(B, C)` 专用指令，不支持 `Fused(FusedAB, C)`）。

只要贪心引擎先抓到了 `Fuse(A, B)`（例如因为默认规则先匹配了它，或刚好在 Worklist 遍历序上先遇到了它），`Op B` 就被原地抹除了！后续 `Fuse(B, C)` 再也找不到 `Op B`，整个程序被永久锁死在 `+3` 的局部最优上：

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
    label="2. 贪心路径：先匹配 Pattern(A, B) -> 原地擦除 A 和 B";
    style="rounded,filled";
    fillcolor="#fef2f2";
    color="#dc2626";
    FAB [label="FusedAB\n(+3 局部最优)", fillcolor="#fee2e2", color="#dc2626"];
    C2 [label="Op C\n(GeLU)", fillcolor="#eff6ff", color="#2563eb"];
    FAB -> C2 [label=" B 已销毁，无法匹配 (B, C)!", color="#dc2626", fontcolor="#b91c1c"];
  }

  subgraph cluster_opt {
    label="3. 全局最优路径：保留 B 并先探索 (B, C) -> 达成大融合";
    style="rounded,filled";
    fillcolor="#f0fdf4";
    color="#16a34a";
    FABC [label="FusedABC\n(+10 全局最优!)", fillcolor="#dcfce7", color="#16a34a"];
  }

  C1 -> FAB [label=" 破坏性贪心", style=dashed, color="#dc2626"];
  C1 -> FABC [label=" 非贪心全局探索", style=dashed, color="#16a34a"];
}
```

#### 2. Pass 之间的“语义毁坏”相位排序（AI 编译器真实痛点）

在 MLIR 多层流水线里，比 Pattern 顺序更凶险的是 **Pass 之间的排序**：

- **过早 Bufferization（缓冲区化）杀死算子融合**：
  在 `tensor` 阶段，算子是纯数学的**值语义（Value Semantics）**，不存在内存读写别名冲突，做重排序和融合极其安全；一旦你过早运行了 `--one-shot-bufferize` 把 `tensor` 变成物理内存指针 **`memref`（引用语义）**，到处都是指针读（`memref.load`）和指针写（`memref.store`）。编译器很难在复杂循环下 100% 证明两根指针不指向同一块内存（**Alias Analysis，别名分析难题**），于是保守起见**直接放弃绝大多数算子融合**！
- **过早 Lowering（降级）杀死宏模式识别**：
  如果在 `linalg.matmul` 还没和 `Bias + GeLU` 融合前，就提前把它 Lower 成了三层 `scf.for` 嵌套标量循环，那么原本清晰的“矩阵乘”高级语义就彻底碎成了一堆 `arith.mulf` 和 `arith.addf`，后续没有任何 Pattern 能再认出这是一次 `MatMul + Epilogue` 宏融合！

---

## 三、破解全局最优融合的四大架构方案

要实现**非贪心、可递归探索全局最优**的重写与融合，现代编译器主要有 4 种架构方案。先看全景对比与选型决策树：

| 方案                                   | 核心思路                                                        | 能否彻底解决 Phase Ordering | 工程复杂度 | 适用场景                                               |
| :------------------------------------- | :-------------------------------------------------------------- | :-------------------------- | :--------- | :----------------------------------------------------- |
| **1. E-Graph / 等价饱和**              | 非破坏性重写，同时保留所有等价形态，最后按 Cost 提取            | **能**（理论最完备）        | 中高       | 代数化简、多路局部 Fuse、指令选择、子图等价变换        |
| **2. 分析与改写分离（DP / ILP 规划）** | 只读遍历 IR，先用 DP/图划分算出全局最优 Fuse 方案，再一次性改写 | **能**（针对 Fusion 边界）  | 中         | Tensor / Linalg 大规模算子融合（IREE、XLA 主流）       |
| **3. IR Clone + 分支搜索**             | 克隆 Region/Func，递归尝试不同 Pattern 组合，剪枝并评估代价     | **能**（受限于搜索空间）    | 低中       | 局部热点子图、Transform Dialect Tiling+Fusion 联合搜索 |
| **4. 分层 Pass + Benefit 调度**        | 拆解 Pass 顺序，高收益大 Pattern 优先，低收益通用 Fuse 垫底     | **不能**（仅缓解）          | 低         | 规则较少、冲突模式可枚举的轻量级编译器                 |

```mermaid
flowchart TD
    Q1{"你的核心优化问题属于哪一类？"} -->|"代数化简 / 指令选择 / 多路等价局部子图替换"| A1["方案 1：E-Graph 等价饱和<br/>(egg / egglog / 原生 eqsat Dialect)"]
    Q1 -->|"大规模深度学习计算图融合<br/>(决定几百上千个 Op 怎么划分进 Kernel)"| A2["方案 2：分析与改写分离<br/>(只读 Proxy DAG + DP / ILP 规划 + 一次物化)"]
    Q1 -->|"循环分块 Tiling + 向量化 + 融合强耦合调优<br/>且子图规模可控"| A3["方案 3：分支搜索<br/>(Transform Dialect + Beam Search / MCTS)"]
    Q1 -->|"项目周期紧、规则少、无复杂冲突环"| A4["方案 4：Greedy 内分层缓解<br/>(Pass Staging + PatternBenefit + 延迟 Lowering)"]

    style A1 fill:#eff6ff,stroke:#2563eb
    style A2 fill:#f0fdf4,stroke:#16a34a
    style A3 fill:#fefce8,stroke:#ca8a04
    style A4 fill:#fff7ed,stroke:#ea580c
```

---

### 3.1 方案一：E-Graph 与等价饱和（Equality Saturation）——最彻底的递归探索

#### 1. 核心数据结构与三大数学支柱

**E-Graph（Equivalence Graph）** 起源于自动定理证明，近年来被 `egg`（Rust）和 MLIR 社区引入编译器优化，它用极其紧凑的图结构把“所有等价变形”同时保存在一张图里：

- **E-Node（等价节点）**：代表某个运算操作符，但它的子节点**不是指向单一节点，而是指向某个 E-Class**。
- **E-Class（等价类）**：包含若干 E-Node 的等价集合。同一个 E-Class 里的所有节点计算出的数学结果完全相等。
- **Union-Find（并查集）**：一种高效管理等价类合并的数据结构。当一条重写规则发现两个原本独立的 E-Class 其实等价时，调用 `union(e1, e2)` 将它们合并。
- **Congruence Closure（同余闭包）**：E-Graph 最核心的“自动连锁反应”引擎！它的数学含义很简单：
  $$\text{若 } e_1 \equiv e_2 \implies f(e_1) \equiv f(e_2)$$
  举个例子：如果发现 `a * 2` 和 `a << 1` 合并进了同一个 E-Class，那么外层原本依赖它们的 `(a * 2) + b` 和 `(a << 1) + b` **在结构上变成了一模一样的计算**，同余闭包引擎会自动把这两个加法所在的父 E-Class 也递归合并起来！

#### 2. 手把手单步演练：E-Graph 如何彻底化解 `A -> B -> C` 冲突？

下面我们以 `A -> B -> C`（其中既有规则 $R_1: B(A(x)) \to \text{FusedAB}(x)$，又有规则 $R_2: C(B(y)) \to \text{FusedBC}(y)$，以及宏规则 $R_3: \text{FusedBC}(A(x)) \to \text{FusedABC}(x)$）为例，看 E-Graph 如何**不删旧节点、一步步饱和并提取全局最优**：

```graphviz
digraph EGraphStepByStep {
  rankdir=TB;
  compound=true;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  subgraph cluster_step0 {
    label="步骤 0：初始 E-Graph (每个 Op 自成 1 个 E-Class)";
    style="rounded,dashed"; color="#64748b";
    s0_x [label="E-Class 0: x", fillcolor="#f8fafc"];
    s0_a [label="E-Class 1: A(E0)", fillcolor="#eff6ff"];
    s0_b [label="E-Class 2: B(E1)", fillcolor="#eff6ff"];
    s0_c [label="E-Class 3: C(E2)", fillcolor="#eff6ff"];
    s0_c -> s0_b -> s0_a -> s0_x;
  }

  subgraph cluster_step1 {
    label="步骤 1 & 2：非破坏性饱和 (R1, R2, R3 全部同时共存!)";
    style="rounded,filled"; fillcolor="#fefce8"; color="#ca8a04";

    subgraph cluster_c0 {
      label="E-Class 0"; style="dashed"; color="#64748b";
      X [label="Input x", fillcolor="#ffffff"];
    }
    subgraph cluster_c1 {
      label="E-Class 1"; style="dashed"; color="#2563eb";
      A [label="Op A(E0) [cost=5]", fillcolor="#eff6ff"];
    }
    subgraph cluster_c2 {
      label="E-Class 2 (R1 触发: 不删 B，将 FusedAB 并入!)";
      style="dashed"; color="#ca8a04";
      B [label="Op B(E1) [cost=2]", fillcolor="#fef9c3"];
      FAB [label="FusedAB(E0) [cost=4]", fillcolor="#fee2e2", color="#dc2626"];
    }
    subgraph cluster_c3 {
      label="E-Class 3 (因 B 仍在 E2，R2/R3 顺利展开!)";
      style="dashed"; color="#16a34a";
      C [label="Op C(E2) [cost=3]", fillcolor="#dcfce7"];
      FBC [label="FusedBC(E1) [cost=4]", fillcolor="#dcfce7"];
      FABC [label="FusedABC(E0) [cost=6 ★最优]", fillcolor="#bbf7d0", color="#15803d", penwidth=2];
    }

    C -> B [lhead=cluster_c2];
    FBC -> A [lhead=cluster_c1];
    FABC -> X [lhead=cluster_c0];
    B -> A [lhead=cluster_c1];
    FAB -> X [lhead=cluster_c0];
    A -> X [lhead=cluster_c0];
  }
}
```

看看最终计算出的自底向上（Bottom-Up）Cost 账本（设 $x$ 代价为 $0$）：

- `E-Class 1` 最优：`A(E0)` = $5$；
- `E-Class 2` 两条路对比：走 `B(A(x))` = $2 + 5 = 7$，走 `FusedAB(x)` = $4$（胜出！）；
- `E-Class 3` 三条路对比：
  1. `C(E2)` = $3 + 4 = 7$（相当于选 `FusedAB + C`，总代价 $7$）；
  2. `FusedBC(E1)` = $4 + 5 = 9$；
  3. **`FusedABC(E0)` = $6 + 0 = 6$（全局最低！直接提取还原成最终 MLIR！）**

> [!IMPORTANT] E-Graph 提取（Extraction）的隐藏大坑：图里有环怎么办？
> 如果重写规则里有交换律 `a + b <-> b + a` 或可逆化简 `(x * 2) / 2 <-> x`，E-Graph 饱和后**一定会出现自环或相互引用的环（Cycle）**！此时不能盲目跑朴素的无限递归树形 DP，否则会死循环。工业界通常采用两种解法：
>
> 1. **带环检测的改进 Dijkstra / 自底向上迭代不动点 DP**：只允许无环子树作为有效提取解（一旦当前候选路径经过自身所属 E-Class 就丢弃）；
> 2. **整数线性规划（ILP）全局提取**：在约束条件里明确加入拓扑层级顺序或线性松弛防环约束，直接求得数学上的全局最优无环子图（代价是求解器耗时稍高）。

#### 3. MLIR 生态的两种落地方式

- **桥接外部引擎（DialEgg / SEER）**：将热点 MLIR Function 或 Region 序列化成 S-表达式交给 Rust 的 **`egg`** 或 **`egglog`**（`egglog` 把 Datalog 关系推理和 E-Graph 结合，特别适合带类型检查和形状推导的规则），饱和提取后再反序列化成 MLIR。
- **原生 SSA 内嵌（`eqsat` Dialect 思路）**：利用 MLIR 支持**非支配序、允许环状引用**的 **`Graph Region`**，构造 `eqsat.egraph` 区域与 `eqsat.eclass` 算子。由于 `MLIR` 自带的 **CSE（公共子表达式消除）** 能自动合并完全相同的纯计算节点，它正好充当了 E-Graph 的 **Hash-Consing（哈希去重）** 引擎，还能直接复用 **PDL** 匹配引擎在原生 SSA 上完成饱和！

---

### 3.2 方案二：分析与改写分离（DP / ILP 规划）——工业界张量融合的主流

面对成百上千个 `linalg` / `stablehlo` / `tosa` 张量算子，E-Graph 很容易因为规则组合过多产生节点爆炸。因此 **IREE、XLA** 等工业界主力编译器采用**分析与改写分离**的架构：

#### 1. 菱形依赖权衡与重计算（Rematerialization）数学条件

假设一个中间张量 `T` 被下游两个算子 `Consumer 1` 和 `Consumer 2` 共同使用（即多消费者菱形分支）：

- **方案 A（不融合）**：把 `T` 写回 HBM 一次，下游两个 Kernel 分别读一次，总额外访存代价约为 $3 \times \text{sizeof}(T)$（1 写 + 2 读，或至少 1 写 + 1 读）。
- **方案 B（重计算 Rematerialization）**：如果产出 `T` 的计算本身极便宜（比如一个 `Broadcast`、常量转换 `Cast` 或简单加减），与其把 `T` 写回 HBM，不如**直接把生产 `T` 的算子复制一份，分别融进 `Consumer 1` 和 `Consumer 2` 里算两遍**！只要满足：
  $$\text{Cost}_{\text{recompute}}(P) < \text{Cost}_{\text{HBM\_write}}(T) + \text{Cost}_{\text{HBM\_read}}(T)$$
  重计算就能在保证**不产生循环依赖死锁**的前提下，把昂贵的 HBM 访存彻底消灭！

#### 2. 工业级 Fusion Planner 的数学抽象（图划分 / ILP 视角）

为了让你真正看到“只读规划器”到底在算什么，我们可以把融合规划抽象成一个标准的**带无环约束的图划分问题**：

设算子集合为 $V$，边集为 $E$。为每个算子 $u \in V$ 分配一个分组编号 $g_u$ 和一个整数拓扑序时间戳 $t_u$：

- **切边惩罚（访存代价）**：对于每条依赖边 $(u \to v) \in E$，定义指示变量 $cut_{u,v} \in \{0, 1\}$。如果 $g_u \neq g_v$，则 $cut_{u,v} = 1$，意味着张量必须落盘 HBM，产生 $2 \cdot \text{bytes}(u, v)$ 的读写代价；如果同组（$g_u = g_v$），则在片上完成，代价为 $0$。
- **防环死锁硬约束（拓扑序单调性）**：如果两个组之间存在边（$g_u \neq g_v$），必须保证目标组的拓扑序严格大于源组（$t_{g_u} < t_{g_v}$）。这一个不等式就能从数学上 100% 封杀掉前文提到的 `Group(AC) <-> Group(B)` 死锁环！
- **硬件容量约束**：同一个组 $k$ 内所有同时存活的中间张量与累加器总大小，不得超过硬件片上 SRAM / 寄存器配额：$\sum_{u: g_u = k} \text{Footprint}(u) \le \text{SRAM}_{\max}$。

#### 3. 两阶段流水线（IREE 典型做法）

1. **只读规划阶段（Planning）**：在完全不修改 MLIR IR 的前提下，构造轻量 Proxy DAG，跑带记忆化的递归 DP、最小割图划分或 ILP 求解，产出每个 Op 的 `groupId`。
2. **确定性改写阶段（Materialization）**：拿着算好的分组表，运行一次确定性 Pass：先把同组算子圈进同一个 `DispatchRegion` 容器，或者直接调用 `linalg::fuseElementwiseOps` / `tileConsumerAndFuseProducers` 一次性生成融合后循环。

```mermaid
flowchart LR
    IR["原始 MLIR (tensor 值语义)"] --> A["Stage 1: 只读规划器 (Analysis)"]
    subgraph Plan["Planning 内部 (零 IR 修改)"]
        direction TB
        P1["提取轻量依赖 DAG 与访存字节数"] --> P2["DP / 图划分 / ILP 评估:\n• 纵向/横向融合收益\n• Rematerialization 重计算收益\n• 缩点判环 + SRAM 容量检查"]
        P2 --> P3["生成确定性分组方案 Fusion Plan"]
    end
    A --> Plan --> B["Stage 2: 确定性物化 (Materialization)"]
    B --> Out["融合后 MLIR (DispatchRegion / Fused Loops)"]

    style A fill:#eff6ff,stroke:#2563eb
    style B fill:#f0fdf4,stroke:#16a34a
```

---

### 3.3 方案三：IR Clone + 分支搜索（Beam Search / MCTS）与 Transform Dialect

#### 1. 什么是 MLIR Transform Dialect？

在做高性能矩阵乘或卷积内核时，**算子融合（Fusion）** 和 **循环分块（Tiling）**、**向量化（Vectorization）** 是强耦合的——切块大小 $(M_t, N_t, K_t)$ 不同，能放进 SRAM 里一起融合的算子数量就不同！

MLIR 为此专门引入了 **Transform Dialect**：把“怎么做优化调度”本身也写成一段 IR（相当于调度脚本），去精准操纵被优化的计算 IR：

```mlir
// 示例：Transform Dialect 调度脚本（指挥对 linalg 算子做 Tile-and-Fuse）
transform.named_sequence @__transform_main(%arg0: !transform.any_op {transform.readonly}) {
  %consumer = transform.structured.match ops{["linalg.generic"]} in %arg0
  // 1. 先对消费者按 [64, 64] 分块，生成外层并行循环
  %tiled_op, %forall_op = transform.structured.tile_using_forall %consumer tile_sizes [64, 64]
  // 2. 自动追查上游生产者 (如 MatMul)，将其对应小块拉进 %forall_op 循环内部融合!
  %producer = transform.structured.match ops{["linalg.matmul"]} in %arg0
  %fused_op, %new_loop = transform.structured.fuse_into_containing_op %producer into %forall_op
  transform.yield
}
```

#### 2. 束搜索（Beam Search）、MCTS 与 Alpha-Equivalence 结构哈希

面对多种 Tile Size 与 Fusion 顺序组合，如果子图规模不大，可以直接做树搜索：

- **状态隔离**：在分支点利用 `Operation::clone()` 克隆热点函数或子 `Region`（建议放在独立 `MLIRContext` 沙箱中以免污染全局类型表，或在确认后清理）。
- **Beam Search（束搜索）**：设定束宽 $K$（例如 $K=4$），每一层展开所有合法调度分支后，只保留 Cost Model 评分最好的前 $K$ 个状态进入下一层，避免组合爆炸。
- **MCTS（蒙特卡洛树搜索）**：当搜索树更深、静态 Cost Model 不够准需要真实编译跑分时，利用 **UCT 公式**平衡“深挖已知高分路径（Exploit）”和“探索未知冷门融合组合（Explore）”：
  $$\text{UCT}(v_i) = \frac{W_i}{N_i} + c \sqrt{\frac{\ln N_{\text{parent}}}{N_i}}$$
- **Alpha-Equivalence 结构哈希去重**：在 MLIR 中，两条不同融合顺序到达的等价 IR，里面的 SSA 值名字可能一个是 `%0, %1`，另一个是 `%2, %3`。计算 IR 结构哈希时必须忽略具体的内存地址和 SSA 编号，只按“拓扑访问顺序 + Op 名称 + 属性类型”做规范化哈希，从而剪掉重复分支！

```graphviz
digraph BeamSearchTree {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  Root [label="初始子图 IR\n(Alpha-Hash: H0)", fillcolor="#eff6ff", color="#2563eb"];

  S1A [label="分支 1: Fuse(A,B)\nCost=7 | Hash: H1", fillcolor="#f0fdf4", color="#16a34a"];
  S1B [label="分支 2: Tile[64]+Fuse(B,C)\nCost=5 | Hash: H2", fillcolor="#dcfce7", color="#15803d", penwidth=2];
  S1C [label="分支 3: Tile[128] 仅分块\nCost=12 | Hash: H3\n[Beam K=2 淘汰!]", fillcolor="#f1f5f9", color="#94a3b8", style="dashed,rounded,filled"];

  S2A [label="继续 Fuse C\nCost=6 | Hash: H4", fillcolor="#f0fdf4", color="#16a34a"];
  S2B [label="继续拉入 A 融合\nCost=3 | Hash: H5 ★最优", fillcolor="#bbf7d0", color="#15803d", penwidth=2];
  S2Dup [label="另一顺序到达相同 IR\nHash: H4 (哈希去重剪枝!)", fillcolor="#fefce8", color="#ca8a04", style="dotted,rounded,filled"];

  Root -> S1A [label=" Clone+P1"];
  Root -> S1B [label=" Clone+P2"];
  Root -> S1C [label=" Clone+P3"];

  S1A -> S2A [label=" Clone+P4"];
  S1B -> S2Dup [label=" 路径重叠"];
  S1B -> S2B [label=" Clone+P5"];
}
```

---

### 3.4 方案四：留在 Greedy Driver 内的工程缓解规范

如果当前只能用 `GreedyPatternRewriteDriver`，务必严格遵守下面这四条流水线铁律：

```mermaid
flowchart LR
    P1["Pass 1: 高收益宏融合<br/>MatMul+Bias+GeLU / FlashAttention<br/>(高 PatternBenefit)"] --> P2["Pass 2: 通用逐元素/PC 融合<br/>linalg.generic 融合<br/>(中 PatternBenefit)"]
    P2 --> P3["Pass 3: 规范化 & 折叠<br/>Canonicalization + CSE + DCE"]
    P3 --> P4["Pass 4: One-Shot Bufferize<br/>tensor 值语义 -> memref 内存"]
    P4 --> P5["Pass 5: 最终降级 Lowering<br/>scf.for / vector / llvm"]

    style P1 fill:#dcfce7,stroke:#16a34a,stroke-width:2px
    style P2 fill:#eff6ff,stroke:#2563eb
    style P3 fill:#fefce8,stroke:#ca8a04
    style P4 fill:#fff7ed,stroke:#ea580c
    style P5 fill:#f3e8ff,stroke:#9333ea
```

1. **Pass 显式分层（Staging）**：绝不把宏融合、通用逐元素融合和细粒度拆分混进同一个 `RewritePatternSet`。
2. **用 `PatternBenefit` 保护大模式**：复合模式（匹配 3~4 个 Op）的 `benefit` 设为 `10`，二元融合设为 `5`，通用化简设为 `1`。
3. **选对遍历方向**：在嵌套表达式（如 `C(B(A(x)))`）中，默认的 Bottom-Up 遍历通常先从最外层根 `C` 开始尝试匹配，更容易抓到包裹整个子图的大 Pattern。
4. **融合完成前严禁提前 Bufferize 或 Lower**：把 `tensor` 的纯值语义和 `linalg` 的高层语义完整保留到所有 Fusion Pass 跑完之后！

---

## 四、LLVM 底层内存基础设施深度剖析：`llvm::TrailingObjects` 与 `mlir::Operation`

前面我们讲了各种递归搜索与图规划算法。现在思考一个底层工程问题：**为什么同样是写编译器搜索器，有人跑一张 5000 节点的图只需 2 毫秒，而有人却卡死在内存分配和指针跳转上？**

答案就藏在语音里常被误听成 _"training object"_ 的 LLVM 核心黑科技——**`llvm::TrailingObjects`（尾随对象机制）** 之中。

### 4.1 硬件第一性原理：CPU Cache Line 与指针追逐噩梦

现代 CPU 的计算单元与主内存（DRAM）之间速度相差上百倍，全靠几级极小但极快的高速缓存（L1/L2/L3 Cache）顶着：

- **Cache Line（缓存行）**：CPU 从内存读数据时，每次固定拉取连续的 **64 字节**（以主流 x86/ARM64 为例）。
- **Spatial Locality（空间局部性）**：如果你把需要一起用到的字段紧挨着放在同一个 64 字节区间里，CPU 读第一个字段时，顺手就把后面所有字段全带进了 L1 Cache，后续访问几乎 **0 延迟**！
- **Pointer Chasing（指针追逐）**：如果你用传统 C++ 的 `std::vector` 存一个算子的变长属性与操作数：
  ```cpp
  struct NaiveOp {
    Metadata meta;                 // 堆块 1（主对象）
    std::vector<Operand> operands; // 内部 ptr 指向堆块 2 (另加 24B 头部)
    std::vector<Attribute> attrs;  // 内部 ptr 指向堆块 3 (另加 24B 头部)
    std::vector<Region*> regions;  // 内部 ptr 指向堆块 4 (另加 24B 头部)
  };
  ```
  1. 每建 1 个算子就要触发 **4 次独立的 `malloc`**（伴随全局锁竞争和每次十余字节的堆管理头浪费）；
  2. 4 块内存散落在虚拟地址空间的不同角落，编译器 Pass 遍历时沿着指针跳一次就触发一次 **Cache Miss（缓存未命中）**，CPU 只能干等几百个时钟周期！

### 4.2 `llvm::TrailingObjects` 源码级原理拆解

`llvm::TrailingObjects` 的核心思想只有一句话：**只申请一次连续堆内存，把主对象和它后面跟着的若干个长度动态变化的数组，从低地址到高地址严丝合缝地拼成一整块！**

```graphviz
digraph TrailingVsVector {
  rankdir=LR;
  node [shape=record, fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  subgraph cluster_naive {
    label="传统 std::vector：4 次 malloc + 指针追逐 + 易发生 Cache Miss";
    style="rounded,filled";
    fillcolor="#fef2f2";
    color="#dc2626";

    N_Obj [label="{NaiveOp (堆块 1)|meta|vec_ops (ptr, size, cap)|vec_attrs (ptr, size, cap)}", fillcolor="#fee2e2", color="#dc2626"];
    N_Ops [label="{堆块 2 (随机堆地址)|Operand 0|Operand 1|...}", fillcolor="#ffffff", color="#ef4444"];
    N_Attrs [label="{堆块 3 (另一处随机地址)|Attr 0|Attr 1}", fillcolor="#ffffff", color="#ef4444"];

    N_Obj -> N_Ops [label=" 指针跳转 1 (可能 Miss)"];
    N_Obj -> N_Attrs [label=" 指针跳转 2 (可能 Miss)"];
  }

  subgraph cluster_trailing {
    label="llvm::TrailingObjects：1 次分配 + 连续紧邻 (大概率命中同一 L1 Cache Line!)";
    style="rounded,filled";
    fillcolor="#f0fdf4";
    color="#16a34a";

    T_Mem [label="{单块连续内存 (仅 1 次分配，主对象里不存任何数组指针!)|CompactOp 本体\n(numOperands, numAttrs)|[编译期推导 Padding]|Operand 0 | Operand 1 | ...|[编译期推导 Padding]|Attr 0 | Attr 1}", fillcolor="#dcfce7", color="#16a34a"];
  }
}
```

初学者可能会问：“C 语言里不是有柔性数组 `int data[];` 吗？为什么 LLVM 要写几百行 C++ 模板来造 `TrailingObjects`？”原因有三个：

1. C 柔性数组只能有**1 个**且必须放在结构体最后，而算子往往需要 **3~4 段**各自独立的变长数组紧挨着排列；
2. 后一段数组的起始地址，不仅取决于前一段数组的动态长度，还必须满足自身的**硬件内存对齐（Alignment）**；
3. C++ 非平凡对象需要精确调用构造函数与保持类型安全。

下面我们拆解 `llvm::TrailingObjects` 的四大精妙设计：

#### 1. CRTP + 变参模板 + `OverloadToken<T>` 标签分发

- **CRTP（奇异递归模板模式）**：主类私有继承 `llvm::TrailingObjects<MyOp, TrailingT1, TrailingT2, ...>`，把自身类型 `MyOp` 作为第一个模板参数传给基类。这样基类无需虚函数表（省去 8 字节 `vptr` 和间接调用开销），在编译期就能静态强转 `static_cast<const MyOp *>(this)` 访问子类成员！
- **为什么需要 `OverloadToken<T>`？**
  要算出第 2 段数组 `T2` 从哪开始，基类必须向子类询问“第 1 段数组 `T1` 有多少个元素”。因为 C++ 不允许仅靠返回类型不同来重载函数，也不想在类里额外引入虚函数，LLVM 设计了一个空标签结构体 `template <typename T> struct OverloadToken {}`，让子类只需实现：
  ```cpp
  size_t numTrailingObjects(OverloadToken<Operand>) const { return numOperands; }
  ```
  当参数传入不同的空标签类型时，编译器在编译期静态派发到对应的重载函数，**零运行时成本**！

#### 2. 内存对齐公式手算与 `static_assert` 保护

假设 `MyOp` 本体占 $32$ 字节（对齐度 `alignof = 8`），后面依次跟着：

- 第 1 段：`uint32_t` 数组（`sizeof = 4, alignof = 4`），假设运行时有 $n_1 = 1$ 个元素；
- 第 2 段：`uint64_t` 数组（`sizeof = 8, alignof = 8`），假设运行时有 $n_2 = 2$ 个元素。

`TrailingObjects` 内部的字节偏移公式 `alignTo(offset, align)` 为：

$$\text{alignedOffset} = (\text{offset} + \text{align} - 1) \ \& \ \sim(\text{align} - 1)$$

我们来手算一遍每个区域的偏移：

- `MyOp` 占据 `[0, 32)`；
- 第 1 段 `uint32_t` 对齐到 $4$ 的倍数 $\to$ 从偏移 `+32` 开始，1 个元素占 4 字节，占据 `[32, 36)`；
- 第 2 段 `uint64_t` 必须对齐到 $8$ 的倍数！此时 `36` 不是 8 的倍数，公式算出 `alignTo(36, 8) = 40`！自动插入 **4 字节 Padding** `[36, 40)`，随后 2 个 `uint64_t` 占据 `[40, 56)`；
- `totalSizeToAlloc<uint32_t, uint64_t>(1, 2)` 精确返回 **$56$ 字节**！（注意：在本文第六节的 C++17 实战程序里，我们将亲手编译运行并打印出 `+32B` 和 `+40B` 这两个地址偏移实测值！）
- 同时，基类在编译期执行 `static_assert`，**强制要求 `alignof(MyOp) >= alignof(Ti)`**，防止整块内存首地址对齐不够导致尾随数组越界错位。

#### 3. 一次分配 + Placement New 就地构造 + 零指针 $O(1)$ 寻址

调用 `totalSizeToAlloc` 算出总字节数后，向分配器只申请一次内存 `mem`，在 `mem` 首地址用 **`new (mem) MyOp(...)`（Placement New）** 原地构造主对象，再用 `getTrailingObjects<T>()` 拿到各段指针原地构造元素。注意：**主对象里没有保存任何指向尾部数组的指针**，每次调用 `getTrailingObjects<T>()` 都是从 `this` 指针做编译期展开的步长偏移加法，直接 $O(1)$ 定位！

#### 4. 使用 `llvm::TrailingObjects` 的三大工程铁律

1. **构造函数必须设为 `private`**：绝不能让外部在栈上写 `MyOp op;` 或用普通 `new MyOp()` 创建对象（那样尾部根本没有预留空间，一访问就内存越界崩溃！），必须强制通过静态工厂方法 `MyOp::create(...)` 创建。
2. **基类对齐度守卫**：如果主类本身只有几个 `uint32_t` 成员（`alignof = 4`），但尾部放了 `uint64_t` 或指针（`alignof = 8`），必须给主类加上 `alignas(8)` 或 `alignas(alignof(uint64_t))`。
3. **尾随对象的析构责任**：由于尾随对象是 `Placement New` 构造在裸内存上的，C++ 默认析构 `~MyOp()` **不会自动调用尾随数组元素的析构函数**！如果尾随类型非平凡析构（如包含智能指针），必须自己在销毁函数里手动逆序调用 `~T()`；或者像 MLIR 一样把元素做成轻量 POD 并配合 `BumpPtrAllocator` 直接整片丢弃。

---

### 4.3 MLIR `mlir::Operation` 的极致扩展：前置区 + 主对象 + 尾随区

如果你以为 `TrailingObjects` 只把数据塞在对象“后面”，那就低估了 MLIR 设计者的极致追求。**`mlir::Operation`** 直接在同一个连续内存块里搞出了**“前置负偏移区 + 主对象区 + 尾随正偏移区”**三段一体布局！

为什么要大费周章把算子的输出结果（`OpResult`）倒着摆在 `Operation*` 指针的**前面（低地址）**？
设想一下：在 MLIR 编译器里，一个指令序列到处都在传递 `mlir::Value`（SSA 值）。每次拿到一个 `Value` 调用 `val.getDefiningOp()` 查“你是哪个算子算出来的”时：

- **笨办法**：在每个 `OpResult` 对象里面存一个 8 字节的 `Operation *owner;` 回指指针。如果一个程序有 100 万个算子结果，光存回指指针就要白白烧掉 **8 MB 珍贵的 Cache 空间**！
- **MLIR 的神级办法**：把最多前 6 个结果（`InlineOpResult`，编号 0..5，各自仅占极小字节且知道自己的索引号 `index`）紧贴着 `Operation` 头部向前倒排；如果一个算子有第 7 个及以上的超多输出（`OutOfLineOpResult`），才在更前面加一段带索引表的结果块。
  于是，`Value::getDefiningOp()` 根本不需要读任何回指指针：**它直接看自己编号是第几个 `InlineOpResult`，往高地址加上固定步长偏移，瞬间 $O(1)$ 算回 `Operation*` 指针！**

```graphviz
digraph MLIROpMemoryLayout {
  rankdir=TB;
  node [shape=record, fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  Mem [label="{<out> 前置负偏移区 (低地址：向后倒排!)\nOutOfLineOpResult[N..6] + InlineOpResult[5..0]|<op> 主对象区 (this 指针精确指向这里!)\nmlir::Operation 本体 (ilist 节点 / Location / OpName / Block*)|<trail> 尾随正偏移区 (高地址：TrailingObjects 管理)\nOperandStorage + BlockOperand[] + Region[] + OpProperties}", fillcolor="#eff6ff", color="#2563eb"];

  Note1 [label="神级省内存：InlineOpResult 不存 8B 的 Operation* 回指指针!\nValue::getDefiningOp() 直接按结果编号往高地址偏移 O(1) 算回 Operation*", shape=box, style="filled,rounded", fillcolor="#f0fdf4", color="#16a34a"];
  Note2 [label="高 Cache 命中率 & 动态扩容：\nOperandStorage 初始紧贴主对象；若后期 setOperands 超出初始容量，再平滑迁往动态缓冲区", shape=box, style="filled,rounded", fillcolor="#fefce8", color="#ca8a04"];

  Mem:out -> Note1 [style=dashed, color="#16a34a"];
  Mem:trail -> Note2 [style=dashed, color="#ca8a04"];
}
```

| 内存区域（低地址 $\to$ 高地址） | 存放内容                                                                         | 工程目的与性能红利                                                                                                       |
| :------------------------------ | :------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------- |
| **前置区（负偏移）**            | `OutOfLineOpResult` + `InlineOpResult`（最多 6 个内联）                          | 绝大多数算子输出不超过 6 个，省去每个结果 8 字节 `Operation*` 回指指针；`getDefiningOp()` 只需偏移计算 $O(1)$ 找回主人。 |
| **主对象区（`this`）**          | `Operation` 本体（`ilist` 链表指针、所属 `Block*`、`Location`、`OperationName`） | 节点核心身份元信息；紧邻前后区共享缓存行。                                                                               |
| **尾随区（`TrailingObjects`）** | `OperandStorage`、`BlockOperand`、`Region`、`OpProperties`                       | 遍历算子输入、控制流后继块与内置属性时大概率命中同一条 L1 Cache Line；支持后期动态扩容操作数。                           |

---

## 五、面向海量 Fuse 计算：让搜索与改写“廉价化”的八大核心武器

理解了 `TrailingObjects`，现在把它放进“大规模算子融合递归搜索”的完整工程语境里。LLVM 与 MLIR 生态通过**底层内存与数据结构层（4 大武器）**和**上层搜索与改写层（4 大降本杀招）**，把原本昂贵的搜索计算彻底压扁成微秒级操作。

### 5.1 底层内存与数据结构层四大武器

#### 武器 1：`BumpPtrAllocator`（Arena 线性分配器）——把内存分配退化成一条加法指令

系统通用分配器（`malloc`/`free` 或 `jemalloc`）必须考虑多线程安全、任意顺序释放、空闲链表合并与碎片整理，每次分配需要几十上百条指令。
而编译器在跑一个 Fuse 搜索 Pass 时，产生的海量临时图节点有一个极度规律的生命周期：**一起生，一起死**！

- **`BumpPtrAllocator` 工作方式**：提前向系统批发一大块连续内存（称为 **Slab**，如 4KB $\to$ 8KB $\to$ 16KB 指数增长），内部只维护 `CurPtr` 和 `EndPtr` 两个指针。
- **分配动作（Bump Pointer，指针碰撞）**：把 `CurPtr` 按所需对齐度往上圆整，检查剩余空间够不够，然后 `CurPtr += size;` 直接返回——**无锁、无链表搜索，通常 3~5 条机器指令完成**！
- **释放动作**：单次 Fusion 探索结束，调用 `allocator.Reset()`，直接把 `CurPtr` 拨回起点（释放多余 Slab），**几百上千个节点一瞬间全部清零回收**，零内存泄漏风险、零析构遍历开销！

#### 武器 2：`StorageUniquer`（不可变对象全局驻留 / Flyweight 享元模式）

在算子融合搜索里，即使两个分支生成的中间算子结构不同，它们携带的**张量类型**（如 `tensor<1024x1024xf16>`）和**常量属性 / 仿射映射**（`AffineMap`）往往是高度重复的。

- MLIR 的 `MLIRContext` 内部维护了一个线程安全的 **`StorageUniquer`**，对所有 **`Type`** 和 **`Attribute`** 做全局哈希去重且强制**不可变（Immutable）**。
- **带来的巨额红利**：
  1. 相同类型全系统只存一份，对比两个类型是否相等不用递归比对字段，**直接比对两个指针地址 `t1 == t2`（1 条指令 $O(1)$）**；
  2. 多线程并发跑 Function Pass 时，只读共享且无需加锁拷贝元数据，复制算子元信息永远只是复制一个 8 字节指针！

#### 武器 3：侵入式链表 `llvm::ilist` —— $O(1)$ 零拷贝算子迁移

当你决定把本来散落在不同位置的 5 个算子合并进一个新的 `DispatchRegion` 时，如果用 `std::vector<Op>` 或 `std::list<Op>`：

- `std::list` 每次插入都会堆分配一个 `ListNode{prev, next, payload}` 包装盒；
- `std::vector` 搬移中间元素要整体移动内存。

而 MLIR 的 `mlir::Operation` 直接继承了 **`llvm::ilist_node_with_parent`**，属于**侵入式链表（Intrusive List）**，并配合**哨兵节点（Sentinel）**消除头尾空指针分支判断：

- `prev` 和 `next` 指针**直接长在 `Operation` 对象自己的头部**，零额外包装盒分配！
- 调用 `op->moveBefore(targetBlock, targetIt)` 时，底层执行的是链表局部断链重连（`splice`），只需要修改前后共 **4 个指针**，就能在 **$O(1)$ 时间内把算子原地摘下来挂进融合块里**——既不重新分配内存，也不重建内部的 `OperandStorage` 和 `TrailingObjects`！

#### 武器 4：`SmallVector<T, N>` 与 `PointerIntPair` —— 榨干栈空间与指针空闲位

- **`SmallVector<T, N>`（与 `SmallVectorImpl<T>&` 接口规范）**：
  在算子依赖分析中，95% 以上的算子只有 1~4 个输入或用户。`SmallVector<Value, 4>` 直接在函数栈帧里内置了一块可放 4 个元素的数组，绝大多数情况**零堆分配、缓存极热**；只有极少数超多参数的 `Concat` 算子才会自动无缝扩容到堆上。（小技巧：LLVM 工程规范建议函数传参写 `SmallVectorImpl<T>&` 而不是写死 `SmallVector<T, 4>&`，这样可以兼容任意 `N` 的调用方！）
- **`PointerIntPair<PtrTy, IntBits, IntTy>` 与 `PointerUnion`**：
  在 64 位架构下，只要对象按 8 字节对齐（`alignof >= 8`），其内存地址的**最低 3 个二进制位（bit 0~2）永远是 `000`**！LLVM 通过 `PointerLikeTypeTraits` 榨干这几个“白白浪费”的空闲位，把融合分组标记、访问状态枚举甚至“究竟是 `Value` 还是 `Operation*`”直接塞进指针低位里！一个 8 字节变量同时携带指针与状态枚举，把结构体体积和内存带宽压到极致。

```graphviz
digraph LowLevelTricks {
  rankdir=TB;
  node [shape=record, fontname="sans-serif", fontsize=10];

  subgraph cluster_ilist {
    label="1. 侵入式链表 llvm::ilist：无包装盒分配 + moveBefore() 仅改 4 个指针 O(1) 迁移";
    style="rounded,filled"; fillcolor="#eff6ff"; color="#2563eb";
    Sent [label="{Sentinel 哨兵|prev \| next}", fillcolor="#dbeafe"];
    OpA [label="{Op A 本体|prev \| next \| payload}", fillcolor="#ffffff"];
    OpB [label="{Op B 本体 (原地摘链!)|prev \| next \| payload}", fillcolor="#dcfce7", color="#16a34a"];
    OpC [label="{Op C 本体|prev \| next \| payload}", fillcolor="#ffffff"];
    Sent -> OpA -> OpB -> OpC;
  }

  subgraph cluster_pip {
    label="2. PointerIntPair：8 字节指针低 3 位位压缩 (0 额外内存带宽)";
    style="rounded,filled"; fillcolor="#fefce8"; color="#ca8a04";
    pip [label="{64-bit Tagging Pointer (总共仅占 8 字节!)|bit 63 ... bit 3：真实 8 字节对齐地址 (Op* / Block*)|bit 2 ... bit 0：偷塞 3 bit 状态标记 (如: IsFused / Visited / Direction)}", fillcolor="#fef9c3"];
  }
}
```

---

### 5.2 上层搜索与改写层四大降本杀招

有了极速的底层内存积木，上层算法绝不能再去傻傻地 `Operation::clone()` 整个子图：

#### 杀招 1：用紧凑代理图（Proxy DAG）替代真实 IR Clone

**这是收益最大的一条架构原则！**
在算子融合的组合评估阶段，搜索器根本不需要知道算子内部的精细 SSA 区域、源码调试信息 `Location` 或几十个复杂属性。

- 先只读遍历一遍 MLIR，把每个算子压成一个极轻量的 **POD 结构体（ProxyNode）**，全部紧凑地摆在 `BumpPtrAllocator` 或连续数组里，只保留：`opId`、算子类型枚举、访存字节数 `memoryBytes`、计算周期 `computeCycles`、以及后继用户列表。
- 所有的 DP、图划分、环路检测和记忆化搜索**100% 在这片只有几 KB 大小的连续整数数组上狂飙**（完全装进 CPU L1 Cache！），只在算出唯一的全局最优方案后，才回过头对真实的 MLIR 执行**唯一一次**改写！

#### 杀招 2：事务型重写 + 增量回滚（Undo Log）

如果某些规则的合法性检查实在太复杂（例如必须依赖真实的 `AffineMap` 边界推导或 `Linalg` 接口校验，没法纯靠代理图算出来），参考 MLIR **`DialectConversion` 框架中 `ConversionPatternRewriter` 的 Rollback（回滚）模式**：

- 每次试探性变形时，不物理释放旧算子，而是把变更动作（比如 `MoveOpAction`、`ReplaceUsesAction`、`CreateOpAction`）压入一个轻量的 **Undo Action 栈**（配合 `RewriterBase::Listener` 自动捕获 IR 变更事件）。
- 一旦某条分支验证失败或 Cost 变差，直接按逆序把 Undo Action 弹栈恢复，**比全量克隆 IR 快几个数量级**！（注：在 MLIR 工业实践中，确定性单向降级 Pass 通常选效率更高的 No-Rollback 模式，而带试探的转换或搜索场景则非常适合 Undo Log 事务模型。）

#### 杀招 3：延迟物化（Lazy Materialization / 逻辑分组）

参考 Google **IREE** 的做法：在确定融合边界的阶段，**绝不急着把两个算子真正融合并 Lower 成复杂的嵌套 `scf.for` 循环代码**，因为一旦物化出循环体，节点数瞬间膨胀十倍！正确的节奏是先仅仅在逻辑上打上 Group ID，或用轻量容器算子（如 `flow.dispatch.region`）框起融合边界；等所有调度策略稳定下来，最后再统一执行循环物化。

#### 杀招 4：结构哈希去重（Hash-Consing / 规范化状态编码）

不同搜索路径常常会在中途撞车（比如先融 `A+B` 再拉 `C`，与先融 `B+C` 再拉 `A`，在分组划分上得到的都是同一个集合 `{A, B, C}`）。对分组状态做**规范化编号重映射（Canonical Remapping）+ 哈希表缓存（Memoization）**，能把大量同构重复状态在 $O(1)$ 时间内直接剪枝！

把这八大武器串联起来，就构成了一座极速运转的**零 Clone Fusion 搜索工厂**：

```mermaid
sequenceDiagram
    participant IR as 真实 MLIR IR
    participant Arena as BumpPtrAllocator (线性池)
    participant Proxy as Proxy DAG (TrailingObjects 连续布局)
    participant Planner as 零 Clone 搜索器 (Memo + 判环)
    participant Mat as 确定性物化 Pass

    IR->>Arena: 1. 分配全部 ProxyNode (指针碰撞 O(1)，零 malloc)
    IR->>Proxy: 2. 只读提取特征与拓扑边 (零 Operation::clone)
    loop 探索全局最优分组方案
        Planner->>Proxy: 读取紧凑数组 (极高 L1 Cache 命中率)
        Planner->>Planner: Kahn 拓扑判环 (拦截菱形死锁) + 哈希去重剪枝
    end
    Planner->>Mat: 3. 输出唯一最优 Group 划分方案
    Mat->>IR: 4. 利用 llvm::ilist::moveBefore() 原地摘链装入 DispatchRegion (仅改写 1 次!)
    Arena->>Arena: 5. Reset() 一键清零整片内存池
```

---

## 六、完整可运行 C++17 工程实战：手写 `TrailingObjects` + 零 Clone 全局融合规划器

纸上得来终觉浅。下面我们不依赖外部庞大的 LLVM 编译环境，用标准 **C++17** 从零实现一个麻雀虽小、五脏俱全的实战程序，把本文的核心机制全部跑通验证：

1. **`MiniBumpPtrAllocator`**：支持 Slab 扩容、2 的幂次内存对齐碰撞与 `reset()` 整池回收；
2. **`MiniTrailingObjects`**：完整实现 CRTP + 变参模板 + `OverloadToken<T>` 标签分发 + `static_assert` 对齐校验 + 自动计算含 Padding 的总字节偏移（刻意混合 `uint32_t` 与 `uint64_t` 展示自动 4 字节对齐填充！）；
3. **`GlobalFusionPlanner`（零 Clone 全局融合规划器）**：
   - 构造经典的**含残差跨边菱形图**（`MatMul(0) -> BiasAdd(1) -> GeLU(2) -> CastFP16(3)`，外加跨边 `0 -> 2`）；
   - 实现 **Kahn 拓扑排序判环**（自动拦截 `0` 和 `2` 强行融合却跳过 `1` 引发的死锁环）；
   - 对比**局部贪心基线**与**全局非破坏性递归搜索**的总硬件访存+计算代价，并打印搜索状态数与成环拦截统计！

### 6.1 完整 C++17 源码（可直接复制编译）

```cpp
#include <algorithm>
#include <cassert>
#include <cstdint>
#include <cstring>
#include <iostream>
#include <memory>
#include <new>
#include <tuple>
#include <type_traits>
#include <unordered_map>
#include <vector>

// ============================================================================
// Part 1: 迷你版 BumpPtrAllocator (Arena 线性内存池)
// ============================================================================
class MiniBumpPtrAllocator {
public:
  explicit MiniBumpPtrAllocator(size_t slabSize = 4096) : slabSize_(slabSize) {
    allocateNewSlab(slabSize_);
  }

  ~MiniBumpPtrAllocator() {
    for (void *slab : slabs_) {
      ::operator delete(slab);
    }
  }

  MiniBumpPtrAllocator(const MiniBumpPtrAllocator &) = delete;
  MiniBumpPtrAllocator &operator=(const MiniBumpPtrAllocator &) = delete;

  void *allocate(size_t size, size_t alignment) {
    assert((alignment & (alignment - 1)) == 0 && "alignment must be power of 2");
    uintptr_t cur = reinterpret_cast<uintptr_t>(curPtr_);
    uintptr_t aligned = (cur + alignment - 1) & ~(alignment - 1);
    size_t padding = aligned - cur;

    if (padding + size > static_cast<size_t>(endPtr_ - curPtr_)) {
      size_t needed = std::max(slabSize_, size + alignment);
      allocateNewSlab(needed);
      cur = reinterpret_cast<uintptr_t>(curPtr_);
      aligned = (cur + alignment - 1) & ~(alignment - 1);
    }

    curPtr_ = reinterpret_cast<char *>(aligned + size);
    totalAllocatedBytes_ += size;
    ++allocationCount_;
    return reinterpret_cast<void *>(aligned);
  }

  void reset() {
    // 保留第一块 Slab，释放多余 Slab，游标瞬间归零
    for (size_t i = 1; i < slabs_.size(); ++i) {
      ::operator delete(slabs_[i]);
    }
    slabs_.resize(1);
    curPtr_ = static_cast<char *>(slabs_[0]);
    endPtr_ = curPtr_ + slabSize_;
    totalAllocatedBytes_ = 0;
    allocationCount_ = 0;
  }

  size_t totalAllocatedBytes() const { return totalAllocatedBytes_; }
  size_t allocationCount() const { return allocationCount_; }
  size_t slabCount() const { return slabs_.size(); }

private:
  void allocateNewSlab(size_t bytes) {
    void *mem = ::operator new(bytes);
    slabs_.push_back(mem);
    curPtr_ = static_cast<char *>(mem);
    endPtr_ = curPtr_ + bytes;
  }

  size_t slabSize_;
  std::vector<void *> slabs_;
  char *curPtr_ = nullptr;
  char *endPtr_ = nullptr;
  size_t totalAllocatedBytes_ = 0;
  size_t allocationCount_ = 0;
};

// ============================================================================
// Part 2: 迷你版 TrailingObjects (CRTP + 变参模板 + 编译期对齐推导)
// ============================================================================
template <typename BaseTy, typename... TrailingTys>
class MiniTrailingObjects {
protected:
  template <typename T>
  struct OverloadToken {};

private:
  // 递归辅助：计算从 BaseTy 末尾到目标类型 TargetT 之间的总偏移（含对齐填充）
  template <typename TargetT, typename FirstT, typename... RestT>
  struct OffsetHelper {
    static size_t compute(const BaseTy *base, size_t curOffset) {
      size_t alignedOffset =
          (curOffset + alignof(FirstT) - 1) & ~(alignof(FirstT) - 1);
      if constexpr (std::is_same_v<TargetT, FirstT>) {
        return alignedOffset;
      } else {
        size_t count = base->numTrailingObjects(OverloadToken<FirstT>{});
        size_t nextOffset = alignedOffset + count * sizeof(FirstT);
        return OffsetHelper<TargetT, RestT...>::compute(base, nextOffset);
      }
    }
  };

  // 递归辅助：计算分配总字节数 (C++17 if constexpr 避免显式空特化)
  template <typename FirstT, typename... RestT>
  struct TotalSizeHelper {
    template <typename... Counts>
    static size_t compute(size_t curOffset, size_t firstCount, Counts... rest) {
      size_t alignedOffset =
          (curOffset + alignof(FirstT) - 1) & ~(alignof(FirstT) - 1);
      size_t nextOffset = alignedOffset + firstCount * sizeof(FirstT);
      if constexpr (sizeof...(RestT) == 0) {
        return nextOffset;
      } else {
        return TotalSizeHelper<RestT...>::compute(nextOffset, rest...);
      }
    }
  };

  // 编译期对齐校验：主对象对齐度不能低于任意尾随对象
  static constexpr bool checkAlignments() {
    return ((alignof(BaseTy) >= alignof(TrailingTys)) && ...);
  }

public:
  template <typename... Counts>
  static size_t totalSizeToAlloc(Counts... counts) {
    static_assert(checkAlignments(),
                  "BaseTy alignment must be >= every trailing type alignment");
    static_assert(sizeof...(Counts) == sizeof...(TrailingTys),
                  "Count arguments must match trailing types");
    return TotalSizeHelper<TrailingTys...>::compute(sizeof(BaseTy), counts...);
  }

  template <typename TargetT>
  TargetT *getTrailingObjects() {
    const BaseTy *base = static_cast<const BaseTy *>(this);
    size_t offset =
        OffsetHelper<TargetT, TrailingTys...>::compute(base, sizeof(BaseTy));
    return reinterpret_cast<TargetT *>(reinterpret_cast<char *>(this) + offset);
  }

  template <typename TargetT>
  const TargetT *getTrailingObjects() const {
    return const_cast<MiniTrailingObjects *>(this)->getTrailingObjects<TargetT>();
  }
};

// 演示一个在 BumpPtrAllocator 中使用 TrailingObjects 构造的轻量代理算子
// 刻意混合 uint32_t (align 4) 与 uint64_t (align 8) 以展示自动对齐填充
struct alignas(8) CompactProxyOp final
    : private MiniTrailingObjects<CompactProxyOp, uint32_t, uint64_t> {
  friend MiniTrailingObjects;

  uint32_t id;
  uint32_t numUsers;
  uint32_t numShapes;
  uint64_t computeCycles;
  const char *name;

  CompactProxyOp(uint32_t opId, const char *opName, uint32_t nUsers,
                 uint32_t nShapes, uint64_t cycles)
      : id(opId), numUsers(nUsers), numShapes(nShapes), computeCycles(cycles),
        name(opName) {}

  size_t numTrailingObjects(OverloadToken<uint32_t>) const { return numUsers; }

public:
  static CompactProxyOp *create(MiniBumpPtrAllocator &arena, uint32_t id,
                                const char *name,
                                const std::vector<uint32_t> &users,
                                const std::vector<uint64_t> &shapeBytes,
                                uint64_t cycles) {
    size_t bytes =
        totalSizeToAlloc<uint32_t, uint64_t>(users.size(), shapeBytes.size());
    void *mem = arena.allocate(bytes, alignof(CompactProxyOp));
    auto *op = new (mem) CompactProxyOp(
        id, name, static_cast<uint32_t>(users.size()),
        static_cast<uint32_t>(shapeBytes.size()), cycles);
    if (!users.empty()) {
      std::memcpy(op->getTrailingObjects<uint32_t>(), users.data(),
                  users.size() * sizeof(uint32_t));
    }
    if (!shapeBytes.empty()) {
      std::memcpy(op->getTrailingObjects<uint64_t>(), shapeBytes.data(),
                  shapeBytes.size() * sizeof(uint64_t));
    }
    return op;
  }

  const uint32_t *usersBegin() const { return getTrailingObjects<uint32_t>(); }
  const uint64_t *shapesBegin() const { return getTrailingObjects<uint64_t>(); }
};

// ============================================================================
// Part 3: 零 Clone 全局融合规划器 (含菱形环路合法性检测 + Hash-Consing 剪枝)
// ============================================================================
struct ProxyGraph {
  struct Edge {
    uint32_t from;
    uint32_t to;
    uint64_t tensorBytes; // 若未融合，写入 HBM + 读出 HBM = 2 * tensorBytes
  };

  std::vector<CompactProxyOp *> ops;
  std::vector<Edge> edges;
  std::vector<std::vector<uint32_t>> adj;

  void addEdge(uint32_t u, uint32_t v, uint64_t bytes) {
    edges.push_back({u, v, bytes});
    adj[u].push_back(v);
  }
};

class GlobalFusionPlanner {
public:
  explicit GlobalFusionPlanner(const ProxyGraph &g) : graph_(g) {
    n_ = static_cast<uint32_t>(g.ops.size());
    groups_.resize(n_);
    for (uint32_t i = 0; i < n_; ++i) groups_[i] = i;
  }

  // 检查当前分组方案是否合法：把同一 Group 缩点后，Group 之间必须仍为有向无环图(DAG)!
  // 这能自动拦截经典“菱形/跨边死锁”：如 A->B->C 且 A->C，若把 A 和 C 强行融合，
  // 则 Group(AC) -> Group(B) -> Group(AC) 形成死锁环！
  bool isGroupDAGValid(const std::vector<uint32_t> &grp) const {
    std::vector<std::vector<uint32_t>> gAdj(n_);
    std::vector<int> inDeg(n_, 0);
    std::vector<bool> active(n_, false);
    for (uint32_t u = 0; u < n_; ++u) active[grp[u]] = true;

    for (const auto &e : graph_.edges) {
      uint32_t gu = grp[e.from];
      uint32_t gv = grp[e.to];
      if (gu != gv) {
        gAdj[gu].push_back(gv);
        ++inDeg[gv];
      }
    }

    // Kahn 拓扑排序判环
    std::vector<uint32_t> q;
    uint32_t totalActive = 0;
    for (uint32_t g = 0; g < n_; ++g) {
      if (active[g]) {
        ++totalActive;
        if (inDeg[g] == 0) q.push_back(g);
      }
    }

    uint32_t visited = 0;
    for (size_t i = 0; i < q.size(); ++i) {
      uint32_t u = q[i];
      ++visited;
      for (uint32_t v : gAdj[u]) {
        if (--inDeg[v] == 0) q.push_back(v);
      }
    }
    return visited == totalActive;
  }

  // 硬件代价模型：
  // 1. 跨 Group 的边需要 HBM 读写 (2 * tensorBytes)；同 Group 边在片上 SRAM/寄存器完成 (0 外部访存)
  // 2. 引入宏观硬件指令奖励：BiasAdd(1)+GeLU(2) 同组带来额外指令级融合红利，模拟相位排序冲突
  uint64_t evaluatePlanCost(const std::vector<uint32_t> &grp) const {
    uint64_t cost = 0;
    for (uint32_t i = 0; i < n_; ++i) {
      cost += graph_.ops[i]->computeCycles;
    }
    for (const auto &e : graph_.edges) {
      if (grp[e.from] != grp[e.to]) {
        cost += 2 * e.tensorBytes; // HBM Write + HBM Read
      }
    }
    if (n_ >= 3 && grp[1] == grp[2]) {
      cost = (cost > 120) ? (cost - 120) : 0;
    }
    // 模拟单 Kernel 最大容量约束：每个 Group 最多容纳 3 个算子 (防寄存器溢出惩罚)
    std::vector<uint32_t> groupSize(n_, 0);
    for (uint32_t g : grp) ++groupSize[g];
    for (uint32_t c : groupSize) {
      if (c > 3) cost += 10000;
    }
    return cost;
  }

  // 演示“贪心局部重写”会如何掉进局部最优陷阱：先抓到 (0->1) 就立刻合并
  std::vector<uint32_t> runGreedyBaseline() const {
    std::vector<uint32_t> grp(n_);
    for (uint32_t i = 0; i < n_; ++i) grp[i] = i;
    if (n_ >= 2) grp[1] = grp[0];
    return grp;
  }

  // 全局非破坏性递归搜索（带规范化分组枚举与跨边判环拦截）
  void solveGlobalOptimal() {
    bestCost_ = UINT64_MAX;
    exploredStates_ = 0;
    prunedByHash_ = 0;
    rejectedByCycle_ = 0;
    memo_.clear();
    dfsAssign(0);
  }

  uint64_t bestCost() const { return bestCost_; }
  const std::vector<uint32_t> &bestGroups() const { return bestGroups_; }
  size_t exploredStates() const { return exploredStates_; }
  size_t prunedByHash() const { return prunedByHash_; }
  size_t rejectedByCycle() const { return rejectedByCycle_; }

private:
  uint64_t canonicalHash(const std::vector<uint32_t> &grp) const {
    std::vector<int> remap(n_, -1);
    int nextId = 0;
    uint64_t h = 14695981039346656037ULL;
    for (uint32_t g : grp) {
      if (remap[g] == -1) remap[g] = nextId++;
      h ^= static_cast<uint64_t>(remap[g]);
      h *= 1099511628211ULL;
    }
    return h;
  }

  void dfsAssign(uint32_t idx) {
    if (idx == n_) {
      uint64_t sig = canonicalHash(groups_);
      if (!memo_.emplace(sig, true).second) {
        ++prunedByHash_;
        return;
      }
      if (!isGroupDAGValid(groups_)) {
        ++rejectedByCycle_;
        return;
      }
      ++exploredStates_;
      uint64_t c = evaluatePlanCost(groups_);
      if (c < bestCost_) {
        bestCost_ = c;
        bestGroups_ = groups_;
      }
      return;
    }

    std::vector<uint32_t> candidateGroups;
    candidateGroups.push_back(idx);
    for (uint32_t prev = 0; prev < idx; ++prev) {
      uint32_t pg = groups_[prev];
      if (std::find(candidateGroups.begin(), candidateGroups.end(), pg) ==
          candidateGroups.end()) {
        candidateGroups.push_back(pg);
      }
    }

    for (uint32_t cand : candidateGroups) {
      groups_[idx] = cand;
      dfsAssign(idx + 1);
    }
    groups_[idx] = idx;
  }

  const ProxyGraph &graph_;
  uint32_t n_;
  std::vector<uint32_t> groups_;
  std::vector<uint32_t> bestGroups_;
  uint64_t bestCost_ = UINT64_MAX;
  std::unordered_map<uint64_t, bool> memo_;
  size_t exploredStates_ = 0;
  size_t prunedByHash_ = 0;
  size_t rejectedByCycle_ = 0;
};

int main() {
  MiniBumpPtrAllocator arena(4096);

  // 1. 测试 TrailingObjects 连续内存布局与对齐
  auto *op0 = CompactProxyOp::create(arena, 0, "MatMul", {1, 2}, {256, 512}, 200);
  auto *op1 = CompactProxyOp::create(arena, 1, "BiasAdd", {2}, {256}, 40);
  auto *op2 = CompactProxyOp::create(arena, 2, "GeLU", {3}, {256}, 60);
  auto *op3 = CompactProxyOp::create(arena, 3, "CastFP16", {}, {128}, 20);

  std::cout << "=== 1. BumpPtrAllocator + TrailingObjects 内存布局实测 ===\n";
  std::cout << "sizeof(CompactProxyOp) = " << sizeof(CompactProxyOp) << " bytes\n";
  std::cout << "op1 (1个uint32_t=4B) 地址 = " << static_cast<const void *>(op1)
            << ", users 偏移 = +"
            << (reinterpret_cast<const char *>(op1->usersBegin()) -
                reinterpret_cast<const char *>(op1))
            << "B, shapes(uint64_t) 偏移 = +"
            << (reinterpret_cast<const char *>(op1->shapesBegin()) -
                reinterpret_cast<const char *>(op1))
            << "B (自动跳过 4B Padding 对齐到 8 的倍数!)\n";
  std::cout << "4 个节点仅分配 " << arena.allocationCount()
            << " 次，总占用 " << arena.totalAllocatedBytes()
            << " bytes，使用 Slab 数 = " << arena.slabCount() << "\n\n";

  // 2. 构建经典菱形图:
  //    MatMul(0) -> BiasAdd(1) -> GeLU(2) -> CastFP16(3)
  //    且 MatMul(0) 直接跨边连向 GeLU(2)
  ProxyGraph g;
  g.ops = {op0, op1, op2, op3};
  g.adj.resize(4);
  g.addEdge(0, 1, 256); // 写+读 = 512
  g.addEdge(1, 2, 256); // 写+读 = 512
  g.addEdge(0, 2, 128); // 残差跨边: 写+读 = 256 (若强行把 0 和 2 合并但不包含 1，则会成环死锁!)
  g.addEdge(2, 3, 128); // 写+读 = 256

  GlobalFusionPlanner planner(g);

  auto greedyGrp = planner.runGreedyBaseline();
  uint64_t greedyCost = planner.evaluatePlanCost(greedyGrp);

  planner.solveGlobalOptimal();

  std::cout << "=== 2. 相位排序对比与菱形死锁合法性拦截实测 ===\n";
  std::cout << "贪心基线方案 (仅合并 {0,1}): Groups = [";
  for (size_t i = 0; i < greedyGrp.size(); ++i)
    std::cout << greedyGrp[i] << (i + 1 < greedyGrp.size() ? ", " : "");
  std::cout << "], 总代价 = " << greedyCost << "\n";

  std::cout << "全局最优方案 (0 Clone 搜索): Groups = [";
  const auto &best = planner.bestGroups();
  for (size_t i = 0; i < best.size(); ++i)
    std::cout << best[i] << (i + 1 < best.size() ? ", " : "");
  std::cout << "], 总代价 = " << planner.bestCost() << "\n";
  std::cout << "搜索统计: 合法探索状态=" << planner.exploredStates()
            << ", 哈希同构剪枝=" << planner.prunedByHash()
            << ", 跨边成环拦截=" << planner.rejectedByCycle() << "\n";

  arena.reset();
  std::cout << "\narena.reset() 后当前占用 = " << arena.totalAllocatedBytes()
            << " bytes (整池瞬间回收完毕)\n";
  return 0;
}
```

### 6.2 本地编译命令与实测输出

使用 `g++` 开启 `-std=c++17 -O2 -Wall -Wextra` 零警告编译并运行：

```bash
g++ -std=c++17 -O2 -Wall -Wextra fusion_lab.cpp -o fusion_lab && ./fusion_lab
```

实际运行输出如下：

```text
=== 1. BumpPtrAllocator + TrailingObjects 内存布局实测 ===
sizeof(CompactProxyOp) = 32 bytes
op1 (1个uint32_t=4B) 地址 = 0xbb584d47d2e8, users 偏移 = +32B, shapes(uint64_t) 偏移 = +40B (自动跳过 4B Padding 对齐到 8 的倍数!)
4 个节点仅分配 4 次，总占用 192 bytes，使用 Slab 数 = 1

=== 2. 相位排序对比与菱形死锁合法性拦截实测 ===
贪心基线方案 (仅合并 {0,1}): Groups = [0, 0, 2, 3], 总代价 = 1344
全局最优方案 (0 Clone 搜索): Groups = [0, 0, 0, 3], 总代价 = 456
搜索统计: 合法探索状态=8, 哈希同构剪枝=0, 跨边成环拦截=7

arena.reset() 后当前占用 = 0 bytes (整池瞬间回收完毕)
```

> [!TIP] 从实测数字里读懂工程细节
>
> 1. **`op1` 的字节偏移精准印证了对齐推导**：`CompactProxyOp` 占 32 字节，`users`（1 个 `uint32_t`，占 4 字节）在 `+32B ~ +36B`，而紧随其后的 `shapes`（`uint64_t` 要求 8 字节对齐）被编译期逻辑自动推到了 **`+40B`**，丝毫不差！
> 2. **零重复状态 + 自动拦截 7 种成环死锁**：在 4 个节点的 Bell 划分总数 $B_4 = 15$ 种划分中，因为规范化枚举天然避免了等价编号重复（故哈希同构剪枝显示为 0），Kahn 拓扑排序则精准拦截了 7 种因跨边 `0 -> 2` 导致的非法成环融合方案，最终从 8 种合法方案中选出了代价最低的 `[0, 0, 0, 3]`（456 vs 贪心基线的 1344，代价降低了约 **66%**），全程没有调用过一次 IR 节点克隆！

---

## 七、六道核心概念自查思考题（附参考解析）

学完后不妨遮住解析，自己测试一下是否真正掌握了这些关联知识：

1. **为什么 `GreedyPatternRewriteDriver` 默认使用 Bottom-Up 遍历序，而不是 Top-Down？在融合场景下有什么直觉优势？**
   > **参考解析**：在包含嵌套计算的表达式中，Bottom-Up（逆序扫描基本块）倾向于先访问消费者/外层根算子（如先看到 `C` 或 `BiasAdd`），它向上回溯输入时能一眼看到整棵子表达式树，从而更容易先匹配覆盖范围更大的复合 Pattern，减少“先把底层小算子拆改掉、破坏外层大模式”的概率。
2. **为什么在 MLIR 中，“过早做 One-Shot Bufferization”会直接杀死大量原本合法的算子融合？**
   > **参考解析**：`tensor` 采用纯值语义，无共享内存可变状态，算子间依赖完全透明，编译器可以放心地重排、融合甚至做 Rematerialization；一旦转换成 `memref` 引用语义，指令就变成了面向物理地址的 `load`/`store`。面对复杂的下标计算与指针别名（Alias），编译器很难证明两个写入不冲突，出于正确性保底只能放弃融合。
3. **在 E-Graph 提取（Extraction）阶段，为什么不能把普通树形 DP 直接套在饱和后的 E-Graph 上运行？**
   > **参考解析**：交换律、结合律或双向化简规则（如 `x * 2 <-> x << 1`）会让饱和后的 E-Graph 产生环状依赖（E-Class A 里的节点引用 E-Class B，B 里的节点又反过来引用 A）。普通递归树形 DP 遇环会无限死循环，必须改用“忽略成环子树路径的 Dijkstra/不动点提取”或“带无环顺序约束的 ILP 求解器”。
4. **为什么 `llvm::TrailingObjects` 要求主类的对齐度 `alignof(BaseTy)` 必须大于或等于所有尾随类型 `alignof(Ti)`？**
   > **参考解析**：`totalSizeToAlloc` 和 `getTrailingObjects<T>()` 都是基于“`this` 首地址已经满足最大对齐度”来从 `sizeof(BaseTy)` 向上计算相对偏移的。如果主类按 4 字节对齐分配到了一个 `0x...4` 的地址上，那么相对主类偏移 `+8` 字节的地址将是 `0x...C`（依然不是 8 的倍数！），会导致尾随的 `uint64_t` 或指针产生非对齐访问错误甚至硬件异常。
5. **在 `mlir::Operation` 中，把 `InlineOpResult` 倒着放在 `Operation` 指针前面（负偏移区）解决了什么性能痛点？**
   > **参考解析**：省去了在每一个 `OpResult` 对象里额外保存 8 字节 `Operation* owner` 回指指针的空间。调用 `Value::getDefiningOp()` 时，只需要读取结果自身的 0..5 编号直接往高地址加固定步长就能 $O(1)$ 算回所属 `Operation*`，大幅压缩了高频遍历 IR 时的 Cache 占用。
6. **在菱形图 `A -> B -> C` 且 `A -> C` 中，为什么把 `A` 和 `C` 融进同一个 Kernel 而把 `B` 留在外面是非法的？如果要消除跨边 `A -> C` 的访存，有哪些合法出路？**
   > **参考解析**：因为组间依赖会形成 `Group(AC) -> Group(B) -> Group(AC)` 的循环死锁，没有任何调度顺序能同时满足前后依赖。合法出路有三条：① 把 `A, B, C` 三者全部融进同一个 Group；② 若 `A` 极其廉价，对 `A` 做重计算（Rematerialization）同时融进 `B` 和 `C`；③ 放弃把 `A` 和 `C` 合组，改为只融合 `{A, B}` 或 `{B, C}`。

---

## 八、总结：带走这五条第一性原理直觉

1. **算子融合的本质是与“内存墙”抢带宽**：优化的目标是消除中间张量往返慢速 HBM 的读写，而不是盲目追求融合算子数量（要时刻警惕寄存器溢出与环路死锁）。
2. **贪心必陷局部最优，全局最优靠“非破坏性”或“先算后改”**：代数化简与局部多路等价选择用 **E-Graph**；大规模张量融合边界用 **分析与改写分离（Proxy DAG + DP/ILP）**；循环级联合调优用 **Transform Dialect + 搜索**。
3. **语义越高级，融合空间越大**：坚决把 `tensor` 值语义与高层方言保留到所有 Fusion 完成后，最后再做 Bufferization 与 Lowering。
4. **高性能编译器离不开连续内存哲学**：`llvm::TrailingObjects`、`mlir::Operation` 前置+尾随布局、`SmallVector` 与 `PointerIntPair` 的终极目的都是把相关数据塞进同一条 **64B Cache Line**，消灭指针追逐。
5. **零 Clone 搜索才是工程正解**：用 `BumpPtrAllocator` + `Proxy DAG` + `Hash-Consing` 在纯整数数组上跑完成千上万次递归分支，再用 `llvm::ilist::moveBefore()` 原地 $O(1)$ 摘链完成唯一一次真实 IR 改写。
