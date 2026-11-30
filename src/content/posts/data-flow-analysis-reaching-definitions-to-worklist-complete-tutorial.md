---
author: hqu-little-boy
pubDatetime: 2026-11-30T11:00:00Z
title: 编译器数据流分析完全指南：从可达定义、Worklist 算法到单调性与 C++17 通用求解器实战
featured: false
draft: false
tags:
  - 编译原理
  - 编译器优化
  - 数据流分析
  - 可达定义
  - SSA
  - C++
  - 教程
description: 面向初学者的编译器数据流分析系统教程（基于 Cornell CS6120 P5 与数据流可达定义深度剖析）。从局部优化的视野极限出发，手把手讲解 Definition/Use/Reach/Available/Kill 五大基础术语，结合 10 余张 Graphviz 与 Mermaid 可视化图表，深入拆解可达定义（Reaching Definitions）、通用数据流四步框架、Worklist 迭代求解算法、前向/后向分析与活跃变量、单调性与格论收敛保证、Meet-Over-All-Paths（MOP）解，以及它与 SSA、LLVM phi、MLIR Block Argument 和内存别名分析的内在联系。文末提供完整可编译运行的 C++17 通用求解器源码、实测输出与初学者自查题。
---

> **导读**：在上一篇[《编译器局部优化完全指南：从死代码消除（DCE）到局部值编号（LVN）》](/posts/local-optimization-dce-and-lvn-complete-tutorial/)中，我们把视线锁定在**单个基本块（Basic Block）**内部，靠线性扫描就能搞定死代码消除和公共子表达式消除。但真实程序里充满了 `if/else` 分支和 `while/for` 循环——**一旦跨出基本块，局部优化就“失明”了**。
>
> 为了让编译器在面对复杂控制流时依然能做出安全、精准的推理，我们需要一套贯穿整个函数控制流图的通用分析框架——**数据流分析（Data Flow Analysis）**。
>
> 本文将基于康奈尔大学经典课程 **CS6120（P5: Data Flow Analysis）**，并结合最符合直觉的**可达定义（Reaching Definitions）**入门视角，为你打通以下核心脉络：
>
> 1. **从问题出发**：当程序来到某条指令时，读取的变量值究竟可能是哪一条赋值指令产生的？为什么分支和循环会让这件事变复杂？
> 2. **通用四步框架与 Worklist 算法**：为什么无论是“可达定义”、“活跃变量”还是“常量传播”，都可以套进同一套 `域 + 方向 + 传输函数 + 合并函数` 配方里，用同一个 Worklist（工作表）循环求解？
> 3. **数学收敛保证与现代 IR 桥梁**：为什么循环不会让编译器陷入死循环（单调性与有限格）？为什么它算出的结果等价于理论上的全路径合并解（MOP）？现代编译器采用 **SSA（静态单赋值，如 LLVM IR / MLIR）** 后，数据流分析还用得着吗？
>
> 全文对**每一个首次出现的专业术语**都给出了通俗解释，配备 **10 张 Graphviz 与 Mermaid 可视化图表**、**完整可编译运行的 C++17 代码与实测输出**，以及 **5 道自查题**，帮助你从零彻底吃透数据流分析。

---

## 目录（Table of contents）

---

## 零、初学者前置核心名词速查表

在正式开始之前，先花 1 分钟浏览下面这张“行军词典”。正文中第一次出现这些概念时，我们还会结合具体代码和图解再细致展开：

| 术语 / 缩写 | 英文全称 | 通俗解释 |
| :--- | :--- | :--- |
| **基本块（BB）** | Basic Block | 一段**单入口、单出口、顺序执行**的代码块，中间没有任何跳转或分支。 |
| **控制流图（CFG）** | Control Flow Graph | 把基本块当成“节点”、把 `if/else`/循环跳转当成“有向箭头”画出来的程序执行路线图。 |
| **前驱 / 后继** | Predecessor / Successor | 在 CFG 中，指向当前基本块的上游块叫**前驱**；当前基本块直接跳向的下游块叫**后继**。 |
| **定义（Def）** | Definition | 任何**向变量写入新值**的指令（如 `a = 10`）。注意不是 C++ 里“声明 vs 定义”的语法概念。 |
| **使用（Use）** | Use | 指令**读取**某个变量的值作为参数（如 `print(a)` 或 `b = a + 1` 中的 `a`）。 |
| **可达定义（RD）** | Reaching Definitions | 顺着 CFG 的某条路径能一路走过来、且中途**没有被覆盖**的旧赋值指令。 |
| **Kill 与 Gen** | Kill & Generate | 新赋值覆盖掉同一变量的旧定义叫 **Kill（杀死）**；产生的新定义叫 **Gen（产生）**。 |
| **May / Must 分析** | May / Must Analysis | **May（可能）**：只要**存在一条**路径成立就算成立（用并集 $\cup$）；**Must（必然）**：必须**所有**路径都成立才算成立（用交集 $\cap$）。 |
| **IN[B] 与 OUT[B]** | Entry / Exit Dataflow Sets | 分别表示信息在“进入基本块 `B` 之前”和“离开基本块 `B` 之后”的状态集合。 |
| **传输函数 / 合并函数** | Transfer / Merge Function | **传输函数**计算信息如何穿过一个基本块（`IN -> OUT`）；**合并函数**处理多条路径汇合时信息怎么合并。 |
| **回边与不动点** | Back Edge & Fixed Point | 循环末尾跳回循环头部的箭头叫**回边**；反复迭代直到所有集合都不再变化，就叫达到**不动点**。 |
| **Worklist 算法** | Worklist Algorithm | 只把“状态发生变化的块”的后继（或前驱）放进待办队列里重算的高效求解算法。 |
| **前向 / 后向分析** | Forward / Backward Analysis | **前向**信息从入口流向出口（问“值从哪来”）；**后向**信息从出口逆流向入口（问“值将来还用不用”）。 |
| **活跃变量（LV）** | Live Variables | 某程序点上的变量值在**未来**还有可能被读取（且读取前没被重写），该变量就是活跃的。 |
| **单调性与格** | Monotonicity & Lattice | 保证每次迭代只朝一个方向推进（只增不减或只减不增），从而在有限步内必然停机的数学性质。 |
| **SSA** | Static Single Assignment | **静态单赋值**形式（如 LLVM IR / MLIR），规定每个变量名在静态代码中只能被赋值一次。 |

下面是全文的知识结构全景图：

```mermaid
flowchart TD
    Root["P5: 数据流分析完全指南"] --> S1["一、为什么需要全局分析？<br/>局部视野极限与 CFG 全局视角"]
    Root --> S2["二、核心术语与直观概念<br/>Def / Use / Reach / Available / Kill"]
    Root --> S3["三、可达定义分析 (RD)<br/>分支 May Analysis | 循环回边与不动点"]
    Root --> S4["四、通用数据流框架<br/>四步配方 + IN/OUT 方程视角"]
    Root --> S5["五、统一求解引擎<br/>Worklist 工作表算法与三大性质"]
    Root --> S6["六、方向反转：后向分析<br/>前向 vs 后向 | 活跃变量分析 (LV)"]
    Root --> S7["七、数学基石<br/>偏序与格 | 单调性收敛 | MOP 解"]
    Root --> S8["八、经典家族横向扩展<br/>可用表达式 | 常量传播 | 区间分析"]
    Root --> S9["九、现代编译器桥梁<br/>Def-Use 链 | SSA / LLVM / MLIR | 内存别名"]
    Root --> S10["十、C++17 工程实战<br/>可达定义 | 活跃变量 | 通用 Worklist 模板"]

    S1 --> S2 --> S3 --> S4 --> S5 --> S6 --> S7 --> S8 --> S9 --> S10

    style Root fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style S3 fill:#f0fdf4,stroke:#16a34a
    style S4 fill:#fefce8,stroke:#ca8a04
    style S5 fill:#fff7ed,stroke:#ea580c
    style S6 fill:#f3e8ff,stroke:#9333ea
    style S7 fill:#ecfeff,stroke:#0891b2
    style S9 fill:#fdf2f8,stroke:#db2777
    style S10 fill:#fef2f2,stroke:#dc2626
```

---

## 一、为什么需要全局分析？局部优化的视野极限

### 1.1 “只看眼前”的局限性

局部优化（比如**局部值编号 LVN** 和**局部死代码消除 Local DCE**）虽然简单高效，但它们有一个硬伤：**视野被锁死在单个基本块（Basic Block）里面**。

- *名词解释*：**基本块（Basic Block）** 是一段“直线执行、绝不拐弯”的指令序列——程序只能从第 1 条指令进入，顺序执行到最后 1 条指令才能跳走，中间既不能中途跳出，也不能从外面半路跳进来。

然而，编译器中绝大多数真正有价值的优化问题都需要**全局分析（Global Analysis）**。

> [!NOTE] 编译原理里的“全局”是什么意思？
> 初学者很容易误以为“全局”是指跨文件、跨整个程序。其实在编译原理术语中，**全局（Global）指的是“整个函数内部”**——即同时考虑一个函数里所有基本块以及它们之间构成的控制流关系（**控制流图 CFG**）；而真正跨多个函数的才叫**过程间分析（Inter-procedural Analysis）**。

来看下面这段再普通不过的带 `if/else` 分支的代码：

```cpp
// 假设 cond 是函数参数（编译期未知 true/false）
a = 1; b = 2;              // 基本块 B1
if (cond) {
    a = 3; c = a;          // 基本块 left
} else {
    b = 4; c = b;          // 基本块 right
}
d = a - b;                 // 基本块 end
print(c, d);
```

如果我们想做**常量传播（Constant Propagation，即把编译期能确定为常数的变量直接替换成常数）**，试着站在最后一个基本块 `end` 的角度问自己两个问题：
1. 计算 `d = a - b` 时，变量 `a` 和 `b` 能不能直接替换成某个常数？
2. `print(c, d)` 里的 `c`，它到底是 `3` 还是 `4`？

**仅盯着 `end` 这一块代码，你根本无法回答！** 因为 `end` 的入口之前有两条路线（`left` 和 `right`）汇合在一起：
- 走左边路线：`a` 被改成了 `3`，`b` 保持 `2`，`c` 拿到了 `3`；
- 走右边路线：`a` 保持 `1`，`b` 被改成了 `4`，`c` 拿到了 `4`。

于是到达 `end` 时，`a` 可能是 `1` 也可能是 `3`，`b` 可能是 `2` 也可能是 `4`，`c` 可能是 `3` 也可能是 `4`——全都不确定！

