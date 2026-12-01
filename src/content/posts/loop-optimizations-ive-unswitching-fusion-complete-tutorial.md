---
author: hqu-little-boy
pubDatetime: 2026-12-01T06:30:00Z
title: 编译器循环优化完全指南：从硬件第一性原理、循环规范化、LICM/IVE/SCEV、依赖方向向量到算子融合与分块
featured: false
draft: false
tags:
  - 编译原理
  - 编译器优化
  - 循环优化
  - 归纳变量消除
  - 数据依赖分析
  - 循环融合
  - 深度学习编译器
  - MLIR
  - C++
  - 教程
description: 面向初学者与进阶者的编译器循环优化全链路深度指南（以 Cornell CS6120 Lecture 11 为起点，系统补齐背后必学的全部体系结构、分析理论与工业实践）。从 CPU 流水线/分支预测/SIMD/内存墙等硬件第一性原理出发，详解自然循环逆向识别、Loop Rotation（while 转 do-while）、Preheader/Latch/LCSSA 循环规范化；深入 LICM 传递不变性迭代标记、投机执行安全（isSafeToSpeculativelyExecute）、别名分析与标量提升、寄存器溢出陷阱；手把手推演 SSA φ-环归纳变量识别、SCEV {base,+,step} 标量演化、多级衍生 IV 强度削弱、LFTR 终止条件替换与有符号溢出边界；吃透数据依赖分析（RAW/WAR/WAW、Bernstein 条件、依赖距离与方向向量）这一所有循环变换的统一交通规则，进而打通 Loop Unswitching、Loop Peeling、Loop Fusion vs 逆操作 Loop Fission、Roofline 算术强度与深度学习 Kernel 融合、Loop Unrolling 多路累加器拆分打破 ILP 瓶颈、Loop Interchange 合法性边界与 Loop Tiling 缓存容量计算，最后对接 LLVM Loop Pass 管线与 MLIR scf/affine 方言；全文对每个首次出现的术语给出零门槛解释，配备 18 张 Graphviz 与 Mermaid 可视化图表，并在对应章节嵌入 7 份独立可编译运行的 C++17 实验源码与 10 道自查题。
---

> **导读**：在前面的 CS6120 系列教程中，我们已经拿下了程序优化的前三块基石：
> - [《编译器数据流分析完全指南》](/posts/data-flow-analysis-reaching-definitions-to-worklist-complete-tutorial/)：理解了数据如何在指令之间流动（可达定义、活跃变量、Worklist 算法）。
> - [《编译器全局控制流分析与优化完全指南》](/posts/global-control-flow-analysis-dominance-loops-licm-complete-tutorial/)：掌握了支配树（Dominator Tree）、支配边界（DF）与回边定义自然循环的骨架。
> - [《静态单赋值形式（SSA）与 Phi 节点插入完全指南》](/posts/ssa-static-single-assignment-phi-insertion-mlir-complete-tutorial/)：打通了现代编译器 IR（LLVM IR / MLIR / Bril）的 SSA 与 $\phi$ 节点机制。
>
> 但是，只停留在“知道某个优化把 `a[i]` 变成指针递增、把 `if` 搬出循环”远远不够。在真实工程中，你很快就会被一连串更深的问题追问：
> - 为什么编译器拿到 `while` 循环后，第一步往往先把它“拧”成 `if + do-while`（**Loop Rotation**）？什么叫 **LCSSA**？
> - 为什么条件分支里的 `a / b` 哪怕 `a, b` 都不变也不能随便外提到循环外？面对指针 `*p = ...` 和 `*q`，**别名分析（Alias Analysis）**怎么决定能不能做 **LICM 标量提升**？外提过多会不会把寄存器撑爆导致更慢？
> - 在 **SSA 形式**里没有 `i = i + 1`，编译器如何靠 $\phi$ 节点环和 **SCEV（标量演化）** 统一表达嵌套循环的多级归纳变量？把 `i < n` 改写成 `a_i < a_end`（**LFTR**）时，什么时候会因为整数溢出而出错？
> - 凭什么有的循环能**融合（Fusion）**、有的不能？为什么有些情况下编译器反其道而行之，非要把一个循环**裂变（Fission）**拆成两个？判断循环融合、循环交换是否合法的**统一数学交通规则（数据依赖方向向量）**到底是什么？
> - 循环展开只写 `sum += a[i] + a[i+1] + ...` 为什么在现代 CPU 上依然跑不满流水线？为什么深度学习编译器（MLIR / TVM / Triton）对 **Kernel 融合** 和 **Loop Tiling（分块）** 如痴如醉？
>
> 本文将以 **Cornell CS6120 Lecture 11（Loop Optimizations）** 为主干，把掌握循环优化所需涉及的**硬件体系结构直觉、控制流规范化、数据依赖数学理论、现代 LLVM/MLIR 工程实践**全部系统展开，对**每一个首次出现的专业术语**给出通俗解释，配备 **18 张 Graphviz 与 Mermaid 可视化图表**（支持缩放、拖拽、全屏与查看源码），并在**每个核心章节末尾就近嵌入独立可编译运行的 C++17 实验源码与实测输出**，文末附带 10 道进阶自查题。

---

## 目录（Table of contents）

---

## 零、初学者前置核心名词速查表 & 课程勘误

如果你是第一次系统学习循环优化，建议先花 2 分钟扫一眼下表建立全局词汇地图。**正文中每个术语首次出现时，我们还会结合图形与代码再细讲**：

| 术语 / 缩写 | 英文全称 | 通俗解释 |
| :--- | :--- | :--- |
| **基本块（BB）** | Basic Block | 一段**单入口、单出口、顺序执行**的指令序列，中间没有任何跳转或分支。 |
| **控制流图（CFG）** | Control Flow Graph | 把基本块当节点、跳转方向当有向边画出来的程序执行地图。 |
| **支配（Dom）与回边** | Domination & Back Edge | 从入口到 $B$ 必经 $A$ 称 $A$ 支配 $B$；循环尾块跳回循环头 $H$ 且 $H$ 支配尾块的边称为回边。 |
| **自然循环 & Preheader** | Natural Loop & Preheader | 由回边界定的单入口强连通循环；`Preheader` 是专门插在循环头外面的“门厅块”，只在入循环前执行一次。 |
| **Loop Rotation** | Loop Rotation | **循环旋转**：把先判条件再执行的 `while` 转成“外层 Guard + 先执行后判断的 `do-while`”，方便外提与调度。 |
| **LCSSA** | Loop-Closed SSA Form | **循环闭合 SSA**：要求循环内定义的变量离开循环时，必须在出口块套一层单参数 $\phi$ 节点，把循环内部与外部彻底解耦。 |
| **Bril & SSA $\phi$ 节点** | Bril / Static Single Assignment | Bril 是 CS6120 使用的教学用 JSON IR；SSA 规定变量静态只赋值一次，在控制流汇合处用 $\phi$ 选值。 |
| **LICM & 投机安全** | Loop-Invariant Code Motion | 把每次迭代结果相同的计算外提到 `Preheader`；要求要么必执行，要么**投机安全**（绝不引入除零/段错误等异常）。 |
| **别名分析 & 标量提升** | Alias Analysis & Scalar Promotion | 判断两个指针 `*p` 和 `*q` 是否可能指向同一块内存；若无冲突，可把循环里的内存读写暂存进寄存器变量。 |
| **寄存器压力 / 溢出** | Register Pressure / Spilling | CPU 寄存器数量有限（如 x86-64 只有 16 个通用寄存器），同时存活变量过多会被迫“溢出”写回内存栈，性能暴跌。 |
| **归纳变量（IV）& SCEV** | Induction Variable / Scalar Evolution | 随迭代按线性规律变化的变量；LLVM 用 `SCEV` 表达式 `{base, +, step}` 统一描述嵌套循环的归纳规律。 |
| **强度削弱 & LFTR** | Strength Reduction & Linear Function Test Replacement | 用低开销加法替代高开销乘法（如 `c*i+d` 变指针自增）；LFTR 把退出条件 `i < n` 一并替换为新变量比较，以便删掉旧 `i`。 |
| **复制传播 / DCE** | Copy Propagation & Dead Code Elimination | 复制传播消去冗余变量代换；DCE 删除结果再没人用的死指令。 |
| **Loop Unswitching / Peeling** | 循环外提 / 循环剥离 | Unswitching 把不变 `if` 搬出循环并克隆无分支副本；Peeling 把首尾几次特殊迭代剥到循环外，消除特判或对齐边界。 |
| **数据依赖（RAW/WAR/WAW）** | True / Anti / Output Dependence | 两条语句访问同一内存且至少一写：先写后读（RAW）、先读后写（WAR）、先写后写（WAW）。 |
| **依赖距离与方向向量** | Distance & Direction Vector | 用向量量化跨迭代依赖跨越了多少步（$<, =, >$），是判断融合、交换、并行化是否合法的统一数学准绳。 |
| **Loop Fusion vs Fission** | 循环融合 vs 循环裂变 | Fusion 合并相邻同构循环减少开销与内存往返；Fission 则反过来拆开大循环以降低缓存竞争或隔离依赖拯救向量化。 |
| **算术强度 & Roofline** | Arithmetic Intensity & Roofline Model | 每搬运 1 字节内存能做多少次浮点运算（FLOPs/Byte）；决定了算子是卡在算力（Compute-bound）还是卡在内存带宽（Memory-bound）。 |
| **Loop Unrolling / ILP** | 循环展开 / 指令级并行 | 复制循环体减少分支并拆分累加器打破依赖链，让 CPU 多条执行流水线同时开火。 |
| **Loop Interchange / Tiling** | 循环交换 / 循环分块 | Interchange 调整内外层循环顺序以顺着 Cache Line 连续访存；Tiling 把大矩阵切成能放进 L1 Cache/SRAM 的小块反复复用。 |

下面是全文八大板块的渐进式知识地图：

```mermaid
flowchart TD
    Root["编译器循环优化完整知识体系"] --> M1["一、硬件第一性原理<br/>流水线 / 分支预测 / SIMD / 内存墙 / Phase Ordering"]
    M1 --> M2["二、循环识别与规范化<br/>自然循环 / Loop Rotation / Preheader / Latch / LCSSA"]
    M2 --> M3["三、LICM 深度拆解<br/>传递不变性 / 投机安全 / 别名分析 / 标量提升 / 寄存器压力"]
    M3 --> M4["四、归纳变量与 SCEV<br/>SSA φ-环 / {base,+,step} / 强度削弱 / LFTR 溢出边界 / DCE"]
    M4 --> M5["五、控制流清理与向量化铺路<br/>Loop Unswitching / Loop Peeling / SIMD 解锁"]
    M5 --> M6["六、数据依赖统一理论<br/>RAW / WAR / WAW / Bernstein 条件 / 距离与方向向量"]
    M6 --> M7["七、Fusion vs Fission 与 AI 算子融合<br/>合法性铁律 / 标量替换 / Roofline / MLIR & Triton"]
    M7 --> M8["八、局部性与 ILP 终极优化<br/>Unrolling 累加器拆分 / Interchange 方向向量 / Loop Tiling"]

    style Root fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style M1 fill:#f8fafc,stroke:#64748b
    style M2 fill:#f0fdf4,stroke:#16a34a
    style M3 fill:#fefce8,stroke:#ca8a04
    style M4 fill:#f3e8ff,stroke:#9333ea
    style M5 fill:#fff7ed,stroke:#ea580c
    style M6 fill:#fef2f2,stroke:#dc2626
    style M7 fill:#ecfeff,stroke:#0891b2
    style M8 fill:#fdf2f8,stroke:#db2777
```

> **CS6120 Lecture 11 常见语音转录勘误表**
> 如果你正在同步对照 Cornell CS6120 原课程英文自动字幕学习，以下 4 处 AI 语音听写错误请提前校准：
>
> | 字幕错误原词 | 真实课程术语 | 含义说明 |
> | :--- | :--- | :--- |
> | `"Braille"` | **Bril** | 课程使用的教学中间表示（Big Red Intermediate Language），非盲文 |
> | `"find nodes"` | **phi nodes**（$\phi$ 节点） | SSA 形式中在控制流汇合点合并多路径变量值的指令 |
> | `"AI pointer"` | **`a_i` pointer** | 变量名 $a_i$（指向数组 `a` 第 $i$ 个元素的指针） |
> | `"c plus i plus d"` | **`c * i + d`** | 衍生归纳变量的仿射线性表达式 $c \times i + d$ |

---

## 一、第一性原理：为什么编译器把 80% 的火力集中在循环上？

### 1.1 硬件微架构视角：循环踩中了 CPU/GPU 的四大命门

程序优化的本质是**让软件的执行模式迎合硬件的物理脾气**。经验法则指出，**程序 90% 的执行时间集中在不到 10% 的循环热区（Hot Loops）中**。一个哪怕只有 5 行代码的循环，只要跑上 100 万次，就会将下面四种硬件成本成百万倍地放大：

1. **指令流水线与分支预测惩罚（Branch Misprediction）**：
   现代 CPU 把每条指令拆成取指、译码、执行、访存、写回等十几级流水线（Pipeline）。遇到 `if` 分支时，CPU 必须提前“猜”往哪边跳（分支预测）。一旦猜错，整条流水线冲刷重来，白白浪费 **15～20 个时钟周期**。循环内部每次迭代都判断一个不变条件，或者循环边界条件紊乱，都会持续消耗预测表资源并阻塞流水线。
2. **指令级并行（ILP, Instruction-Level Parallelism）与数据依赖链**：
   现代超标量乱序 CPU 内部有多个独立的加法器、乘法器和加载单元，理论上每个周期能同时执行 4～6 条指令。但如果你的循环写成单变量串行累加 `sum += a[i]`，下一轮加法必须死等上一轮加法算出新 `sum` 才能开始，所有多余的执行单元全部在“干等”。
