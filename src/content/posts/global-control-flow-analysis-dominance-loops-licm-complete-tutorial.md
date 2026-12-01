---
author: hqu-little-boy
pubDatetime: 2026-11-30T12:42:00Z
modDatetime: 2026-12-01T16:37:05Z
title: 编译器全局控制流分析与优化完全指南：从支配树、支配边界、逆后序到自然循环与 LICM
featured: false
draft: false
tags:
  - 编译原理
  - 编译器优化
  - 控制流分析
  - 支配树
  - SSA
  - 循环优化
  - MLIR
  - C++
  - 教程
description: 面向初学者的编译器全局控制流分析与循环优化系统教程（基于 Cornell CS6120 P7 与深度答疑整理）。从零讲解 CFG、前驱/后继、支配（Dom）、严格支配、直接支配（idom）、支配树、支配边界（DF）与后支配等核心术语；结合 20 张 Graphviz 与 Mermaid 可视化图表，手把手推导支配集合迭代算法与全集初始化的数学原因、剖析 O(MN²) 复杂度与逆后序（RPO）在可规约 CFG 上加速至单轮收敛的图论本质；深入拆解强连通但非自然循环的多入口反例及四种改造方案、可规约 vs 不可规约 CFG、循环不变代码外提（LICM）与投机优化安全边界，打通 MLIR Block Argument、DominanceInfo 与 NPU 异步硬件陷阱，并在各章节随附独立可编译运行的 C++17 实验源码与自查题。
---

> **导读**：在上一篇[《编译器数据流分析完全指南：从可达定义、Worklist 算法到单调性与 C++17 通用求解器实战》](/posts/data-flow-analysis-reaching-definitions-to-worklist-complete-tutorial/)中，我们用“域 + 方向 + 传输函数 + 合并函数”这套框架回答了“变量的值可能从哪里来”。但仅仅知道数据怎么流动还不够——编译器还必须看懂**程序的控制流骨架**：
>
> - 到达某段代码之前，**哪些节点是无论走哪条路都一定经过的必经关卡**？
> - 当多条分支汇合时，**在哪里必须插入 $\phi$（Phi）节点或 Block Argument 来合并不同版本的变量**？
> - 一堆错综复杂的跳转箭头里，**究竟哪几块代码才算真正的“结构化循环”**？编译器又凭什么敢把循环里的计算大胆搬到循环外面（**LICM**）？
>
> 本文将以康奈尔大学经典课程 **CS6120（P7: Global Analysis & Optimization）** 为主线，把最抽象的数学定义全部还原为第一性原理直觉，带你打通六大核心模块：
>
> 1. **支配体系（Dominance）**：从基本块与控制流图（CFG）出发，吃透支配、严格支配、直接支配（`idom`）、支配树（Dominator Tree）、支配边界（Dominance Frontier）与后支配（Post-Domination）。
> 2. **迭代求解与复杂度**：亲手推导支配集合的迭代方程，搞懂**为什么必须初始化为全集而不能是空集**，并给出完整复杂度 $O(MN^2)$ 的推导。
> 3. **逆后序（RPO）加速本质**：为什么遍历顺序改变就能大幅减少外层循环轮数？带环的 CFG 为什么还能单轮有效收敛？为什么说“从 $O(n^2)$ 降到 $O(n)$”需要区分节点访问次数与集合运算成本？
> 4. **自然循环与可规约 CFG**：深度剖析经典的“强连通但不是自然循环”多入口反例与“单入口但不强连通”反例，给出 4 种改造手法与基于回边的自动提取算法。
> 5. **循环不变代码外提（LICM）与投机优化**：从 Preheader 构造、不变指令标记到 4 条生死攸关的安全搬移条件。
> 6. **现代 IR 桥梁**：打通 LLVM IR / MLIR Block Argument、`mlir::DominanceInfo` 与 AI NPU 异步硬件调度陷阱。
>
> 全文对**每一个首次出现的专业术语**都给出了通俗解释，配备 **20 张 Graphviz 与 Mermaid 可视化图表**（均支持缩放、拖拽与查看源码），并在每一章结尾配有**短小精悍、独立可编译运行的 C++17 实验源码与实测输出**，随学随练，告别“一眼几百行大文件”的阅读负担。

---

## 目录（Table of contents）

---

## 零、初学者前置核心名词速查表

如果你是第一次接触控制流分析，先花 1 分钟快速浏览下表。正文中每个术语首次出现时，我们还会结合代码与图形再细讲一遍：

| 术语 / 缩写               | 英文全称                   | 通俗解释                                                                                                    |
| :------------------------ | :------------------------- | :---------------------------------------------------------------------------------------------------------- |
| **基本块（BB）**          | Basic Block                | 一段**单入口、单出口、直线顺序执行**的指令序列，中间没有任何跳转或分支。                                    |
| **控制流图（CFG）**       | Control Flow Graph         | 把基本块当成“节点”，把条件跳转/循环跳转当成“有向箭头”画出来的程序执行地图。                                 |
| **前驱 / 后继**           | Predecessor / Successor    | 在 CFG 中，箭头指向当前块 `B` 的上游块叫**前驱** `preds(B)`；从 `B` 跳向的下游块叫**后继** `succs(B)`。     |
| **简单路径**              | Simple Path                | CFG 中沿着有向箭头走过的一条路线；如果路线里**没有重复经过同一个节点**，就叫简单路径。                      |
| **支配（Dom）**           | Domination                 | 从函数入口出发到达节点 `B` 的**每一条**路径都必须经过 `A`，则称 `A` 支配 `B`（“到达 `B` 前必然经过 `A`”）。 |
| **严格支配（SDom）**      | Strict Domination          | `A` 支配 `B` 且 `A ≠ B`（把“节点支配自己”的情况排除掉）。                                                   |
| **直接支配（IDom）**      | Immediate Domination       | `B` 的所有严格支配者中，**在支配层级上离 `B` 最近**的那个唯一节点（相当于树里的“亲父亲”）。                 |
| **支配树（Dom Tree）**    | Dominator Tree             | 以入口为根、把每个节点的 `idom` 作为父节点连出来的树；祖先必然支配所有子孙。                                |
| **支配边界（DF）**        | Dominance Frontier         | 从 `A` 的支配领地向外迈出一步，**刚刚失去 `A` 必经性**的边缘节点集合（插入 SSA $\phi$ 节点的位置）。        |
| **后支配（PDom）**        | Post-Domination            | 支配的反向镜像：从 `B` 出发走到程序出口 `Exit` 的**每一条**路径都必经 `A`（“离开 `B` 后必经 `A`”）。        |
| **不动点与单调性**        | Fixed Point & Monotonicity | 迭代计算时集合只朝一个方向收缩（单调性），最终所有集合不再变化（达到不动点），保证算法必然停机。            |
| **逆后序（RPO）**         | Reverse Postorder          | 把深度优先搜索（DFS）的“回溯完成顺序（后序）”整个反转，可让前驱尽量排在后继前面。                           |
| **回边（Back Edge）**     | Back Edge                  | 在 CFG 中从循环末尾跳回循环头部的边 `u -> h`，且在支配意义上满足 **`h` 支配 `u`**。                         |
| **强连通（SCC）**         | Strongly Connected         | 节点集合内任意两个节点都能沿着集合内部的有向边互相到达；极大的集合称为**强连通分量（SCC）**。               |
| **自然循环**              | Natural Loop               | 由支配回边 `u -> h` 定义的**强连通且仅有一个入口 `h`** 的结构化循环区域。                                   |
| **前置头块（Preheader）** | Loop Preheader             | 专门插在自然循环头部 `h` 外部的唯一“门厅块”，用来安全存放从循环里搬出来的计算。                             |
| **可规约 CFG**            | Reducible CFG              | 每条回边都对应唯一自然循环（单入口循环）的“规整”CFG；不用 `goto` 的代码几乎都是可规约的。                   |
| **LICM**                  | Loop-Invariant Code Motion | **循环不变代码外提**：把循环里每次迭代结果都一样的计算，安全搬到循环外只算一次。                            |
| **投机优化**              | Speculative Optimization   | 提前执行“可能用得上也可能用不上”的计算，要求**绝对不能引入新异常**（如除零、段错误）。                      |

下面是全文的知识点推进全景图：

```mermaid
flowchart TD
    Root["P7: 全局控制流分析与优化全景"] --> S1["一、基础骨架 + 实战 #1<br/>CFG / Dom / idom / 支配树"]
    Root --> S2["二、支配边界与后支配 + 实战 #2<br/>DF / 自身边界 / SSA Phi / Post-Dom"]
    Root --> S3["三、迭代求解与 RPO 加速 + 实战 #3<br/>交集公式 / 全集初始化 / O(MN²) / RPO"]
    Root --> S4["四、自然循环与可规约 CFG + 实战 #4<br/>回边 / 强连通与单入口反例 / 4种改造"]
    Root --> S5["五、循环优化实战: LICM + 实战 #5<br/>Preheader / 不变指令 / 4大安全条件"]
    Root --> S6["六、现代 IR 与 NPU 陷阱<br/>MLIR BlockArg / DominanceInfo / 异步陷阱"]

    S1 --> S2 --> S3 --> S4 --> S5 --> S6

    style Root fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style S1 fill:#f0fdf4,stroke:#16a34a
    style S2 fill:#fefce8,stroke:#ca8a04
    style S3 fill:#f3e8ff,stroke:#9333ea
    style S4 fill:#fff7ed,stroke:#ea580c
    style S5 fill:#fdf2f8,stroke:#db2777
    style S6 fill:#ecfeff,stroke:#0891b2
```

---

## 一、为什么编译器需要支配关系？控制流分析的第一性原理

### 1.1 从一段普通 C++ 代码看起

看下面这段只有十几行的 C++ 代码：

```cpp
int x = 10;

if (cond) {
    x = 20;
} else {
    x = 30;
}

int y = x + 1;
return y;
```

编译器在优化代码前，不会直接一行行读源码，而是先把代码切分成若干个**基本块（Basic Block，简称 BB）**——也就是“只能从第一行进、只能从最后一行出、中间绝对不拐弯”的直线指令块——然后用箭头表示跳转方向，画出一张**控制流图（CFG, Control Flow Graph）**：

```graphviz
digraph WhyDominance {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  A [label="A · Entry (入口块)\nx = 10\nif (cond)", fillcolor="#eff6ff", color="#2563eb"];
  B [label="B · Then 分支\nx = 20", fillcolor="#dcfce7", color="#16a34a"];
  C [label="C · Else 分支\nx = 30", fillcolor="#fefce8", color="#ca8a04"];
  D [label="D · Merge (汇合块)\ny = x + 1", fillcolor="#f3e8ff", color="#9333ea"];
  E [label="E · Exit (出口块)\nreturn y", fillcolor="#f8fafc", color="#64748b"];

  A -> B [label=" true", color="#16a34a"];
  A -> C [label=" false", color="#ca8a04"];
  B -> D [color="#64748b"];
  C -> D [color="#64748b"];
  D -> E [color="#64748b"];
}
```

在这张图里，我们先引入两个最基本的方向概念：

- **前驱（Predecessor）**：在 CFG 中，有箭头**指向**块 `B` 的块，称为 `B` 的前驱，记作 `preds(B)`。例如上图中 `preds(D) = {B, C}`。
- **后继（Successor）**：在 CFG 中，从块 `B` **出发**沿着箭头指向的块，称为 `B` 的后继，记作 `succs(B)`。例如上图中 `succs(A) = {B, C}`。
- **路径（Path）**：从某个块出发，沿着有向边一步步走下去经过的节点链条。

现在，请你站在**编译器**的视角盯着节点 `D`，回答四个问题：

1. 执行到 `D` 之前，块 `A` **一定**已经执行过吗？**是的**（无路可绕）。
2. 执行到 `D` 之前，块 `B` **一定**已经执行过吗？**不一定**（可以走 `A -> C -> D` 绕过 `B`）。
3. 执行到 `D` 之前，块 `C` **一定**已经执行过吗？**不一定**（可以走 `A -> B -> D` 绕过 `C`）。
4. 执行到 `E` 之前，块 `D` **一定**已经执行过吗？**是的**。

编译器之所以迫切想知道“**到达某处之前，哪些块必然已经执行过**”，是因为优化必须 100% 保证程序语义不变：

- 只有当某个值在 `A` 里算过、且 `A` 必经于 `D` 之前，编译器才敢在 `D` 里放心复用这个值；
- 如果 `B` 并非必经，编译器就绝对不能假定 `B` 里定义的变量在 `D` 里一定存在！

把这种“**必经关卡**”的直觉提炼成严格的图论定义，就得到了编译器控制流分析的基石——**支配关系（Domination）**。

---

### 1.2 支配（Domination）与严格支配（Strict Domination）

#### 支配（Domination）

> **定义**：如果从函数入口 `Entry` 到块 `B` 的**每一条路径**都经过块 `A`，则称 `A` **支配（dominates）** `B`，记作 $A\ \mathrm{dom}\ B$。

用数学集合写出来就是：

