---
author: hqu-little-boy
pubDatetime: 2026-12-01T06:30:00Z
title: 编译器循环优化完全指南：从自然循环、LICM、归纳变量消除、循环外提到深度学习算子融合
featured: false
draft: false
tags:
  - 编译原理
  - 编译器优化
  - 循环优化
  - 归纳变量消除
  - 循环融合
  - 深度学习编译器
  - SSA
  - C++
  - 教程
description: 面向初学者的编译器循环优化系统教程（基于 Cornell CS6120 Lecture 11 整理与深度扩展）。从自然循环与循环不变代码外提（LICM）回顾出发，零门槛拆解归纳变量消除（IVE）与强度削弱（把数组下标乘法变为指针递增，并结合 SSA φ 节点与复制传播/DCE 彻底清理）、循环外提（Loop Unswitching）、循环融合（Loop Fusion）合法性边界（RAW/WAR 跨迭代依赖反例）、中间数组消除与深度学习 MatMul+ReLU 算子融合，以及循环展开、循环交换（Cache 行主序局部性）、循环剥离与局部性变换；全文对每个首次出现的专业术语给出通俗解释，配备 15 张 Graphviz 与 Mermaid 可视化图表，并附完整编译实测通过的 C++17 实验源码与自查题。
---

> **导读**：在前面的 CS6120 系列教程中，我们已经打好了三块基石：
> - [《编译器数据流分析完全指南》](/posts/data-flow-analysis-reaching-definitions-to-worklist-complete-tutorial/)：搞懂了数据如何在指令之间流动（可达定义、活跃变量、Worklist 算法）。
> - [《编译器全局控制流分析与优化完全指南》](/posts/global-control-flow-analysis-dominance-loops-licm-complete-tutorial/)：用支配树（Dominator Tree）与回边定义了什么是“自然循环”，并推出了第一个循环优化——**循环不变代码外提（LICM）**。
> - [《静态单赋值形式（SSA）与 Phi 节点插入完全指南》](/posts/ssa-static-single-assignment-phi-insertion-mlir-complete-tutorial/)：掌握了现代编译器最核心的 IR 形态 **SSA** 与 $\phi$（Phi）节点。
>
> **为什么要把宝贵的编译器工程精力重点砸在“循环”上？**
> 计算机科学中有一条著名的经验法则（90/10 法则）：**程序 90% 的运行时间，往往消耗在不到 10% 的循环代码里。** 在科学计算、图像处理以及今天的 AI 大模型推理/训练中，绝大多数算力都花在嵌套循环上。哪怕把循环体内部省掉一条乘法指令、消掉一次分支判断、或者少读写一次片外内存，性能提升都会被循环次数放大成百上千倍。
>
> 本文将围绕康奈尔大学经典课程 **Cornell CS6120（Lecture 11: Loop Optimizations）**，为你系统拆解经典循环优化的完整武器库：
> 1. **自然循环与 LICM 快速回顾**：复习单入口循环骨架、`Preheader` 门厅块与循环不变代码外提的安全边界。
> 2. **归纳变量消除（Induction Variable Elimination）与强度削弱**：看懂 `a[i]` 背后隐藏的乘法开销，如何通过三步算法（含 SSA $\phi$ 环识别）将乘法退化为指针加法递增，并用复制传播 + 死代码消除彻底清理旧变量。
> 3. **循环外提（Loop Unswitching）**：把循环体内“与迭代无关”的 `if/else` 搬到循环外面，消除每次迭代的分支预测惩罚，为 SIMD 向量化铺平道路。
> 4. **循环融合（Loop Fusion）与深度学习算子融合**：如何把相邻循环合二为一、彻底消灭中间数组，看透 GPU/NPU 上 **MatMul + ReLU** 融合的底层“内存墙”动机，并用真实反例拆解什么情况下融合会破坏语义（RAW / WAR 依赖冲突）。
> 5. **其他核心循环变换全景**：**循环展开（Unrolling）**、**循环交换（Interchange）**、**循环剥离（Peeling）** 与 **局部性变换（Locality / Tiling）**。
> 6. **完整 C++17 实验源码与自查题**：所有优化对比与反例均附带编译实测通过的 C++17 代码，并在正文中**对每一个首次出现的专业术语给出通俗解释**，搭配 **13 张 Graphviz 与 Mermaid 可视化图表**（支持缩放、拖拽、全屏与查看源码）。

---

## 目录（Table of contents）

---

## 零、初学者前置核心名词速查表 & 课程勘误

如果你是第一次系统学习编译器循环优化，先花 1 分钟浏览下表，建立一个直观地图。**正文中每个术语第一次出场时，我们还会结合代码和图形再细讲一遍**：

| 术语 / 缩写 | 英文全称 | 通俗解释 |
| :--- | :--- | :--- |
| **基本块（BB）** | Basic Block | 一段**单入口、单出口、直线顺序执行**的指令序列，中间没有任何跳转或分支。 |
| **控制流图（CFG）** | Control Flow Graph | 把基本块当成“节点”、把条件/循环跳转当成“有向箭头”画出来的程序执行地图。 |
| **支配（Dom）** | Domination | 从函数入口到达块 $B$ 的**每一条**路径都必须经过块 $A$，称 $A$ 支配 $B$。 |
| **回边（Back Edge）** | Back Edge | 从循环尾部跳回循环头部 $H$ 的有向边 $u \to H$，且满足 $H$ 支配 $u$。 |
| **自然循环** | Natural Loop | 由回边定义的结构化循环：是一个**强连通**子图，且只有唯一的外部入口节点（循环头）。 |
| **前置头块（Preheader）** | Loop Preheader | 专门插在循环头外面的“门厅块”，用来安全存放从循环里搬出来的初始化或外提代码。 |
| **中间表示（IR）** | Intermediate Representation | 编译器内部用来分析与优化的通用代码形式；CS6120 使用的教学 IR 叫 **Bril**。 |
| **SSA 与 $\phi$ 节点** | Static Single Assignment / Phi Node | 每个变量在代码文本中只赋值一次；在汇合点（如循环头）用 $\phi$ 节点选择来自不同前驱路径的变量版本。 |
| **LICM** | Loop-Invariant Code Motion | **循环不变代码外提**：把循环里每次迭代结果都一模一样的计算，搬到 `Preheader` 里只算一次。 |
| **归纳变量（IV）** | Induction Variable | 在循环中随着迭代次数按固定规律（线性/仿射规律）变化的变量，比如循环计数器 `i`。 |
| **强度削弱** | Strength Reduction | 用**开销更低**的指令替换**开销更高**的指令（最典型：把循环里的乘法替换为加法）。 |
| **复制传播 / DCE** | Copy Propagation / Dead Code Elimination | 复制传播把 `y = x` 后面的 `y` 直接替换成 `x`；DCE 删除结果再也没人用的废指令。 |
| **循环外提 / 反开关** | Loop Unswitching | 把循环体里条件不随迭代变化的 `if/else` 搬到循环外面，克隆出两个无分支的干净循环。 |
| **循环融合** | Loop Fusion | 把两个相邻且迭代结构相同的循环合并成一个，减少循环控制开销并提升数据复用。 |
| **跨迭代依赖** | Loop-Carried Dependence | 当前迭代 $i$ 的计算依赖于另一轮迭代（如 $i-1$ 或 $i+1$）产生或读取的数据。 |
| **Kernel 融合** | Kernel Fusion | 深度学习编译器（如 TVM/XLA/MLIR）把多个算子（如矩阵乘 + 激活函数）融合成单个 GPU/NPU 核函数，避免频繁读写显存。 |
| **ILP** | Instruction-Level Parallelism | **指令级并行**：现代 CPU 在同一个时钟周期内同时执行多条互不依赖的指令的能力。 |
| **空间局部性 & Cache Line** | Spatial Locality & Cache Line | CPU 缓存按“块（缓存行，通常 64 字节）”批量搬运内存；连续顺序访问数组能一次性命中缓存，跳跃访问则会频繁“未命中（Cache Miss）”。 |

下面这张全景图展示了本文各模块之间的逻辑关系：