3. **SIMD 向量化单元的闲置**：
   无论是 x86 的 AVX2/AVX-512、ARM 的 NEON/SVE，还是 RISC-V 的 RVV，都支持用一条指令同时对 8 个或 16 个连续数据进行同款计算（**单指令多数据流，SIMD**）。但只要循环里横着一个 `if/else` 分支、存在跨迭代依赖，或者内存跨步跳跃访问，编译器就无法把标量循环自动打包成向量指令——算力直接打一折！
4. **内存墙（Memory Wall）与缓存层级鸿沟**：
   在现代计算机上，CPU 做一次寄存器加法的延迟不到 **0.3 纳秒（1 周期）**，读取 **L1 Cache（一级缓存）** 需要约 **1 纳秒（3～4 周期）**，而一旦缓存未命中被迫去 **DRAM 主存 / GPU HBM 显存**抓数据，延迟瞬间飙升到 **60～100 纳秒（200～300 周期）**！

用一张层级对比图看清硬件的速度落差与循环优化的发力点：

```graphviz
digraph HardwareHierarchy {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Reg [label="CPU 寄存器 / GPU 寄存器\n~0.3 ns (1 cycle)\n容量极小 (~KB 级)", fillcolor="#f0fdf4", color="#16a34a"];
  L1  [label="L1 Cache / NPU 片上 SRAM\n~1 ns (3~4 cycles)\n容量 ~32KB - MB 级", fillcolor="#eff6ff", color="#2563eb"];
  L23 [label="L2 / L3 Cache\n~4 - 15 ns (12~45 cycles)\n容量 MB 级", fillcolor="#fefce8", color="#ca8a04"];
  DRAM [label="片外主存 DRAM / HBM\n~80 - 100+ ns (200+ cycles)\n容量 GB 级（内存墙瓶颈！）", fillcolor="#fef2f2", color="#dc2626", penwidth=2];

  Reg -> L1 [label="标量替换 / 寄存器复用"];
  L1 -> L23 [label="Loop Tiling 分块"];
  L23 -> DRAM [label="Loop Interchange / Kernel Fusion\n把访存尽可能挡在片上！"];
}
```

### 1.2 编译优化管线（Phase Ordering）中的位置

循环优化不是孤立的“单兵作战”，它必须站在其他基础分析 Pass 的肩膀上。在标准编译管线中，循环优化通常处于**中端（Middle-end）IR 优化的核心位置**：

```mermaid
flowchart LR
    P1["1. 构建 CFG 与支配树<br/>识别自然循环与回边"] --> P2["2. 构造 SSA 形式<br/>插入 φ 节点并变量重命名"]
    P2 --> P3["3. 循环规范化<br/>LoopRotate / Preheader / LCSSA"]
    P3 --> P4["4. 别名分析 & 数据依赖分析<br/>证明指针不冲突、依赖距离合法"]
    P4 --> P5["5. 核心循环优化集群<br/>LICM / IVE / Unswitch / Fusion / Tiling / Vectorize"]
    P5 --> P6["6. 收尾清理 Pass<br/>Copy Prop / DCE / 寄存器分配"]

    style P3 fill:#fefce8,stroke:#ca8a04
    style P5 fill:#f0fdf4,stroke:#16a34a,stroke-width:2px
    style P6 fill:#f3e8ff,stroke:#9333ea
```

---

## 二、前置必修课：自然循环识别与循环规范化（Loop Canonicalization）

教科书里的循环总是长得整整齐齐，但编译器从源码（或 `goto`、多 `break`/`continue` 语句）直接生成的底层 CFG 往往千奇百怪。如果直接在这种杂乱的图上写优化 Pass，每个 Pass 都要写几百行 `if` 特判各种畸形边界。

因此，现代编译器（如 LLVM）在做任何实质优化前，都要做两件事：**精准识别循环**，以及**把循环“整形”成标准规范形态**。

### 2.1 回边、自然循环与逆向搜索算法

复习我们在[全局控制流分析教程](/posts/global-control-flow-analysis-dominance-loops-licm-complete-tutorial/)建立的严谨定义：

- **回边（Back Edge）**：CFG 中一条有向边 $u \to h$，如果满足**目标节点 $h$ 支配（Dominates）源节点 $u$**（即从函数入口到达 $u$ 的每一条路径都必经 $h$），则 $u \to h$ 是一条回边，$h$ 称为**循环头（Header）**。
- **自然循环（Natural Loop）**：由某条回边 $u \to h$ 唯一界定的最小强连通子图，且保证 **$h$ 是唯一外部入口**（不存在从循环外面不经 $h$ 直接跳入循环体中间的边——存在这种多入口的图称为**不可规约 CFG / Irreducible CFG**，通常由畸形的 `goto` 产生）。

**给定一条回边 $u \to h$，编译器怎么自动把属于这个循环的所有基本块找出来？**
算法极其优雅——**从 $u$ 出发沿前驱边逆向搜索（DFS/BFS），碰到 $h$ 就停下**：
1. 初始化集合 $Loop = \{h, u\}$；如果 $u \neq h$，把 $u$ 压入工作栈 `Worklist`。
2. 每次从栈中弹出节点 $m$，遍历 $m$ 的所有**前驱节点（Predecessors）** $p$：
   - 如果 $p \notin Loop$，将 $p$ 加入 $Loop$ 并压入栈中（由于 $h$ 支配 $u$，逆向走绝不会绕过 $h$ 跑到函数入口，必然被 $h$ 完美挡住！）。
3. 栈空即得到完整自然循环块集合 $Loop$。

> **工程细节**：如果有两条不同的回边 $u_1 \to h$ 和 $u_2 \to h$ 共享同一个循环头 $h$（例如循环里有 `continue` 跳回头部），工业编译器通常会先把它们的尾块合并或视为同一个大循环。面对多层嵌套循环时，编译器按**循环嵌套树（Loop Nest Tree）自底向上（从最内层循环向外层循环）**逐层优化——这样内层外提出来的东西，还有机会被外层再外提一次！

```graphviz
digraph NaturalLoopSearch {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Entry [label="函数入口 Entry", fillcolor="#f8fafc", color="#64748b"];
  H [label="Header h（支配 u）\n逆向搜索碰见 h 即停！", fillcolor="#eff6ff", color="#2563eb", penwidth=2];
  B1 [label="Body 1\n<- Step 2 沿前驱搜到", fillcolor="#fefce8", color="#ca8a04"];
  B2 [label="Body 2\n<- Step 2 沿前驱搜到", fillcolor="#fefce8", color="#ca8a04"];
  U  [label="Latch u（回边起点）\n<- Step 1 从 u 起步", fillcolor="#f3e8ff", color="#9333ea"];
  Exit [label="Exit（不在逆向搜路上，不属于循环）", fillcolor="#f0fdf4", color="#16a34a"];

  Entry -> H;
  H -> B1;
  H -> B2;
  B1 -> U;
  B2 -> U;
  H -> Exit;
  U -> H [label="回边 u -> h", color="#dc2626", fontcolor="#dc2626", penwidth=1.8];
}
```

---

### 2.2 规范循环的五大标准化组件（为什么需要 Loop Rotation 与 LCSSA？）

把自然循环找出来后，编译器会紧接着对它做**循环规范化（Loop Canonicalization）**，整理出下面五个标准结构：

1. **Loop Guard（循环守卫块）**：外层的 `if (n > 0)` 检查，确保进入循环体时至少会执行一次。
2. **Preheader（前置头块）**：位于循环外部、唯一指向 `Header` 的门厅块。所有外部入边统一汇聚于此，确保外提代码**只执行一次**。
3. **Header（循环头）**：唯一支配整个循环的入口节点，存放循环变量合并的 $\phi$ 节点。
4. **Latch（锁存块）**：回边的起点（即循环体的最后一个块），负责执行步长递增（如 `i++`）和退出条件判断并决定是否跳回 `Header`。
5. **Dedicated Exit Blocks（专用退出块）**：所有从循环内部跳出的边指向的外部基本块，且**这些退出块不能有来自循环外部的入边**（保证外部代码与循环退出路径隔离）。

#### 关键变换 A：为什么编译器要把 `while` 旋转成 `do-while`？（Loop Rotation）

思考一个极其经典的问题：为什么我们平时写的 `for (int i = 0; i < n; i++)` 或 `while (i < n)`，在编译器内部看其实**特别难优化**？

观察普通的 `while (i < n)` 循环结构：
- 入口先到 `Header`，执行条件判断 `i < n`；
- 如果不成立，直接退出循环（这意味着 `Body` 可能一次都不执行！）；
- `Body` 里的指令（比如 `int val = a / b;`）**并不支配循环出口**（因为可能 `i >= n` 一开始就退出了），导致 LICM 不敢轻易把危险指令外提到 `Preheader`！
- 而且每轮迭代都要经历两次跳转（`Header -> Body` 条件跳，`Body -> Header` 无条件跳）。

于是 LLVM/GCC 会执行 **Loop Rotation（循环旋转）**：把“先判断、再干活”的 `while` 结构，旋转成“**外层 Guard 先判一次是否进门 $\to$ 进门后变成先干活、末尾再判断的 `do-while`**”！

用 Graphviz 直观对比 Loop Rotation 前后的结构巨变：

```graphviz
digraph LoopRotation {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_before {
    label="旋转前（标准 while 形态：Header 每次拦截，Body 不支配出口）";
    style="rounded,dashed";
    color="#dc2626";

    PH1 [label="Preheader", fillcolor="#f3e8ff", color="#9333ea"];
    H1  [label="Header\n判断 i < n ?", fillcolor="#eff6ff", color="#2563eb"];
    B1  [label="Body + Latch\nval = a / b  (不支配 Exit!)\ni++; br Header", fillcolor="#fef2f2", color="#dc2626"];
    X1  [label="Exit", fillcolor="#f0fdf4", color="#16a34a"];

    PH1 -> H1;
    H1 -> B1 [label="true"];
    H1 -> X1 [label="false (可能0次就退出)"];
    B1 -> H1 [label="无条件跳回"];
  }

  subgraph cluster_after {
    label="旋转后（Guard + do-while 形态：Body 成为 Header 且必执行，Latch 兼任判断）";
    style="rounded,dashed";
    color="#16a34a";

    G2  [label="Loop Guard\nif (0 < n) ?\n（只查一次能否进门）", shape=diamond, fillcolor="#fff7ed", color="#ea580c"];
    PH2 [label="Preheader\n（安全外提！已知必进循环！）", fillcolor="#f3e8ff", color="#9333ea"];
    BL2 [label="Header + Body + Latch\nval = a / b  (支配所有 Exit!)\ni++; if (i < n) br self", fillcolor="#f0fdf4", color="#16a34a", penwidth=2];
    X2  [label="Dedicated Exit", fillcolor="#ecfeff", color="#0891b2"];

    G2 -> PH2 [label="true"];
    G2 -> X2  [label="false (直接绕过)"];
    PH2 -> BL2;
    BL2 -> BL2 [label="条件回边 (仅 1 次跳转！)", color="#2563eb"];
    BL2 -> X2  [label="false"];
  }
}
```

看清这个神来之笔了吗？旋转之后：
1. 只要过了 `Guard` 进入 `Preheader`，**循环体保证至少执行 1 次**！`Preheader` 彻底支配循环内部且与循环体等价执行，LICM 再也不用担心“原本循环跑 0 次、外提却多算了 1 次导致除零崩溃”！
2. 原来每轮需要 **2 次跳转**（1 次条件跳 + 1 次无条件回跳），现在合并成末尾 **1 次条件回边跳转**，顺便省了一半跳转指令！

#### 关键变换 B：什么是 LCSSA（Loop-Closed SSA，循环闭合 SSA）？

**LCSSA** 是 LLVM 循环优化架构的另一条铁律：**任何在循环内部定义的 SSA 变量，如果要在循环外部被使用，不能直接跨过循环边界去引用它，必须在循环的专用退出块（Dedicated Exit Block）开头插入一个“单参数 $\phi$ 节点”把它包裹起来**。

```text
// 普通 SSA：Exit 块直接使用循环内部定义的 %x
loop_body:
  %x = add %i, 1
  br cond, loop_body, exit
exit:
  %y = mul %x, 2      // 直接跨界引用了循环内部变量 %x

// LCSSA 形态：在 Dedicated Exit 插入单入口 φ 节点把 %x “接力棒式”传出
exit:
  %x.lcssa = phi [ %x, %loop_body ]
  %y = mul %x.lcssa, 2
```

> **初学者疑惑：只有 1 个前驱，插个 `phi [%x, %loop_body]` 不是多此一举吗？**
> 一点都不多余！当编译器要对循环做**循环展开、循环克隆（Unswitching）或循环删除**时，只要改写 `exit` 块里那几个集中的 `.lcssa` $\phi$ 节点，循环体里面不管怎么复制几份、改名成 `%x.1, %x.2`，**循环外面千百行代码的 Def-Use 引用都完全不用全局重修**！LCSSA 用极小的代价实现了循环内外的**模块化隔离**。

```graphviz
digraph LCSSABoundary {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_loop {
    label="循环内部（Loop Body：可任意展开、克隆、重命名）";
    style="rounded,dashed";
    color="#2563eb";
    L1 [label="Loop Body\n%x = add %i, 1", fillcolor="#eff6ff", color="#2563eb"];
  }

  Exit [label="Dedicated Exit 门禁\n%x.lcssa = phi [ %x, %Loop ]\n（循环内外唯一接口！）", fillcolor="#f3e8ff", color="#9333ea", penwidth=2];
  Out1 [label="外部使用 1\n%y = mul %x.lcssa, 2", fillcolor="#f0fdf4", color="#16a34a"];
  Out2 [label="外部使用 2\n%z = add %x.lcssa, 5", fillcolor="#f0fdf4", color="#16a34a"];

  L1 -> Exit [label="退出边"];
  Exit -> Out1;
  Exit -> Out2;
}
```

---

## 三、循环不变代码外提（LICM）深层机制