$$\mathrm{Dom}(B) = \{\, A \mid \text{从 Entry 到 } B \text{ 的每一条路径都经过 } A \,\}$$

你可以把 `A dom B` 想象成城市交通里的**必经高速收费站**：只要你想从起点 `Entry` 开车到终点 `B`，无论你怎么导航绕路，车轮都**必然**压过 `A`。

```graphviz
digraph DomVsNotDom {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_left {
    label="A 支配 B (所有路径必经 A)";
    style="rounded,dashed";
    color="#16a34a";
    fillcolor="#f0fdf4";

    E1 [label="Entry", fillcolor="#f8fafc", color="#64748b"];
    A1 [label="A (必经关卡)", fillcolor="#dcfce7", color="#16a34a"];
    X1 [label="分支 1", fillcolor="#f8fafc", color="#64748b"];
    Y1 [label="分支 2", fillcolor="#f8fafc", color="#64748b"];
    B1 [label="B", fillcolor="#eff6ff", color="#2563eb"];

    E1 -> A1 [color="#16a34a"];
    A1 -> X1 [color="#16a34a"];
    A1 -> Y1 [color="#16a34a"];
    X1 -> B1 [color="#16a34a"];
    Y1 -> B1 [color="#16a34a"];
  }

  subgraph cluster_right {
    label="A 不支配 B (存在绕过 A 的路径)";
    style="rounded,dashed";
    color="#dc2626";
    fillcolor="#fef2f2";

    E2 [label="Entry", fillcolor="#f8fafc", color="#64748b"];
    A2 [label="A", fillcolor="#dcfce7", color="#16a34a"];
    C2 [label="C (绕过 A!)", fillcolor="#fee2e2", color="#dc2626"];
    B2 [label="B", fillcolor="#eff6ff", color="#2563eb"];

    E2 -> A2 [color="#64748b"];
    A2 -> B2 [color="#64748b"];
    E2 -> C2 [color="#dc2626", penwidth=2.0];
    C2 -> B2 [color="#dc2626", penwidth=2.0];
  }
}
```

支配关系完全不在乎 `A` 和 `B` 之间隔了多少条指令、分了多少个叉——它只关心一个冷酷的是非题：**`A` 能不能被绕过？**

它有四条核心数学性质（针对所有从入口可达的节点）：

| 性质                          | 数学表达                                                                  | 直觉理解                                                                  |
| :---------------------------- | :------------------------------------------------------------------------ | :------------------------------------------------------------------------ |
| **自反性（Reflexive）**       | $A\ \mathrm{dom}\ A$                                                      | 从 `Entry` 到 `A` 的每条路径末尾必然包含 `A` 自己，所以每个块都支配自身。 |
| **传递性（Transitive）**      | $A\ \mathrm{dom}\ B \land B\ \mathrm{dom}\ C \implies A\ \mathrm{dom}\ C$ | 去 `C` 必经 `B`，去 `B` 必经 `A`，那么去 `C` 必然先过 `A`。               |
| **反对称性（Antisymmetric）** | $A\ \mathrm{dom}\ B \land B\ \mathrm{dom}\ A \implies A = B$              | 在有向图里，两个不同节点不可能“互相作为对方的入口必经点”。                |
| **入口支配性**                | $\forall v,\ \mathrm{Entry}\ \mathrm{dom}\ v$                             | 入口块支配所有从入口可达的节点。                                          |

#### 严格支配（Strict Domination）

正因为“自反性”让每个节点都支配自己，很多场合下我们想问的是“**在到达 `B` 之前**必经的其他节点有哪些”，于是把 `A = B` 排除出去，就得到**严格支配**：

$$A\ \mathrm{sdom}\ B \iff A\ \mathrm{dom}\ B \land A \neq B$$

_(注：公式里的 `iff` 是英文 **if and only if** 的缩写，即“当且仅当”。)_

例如在直线链 `A -> B -> C -> D` 中：

- `A` **支配** `{A, B, C, D}`；
- `A` **严格支配** `{B, C, D}`（排除了 `A` 自己）。

---

### 1.3 直接支配（Immediate Domination, `idom`）与支配树（Dominator Tree）

知道了谁严格支配 `B` 之后，编译器还想问一个更精致的问题：**在所有严格支配 `B` 的节点中，离 `B` “最近”的那个必经节点是谁？**

#### 直接支配（Immediate Domination）

> **定义**：`A` **直接支配（或称立即支配，immediately dominates）** `B`，记作 $A = \mathrm{idom}(B)$，当且仅当：
>
> 1. $A\ \mathrm{sdom}\ B$（`A` 严格支配 `B`）；
> 2. **不存在**任何中间节点 $C$，使得 $A\ \mathrm{sdom}\ C$ 且 $C\ \mathrm{sdom}\ B$。

> [!NOTE] 课件里的常见笔误提醒
> 有些讲义会把条件 1 简写成“`A` 支配 `B`”，但漏掉“严格”二字是不严谨的——如果不要求 $A \neq B$，那么当 $A=B$ 时也不存在夹在中间的 $C$，会错误地允许自己成为自己的直接支配者。因此定义 `idom` 时第一条必须是**严格支配**。

下面有一个**初学者最容易踩的坑**：**`idom(B)` 一定是 `B` 在 CFG 里的直接前驱吗？**

**答案：不一定！** 请看下面这张经典的钻石图（Diamond CFG）：

```graphviz
digraph IdomNotPred {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  A [label="A (入口)\nidom(D) = A!", fillcolor="#dcfce7", color="#16a34a"];
  B [label="B (D 的前驱之一)", fillcolor="#f8fafc", color="#64748b"];
  C [label="C (D 的前驱之一)", fillcolor="#f8fafc", color="#64748b"];
  D [label="D (汇合块)", fillcolor="#eff6ff", color="#2563eb"];

  A -> B [color="#64748b"];
  A -> C [color="#64748b"];
  B -> D [color="#64748b"];
  C -> D [color="#64748b"];
  A -> D [label="  直接支配关系\n  (虚线非 CFG 边)", style="dashed", color="#16a34a", penwidth=2.0, constraint=false];
}
```

在这张图里，`D` 的直接前驱是 `B` 和 `C`，但 `B` 可以被 `A -> C -> D` 绕过，`C` 可以被 `A -> B -> D` 绕过，所以 **`B` 和 `C` 都不支配 `D`**！反而是跨过了一层的公共起点 `A`，才是 `D` 的唯一直接支配者（`idom(D) = A`）。

**牢记这句口诀**：**直接前驱描述的是“控制流连接关系”，直接支配描述的是“必经层级关系”**，这是两张完全不同的图！

#### 支配树（Dominator Tree）

一个奇妙的图论定理是：**在入口可达的 CFG 中，每一个非入口节点都有且仅有一个唯一的直接支配者 `idom(B)`**。

既然每个子节点只有一个亲父亲，把所有节点按 `idom(B) -> B` 连起来，天然就长成了一棵树——这就是**支配树（Dominator Tree）**！

来看一个同时包含 `while` 循环和 `if/else` 分支的 6 节点 CFG 与它对应的支配树对比：

```graphviz
digraph CFGvsDomTree {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_cfg {
    label="1. 原始控制流图 (CFG): 边表示可能跳转方向";
    style="rounded,dashed";
    color="#2563eb";
    fillcolor="#eff6ff";

    c0 [label="B0 (entry)", fillcolor="#f8fafc", color="#64748b"];
    c1 [label="B1 (loop header)", fillcolor="#dcfce7", color="#16a34a"];
    c2 [label="B2 (body)", fillcolor="#f8fafc", color="#64748b"];
    c3 [label="B3 (then)", fillcolor="#f8fafc", color="#64748b"];
    c4 [label="B4 (endif)", fillcolor="#f8fafc", color="#64748b"];
    c5 [label="B5 (exit)", fillcolor="#fefce8", color="#ca8a04"];

    c0 -> c1;
    c1 -> c2;
    c1 -> c5;
    c2 -> c3;
    c2 -> c4;
    c3 -> c4;
    c4 -> c1 [label=" 回边 (back edge)", color="#dc2626", penwidth=1.8];
  }

  subgraph cluster_dt {
    label="2. 支配树 (Dominator Tree): 父节点立即支配子节点";
    style="rounded,dashed";
    color="#0d9488";
    fillcolor="#f0fdfa";

    t0 [label="B0 (entry)", fillcolor="#f8fafc", color="#0d9488"];
    t1 [label="B1 (loop)", fillcolor="#dcfce7", color="#0d9488"];
    t2 [label="B2 (body)", fillcolor="#f8fafc", color="#0d9488"];
    t3 [label="B3 (then)", fillcolor="#f8fafc", color="#0d9488"];
    t4 [label="B4 (endif)", fillcolor="#f8fafc", color="#0d9488"];
    t5 [label="B5 (exit)", fillcolor="#fefce8", color="#0d9488"];

    t0 -> t1 [color="#0d9488", penwidth=1.8];
    t1 -> t2 [color="#0d9488", penwidth=1.8];
    t1 -> t5 [color="#0d9488", penwidth=1.8];
    t2 -> t3 [color="#0d9488", penwidth=1.8];
    t2 -> t4 [color="#0d9488", penwidth=1.8];
  }
}
```

**支配树把复杂的“图路径必经查询”压缩成了简单的“树祖先查询”**：

- 想判断 `A` 是否支配 `B`？只需看 `A` 是不是 `B` 在支配树中的祖先（含自身）！
- 节点 `N` 的**整棵子树**，就是 `N` 所支配的全部节点集合（它的“支配领地”）。例如 `B2` 的子树是 `{B2, B3, B4}`，说明想进入 `then` 或 `endif` 都必须先过 `body`；而 `B3` 是叶子节点，只支配它自己。

### 1.4 动手实战 #1：独立可运行的 C++17 支配集合与直接支配计算

学完概念立刻动手验证。下面这段不足 90 行的独立代码专门用来计算上面那张 6 节点 CFG 的 `Dom(b)` 和直接支配者 `idom(b)`（支配树的父节点）：

```cpp
// 文件名: 1_dominator_tree.cpp
// 编译运行: g++ -std=c++17 -O2 -Wall -Wextra 1_dominator_tree.cpp -o 1_dominator_tree && ./1_dominator_tree
#include <algorithm>
#include <iostream>
#include <iterator>
#include <set>
#include <string>
#include <vector>

struct CFG {
  int numBlocks;
  int entry = 0;
  std::vector<std::string> names;
  std::vector<std::vector<int>> succs, preds;

  CFG(std::vector<std::string> n)
      : numBlocks(static_cast<int>(n.size())),
        names(std::move(n)),
        succs(numBlocks),
        preds(numBlocks) {}

  void addEdge(int u, int v) {
    succs[u].push_back(v);
    preds[v].push_back(u);
  }
};

std::vector<std::set<int>> computeDominators(const CFG& cfg) {
  std::set<int> all;
  for (int i = 0; i < cfg.numBlocks; ++i) all.insert(i);

  std::vector<std::set<int>> dom(cfg.numBlocks, all);
  dom[cfg.entry] = {cfg.entry};

  bool changed = true;
  while (changed) {
    changed = false;
    for (int v = 0; v < cfg.numBlocks; ++v) {
      if (v == cfg.entry || cfg.preds[v].empty()) continue;
      std::set<int> inter = dom[cfg.preds[v][0]];
      for (size_t i = 1; i < cfg.preds[v].size(); ++i) {
        std::set<int> tmp;
        std::set_intersection(inter.begin(), inter.end(),
                              dom[cfg.preds[v][i]].begin(),
                              dom[cfg.preds[v][i]].end(),
                              std::inserter(tmp, tmp.begin()));
        inter = std::move(tmp);
      }
      inter.insert(v);
      if (inter != dom[v]) {
        dom[v] = std::move(inter);
        changed = true;
      }
    }
  }
  return dom;
}

std::vector<int> computeIdom(const CFG& cfg,
                             const std::vector<std::set<int>>& dom) {
  std::vector<int> idom(cfg.numBlocks, -1);
  for (int b = 0; b < cfg.numBlocks; ++b) {
    if (b == cfg.entry) continue;
    for (int cand : dom[b]) {
      if (cand == b) continue;
      bool hasMid = false;
      for (int other : dom[b]) {
        if (other != b && other != cand && dom[other].count(cand)) {
          hasMid = true;
          break;
        }
      }
      if (!hasMid) {
        idom[b] = cand;
        break;
      }
    }
  }
  return idom;
}

int main() {
  // B0(entry)->B1(loop)->B2(body)->{B3(then),B4(endif)}->B1, B1->B5(exit)
  CFG cfg({"entry", "loop", "body", "then", "endif", "exit"});
  cfg.addEdge(0, 1);
  cfg.addEdge(1, 2);
  cfg.addEdge(1, 5);
  cfg.addEdge(2, 3);
  cfg.addEdge(2, 4);
  cfg.addEdge(3, 4);
  cfg.addEdge(4, 1);

  auto dom = computeDominators(cfg);
  auto idom = computeIdom(cfg, dom);

  for (int b = 0; b < cfg.numBlocks; ++b) {
    std::cout << cfg.names[b] << ": Dom={";
    bool first = true;
    for (int d : dom[b]) {
      if (!first) std::cout << ", ";
      std::cout << cfg.names[d];
      first = false;
    }
    std::cout << "}, idom=" << (idom[b] == -1 ? "None" : cfg.names[idom[b]])
              << "\n";
  }
  return 0;
}
```