下面这张 **Graphviz 控制流图（CFG, Control Flow Graph）** 直观展示了为什么必须追踪整张图：

```graphviz
digraph GlobalVsLocal {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  B1 [label="基本块 B1 (入口块)\na1: a = 1\nb1: b = 2\nbr cond, left, right", fillcolor="#eff6ff", color="#2563eb"];
  left [label="基本块 left (true 分支)\na2: a = 3\nc1: c = a", fillcolor="#dcfce7", color="#16a34a"];
  right [label="基本块 right (false 分支)\nb2: b = 4\nc2: c = b", fillcolor="#fefce8", color="#ca8a04"];
  end [label="基本块 end (汇合块)\nd1: d = a - b\nprint(c, d)\n❓ 仅看本块无法得知 a,b,c 来自哪", fillcolor="#fee2e2", color="#dc2626"];

  B1 -> left [label=" cond == true", color="#16a34a"];
  B1 -> right [label=" cond == false", color="#ca8a04"];
  left -> end [label=" 携带 a2, b1, c1", color="#16a34a"];
  right -> end [label=" 携带 a1, b2, c2", color="#ca8a04"];
}
```

### 1.2 核心问题：值的来源究竟是谁？

把刚才的困惑提炼一下，其实编译器在问一个极其朴素的基本问题：

> **当程序执行到某条指令、需要读取一个变量时，这个变量当前的值究竟可能是哪一条（或哪几条）赋值指令产生的？**

为了在“包含分支和循环的整张控制流图”上系统性地回答这类问题，编译器科学家发明了一套通用框架——**数据流分析（Data Flow Analysis）**。而回答“值的来源是谁”的那个最经典实例，就叫**到达定义 / 可达定义分析（Reaching Definitions）**。

---

## 二、读懂数据流分析的五大基础术语

不要一上来就背数学公式。先把数据流分析中最核心的 5 个名词用大白话彻底对齐——你会发现，很多初学者卡壳，往往只是因为把“数据流里的词”和“C++ 语法里的词”混为一谈。

### 2.1 Definition（定义）

> [!IMPORTANT] 避坑提示：此“定义”非彼“定义”
> 在 C/C++ 语法里，我们常说“变量声明（`extern int a;`）vs 变量定义（`int a;`）”。
> 但在**数据流分析**中，**Definition（定义）指的是：任何向某个变量写入新值的指令**！

看下面这 3 行代码：

```cpp
int a = 10;  // a 的定义 d1
a = 20;      // a 的定义 d2
a = a + 1;   // a 的定义 d3
```

虽然从头到尾只有一个变量名 `a`，但在编译器眼里，这里存在 **3 个彼此独立的 Definition**：`d1`、`d2`、`d3`。
也就是说，**可达定义分析跟踪的对象不是笼统的“变量名”，而是每一次具体的“赋值指令编号”**。

### 2.2 Use（使用）

一条指令**读取**了某个变量的值作为操作数（参数），就叫对该变量的一次 **Use（使用）**。

例如对于指令 `a = b + c;`：
- 它**读取**了 `b` 和 `c` $\implies$ 是对 `b` 和 `c` 的 **Use**；
- 它**写入**了 `a` $\implies$ 是对 `a` 的 **Definition**。

**特别注意**：同一条指令完全可以**既 Use 又 Define 同一个变量**！比如：

```cpp
a = a + 1;
```

执行顺序一定是“先读取右边旧的 `a`（Use），做完加法，再写入左边新的 `a`（Definition）”。因此分析时必须遵循：**先看右侧的 Use 用到了哪些到达的旧定义，再由左侧产生新定义**。

### 2.3 Reach（可达）

假设程序里有两条指令：
- `d`: `a = 10;`（对 `a` 的一次定义）
- `u`: `b = a + 1;`（对 `a` 的一次使用）

如果满足下面两个条件，我们就说 **定义 `d` 可以到达（Reach）指令 `u`**：
1. 在控制流图（CFG）中，**存在至少一条**从 `d` 出发能走到 `u` 的执行路径；
2. 沿着这条路径，**没有**其他指令对变量 `a` 重新赋值（即 `d` 产生的值一直“活”到了 `u`，没被半路覆盖）。

> [!TIP] 关键词：“存在至少一条”，而不是“所有路径”
> 这意味着“可达性”问的是**有没有这种可能性**，只要有一条路径通了就算“可达”。这种宁可多保留可能性的分析，在编译原理中称为 **May Analysis（可能性分析）**；与之相对的“必须所有路径都满足”的分析叫 **Must Analysis（必然性分析）**（后面学到“可用表达式”时会见到）。

### 2.4 Available Definition（可用定义 / 当前可达的定义）

走到程序的某个位置 $P$ 时，所有**依然有可能是该变量最近一次赋值**（也就是一路顺着路径流到 $P$ 还没有被覆盖掉）的那些定义，统称为程序点 $P$ 的 **Available Definitions（可用定义 / 当前可达定义集合）**。

例如顺序执行：
```cpp
d1: a = 10;
d2: b = 20;
d3: a = 30;
// --- 程序点 P ---
```
到了程序点 $P$ 时，`d1` 的值已经被 `d3` 覆盖掉了，所以 $P$ 处的当前可达定义集合是：

$$RD(P) = \{d_2, d_3\}$$

> [!WARNING] 千万别把两个 “Available” 搞混！
> 这里课程术语把“到达某点且未失效的定义”称作 **Available Definition（可用定义）**；但在后面第 8 节，还有一种独立的数据流分析叫 **Available Expressions（可用表达式分析）**。前者针对“赋值定义”（用并集 $\cup$），后者针对“重复表达式”（用交集 $\cap$），名字很像但分析对象和合并规则完全不同！

### 2.5 Kill（杀死）与 Gen（产生）

**Kill（杀死）** 的意思非常形象：**对某变量的新赋值，会把“同一变量”之前的旧定义全都覆盖杀死，让它们无法继续往下传播**。

同时，这条新指令自己会产生一个新的可达定义，这个动作叫 **Gen（Generate，产生）**。

看一个最直白的顺序代码例子：

```cpp
d1: a = 10;
d2: b = 20;
d3: a = 30;
u1: c = a + b;
```

- `d3` 写的是变量 `a`，所以 `d3` 会 **Kill** 掉同样写 `a` 的 `d1`；
- 但 `d3` **不会** Kill 掉 `d2`，因为 `d2` 写的是变量 `b`！**一条定义只能杀死“同一个变量”的其他定义**，不同变量之间井水不犯河水。

下面用一张 **Graphviz** 图把“指令内部的 Use/Def 拆解”和“顺序执行中的 Reach/Kill 流动”合在一起看个透彻：

```graphviz
digraph DefUseKill {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_flow {
    label="1. 顺序流中的 Reach (可达) 与 Kill (杀死)";
    style="filled,rounded";
    color="#64748b";
    fillcolor="#f8fafc";

    d1 [label="d1: a = 10\n(生成 d1)", fillcolor="#f1f5f9", color="#94a3b8"];
    d2 [label="d2: b = 20\n(当前集合: {d1, d2})", fillcolor="#dcfce7", color="#16a34a"];
    d3 [label="d3: a = 30\nKILL d1 / GEN d3\n(当前集合: {d2, d3})", fillcolor="#dcfce7", color="#16a34a"];
    u1 [label="u1: c = a + b\n实际到达 u1 的定义: {d2, d3}", fillcolor="#eff6ff", color="#2563eb"];

    d1 -> d2 [color="#64748b"];
    d2 -> d3 [color="#64748b"];
    d3 -> u1 [color="#64748b"];

    d1 -> d3 [label=" ❌ d1 被 d3 覆盖 (Kill)", style=dashed, color="#dc2626", fontcolor="#dc2626"];
    d2 -> u1 [label=" ✔ b 的值来自 d2 (Reach)", color="#16a34a", fontcolor="#16a34a", constraint=false];
    d3 -> u1 [label=" ✔ a 的值来自 d3 (Reach)", color="#16a34a", fontcolor="#16a34a"];
  }

  subgraph cluster_single {
    label="2. 单条指令 (a = b + c) 内部的 Use 与 Def 拆解";
    style="filled,rounded";
    color="#2563eb";
    fillcolor="#eff6ff";

    rb [label="读取 b (Use)", fillcolor="#dbeafe", color="#2563eb"];
    rc [label="读取 c (Use)", fillcolor="#dbeafe", color="#2563eb"];
    op [label="加法运算 (+)", fillcolor="#f1f5f9", color="#64748b"];
    wa [label="写入 a (Definition)", fillcolor="#dcfce7", color="#16a34a"];

    rb -> op;
    rc -> op;
    op -> wa;
  }
}
```

---

## 三、核心案例深潜：可达定义分析（Reaching Definitions）

理解了五个基础词，现在我们把复杂度升级到**真实程序**：如果代码里出现了 **条件分支（if/else）** 和 **循环（while/for）**，编译器就没法在编译期知道程序到底会走哪条路，这才是可达定义分析大显身手的舞台。

### 3.1 形式化定义

在编译原理中，**到达定义问题（Reaching Definitions）** 的严格表述如下：

- **可达条件**：定义 $d$（一条写入变量 $v$ 的指令）**到达**指令 $u$，当且仅当：
  1. 在 CFG 中**存在**（$\exists$）一条从 $d$ 到 $u$ 的路径；
  2. 沿该路径不存在对变量 $v$ 的其他赋值（即 $d$ 未被 Kill）。
- **分析目标**：对于程序中的每一对（定义，使用）或每个基本块的边界，算出“哪些定义能到达该点”。

### 3.2 分支场景对比：编译期视角 vs 运行期视角

看两个极具启发性的 `if` 对比案例。

**场景 A（双分支都重写 `a`）**：
```cpp
int a = 10;        // d1
if (condition) {
    a = 20;        // d2
} else {
    a = 30;        // d3
}
int b = a + 1;     // u1
```
在这里，不管 `condition` 是 `true` 还是 `false`，两条路都各自对 `a` 重新赋值了，所以 `d1` 在两边都被 Kill 掉了！到达 `u1` 的定义集合是 $\{d_2, d_3\}$。

**场景 B（只有 `if` 分支重写 `a`，没有 `else`）**：
```cpp
int a = 10;        // d1
if (condition) {
    a = 20;        // d2
}
int b = a + 1;     // u1
```
在**真实运行时**，如果 `condition` 为 `true`，`a` 实际只来自 `d2`（`b = 21`）；如果为 `false`，`a` 实际只来自 `d1`（`b = 11`）。
但**编译器在编译时**不知道 `condition` 的真假！因为沿着 `false` 那条“绕过 `if`”的路径，`d1` 没有被 Kill，所以编译器必须同时保留 `d1` 和 `d2`，得出到达 `u1` 的定义集合是 $\{d_1, d_2\}$！