有了规范化循环骨架（`Preheader` + `Dedicated Exit` + `LCSSA`），我们现在可以把 LICM 从第 1 节的入门示例升级到工业级编译器水准。

### 3.1 传递性不变标记算法（Fixed-Point Worklist）

循环里不仅直接用到外部变量的指令是不变的，**用到了“刚刚被认定为不变的指令”的结果的指令，也会产生连锁反应变成不变的**！例如：

```text
// 循环外定义了 a, b, c
loop:
  x = a + b        // 第 1 轮发现：a, b 在循环外 -> x 是循环不变量！
  y = x * 2        // 第 2 轮发现：x 已被标记为不变，2 是常量 -> y 也变成不变量！
  z = y + c        // 第 3 轮发现：y 不变，c 在外部 -> z 也变成不变量！
  arr[i] = z
```

因此，编译器识别循环不变指令使用**不动点迭代算法**：
1. 扫描循环内所有指令：若操作数全部是常量或定义在循环外，将该指令标记为 `Invariant`。
2. 循环迭代扫描（或通过 Def-Use 链触发 Worklist）：只要发现某条指令的所有操作数要么在循环外、要么已被标记为 `Invariant`（且该指令不是 $\phi$ 节点或副作用指令），就把它也标记为 `Invariant`。
3. 直到没有新指令被加入 `Invariant` 集合为止（到达不动点）。

---

### 3.2 安全性三大铁律与投机执行（Speculation Safety）

标记出“不变”只是第一步，**“不变”绝不等于“能外提”**！

看下面这个经典危险示例：

```cpp
for (int i = 0; i < n; i++) {
    if (b != 0) {
        int q = a / b;   // 1. a 和 b 都不在循环内修改，因此 q 是循环不变量！
        sum += arr[i] + q;
    }
}
```

如果在 **Loop Rotation** 之后或者因为内部有个 `if (b != 0)`，导致 `q = a / b` 所在的基本块**没有支配循环的所有出口（或者在条件分支里面，运行时可能根本不会执行到它）**，贸然把 `q = a / b` 提到 `Preheader` 会发生什么？
当输入 `b == 0` 时，原程序安全跳过 `if`，正常运行；优化后的程序却在 `Preheader` 直接执行 `a / 0`，**当场触发硬件除零异常（SIGFPE）崩溃！**

因此，LICM 在移动指令 $I$ 到 `Preheader` 之前，必须通过**安全门禁二选一检查**：

1. **条件 A（Guaranteed to Execute / 必执行检查）**：指令 $I$ 所在的基本块**支配循环的所有出口块（Dominates all exit blocks）**，并且它前面没有可能抛异常或死循环的阻塞点——即只要进入了循环，这次迭代**100% 一定会执行到 $I$**（注意 Loop Rotation 已经帮我们在 `n > 0` 时满足了入口首轮必执行）。
2. **条件 B（Safe to Speculate / 投机安全检查）**：即便 $I$ 在条件分支里不一定执行，只要这条指令本身**绝对不会产生任何异常、陷阱（Trap）或内存副作用**（例如纯整数加减乘 `a + b`、`a * b`，在 LLVM 中由 `isSafeToSpeculativelyExecute(I)` 判定），就可以大胆把它“投机地（Speculatively）”外提到 `Preheader`——哪怕最后分支没进去，多算了一次安全的乘法也不会出错！

> **特别提醒**：整数除法（`sdiv/udiv`）、取模（`srem`）、指针解引用（`load` 一个可能为 `nullptr` 或越界的地址）、浮点异常指令、以及任何带有函数调用副作用（`call`）的指令，**全部不属于“投机安全”指令**！

---

### 3.3 指针与内存外提：别名分析（Alias Analysis）与标量提升（Scalar Promotion）

初学者写 C/C++ 时，循环里常常不是局部变量 `sum`，而是直接累加进指针或全局变量里：

```cpp
void accumulate(int* arr, int n, int* out_sum) {
    for (int i = 0; i < n; i++) {
        *out_sum += arr[i];   // 每轮都要：读内存 *out_sum -> 加 arr[i] -> 写回内存 *out_sum！
    }
}
```

这段代码慢得惊人：因为每一轮循环都要对 `*out_sum` 做一次内存 `Load` 和一次内存 `Store`！能不能把 `*out_sum` 提到循环外，变成一个放在 CPU 寄存器里的局部变量 `tmp`，等循环全部跑完后再写回 `*out_sum` 一遍（这叫**标量提升 / Scalar Promotion**）？

**编译器卡在哪里？**
卡在**指针别名（Pointer Aliasing）**问题上！如果调用者传进来的指针 `out_sum` 恰好指向数组 `arr` 里面的某一个元素（比如 `accumulate(a, 10, &a[3])`），那么循环中 `arr[i]` 的读和 `*out_sum` 的写就互相踩踏（**May-Alias，可能别名**），此时把 `*out_sum` 缓存在寄存器里延迟写回就会彻底算错！

只有当编译器通过以下手段之一**证明 `out_sum` 与 `arr` 绝对不会重叠（No-Alias）**：
- 使用了 C99/C++ 扩展关键字 **`__restrict`**（程序员向编译器立军令状：两个指针绝不指向同一块重叠内存）；
- 基于类型别名分析（**TBAA**, Type-Based Alias Analysis，例如 `float*` 和 `int*` 按严格别名规则不重叠）；
- 运行时版本化（**Runtime Alias Check**）：在循环前加一句 `if (out_sum < arr || out_sum >= arr + n)`，走标量提升快速通道，否则走慢速保底通道。

一旦证明 `No-Alias`，LICM 就能把内存读写华丽变身为寄存器操作：

```cpp
// 经过 LICM Scalar Promotion 优化后（仅需 1 次 Load + 1 次 Store！）
int tmp = *out_sum;        // Preheader: 读一次内存进寄存器
for (int i = 0; i < n; i++) {
    tmp += arr[i];         // 全程寄存器累加！
}
*out_sum = tmp;            // Dedicated Exit: 退出时写回一次内存
```

用 Graphviz 梳理完整的 LICM 工程决策树：

```graphviz
digraph LICMDecisionTree {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Start [label="候选指令 I 在循环内", fillcolor="#eff6ff", color="#2563eb"];
  Inv   [label="所有操作数是常量 / 循环外 / 已标记不变量？", shape=diamond, fillcolor="#fefce8", color="#ca8a04"];
  Mem   [label="是否涉及内存读写 (Load/Store)？", shape=diamond, fillcolor="#fff7ed", color="#ea580c"];
  Alias [label="别名分析证明循环内无冲突写 (No-Alias)？", shape=diamond, fillcolor="#f3e8ff", color="#9333ea"];
  Safe  [label="支配所有循环出口（必执行）\nOR 投机安全（isSafeToSpeculativelyExecute）？", shape=diamond, fillcolor="#ecfeff", color="#0891b2"];
  RegP  [label="是否过度增加寄存器压力（溢出风险）？", shape=diamond, fillcolor="#f8fafc", color="#64748b"];
  Hoist [label="允许外提到 Preheader\n（若是唯一累加内存可做标量提升到 Exit）", fillcolor="#f0fdf4", color="#16a34a", penwidth=2];
  Keep  [label="保留在原循环内，不可外提", fillcolor="#fef2f2", color="#dc2626"];

  Start -> Inv;
  Inv -> Keep [label="否"];
  Inv -> Mem  [label="是"];
  Mem -> Alias [label="是 (内存指令)"];
  Mem -> Safe  [label="否 (纯计算指令)"];
  Alias -> Keep [label="May-Alias"];
  Alias -> Safe [label="No-Alias"];
  Safe -> Keep  [label="均不满足"];
  Safe -> RegP  [label="满足"];
  RegP -> Hoist [label="可控"];
  RegP -> Keep  [label="寄存器严重溢出则放弃"];
}
```

### 3.4 警惕过犹不及：寄存器压力与溢出（Register Spilling）陷阱

初学者常以为“外提越多越快”，但在真实硬件上这是一个经典误区。假设某个复杂循环里有 30 个微不足道但各不相同的循环不变地址偏移（比如 `base + 4`, `base + 8`, ...），如果 LICM 把这 30 个数全提到 `Preheader`：
- 它们在整个循环执行期间**全都同时处于“活跃（Live）”状态**！
- x86-64 只有 16 个通用寄存器（ARM64 有 31 个）。一旦同时活跃的变量超过物理寄存器总数，寄存器分配器（Register Allocator）被迫触发 **Register Spilling（寄存器溢出）**——把多余变量暂存回内存栈帧（Stack），每次用再从栈内存读回来！
- **结果变成**：本来在循环内用一条便宜的 `lea` 加法指令 1 周期就能算出来的地址，外提后反而变成了花好几个周期去读栈内存（**Rematerialization / 重物质化**技术就是为了在后端再把它拆回循环内部重新计算！）。

### 3.5 可运行 C++17 实验：LICM、投机安全守卫与标量提升

将下面的独立代码保存为 `exp1_licm.cpp`，验证常规 LICM、受条件保护除法的投机安全边界，以及基于 `__restrict` 消除指针别名后的标量提升（Scalar Promotion）：

```cpp
#include <iostream>
#include <vector>

// 1) 循环不变代码外提 (LICM)：把 a * b 提到 Preheader
int sum_licm_before(const std::vector<int>& arr, int a, int b) {
    int sum = 0;
    for (int i = 0; i < static_cast<int>(arr.size()); ++i) {
        int invariant_val = a * b; // 每次迭代重复计算
        sum += arr[i] + invariant_val;
    }
    return sum;
}

int sum_licm_after(const std::vector<int>& arr, int a, int b) {
    int invariant_val = a * b; // Preheader：循环外只算 1 次
    int sum = 0;
    for (int i = 0; i < static_cast<int>(arr.size()); ++i) {
        sum += arr[i] + invariant_val;
    }
    return sum;
}

// 2) 投机安全性守卫：受 b != 0 保护的除法不可投机外提
int licm_speculation_safe(const std::vector<int>& arr, int a, int b) {
    int sum = 0;
    for (int i = 0; i < static_cast<int>(arr.size()); ++i) {
        if (b != 0) {
            int q = a / b; // 虽不变，但不支配循环出口且非投机安全
            sum += arr[i] + q;
        } else {
            sum += arr[i];
        }
    }
    return sum;
}

// 3) 别名分析 + 标量提升 (Scalar Promotion)
void accumulate_before(const int* arr, int n, int* out_sum) {
    for (int i = 0; i < n; ++i) {
        *out_sum += arr[i]; // 每轮 Load + Store 内存
    }
}

void accumulate_scalar_promoted(const int* __restrict arr, int n, int* __restrict out_sum) {
    int tmp = *out_sum; // Preheader：仅 Load 一次进寄存器
    for (int i = 0; i < n; ++i) {
        tmp += arr[i];  // 全程寄存器累加
    }
    *out_sum = tmp;     // Dedicated Exit：仅 Store 写回一次
}

int main() {
    std::vector<int> arr = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10};
    std::cout << "LICM 优化前: " << sum_licm_before(arr, 3, 7)
              << ", 优化后: " << sum_licm_after(arr, 3, 7) << "\n";
    std::cout << "投机安全守卫 (b=0): " << licm_speculation_safe(arr, 3, 0) << "\n";

    int s1 = 0, s2 = 0;
    accumulate_before(arr.data(), static_cast<int>(arr.size()), &s1);
    accumulate_scalar_promoted(arr.data(), static_cast<int>(arr.size()), &s2);
    std::cout << "标量提升结果对比: s1=" << s1 << ", s2=" << s2 << "\n";
    return 0;
}
```

使用 `g++ -std=c++17 -O2 -Wall -Wextra exp1_licm.cpp -o exp1_licm && ./exp1_licm` 编译运行输出：

```text
LICM 优化前: 265, 优化后: 265
投机安全守卫 (b=0): 55
标量提升结果对比: s1=55, s2=55
```

---

## 四、归纳变量消除（IVE）、强度削弱与标量演化（SCEV）

理解了 LICM，我们进入本讲的重头戏之一：**归纳变量消除（Induction Variable Elimination）** 与 **强度削弱（Strength Reduction）**。

### 4.1 为什么 `a[i]` 隐藏着乘法？强度削弱的本质

高级语言里的数组下标 `a[i]` 在底层内存模型中是一维字节地址偏移：

$$\text{address}(a[i]) = \text{base\_address}(a) + i \times \text{stride}$$

对于 `int a[]`，步幅 $\text{stride} = \text{sizeof(int)} = 4$；对于二维矩阵 `mat[i][j]`（列数为 `COLS`），$\text{address}(\text{mat}[i][j]) = \text{base} + (i \times \text{COLS} + j) \times 4$。

每次访问都要计算乘法 $i \times \text{stride}$。虽然部分现代 CPU 地址生成单元（AGU）支持简单的 $\times 2, \times 4, \times 8$ 移位寻址模式，但一旦步幅是非 2 的幂（例如结构体数组 `struct Pixel { uint8_t r, g, b; }`，$\text{stride} = 3$；或者运行时传入的动态步幅 `stride = N`，以及外层循环的 `i * COLS`），硬件就必须老老实实调用整数乘法器！

**强度削弱（Strength Reduction）**的核心哲学就是：**用代价低的运算（加法递增）替代代价高的运算（乘法）**。

---

### 4.2 基本归纳变量（BIV）、衍生归纳变量（DIV）与 SSA $\phi$ 环

回顾严谨的代数定义：

1. **基本归纳变量（Basic Induction Variable, BIV）**：
   循环中唯一定义、且更新形式为 $i = i + e$（$e$ 为循环不变量）的变量。
   - **SSA 形态识别**：在 SSA（如 LLVM IR / Bril）中不存在自我覆写，基本归纳变量表现为一个**穿过循环头 $\phi$ 节点的闭环**：
     - `Header`: `i_1 = phi(preheader: i_0, latch: i_2)`
     - `Latch`: `i_2 = i_1 + e`（$e$ 不在循环内修改）