实测输出：

```text
entry: Dom={entry}, idom=None
loop: Dom={entry, loop}, idom=entry
body: Dom={entry, loop, body}, idom=loop
then: Dom={entry, loop, body, then}, idom=body
endif: Dom={entry, loop, body, endif}, idom=body
exit: Dom={entry, loop, exit}, idom=loop
```

---

## 二、支配边界（DF）与后支配（Post-Domination）

### 2.1 支配边界（Dominance Frontier）：必经性在哪里结束？

**支配边界（Dominance Frontier，简称 DF）** 是初学者最容易晕的概念。千万不要死记成“汇合点”，它的真实物理意义是：

> **站在节点 `A` 支配的领地里，沿着控制流箭头向外走一步，在哪个节点刚好失去了 `A` 的必经性（不再被 `A` 严格支配）？**

标准形式化定义如下：

$$\mathrm{DF}(A) = \bigl\{\, B \;\big|\; (\exists\, P \in \mathrm{preds}(B) : A\ \mathrm{dom}\ P) \;\land\; \neg(A\ \mathrm{sdom}\ B) \,\bigr\}$$

拆解这两个“缺一不可”的条件：

1. **至少有一只脚踏在 `A` 的领地里**：`B` 的某个前驱 `P` 被 `A` 支配（所以可以从 `A` 的领地一步跨到 `B`）；
2. **`B` 本身逃出了 `A` 的严格控制**：`A` 不严格支配 `B`（说明还能从别的路线绕过 `A` 走进 `B`，或者 `B` 就是 `A` 自己）。

来看下面这张经典图（`A -> {B, X}`，`B -> C -> D`，`X -> D`）：

```graphviz
digraph DominanceFrontier {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  A [label="A", fillcolor="#f8fafc", color="#64748b"];
  X [label="X (绕开 B 的另一条路)", fillcolor="#f8fafc", color="#64748b"];
  D [label="D ∈ DF(B)\n支配边界: B 失去必经性!", fillcolor="#fef3c7", color="#d97706", penwidth=2.0];
  E [label="E (后续程序)", fillcolor="#f8fafc", color="#64748b"];

  subgraph cluster_domB {
    label="B 的支配领地 DomTerritory(B) = {B, C}";
    style="rounded,dashed";
    color="#16a34a";
    fillcolor="#f0fdf4";

    B [label="B", fillcolor="#dcfce7", color="#16a34a", penwidth=2.0];
    C [label="C (被 B 支配)", fillcolor="#dcfce7", color="#16a34a"];
    B -> C [color="#16a34a", penwidth=1.8];
  }

  A -> B [color="#64748b"];
  A -> X [color="#64748b"];
  C -> D [label=" 跨出领地边界!", color="#d97706", penwidth=2.2];
  X -> D [color="#64748b"];
  D -> E [color="#64748b"];
}
```

对照表格检验每个节点对于 `B` 的关系：

- `C`：前驱 `B` 被 `B` 支配，但 `B` **严格支配** `C` $\implies$ 还在领地里面，不是边界；
- `X`：`B` 不严格支配 `X`，但 `X` 的前驱 `A` 并不被 `B` 支配 $\implies$ 和 `B` 的领地不接壤，不是边界；
- `D`：前驱 `C` 被 `B` 支配，且 `B` 不严格支配 `D`（因为有 `A -> X -> D`）$\implies$ **`D` 刚好卡在 `B` 支配失效的边缘**，故 $\mathrm{DF}(B) = \{D\}$！

#### 极易忽略的细节：支配边界可以包含节点自己！

为什么前面定义里特意写的是 **“不严格支配”** $\neg(A\ \mathrm{sdom}\ B)$，而不是简单写成“不支配” $\neg(A\ \mathrm{dom}\ B)$？

在无环的 `if/else` 里两者没区别，但在**循环结构**里区别很大！看下面这个标准的 `while` 循环：

```graphviz
digraph SelfDF {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Entry [label="Entry\ni_0 = 0", fillcolor="#f8fafc", color="#64748b"];
  H [label="H · 循环头 (Header)\ni_1 = φ(i_0, i_2)\nwhile (i_1 < 10)", fillcolor="#fef3c7", color="#d97706", penwidth=2.0];
  L [label="L · 循环体 (Body)\ni_2 = i_1 + 1", fillcolor="#dcfce7", color="#16a34a"];
  Exit [label="Exit", fillcolor="#f8fafc", color="#64748b"];

  Entry -> H [color="#64748b"];
  H -> L [label=" true", color="#16a34a"];
  H -> Exit [label=" false", color="#64748b"];
  L -> H [label=" 回边: H 支配 L, 且 H 不严格支配 H\n ⇒ H ∈ DF(H)!", color="#d97706", penwidth=2.0];
}
```

分析循环头 `H`：

1. `H` 支配循环体 `L`，而 `L` 是 `H` 的前驱（存在回边 `L -> H`）；
2. `H` 支配自己，但 `H` **不严格支配**自己；
3. 于是 $\mathrm{DF}(H) = \{H\}$——**循环头自己就在自己的支配边界里！**

这正是编译器求之不得的结果：因为在 `while (i < 10)` 的循环头 `H` 上，编译器恰恰需要插入一个 $\phi$ 节点 `i_1 = φ(i_0, i_2)`，把“第一次从 `Entry` 进来的 `0`”和“上一次迭代从 `L` 回跳带来的 `i + 1`”合并在一起！

---

### 2.2 为什么编译器痴迷支配边界？SSA 构造与 $\phi$ 节点放置

**SSA（Static Single Assignment，静态单赋值）** 是 LLVM IR、MLIR、GCC GIMPLE 等现代编译器的通用中间表示形式，它要求**每个变量名在静态代码中只能被赋值一次**。

假设原代码是：

```cpp
if (cond) { x = 20; } else { x = 30; }
y = x + 1;
```

改成 SSA 后，`B` 里叫 `x1 = 20`，`C` 里叫 `x2 = 30`。到了汇合块 `D` 要计算 `y1 = x? + 1`，问题来了：到底用 `x1` 还是 `x2`？

- 不能直接用 `x1`，因为 `B` **不支配** `D`（程序可能根本没走过 `B`）；
- 不能直接用 `x2`，因为 `C` **不支配** `D`。

于是编译器必须在“脱离 `B` 和 `C` 各自支配范围的第一站”——也就是它们的支配边界 $\mathrm{DF}(B) = \mathrm{DF}(C) = \{D\}$——插入一条合并指令：**$\phi$（Phi）节点**（在 MLIR 中对应 **Block Argument**）：

```graphviz
digraph SSAFrontier {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  A [label="A: if (cond)", fillcolor="#f8fafc", color="#64748b"];
  B [label="B (定义 x1)\nx1 = 20", fillcolor="#dcfce7", color="#16a34a"];
  C [label="C (定义 x2)\nx2 = 30", fillcolor="#eff6ff", color="#2563eb"];
  D [label="D = DF(B) = DF(C)\nx3 = φ([x1, B], [x2, C])\ny1 = x3 + 1", fillcolor="#fef3c7", color="#d97706", penwidth=2.0];

  A -> B [label=" true", color="#16a34a"];
  A -> C [label=" false", color="#2563eb"];
  B -> D [label=" 携带 x1", color="#16a34a"];
  C -> D [label=" 携带 x2", color="#2563eb"];
}
```

> [!TIP] 工程补充：迭代支配边界（Iterated Dominance Frontier）
> 插入了一个新的 `x3 = φ(...)` 之后，`x3` 本身又相当于在 `D` 里产生了一次对 `x` 的新定义！因此真实 SSA 构造算法还会沿着 $\mathrm{DF}(D)$ 继续传递（称为**迭代支配边界 $\mathrm{DF}^+$**），并常配合活跃变量分析做剪枝（Pruned SSA），避免在没人读取的地方插无用的 $\phi$。

---

### 2.3 后支配（Post-Domination）：把望远镜从入口搬到出口

如果说支配关心的是**“到我这里之前，你一定走过谁”**，那么**后支配（Post-Domination）**就是把方向完全反过来，关心**“离开我之后，去往出口之前你一定走过谁”**。

> **定义**：如果从块 `B` 到函数出口 `Exit` 的**每一条路径**都经过块 `A`，则称 `A` **后支配（post-dominates）** `B`，记作 $A\ \mathrm{pdom}\ B$。

相应地：

- **严格后支配（Strict Post-Domination）**：$A\ \mathrm{spdom}\ B \iff A\ \mathrm{pdom}\ B \land A \neq B$；
- **直接后支配（Immediate Post-Domination）** 与 **后支配树（Post-Dominator Tree）**：以 `Exit` 为根的树结构；
- **后支配边界（Post-Dominance Frontier）**：用于计算**控制依赖（Control Dependence）**（即“到底是谁的 `if` 条件决定了块 `B` 执不执行”）以及 SSA 解构等场景。

| 对比维度     | 支配（Domination）                            | 后支配（Post-Domination）                             |
| :----------- | :-------------------------------------------- | :---------------------------------------------------- |
| **观察起点** | 程序入口 `Entry`                              | 程序出口 `Exit`                                       |
| **关心路径** | `Entry -> ... -> B`                           | `B -> ... -> Exit`                                    |
| **直觉语义** | “到达 `B` 前，**一定先执行过 `A`**”           | “经过 `B` 后若正常退出，**一定后执行 `A`**”           |
| **树根**     | `Entry`                                       | `Exit`                                                |
| **经典用途** | SSA $\phi$ 插入、自然循环识别、代码复用合法性 | 资源释放检查、代码下沉（Sinking）、控制依赖、激进 DCE |

来看一个最直观的资源管理例子：

```cpp
Buffer* buf = allocate();
if (cond) { computeA(buf); } else { computeB(buf); }
release(buf);
return;
```

```graphviz
digraph DomVsPostDom {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Alloc [label="allocate(buf)\n支配两个 compute", fillcolor="#dcfce7", color="#16a34a"];
  CompA [label="computeA(buf)", fillcolor="#f8fafc", color="#64748b"];
  CompB [label="computeB(buf)", fillcolor="#f8fafc", color="#64748b"];
  Rel [label="release(buf)\n后支配两个 compute", fillcolor="#eff6ff", color="#2563eb"];
  Exit [label="Exit", fillcolor="#f8fafc", color="#64748b"];

  Alloc -> CompA;
  Alloc -> CompB;
  CompA -> Rel;
  CompB -> Rel;
  Rel -> Exit;
}
```

- `allocate()` **支配** `computeA()` 和 `computeB()`：说明使用 `buf` 前必定经过了分配；
- `release()` **后支配** `computeA()` 和 `computeB()`：说明无论走哪个分支，只要正常退出函数，必定经过释放。

> [!WARNING] 后支配在工程上的重要边界条件
>
> 1. 在单出口（或构造虚拟统一 `VirtualExit`）的 CFG 中，把所有边反向并把 `Exit` 当作入口跑一次普通支配分析，就能算出后支配树；
> 2. 如果函数里存在**死循环（无限循环）**、**`abort()` / 异常抛出（unwind）** 等永远走不到正常 `Exit` 的路径，那么“$A$ 后支配 $B$”只能说明“沿着通往正常出口的路径必经 $A$”，**不能保证实际运行时 $A$ 一定会被执行到**！

### 2.4 动手实战 #2：独立可运行的 C++17 支配边界与后支配计算

下面这段独立源码一次验证两个核心计算：使用 Cytron 沿 `idom` 链向上步进的算法计算**支配边界 `DF`**（亲眼看到 `loop` 出现在 `DF(loop)` 自己里面！），并通过**反转 CFG 边**以 `Exit` 为入口计算 `allocate / computeA / computeB / release` 的**后支配集合**：