```mermaid
flowchart TD
    Root["CS6120 P11: 经典循环优化全景"] --> S1["一、基础回顾<br/>自然循环 / Preheader / LICM"]
    Root --> S2["二、归纳变量消除 IVE<br/>基本IV / 衍生IV / 强度削弱 / 指针递增"]
    Root --> S3["三、循环外提 Unswitching<br/>消除循环内不变分支 / 赋能向量化"]
    Root --> S4["四、循环融合 Loop Fusion<br/>合法性依赖检查 / 中间数组消除 / AI 算子融合"]
    Root --> S5["五、其他重要变换<br/>展开 Unrolling / 交换 Interchange / 剥离 Peeling / 局部性"]
    Root --> S6["六、工程实践与验证<br/>依赖全景图 / C++17 实测源码 / 自查题"]

    S1 --> S2 --> S3 --> S4 --> S5 --> S6

    style Root fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style S1 fill:#f0fdf4,stroke:#16a34a
    style S2 fill:#fefce8,stroke:#ca8a04
    style S3 fill:#f3e8ff,stroke:#9333ea
    style S4 fill:#fff7ed,stroke:#ea580c
    style S5 fill:#ecfeff,stroke:#0891b2
    style S6 fill:#fdf2f8,stroke:#db2777
```

> **课程学习贴士：CS6120 Lecture 11 常见语音转录勘误表**
>
> 如果你正在结合 Cornell CS6120 课程视频和英文自动字幕（AI 转录）学习本讲，以下 4 处高频听写错误容易造成困惑，阅读前建议先核对：
>
> | 字幕原词（AI 听写错误） | 实际课程专业术语 | 正确含义说明 |
> | :--- | :--- | :--- |
> | `"Braille"` | **Bril** | 课程使用的教学中间表示（Big Red Intermediate Language），与盲文无关 |
> | `"find nodes"` | **phi nodes**（$\phi$ 节点） | SSA 形式中用来合并不同控制流路径变量值的特殊指令 |
> | `"AI pointer"` | **`a_i` pointer** | 变量名 $a_i$（指向数组 `a` 第 $i$ 个元素的指针），并非人工智能指针 |
> | `"c plus i plus d"` | **`c * i + d`** | 衍生归纳变量的仿射线性表达式 $c \times i + d$ |

---

## 一、温故知新：自然循环与循环不变代码外提（LICM）

在动手改造循环之前，编译器首先得回答一个最基础的问题：**在一堆密密麻麻的 `goto` / 跳转指令中，到底哪几块代码才算一个“循环”？**

### 1.1 什么是自然循环（Natural Loop）？

在编译器眼中，高级语言里的 `for`、`while`、`do-while` 编译到底层 IR 后都会变成一张**控制流图（CFG, Control Flow Graph）**——图上的节点是**基本块（Basic Block，顺序执行、无内部跳转的一小段指令）**，有向边代表跳转方向。

在 CFG 中，一个**自然循环（Natural Loop）**是满足以下两个严格条件的**强连通分量**（集合内任意节点都能沿循环内部路径互相到达）：

1. **单入口块（Single Entry / Loop Header）**：整个循环有且仅有一个节点（称为**循环头，Header**）会接收来自循环外部的跳转边。绝不允许半路从循环外面直接跳进循环体中间。
2. **支配约束**：从函数入口出发到达循环内任何节点，都**必须先经过循环头**（即循环头**支配（Dominates）**循环中的所有节点）。

> **为什么需要前置头块（Preheader）？**
> 假设我们要把某条初始化或外提指令放到“进入循环之前执行一次”，能直接放进循环头 `Header` 吗？**绝对不行！** 因为每次迭代通过**回边（Back Edge，从循环体尾块指回 `Header` 的边）**跳回 `Header` 时，`Header` 还会被重复执行。
> 因此，编译器会在循环头外面专门插入一个空的基本块，称为 **Preheader（前置头块）**。所有原本从循环外部指向 `Header` 的边，统一先汇入 `Preheader`，再由 `Preheader` 唯一指向 `Header`。

用 Graphviz 直观对比插入 `Preheader` 前后的自然循环骨架：

```graphviz
digraph NaturalLoopPreheader {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_before {
    label="插入 Preheader 前（多个外部入口直接指入 Header）";
    style="rounded,dashed";
    color="#94a3b8";

    E1 [label="外部块 Entry1", fillcolor="#f8fafc", color="#64748b"];
    E2 [label="外部块 Entry2", fillcolor="#f8fafc", color="#64748b"];
    H1 [label="Header (循环头)\n条件检查 i < n", fillcolor="#eff6ff", color="#2563eb"];
    B1 [label="Body (循环体)\n...回边跳回 Header...", fillcolor="#fefce8", color="#ca8a04"];
    X1 [label="Exit (循环出口)", fillcolor="#f0fdf4", color="#16a34a"];

    E1 -> H1;
    E2 -> H1;
    H1 -> B1 [label="true"];
    H1 -> X1 [label="false"];
    B1 -> H1 [label="回边 (Back Edge)", color="#dc2626", fontcolor="#dc2626"];
  }

  subgraph cluster_after {
    label="插入 Preheader 后（外提代码的唯一安全门厅）";
    style="rounded,dashed";
    color="#2563eb";

    E3 [label="外部块 Entry1", fillcolor="#f8fafc", color="#64748b"];
    E4 [label="外部块 Entry2", fillcolor="#f8fafc", color="#64748b"];
    PH [label="Preheader (门厅块)\n只执行一次！放置外提指令", fillcolor="#f3e8ff", color="#9333ea", penwidth=2];
    H2 [label="Header (循环头)\n条件检查 i < n", fillcolor="#eff6ff", color="#2563eb"];
    B2 [label="Body (循环体)", fillcolor="#fefce8", color="#ca8a04"];
    X2 [label="Exit (循环出口)", fillcolor="#f0fdf4", color="#16a34a"];

    E3 -> PH;
    E4 -> PH;
    PH -> H2;
    H2 -> B2 [label="true"];
    H2 -> X2 [label="false"];
    B2 -> H2 [label="回边 (Back Edge)", color="#dc2626", fontcolor="#dc2626"];
  }
}
```

---

### 1.2 循环不变代码外提（LICM）

**循环不变代码外提（LICM, Loop-Invariant Code Motion）** 的核心直觉非常简单：**如果在循环里面有一句计算，无论循环跑第 1 遍还是第 1000 遍，它的输入和输出结果都完全一模一样，那就干脆把它搬到 `Preheader` 里只算 1 次。**

不过，“搬代码”绝不能瞎搬。一条指令 `x = a * b` 要能安全地外提到 `Preheader`，必须同时守住以下几条底线：

1. **指令是循环不变的（Loop-Invariant）**：它的所有操作数要么是常量、要么定义在循环外部，要么本身也是另一条已经确认“循环不变”的指令。
2. **唯一定义且支配所有使用**：变量 `x` 在循环内没有被其他语句重复定义，且定义点支配循环内所有使用 `x` 的地方。
3. **安全性（要么必执行，要么无副作用）**：如果 `x = a / b` 位于循环里一个很少触发的 `if` 分支里，而当 `b == 0` 且循环根本不进这个分支时，贸然把它外提到 `Preheader` 就会在运行时凭空触发“除零崩溃”！因此，外提通常要求**该语句所在的基本块支配循环的所有出口**（保证循环一旦进入就必定执行它），或者指令本身保证绝不产生异常/内存副作用。

```cpp
// 优化前：每次迭代重复计算 a * b
for (int i = 0; i < n; i++) {
    int val = a * b;        // a 和 b 在循环内从未被修改 -> 循环不变量
    sum += arr[i] + val;
}

// 优化后（LICM）：外提到 Preheader，n 次乘法缩减为 1 次
int val = a * b;            // 位于 Preheader
for (int i = 0; i < n; i++) {
    sum += arr[i] + val;
}
```

用 Graphviz 看清 LICM 搬运指令的精确位置以及“安全边界”：

```graphviz
digraph LICMSafety {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_licm {
    label="LICM 代码外提：把循环不变计算搬到 Preheader";
    style="rounded,dashed";
    color="#2563eb";

    PH [label="Preheader（循环外，只执行 1 次）\nval = a * b  <-- 安全外提到这里！", fillcolor="#f0fdf4", color="#16a34a", penwidth=2];
    H  [label="Header: i < n ?", fillcolor="#eff6ff", color="#2563eb"];
    B  [label="Loop Body\n(原 val = a * b 已删除)\nsum += arr[i] + val", fillcolor="#fefce8", color="#ca8a04"];
    Warn [label="反例警示（不可盲目外提）：\nif (b != 0) q = a / b;\n若外提到 Preheader，当 b == 0 且本不进分支时\n会凭空触发除零崩溃！", fillcolor="#fef2f2", color="#dc2626"];

    PH -> H;
    H -> B [label="true"];
    B -> H [label="back edge"];
    H -> Warn [style=invis];
  }
}
```

---

## 二、归纳变量消除（Induction Variable Elimination）

LICM 解决的是“**完全不变**”的计算，但现实代码里更多的是“**随循环规律变化**”的计算——最典型的就是数组下标访问。