2. **衍生归纳变量（Derived Induction Variable, DIV）**：
   可以表示为基本归纳变量 $i$（或另一个已识别的衍生归纳变量 $j'$）的**仿射线性函数（Affine Function）**的变量：
   $$j = c \times i + d$$
   其中 $c$（系数）与 $d$（偏移）均为循环不变量。

#### 多级衍生归纳变量链（IV Family Tree）

现实程序往往不是只有一层 `j = c * i + d`，而是层层嵌套衍生，形成一棵**以 BIV 为根的归纳变量家族树**：

```text
i_1 = phi(0, i_2); i_2 = i_1 + 1      <-- 基本归纳变量 (BIV): 步长 e = 1
  ├── j = 4 * i_1 + 10                <-- 一级衍生 IV: 初值 10, 步长 4*1 = 4
  │     └── k = 2 * j + 5             <-- 二级衍生 IV: 展开即 k = 8*i_1 + 25, 初值 25, 步长 2*4 = 8
  └── a_i = base + i_1 * stride       <-- 指针衍生 IV: 初值 base, 步长 stride
```

通过递归代入，任何多级衍生归纳变量都能统一展开成相对于根 BIV 的 $(c_{\text{eff}}, d_{\text{eff}})$ 系数对！

---

### 4.3 现代编译器的统一武器：SCEV（标量演化，Scalar Evolution）

在教科书早期算法里，识别 `i = i + 1`、`j = 4 * i + 10`、`k = 2 * j + 5` 需要写繁琐的模式匹配规则。而在现代 **LLVM** 中，所有这些分析全部由一个极其强大的核心引擎统一接管——**标量演化（SCEV, Scalar Evolution）**。

**SCEV 的核心思想非常直观：把循环里的标量变量，直接抽象成关于“循环迭代次数 $k = 0, 1, 2, \dots$”的数学递归表达式！**

其中最核心的节点叫 **加法递归表达式（AddRecExpr）**：

$$\{\text{start},\ +,\ \text{step}\}_L$$

它的含义是：**在循环 $L$ 中，第 $k$ 轮迭代（从 0 开始）该变量的值等于 $\text{start} + k \times \text{step}$**！

看看刚才那整棵归纳变量家族树，在 SCEV 眼里瞬间变得多么干净：
- 基本归纳变量 `i`（初值 0，步长 1）：`{0, +, 1}_L`
- 一级衍生 `j = 4 * i + 10`：直接按线性算子乘 4 加 10 $\implies$ `{10, +, 4}_L`
- 二级衍生 `k = 2 * j + 5`：直接把 `{10, +, 4}_L` 乘 2 加 5 $\implies$ `{25, +, 8}_L`
- 数组指针 `a_i = base + i * stride`：`{base, +, stride}_L`

**看到了吗？SCEV 把模式识别变成纯粹的代数运算！** 只要一个变量的 SCEV 表达式是一个 `AddRecExpr`，编译器立刻就知道它的精确初值 `start` 和精确步长 `step`，无需关心它中间经过了多少层嵌套公式！

用 Graphviz 展示 SSA $\phi$-环、IV 家族树与 SCEV 统一抽象的对应关系：

```graphviz
digraph SCEVAndIVTree {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_ssa {
    label="1. SSA IR 中的 Phi 环与多级衍生表达式";
    style="rounded,dashed";
    color="#2563eb";

    Phi [label="Header: i_1 = phi(0, i_2)\nLatch:  i_2 = i_1 + 1", fillcolor="#eff6ff", color="#2563eb"];
    Div1 [label="j = 4 * i_1 + 10", fillcolor="#fefce8", color="#ca8a04"];
    Div2 [label="k = 2 * j + 5", fillcolor="#fff7ed", color="#ea580c"];
    Ptr  [label="a_i = base + i_1 * 4", fillcolor="#f3e8ff", color="#9333ea"];

    Phi -> Div1;
    Div1 -> Div2;
    Phi -> Ptr;
  }

  subgraph cluster_scev {
    label="2. SCEV 标量演化代数抽象 {start, +, step}";
    style="rounded,dashed";
    color="#16a34a";

    S_i [label="SCEV(i_1) = {0, +, 1}", fillcolor="#f0fdf4", color="#16a34a"];
    S_j [label="SCEV(j)   = {10, +, 4}", fillcolor="#f0fdf4", color="#16a34a"];
    S_k [label="SCEV(k)   = {25, +, 8}", fillcolor="#f0fdf4", color="#16a34a"];
    S_p [label="SCEV(a_i) = {base, +, 4}", fillcolor="#f0fdf4", color="#16a34a"];
  }

  Phi -> S_i [style=dashed, color="#64748b"];
  Div1 -> S_j [style=dashed, color="#64748b"];
  Div2 -> S_k [style=dashed, color="#64748b"];
  Ptr -> S_p [style=dashed, color="#64748b"];
}
```

---

### 4.4 强度削弱 + LFTR 终止条件改写 + 溢出陷阱 + 清理闭环

拿到了 `{start, +, step}` 后，完整的归纳变量消除管线包含四个精密衔接的步骤：

```mermaid
flowchart LR
    S1["1. 识别 BIV & DIV<br/>（SSA φ-环 / SCEV）"] --> S2["2. 强度削弱<br/>Preheader 设初值 start 与 step<br/>循环体用加法替代乘法"]
    S2 --> S3["3. LFTR 终止条件改写<br/>把 i < n 改写为等价的 j < end<br/>（警惕符号溢出与负系数翻转！）"]
    S3 --> S4["4. 复制传播 + DCE<br/>彻底删除无人使用的旧计数器 i"]

    style S1 fill:#eff6ff,stroke:#2563eb
    style S2 fill:#f0fdf4,stroke:#16a34a
    style S3 fill:#fefce8,stroke:#ca8a04
    style S4 fill:#fdf2f8,stroke:#db2777
```

#### Step 3 的隐藏地雷：LFTR（线性函数测试替换）与整数溢出边界

假设原循环是：
```cpp
for (int i = 0; i < n; i++) {
    int j = 4 * i + 10;
    use(j);
}
```
在把 `j` 替换成 `j += 4` 之后，旧的 `i` 只剩一个用途：在循环头做退出比较 `i < n`。为了让 DCE 能够把 `i` 连根拔除，编译器会执行 **LFTR（Linear Function Test Replacement）**：把 `i < n` 改写成用 `j` 来比较：
- `j_end = 4 * n + 10`（放在 `Preheader`）
- 退出条件改写为 `j < j_end`（或针对指针的 `a_i < a_end`）

**注意这里隐藏着两个致命陷阱，初学者极易踩坑：**
1. **乘法系数为负数时，不等号必须反向**！如果 `j = -4 * i + 100`（单调递减），`i < n` 等价于 **`j > -4 * n + 100`**，而不是 `<`！（如果只比较 `i != n`，在步长为 `1` 时直接改写成 `j != j_end` 反而不受符号方向影响，这就是为什么编译器在证明步长为 1 时特别喜欢先规约成 `!=` 判断！）。
2. **整数溢出（Wrap-around / Overflow）陷阱**！假设 `i` 是 32 位有符号整数，`n` 非常大接近 `INT_MAX / 2`。原代码虽然 `i` 不溢出，但 `4 * n + 10` 可能会突破 32 位整数上限发生**回绕（Wrap-around）**变成负数！因此编译器**只有在能证明乘法不会溢出（例如带 `nsw` No-Signed-Wrap 标记，或者针对指针确认未越界超出对象尾后位置 `end`）**，或者将变量位宽提升到 64 位后，才敢执行 LFTR！

#### 完整 IR 逐 Pass 演进对比

让我们把一段真实代码从头到尾跑一遍完整蜕变过程：

```cpp
// [阶段 0：原始代码]
for (int i = 0; i < n; i++) {
    a[i] = a[i] * 2 + 1;
}

// [阶段 1：强度削弱后] —— 消除了隐含的 i * 4 乘法，但旧计数器 i 还在
int* a_i = a;
int* a_end = a + n; // 为后续准备
for (int i = 0; i < n; i++) {
    *a_i = (*a_i) * 2 + 1;
    a_i = a_i + 1;  // 指针步长 +1（即地址 +4 字节）
}

// [阶段 2：LFTR 改写退出条件] —— 用指针比较替代 i < n
int* a_i = a;
int* a_end = a + n;
for (int i = 0; a_i < a_end; i++) {
    *a_i = (*a_i) * 2 + 1;
    a_i = a_i + 1;
}

// [阶段 3：复制传播 + 死代码消除 (DCE)] —— i 无人读取，被彻底抹除！
int* a_i = a;
int* a_end = a + n;
while (a_i < a_end) {
    *a_i = (*a_i) * 2 + 1;
    ++a_i;
}
```

### 4.5 可运行 C++17 实验：多级衍生 IV 强度削弱与 LFTR 指针化

保存为 `exp2_ive_lftr.cpp`，直接验证两级衍生归纳变量（`j = 4*i + 10`, `k = 2*j + 5`）的 SCEV 强度削弱，以及数组下标经 LFTR 指针化 + DCE 后完全消除旧计数器 `i`：

```cpp
#include <iostream>
#include <vector>

int main() {
    // 1) 多级衍生归纳变量强度削弱：j = 4*i + 10, k = 2*j + 5 (= 8*i + 25)
    int sum_original = 0, sum_optimized = 0;
    for (int i = 0; i < 100; ++i) {
        int j = 4 * i + 10;
        int k = 2 * j + 5;
        sum_original += (j + k);
    }

    int j = 10, j_step = 4; // SCEV(j) = {10, +, 4}
    int k = 25, k_step = 8; // SCEV(k) = {25, +, 8}
    for (int i = 0; i < 100; ++i) {
        sum_optimized += (j + k);
        j += j_step; // 乘法全部降级为加法
        k += k_step;
    }
    std::cout << "多级衍生 IV 消除: 原始=" << sum_original
              << ", 优化后=" << sum_optimized << "\n";

    // 2) LFTR 终止条件改写 + 指针递增 + DCE 彻底消除旧计数器 i
    std::vector<int> a1(10), a2(10);
    for (int i = 0; i < 10; ++i) {
        a1[i] = i;
        a2[i] = i;
    }

    for (int i = 0; i < 10; ++i) {
        a1[i] = a1[i] * 2 + 1;
    }

    int* a_i = a2.data();
    int* a_end = a2.data() + 10; // LFTR 将 i < 10 改写为 a_i < a_end
    while (a_i < a_end) {
        *a_i = (*a_i) * 2 + 1;
        ++a_i; // 仅指针递增，旧变量 i 被 DCE 彻底删除
    }

    std::cout << "LFTR 指针化 + DCE 一致性: " << (a1 == a2 ? "true" : "false")
              << ", a2[9]=" << a2[9] << "\n";
    return 0;
}
```

使用 `g++ -std=c++17 -O2 -Wall -Wextra exp2_ive_lftr.cpp -o exp2_ive_lftr && ./exp2_ive_lftr` 编译运行输出：

```text
多级衍生 IV 消除: 原始=62900, 优化后=62900
LFTR 指针化 + DCE 一致性: true, a2[9]=19
```

---

## 五、控制流清理：循环外提（Loop Unswitching）与循环剥离（Loop Peeling）

算术层面的 `LICM` 和 `IVE` 清理干净后，接下来编译器要收拾循环内部的**控制流杂质（`if/else` 分支）**。这不仅是为了省分支判断指令，更核心的目的在于——**打通通往 SIMD 自动向量化的最后一公里**！

### 5.1 循环外提（Loop Unswitching）深度剖析

**核心操作**：当循环体内存在一个分支条件与循环迭代无关（即 Loop-Invariant）的 `if/else` 或 `switch` 语句时，将该判断提到循环外部，把原循环克隆出多个不含该分支的独立版本。

#### 为什么 Unswitching 是 SIMD 自动向量化的“救命钥匙”？

现代 CPU 的 SIMD 向量指令要求：**同一个向量寄存器里的 8 个元素，必须同时执行一模一样的算术操作**。

当循环里横着一个 `if (cond)` 时：
- 如果不外提，编译器只能尝试 **If-Conversion（条件转掩码）**：先同时把 `then` 和 `else` 两条路都算一遍，再用向量掩码（Mask Blend）二选一拼起来——不仅算力直接腰斩，还可能因为 `else` 分支有内存写或指针解引用而直接导致向量化彻底失败！
- 做完 **Loop Unswitching** 后，内部两个分支变成了两段**纯粹无分支的直线循环**，SIMD 向量化器瞬间如鱼得水！

用 Graphviz 看清 Unswitching 如何解锁向量化：

```graphviz
digraph UnswitchingVectorization {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_before {
    label="优化前：循环内存在不变分支，SIMD 向量化受阻";
    style="rounded,dashed";
    color="#dc2626";

    H1 [label="Header: i < n", fillcolor="#eff6ff", color="#2563eb"];
    C1 [label="if (scale_mode) ?\n（循环不变量分支）", shape=diamond, fillcolor="#fef2f2", color="#dc2626"];
    T1 [label="b[i] = a[i] * 2", fillcolor="#fefce8", color="#ca8a04"];
    F1 [label="b[i] = a[i] + 1", fillcolor="#fff7ed", color="#ea580c"];
    L1 [label="i++", fillcolor="#f8fafc", color="#64748b"];

    H1 -> C1;
    C1 -> T1 [label="true"];
    C1 -> F1 [label="false"];
    T1 -> L1;
    F1 -> L1;
    L1 -> H1 [label="back edge"];
  }

  subgraph cluster_after {
    label="Unswitching 后：外提分支 + 克隆纯净循环 -> 下游直接向量化！";
    style="rounded,dashed";
    color="#16a34a";

    C2  [label="if (scale_mode) ?\n（外层只判 1 次）", shape=diamond, fillcolor="#f3e8ff", color="#9333ea"];
    VT  [label="Loop A: b[i..i+7] = a[i..i+7] * 2\n(无分支，AVX2/NEON 一拍算 8 个！)", fillcolor="#f0fdf4", color="#16a34a", penwidth=2];
    VF  [label="Loop B: b[i..i+7] = a[i..i+7] + 1\n(无分支，AVX2/NEON 一拍算 8 个！)", fillcolor="#ecfeff", color="#0891b2", penwidth=2];

    C2 -> VT [label="true"];
    C2 -> VF [label="false"];
  }
}
```