> [!IMPORTANT] 记住这个核心区别
> **运行时**，一个变量在某一时刻只有**唯一一个**真实的值；
> **编译时**，编译器必须覆盖所有可能的执行路线，所以一个变量可以有**多个可能的定义来源**。

下面这张 **Graphviz** 图把场景 A 和场景 B 放在一起对比，一眼就能看清 `May Analysis` 的逻辑：

```graphviz
digraph BranchMayAnalysis {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_A {
    label="场景 A：双分支均重写 a (d1 被全覆盖)";
    style="filled,rounded";
    color="#64748b";
    fillcolor="#f8fafc";

    A_d1 [label="d1: a = 10", fillcolor="#f1f5f9", color="#64748b"];
    A_cond [label="condition?", shape=diamond, fillcolor="#fefce8", color="#ca8a04"];
    A_d2 [label="d2: a = 20\n(KILL d1)", fillcolor="#dbeafe", color="#2563eb"];
    A_d3 [label="d3: a = 30\n(KILL d1)", fillcolor="#fef3c7", color="#d97706"];
    A_u1 [label="u1: b = a + 1\n到达定义 = {d2, d3}", fillcolor="#dcfce7", color="#16a34a"];

    A_d1 -> A_cond;
    A_cond -> A_d2 [label=" true"];
    A_cond -> A_d3 [label=" false"];
    A_d2 -> A_u1 [color="#2563eb"];
    A_d3 -> A_u1 [color="#d97706"];
  }

  subgraph cluster_B {
    label="场景 B：仅 true 分支重写 a (false 路径保留 d1)";
    style="filled,rounded";
    color="#2563eb";
    fillcolor="#eff6ff";

    B_d1 [label="d1: a = 10", fillcolor="#dbeafe", color="#2563eb"];
    B_cond [label="condition?", shape=diamond, fillcolor="#fefce8", color="#ca8a04"];
    B_d2 [label="d2: a = 20\n(KILL d1, 传播 d2)", fillcolor="#dcfce7", color="#16a34a"];
    B_u1 [label="u1: b = a + 1\n到达定义 = {d1, d2}", fillcolor="#fef2f2", color="#dc2626"];

    B_d1 -> B_cond;
    B_cond -> B_d2 [label=" true"];
    B_d2 -> B_u1 [label=" 传出 {d2}", color="#16a34a"];
    B_cond -> B_u1 [label=" false (绕过分支，保留 d1)", color="#2563eb"];
  }
}
```

### 3.3 手工求解示例：第 1 节的完整 CFG

现在回头手工求解第 1 节开头的完整例子（假设 `cond` 是函数入口参数，记为 `cond1`）：

```text
B1:    a1 = 1, b1 = 2, br cond   → left, right
left:  a2 = 3, c1 = a            → end
right: b2 = 4, c2 = b            → end
end:   d1 = a - b, print(c, d)
```

让我们一步一步追踪“可用定义集合”是怎么流动的：
1. **在 `B1` 的分支指令 `br cond` 处（使用 `cond`）**：
   - 执行完 `a1 = 1` 和 `b1 = 2`，再加上入口参数 `cond1`，此时到达集合为：
   - **`{cond1, a1, b1}`**
2. **沿着 `left` 走完**：
   - `a2 = 3` 杀死了 `a1`（因为都是写 `a`），留下 `{cond1, b1, a2}`；
   - `c1 = a` 产生了 `c1`，离开 `left` 时集合为 **`{cond1, b1, a2, c1}`**。
3. **沿着 `right` 走完**：
   - `b2 = 4` 杀死了 `b1`（都是写 `b`），留下 `{cond1, a1, b2}`；
   - `c2 = b` 产生了 `c2`，离开 `right` 时集合为 **`{cond1, a1, b2, c2}`**。
4. **在 `end` 的入口（即 `d1 = a - b` 使用 `a, b` 时）**：
   - `left` 和 `right` 在这里汇合！把两条路的出口集合取并集：
   - **`{cond1, a1, b1, a2, b2, c1, c2}`**
5. **到了 `print(c, d)`（使用 `c, d` 时）**：
   - 刚刚执行了 `d1 = a - b`，没有杀死任何旧变量，只是新加入了 `d1`：
   - **`{cond1, a1, b1, a2, b2, c1, c2, d1}`**

| 程序点 | 读取的变量（Use） | 此刻的到达定义集 |
| :--- | :--- | :--- |
| `B1` 的 branch 指令 | `cond` | `{cond1, a1, b1}` |
| `end` 的 `d = a - b` | `a`, `b` | `{cond1, a1, b1, a2, b2, c1, c2}` |
| `end` 的 `print(c, d)` | `c`, `d` | `{cond1, a1, b1, a2, b2, c1, c2, d1}` |

### 3.4 遇到循环怎么办？回边与不动点（Fixed Point）

如果程序里有个 `while` 循环，事情会变得非常有趣：

```cpp
int a = 0;           // d1
while (condition) {
    print(a);        // u1
    a = a + 1;       // d2
}
```

仔细看 `u1: print(a)` 和 `d2: a = a + 1`：
- 第 1 次进循环执行 `print(a)` 时，`a` 的值来自循环外面的 `d1`；
- 第 2 次（以及第 3、4、N 次）进循环执行 `print(a)` 时，`a` 的值来自**上一次循环体末尾**执行的 `d2`！

注意到一个反直觉的现象：**虽然在源代码文本行号上 `d2` 排在 `u1` 的后面，但 `d2` 依然可以到达 `u1`！** 原因很简单——CFG 中存在一条从循环体末尾跳回循环判断头的**回边（Back Edge，指控制流图中从循环体跳回循环入口的有向边）**。

正因为存在环路，编译器不能只从上到下扫描一遍源码就结束，而需要**一轮一轮反复迭代传播**，直到所有集合都不再发生变化——这个稳定状态在数学上称为**不动点（Fixed Point）**。

让我们手动模拟一遍编译器在下面这个循环 CFG 上的迭代过程：

```graphviz
digraph LoopFixedPoint {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  d1 [label="entry: d1: a = 0\nOUT: {d1}", fillcolor="#eff6ff", color="#2563eb"];
  cond [label="cond: while (condition)?\n第1轮 IN: {d1}\n第2轮 IN: {d1, d2} (收到回边)\n第3轮 IN: {d1, d2} ✔ 不动点!", shape=diamond, fillcolor="#fefce8", color="#ca8a04"];
  u1 [label="body 前半: u1: print(a)\n最终到达定义: {d1, d2}", fillcolor="#dcfce7", color="#16a34a"];
  d2 [label="body 后半: d2: a = a + 1\nKILL d1 / GEN d2\nOUT: {d2}", fillcolor="#dbeafe", color="#2563eb"];
  exit [label="exit: 退出循环\nIN: {d1, d2}", fillcolor="#f1f5f9", color="#64748b"];

  d1 -> cond;
  cond -> u1 [label=" true"];
  u1 -> d2;
  d2 -> cond [label=" 回边 (Back Edge): 传回 {d2}", color="#dc2626", fontcolor="#dc2626", penwidth=1.8];
  cond -> exit [label=" false"];
}
```

看看每一轮迭代中各位置集合的变化：

| 迭代轮次 | `d1` 执行后 | 循环入口 `cond` | `print(a)` 执行前 | `d2` 执行后 | 状态说明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **第 0 轮（初始化）** | $\emptyset$ | $\emptyset$ | $\emptyset$ | $\emptyset$ | 全部清空，准备起跑 |
| **第 1 轮** | $\{d_1\}$ | $\{d_1\}$ | $\{d_1\}$ | $\{d_2\}$ | `d1` 刚流进循环体，`d2` 刚算出来但还没传回入口 |
| **第 2 轮** | $\{d_1\}$ | $\{d_1, d_2\}$ | $\{d_1, d_2\}$ | $\{d_2\}$ | `d2` 顺着**回边**传回入口，与 `d1` 取并集！ |
| **第 3 轮** | $\{d_1\}$ | $\{d_1, d_2\}$ | $\{d_1, d_2\}$ | $\{d_2\}$ | **与第 2 轮完全一致 $\implies$ 达到不动点，算法结束！** |

即使程序运行时循环会跑 1 亿次，编译器也只需要跑 **3 轮**就结束了，因为程序里的静态赋值指令总数是有限的（这里一共只有 $d_1, d_2$ 两个）。

---

## 四、抽象出通用武器：数据流分析四步框架与方程视角

### 4.1 为什么它叫“数据流（Data Flow）”？

因为我们可以想象：编译器收集到的关于程序的静态信息，就像水流一样顺着 CFG 的管道不断往前（或往后）流动。
当“水流”经过每个基本块时，基本块就像一个“加工站”，对流过的信息做一次局部加工。

注意区分“水”到底是什么：
- **程序真正运行**时，流动的是 `10`、`20`、`30` 这样的**具体数值**；
- **数据流分析**时，在 CFG 上流动的是**编译期信息集合**（比如可达定义分析里流的是 `{d1, d2}` 这种赋值来源集合，常量传播里流的是“变量是不是常量”的映射）。

### 4.2 每个基本块的四个核心集合

为了把“信息流过基本块”的过程公式化，编译器为每个基本块 $B$ 维护 4 个集合：

- **`IN[B]`**：进入基本块 $B$ **之前**的信息集合（入口状态）；
- **`OUT[B]`**：离开基本块 $B$ **之后**的信息集合（出口状态）；
- **`GEN[B]`**：基本块 $B$ 内部新**产生**、且没被块内后续指令覆盖的信息；
- **`KILL[B]`**：基本块 $B$ 内部的新赋值所**覆盖杀死**的旧信息集合。

### 4.3 通用四步配方与方程视角

**数据流框架（Data Flow Framework）** 的真正威力在于：它是一个**通用配方**。只要你把下面 4 种“原料”填进去，就可以直接套用统一的求解器解决截然不同的优化问题！

| 配方原料 | 它在定义什么？ |
| :--- | :--- |
| **1. 定义域（Domain）** | 每个基本块入口/出口处要计算的数据类型（例如：定义的集合、变量的集合、变量到常量的映射） |
| **2. 传输函数（Transfer Function）** | 局部分析方程：给定一块的入口信息 `IN[B]`，怎么算出它的出口信息 `OUT[B]`？ |
| **3. 合并函数（Merge Function）** | 当多条路径在某个基本块入口汇合时，如何把多个前驱的输出合并成一个 `IN[B]`？ |
| **4. 方向（Direction）** | 信息是**前向（Forward）**顺着执行顺序流（入口 $\to$ 出口），还是**后向（Backward）**逆流（出口 $\to$ 入口）？ |