### 2.1 背景与动机：`a[i]` 背后隐藏的乘法账单

初学者写 C/C++ 或 Python 时，看到 `a[i]` 往往觉得只是一次简单的“取第 `i` 个元素”。但在汇编与机器码视角下，内存是一维线性排列的字节数组，**CPU 并不认识方括号 `[]`**。

对于一个类型为 `int`（占 4 字节）的数组 `a`，访问 `a[i]` 在底层等价于下面的地址计算：

$$\text{address}(a[i]) = \text{base\_address}(a) + i \times \text{stride}$$

其中 $\text{stride}$（**步幅/跨距**）等于单个元素的字节大小（例如 `sizeof(int) = 4`）。这意味着：

- 每次循环迭代访问一次 `a[i]`，CPU 都必须先做**一次整数乘法**（$i \times 4$），再做**一次地址加法**（$\text{base} + \text{offset}$）！
- 如果是多维数组 `mat[i][j]`，甚至每次都要算 $(i \times \text{COLS} + j) \times \text{stride}$。

在硬件电路里，乘法器的延迟和功耗通常比加法器高得多（尤其在一些轻量级嵌入式 RISC-V 核或定点硬件单元上）。有没有办法**把循环里的乘法彻底变成加法**？

这就是编译器中最经典的优化之一——**强度削弱（Strength Reduction）** 与 **归纳变量消除（IVE, Induction Variable Elimination）**：把“每次从零算 $a + i \times 4$”变成“维护一个指针变量 `a_i`，每次迭代只让它往前挪 4 个字节（`a_i += 4`）”。

---

### 2.2 什么是归纳变量？基本 vs 衍生

要让编译器自动完成这一变换，必须先给出精确的数学分类：

#### 1）基本归纳变量（Basic Induction Variable, BIV）

如果在循环中，变量 $i$ 满足以下两个条件，它就是**基本归纳变量**：
- $i$ 在循环内部**恰好只被重新定义一次**；
- 它的更新形式为：$$i = i + e \quad \text{（或 } i = i - e \text{）}$$ 其中步长 $e$ 是一个**循环不变量**（可以是常数如 `1`，也可以是循环前算好的变量 `step`）。

```text
// 典型的基本归纳变量
i = i + 1       // e = 1（常量，循环不变）
i = i + step    // e = step（在循环内不被修改，循环不变）
```

> **重要细节：在 SSA 形式下如何识别基本归纳变量？**
> 回想我们在 [SSA 专题教程](/posts/ssa-static-single-assignment-phi-insertion-mlir-complete-tutorial/) 里学过的规则：**SSA 中每个变量只能赋值一次，所以不可能写出 `i = i + 1` 这种“自己覆写自己”的语句！**
>
> 在 SSA（或 Bril / LLVM IR）中，基本归纳变量表现为一个**穿过 $\phi$ 节点的环**：
> - 在循环头 `Header`：`i_1 = phi(preheader: i_0, body: i_2)`
> - 在循环体 `Body`：`i_2 = i_1 + e`（`e` 为循环不变量）
>
> 编译器正是通过**追踪 $\phi$ 节点的数据流环路**，识别出 `i_1` 和 `i_2` 构成了“跨迭代等差递增”的基本归纳变量！

用 Graphviz 直观画出非 SSA 与 SSA 下的基本归纳变量结构：

```graphviz
digraph BasicIVInSSA {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_ssa {
    label="SSA 形式下的基本归纳变量（通过 Phi 节点形成数据流环）";
    style="rounded,dashed";
    color="#2563eb";

    PH [label="Preheader\ni_0 = 0\nstep = 1", fillcolor="#f3e8ff", color="#9333ea"];
    H  [label="Header (循环头)\ni_1 = phi(PH: i_0, Body: i_2)\ncond = (i_1 < n)", fillcolor="#eff6ff", color="#2563eb"];
    B  [label="Body (循环体)\n...使用 i_1...\ni_2 = i_1 + step", fillcolor="#fefce8", color="#ca8a04"];
    X  [label="Exit (循环出口)", fillcolor="#f0fdf4", color="#16a34a"];

    PH -> H [label="初始值 i_0"];
    H -> B  [label="true"];
    H -> X  [label="false"];
    B -> H  [label="回边传回 i_2", color="#dc2626", fontcolor="#dc2626"];
  }
}
```

#### 2）衍生归纳变量（Derived Induction Variable, DIV）

如果循环中存在另一个变量 $j$，它的值可以写成某个基本归纳变量 $i$ 的**仿射线性表达式（Affine Expression）**：

$$j = c \times i + d$$

其中：
- $i$ 是基本归纳变量；
- 乘法系数 $c$ 和加法偏移 $d$ **都是循环不变量**（或者基于其他已识别归纳变量的线性组合，可递归展开归约到 $i$）。

> **名词解释：什么是“仿射表达式（Affine Expression）”？**
> 听起来很学术，其实就是中学数学里的**一次线性函数** $y = kx + b$（常量乘以变量再加上常量偏移）。在数组下标计算中，指针 `a_i = base + i * stride` 就是最典型的仿射表达式（$c = \text{stride}$，$d = \text{base}$）。

---

### 2.3 归纳变量消除算法三步走（含强度削弱与后续清理）

编译器执行归纳变量消除的标准流程分为“识别 → 替换 → 清理”三个阶段，我们先用 Mermaid 看清全局流水线：

```mermaid
flowchart LR
    A["Step 1: 识别基本归纳变量<br/>查找 SSA φ 环 i = i + e<br/>（e 为循环不变量）"] --> B["Step 2: 识别衍生归纳变量<br/>查找仿射形式 j = c * i + d<br/>（c, d 为循环不变量）"]
    B --> C["Step 3: 强度削弱替换<br/>Preheader 初始化 j 和 j_step = c * e<br/>循环内改为 j = j + j_step"]
    C --> D["Step 4: 后续清理 Pass<br/>1. 终止条件改写 (用 j 替代 i)<br/>2. 复制传播 (Copy Propagation)<br/>3. 死代码消除 (DCE 删除旧 i)"]

    style A fill:#eff6ff,stroke:#2563eb
    style B fill:#fefce8,stroke:#ca8a04
    style C fill:#f0fdf4,stroke:#16a34a
    style D fill:#fdf2f8,stroke:#db2777
```

我们把每一步展开到指令级，看看数学上为什么完全等价：

#### Step 1 & Step 2：识别 `i` 与 `j = c * i + d`

假设循环初始时 `i = i_0`（常见 `i_0 = 0`），每次迭代 `i` 增加 `e`。那么第 $k$ 轮迭代时：
- $i^{(k)} = i_0 + k \cdot e$
- $j^{(k)} = c \cdot (i_0 + k \cdot e) + d = (c \cdot i_0 + d) + k \cdot (c \cdot e)$

看最后这个式子：
- 当 $k=0$ 时，$j$ 的初始值是 $j_0 = c \cdot i_0 + d$（如果 $i_0 = 0$，就是 $d$）。
- 每过一轮迭代，$j$ 只增加一个固定常数步长 $\Delta j = c \cdot e$！

#### Step 3：替换乘法为加法（Strength Reduction）

编译器立刻动手改造：
1. **在 `Preheader` 中**提前算好初始值和固定步长（两者都只算 1 次）：
   - `j = c * i_0 + d`
   - `j_step = c * e`
2. **在循环体中**删除原来的乘法指令 `j = c * i + d`，改为轻量级加法递增：
   - `j = j + j_step`

用 Graphviz 对比一次完整的 IR 转换（以数组指针 `a_i` 为例）：

```graphviz
digraph IVETransform {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_before {
    label="优化前：每次迭代都执行乘法 a_i = base + i * 4";
    style="rounded,dashed";
    color="#dc2626";

    PH1 [label="Preheader\ni = 0", fillcolor="#f8fafc", color="#64748b"];
    L1  [label="Loop Body\nif (i >= n) break;\naddr = base + i * 4   <-- 乘法！\nload/store *addr\ni = i + 1", fillcolor="#fef2f2", color="#dc2626"];
    PH1 -> L1;
    L1 -> L1 [label="back edge"];
  }

  subgraph cluster_after {
    label="优化后：强度削弱 + 终止条件改写 + DCE（乘法与 i 双双消失）";
    style="rounded,dashed";
    color="#16a34a";

    PH2 [label="Preheader\na_i = base            (c*0 + base)\na_end = base + n * 4  (只算一次！)", fillcolor="#f3e8ff", color="#9333ea"];
    L2  [label="Loop Body\nif (a_i >= a_end) break;\nload/store *a_i       <-- 零乘法！\na_i = a_i + 4         <-- 仅加法！", fillcolor="#f0fdf4", color="#16a34a"];
    PH2 -> L2;
    L2 -> L2 [label="back edge"];
  }
}
```