#### 工程落地中的三个实战注意事项

1. **复合条件的部分外提**：遇到 `if (cond && a[i] > 0)` 时，`cond` 是不变的而 `a[i] > 0` 是变化的。在短路求值语义下，依然可以把外层 `cond` 外提出去：`if (cond)` 分支保留 `for (...) { if (a[i] > 0) ... }`，`else` 分支连整个 `if` 都不复存在，彻底消除！
2. **控制代码膨胀阈值（Cost Model）**：如果一个循环里独立分布着 4 个互不相干的不变 `if`，全外提就会生出 $2^4 = 16$ 份循环副本，直接撑爆指令缓存（I-Cache）。因此工业编译器都会给克隆的指令总数设置严格上限（如 LLVM 的 `-unswitch-threshold`）。
3. **非平凡外提（Non-trivial Unswitching）与冻结（`freeze`）**：如果 `cond` 可能是未初始化的 `undef/poison` 值，在循环外提前根据它跳转属于语义错误（若原本循环跑 0 次则不会分支到它）。因此先做 **Loop Rotation** 或使用 LLVM 的 `freeze` 指令消解不确定性非常关键。

---

### 5.2 循环剥离（Loop Peeling）：消除特判与对齐边界

**循环剥离（Loop Peeling）** 的动作很简单：**把循环最前面的 $k$ 次迭代（Peel First），或者最后面的 $k$ 次迭代（Peel Last），从循环体里单独扯出来放到循环外面。**

虽然动作朴素，它在编译管线里却是解决三大疑难杂症的万能润滑剂：

1. **消除 `i == 0` / 首轮状态机特判**：很多算法第一轮做初始化（`if (i == 0)`）、后面做递推。剥离首轮后，主循环里的 `if` 直接归零。
2. **跨循环边界对齐，促成循环融合（Loop Fusion）**：例如 Loop 1 的区间是 `[1, n)`，Loop 2 的区间是 `[0, n)`，直接合并区间对不上。把 Loop 2 的 `i = 0` 剥离出来放到前面单独算，剩下的两段都是 `[1, n)`，立刻完美融合！
3. **内存地址对齐以加速 SIMD 访存**：如果数组起始地址 `arr` 没按 32 字节（AVX2 要求）对齐，把前面零散的几个元素先剥离用标量算掉（Prologue），让主循环指针从完美 32 字节对齐的地址起跳！

```mermaid
flowchart LR
    subgraph Before["Peeling 前：两段循环边界错位 + 存在依赖"]
        L1["Loop 1 (i = 1..n-1): a[i] = a[i-1] + 1"]
        L2["Loop 2 (i = 0..n-1): b[i] = a[i] * 2"]
        L1 --> L2
    end

    subgraph After["Peel i=0 后：边界精准对齐，立刻合二为一！"]
        P0["剥离执行 i=0: b[0] = a[0] * 2"]
        Fused["对齐并融合主循环 (i = 1..n-1):<br/>a[i] = a[i-1] + 1;<br/>b[i] = a[i] * 2;"]
        P0 --> Fused
    end

    Before -->|"Loop Peeling + Loop Fusion"| After

    style P0 fill:#f3e8ff,stroke:#9333ea
    style Fused fill:#f0fdf4,stroke:#16a34a,stroke-width:2px
```

### 5.3 可运行 C++17 实验：循环外提（Unswitching）与循环剥离（Peeling）

保存为 `exp3_unswitch_peel.cpp`，验证将不变分支提到循环外以及通过剥离 `i = 0` 对齐边界并合法融合两个循环：

```cpp
#include <iostream>
#include <vector>

int unswitch_before(const std::vector<int>& arr, bool cond) {
    int sum = 0;
    for (int i = 0; i < static_cast<int>(arr.size()); ++i) {
        sum += (cond ? arr[i] * 2 : arr[i] + 1);
    }
    return sum;
}

int unswitch_after(const std::vector<int>& arr, bool cond) {
    int sum = 0;
    int n = static_cast<int>(arr.size());
    if (cond) {
        for (int i = 0; i < n; ++i) sum += arr[i] * 2; // 无分支，可向量化
    } else {
        for (int i = 0; i < n; ++i) sum += arr[i] + 1; // 无分支，可向量化
    }
    return sum;
}

int main() {
    std::vector<int> arr = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10};
    std::cout << "循环外提 cond=true: " << unswitch_before(arr, true)
              << " vs " << unswitch_after(arr, true) << "\n";
    std::cout << "循环外提 cond=false: " << unswitch_before(arr, false)
              << " vs " << unswitch_after(arr, false) << "\n";

    // 循环剥离 (Peeling) 消除边界错位，促成安全融合
    std::vector<int> a1 = {5, 2, 3, 4, 5}, b_orig(5, 0);
    for (int i = 1; i < 5; ++i) a1[i] = a1[i - 1] + 1;  // [1..4]
    for (int i = 0; i < 5; ++i) b_orig[i] = a1[i] * 2; // [0..4]

    std::vector<int> a2 = {5, 2, 3, 4, 5}, b_peel(5, 0);
    b_peel[0] = a2[0] * 2; // 剥离 i = 0
    for (int i = 1; i < 5; ++i) {
        a2[i] = a2[i - 1] + 1;
        b_peel[i] = a2[i] * 2; // 边界对齐后合法融合
    }
    std::cout << "循环剥离辅助融合一致: " << (b_orig == b_peel ? "true" : "false")
              << ", b[4]=" << b_peel[4] << "\n";
    return 0;
}
```

使用 `g++ -std=c++17 -O2 -Wall -Wextra exp3_unswitch_peel.cpp -o exp3_unswitch_peel && ./exp3_unswitch_peel` 编译运行输出：

```text
循环外提 cond=true: 110 vs 110
循环外提 cond=false: 65 vs 65
循环剥离辅助融合一致: true, b[4]=18
```

---

## 六、数据依赖分析第一性原理：所有循环变换的“交通规则”

为什么有的循环可以融合，有的不能？为什么有的嵌套循环可以交换内外层，有的换了结果就变了？为什么有的循环能自动并行/向量化，有的死活不能？

**在编译原理中，上述所有问题的底层判断准则其实只有同一套数学工具——数据依赖分析（Data Dependence Analysis）与 Bernstein 条件。** 掌握了这一章，你就不再需要死记硬背各种“合法/非法”特例。

### 6.1 三大内存数据依赖类型与 Bernstein 条件

两条指令（或两个迭代中的语句）$S_1$ 和 $S_2$ 访问了**同一块内存地址**，且其中**至少有一条是写操作**时，它们之间就存在数据依赖（若两条都是读操作，完全自由重排，无依赖）：

| 依赖类型 | 简称 | 访问顺序 | 真实本质与可否消除 | 示例 |
| :--- | :--- | :--- | :--- | :--- |
| **真依赖 / 流依赖** | **RAW** (Read-After-Write) | $S_1$ **写** $\to$ $S_2$ **读** | **真正的数据传递**。$S_2$ 必须拿到 $S_1$ 产出的值，**绝对无法消除**，顺序不可逆。 | `a = 1; b = a + 2;` |
| **反依赖** | **WAR** (Write-After-Read) | $S_1$ **读** $\to$ $S_2$ **写** | **假依赖（存储复用冲突）**。$S_1$ 要读旧值，$S_2$ 不能抢先覆写；可通过**变量重命名/私有化**消除！ | `b = a + 2; a = 5;` |
| **输出依赖** | **WAW** (Write-After-Write) | $S_1$ **写** $\to$ $S_2$ **写** | **假依赖（存储复用冲突）**。决定最终内存里保留谁的值；同样可通过重命名消除。 | `a = 1; a = 5;` |

> **Bernstein 充分条件**：两个语句/迭代可以安全交换顺序或并行执行，当且仅当满足：
> $$\left( \text{Out}(S_1) \cap \text{In}(S_2) = \emptyset \right) \land \left( \text{In}(S_1) \cap \text{Out}(S_2) = \emptyset \right) \land \left( \text{Out}(S_1) \cap \text{Out}(S_2) = \emptyset \right)$$
> 翻译成人话就是：**没有 RAW、没有 WAR、也没有 WAW！**

---

### 6.2 依赖距离（Distance）与方向向量（Direction Vector）

在循环里，光看静态语句不够，必须精确刻画**跨迭代（Loop-Carried）**的时间顺序。

假设在单层循环中，一条访问写 `a[f(i)]` 在迭代 $i_w$ 发生，另一条访问读 `a[g(i)]` 在迭代 $i_r$ 发生，它们访问了同一个数组下标（即 $f(i_w) = g(i_r)$）。我们定义从**源访问（先发生的迭代 $i_{\text{src}}$）**到**目标访问（后发生的迭代 $i_{\text{dst}}$）**的**依赖距离（Dependence Distance）**为：

$$d = i_{\text{dst}} - i_{\text{src}}$$

在原本按 $i = 0, 1, 2, \dots$ 递增执行的单个循环里，只有未来迭代才能依赖过去迭代，因此**合法的单个循环内部，依赖距离必须满足 $d \ge 0$**（即方向不能倒流）：
- **$d = 0$（方向 `=`）**：**循环独立依赖（Loop-Independent）**，发生在**同一轮迭代内部**（如同一轮先写 `b[i]` 再读 `b[i]`）。
- **$d > 0$（方向 `<`）**：**正向跨迭代依赖（Loop-Carried Forward）**，如 `a[i] = a[i-1] + 1`（迭代 $i-1$ 写，迭代 $i$ 读，距离 $d = i - (i-1) = +1 > 0$）。注意符号习惯：方向向量里的 **`<`** 表示 $i_{\text{src}} < i_{\text{dst}}$（即 $d > 0$，因果朝正向流动！）。
- **$d < 0$（方向 `>`）**：**负向依赖（因果倒挂！）**——意味着“后一轮还没算出来的东西，要求前面的迭代先拿到”！只要任何循环变换（如循环融合或循环交换）把原本合法的因果关系变成了 **第一个非零方向分量为 `>`（距离 $d < 0$）**，**该变换就 100% 非法！**

用一张直观的对比图彻底印刻“合法正向流动” vs “非法时间倒流”：

```graphviz
digraph DependenceDirection {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_ok {
    label="合法依赖方向 '<' (d = +1 > 0)：a[i] = a[i-1] + 1";
    style="rounded,dashed";
    color="#16a34a";

    I0 [label="Iter i=1\n读 a[0], 写 a[1]", fillcolor="#f0fdf4", color="#16a34a"];
    I1 [label="Iter i=2\n读 a[1], 写 a[2]", fillcolor="#f0fdf4", color="#16a34a"];
    I2 [label="Iter i=3\n读 a[2], 写 a[3]", fillcolor="#f0fdf4", color="#16a34a"];

    I0 -> I1 [label="d = +1 (<)", color="#16a34a", penwidth=1.8];
    I1 -> I2 [label="d = +1 (<)", color="#16a34a", penwidth=1.8];
  }

  subgraph cluster_bad {
    label="非法变换导致方向 '>' (d = -1 < 0)：强制融合 f[i]=f[i]*10 与 g[i]=f[i+1]+1";
    style="rounded,dashed";
    color="#dc2626";

    B0 [label="Iter i=0 (融合后)\n写 f[0], 随即读 f[1]", fillcolor="#fef2f2", color="#dc2626"];
    B1 [label="Iter i=1 (融合后)\n此时才写 f[1]！", fillcolor="#fef2f2", color="#dc2626"];

    B1 -> B0 [label="因果要求 f[1] 先写后读\nd = 0 - 1 = -1 (>) 非法倒流！", color="#dc2626", style=dashed, penwidth=1.8];
  }
}
```

#### 多维嵌套循环的词典序铁律

在两层嵌套循环 `(i, j)` 中，依赖距离变成了一个二维向量 $(d_i, d_j)$，对应的方向向量则是两个符号（例如 `(<, =)` 或 `(<, >)`）。只要**第一个非零分量是 `<`（即正数）**，整个嵌套循环的时间顺序就合法（因为外层已经先推进了，内层哪怕往回一点点也已经在下一大轮里了）：
- `(=, <)`：外层同轮、内层正向 $\to$ **合法**！
- `(<, >)`：外层正向推进、内层倒退 $\to$ **在 `(i, j)` 顺序下合法**！**但如果把 `i` 和 `j` 做循环交换，向量翻转为 `(>, <)`，第一个非零分量变成了 `>`，瞬间非法！**

记住这句黄金定理，你就打通了循环交换与循环融合的全部数学判断：**任何重排变换后，所有依赖方向向量的第一个非 `=` 分量绝不允许出现 `>`（或负依赖距离）！**

---

## 七、循环融合（Loop Fusion）vs 循环裂变（Loop Fission）与 AI 算子融合

有了第六章的“数据依赖交通规则”，我们现在可以彻底吃透循环融合、它的逆操作循环裂变，以及深度学习编译器中最核心的算子融合。

### 7.1 循环融合（Loop Fusion）合法性四要件与中间数组消除