从代数的角度看，整个求解过程就是在解两组方程：

1. **传输方程（每个基本块一条）**：

$$\boxed{OUT[B] = f_B(IN[B])}$$

2. **边等式（每个 CFG 汇合点一条）**：

$$\boxed{IN[B] = \text{merge}\big(OUT[P_1], OUT[P_2], \dots\big) \quad (P_i \in \text{Pred}(B))}$$

其中 $\text{Pred}(B)$（Predecessor）表示在 CFG 中所有可以直接跳转到 $B$ 的**前驱基本块**。

下面这张 **Graphviz** 图直观展示了“块内传输（Transfer）”与“跨块合并（Merge）”的配合方式：

```graphviz
digraph TransferAndMerge {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_transfer {
    label="1. 块内传输方程：OUT[B] = GEN[B] ∪ (IN[B] - KILL[B])";
    style="filled,rounded";
    color="#2563eb";
    fillcolor="#eff6ff";

    IN_B [label="IN[B] = {d1, d2}\n(d1: a=10, d2: b=20)", fillcolor="#dbeafe", color="#2563eb"];
    BB [label="Basic Block B\nd3: a = 30\nd4: c = 40\n---\nKILL[B] = {d1}\nGEN[B] = {d3, d4}", fillcolor="#ffffff", color="#64748b"];
    OUT_B [label="OUT[B] = {d2, d3, d4}", fillcolor="#dcfce7", color="#16a34a"];

    IN_B -> BB [label=" 进入"];
    BB -> OUT_B [label=" 删除 d1, 加入 d3,d4"];
  }

  subgraph cluster_merge {
    label="2. 多前驱边等式：IN[C] = OUT[A] ∪ OUT[B]";
    style="filled,rounded";
    color="#16a34a";
    fillcolor="#f0fdf4";

    PA [label="前驱块 A\nd1: a = 10\nOUT[A] = {d1}", fillcolor="#dbeafe", color="#2563eb"];
    PB [label="前驱块 B\nd2: a = 20\nOUT[B] = {d2}", fillcolor="#fef3c7", color="#d97706"];
    Merge [label="合并函数 Merge (并集 ∪)\n结果: {d1, d2}", shape=ellipse, fillcolor="#f1f5f9", color="#64748b"];
    BC [label="汇合块 C\nIN[C] = {d1, d2}\nb = a + 1", fillcolor="#dcfce7", color="#16a34a"];

    PA -> Merge;
    PB -> Merge;
    Merge -> BC;
  }
}
```

### 4.4 将“到达定义”正式填入四步配方

现在把前面直观推出来的“到达定义分析”，正式装进四步配方表里：

| 原料 | 到达定义（Reaching Definitions）的设置 |
| :--- | :--- |
| **域（Domain）** | 定义的集合（Set of Definitions） |
| **方向（Direction）** | **前向（Forward）** |
| **边界初始值（Entry）** | 函数参数对应的隐式定义集合（若无参数则为空集 $\emptyset$） |
| **传输函数（Transfer）** | $OUT[B] = (IN[B] - \text{kill}(B)) \cup \text{gen}(B)$ |
| **合并函数（Merge）** | $IN[B] = \bigcup_{P \in \text{Pred}(B)} OUT[P]$（所有前驱出口的**并集**） |

为什么要先做 `IN[B] - kill(B)` 再并上 `gen(B)`？因为如果基本块 `B` 里先把 `a` 覆盖（`kill`）又新定义了 `a`（`gen`），新产生的定义自己必须保留下来，不能把自己的 `gen` 给误杀了！

---

## 五、统一求解算法：Worklist（工作表）算法

知道了方程怎么列，具体在代码里怎么把所有块的 `IN[B]` 和 `OUT[B]` 算出来？

最朴素的做法是写一个 `while (any_changed)` 大循环，每轮把 CFG 里的**所有基本块**全部重新算一遍。但稍微想一想就知道这很浪费：如果一个函数有 1000 个基本块，每次其实只有极少数几个块改变了状态，把没受影响的块重算一遍纯属做无用功。

于是工程上几乎一律使用 **Worklist（工作表）算法**——只维护一个“待处理基本块队列”，**只有当某个块的 `OUT[B]` 真的变了，才把受它直接影响的“后继基本块（Successors）”放回工作表里重算**。

### 5.1 算法伪代码（前向版本）

```text
初始化: 所有基本块的 IN[B] 和 OUT[B] 为初始值（如空集）
       (入口块的 IN 设为边界初始值，如函数参数定义集)
worklist = 包含所有基本块的队列/集合

while worklist 非空:
    从 worklist 中取出一个基本块 B
    IN[B] = merge(OUT[P] for P in predecessors(B))   // 若 B 无前驱则保持边界初始值
    new_OUT = transfer(B, IN[B])
    if new_OUT != OUT[B]:
        OUT[B] = new_OUT
        将 B 的所有后继 S 加入 worklist（若尚未在 worklist 中）
```

用 **Mermaid** 流程图看一下 Worklist 算法的运转节奏：

```mermaid
flowchart TD
    Start(["初始化所有 IN[B], OUT[B]<br/>将所有基本块放入 worklist"]) --> Check{"worklist 是否为空?"}
    Check -- "是 (全部收敛)" --> Done(["达到不动点，算法结束"])
    Check -- "否" --> Pop["取出一个基本块 B"]
    Pop --> Merge["合并前驱输出：<br/>IN[B] = merge(OUT[P] for P in pred(B))"]
    Merge --> Transfer["执行传输函数：<br/>new_OUT = transfer(B, IN[B])"]
    Transfer --> Diff{"new_OUT != OUT[B] ?"}
    Diff -- "否 (B 的输出未变)" --> Check
    Diff -- "是 (B 的输出更新)" --> Update["更新 OUT[B] = new_OUT<br/>将 B 的所有后继 S 加入 worklist"]
    Update --> Check

    style Start fill:#eff6ff,stroke:#2563eb
    style Done fill:#dcfce7,stroke:#16a34a,stroke-width:2px
    style Diff fill:#fefce8,stroke:#ca8a04
    style Update fill:#fee2e2,stroke:#dc2626
```

### 5.2 Worklist 算法的三大关键性质

1. **顺序无关性**：无论你用队列（先进先出 FIFO）、栈（后进先出 LIFO），还是随机从 worklist 里挑一个块，最终算出来的稳定结果都**完全一样**。（工程上按**逆后序 RPO，Reverse Postorder** 排列初始工作表，通常只需很少轮次就能收敛，速度更快。）
2. **有限终止性**：只要传输函数满足**单调性**且值域高度有限（第 7 节会证明），算法保证在有限步内停机。
3. **天然支持循环**：不需要针对 `while` 或 `for` 写任何特殊逻辑！只要 CFG 里有回边，更新就会自然沿着回边把循环头重新推进 `worklist`，直到稳态。

---

## 六、把方向倒过来：前向分析、后向分析与活跃变量（Live Variables）

### 6.1 问“过去”还是问“未来”？

- **前向分析（Forward Analysis）**：初始值设在**入口块**，信息顺着控制流方向从**前驱流向后继**。它回答关于“过去”的问题（如：到达定义——这个值**从哪来**？可用表达式——这个式子**之前算过没**？）。
- **后向分析（Backward Analysis）**：初始值设在**出口块**，信息逆着控制流方向从**后继倒流向前驱**。它回答关于“未来”的问题（如：活跃变量——这个值**待会儿还会不会用到**？）。

### 6.2 活跃变量分析（Live Variables）

**定义**：变量 `v` 在某程序点是**活跃的（Live）**，当且仅当存在一条从该点出发到某个“使用 `v` 的指令”的路径，且在这条路径上 `v` 没有被重新定义（覆盖）。

如果一个变量在某条指令刚赋完值之后就**不再活跃（Dead）**，那说明后面压根没人再用它了——这正是**全局死代码消除**和**寄存器分配**（不活跃的变量可以立刻释放寄存器给别人用！）的核心依据。

把**活跃变量分析**填入四步配方表，你会发现它和到达定义几乎是完美的“镜像对称”：

| 原料 | 活跃变量（Live Variables）的设置 | 与到达定义的对比 |
| :--- | :--- | :--- |
| **域** | 变量的集合（Set of Variables） | 从“定义编号”变成“变量名” |
| **方向** | **后向（Backward）** | 方向反转！ |
| **边界初始值** | 出口块 `OUT` 设为空集 $\emptyset$ | 边界从入口移到出口 |
| **传输函数** | $IN[B] = \text{use}(B) \cup (OUT[B] - \text{def}(B))$ | 逆向更新：`OUT -> IN` |
| **合并函数** | $OUT[B] = \bigcup_{S \in \text{Succ}(B)} IN[S]$ | 合并所有**后继**的入口 |

> [!TIP] 怎么理解 `IN[B] = use(B) ∪ (OUT[B] - def(B))`？
> 想象你倒着走出基本块 `B`（从出口往入口走）：
> - 离开 `B` 之后未来还要用到的变量是 `OUT[B]`；
> - 既然 `B` 自己内部对某些变量重新赋值了（`def(B)`），那么在进入 `B` 之前，那些被重写的变量旧值就没必要活了，所以减掉 `def(B)`；
> - 但如果 `B` 自己内部在重新赋值之前读取了某些变量（`use(B)`），那它们在进入 `B` 之前必须得是活着的，所以并上 `use(B)`！
>
> *(注：严谨地讲，基本块内的 `use(B)` 指的是“在块内首次使用之前未曾在本块被重定义”的变量，即向上暴露使用 Upward-exposed uses。)*

### 6.3 直观图解与手算示例

来看一个 3 个基本块的直线示例：
- `B1`: 定义 `x, y`（`uses={}, defs={x,y}`）
- `B2`: 使用 `x, y`，定义 `z, y`（注意这里 `y = x + y; z = ...` 属于先读 `x, y` 后写 `y, z`）
- `B3`: 使用 `z, y`（`uses={z,y}, defs={}`）

倒着算一遍：
1. `B3`（出口块）：`OUT[B3] = {}` $\implies$ `IN[B3] = {y, z} ∪ ({} - {}) = {y, z}`
2. `B2`：`OUT[B2] = IN[B3] = {y, z}` $\implies$ `IN[B2] = {x, y} ∪ ({y, z} - {y, z}) = {x, y}`
3. `B1`：`OUT[B1] = IN[B2] = {x, y}` $\implies$ `IN[B1] = {} ∪ ({x, y} - {x, y}) = {}`