#### Step 4：千万别忘了后续清理（复制传播 + 死代码消除）

刚做完 Step 3 时，原来的基本归纳变量 `i` 可能还留在循环里自增（`i = i + 1`）。此时必须紧接着跑两个经典局部/全局优化 Pass：

1. **归纳变量终止条件改写（Linear Function Test Replacement）**：如果 `i` 只剩下一个用途——在循环头做比较 `i < n`，因为 `j = c * i + d` 是单调递增的线性函数（当 $c > 0$），`i < n` 完全等价于 `j < c * n + d`（即指针比较 `a_i < a_end`）！
2. **复制传播（Copy Propagation）**：如果变换过程中产生了多余的临时拷贝（如 `tmp = j`），直接把 `tmp` 替换为 `j`。
3. **死代码消除（Dead Code Elimination, DCE）**：现在再看一眼变量 `i`，循环体和条件判断里**没有任何人再用 `i` 了**！于是 `i = 0` 和 `i = i + 1` 被 DCE 彻底抹去——不仅消除了乘法，连原本用来计数的寄存器和加法指令也一并省掉了！

```cpp
// 优化前：数组下标访问（每次迭代隐含乘法 i * sizeof(int) + 计数器 i 自增）
for (int i = 0; i < 100; i++) {
    a[i] = a[i] * 2 + 1;
}

// 优化后：指针递增替代下标，旧归纳变量 i 被完全消除
int* a_i = a;
int* a_end = a + 100;   // 循环不变量，在 Preheader 只算一次
while (a_i < a_end) {
    *a_i = (*a_i) * 2 + 1;
    a_i++;              // 底层等价于地址 += sizeof(int)（仅加法）
}
```

---

## 三、循环外提（Loop Unswitching）

说完了“把循环里的算术运算变轻”，我们再来看第二种极其影响现代 CPU 流水线的隐形杀手：**循环内的不变条件分支**。

### 3.1 为什么循环里的 `if (cond)` 很讨厌？

观察下面这段在业务代码和科学计算中极为常见的模式：

```cpp
for (int i = 0; i < n; i++) {
    if (mode == FAST_MODE) {  // mode 在循环里压根不会变！
        res[i] = a[i] * 2;
    } else {
        res[i] = a[i] + 1;
    }
}
```

哪怕 `mode == FAST_MODE` 在整个循环执行期间永远为真，不经优化的循环体里依然存在：
1. **每次迭代的判断与分支开销**：假设循环跑 100 万次，就要白白执行 100 万次 `cmp` 和条件跳转指令（即使 CPU 有分支预测器，也占用了发射槽位和预测表项）。
2. **彻底堵死下游高级优化**：现代编译器想把循环自动变成 **SIMD 向量化指令（一次算 8 个或 16 个 `int`）**，但只要循环体里横着一个 `if/else` 控制流分支，向量化 Pass 往往就会直接放弃（因为不同分支需要掩码或控制流展平，代价高昂）。

### 3.2 核心思想：把开关（Switch）搬出循环

**循环外提（Loop Unswitching，直译“循环反开关”）** 的做法非常干脆：

> 当循环体中存在一个**条件表达式为循环不变量**的分支判断时，直接把这个 `if (cond)` 提到循环外面，然后将原循环**克隆出两个版本**——`true` 分支一个纯洁循环、`false` 分支一个纯洁循环！

用 Graphviz 直观对比变换前后的控制流图：

```graphviz
digraph LoopUnswitching {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_before {
    label="优化前：循环体内部每轮都在反复判断不变条件 cond";
    style="rounded,dashed";
    color="#dc2626";

    H1 [label="Header: i < n", fillcolor="#eff6ff", color="#2563eb"];
    C1 [label="if (cond) ?\n（每次迭代重复判断！）", shape=diamond, fillcolor="#fef2f2", color="#dc2626"];
    T1 [label="f(arr[i])", fillcolor="#fefce8", color="#ca8a04"];
    F1 [label="g(arr[i])", fillcolor="#fff7ed", color="#ea580c"];
    J1 [label="i++", fillcolor="#f8fafc", color="#64748b"];

    H1 -> C1 [label="loop"];
    C1 -> T1 [label="true"];
    C1 -> F1 [label="false"];
    T1 -> J1;
    F1 -> J1;
    J1 -> H1 [label="back edge"];
  }

  subgraph cluster_after {
    label="优化后：cond 只判断一次，生成两个无分支干净循环";
    style="rounded,dashed";
    color="#16a34a";

    C2 [label="if (cond) ?\n（循环外只判断 1 次）", shape=diamond, fillcolor="#f3e8ff", color="#9333ea"];
    L_T [label="Loop Version A\nfor i=0..n: f(arr[i])\n（无分支，可 SIMD 向量化！）", fillcolor="#f0fdf4", color="#16a34a"];
    L_F [label="Loop Version B\nfor i=0..n: g(arr[i])\n（无分支，可 SIMD 向量化！）", fillcolor="#ecfeff", color="#0891b2"];

    C2 -> L_T [label="true"];
    C2 -> L_F [label="false"];
  }
}
```

### 3.3 收益与代价权衡（为什么不能无脑外提？）

- **三大收益**：
  1. 消除了循环内每次迭代的条件测试与跳转开销。
  2. 每个特化后的循环体都是纯直线代码（无内部控制流分叉），更容易触发 **LICM、常量折叠、SIMD 自动向量化**。
  3. 对单一分支而言，代码体积只增加一倍，**代码膨胀可控**。
- **潜在风险（工程权衡）**：
  - 如果一个循环里有 $k$ 个互不相关的循环不变 `if` 分支，全部外提会导致生成 $2^k$ 个循环副本，引发**代码体积指数爆炸（Code Bloat）**，反而把 CPU 的**指令缓存（I-Cache）**撑爆！因此工业级编译器（如 LLVM 的 `SimpleLoopUnswitch`）会对代码增长设置严格的阈值上限。
- **核心依赖分析**：依赖 **循环不变性分析（Loop Invariance Analysis）**，严格证明分支条件 `cond` 在循环任何路径上都不会被改写。

---

## 四、循环融合（Loop Fusion）与深度学习算子融合

如果说前三个优化都在“**单个循环内部**”精雕细琢，那么**循环融合（Loop Fusion）**则是跨循环级别的“合纵连横”——它不仅在传统 CPU 编译器中重要，更是今天 **AI 编译器（TVM / XLA / MLIR / Triton）压榨 GPU 与 NPU 性能的第一杀器**。

### 4.1 核心思想与基础示例

**循环融合（Loop Fusion）** 的直观定义：当程序中有两个**相邻的、具有相同迭代边界与步长结构**的循环时，把它们合并成**一个循环**，把第二个循环体直接拼接到第一个循环体后面。

看一个最简单的两步向量运算：

```cpp
// 优化前：两个独立的循环
for (int i = 0; i < n; i++) b[i] = a[i] * 2 + 1;   // 循环 1：写数组 b
for (int i = 0; i < n; i++) c[i] = b[i] + 3;       // 循环 2：读数组 b

// 优化后：融合为一个循环
for (int i = 0; i < n; i++) {
    b[i] = a[i] * 2 + 1;   // 刚算完 b[i]，它还热乎地躺在 CPU 寄存器 / L1 Cache 里！
    c[i] = b[i] + 3;       // 紧接着直接消费 b[i]
}
```

先看表层收益：循环控制指令（`i++`、`i < n`、跳转）减少了一半。但真正的**核弹级收益**还在后面：

---

### 4.2 杀手级收益：中间数组消除（Scalar Replacement）与深度学习 Kernel 融合

#### 1）传统 CPU 场景：彻底消灭中间数组 `b`

如果通过活跃变量分析（Liveness Analysis）发现，中间数组 `b` 在这两个循环结束之后**再也不会被程序其他地方使用（即 `b` 是 Dead 的）**，那么融合后的循环就可以进一步把数组 `b` **彻底消除掉**，替换成一个普通的局部标量 `temp`：

```cpp
// 进一步优化：消除中间数组 b，零额外内存分配与写入！
for (int i = 0; i < n; i++) {
    int temp = a[i] * 2 + 1;   // 全程留在 CPU 寄存器，根本不进内存！
    c[i] = temp + 3;
}
```

#### 2）深度学习与 GPU/NPU 场景：突破“内存墙（Memory Wall）”