将两个相邻循环 $L_1$ 和 $L_2$ 合并成一个循环 $L_{12}$，必须同时满足四个条件：
1. **迭代空间兼容**：迭代次数、步长一致（或可以通过 Loop Peeling 剥离少数边界对齐）。
2. **控制流等价性（Control Flow Equivalence）**：必须满足 **$L_1$ 支配 $L_2$ 且 $L_2$ 后支配（Post-dominates）$L_1$**——翻译成大白话：只要执行了 $L_1$ 就一定也会执行 $L_2$，反之亦然（绝不能中间夹了个 `if (err) return;` 让 $L_2$ 有可能不执行）。
3. **中间无干扰指令**：$L_1$ 与 $L_2$ 之间没有无法安全移出到合并后循环前后的依赖语句。
4. **无融合破坏依赖（Fusion-Preventing Dependence）**：原本 $L_1$ 全部早于 $L_2$ 执行；融合后，$L_1$ 的迭代 $i$ 依然早于 $L_2$ 的迭代 $i$，但 $L_2$ 的迭代 $i$ 跑到了 $L_1$ 的迭代 $i+1, i+2, \dots$ 前面！因此**绝不允许存在跨越“融合后成为负依赖距离 $d < 0$”的依赖**！

> **为什么前文讲过的两个反例会破坏融合？用依赖距离一秒看穿！**
> - **反例 1（RAW 破坏）**：$L_1$ 写 `f[i]`，$L_2$ 读 `f[i+1]`。要访问同一个元素 `f[k]`，$L_1$ 在迭代 $i_w = k$ 写，$L_2$ 在迭代 $i_r = k - 1$ 读。融合后的依赖距离 $d = i_r - i_w = (k-1) - k = \mathbf{-1 < 0}$！非法！
> - **反例 2（WAR 破坏）**：$L_1$ 读 `p[i-1]`，$L_2$ 写 `p[i]`。要访问同一个元素 `p[k]`，$L_1$ 在迭代 $i_r = k + 1$ 读，$L_2$ 在迭代 $i_w = k$ 写。依赖距离 $d = i_r - i_w = \mathbf{-1}$ （融合后写提前到读之前，$d = i_w - i_r = k - (k+1) = \mathbf{-1 < 0}$）！非法！

而当依赖全部合法（例如 $L_1$ 写 `b[i]`，$L_2$ 读 `b[i]`，距离 $d = 0$）时，融合不仅减少了一半循环开销，如果 `b` 在合并循环后不再活跃（Dead），还能触发**标量替换（Scalar Replacement）**彻底消灭中间数组 `b`：

```cpp
// 优化前：开辟并读写完整数组 b[0..n-1]
for (int i = 0; i < n; i++) b[i] = a[i] * 2 + 1;
for (int i = 0; i < n; i++) c[i] = b[i] + 3;

// 融合 + 标量替换后：b 完全消失，数据停留在 CPU 寄存器 temp 里！
for (int i = 0; i < n; i++) {
    int temp = a[i] * 2 + 1;
    c[i] = temp + 3;
}
```

---

### 7.2 逆向思维：什么时候必须反其道而行之做“循环裂变（Loop Fission）”？

初学者很容易陷入一个思维定式：“融合既然这么好，那是不是把程序里所有循环能合全合最好？”

**大错特错！** 工业编译器里存在一个同样重要的逆向 Pass——**循环裂变 / 循环分布（Loop Fission / Loop Distribution）**：故意把一个大循环拆成两个或多个小循环！主要出于三大工程原因：

1. **拯救被少数依赖连累的向量化（极高频考点！）**：
   看下面这个循环，里面有两条完全独立的语句：
   ```cpp
   for (int i = 1; i < n; i++) {
       x[i] = x[i - 1] + 3;   // S1: 跨迭代真依赖 (d=+1)，死活不能向量化！
       y[i] = z[i] * 2;       // S2: 各个元素毫无关联，本来 100% 可以 SIMD 向量化！
   }
   ```
   如果不拆开，整块循环都会被 `S1` 拖下水，被迫逐个元素标量慢跑。执行 **Loop Fission** 把它拆成两个循环后，`S1` 自己串行跑，`S2` 立刻起飞变成 8 倍/16 倍速的 AVX/NEON 向量化指令！
2. **缓解寄存器溢出（Register Pressure）与指令缓存（I-Cache）容量超限**：如果一个超级大循环体内有 40 条指令、读写 12 个不同数组，融合在一起会把寄存器和 L1 数据缓存全部撑爆（Cache Thrashing）。拆成 2 个清爽的小循环，每段工作集都能安稳待在 L1 Cache 与寄存器里。
3. **拆解不可行循环融合依赖**：把中间独立部分拆出去，再和后面循环融合。

用 Graphviz 直观展示 Loop Fusion 与 Loop Fission 这对“太极双生优化”的适用边界：

```graphviz
digraph FusionVsFission {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  D [label="两个相邻循环 / 一个混合大循环", fillcolor="#eff6ff", color="#2563eb"];
  Q1 [label="共享同一中间数组 + 依赖距离 d >= 0\n且寄存器/Cache 装得下？", shape=diamond, fillcolor="#fefce8", color="#ca8a04"];
  Q2 [label="循环内混有“跨迭代串行依赖”和“可向量化独立代码”\n或寄存器/Cache 严重溢出？", shape=diamond, fillcolor="#fff7ed", color="#ea580c"];

  Fus [label="执行 Loop Fusion（融合）\n-> 消灭中间数组 / 降低带宽压力", fillcolor="#f0fdf4", color="#16a34a", penwidth=2];
  Fis [label="执行 Loop Fission（裂变拆分）\n-> 隔离依赖拯救 SIMD / 释放寄存器与 Cache", fillcolor="#f3e8ff", color="#9333ea", penwidth=2];

  D -> Q1;
  Q1 -> Fus [label="是"];
  Q1 -> Q2  [label="否"];
  Q2 -> Fis [label="是"];
}
```

---

### 7.3 深度学习编译器深度打通：算术强度、Roofline 与 Kernel 融合

在深度学习硬件（GPU / NPU / TPU）上，**算子融合（Kernel Fusion）就是最高阶的循环融合**。要从第一性原理看懂为什么 AI 编译器如此痴迷融合，必须引入一个性能分析模型——**Roofline 模型**与**算术强度（Arithmetic Intensity）**。

$$\text{算术强度 (AI)} = \frac{\text{总浮点计算次数 (FLOPs)}}{\text{片外内存搬运总字节数 (Bytes)}}$$

把主流深度学习算子按算术强度分类，差异极其悬殊：
- **计算密集型（Compute-bound）**：如大尺寸 **MatMul（矩阵乘法）** 和 **Conv2D**，每个从 HBM 读上来的元素会被乘加复用到几百次（算术强度动辄 50～200+ FLOPs/Byte），能吃满 Tensor Core / 脉动阵列算力。
- **访存密集型（Memory-bound）**：如 **ReLU、GELU、SiLU、BiasAdd、Residual Add、LayerNorm、Softmax**，每搬运 1 个 float（4 字节）往往只做 1～5 次简单运算（算术强度仅 0.25～1 FLOPs/Byte）——硬件算力 95% 的时间都在发呆，死等显存传输数据！

如果把 `MatMul`、`BiasAdd`、`ReLU` 分成三个独立算子依次运行，不仅多了两次 Kernel 启动开销（Kernel Launch Overhead），更灾难的是两个巨大的中间特征图矩阵（可能几十上百 MB）要在 **高延迟低带宽的片外 HBM/DRAM** 上来回写两次、读两次！

而在 **MLIR / TVM / XLA / OpenAI Triton** 中，算子融合能实现三种典型融合范式：
1. **Elementwise + Elementwise 融合**（如 `BiasAdd + ReLU + Residual`）：合并循环，多个访存受限算子变成**一次读、寄存器里连续算完、一次写**，显存带宽直接省 3 倍！
2. **Producer + Epilogue 融合**（如 `MatMul + Bias + GELU`）：`MatMul` 在片上寄存器/SRAM 累加出结果块 `acc[TILE_M][TILE_N]` 后，**根本不写回片外 HBM**，直接就地叠加 `bias`、做 `GELU` 激活，最后一次性写回结果！
3. **跨归约在线融合（Online Reduction Fusion，如 FlashAttention）**：传统的 `Softmax` 需要先扫一遍算最大值，再扫一遍算指数求和（导致庞大的 $N \times N$ 注意力矩阵必须落盘到 HBM）。**FlashAttention** 通过循环分块（Tiling）+ 在线递推融合（Online Softmax），把 `QK^T -> Softmax -> PV` 全部锁死在 GPU 极快的片上 Shared Memory / SRAM 里完成，彻底绕过 HBM 瓶颈！

用 Graphviz 对比传统多 Kernel 落盘与现代 AI 编译器（MatMul Epilogue Fusion）片上数据流：

```graphviz
digraph AICompilerFusion {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_unfused {
    label="未融合（3 次独立 Kernel 启动 + 4 次中间大张量 HBM 读写）";
    style="rounded,dashed";
    color="#dc2626";

    H0 [label="HBM: A, W, Bias", fillcolor="#f8fafc", color="#64748b"];
    Op1 [label="Kernel 1: MatMul", fillcolor="#eff6ff", color="#2563eb"];
    M1 [label="HBM 落盘写/读\n中间矩阵 T1", fillcolor="#fef2f2", color="#dc2626"];
    Op2 [label="Kernel 2: BiasAdd", fillcolor="#fefce8", color="#ca8a04"];
    M2 [label="HBM 落盘写/读\n中间矩阵 T2", fillcolor="#fef2f2", color="#dc2626"];
    Op3 [label="Kernel 3: ReLU", fillcolor="#fff7ed", color="#ea580c"];
    H1 [label="HBM: Out", fillcolor="#f0fdf4", color="#16a34a"];

    H0 -> Op1 -> M1 -> Op2 -> M2 -> Op3 -> H1;
  }

  subgraph cluster_fused {
    label="Producer-Epilogue 融合（仅 1 次 Kernel + 中间结果全程驻留寄存器/SRAM）";
    style="rounded,dashed";
    color="#16a34a";

    HF0 [label="HBM: A, W, Bias", fillcolor="#f8fafc", color="#64748b"];
    subgraph cluster_chip {
      label="芯片内部高速片上存储（Register / Shared Mem / NPU UB）";
      style="rounded";
      color="#0891b2";
      F_Op1 [label="MatMul Tile\n产出累加器 acc", fillcolor="#ecfeff", color="#0891b2"];
      F_Op2 [label="Epilogue: + Bias", fillcolor="#f0fdf4", color="#16a34a"];
      F_Op3 [label="Epilogue: ReLU", fillcolor="#f0fdf4", color="#16a34a"];
      F_Op1 -> F_Op2 -> F_Op3;
    }
    HF1 [label="HBM: Out\n(唯一一次写出！)", fillcolor="#f0fdf4", color="#16a34a", penwidth=2];

    HF0 -> F_Op1;
    F_Op3 -> HF1;
  }
}
```

### 7.4 可运行 C++17 实验：合法融合、RAW/WAR 非法反例与循环裂变

保存为 `exp4_fusion_fission.cpp`，一并验证：合法融合消除中间数组 `b`、RAW 负向依赖与 WAR 反依赖破坏如何算错结果，以及 Loop Fission 如何拆分依赖链：

```cpp
#include <iostream>
#include <vector>

int main() {
    const int n = 6;
    std::vector<int> a(n), b(n), c_before(n), c_no_tmp(n);
    for (int i = 0; i < n; ++i) a[i] = i + 1;

    // 1) 合法融合 + 标量替换消除中间数组 b
    for (int i = 0; i < n; ++i) b[i] = a[i] * 2 + 1;
    for (int i = 0; i < n; ++i) c_before[i] = b[i] + 3;

    for (int i = 0; i < n; ++i) {
        int temp = a[i] * 2 + 1; // 留在寄存器，不分配/不写回数组 b
        c_no_tmp[i] = temp + 3;
    }
    std::cout << "合法融合 + 标量替换一致: " << (c_before == c_no_tmp ? "true" : "false")
              << ", c[5]=" << c_no_tmp[5] << "\n";

    // 2) 非法融合反例 1：真依赖 RAW 负向冲突 (d = -1)
    std::vector<int> f1 = {1, 2, 3, 4, 5}, g1(4, 0);
    for (int i = 0; i < 5; ++i) f1[i] = f1[i] * 10;
    for (int i = 0; i < 4; ++i) g1[i] = f1[i + 1] + 1;

    std::vector<int> f2 = {1, 2, 3, 4, 5}, g2(4, 0);
    for (int i = 0; i < 4; ++i) {
        f2[i] = f2[i] * 10;
        g2[i] = f2[i + 1] + 1; // 错误：读取尚未更新的 f2[i+1]
    }
    std::cout << "非法融合 (RAW d=-1): 正确 g1[0]=" << g1[0]
              << " vs 错误 g2[0]=" << g2[0] << "\n";

    // 3) 非法融合反例 2：反依赖 WAR 被破坏
    std::vector<int> p1 = {1, 2, 3, 4, 5}, q1(5, 0);
    for (int i = 1; i < 5; ++i) q1[i] = p1[i - 1] * 2;
    for (int i = 0; i < 5; ++i) p1[i] = 99;

    std::vector<int> p2 = {1, 2, 3, 4, 5}, q2(5, 0);
    for (int i = 0; i < 5; ++i) {
        if (i >= 1) q2[i] = p2[i - 1] * 2; // 错误：p2[i-1] 已被上轮覆写成 99
        p2[i] = 99;
    }
    std::cout << "非法融合 (WAR 破坏): 正确 q1[2]=" << q1[2]
              << " vs 错误 q2[2]=" << q2[2] << "\n";

    // 4) 逆操作循环裂变 (Loop Fission)：隔离依赖链，拯救向量化
    std::vector<int> x1 = {1, 2, 3, 4, 5}, y1(5), z = {10, 20, 30, 40, 50};
    for (int i = 1; i < 5; ++i) {
        x1[i] = x1[i - 1] + 3; // 跨迭代真依赖 (d=+1)
        y1[i] = z[i] * 2;      // 无依赖，却被一起拖慢
    }

    std::vector<int> x2 = {1, 2, 3, 4, 5}, y2(5);
    for (int i = 1; i < 5; ++i) x2[i] = x2[i - 1] + 3; // 串行循环
    for (int i = 1; i < 5; ++i) y2[i] = z[i] * 2;      // 彻底独立，可 SIMD 向量化！
    std::cout << "循环裂变一致性: x=" << (x1 == x2 ? "true" : "false")
              << ", y=" << (y1 == y2 ? "true" : "false") << "\n";
    return 0;
}
```