```cpp
// 文件名: 2_df_and_postdom.cpp
// 编译运行: g++ -std=c++17 -O2 -Wall -Wextra 2_df_and_postdom.cpp -o 2_df_and_postdom && ./2_df_and_postdom
#include <algorithm>
#include <iostream>
#include <iterator>
#include <set>
#include <string>
#include <vector>

struct CFG {
  int numBlocks;
  int entry;
  std::vector<std::string> names;
  std::vector<std::vector<int>> succs, preds;

  CFG(std::vector<std::string> n, int e = 0)
      : numBlocks(static_cast<int>(n.size())),
        entry(e),
        names(std::move(n)),
        succs(numBlocks),
        preds(numBlocks) {}

  void addEdge(int u, int v) {
    succs[u].push_back(v);
    preds[v].push_back(u);
  }
};

std::vector<std::set<int>> computeDominators(const CFG& cfg) {
  std::set<int> all;
  for (int i = 0; i < cfg.numBlocks; ++i) all.insert(i);
  std::vector<std::set<int>> dom(cfg.numBlocks, all);
  dom[cfg.entry] = {cfg.entry};

  bool changed = true;
  while (changed) {
    changed = false;
    for (int v = 0; v < cfg.numBlocks; ++v) {
      if (v == cfg.entry || cfg.preds[v].empty()) continue;
      std::set<int> inter = dom[cfg.preds[v][0]];
      for (size_t i = 1; i < cfg.preds[v].size(); ++i) {
        std::set<int> tmp;
        std::set_intersection(inter.begin(), inter.end(),
                              dom[cfg.preds[v][i]].begin(),
                              dom[cfg.preds[v][i]].end(),
                              std::inserter(tmp, tmp.begin()));
        inter = std::move(tmp);
      }
      inter.insert(v);
      if (inter != dom[v]) {
        dom[v] = std::move(inter);
        changed = true;
      }
    }
  }
  return dom;
}

std::vector<int> computeIdom(const CFG& cfg,
                             const std::vector<std::set<int>>& dom) {
  std::vector<int> idom(cfg.numBlocks, -1);
  for (int b = 0; b < cfg.numBlocks; ++b) {
    if (b == cfg.entry) continue;
    for (int cand : dom[b]) {
      if (cand == b) continue;
      bool hasMid = false;
      for (int other : dom[b]) {
        if (other != b && other != cand && dom[other].count(cand)) {
          hasMid = true;
          break;
        }
      }
      if (!hasMid) {
        idom[b] = cand;
        break;
      }
    }
  }
  return idom;
}

// Cytron 算法计算支配边界：对每个汇合点 b，从各前驱沿着 idom 链向上走至 idom[b]
std::vector<std::set<int>> computeDominanceFrontier(
    const CFG& cfg, const std::vector<int>& idom) {
  std::vector<std::set<int>> df(cfg.numBlocks);
  for (int b = 0; b < cfg.numBlocks; ++b) {
    if (cfg.preds[b].size() < 2) continue;
    for (int p : cfg.preds[b]) {
      int runner = p;
      while (runner != -1 && runner != idom[b]) {
        df[runner].insert(b);
        runner = idom[runner];
      }
    }
  }
  return df;
}

// 反转所有控制流边，以 exit 为入口计算后支配集合
std::vector<std::set<int>> computePostDominators(const CFG& cfg, int exitIdx) {
  CFG rev(cfg.names, exitIdx);
  for (int u = 0; u < cfg.numBlocks; ++u) {
    for (int v : cfg.succs[u]) rev.addEdge(v, u);
  }
  return computeDominators(rev);
}

int main() {
  // 1. 测试支配边界 (6 节点循环+分支 CFG，注意 loop 出现在 DF(loop) 自己中)
  CFG cfg1({"entry", "loop", "body", "then", "endif", "exit"}, 0);
  cfg1.addEdge(0, 1);
  cfg1.addEdge(1, 2);
  cfg1.addEdge(1, 5);
  cfg1.addEdge(2, 3);
  cfg1.addEdge(2, 4);
  cfg1.addEdge(3, 4);
  cfg1.addEdge(4, 1);

  auto dom1 = computeDominators(cfg1);
  auto idom1 = computeIdom(cfg1, dom1);
  auto df1 = computeDominanceFrontier(cfg1, idom1);

  std::cout << "=== Dominance Frontier ===\n";
  for (int b = 0; b < cfg1.numBlocks; ++b) {
    std::cout << "DF(" << cfg1.names[b] << ") = {";
    bool first = true;
    for (int x : df1[b]) {
      if (!first) std::cout << ", ";
      std::cout << cfg1.names[x];
      first = false;
    }
    std::cout << "}\n";
  }

  // 2. 测试后支配 (allocate -> {computeA, computeB} -> release -> Exit)
  CFG cfg2({"allocate", "computeA", "computeB", "release", "Exit"}, 0);
  cfg2.addEdge(0, 1);
  cfg2.addEdge(0, 2);
  cfg2.addEdge(1, 3);
  cfg2.addEdge(2, 3);
  cfg2.addEdge(3, 4);

  auto pdom = computePostDominators(cfg2, 4);
  std::cout << "\n=== Post-Dominators ===\n";
  for (int b = 0; b < cfg2.numBlocks; ++b) {
    std::cout << "PostDom(" << cfg2.names[b] << ") = {";
    bool first = true;
    for (int x : pdom[b]) {
      if (!first) std::cout << ", ";
      std::cout << cfg2.names[x];
      first = false;
    }
    std::cout << "}\n";
  }
  return 0;
}
```

实测输出：

```text
=== Dominance Frontier ===
DF(entry) = {}
DF(loop) = {loop}
DF(body) = {loop}
DF(then) = {endif}
DF(endif) = {loop}
DF(exit) = {}

=== Post-Dominators ===
PostDom(allocate) = {allocate, release, Exit}
PostDom(computeA) = {computeA, release, Exit}
PostDom(computeB) = {computeB, release, Exit}
PostDom(release) = {release, Exit}
PostDom(Exit) = {Exit}
```

---

## 三、编译器怎么自动算支配集合？迭代算法、全集初始化与 RPO 加速

人眼看几块图很快能看出谁支配谁，但遇到几千个基本块的 CFG、甚至包含多层嵌套循环（路径数无穷多），编译器不可能靠枚举路径来算支配关系。它靠的是**迭代数据流分析（Iterative Data Flow Analysis）**。

### 3.1 从零推导支配集合的迭代方程

我们要计算一张表 `dom`：对于每个节点 $v$，`dom[v]` 存放的是**所有支配 $v$ 的节点集合**（再次提醒：是“**谁支配 $v$**”，千万别记反成“$v$ 支配谁”！）。

分两种情况推导：

1. **单前驱节点**：假设 $C$ 只有一个前驱 $B$。既然进 $C$ 必须先过 $B$，那么进 $B$ 必经的所有关卡，进 $C$ 也一个不落都要过，再加上 $C$ 自己：

   $$\mathrm{dom}[C] = \{C\} \cup \mathrm{dom}[B]$$

2. **多前驱节点**：假设 $D$ 有两个前驱 $B$（$\mathrm{dom}[B] = \{A, B\}$）和 $C$（$\mathrm{dom}[C] = \{A, C\}$）。程序可能从 $B$ 进 $D$，也可能从 $C$ 进 $D$。什么样的节点才算**不管走哪条路都必经**？必须是**同时出现在两边的集合里**——也就是**交集（$\cap$）**！

```graphviz
digraph MultiPredDom {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  A [label="A\ndom[A] = {A}", fillcolor="#f8fafc", color="#64748b"];
  B [label="B\ndom[B] = {A, B}", fillcolor="#dcfce7", color="#16a34a"];
  C [label="C\ndom[C] = {A, C}", fillcolor="#eff6ff", color="#2563eb"];
  D [label="D\ndom[D] = {D} ∪ (dom[B] ∩ dom[C])\n= {D} ∪ ({A,B} ∩ {A,C}) = {A, D}", fillcolor="#fef3c7", color="#d97706"];

  A -> B;
  A -> C;
  B -> D;
  C -> D;
}
```

推广到任意数量前驱的通用公式：

$$\boxed{\mathrm{dom}[v] = \{v\} \cup \bigcap_{p \in \mathrm{preds}(v)} \mathrm{dom}[p]}$$

对比之前学过的**可达定义（Reaching Definitions）**：

- **可达定义**是 **May Analysis（可能性分析）**：只要存在一条路径成立就算成立 $\implies$ 合并用**并集 $\cup$**；
- **支配分析**是 **Must Analysis（必然性分析）**：必须所有路径都成立才算成立 $\implies$ 合并用**交集 $\cap$**。

---

### 3.2 为什么非入口节点必须初始化为“全集”，而不能是“空集”？

这是很多同学学这门课最迷糊的一点：**明明后面块不可能支配前面的块，凭什么一开始先把所有非入口块的 `dom` 都设为全集 $U$（所有可达节点的集合）？**

让我们看一个带循环的简单例子：`A(Entry) -> H(Header) -> L(Body) -> H`：

```graphviz
digraph LoopInitWhy {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  A [label="A (Entry)\ndom[A] = {A}", fillcolor="#f8fafc", color="#64748b"];
  H [label="H (Header)\ndom[H] = {H} ∪ (dom[A] ∩ dom[L])", fillcolor="#fef3c7", color="#d97706"];
  L [label="L (Body)\ndom[L] = {L} ∪ dom[H]", fillcolor="#dcfce7", color="#16a34a"];

  A -> H;
  H -> L;
  L -> H [label=" 循环依赖: H 依赖 L，L 又依赖 H!", color="#dc2626", penwidth=2.0];
}
```

`H` 的前驱是 `A` 和 `L`，计算 `dom[H]` 需要 `dom[L]`，而计算 `dom[L]` 又需要 `dom[H]`——**先有鸡还是先有蛋的循环依赖**！

现在对比两种初始化方案：

- **错误方案（非入口块初始化为空集 $\emptyset$）**：
  1. 初始：`dom[A] = {A}`，`dom[H] = ∅`，`dom[L] = ∅`；
  2. 算 `H`：`dom[H] = {H} ∪ ({A} ∩ ∅) = {H}` —— **入口 `A` 直接被 `∅` 吞掉了！**
  3. 算 `L`：`dom[L] = {L} ∪ {H} = {H, L}`；
  4. 第二轮算 `H`：`dom[H] = {H} ∪ ({A} ∩ {H, L}) = {H}` —— 再也不变了，**错误地收敛在了一个丢失 `A` 的假不动点上！**

- **正确方案（非入口块初始化为全集 $U = \{A, H, L\}$）**：
  1. 初始：`dom[A] = {A}`，`dom[H] = {A, H, L}`，`dom[L] = {A, H, L}`；
  2. 算 `H`：`dom[H] = {H} ∪ ({A} ∩ {A, H, L}) = {A, H}` —— 未知的 `L` 当作全集“中立元”，丝毫不干扰 `A` 传进来！
  3. 算 `L`：`dom[L] = {L} ∪ {A, H} = {A, H, L}`；
  4. 第二轮算 `H`：`dom[H] = {H} ∪ ({A} ∩ {A, H, L}) = {A, H}` —— **精准收敛到唯一真实不动点！**

**核心直觉**：全集 $U$ 是交集运算 $\cap$ 的**单位元**（任何集合与 $U$ 求交集都保持不变）。算法采用的策略是**“先大胆假设全员都是候选支配者，再沿着控制流不断求交集把假候选者筛掉”**。如果从空集开始，交集只会越交越小，一旦丢失真支配者就永远找不回来了！

---

### 3.3 完整迭代算法流程与最坏时间复杂度 $O(MN^2)$

把上述步骤串起来，完整算法流程如下：

```mermaid
flowchart TD
    S0(["1. 输入可达 CFG (Entry 为入口)"]) --> S1["2. 初始化:<br/>dom[Entry] = {Entry}<br/>其余节点 dom[v] = 全集 U"]
    S1 --> S2["3. 开启新一轮扫描<br/>changed = false"]
    S2 --> S3["4. 按选定顺序取下一个非入口节点 v"]
    S3 --> S4["5. 计算所有前驱 dom[p] 的交集<br/>并加入 v 自身得到 new_dom"]
    S4 --> S5{"new_dom != dom[v] ?"}
    S5 -- "是" --> S6["更新 dom[v] = new_dom<br/>changed = true"]
    S5 -- "否" --> S7{"本轮还有未处理节点?"}
    S6 --> S7
    S7 -- "是" --> S3
    S7 -- "否" --> S8{"changed == true ?"}
    S8 -- "是" --> S2
    S8 -- "否" --> S9(["6. 达到不动点, 返回 dom"])

    style S0 fill:#eff6ff,stroke:#2563eb
    style S9 fill:#dcfce7,stroke:#16a34a
```

#### 为什么算法一定能停机？

靠两条数学保证：

1. **单调性（Monotonicity）**：每个节点的 `dom[v]` 从全集 $U$ 出发，只会保持不变或严格缩小（不可能今天删了明天又加回来）；
2. **有限性（Finiteness）**：CFG 只有有限个节点 $N = |V|$，集合最多只能缩小 $N$ 次。最终必然在某个时刻没有任何集合再改变，达到**不动点（Fixed Point）**。

#### Bonus Question：朴素迭代的最坏时间复杂度是多少？

设节点数 $N = |V|$，边数 $M = |E|$。分三层拆解开销：

1. **单次集合求交集**：如果用长度 $N$ 的位向量/布尔数组表示集合，两个集合做按位 `AND` 的时间是 $O(N)$。
2. **完整扫描一轮 CFG**：若节点 $v$ 有 $k$ 个前驱，算一次 `dom[v]` 需要 $O(kN)$；整张图所有节点的前驱数之和正好等于边数 $M$，因此**每轮扫描的时间复杂度是 $O(MN)$**。
3. **最坏需要多少轮扫描？** 假设是一条 $N$ 个节点的链 `v0 -> v1 -> ... -> v_{N-1}`，而我们**倒着遍历**（`v_{N-1}, ..., v1`）：第 1 轮只能把准确信息从 `v0` 传给 `v1`，第 2 轮传给 `v2`……**最坏需要 $O(N)$ 轮**！