在深度学习推理和训练中（比如经典的 `Linear(MatMul) + BiasAdd + ReLU`），硬件的计算速度极快（GPU Tensor Core 或 NPU 脉动阵列每秒可做数百万亿次乘加），真正的性能瓶颈往往**不是算力不够，而是数据在“片外主存（DRAM/HBM）”和“芯片内部缓存（SRAM/寄存器）”之间来回搬运的带宽太慢**——这就是体系结构中著名的**内存墙（Memory Wall）**。

如果编译器不做算子融合（Kernel Fusion），两个独立的循环会对应两次独立的 GPU/NPU Kernel 启动与四次片外内存读写；融合之后，中间张量**根本不落盘到片外内存**，直接在片上寄存器/SRAM 里接力算完！

用 Graphviz 直观对比融合前后的硬件访存路径：

```graphviz
digraph KernelFusion {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_unfused {
    label="未融合（Unfused）：中间大矩阵被迫往返片外高延迟 HBM/DRAM";
    style="rounded,dashed";
    color="#dc2626";

    HBM_In1  [label="片外内存 HBM\n读取输入 A, W", fillcolor="#f8fafc", color="#64748b"];
    K1       [label="Kernel 1: MatMul", fillcolor="#eff6ff", color="#2563eb"];
    HBM_Mid  [label="片外内存 HBM\n写入完整中间矩阵 B\n再重新读回 B！(带宽杀手)", fillcolor="#fef2f2", color="#dc2626", penwidth=2];
    K2       [label="Kernel 2: ReLU", fillcolor="#fefce8", color="#ca8a04"];
    HBM_Out1 [label="片外内存 HBM\n写出最终输出 C", fillcolor="#f0fdf4", color="#16a34a"];

    HBM_In1 -> K1 -> HBM_Mid -> K2 -> HBM_Out1;
  }

  subgraph cluster_fused {
    label="算子融合后（Kernel Fusion）：中间结果在寄存器 / 片上 SRAM 极速传递";
    style="rounded,dashed";
    color="#16a34a";

    HBM_In2  [label="片外内存 HBM\n读取输入 A, W", fillcolor="#f8fafc", color="#64748b"];
    K_Fused  [label="Fused Kernel\nMatMul --> [片上寄存器/SRAM] --> ReLU\n（中间矩阵 B 完全消除！）", fillcolor="#f0fdf4", color="#16a34a", penwidth=2];
    HBM_Out2 [label="片外内存 HBM\n直接写出最终输出 C", fillcolor="#ecfeff", color="#0891b2"];

    HBM_In2 -> K_Fused -> HBM_Out2;
  }
}
```

---

### 4.3 合法性条件与危险陷阱：什么时候**绝对不能**融合？

循环融合威力虽大，但如果违反了**数据依赖关系（Data Dependence）**，就会直接算错答案！要合法地融合两个循环，必须同时满足三个条件：

1. **相同迭代空间**：两个循环的起止边界、步长和归纳变量结构兼容（或者可通过少量**循环剥离**对齐）。
2. **控制流邻接且无干扰**：两个循环之间没有夹杂会影响它们条件/数据的语句（或能安全重排）。
3. **无冲突的跨迭代依赖（核心红线！）**：
   > 从执行顺序来看，融合相当于把循环 2 在第 `i` 次迭代的工作，**提前**插到了循环 1 的第 `i+1, i+2, ...` 次迭代**之前**执行。
   > 因此，**绝不允许存在一条依赖关系，使得循环 2 第 `i` 次迭代需要依赖循环 1 还没来得及跑到的“未来迭代”（比如 $i+1$）**，也不允许循环 2 在第 `i` 轮提前覆写掉循环 1 在未来第 $i+1$ 轮还要读取的旧数据！

让我们用两个一针见血的**非法融合反例**来彻底吃透这条红线：

#### 反例一：真依赖（RAW, Read-After-Write）被破坏

假设原程序有两个相邻循环：

```cpp
// 原始正确语义：先让所有 f[0..4] 乘 10，再让 g[i] 读取更新后的 f[i+1]
for (int i = 0; i < 5; i++) f[i] = f[i] * 10;      // 循环 1：写 f[i]
for (int i = 0; i < 4; i++) g[i] = f[i + 1] + 1;   // 循环 2：读 f[i+1]
```

如果初始化 `f = {1, 2, 3, 4, 5}`：
- **未融合（正确）**：循环 1 跑完后 `f = {10, 20, 30, 40, 50}`，接着循环 2 读到的 `f[i+1]` 全是新值，得出 `g = {21, 31, 41, 51}`。
- **强行融合（严重错误！）**：当融合循环跑到 `i = 0` 时，只更新了 `f[0] = 10`，紧接着算 `g[0] = f[1] + 1`——**此时 `f[1]` 还没来得及乘 10（依然是旧值 `2`）**！最终算出 `g = {3, 4, 5, 6}`，全盘皆错！

#### 反例二：反依赖（WAR, Write-After-Read）被破坏

再看另一个方向相反的陷阱：

```cpp
// 原始正确语义：先让 q[i] 读完旧的 p[i-1]，循环 2 再把 p 全部覆写成 99
for (int i = 1; i < 5; i++) q[i] = p[i - 1] * 2;   // 循环 1：读 p[i-1]
for (int i = 0; i < 5; i++) p[i] = 99;             // 循环 2：写 p[i]
```

如果初始化 `p = {1, 2, 3, 4, 5}`：
- **未融合（正确）**：循环 1 读到的全是旧 `p`，算出 `q = {0, 2, 4, 6, 8}`。
- **强行融合（严重错误！）**：在 `i = 0` 时循环 2 就把 `p[0]` 改写成了 `99`；等到 `i = 1` 时，循环 1 再去读 `p[0]`，读到的就是已经被污染的 `99`，算出 `q = {0, 198, 198, 198, 198}`！

用 Mermaid 时序图一眼看穿这两个非法融合的根源（**红色虚线箭头逆转了原本必须“先全部跑完 Loop 1 再跑 Loop 2”的时间线**）：

```mermaid
flowchart LR
    subgraph Bad1["反例 1: RAW 负方向依赖 (Loop1 写 f[i], Loop2 读 f[i+1])"]
        direction TB
        W0["Iter i=0: Loop1 写 f[0]"] --> R0["Iter i=0: Loop2 读 f[1]"]
        W1["Iter i=1: Loop1 写 f[1]"]
        W1 -.->|"语义要求 f[1] 先写后读<br/>融合后却先读后写 (非法!)"| R0
    end

    subgraph Bad2["反例 2: WAR 跨迭代覆盖 (Loop1 读 p[i-1], Loop2 写 p[i])"]
        direction TB
        P0["Iter i=0: Loop2 写 p[0]=99"]
        P1["Iter i=1: Loop1 读 p[0]"]
        P0 -.->|"语义要求先读旧 p[0] 再覆写<br/>融合后 p[0] 被提前覆写 (非法!)"| P1
    end

    style Bad1 fill:#fef2f2,stroke:#dc2626
    style Bad2 fill:#fff7ed,stroke:#ea580c
```

> **进阶思考：为什么很多笔记里举的 `a[i] = a[i-1] + 1; b[i] = a[i] * 2;` 其实还能抢救，而上面两个绝对不行？**
> 细心的同学可以自己动手推一下：在 `Loop 1: a[i] = a[i-1] + 1`（$i=1..n-1$）和 `Loop 2: b[i] = a[i] * 2`（$i=0..n-1$）中，循环 2 在迭代 `i` 读的是 `a[i]`，恰好循环 1 在同一轮迭代 `i` 刚刚算完 `a[i]`！所以只要把 `i = 0` 剥离出去先算 `b[0] = a[0] * 2`，后面 $i=1..n-1$ 反而是**合法可融合**的（依赖距离为 0）。真正导致循环融合直接非法的，是上面展示的**“融合后把未来迭代的数据读写顺序倒挂（负依赖距离）”**的场景！

---

## 五、更多经典循环优化全景图

在 CS6120 第 11 讲的最后，课程还串讲了四种在现代编译器中出镜率极高的循环变换技术。它们大多与前面学过的“数据局部性”、“指令并行度”紧密相连。

### 5.1 循环展开（Loop Unrolling）

**核心做法**：把循环体手动或自动复制 $k$ 份（称为**展开因子 Unroll Factor**），每次迭代步长从 `1` 变成 `k`；如果总次数 $n$ 不能被 $k$ 整除，末尾再补一个小的收尾循环（称为 **Epilogue / 余数循环**）。