下面这张 **Graphviz** 图直接把“前向 vs 后向”的镜像对称画了出来：

```graphviz
digraph ForwardVsBackward {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_fwd {
    label="前向分析 (Forward)：问“从哪来” (如到达定义)";
    style="filled,rounded";
    color="#2563eb";
    fillcolor="#eff6ff";

    F1 [label="过去的指令 / 前驱 P\nOUT[P]", fillcolor="#dbeafe", color="#2563eb"];
    F2 [label="当前基本块 B\nIN[B] = ∪ OUT[P]\nOUT[B] = f(IN[B])", fillcolor="#ffffff", color="#2563eb"];
    F3 [label="未来的指令 / 后继 S\n接收 OUT[B]", fillcolor="#f1f5f9", color="#64748b"];

    F1 -> F2 [label=" 顺流传播", color="#2563eb", penwidth=1.8];
    F2 -> F3 [label=" 顺流传播", color="#2563eb", penwidth=1.8];
  }

  subgraph cluster_bwd {
    label="后向分析 (Backward)：问“还用不用” (如活跃变量)";
    style="filled,rounded";
    color="#16a34a";
    fillcolor="#f0fdf4";

    B1 [label="B1 (入口)\ndefs={x,y}\nIN={}, OUT={x,y}", fillcolor="#f1f5f9", color="#64748b"];
    B2 [label="B2\nuses={x,y}, defs={z,y}\nIN={x,y}, OUT={y,z}", fillcolor="#ffffff", color="#16a34a"];
    B3 [label="B3 (出口)\nuses={z,y}\nIN={y,z}, OUT={}", fillcolor="#dcfce7", color="#16a34a"];

    B1 -> B2 [style=dashed, color="#94a3b8", label=" 控制流方向"];
    B2 -> B3 [style=dashed, color="#94a3b8", label=" 控制流方向"];
    B3 -> B2 [label=" 信息逆流 (OUT=∪IN[S])", color="#16a34a", penwidth=1.8];
    B2 -> B1 [label=" 信息逆流", color="#16a34a", penwidth=1.8];
  }
}
```

> [!NOTE] 后向分析怎么改 Worklist 代码？
> 只需要把前向 Worklist 算法做三处镜像替换：
> 1. `pred` 换成 `succ`（从后继读取 `IN[S]` 来合并出 `new_OUT`）；
> 2. `transfer(B, new_OUT)` 算出的是 `new_IN`；
> 3. 当 `new_IN != IN[B]` 时，把所有**前驱 `pred(B)`** 加入 `worklist`。

---

## 七、为什么算法一定能停下来且结果唯一？单调性与 MOP 解

前面的直觉很顺畅，但作为严谨的计算机科学理论，必须回答两个灵魂拷问：
1. **会死循环吗？** 遇到复杂嵌套循环时，Worklist 会不会一直加加减减、永远停不下来？
2. **算得准吗？** Worklist 随便挑顺序算出来的结果，到底是不是“理论上最正确”的解？

答案就藏在**格论（Lattice Theory）**和**单调性（Monotonicity）**里。别怕数学名词，我们用最直观的图解把它们剥开。

### 7.1 偏序关系（$\sqsubseteq$）、顶（$\top$）、底（$\bot$）与 Meet（$\sqcap$）

假设我们的数据流信息都在某个集合（称为**值域**）里取值。我们可以在这些值之间定义一个“谁包含谁 / 谁的信息更保守”的顺序关系，记为**偏序关系 $\sqsubseteq$**：

- 对于**集合域**（比如到达定义、活跃变量）：
  - **May 分析（取并集 $\cup$）** 中，信息越多越保守，我们是从空集 $\emptyset$ 一路往大处加元素的（方向是 $\emptyset \to \{d_1\} \to \{d_1, d_2\} \to \dots$）。此时：
    - 顶元素 $\top$（Top，起点/最“乐观/未知”的值）= $\emptyset$（空集）；
    - 底元素 $\bot$（Bottom，终点/最“保守/全包含”的值）= 全集 $U$；
    - 偏序方向：$S_1 \sqsubseteq S_2$ 表示 $S_1 \supseteq S_2$（在格图上，越往下集合越大）；
    - **Meet（最大下界，$\sqcap$）** 操作 = 集合**并集 $\cup$**（把两个集合合起来，取刚好同时包含它们两者的最小那个“下界”）。
  - **Must 分析（取交集 $\cap$，如可用表达式）** 则刚好反过来：$\top = U$（全集），$\bot = \emptyset$（空集），Meet（$\sqcap$）= **交集 $\cap$**。

> [!TIP] 记住一个不会晕的口诀
> 不管具体符号怎么画，在数据流格（Lattice）中：
> - **$\top$（Top）** 永远是算法启动时的**最乐观初始值**（还没有收集任何冲突信息）；
> - **$\bot$（Bottom）** 永远是**最保守极限值**（再也无法变坏/变大）；
> - **$\text{Meet}(\sqcap)$** 就是把多条路信息合并时**往下移动**的操作；每一次迭代，信息**只能单向从 $\top$ 朝 $\bot$ 移动，绝不走回头路**！

来看下面这张包含 3 个定义 $\{d_1, d_2, d_3\}$ 的**有限格 Hasse 图（偏序结构图）**，它完美解释了为什么集合只会越并越大、不可能来回震荡：

```graphviz
digraph LatticeHasse {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10, dir=none];

  top [label="⊤ = ∅ (空集，初始起点)", fillcolor="#eff6ff", color="#2563eb"];
  d1 [label="{d1}", fillcolor="#f8fafc", color="#64748b"];
  d2 [label="{d2}", fillcolor="#f8fafc", color="#64748b"];
  d3 [label="{d3}", fillcolor="#f8fafc", color="#64748b"];
  d12 [label="{d1, d2}", fillcolor="#dcfce7", color="#16a34a"];
  d13 [label="{d1, d3}", fillcolor="#f8fafc", color="#64748b"];
  d23 [label="{d2, d3}", fillcolor="#f8fafc", color="#64748b"];
  bot [label="⊥ = {d1, d2, d3} (全集，极限)", fillcolor="#fee2e2", color="#dc2626"];

  top -> d1; top -> d2; top -> d3;
  d1 -> d12; d1 -> d13;
  d2 -> d12; d2 -> d23;
  d3 -> d13; d3 -> d23;
  d12 -> bot; d13 -> bot; d23 -> bot;
}
```

在这张图里，从 $\top$（空集）走到 $\bot$（全集），最多只有 **3 步台阶**（专业说法叫**格的高度 Finite Height 为 3**）。

### 7.2 单调性条件（Monotonicity）

为什么传输函数不会把集合搞得忽大忽小呢？这要求传输函数 $f$ 必须是**单调的（Monotonic）**：

$$\boxed{x \sqsubseteq y \implies f(x) \sqsubseteq f(y)}$$

用可达定义的例子来验证一下：$f(S) = (S - \text{kill}) \cup \text{gen}$。
如果 $S_1 \subseteq S_2$（即入口集合变大了），那么各自减掉**同一个常数集合** `kill` 再并上**同一个常数集合** `gen` 之后，一定依然满足 $f(S_1) \subseteq f(S_2)$！

> **直观理解**：输入的可能定义越多，经过同一段基本块后，输出的可能定义只会只增不减（或者保持不变），绝不会因为入口多了一个定义，反而导致出口少了一个原本能出去的定义！

### 7.3 为什么保证终止？

把上面两点拼在一起，停机证明只需一句话：
1. 由于**单调性**和 Meet 的性质，每次 Worklist 迭代更新，每个基本块的集合值只能沿偏序**朝 $\bot$ 这一个方向移动**，绝不会反复横跳；
2. 由于程序中的变量和指令数量有限，格的**高度是有限的**；
3. 一个只能单向下落、且楼梯台阶数有限的球，**必然在有限步内落到底或卡在某个稳态不动点**，此时没有任何值再改变，`worklist` 变空，算法必然终止！

### 7.4 理论标杆：Meet-Over-All-Paths（MOP）解

如果忽略停机成本，用“上帝视角”思考：一个基本块 $b_n$ 出口处的**理论最正确解**应该是什么？
答案叫 **Meet-Over-All-Paths（MOP，全路径合并解）**：把从入口 `entry` 到目标块 $b_n$ 的**每一条**可能路径 $P = (b_1, b_2, \dots, b_n)$ 都拎出来，沿着这条路径把传输函数一路复合算到底，最后把所有路径的结果取一次 `meet`（合并）：

$$OUT_{MOP}[b_n] = \prod_{\text{所有从 } entry \text{ 到 } b_n \text{ 的路径 } P} (f_{b_n} \circ \dots \circ f_{b_1})(\top)$$

*(当 CFG 里有循环时，从入口到 $b_n$ 的路径可以有**无穷多条**，所以直接按定义穷举所有路径在工程上算不出来！)*

**关键定理（Kildall / Kam-Ullman）**：
- 在传输函数满足**单调性**的情况下，Worklist 算法在有限步内算出来的不动点解，是 MOP 解的一个**安全近似**（满足分配律 $f(x \sqcap y) = f(x) \sqcap f(y)$ 时——比如可达定义、活跃变量、可用表达式这类位向量问题——Worklist 算法算出来的解**严格等于 MOP 解**！）。
- 这意味着：Worklist 用极低的有限步代价，完美算出了等价于穷举无穷条循环路径的理论最优解！

---

## 八、横向拓展：数据流分析家族全景对比

学会了四步配方，你相当于拿到了一把万能钥匙。除了“到达定义”和“活跃变量”，编译器里最常用的数据流分析还有下面这几位核心成员。

### 8.1 可用表达式分析（Available Expressions）

- **用途**：全局**公共子表达式消除（Global CSE）**——如果发现 `x + y` 之前已经算过、且之后 `x` 和 `y` 都没变，就直接复用旧结果！
- **定义**：表达式 `x + y` 在某程序点**可用（Available）**，当且仅当从入口到该点的**所有路径**上都计算过 `x + y`，且计算之后沿路径 `x` 和 `y` 的值都没有被修改。
- **关键区别（Must Analysis）**：只要有一条路径没算过 `x + y`（或者中途改了 `x`），到了汇合点就**不能**贸然复用！所以合并函数必须是**交集 $\cap$**，并且内部基本块的初始值要设为**全集（$\top$）**，而不是空集！
- **传输函数**：$OUT[B] = \text{gen}(B) \cup (IN[B] - \text{kill}(B))$（这里 `kill(B)` 是被本块重新赋值的变量所牵连的所有含该变量的表达式）。