乘起来得到朴素实现的最坏时间复杂度：

$$T_{\text{naive}} = O(N) \times O(MN) = \boxed{O(MN^2)}$$

- **稀疏 CFG**（如常见程序，$M = O(N)$）：最坏可达 **$O(N^3)$**；
- **稠密 CFG**（$M = O(N^2)$）：最坏可达 **$O(N^4)$**；
- **空间复杂度**：$N$ 个节点各存一个最多 $N$ 元素的集合，需要 **$O(N^2)$**。

_(注：在工程实现中，现代编译器通常不直接显式存储 $O(N^2)$ 的支配集合，而是用 Cooper–Harvey–Kennedy 算法或 Lengauer–Tarjan 算法直接构造支配树，时间接近 $O(M)$ 或 $O(M \alpha(M, N))$。)_

---

### 3.4 逆后序（RPO）为什么能大幅加速？以及 $O(n^2) \to O(n)$ 的严谨解读

为了把“倒着遍历需要 $O(N)$ 轮”的龟速变成“飞速”，我们需要给节点排个更聪明的遍历顺序——**逆后序（Reverse Postorder, RPO）**。

#### 什么是前序、后序、逆后序？

从入口做一次**深度优先搜索（DFS）**：

- **前序（Preorder）**：刚**进入**节点时就记录它；
- **后序（Postorder）**：等节点的所有未访问后继都递归返回、即将**离开**该节点时再记录它；
- **逆后序（RPO）**：把后序列表**整个倒过来**。

看下面这个 5 节点钻石图（DFS 优先走左分支）：

```graphviz
digraph RPOComparison {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  A [label="A (Entry)\nPre:1 | Post:5 | RPO:1", fillcolor="#eff6ff", color="#2563eb"];
  B [label="B\nPre:2 | Post:3 | RPO:3", fillcolor="#dcfce7", color="#16a34a"];
  C [label="C\nPre:5 | Post:4 | RPO:2", fillcolor="#dcfce7", color="#16a34a"];
  D [label="D\nPre:3 | Post:2 | RPO:4", fillcolor="#fef3c7", color="#d97706"];
  E [label="E\nPre:4 | Post:1 | RPO:5", fillcolor="#f8fafc", color="#64748b"];

  A -> B;
  A -> C;
  B -> D;
  C -> D;
  D -> E;
}
```

对比三种顺序：

- **DFS 前序**：`A -> B -> D -> E -> C` —— **注意：`D` 排在了前驱 `C` 前面！** 算 `D` 时 `C` 还是全集，白算一轮！
- **后序**：`E -> D -> B -> C -> A` —— 完全反着来，最慢。
- **逆后序（RPO）**：`A -> C -> B -> D -> E` —— **`D` 的所有前驱 `B` 和 `C` 全都排在 `D` 前面！**

在无环图（DAG）中，**RPO 等价于拓扑排序**：前面刚算完的准确信息，后面节点在**同一轮内**立刻就能用上！

#### 关键疑问：如果 CFG 有循环，为什么 RPO 依然只需要常数轮？

这才是 CS6120 课件里最精彩、也最容易卡壳的地方！看一个标准的 `while` 循环 `A -> H -> B -> L -> H`（且 `H -> E`）：

```graphviz
digraph ReducibleRPO {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  A [label="A (Entry) [RPO:1]", fillcolor="#f8fafc", color="#64748b"];
  H [label="H (Header) [RPO:2]", fillcolor="#dcfce7", color="#16a34a", penwidth=2.0];
  B [label="B (Body) [RPO:4]", fillcolor="#dcfce7", color="#16a34a"];
  L [label="L (Latch) [RPO:5]", fillcolor="#dcfce7", color="#16a34a"];
  E [label="E (Exit) [RPO:3]", fillcolor="#eff6ff", color="#2563eb"];

  A -> H;
  H -> E;
  H -> B;
  B -> L;
  L -> H [label=" 回边 L->H (可规约: H 支配 L)\n 对支配分析来说是冗余边!", color="#dc2626", style="dashed", penwidth=2.0];
}
```

一种合法的 RPO 是 `A -> H -> E -> B -> L`。算 `H` 时，`L` 排在 `H` 后面，此时 `dom[L]` 还是全集 $U$，那 `H` 怎么还能一步算对？

**第一，看路径直觉**：想从 `A` 走到 `L` 再沿回边回到 `H`，你之前**必然已经走过一次 `H` 了**！所以回边 `L -> H` 永远不可能提供一条“绕开某节点到达 `H`”的全新简单路径。对于支配关系而言，**在可规约 CFG 里，回边是纯冗余的**。

**第二，看数学计算**：

- 第 1 轮算 `H`：`dom[H] = {H} ∪ (dom[A] ∩ dom[L]) = {H} ∪ ({A} ∩ U) = {A, H}`（全集 $U$ 与 `{A}` 交集不丢任何信息！）；
- 接着 `E` 拿到 `{A, H, E}`，`B` 拿到 `{A, H, B}`，`L` 拿到 `{A, H, B, L}`；
- 第 2 轮验证 `H`：`{H} ∪ ({A} ∩ {A, H, B, L}) = {A, H}` —— **纹丝不动，直接停机！**

整条推导链条极其优美：

1. CFG 是**可规约的（Reducible）** $\implies$ 每条 DFS 回边 $u \to v$ 都满足 $v\ \mathrm{dom}\ u$；
2. 因此从支配分析的数学意义上**忽略回边**，不会改变任何节点的支配集合；
3. 删去回边后，CFG 变成了一个**有向无环图（DAG）**；
4. **RPO 恰好就是该 DAG 的一种拓扑排序**；
5. 因此，**1 轮有效扫描 + 1 轮确认扫描**（即 $O(1)$ 轮）即可收敛！

#### 反例：不可规约 CFG 为什么不行？

如果 CFG **不可规约**（下面很快会细讲，即循环有两个入口），例如 `A -> X -> B -> C` 外加 `A -> C -> B`：

```graphviz
digraph IrreducibleRPOFail {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  A [label="A [RPO:1]", fillcolor="#f8fafc", color="#64748b"];
  X [label="X [RPO:2]", fillcolor="#f8fafc", color="#64748b"];
  B [label="B [RPO:3]", fillcolor="#fee2e2", color="#dc2626"];
  C [label="C [RPO:4]", fillcolor="#fee2e2", color="#dc2626"];

  A -> X;
  X -> B;
  A -> C [label=" 绕过 X 的第二入口", color="#dc2626"];
  B -> C;
  C -> B [label=" C->B 提供新绕路!\n C 不被 B 支配, 不能忽略", color="#dc2626", penwidth=2.0];
}
```

RPO 是 `A -> X -> B -> C`。第一轮算 `B` 时，`C` 还是全集 $U$，于是误算出 `dom[B] = {A, X, B}`；直到算完 `C`（`dom[C] = {A, C}`）进入**第二轮**，`B` 才发现原来还有 `A -> C -> B` 这条路绕过了 `X`，把 `X` 从 `dom[B]` 里剔除！所以**不可规约 CFG 无法保证 $O(1)$ 轮收敛**。

> [!IMPORTANT] 严谨纠正：怎么理解课件说“从 $O(n^2)$ 降到 $O(n)$”？
> CS6120 原讲义里确实写了“RPO 把复杂度从 $O(n^2)$ 降到 $O(n)$”，但作为严谨的编译器开发者，你一定要知道这背后**隐含了“单节点集合更新视为 $O(1)$”的假设**（即只算**基本块访问次数**）：
>
> - 普通最坏顺序：$O(n)$ 轮 $\times$ $O(n)$ 节点 = **$O(n^2)$ 次节点访问**；
> - 可规约 + RPO：$O(1)$ 轮 $\times$ $O(n)$ 节点 = **$O(n)$ 次节点访问**。
>
> 但如果老老实实把集合求交集（$O(n)$）算进去，朴素集合实现的真实总时间其实是从 **$O(mn^2)$ 降到 $O(mn)$**（稀疏图从 $O(n^3)$ 降到 $O(n^2)$）；甚至连一条单链 `v1 -> ... -> vn` 光显式存储所有 `dom` 集合就需要 $\frac{n(n+1)}{2} = \Theta(n^2)$ 的空间。**所以 RPO 真正优化成线性的是“外层迭代轮数 $\times$ 节点数”**。

顺便一提，RPO 还是几乎所有前向数据流分析（可达定义、可用表达式、常量传播）的通用最佳实践；而对于后向分析（如活跃变量分析），则应该使用**后序（Postorder）**或反向 CFG 的 RPO。

### 3.5 动手实战 #3：独立可运行的 C++17 逆序遍历 vs RPO 迭代轮数对比

口说无凭，跑一段独立的 C++17 程序，直接在钻石图和可规约循环上统计**逆序遍历**与 **RPO** 各自需要几轮外层 `while` 循环：

```cpp
// 文件名: 3_rpo_speedup.cpp
// 编译运行: g++ -std=c++17 -O2 -Wall -Wextra 3_rpo_speedup.cpp -o 3_rpo_speedup && ./3_rpo_speedup
#include <algorithm>
#include <iostream>
#include <iterator>
#include <set>
#include <string>
#include <vector>

struct CFG {
  int numBlocks;
  int entry = 0;
  std::vector<std::string> names;
  std::vector<std::vector<int>> succs, preds;

  CFG(std::vector<std::string> n)
      : numBlocks(static_cast<int>(n.size())),
        names(std::move(n)),
        succs(numBlocks),
        preds(numBlocks) {}

  void addEdge(int u, int v) {
    succs[u].push_back(v);
    preds[v].push_back(u);
  }
};

std::vector<int> computeRPO(const CFG& cfg) {
  std::vector<bool> vis(cfg.numBlocks, false);
  std::vector<int> postorder;
  auto dfs = [&](auto& self, int u) -> void {
    vis[u] = true;
    for (int v : cfg.succs[u]) {
      if (!vis[v]) self(self, v);
    }
    postorder.push_back(u);
  };
  dfs(dfs, cfg.entry);
  return std::vector<int>(postorder.rbegin(), postorder.rend());
}

int countDomRounds(const CFG& cfg, const std::vector<int>& order) {
  std::set<int> all;
  for (int i = 0; i < cfg.numBlocks; ++i) all.insert(i);
  std::vector<std::set<int>> dom(cfg.numBlocks, all);
  dom[cfg.entry] = {cfg.entry};

  int rounds = 0;
  bool changed = true;
  while (changed) {
    changed = false;
    ++rounds;
    for (int v : order) {
      if (v == cfg.entry || cfg.preds[v].empty()) continue;
      std::set<int> inter = dom[cfg.preds[v][0]];
      for (size_t i = 1; i < cfg.preds[v].size(); ++i) {
        std::set<int> tmp;
        std::set_intersection(inter.begin(), inter.end(),
                              dom[cfg.preds[v][i]].begin(),
                              dom[cfg.preds[v][i]].end(),
                              std::inserter(tmp, tmp.begin()));
        inter = std::move(tmp);
      }
      inter.insert(v);
      if (inter != dom[v]) {
        dom[v] = std::move(inter);
        changed = true;
      }
    }
  }
  return rounds;
}

int main() {
  // 1. 钻石图: A -> B, C; B -> D; C -> D; D -> E
  CFG diamond({"A", "B", "C", "D", "E"});
  diamond.addEdge(0, 1);
  diamond.addEdge(0, 2);
  diamond.addEdge(1, 3);
  diamond.addEdge(2, 3);
  diamond.addEdge(3, 4);

  auto rpo1 = computeRPO(diamond);
  std::cout << "Diamond RPO: ";
  for (int x : rpo1) std::cout << diamond.names[x] << " ";
  std::cout << "\nReverse order rounds: " << countDomRounds(diamond, {4, 3, 2, 1})
            << ", RPO rounds: " << countDomRounds(diamond, rpo1)
            << " (1 effective + 1 confirm)\n";

  // 2. 可规约自然循环: A -> H -> B -> L -> H, H -> E
  CFG loop({"A", "H", "B", "L", "E"});
  loop.addEdge(0, 1);
  loop.addEdge(1, 2);
  loop.addEdge(2, 3);
  loop.addEdge(3, 1);
  loop.addEdge(1, 4);

  auto rpo2 = computeRPO(loop);
  std::cout << "\nLoop RPO: ";
  for (int x : rpo2) std::cout << loop.names[x] << " ";
  std::cout << "\nReverse order rounds: " << countDomRounds(loop, {4, 3, 2, 1})
            << ", RPO rounds: " << countDomRounds(loop, rpo2)
            << " (1 effective + 1 confirm)\n";
  return 0;
}
```

实测输出：

```text
Diamond RPO: A C B D E
Reverse order rounds: 4, RPO rounds: 2 (1 effective + 1 confirm)

Loop RPO: A H E B L
Reverse order rounds: 4, RPO rounds: 2 (1 effective + 1 confirm)
```