使用 `g++ -std=c++17 -O2 -Wall -Wextra exp4_fusion_fission.cpp -o exp4_fusion_fission && ./exp4_fusion_fission` 编译运行输出：

```text
合法融合 + 标量替换一致: true, c[5]=16
非法融合 (RAW d=-1): 正确 g1[0]=21 vs 错误 g2[0]=3
非法融合 (WAR 破坏): 正确 q1[2]=4 vs 错误 q2[2]=198
循环裂变一致性: x=true, y=true
```

---

## 八、局部性与指令级并行终极优化：展开、交换、分块与向量化

走到这一步，我们已经拥有了干净、无冗余分支、无多余乘法的规范循环。最后四把利器将把 CPU/GPU 的硬件带宽和并行算力彻底榨干！

### 8.1 循环展开（Loop Unrolling）+ 多路累加器拆分打破 ILP 依赖链

很多教程只教“把循环体复制 4 份，写成 `sum += a[i] + a[i+1] + a[i+2] + a[i+3]`”，但这在现代 CPU 上**往往只能省下几条分支指令，却根本跑不满加法流水线**！

**为什么？**
仔细看下面两段代码的**数据依赖链长度**（记住：硬件上一次 `double` 浮点加法的延迟通常是 **3～4 个时钟周期**）：

- **假展开（单累加器串行依赖链）**：
  `sum = (((sum + a[i]) + a[i+1]) + a[i+2]) + a[i+3]` —— 由于 C++ 从左到右结合且浮点数不满足严格结合律（编译器不敢擅自重排！），每一步都必须死等前一步的结果，4 次加法依然要串行花 $4 \times 4 = 16$ 周期！
- **真展开（多路累加器拆分，Accumulator Splitting）**：
  开 4 个独立累加器 `s0, s1, s2, s3`，让它们在 4 条互不干扰的通道里并行跑，最后在循环外再加起来！（注意：对整数可直接重排，对浮点数通常需开启 `-ffast-math` 或由程序员显式拆分）。

用 Graphviz 对比这两种写法的硬件数据依赖图：

```graphviz
digraph UnrollILP {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_serial {
    label="写法 A：单累加器串行链（延迟 4T，硬件多加法器闲置！）";
    style="rounded,dashed";
    color="#dc2626";

    A0 [label="sum + a[i]", fillcolor="#fef2f2", color="#dc2626"];
    A1 [label="+ a[i+1]", fillcolor="#fef2f2", color="#dc2626"];
    A2 [label="+ a[i+2]", fillcolor="#fef2f2", color="#dc2626"];
    A3 [label="+ a[i+3]", fillcolor="#fef2f2", color="#dc2626"];
    A0 -> A1 -> A2 -> A3;
  }

  subgraph cluster_parallel {
    label="写法 B：4 路独立累加器拆分（4 通道同时发射，延迟仅 1T！）";
    style="rounded,dashed";
    color="#16a34a";

    P0 [label="s0 += a[i]", fillcolor="#f0fdf4", color="#16a34a"];
    P1 [label="s1 += a[i+1]", fillcolor="#f0fdf4", color="#16a34a"];
    P2 [label="s2 += a[i+2]", fillcolor="#f0fdf4", color="#16a34a"];
    P3 [label="s3 += a[i+3]", fillcolor="#f0fdf4", color="#16a34a"];
    Merge [label="循环外合并：(s0 + s1) + (s2 + s3)", fillcolor="#eff6ff", color="#2563eb"];

    P0 -> Merge;
    P1 -> Merge;
    P2 -> Merge;
    P3 -> Merge;
  }
}
```

#### 可运行 C++17 实验：展开与多路累加器拆分（ILP）

保存为 `exp5_unroll_ilp.cpp`，对比单累加器串行依赖链与 4 路独立累加器拆分的写法：

```cpp
#include <iostream>
#include <vector>

int main() {
    const int n = 100000;
    std::vector<double> data(n, 1.0);

    // 写法 A：仅展开下标，单累加器依然存在串行浮点加法依赖链
    double sum_single = 0.0;
    int i = 0;
    for (; i + 3 < n; i += 4) {
        sum_single = sum_single + data[i] + data[i + 1] + data[i + 2] + data[i + 3];
    }
    for (; i < n; ++i) sum_single += data[i];

    // 写法 B：展开因子 4 + 4 路独立累加器拆分（打破依赖链，释放硬件 ILP）
    double s0 = 0.0, s1 = 0.0, s2 = 0.0, s3 = 0.0;
    i = 0;
    for (; i + 3 < n; i += 4) {
        s0 += data[i];
        s1 += data[i + 1];
        s2 += data[i + 2];
        s3 += data[i + 3];
    }
    double sum_split = (s0 + s1) + (s2 + s3);
    for (; i < n; ++i) sum_split += data[i];

    std::cout << "单累加器展开: " << sum_single
              << ", 四路累加器拆分 ILP: " << sum_split << "\n";
    return 0;
}
```

使用 `g++ -std=c++17 -O2 -Wall -Wextra exp5_unroll_ilp.cpp -o exp5_unroll_ilp && ./exp5_unroll_ilp` 编译运行输出：

```text
单累加器展开: 100000, 四路累加器拆分 ILP: 100000
```

---

### 8.2 循环交换（Loop Interchange）：Cache Line 顺行与方向向量红线

在 C/C++ 中，二维数组 `mat[ROWS][COLS]` 是按**行主序（Row-Major）**存储的——第 0 行所有元素紧挨在一起，后面紧跟着第 1 行。CPU 缓存每次搬运一个 **Cache Line（通常 64 字节 = 16 个 `int`）**。

1. **性能差距**：
   - 列主序遍历（外 `j` 内 `i`）：每次步长为 `COLS * 4` 字节。如果矩阵一行有 4096 列，每次读 `mat[i][j]` 都跨过 16KB 内存，**每一次读取都是 Cache Miss**（整个 64 字节缓存行只用了 4 字节就被踢出去），性能比行主序慢 **10～30 倍**！
   - 交换为行主序（外 `i` 内 `j`）：步长为 4 字节（Stride-1），一次性把 16 个元素顺手放进 L1 Cache，后续 15 次读取命中率 100%，同时还能顺便激活硬件预取器（Hardware Prefetcher）和 SIMD 连续加载！

```graphviz
digraph LoopInterchangeCache {
  rankdir=TB;
  node [shape=record, style="filled", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  MemBad  [label="<m0> [0][0]|<m1> [0][1]|<m2> [0][2]|<m3> [0][3]|<m4> [1][0]|<m5> [1][1]|<m6> [1][2]|<m7> [1][3]", fillcolor="#fef2f2", color="#dc2626"];
  MemGood [label="<n0> [0][0]|<n1> [0][1]|<n2> [0][2]|<n3> [0][3]|<n4> [1][0]|<n5> [1][1]|<n6> [1][2]|<n7> [1][3]", fillcolor="#f0fdf4", color="#16a34a"];

  NoteBad  [shape=box, style="filled,rounded", label="列优先（外 j 内 i）：[0][0] -> [1][0] -> [0][1] -> [1][1]\n每次跨越一整行，Cache Line 利用率暴跌！", fillcolor="#fef2f2", color="#dc2626"];
  NoteGood [shape=box, style="filled,rounded", label="行优先（外 i 内 j）：[0][0] -> [0][1] -> [0][2] -> [0][3]\nStride-1 顺读，一整条 64B Cache Line 100% 命中！", fillcolor="#f0fdf4", color="#16a34a"];

  NoteBad -> MemBad [style=invis];
  MemBad:m0 -> MemBad:m4 [color="#dc2626", penwidth=1.6, constraint=false];
  MemBad:m4 -> MemBad:m1 [color="#dc2626", style=dashed, constraint=false];

  NoteGood -> MemGood [style=invis];
  MemGood:n0 -> MemGood:n1 -> MemGood:n2 -> MemGood:n3 [color="#16a34a", penwidth=1.8, constraint=false];
}
```
2. **合法性铁律（回忆第 6 章方向向量！）**：
   看下面这个绝对不能交换的嵌套循环：
   ```cpp
   // 原循环（i 在外，j 在内）
   for (int i = 1; i < R; i++)
       for (int j = 0; j < C - 1; j++)
           m[i][j] = m[i - 1][j + 1] + 1;
   ```
   写 `(i, j)` 依赖于读 `(i - 1, j + 1)`。计算距离向量：
   $$d = (i_{\text{dst}} - i_{\text{src}},\ j_{\text{dst}} - j_{\text{src}}) = (i - (i-1),\ j - (j+1)) = (+1,\ -1)$$
   方向向量为 **`(<, >)`**。在外层 `i` 先行的情况下，第一个非零分量是 `<`，完全合法！
   **但如果交换内外层（变成 `j` 在外、`i` 在内）**，方向向量瞬间翻转为 **`(>, <)`**！第一个非零分量成了 `>`，意味着计算 `m[i][j]` 时必须去读“下一轮外层循环 `j+1` 才会被算出来的 `m[i-1][j+1]`”——时间倒流，结果直接算错！

#### 可运行 C++17 实验：合法交换 vs 方向向量 `(<, >)` 非法交换

保存为 `exp6_interchange.cpp`，验证行/列优先交换的等价性以及违背方向向量后结果如何出错：

```cpp
#include <iostream>

int main() {
    // 1) 合法循环交换：行优先替代列优先求和
    const int ROWS = 3, COLS = 4;
    int mat[ROWS][COLS] = {{1, 2, 3, 4}, {5, 6, 7, 8}, {9, 10, 11, 12}};
    int sum_col = 0, sum_row = 0;

    for (int c = 0; c < COLS; ++c)
        for (int r = 0; r < ROWS; ++r)
            sum_col += mat[r][c];

    for (int r = 0; r < ROWS; ++r)
        for (int c = 0; c < COLS; ++c)
            sum_row += mat[r][c];

    std::cout << "合法循环交换求和: 列优先=" << sum_col
              << ", 行优先=" << sum_row << "\n";

    // 2) 非法循环交换反例：方向向量 (<, >) 交换后变为 (>, <) 因果倒流！
    const int R = 4, C = 4;
    int m_orig[R][C] = {{1,1,1,1},{1,1,1,1},{1,1,1,1},{1,1,1,1}};
    int m_bad[R][C]  = {{1,1,1,1},{1,1,1,1},{1,1,1,1},{1,1,1,1}};

    for (int i = 1; i < R; ++i)
        for (int j = 0; j < C - 1; ++j)
            m_orig[i][j] = m_orig[i - 1][j + 1] + 1; // 正确：方向 (<, >)

    for (int j = 0; j < C - 1; ++j)
        for (int i = 1; i < R; ++i)
            m_bad[i][j] = m_bad[i - 1][j + 1] + 1;   // 错误：方向 (>, <)

    std::cout << "非法交换 (方向(<,>)变(>,<)): 正确 m[3][0]=" << m_orig[3][0]
              << " vs 错误 m_bad[3][0]=" << m_bad[3][0] << "\n";
    return 0;
}
```

使用 `g++ -std=c++17 -O2 -Wall -Wextra exp6_interchange.cpp -o exp6_interchange && ./exp6_interchange` 编译运行输出：

```text
合法循环交换求和: 列优先=78, 行优先=78
非法交换 (方向(<,>)变(>,<)): 正确 m[3][0]=4 vs 错误 m_bad[3][0]=2
```

---

### 8.3 循环分块（Loop Tiling / Blocking）：拯救矩阵乘法与片上缓存

在经典三重矩阵乘法 $C[i][j] += A[i][k] \times B[k][j]$ 中，哪怕把循环顺序调整为 `i-k-j`（内层全部连续访存），当矩阵维度 $N = 2048$ 时（单个矩阵占用 $2048 \times 2048 \times 4\text{B} = 16\text{MB}$），L1 Cache 只有区区 **32KB**！每跑完几行 `B`，刚进 L1 Cache 的数据就被新数据挤出去了，等你算下一行 `A` 时又得重新从 DRAM 搬一遍 `B`，总体算术复用率惨不忍睹。

**循环分块（Loop Tiling / Blocking）** 的天才思路是：**不要一口吞下整行，而是把 $N \times N$ 矩阵切成 $B \times B$ 的小方块（Tile），把 3 重循环扩成 6 重循环！**

**分块大小 $B$ 怎么算？**
只要让当前同时活跃的三个 $B \times B$ 小矩阵块 $A_{\text{tile}}$、$B_{\text{tile}}$、$C_{\text{tile}}$ 的总字节数不超过 L1 Cache 容量（例如 32KB）：

$$3 \times B^2 \times 4\text{ Bytes} \le 32768\text{ Bytes} \implies B^2 \le 2730 \implies B \approx 32 \text{（取 2 的幂如 } 16 \text{ 或 } 32\text{）}$$

这样一来，每从主存把一块 $B \times B$ 搬进 L1 Cache（或 NPU 片上 SRAM），就会在片上反复参与 $B$ 次外积复用，**把对主存的访问总量整整降低 $B$ 倍（例如 32 倍）**！

用 Graphviz 展示 Loop Tiling 如何将大矩阵切分并驻留片上缓存复用：

```graphviz
digraph LoopTiling {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Big [label="片外主存 / HBM\n完整大矩阵 A, B, C (N x N)\n总容量 ~几十 MB，远超 L1 Cache！", fillcolor="#fef2f2", color="#dc2626"];
  Tile [label="切分出 B x B 小方块 (Tile)\n3 * B^2 * 4B <= 32KB\n完美驻留 L1 Cache / NPU 片上 SRAM！", fillcolor="#eff6ff", color="#2563eb", penwidth=2];
  Reuse [label="内层微核 (i, k, j in Tile)\n每个元素在片上复用 B 次\n主存访存量暴降 1/B！", fillcolor="#f0fdf4", color="#16a34a"];

  Big -> Tile [label="外层 Tile 循环 (ii, kk, jj)"];
  Tile -> Reuse [label="内层点算循环 (i, k, j)"];
}
```