### 8.2 非常忙表达式分析（Very Busy Expressions）

- **用途**：**代码提升（Code Hoisting / 减小代码体积）**。
- **定义**：表达式 `x + y` 在某程序点是“非常忙”的，当且仅当从该点出发的**每一条**未来路径上，在 `x` 或 `y` 被修改之前，都会用到 `x + y`。如果 `if` 和 `else` 分支里都要算同一个表达式，就可以把它提前到 `if` 之前只算一次。
- **配置**：**后向分析 + 交集 $\cap$**（Must Analysis）。

### 8.3 常量传播（Constant Propagation）

- **用途**：在编译期把常量表达式直接算成数字，还能配合死分支消除（比如发现 `if (x > 0)` 恒为真，直接删掉 `else` 分支）。
- **域**：不再是简单的集合，而是“**变量 $\to$ 格元素**”的映射（Map）。每个变量的状态取自经典的常量格：
  - $\top$（Undef，尚未分析到）
  - 某个具体常量 $c$（如 `5`、`42`）
  - $\bot$（NAC, Not A Constant，非常量——说明不同路径赋了不同值，或来自用户输入）
- **方向与合并**：**前向分析**，逐变量取 Meet：
  - $5 \sqcap 5 = 5$（两条路都是 5，还是常量 5）；
  - $5 \sqcap 10 = \bot$（两条路值不一样，变成非常量 $\bot$）；
  - $5 \sqcap \top = 5$（有一条路还没算到，暂按 5 算）；
  - $c \sqcap \bot = \bot$。

### 8.4 已初始化变量检测与区间分析（Interval Analysis）

- **已初始化变量（Definitely / Possibly Initialized Variables）**：比如 Java / Rust / C++ 编译器警告“变量 `x` 可能未初始化就被使用”，就是典型的在 CFG 上追踪初始化状态的分析（如果要检测“可能未初始化”，相当于追踪可能经过未初始化路径；如果要保证“绝对已初始化”，用前向 + 交集 $\cap$）。
- **区间分析（Interval Analysis）**：
  - **域**：变量 $\to$ 数值区间 $[low, high]$ 的映射；
  - **方向与合并**：前向分析，逐变量合并区间的并包（如 $[1, 5] \sqcap [10, 42] = [1, 42]$）；
  - **用途**：数值范围推导、数组越界检查消除、条件分支简化！例如分析得出 $x \in [5, 42]$，那么 `if (x < 45)` 就可以在编译期直接简化为 `true`。

### 8.5 经典数据流分析汇总总表

| 分析问题 | 解决的核心问题 | 域（Domain） | 方向 | 合并函数（Meet） | 传输函数核心 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **到达定义** | 当前值**可能**由谁产生？（May） | 定义集合 | 前向 | 并集 $\cup$ | $OUT = (IN - \text{kill}) \cup \text{gen}$ |
| **活跃变量** | 当前值将来**可能**还用吗？（May） | 变量集合 | 后向 | 并集 $\cup$ | $IN = \text{use} \cup (OUT - \text{def})$ |
| **可用表达式** | 表达式是否**必然**已算且有效？（Must） | 表达式集合 | 前向 | 交集 $\cap$ | $OUT = \text{gen} \cup (IN - \text{kill})$ |
| **非常忙表达式** | 表达式将来是否**必然**会算？（Must） | 表达式集合 | 后向 | 交集 $\cap$ | $IN = \text{use} \cup (OUT - \text{kill})$ |
| **常量传播** | 变量是否等于唯一确定的常数？ | 变量 $\to \{\top, c, \bot\}$ | 前向 | 逐变量 meet | 按赋值表达式求值更新 |
| **区间分析** | 变量的数值范围上下界是多少？ | 变量 $\to [low, high]$ | 前向 | 逐变量区间并包 | 按算术/分支约束更新区间 |

---

## 九、工程视角与现代编译器：可达定义、Def-Use 链与 SSA / MLIR

看到这里，如果你已经在学习或使用 **LLVM IR** 或 **MLIR**，心里一定会有个大大的问号：
*“我在 MLIR 里直接调用 `value.getDefiningOp()` 和 `value.getUsers()` 就能拿到定义和使用了，为什么传统教科书还要花这么大篇幅讲可达定义？”*

这一节把传统数据流分析和现代 **SSA（静态单赋值）** 彻底打通！

### 9.1 可达定义的三大直接工程应用

首先，可达定义分析本身不是优化，它是给下游优化提供“弹药”的基础设施：

1. **支撑常量传播**：如果可达定义分析发现 `b = a + 20` 读取的 `a` **唯一**来自 `d1: a = 10`，才能放心把 `b` 折叠成 `30`；如果同时来自 `d1(10)` 和 `d2(20)`，就必须老实保留加法。
2. **支撑死代码消除（DCE）**：如果某条赋值 `d1` 根本到达不了任何一次对它的 Use（或者即使到达了也没有指令读取它），在没有副作用的前提下就可以安全删掉。
3. **构建 Def-Use 链与数据依赖图（RAW 依赖）**：
   - 给定一个 Use，问它可能来自哪些 Def，叫 **Use-Def Chain（使用-定义链）**；
   - 给定一个 Def，问它可能流向哪些 Use，叫 **Def-Use Chain（定义-使用链）**；
   - 它们直接刻画了指令之间的 **RAW（Read-After-Write，先写后读）真实数据依赖**，是指令调度、指令重排和并行化分析的基石。（当然，完整的指令调度还需结合 WAR/WAW 伪依赖、内存别名和副作用等约束。）

### 9.2 普通 IR 的痛点 vs SSA 与 $\phi$（Phi）节点

在传统的**非 SSA（普通三地址码）** IR 中，同一个变量名 `a` 可以被反复赋值：

```cpp
a = 10;         // d1
if (condition)
    a = 20;     // d2
b = a + 1;
```

只看 `b = a + 1` 这一行，根本不知道 `a` 来自 `d1` 还是 `d2`，必须跑一遍全局可达定义分析才能连出 Use-Def 链。

于是现代编译器引入了 **SSA（Static Single Assignment，静态单赋值）** 形式：规定**每个变量（SSA Value）在静态代码中只能有唯一一次定义**！

把上面的代码写成 **LLVM IR（SSA 形式）**：

```llvm
entry:
  %a1 = add i32 0, 10
  br i1 %cond, label %then, label %merge

then:
  %a2 = add i32 0, 20
  br label %merge

merge:
  %a3 = phi i32 [ %a1, %entry ], [ %a2, %then ]
  %b = add i32 %a3, 1
```

看那个神奇的 **`phi` 指令**（读作 /faɪ/）：如果控制流从 `%entry` 跳过来，`%a3` 就取 `%a1`；如果从 `%then` 跳过来，`%a3` 就取 `%a2`。
**原本隐含在 CFG 路径里的多个可达定义，被 SSA 直接“物化”成了 IR 图上的显式边！**

### 9.3 MLIR 中的体现：Block Argument

**MLIR** 更进一步，用更干净的 **Block Argument（基本块参数）** 取代了显式的 `phi` 指令，把前驱跳过来时传的值直接写成跳转指令的参数：

```mlir
func.func @example(%cond: i1) -> i32 {
  %a1 = arith.constant 10 : i32
  cf.cond_br %cond, ^then, ^merge(%a1 : i32)

^then:
  %a2 = arith.constant 20 : i32
  cf.br ^merge(%a2 : i32)

^merge(%a3: i32):
  %one = arith.constant 1 : i32
  %b = arith.addi %a3, %one : i32
  return %b : i32
}
```

在 MLIR 的 C++ API 中，你可以直接写出：

```cpp
mlir::Value value = op->getOperand(0);

// 如果 value 是 OpResult，直接 O(1) 拿到定义它的 Operation；
// 如果 value 是 BlockArgument（类似 phi 汇合参数），getDefiningOp() 返回 nullptr，
// 此时需要顺着前驱分支传入的操作数或 Region 语义继续回溯。
mlir::Operation *def = value.getDefiningOp();

// 直接遍历所有使用该 Value 的 Operation（现成的 Def-Use 链！）
for (mlir::Operation *user : value.getUsers()) {
    // 分析使用关系
}
```

下面这张 **Graphviz** 图对比了普通 IR 与 SSA/MLIR IR 的本质区别：

```graphviz
digraph NonSSA_vs_SSA {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_nonssa {
    label="普通 IR (需全局可达定义分析)";
    style="filled,rounded";
    color="#ca8a04";
    fillcolor="#fefce8";

    N1 [label="entry: a = 10", fillcolor="#ffffff", color="#64748b"];
    N2 [label="then: a = 20", fillcolor="#ffffff", color="#64748b"];
    N3 [label="merge: b = a + 1\n❓ a 来自 entry 还是 then？", fillcolor="#fee2e2", color="#dc2626"];

    N1 -> N2 [label=" cond=true"];
    N1 -> N3 [label=" cond=false"];
    N2 -> N3;
  }

  subgraph cluster_ssa {
    label="SSA / MLIR IR (Def-Use 显式固化)";
    style="filled,rounded";
    color="#16a34a";
    fillcolor="#f0fdf4";

    S1 [label="entry: %a1 = 10", fillcolor="#dbeafe", color="#2563eb"];
    S2 [label="then: %a2 = 20", fillcolor="#dbeafe", color="#2563eb"];
    S3 [label="^merge(%a3) / %a3 = phi(%a1, %a2)", fillcolor="#dcfce7", color="#16a34a"];
    S4 [label="%b = %a3 + 1\n✔ %a3 唯一定义即 S3", fillcolor="#dcfce7", color="#16a34a"];

    S1 -> S2 [label=" cond=true"];
    S1 -> S3 [label=" 传入 %a1", color="#2563eb"];
    S2 -> S3 [label=" 传入 %a2", color="#2563eb"];
    S3 -> S4 [label=" 唯一 Def-Use 边", color="#16a34a", penwidth=1.6];
  }
}
```

### 9.4 既然有了 SSA，为什么现代编译器（及 AI/NPU 编译器）仍然需要数据流分析？

因为 **SSA 只解决了“标量寄存器 / 虚拟值（SSA Value）”的定义-使用追踪，却管不住“内存（Memory）”和“硬件状态”**！

看下面这段 MLIR 的 `memref` 内存操作代码：

```mlir
memref.store %v1, %buffer[%i] : memref<128xf32>
memref.store %v2, %buffer[%j] : memref<128xf32>
%r = memref.load %buffer[%i] : memref<128xf32>
```