---

## 四、循环分析：回边、自然循环与可规约 CFG

搞定了支配关系，编译器就能看懂程序的**循环（Loop）**了。在源码里我们写 `for`/`while`，但编译成汇编或低级 IR 后，高级语法糖全部消失，只剩下一堆 `jump` 和 `branch`。编译器怎么从一团乱麻似的箭头里精准认出循环？

### 4.1 回边（Back Edge）与自然循环（Natural Loop）

#### 回边（Back Edge）

> **定义**：在控制流图里，一条有向边 $u \to h$ 被称为**支配意义上的回边（Back Edge）**，当且仅当 **目标节点 $h$ 支配源节点 $u$**（即 $h \in \mathrm{Dom}(u)$）。

直觉上看，在支配树里，普通前向边往往从祖先走向子孙，而回边是**从子孙节点指回祖先节点 $h$** 的“回头箭”。

#### 自然循环（Natural Loop）

不是图里随便有个环就叫自然循环。编译器认可的**自然循环**必须围绕一条回边 $u \to h$ 定义，满足两个黄金条件：

1. **强连通（Strongly Connected）**：循环集合里的任意两个节点，都能沿着循环内部的边互相到达；
2. **唯一入口（Single Entry）**：所有从循环外部跳进循环内部的边，**必须全部指向同一个头节点 $h$（Loop Header）**（允许有多条进入边、多条回边、多条退出边，但入口节点只能是唯一的一个 $h$）。

**自动提取算法（极其优雅！）**：
给定一条回边 $u \to h$（其中 $h$ 为 Header，$u$ 为 Latch 回跳节点）：

1. 初始化循环节点集合 $L = \{h\}$；
2. 若 $u \neq h$，将 $u$ 加入 $L$ 并压入工作栈 `worklist`；
3. 从 `worklist` 不断弹出节点，把它的**所有前驱**加入 $L$ 并入栈——**唯独碰到 $h$ 时立刻停步，不越过 $h$ 继续往前搜**。

因为 $h$ 支配 $u$，所以从 $u$ 倒着往回走，无论走哪条路都不可能绕过 $h$ 逃出循环外面，最终得到的最小节点集合 $L$ 自动保证：**强连通 + 唯一入口 $h$**！

---

### 4.2 深度拆解经典反例：为什么它成环且强连通，却不是自然循环？

在很多同学看课件时，最容易被下面这张 7 节点 CFG 卡住：

```graphviz
digraph NonNaturalLoop {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Entry [label="Entry", fillcolor="#f8fafc", color="#64748b"];
  Exit [label="Exit", fillcolor="#f8fafc", color="#64748b"];

  subgraph cluster_outer {
    label="右括号范围 L2 = {A, B, C, D, E} (单入口但不强连通!)";
    style="rounded,dashed";
    color="#2563eb";
    fillcolor="#eff6ff";

    A [label="A", fillcolor="#f8fafc", color="#2563eb"];
    C [label="C", fillcolor="#f8fafc", color="#2563eb"];

    subgraph cluster_inner {
      label="左括号范围 L1 = {B, D, E} (强连通但双入口!)";
      style="rounded,dashed";
      color="#16a34a";
      fillcolor="#f0fdf4";

      B [label="B (入口 1)", fillcolor="#dcfce7", color="#16a34a"];
      D [label="D (入口 2)", fillcolor="#dcfce7", color="#16a34a"];
      E [label="E", fillcolor="#dcfce7", color="#16a34a"];
      B -> D -> E -> B [color="#16a34a", penwidth=1.8];
    }

    A -> B [label=" 入口1", color="#dc2626", penwidth=1.8];
    A -> C [color="#64748b"];
    C -> D [label=" 入口2 (绕开 B!)", color="#dc2626", penwidth=2.0];
  }

  Entry -> A;
  E -> Exit;
}
```

把两个括号圈出来的范围拆开体检，一切豁然开朗：

| 候选集合                           | 包含成环吗？ | 整个集合强连通吗？ |      具有唯一入口吗？       | 是自然循环吗？ | 核心原因                                                                                                                                              |
| :--------------------------------- | :----------: | :----------------: | :-------------------------: | :------------: | :---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **左圈 $L_1 = \{B, D, E\}$**       |      是      |       **是**       | **否（`B` 和 `D` 都能进）** |     **否**     | `B->D->E->B` 确实成环且强连通（它是一个**强连通分量 SCC**），但外部有 `A->B` 和 `C->D` 两条边分别戳进 `B` 和 `D`，打破了唯一入口！且 `B` 不支配 `E`。 |
| **右圈 $L_2 = \{A, B, C, D, E\}$** |      是      |       **否**       |   **是（唯一入口 `A`）**    |     **否**     | 只有 `Entry->A` 一个入口，但 `E` 根本回不到 `A` 和 `C`！`A` 和 `C` 只是进圈前的引路节点，不参与循环迭代。                                             |

---

### 4.3 怎么修改，才能把它变成真正的自然循环？

要让上图的循环成为合法的自然循环，核心原则只有一条：**让强连通区域同时拥有唯一入口**。对应有 4 种不同的改造方案：

```graphviz
digraph FourFixes {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  subgraph cluster_f1 {
    label="方案一: 删掉 C->D (仅留 B 为入口)";
    style="rounded,dashed"; color="#16a34a"; fillcolor="#f0fdf4";
    A1 [label="A"]; B1 [label="B (Header)", fillcolor="#dcfce7", color="#16a34a"]; C1 [label="C"]; D1 [label="D", fillcolor="#dcfce7"]; E1 [label="E", fillcolor="#dcfce7"];
    A1 -> B1; A1 -> C1; B1 -> D1 -> E1; E1 -> B1 [color="#16a34a"];
  }

  subgraph cluster_f2 {
    label="方案二: 把 C->D 重定向为 C->B (两条路都先汇入 B)";
    style="rounded,dashed"; color="#16a34a"; fillcolor="#f0fdf4";
    A2 [label="A"]; B2 [label="B (Header)", fillcolor="#dcfce7", color="#16a34a"]; C2 [label="C"]; D2 [label="D", fillcolor="#dcfce7"]; E2 [label="E", fillcolor="#dcfce7"];
    A2 -> B2; A2 -> C2; C2 -> B2 [color="#2563eb", penwidth=1.8]; B2 -> D2 -> E2; E2 -> B2 [color="#16a34a"];
  }

  subgraph cluster_f3 {
    label="方案三: 扩大回边 E->A (整个 A..E 成自然循环)";
    style="rounded,dashed"; color="#16a34a"; fillcolor="#f0fdf4";
    A3 [label="A (Header)", fillcolor="#dcfce7", color="#16a34a"]; B3 [label="B", fillcolor="#dcfce7"]; C3 [label="C", fillcolor="#dcfce7"]; D3 [label="D", fillcolor="#dcfce7"]; E3 [label="E", fillcolor="#dcfce7"];
    A3 -> B3; A3 -> C3; B3 -> D3; C3 -> D3; D3 -> E3; E3 -> A3 [color="#16a34a", penwidth=1.8];
  }

  subgraph cluster_f4 {
    label="方案四: 缩小回边 E->D (D,E 成自然循环, B/C 汇入 D)";
    style="rounded,dashed"; color="#16a34a"; fillcolor="#f0fdf4";
    A4 [label="A"]; B4 [label="B"]; C4 [label="C"]; D4 [label="D (Header)", fillcolor="#dcfce7", color="#16a34a"]; E4 [label="E", fillcolor="#dcfce7"];
    A4 -> B4; A4 -> C4; B4 -> D4; C4 -> D4; D4 -> E4; E4 -> D4 [color="#16a34a", penwidth=1.8];
  }
}
```

- **方案一（删除 `C -> D`）** 与 **方案二（改为 `C -> B`）**：`B` 重新成为唯一入口（`B dom E`），自然循环为 `{B, D, E}`。注意方案二说明了**自然循环允许有多条外部进入边（`A->B` 和 `C->B`），只要它们指向同一个 Header `B` 即可**。
- **方案三（`E -> B` 改为 `E -> A`）**：让 `A` 和 `C` 也真正参与反复循环，此时自然循环扩大为 `{A, B, C, D, E}`，Header 是 `A`。这也说明了**自然循环内部完全允许包含 `if/else` 分支与汇合**！
- **方案四（`E -> B` 改为 `E -> D`）**：把循环缩小为 `{D, E}`，此时 `B -> D` 和 `C -> D` 虽然来自不同块，但都指向唯一入口 `D`。

_(提醒：上述四种修改仅用于理解图结构条件；真实编译器优化 Pass 中不能随意删改控制流边，否则会破坏原程序语义——如果要把不可规约图强制规约，工业界一般采用**节点分裂 / Node Splitting**复制部分代码块，以空间换结构规整性。)_

---

### 4.4 可规约 CFG（Reducible CFG）与不可规约 CFG

理解了自然循环，**可规约 CFG（Reducible CFG）** 的概念就水到渠成了：

> **等价定义**：
>
> 1. CFG 中的**每一条 DFS 回边**（在 DFS 树中从子孙指向祖先的边 $u \to v$）都满足 **$v$ 支配 $u$**（即每条回边都能提取出唯一入口的自然循环）；
> 2. 整张 CFG 的边可以干净地拆成两类：**前向边（构成 DAG）** + **回边（只从支配树子孙指回祖先）**。

为什么叫“**可规约（Reducible）**”？在经典图论里，如果反复执行两种化简操作——**T1（消除自环）** 和 **T2（把只有一个前驱的节点合并进它的前驱）**——最终能把整张 CFG 化简成一个单节点，它就是可规约的；而前面第 4.2 节那个双入口循环 `{B, D, E}`，无论怎么合并，最后都会卡在一个谁都不只有一个前驱的僵局里，化简不掉！

| 维度             | 可规约 CFG（Reducible）                                                      | 不可规约 CFG（Irreducible）                                       |
| :--------------- | :--------------------------------------------------------------------------- | :---------------------------------------------------------------- |
| **循环入口**     | 每个循环都有唯一入口 Header                                                  | 存在多入口循环（如 `goto` 跳进循环腰部）                          |
| **语言来源**     | 结构化控制流（`if/else`、`while`、`for`、`break`、`continue`）**必然可规约** | 非结构化 `goto`、某些激进跳转线程优化（Jump Threading）或汇编还原 |
| **RPO 支配求解** | 常数轮（1 有效 + 1 确认）收敛                                                | 可能需要多轮迭代                                                  |
| **循环优化支持** | 可直接提取自然循环、插 Preheader、跑 LICM                                    | 需要节点分裂（Node Splitting）或直接放弃部分优化                  |

用 C 语言几行 `goto` 就能亲手造出一个不可规约 CFG：

```c
// 用 goto 从外部直接跳进循环中间，制造不可规约 CFG
if (cond1) goto L2;
L1:
    // 块 B
L2:
    // 块 C (既有入口 cond1->L2，又有 B->C)
    if (cond2) goto L1;
```

### 4.5 动手实战 #4：独立可运行的 C++17 回边检测、自然循环提取与可规约判定

下面这段独立代码同时检验第 1.3 节的 6 节点可规约循环与第 4.2 节的 7 节点多入口反例，自动判断 `Reducible CFG?` 并从回边反搜出自然循环：