```cpp
// 展开因子 = 4
int i = 0;
for (; i + 3 < n; i += 4) {
    sum += arr[i] + arr[i + 1] + arr[i + 2] + arr[i + 3];
}
for (; i < n; i++) {   // 余数循环 (Epilogue)：处理剩下的 0~3 个元素
    sum += arr[i];
}
```

**为什么要做循环展开？**
1. **摊薄循环控制开销**：循环比较与跳转指令直接减少为原来的 $1/k$。
2. **暴露指令级并行（ILP）**：现代 CPU 有多个加法器/加载单元。如果一次写 4 个元素读取（更进一步拆成 4 个独立累加器 `sum0..sum3`），CPU 就可以在同一拍里同时发射多条指令！
3. **注意事项**：展开因子太大同样会增大代码体积（I-Cache 压力）并耗尽物理寄存器（Register Pressure），一般以 4 或 8 为常见经验值。

```mermaid
flowchart LR
    Entry["n 个元素数组"] --> MainLoop["主循环 (步长 k=4)<br/>for (; i + 3 < n; i += 4)<br/>一次处理 arr[i..i+3]<br/>分支开销降至 1/4 + 触发 ILP"]
    MainLoop -->|"剩余 0~3 个尾巴元素"| Epilogue["余数收尾循环 (Epilogue)<br/>for (; i < n; i++)<br/>逐个处理剩余元素"]
    Epilogue --> Done["完成"]

    style MainLoop fill:#f0fdf4,stroke:#16a34a
    style Epilogue fill:#fefce8,stroke:#ca8a04
```

---

### 5.2 循环交换（Loop Interchange）与 Cache 局部性

**核心做法**：对于嵌套循环，交换内外层循环的顺序，使最内层循环访问内存的步幅尽可能为 `1`（连续地址）。

> **名词解释：空间局部性（Spatial Locality）与缓存行（Cache Line）**
> CPU 嫌主存（DRAM）太慢，于是配备了高速缓存（L1/L2 Cache）。当 CPU 读取 `matrix[0][0]` 时，硬件并不会只搬 4 个字节进来，而是**顺手把相邻的 64 字节（一个 Cache Line，相当于 16 个连续 `int`）一起搬进缓存**。
> 如果你接下来读 `matrix[0][1]`，数据已经在 L1 Cache 里了（1~4 个时钟周期搞定，**Cache Hit**）；但如果你跳着去读 `matrix[1][0]`（跨越整整一行），就可能直接踩空（**Cache Miss**，花费上百个时钟周期去主存现抓）！

在 C/C++ 中，二维数组是**按行优先（Row-Major）**连续存放在内存里的。观察循环交换前后的巨大差异：

```cpp
// 优化前：外层列 j、内层行 i —— 每次内层循环都在内存里大幅度跨行跳跃！（Cache 不友好）
for (int j = 0; j < COLS; j++)
    for (int i = 0; i < ROWS; i++)
        matrix[i][j] = 0;

// 优化后（循环交换）：外层行 i、内层列 j —— 顺序扫描连续内存地址！（Cache 极度友好）
for (int i = 0; i < ROWS; i++)
    for (int j = 0; j < COLS; j++)
        matrix[i][j] = 0;
```

用 Graphviz 直观画出两种遍历顺序在物理一维内存中的轨迹对比：

```graphviz
digraph LoopInterchangeMemory {
  rankdir=TB;
  node [shape=record, style="filled", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Mem1 [label="<m0> [0][0]|<m1> [0][1]|<m2> [0][2]|<m3> [0][3]|<m4> [1][0]|<m5> [1][1]|<m6> [1][2]|<m7> [1][3]", fillcolor="#fef2f2", color="#dc2626"];
  Note1 [shape=box, style="filled,rounded", label="交换前（列优先 j 在外, i 在内）：\n访问顺序 [0][0] -> [1][0] -> [0][1] -> [1][1]\n每次都跨行大跳跃，Cache Line 利用率暴跌！", fillcolor="#fef2f2", color="#dc2626"];

  Mem2 [label="<n0> [0][0]|<n1> [0][1]|<n2> [0][2]|<n3> [0][3]|<n4> [1][0]|<n5> [1][1]|<n6> [1][2]|<n7> [1][3]", fillcolor="#f0fdf4", color="#16a34a"];
  Note2 [shape=box, style="filled,rounded", label="交换后（行优先 i 在外, j 在内）：\n访问顺序 [0][0] -> [0][1] -> [0][2] -> [0][3] -> [1][0]\n严格连续顺读，整条 Cache Line 100% 命中！", fillcolor="#f0fdf4", color="#16a34a"];

  Note1 -> Mem1 [style=invis];
  Mem1:m0 -> Mem1:m4 [color="#dc2626", penwidth=1.5, constraint=false];
  Mem1:m4 -> Mem1:m1 [color="#dc2626", style=dashed, constraint=false];

  Note2 -> Mem2 [style=invis];
  Mem2:n0 -> Mem2:n1 -> Mem2:n2 -> Mem2:n3 [color="#16a34a", penwidth=1.8, constraint=false];
}
```

> **合法性提醒**：与循环融合一样，循环交换也依赖**依赖分析（Dependence Analysis）**。只有当交换内外层顺序不会颠倒任何跨迭代读写依赖的方向时，才能安全交换。

---

### 5.3 循环剥离（Loop Peeling）

**核心做法**：把循环的前几次（或后几次）迭代从循环中“剥”出来放到循环外单独执行，让剩下的主循环变得极其干净。

**两大经典用途**：
1. **消除循环内部特判分支**：例如循环里只有 `i == 0` 时做特殊初始化（`if (i == 0) ... else ...`），把第 `0` 次剥离到循环前面，主循环里立刻没有了分支！
2. **对齐迭代空间，充当其他优化的“垫脚石”**：例如 Loop 1 从 `i = 1..n-1`，Loop 2 从 `i = 0..n-1`，剥离 Loop 2 的 `i = 0` 后，两个循环的边界就彻底对齐为 `1..n-1`，**循环融合（Loop Fusion）** 就能顺利接手！

```cpp
// 优化前：每次迭代都检查 i == 0
for (int i = 0; i < n; i++) {
    if (i == 0) out[0] = init_val;
    else        out[i] = out[i - 1] + arr[i];
}

// 优化后（循环剥离）：剥离 i = 0，主循环零分支
if (n > 0) out[0] = init_val;
for (int i = 1; i < n; i++) {
    out[i] = out[i - 1] + arr[i];
}
```

```mermaid
flowchart LR
    Orig["原循环 i = 0..n-1<br/>每轮都要判 if (i == 0)"] --> Peel["剥离第 0 轮<br/>if (n > 0) out[0] = init_val"]
    Peel --> Clean["干净主循环 i = 1..n-1<br/>out[i] = out[i-1] + arr[i]<br/>（内部彻底无分支！）"]

    style Orig fill:#fef2f2,stroke:#dc2626
    style Peel fill:#f3e8ff,stroke:#9333ea
    style Clean fill:#f0fdf4,stroke:#16a34a
```

---

### 5.4 局部性变换（Locality Transformations / Loop Tiling 简介）

当遇到矩阵乘法（$C[i][j] += A[i][k] \times B[k][j]$）这种三重循环时，仅仅靠“循环交换”往往无法让 $A$、$B$、$C$ 三个矩阵同时对 Cache 友好（在 $k$ 维度上 $B[k][j]$ 依然在跨行跳跃）。

**局部性变换**（代表性技术是 **循环分块 Loop Tiling / Blocking**）会把巨大的矩阵切成一个个刚好能塞进 CPU L1 Cache 或 NPU 片上 SRAM 的小方块（Tile），先在小方块内部把所有能复用的乘加全部算完，再换下一块——这是高性能 BLAS 库（如 OpenBLAS / cuBLAS）以及现代 AI 编译器（MLIR Affine / Linalg / Triton）最核心的底层数学变换之一。

---

## 六、总结：经典循环优化对照表与分析依赖图

下面这张 Mermaid 依赖图展示了“**前端分析 Pass**”是如何支撑起“**循环优化 Pass**”的：

```mermaid
flowchart LR
    subgraph Analysis["基础分析层（编译器先看懂代码）"]
        A1["CFG 与支配分析<br/>（自然循环 / 回边识别）"]
        A2["循环不变性分析<br/>（Loop Invariance）"]
        A3["归纳变量分析<br/>（基本 IV / 衍生 IV / φ 环）"]
        A4["数据依赖与活跃分析<br/>（RAW/WAR 依赖 / Liveness）"]
    end

    subgraph Opts["循环变换与优化层（动手改写 IR）"]
        O1["LICM（不变代码外提）"]
        O2["IVE（归纳变量消除 & 指针递增）"]
        O3["Loop Unswitching（循环外提）"]
        O4["Loop Fusion（循环融合 & 算子融合）"]
        O5["Loop Interchange（循环交换）"]
        O6["Loop Unrolling / Peeling（展开与剥离）"]
    end

    A1 --> O1 & O2 & O3 & O4 & O5 & O6
    A2 --> O1 & O2 & O3
    A3 --> O2 & O4
    A4 --> O2 & O4 & O5

    style Analysis fill:#eff6ff,stroke:#2563eb
    style Opts fill:#f0fdf4,stroke:#16a34a
```