这里的 `%buffer` 本身在 SSA 意义下只定义了一次，但它的**内容**被改写了两回！要回答“最后 `%r` 读到的是 `%v1` 还是 `%v2`”：
- 如果 `%i == %j`，第二次 `store` 就 **Kill** 了第一次 `store`；
- 如果 `%i != %j`，第一次 `store` 的值依然 **Reach** 到 `load`；
- 如果编译期不确定 `%i` 和 `%j` 是否相等，就必须结合 **Alias Analysis（别名分析，判断两个指针/下标是否可能指向同一块内存）**，再沿着 CFG 跑类似可达定义的数据流分析（比如 LLVM 里的 **MemorySSA**）。

在 **NPU / AI 加速器编译器**中，这种思想同样无处不在：

```text
d1: 写入 SMEM Buffer A
d2: DMA 异步写入 Buffer B
u1: 计算单元读取 Buffer A
```

要判断 `u1` 读到的数据到底安不安全、来自哪次写操作，编译器依然要借助可达定义的数据流思想，并进一步结合**地址空间别名分析**、**异步 DMA 事件/屏障同步（Barrier / Wait）**以及硬件内存一致性模型。

---

## 十、C++17 完整实战：手写可达定义、活跃变量与通用 Worklist 求解器

光说不练假把式。下面给出一个**单文件完整可编译运行**的 C++17 演示程序，包含三大核心模块：
1. **`ReachingDefinitions`**：实现可达定义分析（前向 + 并集），测试第 1 节经典分支 CFG；
2. **`LiveVariables`**：实现活跃变量分析（后向 + 并集），测试 3 基本块链；
3. **`WorklistSolver<Domain>`**：将“域、边界初始值、传输函数、合并函数”彻底解耦的**通用模板求解器**（同时提供前向 `solveForward` 和后向 `solveBackward`），并在第 3.4 节的**带回边 `while` 循环 CFG** 上直接验证不动点收敛！

将以下代码保存为 `dataflow_demo.cpp`：

```cpp
#include <algorithm>
#include <functional>
#include <iostream>
#include <map>
#include <set>
#include <string>
#include <vector>

// ==========================================
// 1. 到达定义分析 (Reaching Definitions)
// ==========================================
struct Definition {
    int id;
    std::string var;
    std::string block;
    bool operator<(const Definition& o) const { return id < o.id; }
    bool operator==(const Definition& o) const {
        return id == o.id && var == o.var && block == o.block;
    }
};

using DefSet = std::set<Definition>;

struct RDBlock {
    std::string name;
    std::vector<Definition> defs;   // gen: 本块产生的定义
    std::vector<std::string> kills; // kill: 本块覆盖的变量名
};

class ReachingDefinitions {
    std::vector<RDBlock> blocks;
    std::map<std::string, std::vector<std::string>> succ, pred;
    std::map<std::string, DefSet> in_set, out_set;

public:
    void addBlock(const RDBlock& b) { blocks.push_back(b); }

    void addEdge(const std::string& from, const std::string& to) {
        succ[from].push_back(to);
        pred[to].push_back(from);
    }

    // 传输函数: OUT[B] = (IN[B] - kill(B)) ∪ gen(B)
    DefSet transfer(const std::string& name, const DefSet& in) const {
        DefSet out = in;
        for (const auto& b : blocks) {
            if (b.name == name) {
                // kill: 移除被当前块覆盖变量的所有旧定义
                for (const auto& k : b.kills) {
                    for (auto it = out.begin(); it != out.end();) {
                        if (it->var == k) {
                            it = out.erase(it);
                        } else {
                            ++it;
                        }
                    }
                }
                // gen: 加入本块产生的新定义
                for (const auto& d : b.defs) {
                    out.insert(d);
                }
                break;
            }
        }
        return out;
    }

    // 合并函数: 所有前驱输出的并集
    DefSet merge(const std::vector<DefSet>& pred_sets) const {
        DefSet result;
        for (const auto& s : pred_sets) {
            for (const auto& d : s) {
                result.insert(d);
            }
        }
        return result;
    }

    void solve() {
        for (const auto& b : blocks) {
            in_set[b.name] = {};
            out_set[b.name] = {};
        }
        std::vector<std::string> worklist;
        for (const auto& b : blocks) {
            worklist.push_back(b.name);
        }

        while (!worklist.empty()) {
            std::string b = worklist.back();
            worklist.pop_back();

            std::vector<DefSet> ps;
            for (const auto& p : pred[b]) {
                ps.push_back(out_set[p]);
            }
            DefSet new_in = ps.empty() ? DefSet{} : merge(ps);
            DefSet new_out = transfer(b, new_in);

            if (new_out != out_set[b]) {
                in_set[b] = new_in;
                out_set[b] = new_out;
                for (const auto& s : succ[b]) {
                    if (std::find(worklist.begin(), worklist.end(), s) == worklist.end()) {
                        worklist.push_back(s);
                    }
                }
            } else {
                in_set[b] = new_in;
            }
        }
    }

    void print() const {
        for (const auto& b : blocks) {
            std::cout << "Block " << b.name << ":\n  IN:  {";
            bool first = true;
            for (const auto& d : in_set.at(b.name)) {
                if (!first) std::cout << ", ";
                std::cout << d.block << ":" << d.var << d.id;
                first = false;
            }
            std::cout << "}\n  OUT: {";
            first = true;
            for (const auto& d : out_set.at(b.name)) {
                if (!first) std::cout << ", ";
                std::cout << d.block << ":" << d.var << d.id;
                first = false;
            }
            std::cout << "}\n";
        }
    }
};

// ==========================================
// 2. 活跃变量分析 (Live Variables, 后向分析)
// ==========================================
using VarSet = std::set<std::string>;

struct LVBlock {
    std::string name;
    std::vector<std::string> uses; // 块内向上暴露使用的变量
    std::vector<std::string> defs; // 块内重新定义的变量
};

class LiveVariables {
    std::vector<LVBlock> blocks;
    std::map<std::string, std::vector<std::string>> succ, pred;
    std::map<std::string, VarSet> in_set, out_set;

public:
    void addBlock(const LVBlock& b) { blocks.push_back(b); }

    void addEdge(const std::string& from, const std::string& to) {
        succ[from].push_back(to);
        pred[to].push_back(from);
    }

    // 后向传输: IN[B] = use(B) ∪ (OUT[B] - def(B))
    VarSet transfer(const std::string& name, const VarSet& out) const {
        for (const auto& b : blocks) {
            if (b.name == name) {
                VarSet in = out;
                for (const auto& d : b.defs) in.erase(d);
                for (const auto& u : b.uses) in.insert(u);
                return in;
            }
        }
        return {};
    }

    // 后向合并: 所有后继入口的并集
    VarSet merge(const std::vector<VarSet>& succ_sets) const {
        VarSet result;
        for (const auto& s : succ_sets) {
            for (const auto& v : s) result.insert(v);
        }
        return result;
    }

    void solve() {
        for (const auto& b : blocks) {
            in_set[b.name] = {};
            out_set[b.name] = {};
        }
        std::vector<std::string> worklist;
        for (const auto& b : blocks) {
            worklist.push_back(b.name);
        }

        while (!worklist.empty()) {
            std::string b = worklist.back();
            worklist.pop_back();

            std::vector<VarSet> ss;
            for (const auto& s : succ[b]) {
                ss.push_back(in_set[s]);
            }
            VarSet new_out = ss.empty() ? VarSet{} : merge(ss);
            VarSet new_in = transfer(b, new_out);

            if (new_in != in_set[b]) {
                in_set[b] = new_in;
                out_set[b] = new_out;
                for (const auto& p : pred[b]) {
                    if (std::find(worklist.begin(), worklist.end(), p) == worklist.end()) {
                        worklist.push_back(p);
                    }
                }
            } else {
                out_set[b] = new_out;
            }
        }
    }

    void print() const {
        for (const auto& b : blocks) {
            std::cout << "Block " << b.name << ":\n  IN:  {";
            bool first = true;
            for (const auto& v : in_set.at(b.name)) {
                if (!first) std::cout << ", ";
                std::cout << v;
                first = false;
            }
            std::cout << "}\n  OUT: {";
            first = true;
            for (const auto& v : out_set.at(b.name)) {
                if (!first) std::cout << ", ";
                std::cout << v;
                first = false;
            }
            std::cout << "}\n";
        }
    }
};

// ==========================================
// 3. 通用 Worklist 求解器模板 (支持前向 & 后向)
// ==========================================
struct CFG {
    std::vector<std::string> blocks;
    std::map<std::string, std::vector<std::string>> succ, pred;

    void addBlock(const std::string& n) { blocks.push_back(n); }
    void addEdge(const std::string& f, const std::string& t) {
        succ[f].push_back(t);
        pred[t].push_back(f);
    }
    const std::vector<std::string>& getPred(const std::string& b) const {
        static const std::vector<std::string> empty;
        auto it = pred.find(b);
        return it != pred.end() ? it->second : empty;
    }
    const std::vector<std::string>& getSucc(const std::string& b) const {
        static const std::vector<std::string> empty;
        auto it = succ.find(b);
        return it != succ.end() ? it->second : empty;
    }
};

template <typename Domain>
class WorklistSolver {
public:
    using TransferFn = std::function<Domain(const std::string&, const Domain&)>;
    using MergeFn = std::function<Domain(const std::vector<Domain>&)>;
    struct Result {
        std::map<std::string, Domain> in, out;
    };

    // 前向分析求解器
    static Result solveForward(const CFG& cfg, Domain boundaryInit, Domain interiorInit,
                               TransferFn transfer, MergeFn merge) {
        Result res;
        for (const auto& b : cfg.blocks) {
            res.in[b] = interiorInit;
            res.out[b] = interiorInit;
        }
        std::vector<std::string> wl(cfg.blocks.begin(), cfg.blocks.end());
        while (!wl.empty()) {
            std::string b = wl.back();
            wl.pop_back();
            std::vector<Domain> ps;
            for (const auto& p : cfg.getPred(b)) {
                ps.push_back(res.out.at(p));
            }
            Domain new_in = ps.empty() ? boundaryInit : merge(ps);
            Domain new_out = transfer(b, new_in);
            if (new_out != res.out.at(b)) {
                res.in[b] = new_in;
                res.out[b] = new_out;
                for (const auto& s : cfg.getSucc(b)) {
                    if (std::find(wl.begin(), wl.end(), s) == wl.end()) {
                        wl.push_back(s);
                    }
                }
            } else {
                res.in[b] = new_in;
            }
        }
        return res;
    }

    // 后向分析求解器
    static Result solveBackward(const CFG& cfg, Domain boundaryInit, Domain interiorInit,
                                TransferFn transfer, MergeFn merge) {
        Result res;
        for (const auto& b : cfg.blocks) {
            res.in[b] = interiorInit;
            res.out[b] = interiorInit;
        }
        std::vector<std::string> wl(cfg.blocks.begin(), cfg.blocks.end());
        while (!wl.empty()) {
            std::string b = wl.back();
            wl.pop_back();
            std::vector<Domain> ss;
            for (const auto& s : cfg.getSucc(b)) {
                ss.push_back(res.in.at(s));
            }
            Domain new_out = ss.empty() ? boundaryInit : merge(ss);
            Domain new_in = transfer(b, new_out);
            if (new_in != res.in.at(b)) {
                res.in[b] = new_in;
                res.out[b] = new_out;
                for (const auto& p : cfg.getPred(b)) {
                    if (std::find(wl.begin(), wl.end(), p) == wl.end()) {
                        wl.push_back(p);
                    }
                }
            } else {
                res.out[b] = new_out;
            }
        }
        return res;
    }
};

int main() {
    std::cout << "=== Test 1: Reaching Definitions (Branch CFG) ===\n";
    ReachingDefinitions rd;
    rd.addBlock({"B1", {{1, "a", "B1"}, {2, "b", "B1"}}, {}});
    rd.addBlock({"left", {{3, "a", "left"}, {4, "c", "left"}}, {"a"}});
    rd.addBlock({"right", {{5, "b", "right"}, {6, "c", "right"}}, {"b"}});
    rd.addBlock({"end", {{7, "d", "end"}}, {}});
    rd.addEdge("B1", "left");
    rd.addEdge("B1", "right");
    rd.addEdge("left", "end");
    rd.addEdge("right", "end");
    rd.solve();
    rd.print();

    std::cout << "\n=== Test 2: Live Variables (Backward Analysis) ===\n";
    LiveVariables lv;
    lv.addBlock({"B1", {}, {"x", "y"}});
    lv.addBlock({"B2", {"x", "y"}, {"z", "y"}});
    lv.addBlock({"B3", {"z", "y"}, {}});
    lv.addEdge("B1", "B2");
    lv.addEdge("B2", "B3");
    lv.solve();
    lv.print();

    std::cout << "\n=== Test 3: Generic WorklistSolver on Loop CFG (Reaching Definitions) ===\n";
    // while 循环示例:
    // entry: d1: a = 0
    // cond:  (判断条件)
    // body:  u1: print(a); d2: a = a + 1  (kill d1, gen d2)
    // exit:  (退出)
    CFG loopCfg;
    loopCfg.addBlock("entry");
    loopCfg.addBlock("cond");
    loopCfg.addBlock("body");
    loopCfg.addBlock("exit");
    loopCfg.addEdge("entry", "cond");
    loopCfg.addEdge("cond", "body");
    loopCfg.addEdge("body", "cond"); // 回边 (Back Edge)
    loopCfg.addEdge("cond", "exit");

    using StrSet = std::set<std::string>;
    auto loopResult = WorklistSolver<StrSet>::solveForward(
        loopCfg,
        StrSet{}, // 入口边界: 空集
        StrSet{}, // 内部块初始值: 空集
        [](const std::string& blk, const StrSet& in) -> StrSet {
            StrSet out = in;
            if (blk == "entry") {
                out.insert("d1(a=0)");
            } else if (blk == "body") {
                // kill a 的旧定义，gen d2
                out.erase("d1(a=0)");
                out.insert("d2(a=a+1)");
            }
            return out;
        },
        [](const std::vector<StrSet>& preds) -> StrSet {
            StrSet merged;
            for (const auto& s : preds) {
                merged.insert(s.begin(), s.end());
            }
            return merged;
        });

    for (const auto& b : loopCfg.blocks) {
        std::cout << "Block " << b << ":\n  IN:  {";
        bool first = true;
        for (const auto& d : loopResult.in[b]) {
            if (!first) std::cout << ", ";
            std::cout << d;
            first = false;
        }
        std::cout << "}\n  OUT: {";
        first = true;
        for (const auto& d : loopResult.out[b]) {
            if (!first) std::cout << ", ";
            std::cout << d;
            first = false;
        }
        std::cout << "}\n";
    }

    return 0;
}
```