```cpp
// 文件名: 4_natural_loop_and_reducible.cpp
// 编译运行: g++ -std=c++17 -O2 -Wall -Wextra 4_natural_loop_and_reducible.cpp -o 4_natural_loop_and_reducible && ./4_natural_loop_and_reducible
#include <algorithm>
#include <iostream>
#include <iterator>
#include <set>
#include <stack>
#include <string>
#include <vector>

struct CFG {
  int numBlocks;
  int entry = 0;
  std::vector<std::string> names;
  std::vector<std::vector<int>> succs, preds;

  CFG(std::vector<std::string> n)
      : numBlocks(static_cast<int>(n.size())),
        names(std::move(n)),
        succs(numBlocks),
        preds(numBlocks) {}

  void addEdge(int u, int v) {
    succs[u].push_back(v);
    preds[v].push_back(u);
  }
};

std::vector<std::set<int>> computeDominators(const CFG& cfg) {
  std::set<int> all;
  for (int i = 0; i < cfg.numBlocks; ++i) all.insert(i);
  std::vector<std::set<int>> dom(cfg.numBlocks, all);
  dom[cfg.entry] = {cfg.entry};

  bool changed = true;
  while (changed) {
    changed = false;
    for (int v = 0; v < cfg.numBlocks; ++v) {
      if (v == cfg.entry || cfg.preds[v].empty()) continue;
      std::set<int> inter = dom[cfg.preds[v][0]];
      for (size_t i = 1; i < cfg.preds[v].size(); ++i) {
        std::set<int> tmp;
        std::set_intersection(inter.begin(), inter.end(),
                              dom[cfg.preds[v][i]].begin(),
                              dom[cfg.preds[v][i]].end(),
                              std::inserter(tmp, tmp.begin()));
        inter = std::move(tmp);
      }
      inter.insert(v);
      if (inter != dom[v]) {
        dom[v] = std::move(inter);
        changed = true;
      }
    }
  }
  return dom;
}

bool isReducible(const CFG& cfg, const std::vector<std::set<int>>& dom) {
  std::vector<int> tin(cfg.numBlocks, -1), tout(cfg.numBlocks, -1);
  int timer = 0;
  auto dfs = [&](auto& self, int u) -> void {
    tin[u] = timer++;
    for (int v : cfg.succs[u]) {
      if (tin[v] == -1) self(self, v);
    }
    tout[u] = timer++;
  };
  dfs(dfs, cfg.entry);

  for (int u = 0; u < cfg.numBlocks; ++u) {
    if (tin[u] == -1) continue;
    for (int v : cfg.succs[u]) {
      // 若 v 是 u 在 DFS 树中的祖先，则是 DFS 回边；可规约要求 v 必须支配 u
      bool isDfsBackEdge = tin[v] <= tin[u] && tout[u] <= tout[v];
      if (isDfsBackEdge && !dom[u].count(v)) return false;
    }
  }
  return true;
}

std::set<int> extractNaturalLoop(const CFG& cfg, int tail, int header) {
  std::set<int> loop{header};
  std::stack<int> worklist;
  if (tail != header) {
    loop.insert(tail);
    worklist.push(tail);
  }
  while (!worklist.empty()) {
    int cur = worklist.top();
    worklist.pop();
    for (int p : cfg.preds[cur]) {
      if (!loop.count(p)) {
        loop.insert(p);
        worklist.push(p);
      }
    }
  }
  return loop;
}

void analyzeLoops(const std::string& title, const CFG& cfg) {
  auto dom = computeDominators(cfg);
  std::cout << "=== " << title << " ===\n";
  std::cout << "Reducible CFG? " << (isReducible(cfg, dom) ? "Yes" : "No")
            << "\n";
  for (int u = 0; u < cfg.numBlocks; ++u) {
    for (int h : cfg.succs[u]) {
      if (dom[u].count(h)) {
        auto loop = extractNaturalLoop(cfg, u, h);
        std::cout << "Back Edge " << cfg.names[u] << " -> " << cfg.names[h]
                  << " => Natural Loop = {";
        bool first = true;
        for (int b : loop) {
          if (!first) std::cout << ", ";
          std::cout << cfg.names[b];
          first = false;
        }
        std::cout << "}\n";
      }
    }
  }
}

int main() {
  CFG reducible({"entry", "loop", "body", "then", "endif", "exit"});
  reducible.addEdge(0, 1);
  reducible.addEdge(1, 2);
  reducible.addEdge(1, 5);
  reducible.addEdge(2, 3);
  reducible.addEdge(2, 4);
  reducible.addEdge(3, 4);
  reducible.addEdge(4, 1);
  analyzeLoops("Reducible 6-Block Loop CFG", reducible);

  // 第 4.2 节多入口非自然循环反例
  CFG irreducible({"Entry", "A", "B", "C", "D", "E", "Exit"});
  irreducible.addEdge(0, 1);
  irreducible.addEdge(1, 2);
  irreducible.addEdge(1, 3);
  irreducible.addEdge(2, 4);
  irreducible.addEdge(3, 4);
  irreducible.addEdge(4, 5);
  irreducible.addEdge(5, 2);
  irreducible.addEdge(5, 6);
  analyzeLoops("Irreducible Multi-Entry CFG", irreducible);
  return 0;
}
```

实测输出：

```text
=== Reducible 6-Block Loop CFG ===
Reducible CFG? Yes
Back Edge endif -> loop => Natural Loop = {loop, body, then, endif}
=== Irreducible Multi-Entry CFG ===
Reducible CFG? No
```

---

## 五、全局优化实战：循环不变代码外提（LICM）

编译器辛辛苦苦算出支配树、找出回边和自然循环，究竟是为了干什么？最经典的杀手级应用之一就是**循环不变代码外提（Loop-Invariant Code Motion，简称 LICM）**：把循环里**每次迭代算出完全相同结果**的代码，搬到循环外面去只算一次！

### 5.1 Preheader（前置头块）：为循环修一个“唯一门厅”

假设我们想把循环里的 `t = a * b` 搬到循环外面，但一个自然循环的 Header 可能有**多条来自外部的进入边**（例如前面方案二里的 `A -> B` 和 `C -> B`），难道把 `t = a * b` 复制好几份塞进每个前驱里吗？

更优雅的做法是：在 Header 之前专门新建一个只有唯一出口指向 Header 的空基本块——**前置头块（Preheader）**，把所有原本从循环外部连向 Header 的边，统统改接到 Preheader 上：

```graphviz
digraph PreheaderInsert {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_before {
    label="插入前: 多个外部前驱直接指入 Header";
    style="rounded,dashed"; color="#64748b"; fillcolor="#f8fafc";
    p1 [label="外部块 A"]; p2 [label="外部块 C"]; h1 [label="Header", fillcolor="#dcfce7", color="#16a34a"]; b1 [label="Body", fillcolor="#dcfce7"];
    p1 -> h1; p2 -> h1; h1 -> b1; b1 -> h1 [color="#dc2626"];
  }

  subgraph cluster_after {
    label="插入后: 唯一的 Preheader 承接外提代码";
    style="rounded,dashed"; color="#16a34a"; fillcolor="#f0fdf4";
    p3 [label="外部块 A"]; p4 [label="外部块 C"];
    pre [label="Preheader (门厅)\nt = a * b (只算一次!)", fillcolor="#fef3c7", color="#d97706", penwidth=2.0];
    h2 [label="Header", fillcolor="#dcfce7", color="#16a34a"];
    b2 [label="Body (直接使用 t)", fillcolor="#dcfce7"];
    p3 -> pre; p4 -> pre; pre -> h2 [color="#d97706", penwidth=1.8]; h2 -> b2; b2 -> h2 [color="#dc2626"];
  }
}
```

### 5.2 两步走算法：识别“循环不变” vs 检查“安全外提”

**千万记住：一条指令“是循环不变的”，并不等于“可以安全搬出循环”！**

#### 第一步：迭代标记循环不变指令

依赖于前面学过的**到达定义（Reaching Definitions）**分析，重复扫描循环内指令直至不再新增标记：
如果指令 `I` 满足：

1. `I` 是**纯计算（Pure Operation）**，没有内存写入、IO 等副作用；
2. `I` 的**每一个操作数**都满足下列条件之一：
   - 是编译期常量；
   - 它在循环内**所有可能的到达定义**全都来自循环外部；
   - 或者它在循环内的到达定义只有唯一一条，且那条指令已经被标记为“循环不变”。

则把 `I` 也标记为“循环不变”。

#### 第二步：四条生死攸关的“安全移动条件”

即使 `I: dest = ...` 被标记为循环不变，外提之前仍必须通过四重安全安检：

1. **条件 1：定义必须支配所有使用（Dominates All Uses）**
   外提后 `dest` 在 Preheader 里执行；如果在循环里某个地方读取 `dest`，而原本 `I` 并不支配那个读取位置（比如 `I` 藏在循环内的一个 `if` 分支里），那么原程序没走那个 `if` 时可能读的是旧值，强行外提就会读错！
2. **条件 2：循环内没有对 `dest` 的其他定义**
   如果循环里另一条分支也在改写同一个变量 `dest`（在非 SSA IR 中常见；SSA 中天然满足单定义），外提会破坏后续迭代的覆盖顺序。
3. **条件 3：定义必须支配所有循环出口（或满足放宽条件）**
   想想 `while (cond)` 循环可能一次都不执行（0 次迭代）！如果 `I` 在循环体内部（不支配 Header 的退出边），原程序执行 0 次时 `I` 根本没执行过，强行外提就相当于“循环 0 次时也多算了一次”。
   - **放宽条件**：如果目标变量 `dest` 在**循环退出后已经死掉（Dead，不再被后续代码读取）**，且指令**绝不会抛出异常**，那么提前多算一次结果反正没人看，也可以安全外提！
4. **条件 4：绝不能投机执行可能抛出异常的指令**
   这就引出了下面这个至关重要的概念：**投机优化（Speculative Optimization）**。

```graphviz
digraph LICMSafety {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Pre [label="Preheader\n✅ t_safe = a * b (纯运算+支配出口/或dead)\n❌ 禁止放 div(a, zero)!", fillcolor="#fef3c7", color="#d97706", penwidth=2.0];
  Hdr [label="Header\nif (n > 0) 才进 Body", fillcolor="#dcfce7", color="#16a34a"];
  Body [label="Body\nt_risky = a / n  (n==0 时原程序不会除零!)\n不可投机外提!", fillcolor="#fee2e2", color="#dc2626"];
  Exit [label="Exit", fillcolor="#f8fafc", color="#64748b"];

  Pre -> Hdr;
  Hdr -> Body [label=" n > 0", color="#16a34a"];
  Hdr -> Exit [label=" n == 0 (直接退出)", color="#64748b"];
  Body -> Hdr [color="#16a34a"];
}
```

### 5.3 什么是投机优化（Speculative Optimization）？

**投机优化**就是编译器先“赌一把”：假设循环大概率会执行很多次，于是提前在循环外把计算做掉——如果循环真的执行 1000 次，赚翻了；如果循环执行 0 次，也只是白算了一次。

但赌博有一条铁律：**赢了赚性能，输了绝不能崩溃（不能引入原程序不会发生的异常或未定义行为）！**

| 操作类别          | 示例指令                                                  | 循环 0 次时提前执行是否有异常风险？                                     | 能否在未知循环次数时投机外提？                        |
| :---------------- | :-------------------------------------------------------- | :---------------------------------------------------------------------- | :---------------------------------------------------- |
| **安全算术/逻辑** | `add`, `sub`, `mul`, `and`, `or`, `cmp`                   | 无硬件异常风险（注：有符号整数溢出在 C/C++ UB 语义下需注意 `nsw` 标志） | **通常安全**（结合 dead 或支配出口）                  |
| **高危异常操作**  | `div`, `mod`（可能除零）、`load`（可能空指针/越界段错误） | **有！**（比如 `if (n > 0)` 保护了 `a / n`，外提会直接除零崩溃！）      | **严禁投机外提！**（除非证明必然执行且永不越界/除零） |

### 5.4 动手实战 #5：独立可运行的 C++17 简化版 LICM 与投机异常拦截

下面这段独立程序模拟了一个带 `preheader -> header -> body -> header`（`header -> exit`）的循环：验证安全的 `t_safe = mul(a, b)` 会被精准外提至 `preheader`，而高危的 `t_risky = div(a, zero)` 与不支配退出块的 `res` 均被安全拦截：