最后，用一张汇总表收束全文所有循环优化技术的核心画像：

| 优化技术 | 核心目标 | 关键依赖分析 | 主要收益 | 潜在风险 / 需要注意的坑 |
| :--- | :--- | :--- | :--- | :--- |
| **LICM（循环不变代码外提）** | 把固定计算搬到 `Preheader` | 支配分析、循环不变性分析 | 消除每轮重复计算 | 若语句可能抛异常（如除零），不可盲目投机外提 |
| **归纳变量消除（IVE）** | 用加法递增替代 `c*i+d` 乘法 | 归纳变量分析（SSA $\phi$ 环）、不变性分析 | 消除乘法器消耗、消除冗余计数器 | 需配合复制传播与 DCE 才能删掉旧变量 `i` |
| **循环外提（Unswitching）** | 把不变条件分支搬出循环 | 循环不变性分析 | 消除分支惩罚、解锁 SIMD 向量化 | 多个不变分支组合会导致 $2^k$ 代码膨胀 |
| **循环融合（Loop Fusion）** | 合并同结构相邻循环 | 归纳变量分析、跨迭代依赖分析、活跃分析 | 减少控制开销、消除中间数组、省内存带宽 | 负方向跨迭代依赖（RAW/WAR）会直接算错 |
| **循环展开（Unrolling）** | 循环体复制 $k$ 份 | 边界/余数处理 | 减少分支次数、增加指令级并行（ILP） | 代码变长、寄存器压力升高 |
| **循环交换（Interchange）** | 调整嵌套循环内外层顺序 | 数据依赖分析 | 极大提升空间局部性与 Cache 命中率 | 若依赖方向被反转则变换非法 |
| **循环剥离（Peeling）** | 单独拆出首尾几次迭代 | 边界分析 | 消除边界 `if`、为循环融合/向量化对齐边界 | 轻微代码重复 |

> **CS6120 课程里程碑定位**：本讲（Lecture 11）正式为 Cornell CS6120 的“**函数内经典优化（Intra-procedural Classic Optimizations）**”板块画上句号——从局部优化（DCE/LVN）、数据流分析、全局控制流（支配树/LICM）、SSA 构造，一路走到今天的循环优化全家桶。后续编译器视野将转向跨过程分析、动态语言运行时、内存管理与前端/后端实现。

---

## 七、完整可运行 C++17 实验代码（编译实测验证）

下面是一份把本文所有核心案例（**LICM、衍生归纳变量消除 + 指针递增、循环外提、合法循环融合 + 中间数组消除、RAW/WAR 两种非法融合反例、循环展开与循环交换**）打包在一起的 C++17 单文件实验源码。

你可以直接保存为 `loop_opt_lab.cpp` 并在本地编译运行，亲眼验证每一种优化的等价性以及非法融合为什么会算错：

```cpp
#include <iostream>
#include <vector>

// 实验 1：循环不变代码外提 (LICM)
int sum_licm_before(const std::vector<int>& arr, int a, int b) {
    int sum = 0;
    for (int i = 0; i < static_cast<int>(arr.size()); ++i) {
        int invariant_val = a * b; // 每次迭代都重复计算相同的乘法
        sum += arr[i] + invariant_val;
    }
    return sum;
}

int sum_licm_after(const std::vector<int>& arr, int a, int b) {
    int invariant_val = a * b; // 外提到 Preheader（循环外部）
    int sum = 0;
    for (int i = 0; i < static_cast<int>(arr.size()); ++i) {
        sum += arr[i] + invariant_val;
    }
    return sum;
}

// 实验 2：归纳变量消除 (IVE) 与指针递增 (Pointer Bumping)
void demo_induction_variable() {
    int sum_original = 0;
    int sum_optimized = 0;

    // 优化前：每次迭代计算衍生归纳变量 j = 4 * i + 10（含乘法）
    for (int i = 0; i < 100; ++i) {
        int j = 4 * i + 10;
        sum_original += j;
    }

    // 优化后（强度削弱）：用加法递增替代乘法
    int j = 10;         // j_0 = c * 0 + d = 10
    int j_step = 4 * 1; // c * e = 4 * 1（循环不变量）
    for (int i = 0; i < 100; ++i) {
        sum_optimized += j;
        j += j_step;    // 仅加法！
    }

    std::cout << "[实验 2A - 衍生归纳变量消除] 原始: " << sum_original
              << ", 优化后: " << sum_optimized << "\n";

    // 实验 2B：数组下标转为指针递增 + 消除旧归纳变量 i（Copy Prop + DCE 后）
    std::vector<int> a1(10), a2(10);
    for (int i = 0; i < 10; ++i) {
        a1[i] = i;
        a2[i] = i;
    }

    // 优化前：下标寻址（底层等价于 base + i * sizeof(int)）
    for (int i = 0; i < 10; ++i) {
        a1[i] = a1[i] * 2 + 1;
    }

    // 优化后：指针递增 + 终止条件改写为指针比较，基本归纳变量 i 被彻底消除
    int* a_i = a2.data();
    int* a_end = a2.data() + 10; // 循环不变量
    while (a_i < a_end) {
        *a_i = (*a_i) * 2 + 1;
        ++a_i; // 底层即地址 += sizeof(int)
    }

    std::cout << "[实验 2B - 指针递增替代下标] 结果完全一致: "
              << (a1 == a2 ? "true" : "false") << ", a2[9]=" << a2[9] << "\n";
}

// 实验 3：循环外提 (Loop Unswitching)
int unswitch_before(const std::vector<int>& arr, bool cond) {
    int sum = 0;
    for (int i = 0; i < static_cast<int>(arr.size()); ++i) {
        if (cond) {
            sum += arr[i] * 2;
        } else {
            sum += arr[i] + 1;
        }
    }
    return sum;
}

int unswitch_after(const std::vector<int>& arr, bool cond) {
    int sum = 0;
    int n = static_cast<int>(arr.size());
    if (cond) {
        for (int i = 0; i < n; ++i) sum += arr[i] * 2;
    } else {
        for (int i = 0; i < n; ++i) sum += arr[i] + 1;
    }
    return sum;
}

// 实验 4：循环融合 (Loop Fusion)、中间数组消除与非法融合反例
void demo_loop_fusion() {
    const int n = 6;
    std::vector<int> a(n), b(n), c_before(n), c_fused(n), c_no_tmp(n);
    for (int i = 0; i < n; ++i) a[i] = i + 1; // {1, 2, 3, 4, 5, 6}

    // 优化前：两个独立循环 + 中间数组 b
    for (int i = 0; i < n; ++i) b[i] = a[i] * 2 + 1;
    for (int i = 0; i < n; ++i) c_before[i] = b[i] + 3;

    // 优化后 A：融合为一个循环
    for (int i = 0; i < n; ++i) {
        b[i] = a[i] * 2 + 1;
        c_fused[i] = b[i] + 3;
    }

    // 优化后 B：若 b 在后续不再被使用 (Dead)，彻底消除中间数组 b
    for (int i = 0; i < n; ++i) {
        int temp = a[i] * 2 + 1; // 仅存放在寄存器中，零内存写回
        c_no_tmp[i] = temp + 3;
    }

    std::cout << "[实验 4A - 合法循环融合] c_no_tmp = ";
    for (int x : c_no_tmp) std::cout << x << " ";
    std::cout << "(与优化前一致: "
              << (c_before == c_fused && c_before == c_no_tmp ? "true" : "false")
              << ")\n";

    // 实验 4B：非法融合反例 1（真依赖 RAW 被破坏：Loop 1 写 f[i]，Loop 2 读 f[i+1]）
    std::vector<int> f1 = {1, 2, 3, 4, 5}, g1(4, 0);
    for (int i = 0; i < 5; ++i) f1[i] = f1[i] * 10;    // 先全部更新为 {10,20,30,40,50}
    for (int i = 0; i < 4; ++i) g1[i] = f1[i + 1] + 1; // 读取新值 -> {21,31,41,51}

    std::vector<int> f2 = {1, 2, 3, 4, 5}, g2(4, 0);
    for (int i = 0; i < 4; ++i) {
        f2[i] = f2[i] * 10;      // i=0 时仅更新了 f2[0]
        g2[i] = f2[i + 1] + 1;   // 此时 f2[1] 还是旧值 2 -> {3,4,5,6}！语义破坏！
    }

    // 实验 4C：非法融合反例 2（反依赖 WAR 被破坏：Loop 1 读 p[i-1]，Loop 2 写 p[i]）
    std::vector<int> p1 = {1, 2, 3, 4, 5}, q1(5, 0);
    for (int i = 1; i < 5; ++i) q1[i] = p1[i - 1] * 2; // 读取旧值 -> {0,2,4,6,8}
    for (int i = 0; i < 5; ++i) p1[i] = 99;            // 再覆写 p1

    std::vector<int> p2 = {1, 2, 3, 4, 5}, q2(5, 0);
    for (int i = 0; i < 5; ++i) {
        if (i >= 1) q2[i] = p2[i - 1] * 2; // 读到的 p2[i-1] 已被上一轮覆写成 99！
        p2[i] = 99;
    }

    std::cout << "[实验 4B - 非法融合(RAW破坏)] 正确 g1=";
    for (int v : g1) std::cout << v << " ";
    std::cout << "| 错误 g2=";
    for (int v : g2) std::cout << v << " ";
    std::cout << "\n[实验 4C - 非法融合(WAR破坏)] 正确 q1=";
    for (int v : q1) std::cout << v << " ";
    std::cout << "| 错误 q2=";
    for (int v : q2) std::cout << v << " ";
    std::cout << "\n";
}

// 实验 5：循环展开 (Unrolling) 与循环交换 (Interchange)
void demo_unroll_and_interchange() {
    std::vector<int> arr = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10};
    int n = static_cast<int>(arr.size());

    // 展开因子 4
    int sum_unrolled = 0;
    int i = 0;
    for (; i + 3 < n; i += 4) {
        sum_unrolled += arr[i] + arr[i + 1] + arr[i + 2] + arr[i + 3];
    }
    for (; i < n; ++i) { // 余数收尾循环 (Epilogue)
        sum_unrolled += arr[i];
    }
    std::cout << "[实验 5A - 循环展开 (因子4)] sum = " << sum_unrolled << "\n";

    // 循环交换：行优先遍历 3x4 矩阵
    const int ROWS = 3, COLS = 4;
    int mat[ROWS][COLS] = {{1, 2, 3, 4}, {5, 6, 7, 8}, {9, 10, 11, 12}};
    int sum_col = 0, sum_row = 0;

    // 交换前：列优先（跳跃访问内存，Cache 不友好）
    for (int c = 0; c < COLS; ++c)
        for (int r = 0; r < ROWS; ++r)
            sum_col += mat[r][c];

    // 交换后：行优先（连续顺序访问内存，Cache 友好）
    for (int r = 0; r < ROWS; ++r)
        for (int c = 0; c < COLS; ++c)
            sum_row += mat[r][c];

    std::cout << "[实验 5B - 循环交换] 列优先 sum=" << sum_col
              << ", 行优先 sum=" << sum_row << "\n";
}

int main() {
    std::vector<int> arr = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10};
    std::cout << "[实验 1 - LICM] 优化前: " << sum_licm_before(arr, 3, 7)
              << ", 优化后: " << sum_licm_after(arr, 3, 7) << "\n";

    demo_induction_variable();

    std::cout << "[实验 3 - 循环外提] cond=true: "
              << unswitch_before(arr, true) << " vs " << unswitch_after(arr, true)
              << " | cond=false: "
              << unswitch_before(arr, false) << " vs " << unswitch_after(arr, false) << "\n";

    demo_loop_fusion();
    demo_unroll_and_interchange();
    return 0;
}
```