#### 可运行 C++17 实验：Loop Tiling（`64x64` 矩阵分块乘法）

保存为 `exp7_tiling.cpp`，验证 6 重分块循环与普通三重 `i-k-j` 矩阵乘法的数值等价性：

```cpp
#include <iostream>
#include <vector>

int main() {
    const int N = 64;
    const int B = 16; // Tile Size：使三个 BxB 小块能同时装入 L1 Cache
    std::vector<int> A(N * N, 1), Bm(N * N, 2), C_naive(N * N, 0), C_tiled(N * N, 0);

    // 1) 普通 i-k-j 矩阵乘法
    for (int i = 0; i < N; ++i)
        for (int k = 0; k < N; ++k)
            for (int j = 0; j < N; ++j)
                C_naive[i * N + j] += A[i * N + k] * Bm[k * N + j];

    // 2) Loop Tiling 6 重分块乘法：显著减少大矩阵场景的片外主存搬运
    for (int ii = 0; ii < N; ii += B)
        for (int kk = 0; kk < N; kk += B)
            for (int jj = 0; jj < N; jj += B)
                for (int i = ii; i < ii + B; ++i)
                    for (int k = kk; k < kk + B; ++k)
                        for (int j = jj; j < jj + B; ++j)
                            C_tiled[i * N + j] += A[i * N + k] * Bm[k * N + j];

    std::cout << "Loop Tiling (64x64, Tile=16) 一致: "
              << (C_naive == C_tiled ? "true" : "false")
              << ", C[0]=" << C_tiled[0] << "\n";
    return 0;
}
```

使用 `g++ -std=c++17 -O2 -Wall -Wextra exp7_tiling.cpp -o exp7_tiling && ./exp7_tiling` 编译运行输出：

```text
Loop Tiling (64x64, Tile=16) 一致: true, C[0]=128
```

---

### 8.4 终极汇聚：前面所有优化如何共同铺平 SIMD 自动向量化之路？

学到这里，你可以回头串联起一条让人拍案叫绝的因果链——**为什么编译器做 SIMD 自动向量化（Auto-Vectorization）之前，必须把前面所有循环优化几乎跑遍？**

```mermaid
flowchart TD
    R["前置铺垫 1: Loop Rotation + Preheader + LICM<br/>保证循环体必执行，且不变表达式全部搬到循环外"] --> U["前置铺垫 2: Loop Unswitching + Loop Peeling<br/>消除不变 if 分支 + 剥离对齐起始内存地址"]
    U --> I["前置铺垫 3: IVE 归纳变量消除 & Interchange<br/>下标变连续步长-1指针（Stride-1 访存对齐）"]
    I --> D["前置铺垫 4: 依赖分析 & Loop Fission<br/>确认无跨迭代真依赖冲突（或用裂变隔离开依赖链）"]
    D --> V["终极收获: SIMD Auto-Vectorization<br/>成功打包为 AVX2 / NEON / RVV 向量指令！<br/>单周期吞吐提升 4x ~ 16x"]

    style V fill:#f0fdf4,stroke:#16a34a,stroke-width:2px
```

---

## 九、现代编译器工业视角：LLVM Pass 管线与 MLIR 结构化循环

最后，我们把视线从概念拉到你未来真正会打交道的工业编译器源码上——**LLVM** 与 **MLIR**。

### 9.1 LLVM 中的标准 Loop Pass 顺序

在 LLVM 新 Pass 管理器（NPM, New Pass Manager）中，针对循环的标准化处理顺序高度讲究（**Phase Ordering**）：

1. **`LoopSimplifyPass`**：强行构造出唯一的 `Preheader`、单一 `Latch` 和 `Dedicated Exit Blocks`。
2. **`LoopRotatePass`**：把 `while` 形态旋转成 `Guard + do-while` 形态。
3. **`LCSSAPass`**：在专用退出块插入闭合 `.lcssa` $\phi$ 节点，隔离内外数据流。
4. **`LICMPass`**：基于 `MemorySSA` 与别名分析（`AliasAnalysis`）执行安全外提与标量提升。
5. **`IndVarSimplifyPass`**：调用 `ScalarEvolution (SCEV)` 统一简化归纳变量并执行 LFTR。
6. **`SimpleLoopUnswitchPass`**：在代价模型约束下外提循环不变分支。
7. **`LoopVectorizePass` & `LoopUnrollPass`**：在循环已经极其干净纯粹的黄金时机，完成 SIMD 向量化与循环展开！

### 9.2 为什么 MLIR 的 `scf.for` / `affine.for` 让循环优化如虎添翼？

在传统的低级 IR（如 LLVM IR / Bril）里，循环被彻底打散成了一堆基本块（BB）和跳转边（`br` / `cond_br`）。每次你想做 **Loop Interchange** 或 **Loop Tiling**，都必须痛苦地：
- 重新跑支配树和回边搜索来“猜”哪几个块是一个循环；
- 仔细缝合几十条跳转边和对应的 $\phi$ 节点，稍不留神 CFG 就破损崩溃。

而在 **MLIR**（特别是 **`scf` 结构化控制流方言** 和 **`affine` 多面体仿射方言**）中，循环本身就是一等公民（Region-based 结构化操作）！

```mlir
// MLIR affine.for 直接在 IR 语法层保留了边界、步长与多维数组仿射索引！
affine.for %i = 0 to %N {
  affine.for %j = 0 to %M {
    %val = affine.load %A[%i, %j] : memref<?x?xf32>
    %res = arith.mulf %val, %cst : f32
    affine.store %res, %B[%i, %j] : memref<?x?xf32>
  }
}
```

在这种高层 IR 上：
- **没有散落的基本块和 `goto` 边**，循环头和 `Preheader` 天然结构化；
- **多面体编译模型（Polyhedral Model）**可以直接用线性代数整数矩阵解出跨迭代依赖向量，**几行代码就能一键完成 Loop Interchange、Loop Fusion、Loop Tiling 和向量化**，彻底解决了传统 CFG 级循环优化难以大刀阔斧改造嵌套循环的顽疾！

---

## 十、十道进阶核心概念自查题

检验你是否真正掌握了循环优化背后的底层逻辑（先自己作答，再点击展开核对解析）：

1. **为什么现代编译器在做 LICM 之前，通常要先跑一遍 `LoopRotationPass`（把 `while` 旋转成 `Guard + do-while`）？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：为了保证只要进入循环体就至少执行一次，让循环体指令支配所有循环出口（Must-Execute）。**
   在未旋转的 `while` 循环里，循环头可能第一次检查就退出，因此循环体里的除法、访存等非投机安全指令不支配循环出口，LICM 不敢把它们外提到 `Preheader`。经过 `LoopRotate` 并在外层加上 `Guard` 后，进入 `Preheader` 就意味着肯定会进循环执行至少一轮，大幅解放了 LICM；同时还把每轮两次跳转减少为一次条件回边跳转。
   </details>

2. **什么叫 LCSSA（Loop-Closed SSA）？只有单个前驱时在退出块插 `phi [%x, %loop_body]` 难道不是浪费吗？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：不是浪费，而是为了将循环内部变量与外部代码完全解耦，实现模块化循环变换。**
   当编译器对循环进行克隆（如 Loop Unswitching）、展开或删除时，循环内部的变量名会被重命名或复制多份。在 LCSSA 形态下，外部代码一律只引用退出块边界上那几个集中的单参数 $\phi$ 节点，编译器只需维护循环出口这一个“接口”，绝不需要满函数去修改外部所有使用者的引用。
   </details>

3. **同样是循环不变量，为什么 `a * b` 哪怕在 `if (flag)` 里面也能外提到 `Preheader`，但 `a / b` 却绝对不行？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：因为 `a * b`（无溢出陷阱的前提下）属于“投机安全（Safe to Speculate）”指令，而 `a / b` 可能引发硬件异常。**
   当 `flag` 原本为假时，原程序根本不会执行 `if` 内部。把纯计算 `a * b` 投机外提最多白算一次乘法，不会改变程序可观测行为；而把 `a / b` 外提，一旦 `b == 0` 就会在原程序原本安全的情况下凭空触发除零崩溃。
   </details>

4. **为什么在没有 `__restrict` 或别名分析证明时，编译器不敢把循环内的 `*out_sum += arr[i]` 提升到寄存器变量 `tmp` 里？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：因为存在“可能别名（May-Alias）”风险。**
   调用者完全有可能传入 `out_sum = &arr[3]`。如果循环体把 `*out_sum` 缓存在寄存器里等到最后再写回内存，那么在第 3 轮之后读取 `arr[3]` 时读到的就是旧值而非更新值（甚至最后写回把 `arr[3]` 覆盖坏），破坏程序语义。
   </details>

5. **为什么把循环外提的“循环不变量”塞进 `Preheader` 太多时，程序运行速度反而可能变慢？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：因为会急剧抬高“寄存器压力（Register Pressure）”，引发寄存器溢出（Register Spilling）。**
   外提到 `Preheader` 的变量必须在整个循环执行期间持续占用物理寄存器。一旦同时存活变量数超过 CPU 寄存器数量（如 x86-64 只有 16 个通用寄存器），多余变量被迫写入内存栈帧再读回，用昂贵的内存读写替代原本便宜的算术重算，得不偿失。
   </details>

6. **在 LLVM 的 SCEV（标量演化）框架下，如果 `i` 的表达式是 `{0, +, 1}`，那么两级衍生变量 `j = 4*i + 10` 与 `k = 2*j + 5` 对应的 `AddRecExpr` 分别是什么？做 LFTR 把 `i < n` 替换为 `j < 4*n + 10` 时必须检查什么？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：`SCEV(j) = {10, +, 4}`，`SCEV(k) = {25, +, 8}`。做 LFTR 必须检查两件事：1）乘法系数 `c` 的正负号（负系数需翻转比较符号，或改用 `!=`）；2）`4*n + 10` 绝对不会发生整数算术溢出回绕（No Signed/Unsigned Wrap）。**
   </details>

7. **为什么在编译器里既有“循环融合（Loop Fusion）”，又有看似完全相反的“循环裂变（Loop Fission）”？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：两者解决的矛盾不同。**
   当两个相邻循环共享数据（如中间数组）且不超出寄存器/缓存容量时，**Loop Fusion** 能消灭中间内存往返；但当一个大循环内部混杂了“跨迭代串行依赖语句”和“完全独立的语句”，或者工作集过大撑爆寄存器与 L1 Cache 时，**Loop Fission** 可以把独立语句拆分出来单独激活 SIMD 向量化，并缓解缓存颠簸。
   </details>

8. **为什么单靠 `Loop Unrolling` 写成 `sum += a[i] + a[i+1] + a[i+2] + a[i+3]`，在面对浮点累加时往往达不到 4 倍加速？怎么改写？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：因为单个累加器 `sum` 上依然挂着一条长长的串行真依赖（RAW）链，CPU 的多个执行端口在等前一次 3～4 周期的浮点加法算完。**
   解决方法是**多路累加器拆分（Accumulator Splitting）**：用 `s0, s1, s2, s3` 四个互不依赖的局部变量分别接收 `a[i], a[i+1], a[i+2], a[i+3]`，最后在循环外合并 `(s0 + s1) + (s2 + s3)`。
   </details>

9. **对于嵌套循环 `for i=1..R-1: for j=0..C-2: m[i][j] = m[i-1][j+1] + 1`，它的依赖方向向量是什么？为什么不能做循环交换（Loop Interchange）？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：距离向量为 `(+1, -1)`，方向向量为 `(<, >)`。**
   在 `i` 在外、`j` 在内时，第一个非零分量是 `<`，因果正常；一旦交换变成 `j` 在外、`i` 在内，方向向量翻转为 **`(>, <)`**，第一个非零分量变成 `>`（负方向依赖），意味着在计算 `m[i][j]` 时必须去读取下一外层轮次 `j+1` 还没算出来的 `m[i-1][j+1]`，变换非法。
   </details>

10. **在深度学习硬件上做 `MatMul + Bias + ReLU` 算子融合，以及对 `MatMul` 做 `Loop Tiling` 分块，它们在第一性原理上共同对抗的是同一个物理瓶颈——什么瓶颈？**
    <details>
    <summary>点击查看答案与解析</summary>
    **答案：内存墙（Memory Wall）——即芯片计算单元算力极高，但往返片外主存（DRAM/HBM）的带宽有限、延迟极大。**
    `Loop Tiling` 通过把工作集锁进容量极小的 L1 Cache / 片上 SRAM 让每个读取的元素复用 $B$ 次；`Kernel Fusion` 则让 `MatMul` 算出的累加器块在片上就地完成 `Bias + ReLU`，彻底省掉中间张量往返 HBM 的读写流量。二者本质上都是“**最大化片上数据复用，最小化片外主存访问**”。
    </details>

---

## 十一、参考资料与延伸阅读

1. Cornell CS6120 (Advanced Compilers): *Lecture 11 — Loop Optimizations*
2. Keith D. Cooper & Linda Torczon: *Engineering a Compiler* (Chapter 10: Scalar Optimization & Loop Optimizations)
3. Randy Allen & Ken Kennedy: *Optimizing Compilers for Modern Architectures* (经典数据依赖分析、循环交换/融合/裂变/分块圣经)
4. [LLVM Loop Terminology, Canonical Loops & LCSSA](https://llvm.org/docs/LoopTerminology.html)
5. [LLVM ScalarEvolution (SCEV) Overview](https://llvm.org/docs/Passes.html#indvars-induction-variable-simplification)
6. [MLIR Affine & SCF Dialects Documentation](https://mlir.llvm.org/docs/Dialects/Affine/)