### 编译命令与实测输出

使用 `g++ -std=c++17 -O2 -Wall -Wextra dataflow_demo.cpp -o dataflow_demo && ./dataflow_demo` 编译运行，实测零警告通过，输出如下：

```text
=== Test 1: Reaching Definitions (Branch CFG) ===
Block B1:
  IN:  {}
  OUT: {B1:a1, B1:b2}
Block left:
  IN:  {B1:a1, B1:b2}
  OUT: {B1:b2, left:a3, left:c4}
Block right:
  IN:  {B1:a1, B1:b2}
  OUT: {B1:a1, right:b5, right:c6}
Block end:
  IN:  {B1:a1, B1:b2, left:a3, left:c4, right:b5, right:c6}
  OUT: {B1:a1, B1:b2, left:a3, left:c4, right:b5, right:c6, end:d7}

=== Test 2: Live Variables (Backward Analysis) ===
Block B1:
  IN:  {}
  OUT: {x, y}
Block B2:
  IN:  {x, y}
  OUT: {y, z}
Block B3:
  IN:  {y, z}
  OUT: {}

=== Test 3: Generic WorklistSolver on Loop CFG (Reaching Definitions) ===
Block entry:
  IN:  {}
  OUT: {d1(a=0)}
Block cond:
  IN:  {d1(a=0), d2(a=a+1)}
  OUT: {d1(a=0), d2(a=a+1)}
Block body:
  IN:  {d1(a=0), d2(a=a+1)}
  OUT: {d2(a=a+1)}
Block exit:
  IN:  {d1(a=0), d2(a=a+1)}
  OUT: {d1(a=0), d2(a=a+1)}
```

> [!TIP] 细节观察：关于 Test 1 与第 3.3 节手算的微妙差异
> 注意 Test 1 中 `B1` 的 `IN` 是 `{}`（未显式放入函数参数 `cond1`），若想把入口参数也纳入分析，只需用 `WorklistSolver::solveForward` 把 `boundaryInit` 设为包含 `{cond1}` 的集合即可——这也是为什么通用模板里专门把 `boundaryInit`（边界初始值）和 `interiorInit`（内部块初始值）拆成两个参数的原因（做 Available Expressions 时内部块需要初始化为全集 $\top$，而入口边界仍是 $\emptyset$）！

---

## 十一、初学者自查题与知识体系总结

### 11.1 五道核心概念自查题

试着不看上面内容，先在心里给出答案，再点开解析核对：

1. **存在两条路径，只有一条路径没有重新定义 `a`，那么原定义是否可达？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：可达。**
   可达定义属于 **May Analysis（可能性分析）**，只要**存在至少一条**未覆盖该变量的路径，就必须保留该定义，因此合并时使用并集 $\cup$。
   </details>

2. **执行 `b = 20`，会不会 Kill 之前 `a = 10` 的定义？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：不会。**
   Kill 只针对**同一个变量**的其他旧定义；写入 `b` 不会覆盖 `a`。
   </details>

3. **位于循环体末尾的定义，能否到达循环体开头（源代码行号在它前面的指令）？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：可以。**
   可达性取决于**控制流图（CFG）中的有向路径**，而不是源代码文本的上下顺序。循环末尾的指令可以沿着**回边（Back Edge）**流回循环头部。
   </details>

4. **做“可用表达式分析（Available Expressions）”时，多个前驱的 `OUT` 集合应该用并集还是交集？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：交集 $\cap$。**
   可用表达式属于 **Must Analysis（必然性分析）**——只有当**所有**到达该点的路径都已经算过该表达式且操作数未改写时，才敢在汇合点复用它的结果。
   </details>

5. **采用 SSA 形式（如 LLVM IR / MLIR）后，是否就完全不需要数据流分析了？**
   <details>
   <summary>点击查看答案与解析</summary>
   **答案：不是。**
   SSA 确实直接显式化了普通标量 Value 的 Def-Use 关系（无需再跑标量可达定义），但**内存读写依赖（如 `memref.store` / `load`）、指针别名分析、常量传播、区间分析、活跃性分析、NPU 异步 DMA 同步分析**等依然高度依赖数据流分析框架。
   </details>

### 11.2 知识体系总览

最后用一张 **Mermaid** 全景图把今天学的知识串成一张网：

```mermaid
flowchart TD
    A["编译器需要跨基本块理解程序行为"] --> B["构建控制流图 CFG"]
    B --> C["通用数据流框架<br/>(Domain + Direction + Transfer + Merge)"]
    C --> D["可达定义 RD<br/>(前向 + ∪)"]
    C --> E["活跃变量 LV<br/>(后向 + ∪)"]
    C --> F["可用表达式 AE<br/>(前向 + ∩)"]
    D --> G["GEN / KILL 与 IN / OUT"]
    G --> H["Worklist 算法迭代至不动点<br/>(单调性 + 有限格保证等价 MOP)"]
    H --> I["得到 Def-Use / Use-Def 关系<br/>(在 SSA/MLIR 中对标量显式化)"]
    I --> J["常量传播"]
    I --> K["死代码消除"]
    I --> L["指令调度与寄存器分配"]
    I --> M["内存依赖与硬件同步分析"]
```

收官前，只需牢牢记住这三个层次的区分：
- **CFG（控制流图）** 回答的是：程序可能从哪里执行到哪里？
- **Reaching Definitions（可达定义）** 回答的是：一个变量的值可能由哪一条指令产生？
- **Def-Use Chain（定义-使用链）** 回答的是：产生数据的指令和使用数据的指令之间有哪些依赖连接？

而现代编译器广泛采用的 **SSA（静态单赋值）**，本质上就是把原本需要通过数据流分析才能求出的标量 Def-Use 关系，直接固化进了 IR 的结构设计之中。

---

## 参考资料

1. Cornell CS6120: Advanced Compilers 课程讲义（Lesson 5: Data Flow Analysis）
2. Cooper & Torczon, *Engineering a Compiler*（《编译器设计》）第 8 章 / 第 9 章数据流分析
3. Aho, Lam, Sethi, Ullman, *Compilers: Principles, Techniques, and Tools*（龙书）第 9 章：机器无关优化
4. [MLIR Language Reference: Block Arguments & Value Use-Def Chains](https://mlir.llvm.org/docs/LangRef/)