### 编译与实际运行输出

使用 `g++ -std=c++17 -O2 -Wall -Wextra loop_opt_lab.cpp -o loop_opt_lab && ./loop_opt_lab` 编译运行，实际输出如下：

```text
[实验 1 - LICM] 优化前: 265, 优化后: 265
[实验 2A - 衍生归纳变量消除] 原始: 20800, 优化后: 20800
[实验 2B - 指针递增替代下标] 结果完全一致: true, a2[9]=19
[实验 3 - 循环外提] cond=true: 110 vs 110 | cond=false: 65 vs 65
[实验 4A - 合法循环融合] c_no_tmp = 6 8 10 12 14 16 (与优化前一致: true)
[实验 4B - 非法融合(RAW破坏)] 正确 g1=21 31 41 51 | 错误 g2=3 4 5 6 
[实验 4C - 非法融合(WAR破坏)] 正确 q1=0 2 4 6 8 | 错误 q2=0 198 198 198 198 
[实验 5A - 循环展开 (因子4)] sum = 55
[实验 5B - 循环交换] 列优先 sum=78, 行优先 sum=78
```

---

## 八、五道核心概念自查题

试着先自己回答，再点击展开核对解析：

1. **为什么在做循环不变代码外提（LICM）或归纳变量初始化时，编译器不能直接把指令插在循环头（`Header`）里，而必须单独建一个 `Preheader`？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：因为循环头 `Header` 会被回边（Back Edge）重复跳入执行。**
   如果把初始化或外提指令直接放在 `Header` 里，每次迭代绕回 `Header` 时都会再次执行一遍，不仅浪费性能，还会覆盖掉上一轮更新的归纳变量。`Preheader` 位于循环外部、所有外部分支的必经之路上，能保证其中的指令**在进入整个循环前只执行唯一一次**。
   </details>

2. **在 SSA 形式中根本不允许出现 `i = i + 1` 这样的变量覆写语句，编译器怎么在 SSA IR 里识别“基本归纳变量”？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：通过识别循环头上的 $\phi$ 节点与循环体加法构成的闭环。**
   在 SSA IR 中，基本归纳变量表现为循环头的一条 `i_1 = phi(preheader: i_0, body: i_2)` 与循环体内唯一的一条 `i_2 = i_1 + e`（`e` 为循环不变量）相互连接形成的环路。找到这种 $\phi$ 环，就找到了基本归纳变量。
   </details>

3. **做完衍生归纳变量替换（把 `j = c * i + d` 变成 `j += c * e`）之后，为什么旧的基本归纳变量 `i` 往往也能跟着消失？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：得益于“终止条件改写 + 复制传播 + 死代码消除（DCE）”。**
   很多循环里 `i` 除了算数组下标之外，只剩下 `i < n` 这一处用途。当我们把 `i < n` 等价改写成 `j < c * n + d`（例如指针比较 `a_i < a_end`）后，整个循环再也没人读取 `i` 的值，DCE Pass 就会自动将 `i = 0` 和 `i = i + 1` 连根拔除。
   </details>

4. **为什么说在 GPU / NPU 上运行大模型时，循环融合（Kernel Fusion）带来的加速往往远超省下的循环指令开销？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：因为它突破了“内存墙”，消除了中间张量往返片外主存（HBM/DRAM）的巨大带宽开销。**
   AI 芯片的算力极强，但片外内存读写延迟高、带宽有限。融合前 `MatMul` 必须把整个输出矩阵写回 HBM，再由 `ReLU` 读回片上；融合后中间结果直接通过片上寄存器或 SRAM 交给下一阶段消费，彻底省掉中间张量的片外存储往返。
   </details>

5. **两个迭代次数完全相同的相邻循环：循环 1 为 `for (i = 0..n-1) f[i] = f[i] * 10;`，循环 2 为 `for (i = 0..n-2) g[i] = f[i+1] + 1;`。能直接将它们融合成一个循环吗？为什么？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：不能直接融合，因为存在跨迭代真依赖（RAW）冲突。**
   融合后第 `i` 轮迭代在更新完 `f[i]` 后会立即执行 `g[i] = f[i+1] + 1`，但此时下一轮的 `f[i+1]` 还没有被循环 1 更新，导致 `g[i]` 读到了旧值，彻底破坏了原程序语义。
   </details>

---

## 九、参考资料

1. Cornell CS6120 (Advanced Compilers): *Lecture 11 — Loop Optimizations*
2. Keith D. Cooper & Linda Torczon: *Engineering a Compiler* (Chapter 10: Scalar Optimization & Loop Optimizations)
3. Alfred V. Aho, Monica S. Lam, Ravi Sethi, Jeffrey D. Ullman: *Compilers: Principles, Techniques, and Tools* (Dragon Book, Chapter 9: Machine-Independent Optimizations)
4. [LLVM Loop Terminology & Loop Passes](https://llvm.org/docs/LoopTerminology.html)