```cpp
// 文件名: 5_licm_demo.cpp
// 编译运行: g++ -std=c++17 -O2 -Wall -Wextra 5_licm_demo.cpp -o 5_licm_demo && ./5_licm_demo
#include <algorithm>
#include <iostream>
#include <iterator>
#include <set>
#include <string>
#include <vector>

struct Instruction {
  int id;
  std::string op;  // "const", "add", "sub", "mul", "div", "mod", "load"
  std::vector<std::string> args;
  std::string dest;
  int block;
};

struct LICMProgram {
  int numBlocks = 4;  // 0:preheader, 1:header, 2:body, 3:exit
  std::vector<std::string> names{"preheader", "header", "body", "exit"};
  std::vector<std::vector<int>> succs{{1}, {2, 3}, {1}, {}};
  std::vector<std::vector<int>> preds{{}, {0, 2}, {1}, {1}};
  std::set<int> loopBlocks{1, 2};
  int preheader = 0;

  std::vector<Instruction> insts;
  std::vector<std::vector<int>> blockInsts = std::vector<std::vector<int>>(4);
  std::vector<std::set<int>> dom;

  LICMProgram() {
    std::set<int> all{0, 1, 2, 3};
    dom.assign(4, all);
    dom[0] = {0};
    bool changed = true;
    while (changed) {
      changed = false;
      for (int v = 1; v < numBlocks; ++v) {
        std::set<int> inter = dom[preds[v][0]];
        for (size_t i = 1; i < preds[v].size(); ++i) {
          std::set<int> tmp;
          std::set_intersection(inter.begin(), inter.end(),
                                dom[preds[v][i]].begin(),
                                dom[preds[v][i]].end(),
                                std::inserter(tmp, tmp.begin()));
          inter = std::move(tmp);
        }
        inter.insert(v);
        if (inter != dom[v]) {
          dom[v] = std::move(inter);
          changed = true;
        }
      }
    }
  }

  void addInst(std::string op, std::vector<std::string> args, std::string dest,
               int block) {
    int id = static_cast<int>(insts.size());
    insts.push_back({id, std::move(op), std::move(args), std::move(dest), block});
    blockInsts[block].push_back(id);
  }

  bool isPure(const std::string& op) const {
    return op == "const" || op == "add" || op == "sub" || op == "mul";
  }

  bool mayThrow(const std::string& op) const {
    return op == "div" || op == "mod" || op == "load";
  }

  bool isInvariant(int id, const std::set<int>& inv) const {
    const auto& inst = insts[id];
    if (!loopBlocks.count(inst.block)) return false;
    if (!isPure(inst.op) && !mayThrow(inst.op)) return false;
    for (const auto& arg : inst.args) {
      bool ok = false;
      for (const auto& def : insts) {
        if (def.dest == arg) {
          if (!loopBlocks.count(def.block) || inv.count(def.id)) {
            ok = true;
          } else {
            return false;
          }
        }
      }
      if (!ok) return false;
    }
    return true;
  }

  bool isSafeToHoist(int id) const {
    const auto& inst = insts[id];
    if (mayThrow(inst.op)) return false;  // 禁止投机异常 (如 div / load)

    for (const auto& other : insts) {
      if (other.id != id && other.dest == inst.dest &&
          loopBlocks.count(other.block)) {
        return false;  // 循环内有同名多定义
      }
    }
    for (const auto& user : insts) {
      if (!loopBlocks.count(user.block)) continue;
      for (const auto& arg : user.args) {
        if (arg == inst.dest && !dom[user.block].count(inst.block)) {
          return false;  // 未支配所有使用
        }
      }
    }
    for (int b : loopBlocks) {
      for (int s : succs[b]) {
        if (!loopBlocks.count(s) && !dom[b].count(inst.block)) {
          return false;  // 未支配循环出口 (保守检查)
        }
      }
    }
    return true;
  }

  void runLICM() {
    std::set<int> inv;
    bool changed = true;
    while (changed) {
      changed = false;
      for (const auto& inst : insts) {
        if (!inv.count(inst.id) && isInvariant(inst.id, inv)) {
          inv.insert(inst.id);
          changed = true;
        }
      }
    }
    for (int id : inv) {
      if (isSafeToHoist(id)) {
        auto& vec = blockInsts[insts[id].block];
        vec.erase(std::remove(vec.begin(), vec.end(), id), vec.end());
        insts[id].block = preheader;
        blockInsts[preheader].push_back(id);
      }
    }
  }
};

int main() {
  LICMProgram prog;
  prog.addInst("const", {}, "a", 0);
  prog.addInst("const", {}, "b", 0);
  prog.addInst("const", {}, "zero", 0);
  prog.addInst("mul", {"a", "b"}, "t_safe", 1);      // header: 安全外提
  prog.addInst("div", {"a", "zero"}, "t_risky", 2);  // body: 可能除零, 禁止外提
  prog.addInst("add", {"t_safe", "a"}, "res", 2);    // body: 未支配退出块, 保守保留

  prog.runLICM();
  for (int b = 0; b < prog.numBlocks; ++b) {
    std::cout << "Block " << prog.names[b] << ":\n";
    for (int id : prog.blockInsts[b]) {
      const auto& inst = prog.insts[id];
      std::cout << "  " << inst.dest << " = " << inst.op << "(";
      for (size_t i = 0; i < inst.args.size(); ++i) {
        if (i) std::cout << ", ";
        std::cout << inst.args[i];
      }
      std::cout << ")\n";
    }
  }
  return 0;
}
```

实测输出：

```text
Block preheader:
  a = const()
  b = const()
  zero = const()
  t_safe = mul(a, b)
Block header:
Block body:
  t_risky = div(a, zero)
  res = add(t_safe, a)
Block exit:
```

---

## 六、现代编译器工程桥梁：LLVM / MLIR 与 AI NPU 实战陷阱

学完这些传统图论概念，它们在今天的 **LLVM / MLIR** 以及 **AI 加速器（GPU/NPU）编译器** 工程中到底长什么样？

### 6.1 为什么 MLIR 规定 SSA Value 不能随意跨 Block 使用？

看下面这段故意写错的 MLIR 代码：

```mlir
func.func @bad_example(%cond: i1) -> i32 {
    cf.cond_br %cond, ^bb1, ^bb2
^bb1:
    %x = arith.constant 20 : i32
    cf.br ^bb3
^bb2:
    cf.br ^bb3          // 走这条路根本没定义 %x !
^bb3:
    return %x : i32     // 编译校验报错: operand does not dominate this use!
}
```

MLIR 的 Verifier 会直接拒绝这段 IR，报错信息就是：`operand #0 does not dominate this use`！因为存在路径 `entry -> ^bb2 -> ^bb3` 绕过了 `%x` 的定义，`^bb1` **不支配** `^bb3`。

正确的写法正是利用我们在第 2.2 节学过的**支配边界**知识：在支配边界 `^bb3` 处使用 **MLIR Block Argument**（等价于 LLVM IR 的 `phi` 节点），由两条入边各自把值传进去：

```mlir
func.func @good_example(%cond: i1) -> i32 {
    cf.cond_br %cond, ^bb1, ^bb2
^bb1:
    %x = arith.constant 20 : i32
    cf.br ^bb3(%x : i32)
^bb2:
    %y = arith.constant 30 : i32
    cf.br ^bb3(%y : i32)
^bb3(%result: i32):     // 支配边界上的 Block Argument 取代了 phi 节点
    return %result : i32
}
```

| 经典 LLVM IR 概念         | MLIR 中的对应物                                                               |
| :------------------------ | :---------------------------------------------------------------------------- |
| `phi` 指令                | **Block Argument**（基本块参数，如 `^bb3(%result: i32)`）                     |
| `phi` 的 incoming value   | 分支跳转操作数（如 `cf.br ^bb3(%x : i32)`）                                   |
| `mlir::DominanceInfo`     | MLIR 内置支配树查询接口（`domInfo.dominates(opA, opB)`、`properlyDominates`） |
| `mlir::PostDominanceInfo` | MLIR 内置后支配树查询接口（`postDomInfo.postDominates(opA, opB)`）            |

在 C++ Pass 里调用它们只需三行代码：

```cpp
mlir::DominanceInfo domInfo(funcOp);
bool ok = domInfo.dominates(opA, opB);          // 普通支配
bool strictOk = domInfo.properlyDominates(opA, opB); // 严格支配

mlir::PostDominanceInfo postDomInfo(funcOp);
bool postOk = postDomInfo.postDominates(opA, opB);   // 后支配
```

### 6.2 AI / NPU 编译器实战陷阱：控制流支配 $\neq$ 硬件任务完成！

如果你正在开发**可重构数据流 NPU / 异步加速器编译器**（涉及 `DMA` 搬运引擎、`SCORE/TCORE` 计算核、`SMEM` 片上共享内存与同步事件），千万要警惕一个致命误区：

```text
Block A: npu.dma_start(%dram -> %smem)    // 发射异步 DMA 请求后立刻返回
    │
    ▼  (A 支配 B!)
Block B: npu.tcore_matmul(%smem)          // 立即读取 %smem 做矩阵乘
```

在这个图里，`Block A` **100% 支配** `Block B`！但这仅仅证明“**CPU/控制核发射 `tcore_matmul` 指令之前，一定已经发射过 `dma_start` 指令**”。它**绝对不能证明**：

1. 异步 `DMA` 搬运在硬件上已经执行完毕；
2. 片上 `SMEM` 里的数据已经刷入可见（Memory Visibility）；
3. 硬件事件/信号量已经完成同步。

因此，在异步硬件编译器 Pass 里做代码移动（比如 LICM 或指令调度）时，必须把 **CFG 支配分析** 与 **内存效应（Memory Effects）+ 异步事件依赖（Event/Barrier Dependency）+ 硬件资源冲突** 联合起来判断，缺一不可！

```mermaid
flowchart TD
    Root["控制流分析与优化工程落地图谱"] --> D1["支配系 (Forward)<br/>Entry 出发: Dom / sdom / idom / DomTree"]
    Root --> D2["后支配系 (Backward)<br/>Exit 逆推: PDom / Post-DomTree / 控制依赖"]
    D1 --> F1["支配边界 DF<br/>SSA Phi / MLIR Block Argument"]
    D1 --> F2["RPO + 可规约 CFG<br/>O(1) 轮求解 + 自然循环提取"]
    F2 --> F3["LICM 循环外提<br/>Preheader + 不变指令 + 4项安检 + 投机边界"]
    D2 --> F4["代码下沉 / 激进 DCE / Buffer 释放"]
    F3 --> NPU["AI / NPU 异步编译器补充校验<br/>CFG 支配 + 内存效果 + Event/Barrier 同步"]
    F4 --> NPU

    style Root fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style D1 fill:#dcfce7,stroke:#16a34a
    style D2 fill:#f3e8ff,stroke:#9333ea
    style F3 fill:#fef3c7,stroke:#d97706
    style NPU fill:#fee2e2,stroke:#dc2626
```

---

## 七、六道核心概念自查题

先不翻看上文，在心里作答后点开解析检验掌握程度：

1. **从 `Entry` 到 `B` 有 100 条路径，其中 99 条都经过 `A`，只有 1 条绕过了 `A`，那么 `A` 是否支配 `B`？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：否。**
   支配属于全称量词条件（Must 关系），要求从入口到 `B` 的**每一条**路径都必须经过 `A`；哪怕只有 1 条路径绕过，`A` 就不支配 `B`。
   </details>

2. **某个基本块 `B` 的直接前驱只有 `P1` 和 `P2`，那么 `idom(B)` 一定等于 `P1` 或 `P2` 吗？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：不一定。**
   典型反例就是 `A -> {P1, P2} -> B` 的钻石图：`P1` 和 `P2` 可以互相绕过对方，因此都不支配 `B`，`idom(B)` 其实是更上游的 `A`。直接前驱是 CFG 边关系，直接支配是必经树父子关系。
   </details>

3. **求解支配集合时，为什么非入口块必须初始化为“全集”而不是“空集”？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：防止循环依赖下交集运算永久丢失真正的支配者。**
   在循环头 `H` 处，`dom[H] = {H} ∪ (dom[Entry] ∩ dom[Latch])`。如果 `dom[Latch]` 初始化为 `∅`，第一次交集就把入口支配者彻底吞掉，算法会在错误的假不动点停机。全集是交集 $\cap$ 的单位元。
   </details>

4. **在标准定义下，循环头 `H` 有可能出现在自己的支配边界 $\mathrm{DF}(H)$ 里吗？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：可能。**
   `H` 支配循环体 `L`，`L` 又有回边指向 `H`（所以 `L` 是 `H` 的前驱），同时 `H` **不严格支配**自己，完全满足 $\mathrm{DF}(H)$ 的定义。循环头正是放置 `i = φ(init, next)` 的地方。
   </details>

5. **为什么说 `{B, D, E}` 组成环且强连通，却仍然不是自然循环？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：因为缺乏唯一入口。**
   如果外部既有 `A -> B` 又有 `C -> D` 分别从不同节点进入该区域，它虽然是强连通分量（SCC），但不满足自然循环的“唯一入口 Header”要求，`B` 不支配 `E`，也无法直接插一个统一 Preheader 做安全代码外提。
   </details>

6. **在 MLIR NPU 编译器里，`DMA Start` 所在的块支配 `TCORE Compute` 所在的块，能否直接省掉硬件同步屏障？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：绝对不能。**
   软件控制流上的支配只保证“指令发射顺序上先经过了 `DMA Start`”，不代表异步硬件传输已经完成、也不代表片上内存数据已经可见。异步加速器优化必须联合依赖分析与同步事件校验。
   </details>

---

## 八、总结：带走这四条第一性原理直觉

把全篇庞大的术语浓缩成四句话，以后无论读 LLVM/MLIR 源码还是自己写优化 Pass，都只需顺着这四句话往下推：

1. **支配体系**：支配是**必经性**，直接支配 `idom` 是**最近的上级必经者**，支配边界 `DF` 是**必经性刚刚失效的边缘**（也是插入 $\phi$ / Block Argument 的准确地点），后支配则是**朝向出口的镜像**。
2. **求解与加速**：支配分析是 `Must` 型前向交集迭代，必须从**全集**出发才能越过循环依赖收敛到真解；在**可规约 CFG** 中忽略冗余回边后图退化为 DAG，**逆后序（RPO）**恰为其拓扑序，从而把外层迭代压成常数轮。
3. **循环结构**：自然循环不仅要**强连通**，更要**唯一入口**；在可规约 CFG 中，每个“目标支配源”的回边都能通过反向搜索精准圈出一个自然循环。
4. **代码外提（LICM）**：先插 `Preheader` 做门厅，再标不变指令，最后严守**支配使用、单定义、支配出口（或 dead）、禁止高危投机异常**四条铁律——碰到异步硬件，还得加上硬件同步保底。

---

## 参考资料

1. Cornell CS6120: Advanced Compilers 课程讲义（Lesson 7: Global Analysis & Optimization）
2. Cooper, Harvey, Kennedy (2001): _A Simple, Fast Dominance Algorithm_
3. Hecht & Ullman (1975): _A Simple Algorithm for Global Data Flow Analysis Problems_
4. Cooper & Torczon, _Engineering a Compiler_（《编译器设计》）第 9 章：数据流分析与循环优化
5. [MLIR Language Reference & DominanceInfo](https://mlir.llvm.org/docs/LangRef/)
