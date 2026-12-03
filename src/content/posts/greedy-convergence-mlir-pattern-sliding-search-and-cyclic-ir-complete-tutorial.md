---
author: hqu-little-boy
pubDatetime: 2026-12-03T16:10:00Z
title: 贪婪优化收敛性、MLIR Pattern 机制与搜索回溯完全指南：从势函数、Worklist、滑动窗口到有环 IR 分层优化
featured: false
draft: false
tags:
  - 编译原理
  - 编译器优化
  - MLIR
  - LLVM
  - 贪婪算法
  - 数据流分析
  - AI编译器
  - C++
  - 教程
description: 面向编译原理初学者与 AI/NPU 编译器开发者的系统深度教程。从收敛性、终止性、合流性与最优性四大核心概念的严格辨析出发，深入讲解保证贪婪算法收敛的数学武器（势函数法、良基关系、加权代价模型、字典序元组、不动点迭代与 Worklist 算法），并扩展剖析项重写系统（TRS）、纽曼引理（Newman's Lemma）、E-Graph 等式饱和与事务式重写。随后直击 MLIR 底层：拆解 Pattern 与 Greedy Driver 的职责分离、PatternApplicator 短路匹配、复杂度推导与拟阵（Matroid）最优性边界；辨析“有记忆、能衍生、可回溯”的滚动时域（Rolling Horizon）+ 有限回溯 + Beam Search 架构与传统滑动窗口、DFS、动态规划（DP）及 IR 工程回溯（Snapshot/Undo Log/Decision Trace）的本质差异；最后打通 LLVM 有环 CFG 与 MLIR SSACFG/Graph Region 的图论迷思，串联单调格、Widening/Narrowing、Tarjan SCC 缩点与 MLIR 跨 Region 接口体系，落地到可重构数据流 NPU 编译器的四层架构设计。正文对每个首次出现的术语均附通俗解释，配备 22 张 Graphviz 与 Mermaid 可视化图表及 2 个实机编译验证的 C++17 实验源码。
---

> **导读**：在编写编译器优化器（尤其是 AI 编译器的算子融合、图重写与 Lowering Pass）时，我们几乎每天都会和“贪婪重写”打交道——写几条局部优化规则，扔进一个 `while (changed)` 或 MLIR 的 `applyPatternsGreedily` 里，祈祷它能快速跑完并给出好代码。
>
> 但一旦真正深究底层原理，你会接连撞上四个极其硬核的架构问题：
>
> 1. **最常见的收敛方法是什么？** 面对“局部看起来都合理”的贪婪规则，为什么放在一起会无限振荡？怎么从数学上证明它一定停下来？如果必须允许短期性能退化才能跳出局部最优，又该怎么设计？
> 2. **MLIR 中的普通 Pattern 和 Greedy Pattern 到底是什么关系？** 它的匹配机制与效率为什么高？复杂度究竟是 $O(N)$ 还是 $O(N^2)$？它能证明收敛和全局最优吗？有没有用到滑动窗口？
> 3. **听说过一种“有记忆和衍生能力、能回溯历史编译器决策”的“滑动算法”，它到底是什么？** 它和原始滑动窗口、深度优先搜索（DFS）、动态规划（DP）、束搜索（Beam Search）有什么区别？编译器里要怎么真正把改坏的 IR 回滚回去？
> 4. **LLVM IR 常常是有环图（循环 CFG / PHI 环），而 MLIR 为什么看起来常常像有向无环图（DAG）？** 面对有环图时分析与优化怎么保证收敛？一旦 MLIR 涉及多层 `Region` 和 `func.func` 调用，又该如何分层优化？
>
> 这篇教程将沿着**“收敛第一性原理 $\to$ MLIR 引擎源码级拆解 $\to$ 搜索与回溯架构 $\to$ 有环图与分层 IR 优化 $\to$ NPU 编译器落地”**的主线展开。**文中每一个首次出现的专业名词都会给出零门槛的通俗解释**，配备 **22 张 Graphviz 与 Mermaid 可视化图表**（支持交互缩放、平移、查看源码）以及 **2 个实测可编译运行的 C++17 验证程序**，帮你彻底打通编译器优化与搜索求解的知识体系。
>
> 如果你想配合本博客的前置专题进行系统学习，推荐延伸阅读：
>
> - [《编译器数据流分析完全指南：从可达定义、Worklist 算法到单调性与 C++17 通用求解器实战》](/posts/data-flow-analysis-reaching-definitions-to-worklist-complete-tutorial/)
> - [《全局控制流分析完全指南：支配树、自然循环、可规约 CFG 与 LICM 实战》](/posts/global-control-flow-analysis-dominance-loops-licm-complete-tutorial/)
> - [《编译器 CFG 与 DFG 的语义模型深度解析》](/posts/compiler-cfg-vs-dfg-and-semantic-model-deep-dive/)
> - [《MLIR 算子融合、Phase Ordering 与 LLVM TrailingObjects 指南》](/posts/mlir-operator-fusion-phase-ordering-and-llvm-trailing-objects-guide/)
> - [《DSL 到 MLIR Pipeline vs Func 编译器架构指南》](/posts/dsl-to-mlir-pipeline-vs-func-compiler-architecture-guide/)

---

## 目录（Table of contents）

---

## 零、初学者前置核心名词速查表（Primer）

在正式深入数学证明与编译器源码前，先花两分钟浏览这份“术语词典”。**不需要死记硬背——正文中每个概念第一次出场时，我们都会结合具体例子、生活类比和可视化图重新细致解释**：

| 术语 / 缩写 | 英文全称 | 零门槛通俗解释 |
| :--- | :--- | :--- |
| **IR** | Intermediate Representation | **中间表示**。编译器把高级代码（C++/PyTorch）翻译成机器码之前，内部用来分析和修改程序的“多级草稿纸”（如 LLVM IR、MLIR）。 |
| **Op / Value** | Operation / SSA Value | **操作与静态单赋值变量**。在 MLIR 中一切计算皆 `Operation`（如加法、矩阵乘），其输出叫 `Value`（遵循 SSA：每个名字在静态代码里只定义一次）。 |
| **终止性与收敛性** | Termination & Convergence | **终止性**指算法会不会在有限步内停下来；**收敛性**指系统不断演化后会不会到达一个不再变化的稳定状态（不发散、不死循环振荡）。 |
| **不动点** | Fixed Point | 满足 $F(S^*) = S^*$ 的状态：对当前程序状态 $S^*$ 再跑一遍优化规则 $F$，结果原封不动，说明已经“优化不动、稳定了”。 |
| **势函数** | Potential Function ($\Phi$) | 把复杂的程序状态映射成一个可比较的数值（通常是非负整数）或元组，要求每次优化都让它**严格减小**，就像下楼梯一样保证必有终点。 |
| **良基关系** | Well-founded Ordering | 数学上的“不允许无限下坠”的排序规则（比如非负整数不可能从 100 一直减 1 减到无限下去），用来严格证明算法一定终止。 |
| **合流性** | Confluence | 即使有两条优化规则“先后顺序不同”，走出了两个不同的中间结果，后续也一定能继续化简并**汇合**到同一个最终状态（正规形）。 |
| **Worklist 算法** | Worklist Algorithm | “待办清单”调度算法：只把受刚刚那次修改影响的局部节点放回待办列表重算，避免每次修改都把整张大图从头扫描一遍。 |
| **格与偏序** | Lattice & Partial Order | 描述“信息确定程度”的层级图结构（例如“一无所知 $\bot$ $\to$ 确定是常量 5 $\to$ 可能是多个值 $\top$”），状态只允许沿箭头单向移动。 |
| **Kernel Fusion** | 算子融合 / 内核融合 | 把连续执行的两段计算（比如矩阵乘 + 激活函数）合并成一个 Kernel，中间结果留在芯片高速缓存/寄存器中，减少慢速主存读写。 |
| **Lowering** | 降级 / 下沉 | 把高层的抽象算子（如 `tensor.matmul`）一步步翻译、拆解成更贴近底层硬件的指令（如寄存器配置与 RISC-V / 汇编指令）。 |
| **DAG** | Directed Acyclic Graph | **有向无环图**。箭头只有单向流向、绝对绕不回起点的图结构（适合直接做拓扑排序和流水线分析）。 |
| **CFG 与回边** | Control Flow Graph / Back Edge | **控制流图**：把代码块当节点、跳转当箭头的程序流程图；从循环尾部跳回循环头部的箭头叫**回边**，它是程序出现“环”的典型原因。 |
| **Region / Block** | 区域与基本块 | MLIR 中层级化的容器：一个 `Operation` 可以嵌套包含 `Region`（如循环体），`Region` 里装有若干个顺序执行的代码块 `Block`。 |
| **E-Graph** | Equivalence Graph | **等价图**。不破坏原始写法的“平行宇宙容器”，把改写前后的等价表达式同时存下来，最后再统一挑最优版本，彻底摆脱顺序依赖。 |

下面是全文的知识架构全景图：

```mermaid
flowchart TD
    Root["贪婪收敛、MLIR Pattern、滑动搜索与有环 IR 全景指南"] --> S1["一、收敛的第一性原理<br/>四大性质辨析 | 七大收敛法 | 局部贪婪为什么会振荡"]
    Root --> S2["二、收敛数学武器与突破局部最优<br/>势函数/良基序 | 字典序/加权模型 | Worklist | 纽曼引理 | E-Graph/事务重写 | C++17 实验一"]
    Root --> S3["三、MLIR Pattern 深度拆解<br/>Pattern vs Driver | 短路匹配 | 复杂度推导 | 拟阵最优边界 | SSA DAG vs 滑动窗口/PDL"]
    Root --> S4["四、记忆、衍生与回溯搜索架构<br/>原始滑动窗口 | 滚动时域+有限回溯 | DFS vs DP vs Beam Search | IR 回滚工程实现 | C++17 实验二"]
    Root --> S5["五、有环图(LLVM) vs 层级 MLIR<br/>五种编译器图 | 循环携带依赖 | SSACFG vs Graph Region | Widening/SCC | 跨 Region 分层优化"]
    Root --> S6["六、AI/NPU 编译器实战落地<br/>任务-算法选型表 | 六层解耦优化器 | NPU 四层 IR 建模"]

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

## 一、收敛的本质与全景图：终止性、收敛性、合流性与最优性

### 1.1 四个极易混淆的底层概念

在讨论“怎么保证贪婪算法收敛”之前，必须先把编译器领域四个经常被混用、但数学定义完全不同的概念拆开。很多工程上的 Bug，正是源于以为“保证了 A 就等于保证了 B”。

- **终止性（Termination）**：算法是否会在**有限步骤**内停止，不会永远跑下去？
- **收敛性（Convergence）**：算法不断改变自身状态时，最终是否会到达一个**稳定状态（不动点）**或趋近某个极限，而不会在几个状态之间“打乒乓球”反复横跳？
- **合流性（Confluence）**：如果有多条合法的优化规则可以同时触发，**先执行规则 A 还是先执行规则 B**，最终能不能都化简到同一个结果？
- **最优性（Optimality）**：算法停下来时得到的那个稳定状态，是不是所有等价程序里**性能最好、代价最低（全局最优）**的那个？
- **确定性（Determinism）**：在完全相同的输入和配置下，今天跑和明天跑、单线程跑和多线程跑，编译器吐出的结果是否一模一样？（这在工业编译器测试与复现 Bug 时至关重要。）

> [!IMPORTANT] 核心结论
> **贪婪算法完全可能既终止、又收敛，甚至还具备确定性，但最终只卡在一个平庸的“局部最优解”里，或者高度依赖规则的执行顺序（不具备合流性）。** 这几个性质互相独立，必须分别设计与证明。

```mermaid
flowchart LR
    T["1. 终止性 Termination<br/>有限步内一定停下来"] -->|"排除无限循环"| C["2. 收敛性 Convergence<br/>到达稳定不动点，不振荡"]
    C -->|"加上顺序无关"| CF["3. 合流性 Confluence<br/>先A后B 与 先B后A 结果一致"]
    CF -->|"加上全局视野/特殊结构"| O["4. 最优性 Optimality<br/>不仅稳定唯一，还是全局最佳"]

    style T fill:#f0fdf4,stroke:#16a34a
    style C fill:#eff6ff,stroke:#2563eb
    style CF fill:#fefce8,stroke:#ca8a04
    style O fill:#fdf2f8,stroke:#db2777
```

### 1.2 七大常见收敛方法全景矩阵

在计算机科学与编译器工程中，让一个不断自我修改状态的系统“稳定下来”，主要有以下七类武器：

| 方法 | 核心原理 | 适用空间 | 典型编译器 / AI 场景 |
| :--- | :--- | :--- | :--- |
| **不动点迭代（Fixed-point）** | 反复应用状态变换，直到连续两轮状态完全一致（$F(S^*) = S^*$） | 离散 / 符号 | 数据流分析、IR Rewrite |
| **势函数法（Potential Function）** | 为程序状态定义一个有下界的离散指标 $\Phi(S)$，要求每次变换严格减小它 | 离散状态转移 | 贪婪重写、图化简、Lowering |
| **单调格迭代（Monotone Lattice）** | 把状态组织成偏序格结构，规定信息只能沿单一方向（只升不降）演进 | 有限高度抽象域 | 常量传播、活跃变量分析 |
| **Worklist 算法** | 维护待办队列，仅重算受到刚发生变换影响的局部节点 | 稀疏图加速 | SSA 优化、MLIR Greedy Driver |
| **梯度下降（Gradient Descent）** | 沿目标函数导数（下降）方向连续微调参数 | 连续实数空间 | 神经网络训练、连续超参调优 |
| **阻尼与松弛（Damping / Relaxation）** | 缩小每一步的更新步长（如 $x_{k+1} = (1-\alpha)x_k + \alpha f(x_k)$），抑制过冲振荡 | 数值迭代 | 线性求解器、周期性反馈控制 |
| **收益阈值与迭代上限（Budget）** | 收益小于 $\epsilon$ 或步数耗尽时强制止损退出 | 启发式 / 实时系统 | JIT 编译、自动调优（Autotuning） |

这些方法并不是互斥的，而是常常“组队出场”：例如在编译器里，我们通常用 **Worklist 算法**高效驱动**不动点迭代**，用**势函数法**或**单调格理论**在数学上证明它一定终止，再配一个**迭代上限（Budget）**做工程上的最后一道防线。

### 1.3 第一性原理：为什么“局部贪婪”天生不能保证收敛？

所谓**贪婪算法（Greedy Algorithm）**，就是在当前状态下，永远选择“眼下局部收益最大”的那个可行操作，做完立刻改写状态、不再回头。

让我们看一个 AI 编译器里最经典的真实翻车场景。假设你的编译器里有两条各自单独看都非常聪明的优化规则（Pattern）：

- **Pattern A（算子融合规则）**：从**减少片外显存（DDR/HBM）访存**的视角出发，发现 `Op A` 和 `Op B` 紧挨着，立刻把它们融合成 `Fused AB`，省去中间结果写回主存的巨大开销。
- **Pattern B（算子拆分规则）**：从**降低寄存器压力（Register Pressure）**的视角出发，发现 `Fused AB` 需要的硬件寄存器太多、快要溢出（Spill）了，立刻把它重新拆分成 `Op A` 和 `Op B`。

看看系统运行起来会发生什么：

```graphviz
digraph GreedyOscillation {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  S1 [label="状态 1: 分离状态\n[Op A] ---> [Op B]\n(低寄存器压力，但访存开销大)", fillcolor="#eff6ff", color="#2563eb"];
  S2 [label="状态 2: 融合状态\n[Fused AB]\n(访存开销小，但寄存器压力爆表)", fillcolor="#f0fdf4", color="#16a34a"];

  S1 -> S2 [label=" Pattern A: 融合 (降低访存)\n局部视角认为更优!", color="#16a34a", penwidth=1.8];
  S2 -> S1 [label=" Pattern B: 拆分 (减缓寄存器压力)\n局部视角也认为更优!", color="#dc2626", penwidth=1.8];
}
```

于是执行日志变成了无休止的死循环：

```text
A + B  --(Fuse)-->  AB  --(Split)-->  A + B  --(Fuse)-->  AB  --(Split)--> ...
```

**根本病灶在于**：Pattern A 和 Pattern B **各自使用了一套不同的评价标准**（一个看访存，一个看寄存器），整个系统缺乏一个**全局统一、严格单向的前进方向**。每条规则都在局部打自己的小算盘，合起来却在原地绕圈。

---

## 二、保证贪婪算法收敛的数学武器：势函数、良基序与不动点迭代

要根治上述的“打乒乓球”振荡，我们需要给所有优化规则套上一把全局统一的“度量尺”。

### 2.1 势函数（Potential Function）与良基关系（Well-founded Ordering）

假设整个程序（IR）的当前状态记为 $S$，我们构造一个函数 $\Phi$（读作 Phi）：

$$
\Phi(S): S \longrightarrow \mathbb{N}
$$

它把一个复杂的图/指令集合，映射成一个**非负整数**（例如 $0, 1, 2, \dots$）。最简单粗暴的例子就是“IR 里的指令/Op 总数”：

```cpp
uint64_t potential(const Graph& graph) {
    return graph.getNumOps();
}
```

接着立下一条铁律——**任何优化规则想要生效（提交修改），必须让新状态 $S_{k+1}$ 的势函数严格小于旧状态 $S_k$**：

$$
\Phi(S_{k+1}) < \Phi(S_k)
$$

```graphviz
graph PotentialStep {
  rankdir=LR;
  node [shape=circle, style="filled", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  p0 [label="Φ=10\n初始状态", fillcolor="#fee2e2", color="#dc2626"];
  p1 [label="Φ=7", fillcolor="#fefce8", color="#ca8a04"];
  p2 [label="Φ=5", fillcolor="#fefce8", color="#ca8a04"];
  p3 [label="Φ=3", fillcolor="#eff6ff", color="#2563eb"];
  p4 [label="Φ=2\n稳定不动点", fillcolor="#dcfce7", color="#16a34a"];

  p0 -- p1 [label=" -3", dir=forward, color="#16a34a", penwidth=1.8];
  p1 -- p2 [label=" -2", dir=forward, color="#16a34a", penwidth=1.8];
  p2 -- p3 [label=" -2", dir=forward, color="#16a34a", penwidth=1.8];
  p3 -- p4 [label=" -1", dir=forward, color="#16a34a", penwidth=1.8];
}
```

#### 为什么这样一定能停下来？—— 良基序（Well-founded Ordering）的威力

因为这里同时卡死了三个条件：
1. **离散非负**：$\Phi(S)$ 只能取非负整数 $\mathbb{N}$；
2. **严格下降**：每次成功变换至少让 $\Phi(S)$ 减少 $1$；
3. **存在下界**：$\Phi(S)$ 最小只能降到 $0$，绝不能变成负数。

哪怕你的系统里有 500 条复杂的贪婪优化规则，**哪怕你完全不知道优化器每一轮会先挑哪一条规则去执行**，只要初始状态的 $\Phi(S_0) = 100$，整个系统最多也只能发生 $100$ 次成功变换，随后**必然终止**！

把这种思想推广到一般数学理论，就是**良基关系（Well-founded Relation）**：在一个集合上如果不存在“无穷下降链（Infinite Descending Chain）” $x_0 > x_1 > x_2 > \cdots$，就称这个序关系是良基的。这正是**项重写系统（Term Rewriting System, TRS）**证明重写必定终止的黄金基石。

> [!WARNING] 初学者高频踩坑：实数下界 $\neq$ 有限步终止！
> 很多同学会问：“如果我用浮点数代表预估运行时间（Cost $\ge 0$），每次优化让 Cost 严格变小，是不是也能保证有限步终止？”
> **答案是不一定！** 考虑实数序列：
> $$1 \longrightarrow \frac{1}{2} \longrightarrow \frac{1}{4} \longrightarrow \frac{1}{8} \longrightarrow \cdots$$
> 这个序列**每一步都在严格下降**，而且**有下界 $0$**，但它永远走不到终点，可以跑无限步！
> **工程解法**：对于实数代价模型，必须引入**最小绝对/相对下降阈值 $\epsilon$**（例如规定必须比当前至少省 $1\%$ 或 $0.01\text{ ms}$ 才接受变换，等效于离散化），或者配合显式迭代预算。

### 2.2 复杂编译器如何设计势函数？

在真实的 AI 编译器（或传统编译器后端）里，**单纯数“Op 数量”往往是不够用的**。因为很多强力优化反而会**增加**指令数量：
- **Tiling（分块）**：把 1 个大矩阵乘拆成循环嵌套里的多个小块计算；
- **Loop Unrolling（循环展开）**：把 1 次循环体复制成 4 份消除跳转；
- **Double Buffering（双缓冲）**：把 1 次搬运拆成“异步预取 + 计算”两条指令，增加缓冲区管理 Op；
- **Layout Transformation（布局转换）**：为了迎合张量核（Tensor Core）硬件，在计算前后插入转置/打包（Pack/Unpack）算子。

如果用“Op 数量减少”当势函数，上述优化全都会被一刀毙命。工程上通常有两套高级方案：

#### 方案一：加权代价函数（Weighted Cost Function）

把各种互相冲突的物理目标（计算耗时、访存带宽耗时、Kernel 启动开销、寄存器溢出代价）统一折算成一个**统一量纲（如预估微秒数 / 硬件时钟周期）**的总代价函数：

$$
C(S) = \alpha T_{\text{compute}} + \beta T_{\text{memory}} + \gamma T_{\text{launch}} + \delta C_{\text{spill}}
$$

只要所有的 Pattern（无论是 Fusion、Split 还是 Tiling）都**服从同一套 Cost Model**，只有满足 $C(S_{\text{new}}) < C(S_{\text{old}}) - \epsilon$ 才允许生效，那么刚才“A 融合完 B 又拆回去”的闹剧就不可能发生——因为如果 `Fused AB` 的总代价确实比 `A + B` 低（例如 $45 + 4 \times \text{mem} + 12 \times \text{reg} < 60 + 10 \times \text{mem}$），拆分操作 $C(S_{\text{old}}) > C(S_{\text{new}})$ 会直接被拒绝！

> [!CAUTION] 代价模型稳定性警告（针对 JIT 与动态反馈编译器）
> 收敛性证明的前提是：**整个优化迭代过程中，Cost Model 是确定且静止的**。如果你在运行时 JIT 编译器里一边做多轮 Rewrite，一边用带有噪声的硬件实测延迟实时修改权重 $\alpha, \beta$，同一个状态前后两次算出来的 $C(S)$ 忽高忽低，收敛证明就会立刻失效！**正确工程实践**：在单轮图重写期间**冻结（Freeze）Cost Model**；直到下一轮重编译开始时再更新模型，并配合独立预算限制。

#### 方案二：字典序势函数（Lexicographic Potential）—— 编译器工程宝藏

很多时候，不同目标之间**根本没法合理地“加权相加”**（比如：“IR 合法性”和“减少 1 条 Copy 指令”怎么加权？1 条非法指令无论如何也不能用省 1000 条指令去换！）。此时最佳方案是直接规定**绝对优先级**，构造一个**多维非负整数元组**按字典序比较：

$$
\Phi(S) = \begin{pmatrix} N_{\text{illegal}} \\ N_{\text{unlowered}} \\ N_{\text{copy}} \\ N_{\text{instruction}} \end{pmatrix}
$$

**字典序的规则就像查英文字典**：先比第 1 个数；只有当第 1 个数完全相等时，才去比第 2 个数；以此类推。哪怕后面所有低优先级指标都大幅恶化（比如指令条数暴涨），只要前面最关键的高优先级指标严格变小了，这次变换就**合法且推进了系统前进**！

| 状态变化 $(N_{\text{illegal}}, N_{\text{unlowered}}, N_{\text{copy}}, N_{\text{inst}})$ | 是否允许 | 判定依据 |
| :--- | :---: | :--- |
| $(3, 5, 2, 10) \to (2, 8, 4, 20)$ | ✅ 允许 | 第 1 优先级 $3 \to 2$ 严格下降（哪怕指令翻倍也接受！） |
| $(2, 8, 4, 20) \to (2, 6, 5, 30)$ | ✅ 允许 | 第 1 优先级平局，第 2 优先级 $8 \to 6$ 严格下降 |
| $(2, 6, 5, 30) \to (2, 6, 3, 40)$ | ✅ 允许 | 前两项平局，第 3 优先级 $5 \to 3$ 严格下降 |
| $(2, 6, 3, 40) \to (3, 0, 0, 1)$ | ❌ 拒绝 | 第 1 优先级 $2 \to 3$ 上升，后三项归零也不行 |

在 C++17 中，标准库的 `std::tuple` 原生支持字典序比较，代码优雅到只需几行：

```cpp
#include <tuple>

auto potential(const IR& ir) {
    return std::tuple{
        countIllegalOps(ir),    // 第一优先级：消除非法算子
        countUnloweredOps(ir),  // 第二优先级：推进硬件 Lowering
        countCopyOps(ir),       // 第三优先级：消除多余数据搬运
        countInstructions(ir)   // 第四优先级：精简指令数
    };
}

bool shouldAccept(const IR& oldIR, const IR& newIR) {
    return potential(newIR) < potential(oldIR);
}
```

**数学保证**：只要元组长度固定（例如 4 维）且每一个分量都是非负整数 $\mathbb{N}$，数学定理可以严格证明**固定长度非负整数元组上的字典序依然是良基序**，绝不存在无穷下降链！

### 2.3 不动点迭代（Fixed-point）与 Worklist 增量算法

势函数回答了“为什么最终一定能停下”，而**不动点迭代（Fixed-point Iteration）**回答了“程序如何一轮轮自动跑到那个稳定状态”。

数学上，如果状态变换函数 $F$ 作用在状态 $S^*$ 上满足：

$$
F(S^*) = S^*
$$

即“再怎么拿规则去扫一遍，程序也不会再发生任何改变”，我们就称 $S^*$ 是一个**不动点（Fixed Point）**。

```mermaid
flowchart TD
    Start(["初始 IR 状态 S0"]) --> Find["扫描/从待办队列取出节点<br/>寻找可行的 Pattern 规则"]
    Find --> Check{"是否存在合法且让<br/>势函数/代价下降的变换?"}
    Check -->|"是 (Yes)"| Apply["执行 IR Rewrite<br/>将受影响的节点加入 Worklist"]
    Apply --> Find
    Check -->|"否 (No)"| Done(["达到不动点 Fixed Point<br/>F(S*) = S*"])

    style Start fill:#f8fafc,stroke:#64748b
    style Find fill:#eff6ff,stroke:#2563eb
    style Check fill:#fefce8,stroke:#ca8a04
    style Apply fill:#f0fdf4,stroke:#16a34a
    style Done fill:#dcfce7,stroke:#16a34a,stroke-width:2px
```

最朴素的写法是一个死循环套全量扫描：

```cpp
while (true) {
    bool changed = false;
    for (auto& pattern : patterns) {
        if (pattern.matchAndRewrite(ir)) {
            changed = true;
        }
    }
    if (!changed) break; // 这一轮没有任何修改，到达不动点
}
```

但这样写有致命的性能问题：哪怕图里有 $100,000$ 个算子，这一轮只在末尾改了 1 个节点，下一轮为了确认是否收敛，还是得重新扫描全部 $100,000$ 个节点！

于是编译器引入了 **Worklist（工作列表）算法**：核心哲学是**“没受变化影响的节点，绝对不重新分析”**。

```graphviz
digraph WorklistPropagation {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  A [label="节点 A\n(未修改，无需重算)", fillcolor="#f8fafc", color="#64748b"];
  B [label="节点 B\n(刚刚被 Pattern 重写!)", fillcolor="#fefce8", color="#ca8a04", penwidth=2];
  C [label="节点 C\n(未受影响，保持休眠)", fillcolor="#f8fafc", color="#64748b"];
  D [label="节点 D\n(依赖 B -> 重新入队!)", fillcolor="#eff6ff", color="#2563eb", penwidth=1.8];
  E [label="节点 E\n(同时依赖 B,C -> 重新入队!)", fillcolor="#eff6ff", color="#2563eb", penwidth=1.8];

  A -> B;
  A -> C;
  B -> D [label=" 受影响", color="#2563eb"];
  B -> E [label=" 受影响", color="#2563eb"];
  C -> E;
}
```

伪代码实现非常直观：

```cpp
Worklist worklist = collectAllNodes(ir);

while (!worklist.empty()) {
    auto node = worklist.pop();
    auto result = tryBestRewrite(node);
    if (!result.changed) continue;

    // 仅把受这次修改波及的节点（如 operand/user/parent）去重入队
    for (auto affected : result.affectedNodes) {
        worklist.pushIfAbsent(affected);
    }
}
```

> [!IMPORTANT] 关键澄清：Worklist 本身不保证收敛！
> 初学者常把 Worklist 当成收敛方法，这是错的。**Worklist 只是一个性能优化的调度器**。如果规则之间互相打架（比如 `B` 改完唤醒 `D`，`D` 改完又把 `B` 改回去再唤醒 `B`），Worklist 队列就会永远弹不空！真正让它停下来的，依然是背后的势函数或单调格理论。

### 2.4 扩展核心理论：项重写系统、临界对与纽曼引理

假设我们已经靠势函数保证了“无论怎么改，一定能停下来（终止性）”，是不是就可以高枕无忧了？看下面这张图：

```graphviz
digraph NonConfluent {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Init [label="初始 IR\n(如 A -> B -> C)", fillcolor="#f8fafc", color="#64748b"];
  X [label="稳定不动点 X\n(先执行融合规则 A)\nCost = 30", fillcolor="#dcfce7", color="#16a34a"];
  Y [label="稳定不动点 Y\n(先执行融合规则 B)\nCost = 50", fillcolor="#fee2e2", color="#dc2626"];

  Init -> X [label=" 路径 1: 先匹配 Rule A", color="#16a34a"];
  Init -> Y [label=" 路径 2: 先匹配 Rule B", color="#dc2626"];
}
```

两条路都“终止且收敛”了，但**先执行规则 A 得到性能极佳的 X，先执行规则 B 却得到了慢得多的 Y**！这就是编译器中臭名昭著的**非合流性（Non-Confluence）**与**相位顺序问题（Phase Ordering Problem）**。

在**项重写系统（Term Rewriting System, TRS）**理论中，如何证明一个系统不仅能停下，而且无论走哪条分叉路最终都能汇合到同一个**正规形（Normal Form，即唯一不动点）**呢？这就不得不提著名的 **Newman's Lemma（纽曼引理，也称菱形引理 Diamond Lemma）**：

$$
\text{终止性（Termination）} + \text{局部合流性（Local Confluence）} \implies \text{全局合流性（Confluence）}
$$

```graphviz
digraph NewmansLemma {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  S [label="初始状态 S\n(触发重叠冲突: Critical Pair)", fillcolor="#fefce8", color="#ca8a04"];
  X [label="一步重写后: X", fillcolor="#eff6ff", color="#2563eb"];
  Y [label="一步重写后: Y", fillcolor="#eff6ff", color="#2563eb"];
  NF [label="唯一正规形 Normal Form\n(多步重写后必然汇合)", fillcolor="#dcfce7", color="#16a34a", penwidth=1.8];

  S -> X [label=" Rule A (1步)", color="#2563eb"];
  S -> Y [label=" Rule B (1步)", color="#2563eb"];
  X -> NF [label=" 0或多步重写 ->*", style=dashed, color="#16a34a"];
  Y -> NF [label=" 0或多步重写 ->*", style=dashed, color="#16a34a"];
}
```

- **什么是临界对（Critical Pair）？** 就是同一段代码同时能匹配两条规则且**修改部位发生重叠**的那个瞬间产生的两个分叉结果 $(X, Y)$。
- **纽曼引理的工程启示**：只要你的规则集是终止的，你不需要去穷举几百万步之后是否汇合；你只需要检查所有的“一步重叠冲突（临界对）”，看看冲突产生的 $(X, Y)$ 能不能再经由几步重写重新聚到一起！如果全部局部冲突都能汇合，整个重写系统就拥有**全局唯一正规形**（彻底顺序无关）。

### 2.5 突破局部最优的六大策略（含 E-Graph 精讲）

死守“每一步势函数必须严格下降”，虽然能轻松证明收敛，但遇到下图中的“小山谷”就惨了——想要从当前的小洼地（Cost=110 的局部最优）跨到远处更深的大盆地（Cost=70 的全局最优），**中间必须先翻过一座山丘（Cost 短期恶化到 120）**：

```graphviz
digraph LocalOptimumEscape {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  S0 [label="原始 IR\nCost = 100", fillcolor="#f8fafc", color="#64748b"];
  S1 [label="Split 拆分后\nCost = 120 (短期退化!)", fillcolor="#fee2e2", color="#dc2626"];
  S2 [label="Tiling 分块后\nCost = 110 (仍在山腰)", fillcolor="#fefce8", color="#ca8a04"];
  S3 [label="重新 Fusion 后\nCost = 70 (全局更优!)", fillcolor="#dcfce7", color="#16a34a", penwidth=2];

  S0 -> S1 [label=" 单独看会被贪婪拒绝", color="#dc2626", style=dashed];
  S1 -> S2 [label=" 事务内部探索", color="#ca8a04", style=dashed];
  S2 -> S3 [label=" 事务提交: 70 < 100!", color="#16a34a", penwidth=1.8];
}
```

为了跨越这座“短期退化的山丘”，编译器和搜索领域发展出了六大经典技术：

| 技术手段 | 如何突破局部最优 | 如何保证依然能终止 |
| :--- | :--- | :--- |
| **Beam Search（束搜索）** | 每一层同时保留 $B$ 个候选状态（允许暂时的次优分支活下来） | 搜索深度有限 + 候选宽度 $B$ 固定 + 状态去重 |
| **Simulated Annealing（模拟退火）** | 以一定概率 $e^{-\Delta C / T}$ 接受变差的变换 | 温度 $T$ 单调降到 0 + 迭代次数预算 |
| **Tabu Search（禁忌搜索）** | 强制跳出当前邻域，并把刚走过的状态拉入短期“黑名单” | 禁忌表期限 + 最大迭代预算 |
| **Lookahead（前瞻搜索）** | 站在当前节点多往后推演 $k$ 步，看清连环收益再做决定 | 有限前瞻深度 $k$ |
| **Transactional Rewrite（事务式重写）** | 把“Split + Tiling + Fusion”打包成一个**原子事务**整体评估 | 事务内部探索有界，**每次提交事务必须严格降低全局势函数** |
| **E-Graph（等价图与等式饱和）** | **不删除旧写法**，把改写前后的所有等价表达同时塞进同一个紧凑图里 | 饱和停机（不再发现新等价类）或节点数/时间上限 |

> [!TIP] 深入扩展：为什么现代编译器都在热捧 E-Graph（等式饱和 Equality Saturation）？
> 传统贪婪重写的最大痛点是**破坏性（Destructive）**：一旦把 `x * 2` 改写成 `x << 1`，原来的 `x * 2` 就被擦掉了！如果后面发现 `x * 2 + x` 本来可以合并成 `x * 3`，此时已经错失良机。
> **E-Graph（Equivalence Graph，等价图）** 的天才之处在于“只加不删”：
> 1. **等式饱和（Equality Saturation）**：把所有等价的表达方式放进一个个 **e-class（等价类节点）** 里，应用规则时不断往等价类里**添加**新变体（非破坏性扩展），直到所有规则都再也产生不出新表达式（达到饱和），或者触及节点预算上限；
> 2. **统一萃取（Extraction）**：饱和之后，用整数线性规划（ILP）或树形代价模型，一次性从 E-Graph 储存的成千上万种等价方案中挑出全局代价最低的那一棵树。
> 这就用数据结构层面**彻底消除了重写规则的执行顺序依赖（Phase Ordering）**（代表工程如 Rust 的 `egg` 库、 Cranelift `egraph` 中端与多个 AI 张量图重写器）。

### 2.6 实战验证一：无势函数振荡 vs 字典序势函数收敛（可编译运行 C++17 实验）

下面这段独立的单文件 C++17 程序直观演示了两件事：（1）两个各自局部合理的规则如何导致无限振荡；（2）当使用 `std::tuple` 字典序势函数 + Worklist 时，即使 Lowering 过程让 **Op 总数量从 2 个膨胀到 4 个**，系统依然能严格单调收敛并达到不动点。

```cpp
// 文件名: exp1_potential_worklist.cpp
// 编译运行: g++ -std=c++17 -O2 -Wall -Wextra exp1_potential_worklist.cpp -o exp1 && ./exp1
#include <cstdint>
#include <iostream>
#include <queue>
#include <string>
#include <tuple>
#include <unordered_set>
#include <vector>

struct OpNode {
    int id;
    int level;       // 0=TensorOp, 1=PipelineOp
    bool isFused;    // 是否已完成融合
};

struct IRState {
    std::vector<OpNode> ops;

    // 字典序势函数：(未 Lower 的高层 Op 数, 未融合的 Op 数)
    // 补充维度：也可按 (TensorOp 数, 所有未完成态数, 未融合数) 组织，全为非负整数 -> 良基序
    std::tuple<uint64_t, uint64_t, uint64_t> potential() const {
        uint64_t tensorCount = 0;
        uint64_t pipelineCount = 0;
        uint64_t unfusedCount = 0;
        for (const auto& op : ops) {
            if (op.level == 0) tensorCount++;
            if (op.level <= 1) pipelineCount++;
            if (!op.isFused) unfusedCount++;
        }
        return {tensorCount, pipelineCount, unfusedCount};
    }
};

void runOscillationDemo() {
    std::cout << "=== 1. 无统一势函数：贪婪规则互斥导致死循环（截断前6步） ===\n";
    bool fused = false;
    for (int step = 0; step < 6; ++step) {
        if (!fused) {
            fused = true;
            std::cout << "Step " << step << ": [Pattern A: Fuse]   A + B -> AB\n";
        } else {
            fused = false;
            std::cout << "Step " << step << ": [Pattern B: Split]  AB -> A + B\n";
        }
    }
    std::cout << "结论：即使每个 Pattern 在各自局部指标上都“更优”，系统仍在两个状态间无限振荡。\n\n";
}

void runLexicographicWorklistDemo() {
    std::cout << "=== 2. 字典序势函数 + Worklist：允许 Op 数量膨胀，依然严格收敛 ===\n";
    IRState ir;
    ir.ops = {
        {0, 0, false}, // TensorOp 0
        {1, 0, false}, // TensorOp 1
    };

    std::queue<int> worklist;
    std::unordered_set<int> inQueue;
    auto pushIfAbsent = [&](int id) {
        if (inQueue.insert(id).second) worklist.push(id);
    };

    for (const auto& op : ir.ops) pushIfAbsent(op.id);

    auto printPotential = [](const auto& p) {
        std::cout << "(" << std::get<0>(p) << ", " << std::get<1>(p) << ", " << std::get<2>(p) << ")";
    };

    int step = 0;
    while (!worklist.empty()) {
        int id = worklist.front();
        worklist.pop();
        inQueue.erase(id);

        auto oldPot = ir.potential();
        IRState candidate = ir;
        std::string action;

        // 规则1（Lowering）：1 个 TensorOp 拆成 2 个 PipelineOp —— Op 总数翻倍！
        // 规则2（Fusion）：把未融合的 PipelineOp 标记为已融合
        if (candidate.ops[id].level == 0) {
            candidate.ops[id].level = 1;
            int newId = static_cast<int>(candidate.ops.size());
            candidate.ops.push_back({newId, 1, false});
            action = "Lower TensorOp#" + std::to_string(id) + " -> 2x PipelineOp (Op总数增加!)";
        } else if (candidate.ops[id].level == 1 && !candidate.ops[id].isFused) {
            candidate.ops[id].isFused = true;
            action = "Fuse PipelineOp#" + std::to_string(id);
        } else {
            continue;
        }

        auto newPot = candidate.potential();
        if (newPot < oldPot) {
            std::cout << "Step " << step++ << ": " << action << " | 势函数: ";
            printPotential(oldPot);
            std::cout << " -> ";
            printPotential(newPot);
            std::cout << " [接受]\n";

            ir = std::move(candidate);
            pushIfAbsent(id);
            for (size_t i = 0; i < ir.ops.size(); ++i) {
                if (ir.ops[i].level <= 1 && !ir.ops[i].isFused) {
                    pushIfAbsent(static_cast<int>(i));
                }
            }
        }
    }
    std::cout << "Worklist 清空，达到不动点！最终 Op 数量 = " << ir.ops.size() << "，最终势函数 = ";
    printPotential(ir.potential());
    std::cout << "\n";
}

int main() {
    runOscillationDemo();
    runLexicographicWorklistDemo();
    return 0;
}
```

**实机编译运行输出：**

```text
=== 1. 无统一势函数：贪婪规则互斥导致死循环（截断前6步） ===
Step 0: [Pattern A: Fuse]   A + B -> AB
Step 1: [Pattern B: Split]  AB -> A + B
Step 2: [Pattern A: Fuse]   A + B -> AB
Step 3: [Pattern B: Split]  AB -> A + B
Step 4: [Pattern A: Fuse]   A + B -> AB
Step 5: [Pattern B: Split]  AB -> A + B
结论：即使每个 Pattern 在各自局部指标上都“更优”，系统仍在两个状态间无限振荡。

=== 2. 字典序势函数 + Worklist：允许 Op 数量膨胀，依然严格收敛 ===
Step 0: Lower TensorOp#0 -> 2x PipelineOp (Op总数增加!) | 势函数: (2, 2, 2) -> (1, 3, 3) [接受]
Step 1: Lower TensorOp#1 -> 2x PipelineOp (Op总数增加!) | 势函数: (1, 3, 3) -> (0, 4, 4) [接受]
Step 2: Fuse PipelineOp#0 | 势函数: (0, 4, 4) -> (0, 4, 3) [接受]
Step 3: Fuse PipelineOp#2 | 势函数: (0, 4, 3) -> (0, 4, 2) [接受]
Step 4: Fuse PipelineOp#1 | 势函数: (0, 4, 2) -> (0, 4, 1) [接受]
Step 5: Fuse PipelineOp#3 | 势函数: (0, 4, 1) -> (0, 4, 0) [接受]
Worklist 清空，达到不动点！最终 Op 数量 = 4，最终势函数 = (0, 4, 0)
```

注意看 Step 0 和 Step 1：虽然第二维、第三维（以及总 Op 数）都**膨胀恶化**了，但第一维 `tensorCount` 从 $2 \to 1 \to 0$ 严格下降，所以字典序严格推进，最终势函数平稳停在 `(0, 4, 0)`！

---

## 三、MLIR Pattern 深度剖析：普通 Pattern vs Greedy Driver、匹配架构与复杂度

理解了通用理论，我们把镜头切进工业级编译器基础设施 **MLIR（Multi-Level Intermediate Representation）**。

### 3.1 破除最大误解：Pattern 是规则，Greedy 是执行策略

很多初学者在看 MLIR 代码时，会下意识以为存在两种写法不同的 Pattern：“普通 Pattern”和“贪婪 Pattern”。**这是错误的！**

**MLIR 将“重写规则的定义（Pattern）”与“如何调度执行这些规则（Driver）”彻底解耦了。** 同一份 `OpRewritePattern` 代码，可以交给不同的 Driver 去运行：

```mermaid
flowchart TD
    subgraph Rules["1. 规则定义层 (Pattern 作者编写)"]
        PA["Pattern A<br/>Match / Rewrite / Benefit"]
        PB["Pattern B<br/>Match / Rewrite / Benefit"]
        PC["Pattern C<br/>Match / Rewrite / Benefit"]
    end

    subgraph Freeze["2. 规则整理与索引层"]
        RPS["RewritePatternSet<br/>收集零散规则"]
        FRPS["FrozenRewritePatternSet<br/>按 Root Op 分组、按 Benefit 排序、编译 PDL 字节码"]
    end

    subgraph Drivers["3. 驱动执行层 (Pass 作者选择策略)"]
        D1["Walk Driver<br/>walkAndApplyPatterns()<br/>单遍遍历，不反复回炉，开销低"]
        D2["Greedy Driver<br/>applyPatternsGreedily()<br/>Worklist + 不动点迭代，反复优化新生成的 Op"]
        D3["Dialect Conversion<br/>applyPartial/FullConversion()<br/>以合法化 Legalization 为唯一目标，支持回滚"]
        D4["Custom Driver<br/>自定义搜索调度器 (如 Beam/DP)"]
    end

    PA & PB & PC --> RPS --> FRPS --> D1 & D2 & D3 & D4

    style D2 fill:#eff6ff,stroke:#2563eb,stroke-width:2px
```

看一段极简的 MLIR C++ Pattern 代码：

```cpp
struct RemoveAddZero : public OpRewritePattern<arith::AddIOp> {
    RemoveAddZero(MLIRContext* ctx)
        : OpRewritePattern(ctx, /*benefit=*/2) {}

    LogicalResult matchAndRewrite(arith::AddIOp op,
                                  PatternRewriter& rewriter) const override {
        if (!matchPattern(op.getRhs(), m_Zero()))
            return failure();
        rewriter.replaceOp(op, op.getLhs());
        return success();
    }
};
```

这个 `RemoveAddZero` 根本不知道自己等会儿会被谁调度。把同一个 `FrozenRewritePatternSet frozen(std::move(patterns))` 传给不同 Driver，就会展现截然不同的行为：

| 对比维度 | Walk Driver (`walkAndApplyPatterns`) | Greedy Driver (`applyPatternsGreedily`) |
| :--- | :--- | :--- |
| **Pattern 代码写法** | 完全相同 | 完全相同 |
| **按 Benefit 排优先级** | 支持 | 支持 |
| **反复访问被修改/新生成的 Op** | ❌ 否（单趟路过一次） | ✅ 是（默认自动入队继续化简） |
| **Worklist 与不动点迭代** | 无 | 有 |
| **调度额外开销** | 极低 | 较高（需维护队列、Listener 监听与 DCE/Folding） |
| **适用场景** | 简单一次性局部替换 | 多级连锁化简（Canonicalization / Algebraic Simplification） |

### 3.2 `PatternApplicator` 的真实匹配方式：索引 + Benefit 短路

很多人误以为 MLIR 的 Greedy Driver 是“把全图所有 Op 扫一遍，挑出全图收益最高的那一处改写”。**完全不是！** 它的真实运作机制是：**先从 Worklist 取出一个 Op，再在这个 Op 对应的候选列表里按 `Benefit` 从高到低短路试探**。

```graphviz
digraph PatternApplicator {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Op [label="Worklist 弹出当前 Op\n例如: arith.addi", fillcolor="#fefce8", color="#ca8a04", penwidth=1.8];

  subgraph cluster_table {
    label="PatternApplicator 按 Root Op 预先分桶索引";
    style="filled,rounded";
    color="#64748b";
    fillcolor="#f8fafc";

    B1 [label="arith.addi 专属桶 + 通用桶\n1. FuseMulAdd (Benefit=10)\n2. RemoveAddZero (Benefit=5)\n3. GenericSimplify (Benefit=2)\n4. SwapOperands (Benefit=1)", fillcolor="#eff6ff", color="#2563eb"];
    B2 [label="arith.muli 专属桶 (完全跳过!)\n- MulToShift (8)\n- RemoveMulOne (3)", fillcolor="#f1f5f9", color="#94a3b8"];
    B3 [label="linalg.matmul 专属桶 (完全跳过!)\n- TileMatmul (20)", fillcolor="#f1f5f9", color="#94a3b8"];
  }

  Res [label="短路匹配 (Short-circuit):\nFuseMulAdd (10) 匹配成功!\n立刻执行重写，后面 5/2/1 都不再试!", fillcolor="#dcfce7", color="#16a34a", penwidth=1.8];

  Op -> B1 [label=" O(1) 哈希索引定位", color="#2563eb"];
  B1 -> Res [label=" 优先规则成功即止", color="#16a34a"];
}
```

这里必须点破一个关键真相：**`PatternBenefit` 绝对不是真实硬件性能收益！**
当你写 `FuseMatmulAdd(..., benefit=100)` 和 `TileMatmul(..., benefit=50)` 时，`100` 和 `50` 只是告诉 `PatternApplicator` 谁先试谁后试的**规则优先级序号**。默认 Greedy Driver **既不查硬件延迟、也不算全图访存、更不看 SMEM/寄存器占用**。它本质上是一个**基于规则优先级的局部贪婪重写器**，而不是全局性能优化求解器。

### 3.3 Worklist 结构与 `PatternRewriter` Listener 契约

在 MLIR 源码（`GreedyPatternRewriteDriver.cpp`）中：
- **Worklist 不是按 Benefit 排序的最大堆**，而是一个支持 LIFO 顺序的容器（`SmallVector<Operation*>`）配合一个去重哈希索引（`DenseMap<Operation*, unsigned>`），保证同一个 Op 在等待期间不会重复塞进队列。
- 必须分清两套调度：
  1. **下一轮处理哪个 Op**：由 Worklist 弹出顺序决定；
  2. **当前 Op 用哪个 Pattern**：由该 Op 桶内的 `PatternBenefit` 决定。

为什么 MLIR 规定在 `matchAndRewrite` 里**绝不能绕过 `PatternRewriter` 直接手动删改 Op**？看下面这条消息链：

```mermaid
flowchart LR
    M["Pattern 匹配成功"] --> R["调用 rewriter.replaceOp / eraseOp"]
    R --> L["Driver 内部 Listener 捕获变更事件"]
    L --> W["自动把新生成 Op、Operand 定义者、User 使用者<br/>和父级 Op 压回 Worklist"]
    W --> N["下一轮循环自动跟进连锁优化"]
```

如果绕过 `PatternRewriter` 私自修改 IR，Listener 就会“失聪”，不仅漏掉后续优化，还会让 Driver 内部维护的指针索引与 Worklist 状态彻底崩溃。

### 3.4 Greedy Driver 时间复杂度严谨推导

因为 Pattern 允许编写任意复杂的 C++ 匹配逻辑，MLIR 无法承诺统一的绝对时间复杂度，但我们可以用符号精确拆解一个单轮 Worklist 模型的复杂度：

- $N$：初始 IR 中的 Op 数量；
- $P$：注册的 Pattern 总数；
- $K$：单个 Op 最多命中的候选 Pattern 数量；
- $M$：单次 `match()` 检查的最大开销；
- $R$：整个过程中**成功触发**的 Rewrite 次数；
- $D$：每次成功 Rewrite 触发的最大周边节点重新入队数；
- $C$：单次成功重写与维护 Worklist 的平均开销。

1. **Pattern 预处理复杂度**：按 Op 类型分桶后再按 Benefit 排序（暂不计 PDL/Interface 展开），复杂度为 $O(\sum_t P_t \log P_t)$（简化写为 $O(P\log P)$）。注册 1000 个 Pattern 时，只要分桶均匀，单个 Op 面对的 $K$ 依然很小。
2. **单个 Op 匹配开销**：最好第 1 个就中（$O(M)$）；最坏全部试完才失败（$O(KM)$）。**官方严禁在 Canonicalization Pattern 中遍历整个 Region**，正是因为那会把 $M$ 从 $O(1)$ 拖垮成 $O(N)$！
3. **总匹配与重写复杂度**：初始入队 $N$ 个 Op，每次成功重写最多追加入队 $D$ 个，总弹出次数 $W \le N + RD$，因此简化模型为：

$$
T = O\Big(P\log P + (N + RD)KM + RD + RC\Big)
$$

- **理想线性复杂度 $O(N)$ 的条件**：匹配只看局部固定邻居（$M=O(1)$）、同类型规则有限（$K=O(1)$）、每次改写影响有限（$D=O(1)$）、重写总次数与规模成正比（$R=O(N)$）。
- **退化为 $O(N^2)$ 的真实陷阱**：如果某个常量或核心张量被 $O(N)$ 个后续算子使用（扇出极大，Fan-out $= O(N)$），每次改写都把全部 User 重新入队（$D = O(N)$），且发生 $R = O(N)$ 次改写，即使有 Worklist 也会立刻退化成 $O(N^2)$！

### 3.5 收敛与最优性的双重极限（附拟阵理论扩展）

#### 极限一：MLIR 不会自动替你证明收敛
在 MLIR 中，哪怕你给 `Pattern A: Add(x, x) -> Mul(x, 2)` 设了 `benefit = 100`，给 `Pattern B: Mul(x, 2) -> Add(x, x)` 设了 `benefit = 1`，只要它们在同一个 `FrozenRewritePatternSet` 里，运行起来依然是死循环——因为当 IR 变成 `Mul(x, 2)` 时，Pattern A 根本匹配不上，只能眼睁睁看着 Pattern B 把它变回去！

源码 `GreedyRewriteConfig` 中的默认保护机制也常让初学者踩坑：

| 配置项 | 默认值 | 真实含义与常见误区 |
| :--- | :---: | :--- |
| `maxIterations` | `10` | **外层大循环**最多跑 10 轮——**绝不是 Pattern 最多执行 10 次！** 如果在单轮内层 Worklist 队列里发生振荡，外层根本等不到第 2 轮就会一直卡死在内层！ |
| `maxNumRewrites` | `-1` | 默认**不限制**单轮成功重写次数！复杂工程 Pass 强烈建议显式设定预算（如 `config.setMaxNumRewrites(10000)`）。 |
| `setHasBoundedRewriteRecursion()` | `false` | Pattern 作者手写的“承诺声明”，不是编译器自动完成的数学证明。 |

#### 极限二：MLIR Greedy 也不保证全局最优（及拟阵理论边界）
看下面这个 4 算子线性融合反例：已知硬件资源限制每个融合 Kernel 最多容纳 2 个算子，各融合边收益为：`AB = 9`, `BC = 10`, `CD = 9`。

```graphviz
digraph GreedySuboptimal {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_greedy {
    label="方案一：局部最大收益贪婪 (总收益 = 10)";
    style="filled,rounded";
    color="#ca8a04";
    fillcolor="#fefce8";

    gA [label="A (孤立)", fillcolor="#f8fafc", color="#64748b"];
    gBC [label="Fused BC\n收益 = 10", fillcolor="#fde68a", color="#ca8a04", penwidth=1.8];
    gD [label="D (孤立)", fillcolor="#f8fafc", color="#64748b"];
    gA -> gBC -> gD;
  }

  subgraph cluster_opt {
    label="方案二：全局最优解 (总收益 = 9 + 9 = 18!)";
    style="filled,rounded";
    color="#16a34a";
    fillcolor="#f0fdf4";

    oAB [label="Fused AB\n收益 = 9", fillcolor="#dcfce7", color="#16a34a", penwidth=1.8];
    oCD [label="Fused CD\n收益 = 9", fillcolor="#dcfce7", color="#16a34a", penwidth=1.8];
    oAB -> oCD;
  }
}
```

哪怕贪婪算法拥有“全图视野”去挑最肥的 `BC(10)`，一旦合并了 `BC`，就把 `AB` 和 `CD` 全堵死了，最终总收益只有 $10$，远逊于 `AB + CD` 的 $18$！

> [!NOTE] 扩展精讲：为什么 Kruskal 最小生成树用贪婪就能全局最优，而 Kernel Fusion 不行？
> 贪婪算法能够证明全局最优，要求问题必须具备严格的数学结构：
> 1. **贪心选择性质（Greedy Choice Property）**：存在一个全局最优解，恰好包含当前这一步贪婪选出的元素；
> 2. **最优子结构（Optimal Substructure）**：做出贪婪选择后，剩下的子问题最优解拼起来依然是原问题的全局最优解；
> 3. **交换论证（Exchange Argument）与拟阵（Matroid）结构**：任意假设最优解里没选当前贪婪项，都能证明把最优解里的某一项“替换”成贪婪项后结果不会变差。最小生成树（边集构成图拟阵）满足这一条件，而“互有冲突的算子融合划分”**不构成拟阵**，因此贪婪算法天然失去最优性保证。

### 3.6 MLIR 用不用滑动窗口？SSA Use-Def DAG 匹配与 PDL

默认 MLIR Greedy Driver **不用**传统的线性“滑动窗口”算法，而是同时利用两种结构：
1. **SSA Use-Def 数据流图匹配**：哪怕 `%0 = Mul(%a, %b)` 和真正用它的 `%3 = Add(%0, %c)` 之间隔了 100 条无关指令（线性位置不相邻），因为 SSA 记录了精确的“谁定义了 `%0`”，`op.getLhs().getDefiningOp<arith::MulIOp>()` 只需 **$O(1)$ 直接跨越中间所有无关 Op 精准抓到 Producer**！

```graphviz
digraph SSAMatchingVsWindow {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  op0 [label="%0 = arith.muli %a, %b", fillcolor="#eff6ff", color="#2563eb", penwidth=1.8];
  op1 [label="%1 = arith.addi %x, %y\n(无关指令)", fillcolor="#f8fafc", color="#94a3b8"];
  op2 [label="%2 = arith.subi %m, %n\n(无关指令)", fillcolor="#f8fafc", color="#94a3b8"];
  op3 [label="%3 = arith.addi %0, %c", fillcolor="#eff6ff", color="#2563eb", penwidth=1.8];

  op0 -> op1 -> op2 -> op3 [label=" 文本顺序", style=dotted, color="#94a3b8"];
  op3 -> op0 [label=" getDefiningOp() 沿 SSA 边\nO(1) 直接飞跃无关指令匹配!", color="#2563eb", penwidth=1.8];
}
```

2. **进阶加速——共享匹配树与 PDL/PDLL**：如果几十个原生 C++ Pattern 都去检查 `Add -> Mul -> Constant 0/1/2`，会重复执行大量相同的 `dyn_cast` 判断。MLIR 的 **PDL（Pattern Description Language）与 PDLL** 可以把声明式 Pattern 编译成字节码，利用类似**决策树（Decision Tree / Discrimination Network）**的思想提取并复用公共匹配前缀，大幅减少重复判定。

---

## 四、“有记忆、能衍生、可回溯”的搜索架构：滑动窗口、Rolling Horizon、DFS、DP 与 Beam Search

在讨论编译器优化时，很多人常听说一种“滑动算法”——据说它**有记忆、能衍生新分支，还能在发现走错路时回溯之前的编译器决策**。

这里必须先正本清源：**纯数学与算法教材里的“经典滑动窗口（Sliding Window）”本身绝没有决策回溯能力！** 大家口中具备这种强大能力的，实际上是工程上将 **Rolling Horizon Optimization（滚动时域优化）+ Bounded Backtracking（有限回溯）+ Beam Search（束搜索）+ Memoization（记忆化）** 组合起来的一套局部搜索架构。

### 4.1 原始滑动窗口：利用重叠实现增量计算

先看最原始的滑动窗口。假如我们要检查连续 3 个算子的某种累加性质：窗口 `[A, B, C]` 滑到 `[B, C, D]` 时，中间的 `B` 和 `C` 是完全重叠的。于是计算公式变成：

$$
S_{i+1} = S_i - a_i + a_{i+k}
$$

- **它所谓的“记忆”**：只是记住上一格窗口算出来的临时数值（如 `sum`），从而把暴力 $O(NK)$ 的重算降到 $O(N)$；
- **它在传统编译器中的对应物**：就是经典的**窥孔优化（Peephole Optimization）**——拿着一个固定大小的小窗口沿着线性机器指令滑过去，匹配连续的两三条指令并替换（比如删掉冗余的 `MOV R1, R0; MOV R0, R1`）。它记不住历史决策树，也没法后悔。

### 4.2 滚动时域优化（Rolling Horizon）+ 有限回溯：真正会“局部反悔”的滑动搜索

要把滑动窗口升级成能**反悔历史决策**的编译器优化器，核心是把整个算子序列切分成动态移动的四个区域：

```graphviz
digraph RollingHorizon {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_frozen {
    label="1. 已冻结区 (Committed)";
    color="#64748b"; fillcolor="#f8fafc"; style="filled,rounded";
    A [label="Op A\n永久确定", fillcolor="#e2e8f0", color="#64748b"];
  }
  subgraph cluster_back {
    label="2. 局部回溯缓冲区 (Rollback Buffer)";
    color="#ca8a04"; fillcolor="#fefce8"; style="filled,rounded";
    B [label="Op B\n临时决策可推翻!", fillcolor="#fde68a", color="#ca8a04"];
  }
  subgraph cluster_win {
    label="3. 当前前瞻搜索窗口 (Lookahead)";
    color="#2563eb"; fillcolor="#eff6ff"; style="filled,rounded";
    C [label="Op C", fillcolor="#dbeafe", color="#2563eb"];
    D [label="Op D", fillcolor="#dbeafe", color="#2563eb"];
    E [label="Op E", fillcolor="#dbeafe", color="#2563eb"];
  }
  subgraph cluster_future {
    label="4. 未来未探索区";
    color="#94a3b8"; fillcolor="#f8fafc"; style="filled,rounded";
    F [label="Op F...", fillcolor="#f1f5f9", color="#94a3b8"];
  }

  A -> B -> C -> D -> E -> F;
}
```

它的运行节奏和贪婪算法完全不同：
1. **窗口内算全盘，但只提交一小步（Commit Horizon < Window Size）**：哪怕当前窗口里 `A, B, C, D` 一口作气算出了一个临时融合方案，编译器只把最左边的决策暂时定下来或放进“回溯缓冲区”；
2. **随窗口右移重新打开历史**：当窗口往右滑入新算子 `D, E` 时，允许把缓冲区里尚未永久冻结的旧决策（比如刚暂定的 `BC` 融合）重新拆开、与新进来的算子重新组合比较——如果发现 `AB + CD` 总收益 $18 > 10$，就**立刻推翻之前的 `BC` 决策**！

### 4.3 “记忆与衍生”的四层状态管理 vs DFS 回溯

要在搜索过程中真正实现“记忆、衍生与回溯”，状态数据结构通常包含四个层级：
1. **State Cache（状态缓存 / Memoization）**：记住已经评估过代价的 IR 状态，下次再从别的路径撞到同一个状态时直接查表，避免重复跑昂贵的硬件代价模型；
2. **Decision History（决策历史）**：记录当前状态是如何一步步选出来的（父状态指针 + 当步决策）；
3. **Checkpoint（状态检查点）**：允许退回某一步时把现场还原；
4. **Search Frontier（搜索前沿队列）**：存放所有“衍生出来但还没探索完”的候选分支。

那么，这种带窗口的搜索和**深度优先遍历（DFS Backtracking）**有什么区别？
- **DFS 是一条道走到黑再退回来**：在递归树里不断试错、`rollback()` 现场、试下一条支路。假设每步有 $b$ 个选项、总共有 $N$ 步决策，完整 DFS 的复杂度是灾难性的指数级 **$O(b^N)$**（例如 $4^{20} \approx 1.1\text{ 万亿}$ 种方案！）。
- **滑动窗口 + 有限深度 DFS 是互补关系**：**滑动窗口决定“一次看多远”（限制深度为常数 $W$），DFS 决定“怎么把这 $W$ 步遍历完”**。这样复杂度骤降为 **$O(N \cdot b^W)$**——只要窗口 $W$ 固定，整体耗时只随程序长度 $N$ 线性增长，但代价是窗口以外永久冻结的部分可能错过全局最优。

### 4.4 它与动态规划（DP）的本质区别

初学者最容易把“DFS 记忆化 + 历史回溯”和“动态规划（DP）”混为一谈。二者的核心分水岭在于：

- **DFS 回溯**：是为了撤销刚才试错的决定，去探索其他没走过的树枝；
- **动态规划（DP）**：核心根本不是回溯试错，而是**合并等价子问题（重叠子问题 + 最优子结构）**！

只要两条不同的优化顺序（比如“先 Fusion 再 Tiling”与“先 Tiling 再 Fusion”）最终产生了未来收益完全等价的同一个中间状态 $S$，DP 就把这两条路合并成表里的同一格，后续所有问题只求一次解：

```graphviz
digraph DPMerge {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  S0 [label="初始状态", fillcolor="#f8fafc", color="#64748b"];
  F [label="分支 1: 先做 Fusion", fillcolor="#eff6ff", color="#2563eb"];
  T [label="分支 2: 先做 Tiling", fillcolor="#eff6ff", color="#2563eb"];
  S [label="等价中间状态 S\nDP 合并两条路径，查表只算一次!", fillcolor="#dcfce7", color="#16a34a", penwidth=2];

  S0 -> F -> S [label=" 再 Tiling"];
  S0 -> T -> S [label=" 再 Fusion"];
}
```

对于前文线性算子链 `A -> B -> C -> D` 的融合问题（每个 Kernel 最多融合 $2$ 个相邻算子），用动态规划只需设 $dp[i]$ 为前 $i$ 个算子的最大融合收益，写出极其简洁的 $O(N)$ 状态转移方程：

$$
dp[i] = \max\Big( dp[i-1],\;\; dp[i-2] + \text{benefit}(i-1, i) \Big)
$$

计算结束后，沿着提前记好的 `parent[i]` 指针倒推回起点取出具体分组方案——注意，这在 DP 里叫 **Solution Reconstruction（解的恢复）**，和搜索里的“推翻重来式回溯”完全不是一回事！

**那为什么编译器不全部用 DP 求解？**
因为真实 NPU 上，前面选的 Layout、SMEM 分配和双缓冲状态会直接改变后面算子的代价！一旦出现跨步强耦合，状态维度立刻爆炸成 `dp[opIndex][layout][smemState][tileConfig]`，**维度灾难（Curse of Dimensionality）**会让状态数 $S$ 比直接搜索还要大得多。

### 4.5 Beam Search（束搜索）与五大搜索算法全景对比

如果既嫌贪婪太短视（每层只留 1 个状态），又跑不起完整 DFS 和高维 DP，工程上最接近“有记忆、能衍生、低开销”的明星算法就是 **Beam Search（束搜索）**：
- **核心机制**：在搜索树的每一层，把保留下来的前 $B$（Beam Width，束宽）个最有潜力的状态各自衍生出新子状态，然后统一打分排序，**只留下最好的前 $B$ 个进入下一层**。
- 当 $B = 1$ 时，Beam Search 退化为纯贪婪算法；当 $B = \infty$ 时，退化为广度优先穷举。典型简化复杂度为 $O(NBb\log(B+1))$。
- **标准 Beam Search 的局限**：被淘汰出前 $B$ 名的状态会被直接丢弃；若要赋予它真正的任意历史回溯能力，需要配合 Checkpoint 档案或使用 **Beam Stack Search** 变体。

```graphviz
graph SearchTreeCompare {
  rankdir=TB;
  node [shape=circle, style="filled", fontname="sans-serif", fontsize=10, width=0.35, fixedsize=true, label=""];

  subgraph cluster_greedy {
    label="1. Greedy (B=1)\n只留一条路，最快但易陷局部最优";
    color="#64748b"; fillcolor="#f8fafc"; style="filled,rounded";
    g0 [fillcolor="#2563eb"]; g1 [fillcolor="#2563eb"]; g2 [fillcolor="#cbd5e1"];
    g3 [fillcolor="#2563eb"]; g4 [fillcolor="#cbd5e1"];
    g0 -- g1 -- g3; g0 -- g2; g1 -- g4;
  }

  subgraph cluster_beam {
    label="2. Beam Search (B=2)\n每层留 B 个种子不断衍生";
    color="#2563eb"; fillcolor="#eff6ff"; style="filled,rounded";
    b0 [fillcolor="#2563eb"]; b1 [fillcolor="#2563eb"]; b2 [fillcolor="#2563eb"];
    b3 [fillcolor="#cbd5e1"]; b4 [fillcolor="#2563eb"]; b5 [fillcolor="#2563eb"];
    b0 -- b1; b0 -- b2; b1 -- b3; b1 -- b4; b2 -- b5;
  }

  subgraph cluster_dfs {
    label="3. DFS 回溯\n逐枝触底后退回重试 (O(b^N))";
    color="#ca8a04"; fillcolor="#fefce8"; style="filled,rounded";
    d0 [fillcolor="#ca8a04"]; d1 [fillcolor="#ca8a04"]; d2 [fillcolor="#ca8a04"];
    d3 [fillcolor="#ca8a04"]; d4 [fillcolor="#ca8a04"];
    d0 -- d1 -- d3; d1 -- d4; d0 -- d2;
  }

  subgraph cluster_dp {
    label="4. Dynamic Programming\n等价状态合并成 DAG 只算一次";
    color="#16a34a"; fillcolor="#f0fdf4"; style="filled,rounded";
    p0 [fillcolor="#16a34a"]; p1 [fillcolor="#16a34a"]; p2 [fillcolor="#16a34a"]; p3 [fillcolor="#16a34a"];
    p0 -- p1 -- p3; p0 -- p2 -- p3;
  }
}
```

汇总对比如下（设决策深度 $N$，平均分支数 $b$，窗口宽 $W$，束宽 $B$，DP 有效状态数 $S$）：

| 算法 | 记忆的内容 | 回溯能力 | 简化时间复杂度 | 全局最优保证 |
| :--- | :--- | :--- | :--- | :--- |
| **Greedy** | 仅当前状态 | ❌ 无 | $O(Nb)$ | ❌ 通常不能 |
| **传统 Sliding Window** | 窗口内累计计算值 | ❌ 默认无 | 增量更新时可达 $O(N)$ | 视问题而定 |
| **DFS Backtracking** | 当前递归调用栈 | ✅ 完整撤回试错 | $O(b^N)$ | ✅ 完整搜索时能 |
| **Dynamic Programming** | 等价子问题最优值 | ✅ 解的恢复（Reconstruction） | $O(Sb)$ | ✅ 满足最优子结构时能 |
| **Beam Search** | 每层前 $B$ 个候选状态 | ⚠️ 仅保留少数平行分支 | $O(NBb\log(B+1))$ | ❌ 通常不能（但远强于贪婪） |
| **Rolling Window Search** | 局部历史缓冲 + 前瞻候选 | ✅ 有限区间可推翻重来 | $O(Nb^W)$ | ❌ 通常不能（兼顾速度与修正） |

### 4.6 编译器中真正的 IR 回溯工程实现（最硬核的部分）

在玩具算法题里，“回溯”只需一句 `visited[i] = false`；但在真实的 MLIR / LLVM 编译器里，改写一次 IR 会同时撕裂 SSA Use-Def 链、增删 Block/Region、让 Dominance/Liveness 分析缓存全部作废，因此**真正的 IR 现场回滚是编译器工程最难的部分之一**。工程上有四大派系：

1. **Snapshot（快照克隆）**：直接调用类似 MLIR 的 `Operation::clone()` 复制一份 IR 沙盒去试错，赢了提交、输了 `erase()`。优点是**绝对安全、隔离性 100%**；缺点是每次复制整块 IR 具有 $O(N)$ 时空开销。
2. **Undo Log（事务撤销日志）**：类似数据库 WAL 日志，记录每一步正向动作（插了哪个 Op、改了哪个 Attribute、换了哪个 Operand），回滚时按逆序一一还原。理论回滚复杂度仅 $O(M)$（仅与改动量有关），但要同步维护好 SSA 生命周期、分析缓存与 Rewriter Listener，工程复杂度极高。
3. **Persistent Data Structure（持久化数据结构）**：借鉴函数式语言，新旧版本共享所有未改变的子树节点，回溯只需把根指针切回旧版本即可。但 MLIR 原生 IR 是可变内存对象，需要自己在搜索层抽象一层轻量表示。
4. **Decision Trace（决策轨迹树）—— AI 编译器最优解**：在搜索阶段**根本不去真正改动沉重的 MLIR IR**！只在内存中维护轻量的决策链节点（如 `S1 = Tile(32,64)` $\to$ `S2 = S1 + Fuse(Add,Relu)`），把 Cost Model 跑在轻量搜索状态上；直到整场搜索结束，**只对唯一胜出的那条路线执行一次真正的 MLIR Rewrite 与 Lowering**！

> [!TIP] MLIR 内置的回溯机制与工业界标杆参考
> - **MLIR Dialect Conversion Rollback Mode**：配置 `config.allowPatternRollback = true` 时，Driver 会延迟删除与替换操作，一旦某条 Lowering 路走入无法合法化的死胡同，便撤回已执行的 Pattern 换另一条路（注意：它是为了**找到合法路径**，不是为了性能最优，且官方提示非必要请关闭以节省开销）。
> - **MLIR Transform Dialect `transform.alternatives`**：通过局部作用域 Clone 实现多条调度序列尝试失败后的回滚（默认选中第一条成功序列）。
> - **真实 AI 编译器实践**：**Halide Autoscheduler (2019/2021)** 使用 Beam Search + 部分调度记忆化 + 冻结策略；**TVM Ansor** 使用进化搜索从历史调度衍生新个体并复用历史实测记录。两者核心都是 **Decision Trace + 状态记忆化 + Search**。

### 4.7 实战验证二：算子链融合五种搜索策略横向对比（可编译运行 C++17 实验）

让我们用一段独立可编译运行的 C++17 代码，在同一个算子链 `A -> B -> C -> D -> E -> F`（边融合收益 `{9, 10, 9, 2, 8}`，单 Kernel 上限 2 算子）上同台竞技：**贪婪算法 vs 动态规划 DP vs Beam Search vs 窗口=3 滚动搜索 vs 窗口=4 滚动搜索**！

```cpp
// 文件名: exp2_fusion_search.cpp
// 编译运行: g++ -std=c++17 -O2 -Wall -Wextra exp2_fusion_search.cpp -o exp2 && ./exp2
#include <algorithm>
#include <iostream>
#include <string>
#include <vector>

struct Solution {
    int totalGain = 0;
    std::vector<std::string> groups;
};

// 1. 局部最大收益贪婪算法
Solution solveGreedy(const std::vector<std::string>& ops, const std::vector<int>& edgeGain) {
    int n = static_cast<int>(ops.size());
    std::vector<bool> used(n, false), fusedWithNext(n, false);
    std::vector<int> order(n - 1);
    for (int i = 0; i < n - 1; ++i) order[i] = i;
    std::sort(order.begin(), order.end(), [&](int a, int b) {
        return edgeGain[a] > edgeGain[b];
    });

    int gain = 0;
    for (int idx : order) {
        if (!used[idx] && !used[idx + 1] && edgeGain[idx] > 0) {
            used[idx] = used[idx + 1] = true;
            fusedWithNext[idx] = true;
            gain += edgeGain[idx];
        }
    }

    Solution sol{gain, {}};
    for (int i = 0; i < n; ++i) {
        if (fusedWithNext[i]) {
            sol.groups.push_back("[" + ops[i] + "+" + ops[i + 1] + "]");
            ++i;
        } else {
            sol.groups.push_back("[" + ops[i] + "]");
        }
    }
    return sol;
}

// 2. 动态规划 DP（O(N) 求解全局最优 + 解恢复）
Solution solveDP(const std::vector<std::string>& ops, const std::vector<int>& edgeGain) {
    int n = static_cast<int>(ops.size());
    std::vector<int> dp(n + 1, 0);
    std::vector<bool> takePair(n + 1, false);

    for (int i = 2; i <= n; ++i) {
        int skipCost = dp[i - 1];
        int pairCost = dp[i - 2] + edgeGain[i - 2];
        if (pairCost > skipCost) {
            dp[i] = pairCost;
            takePair[i] = true;
        } else {
            dp[i] = skipCost;
        }
    }

    std::vector<std::string> revGroups;
    for (int i = n; i >= 1;) {
        if (i >= 2 && takePair[i]) {
            revGroups.push_back("[" + ops[i - 2] + "+" + ops[i - 1] + "]");
            i -= 2;
        } else {
            revGroups.push_back("[" + ops[i - 1] + "]");
            i -= 1;
        }
    }
    std::reverse(revGroups.begin(), revGroups.end());
    return {dp[n], revGroups};
}

// 3. Beam Search（束搜索，每层保留前 B 个分支状态）
Solution solveBeamSearch(const std::vector<std::string>& ops, const std::vector<int>& edgeGain, int beamWidth) {
    struct BeamState {
        int pos;
        int gain;
        std::vector<std::string> groups;
    };
    int n = static_cast<int>(ops.size());
    std::vector<BeamState> beam = {{0, 0, {}}};

    while (true) {
        bool allDone = true;
        std::vector<BeamState> nextCandidates;
        for (const auto& st : beam) {
            if (st.pos >= n) {
                nextCandidates.push_back(st);
                continue;
            }
            allDone = false;
            auto s1 = st;
            s1.groups.push_back("[" + ops[st.pos] + "]");
            s1.pos += 1;
            nextCandidates.push_back(std::move(s1));

            if (st.pos + 1 < n) {
                auto s2 = st;
                s2.gain += edgeGain[st.pos];
                s2.groups.push_back("[" + ops[st.pos] + "+" + ops[st.pos + 1] + "]");
                s2.pos += 2;
                nextCandidates.push_back(std::move(s2));
            }
        }
        if (allDone) break;

        std::sort(nextCandidates.begin(), nextCandidates.end(), [](const BeamState& a, const BeamState& b) {
            if (a.gain != b.gain) return a.gain > b.gain;
            return a.pos > b.pos;
        });
        if (static_cast<int>(nextCandidates.size()) > beamWidth) {
            nextCandidates.resize(beamWidth);
        }
        beam = std::move(nextCandidates);
    }

    auto bestIt = std::max_element(beam.begin(), beam.end(), [](const BeamState& a, const BeamState& b) {
        return a.gain < b.gain;
    });
    return {bestIt->gain, bestIt->groups};
}

// 4. 滚动时域搜索（Rolling Horizon：每次看 windowSize 个算子，但仅永久提交首步决策）
Solution solveRollingWindow(const std::vector<std::string>& ops, const std::vector<int>& edgeGain, int windowSize) {
    int n = static_cast<int>(ops.size());
    std::vector<std::string> committed;
    int totalGain = 0;
    int cursor = 0;

    while (cursor < n) {
        int end = std::min(n, cursor + windowSize);
        int len = end - cursor;

        std::vector<int> localDp(len + 1, 0);
        std::vector<bool> localPair(len + 1, false);
        for (int i = 2; i <= len; ++i) {
            int skip = localDp[i - 1];
            int pair = localDp[i - 2] + edgeGain[cursor + i - 2];
            if (pair > skip) {
                localDp[i] = pair;
                localPair[i] = true;
            } else {
                localDp[i] = skip;
            }
        }

        std::vector<bool> isPairStart(len, false);
        for (int i = len; i >= 1;) {
            if (i >= 2 && localPair[i]) {
                isPairStart[i - 2] = true;
                i -= 2;
            } else {
                i -= 1;
            }
        }

        if (isPairStart[0]) {
            committed.push_back("[" + ops[cursor] + "+" + ops[cursor + 1] + "]");
            totalGain += edgeGain[cursor];
            cursor += 2;
        } else {
            committed.push_back("[" + ops[cursor] + "]");
            cursor += 1;
        }
    }
    return {totalGain, committed};
}

void printSol(const std::string& name, const Solution& s) {
    std::cout << name << " | 总收益 = " << s.totalGain << " | 分组: ";
    for (size_t i = 0; i < s.groups.size(); ++i) {
        std::cout << s.groups[i] << (i + 1 < s.groups.size() ? " -> " : "");
    }
    std::cout << "\n";
}

int main() {
    std::vector<std::string> ops = {"A", "B", "C", "D", "E", "F"};
    std::vector<int> edgeGain = {9, 10, 9, 2, 8};

    printSol("1. 贪婪算法 (Greedy)           ", solveGreedy(ops, edgeGain));
    printSol("2. 动态规划 (DP, 全局最优)     ", solveDP(ops, edgeGain));
    printSol("3. 束搜索 (Beam Width = 2)     ", solveBeamSearch(ops, edgeGain, 2));
    printSol("4. 滚动窗口 (Window Size = 3)  ", solveRollingWindow(ops, edgeGain, 3));
    printSol("5. 滚动窗口 (Window Size = 4)  ", solveRollingWindow(ops, edgeGain, 4));
    return 0;
}
```

**实机编译运行输出：**

```text
1. 贪婪算法 (Greedy)            | 总收益 = 18 | 分组: [A] -> [B+C] -> [D] -> [E+F]
2. 动态规划 (DP, 全局最优)      | 总收益 = 26 | 分组: [A+B] -> [C+D] -> [E+F]
3. 束搜索 (Beam Width = 2)      | 总收益 = 26 | 分组: [A+B] -> [C+D] -> [E+F]
4. 滚动窗口 (Window Size = 3)   | 总收益 = 18 | 分组: [A] -> [B+C] -> [D] -> [E+F]
5. 滚动窗口 (Window Size = 4)   | 总收益 = 26 | 分组: [A+B] -> [C+D] -> [E+F]
```

**实验结果揭示的深刻直觉**：当滚动窗口只有 `3` 时，它只能同时看见 `A, B, C`，于是短视地挑中了 `B+C(10)` 并冻结了 `[A]`；而一旦把前瞻窗口扩大到 `4`（看见 `A, B, C, D`），它立刻看穿了 `[A+B]+[C+D]=18 > 10` 的协同效应，提交 `[A+B]` 后滑入下一步，一举斩获与全局最优 DP 相同的 `26` 分！

---

## 五、有环图（LLVM）vs 看似无环的 MLIR：图结构辨析与复杂 IR 分层优化

来到最容易让编译器学习者困惑的问题：**LLVM IR 经常是“有环图”，面对有环图怎么保证优化收敛？MLIR 为什么看起来是“有向无环图（DAG）”和 LLVM 不一致？如果 MLIR 里出现了嵌套 `Region` 和 `func.func`，又该怎么优化？**

### 5.1 破除前提误解：编译器里的“五种完全不同的图”

首先必须纠正一个流传很广的误解：
**MLIR 并不一定是 DAG，LLVM IR 也并不一定有环！** 更关键的是：**“被编译的程序里有没有环”**和**“编译器优化过程会不会陷入死循环”**，是两件彻底独立的事情！

同一个程序在编译器内部同时投影出五种完全不同的图结构：

| 图结构 | 节点是谁 | 边代表什么 | 允许有环吗？ |
| :--- | :--- | :--- | :--- |
| **CFG（控制流图）** | 基本块（Basic Block） | 运行时的跳转路线（`br`, `cond_br`） | ✅ 允许（循环回边） |
| **DFG（数据流图）** | 操作 / 指令 | 数据依赖关系 | 视建模方式而定 |
| **SSA Use-Def 图** | Value / Operation | 值的定义与读取引用关系 | ✅ 可以有环（PHI / 反馈） |
| **IR 层级包含树** | Module / Func / Region / Block / Op | 容器嵌套隶属关系 | ❌ 严格无环（树结构） |
| **Optimization State Graph（优化状态演化图）** | 不同版本的 IR | 编译器的某次 Rewrite 变换 | ❌ 必须避免（否则无限振荡） |

即使你优化的程序是一段纯顺序执行、绝无循环的 DAG 计算图，只要优化规则打架，**优化状态图**依然可以无限转圈；反过来，即使程序是一个包含嵌套 `while(true)` 死循环的业务代码，编译器依然可以在 1 毫秒内做完分析并优雅收工！

### 5.2 为什么 LLVM IR 会同时出现 CFG 环和 SSA 环？

对于 C++ 的 `for (int i = 0; i < n; ++i) s += i;`，转成 LLVM IR 后会同时暴露两种“环”：
1. **CFG 中的环**：`body` 末尾用 `br label %header` 跳回循环头，产生一条**回边（Back Edge）**；
2. **SSA Use-Def 中的环（循环携带依赖 Loop-carried Dependency）**：
   `%i = phi i32 [0, %entry], [%i.next, %body]` 依赖 `%i.next`，而 `%i.next = add i32 %i, 1` 又反过来依赖 `%i`！

```graphviz
digraph LLVMCyclicSSA {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_loop {
    label="LLVM SSA Use-Def 环 (Loop-carried Dependency)";
    color="#2563eb"; fillcolor="#eff6ff"; style="filled,rounded";

    zero [label="初始值 0 (来自 %entry)", fillcolor="#f8fafc", color="#64748b"];
    phi [label="PHI 指令: %i\n根据来源块选择值", fillcolor="#dbeafe", color="#2563eb", penwidth=1.8];
    add [label="%i.next = add %i, 1", fillcolor="#dbeafe", color="#2563eb", penwidth=1.8];

    zero -> phi;
    phi -> add [label=" 本轮使用 %i"];
    add -> phi [label=" 回边喂给下一轮 %i (跨迭代依赖!)", color="#ca8a04", penwidth=2];
  }
}
```

为什么这不构成逻辑死锁？因为 **SSA（静态单赋值）约束的是“静态代码里每个名字只有一个定义位置”，而不是“运行时只能执行一次”**。如果把循环沿时间轴展开成 $i_0 \to i_1 \to i_2 \to \dots$，数据流永远只从“过去迭代”流向“未来迭代”，绝不违反因果律。

### 5.3 MLIR 为什么看起来像 DAG？`SSACFG Region` vs `Graph Region`

MLIR 之所以看起来像“无环 DAG”，秘密在于**高层结构化封装**：
在 MLIR 的 `scf`（Structured Control Flow）方言里，上面那个循环写成了单个 `scf.for` Operation，并用 `iter_args` 和 `scf.yield` 显式表达循环携带变量：

- **站在 `func.func` 外层看**：`scf.for` 就像一个普通函数调用节点，输入初始值、吐出最终结果，外层的 SSA 图**干干净净、毫无回边**！
- **点开 `scf.for` 内部的 `Region` 看**：循环携带的语义依然安全地保留在 `iter_args` $\to$ `scf.yield` 的跨迭代约定里——**环并没有消失，只是被 MLIR 优雅地折叠进了抽象容器里**！

更进一步，MLIR 官方语言规范其实支持两种能力远超 LLVM IR 的 Region 模型：

| Region 类型 | 支配关系与执行语义 | 能表达什么？ |
| :--- | :--- | :--- |
| **`SSACFG Region`** | 要求基本块之间存在标准控制流与支配（Dominance）关系，用 **`BlockArgument`（块参数）** 等价取代 LLVM 的 `PHI` 指令 | 通用 C/C++ 控制流、循环分支、CFG 回边（与 LLVM 表达力完全等价） |
| **`Graph Region`** | **不要求同一 Block 内按顺序支配执行**，允许同一 Block 内部出现直接的“A 用 B、B 用 A”环形数据依赖！ | **硬件电路寄存器反馈、流式数据流图（Stream DFG）、可重构数据流 NPU 反馈通路**（普通 LLVM IR 反而不容易直接表示） |

```graphviz
digraph MLIRRegions {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_ssacfg {
    label="1. SSACFG Region (BlockArgument 替代 PHI)";
    color="#2563eb"; fillcolor="#eff6ff"; style="filled,rounded";
    br0 [label="entry: cf.br ^hdr(0)", fillcolor="#f8fafc", color="#64748b"];
    hdr [label="^hdr(%i: i32)\n(BlockArgument)", fillcolor="#dbeafe", color="#2563eb"];
    body [label="^body: %next = addi %i, 1\ncf.br ^hdr(%next)", fillcolor="#dbeafe", color="#2563eb"];
    br0 -> hdr -> body;
    body -> hdr [label=" 控制流回边", color="#ca8a04", penwidth=1.8];
  }

  subgraph cluster_graph {
    label="2. Graph Region (硬件/数据流反馈环)";
    color="#ca8a04"; fillcolor="#fefce8"; style="filled,rounded";
    reg [label="%a = hw.register(%b)\n(延迟 1 个硬件周期)", fillcolor="#fde68a", color="#ca8a04"];
    inc [label="%b = hw.increment(%a)", fillcolor="#fde68a", color="#ca8a04"];
    reg -> inc [label=" %a"];
    inc -> reg [label=" %b (Feedback!)", color="#dc2626", penwidth=1.8];
  }
}
```

所以说：**MLIR 的核心优势不是“它没有环”，而是“它可以精准控制在哪一个抽象层次才把环暴露出来”**（经典 Lowering 路径：`linalg/affine` $\to$ `scf` $\to$ `cf` $\to$ `llvm dialect` $\to$ `LLVM IR`）。

### 5.4 有环图上 LLVM 如何保证数据流分析收敛？单调格、Widening 与 Tarjan SCC

在有环图（例如循环 CFG）上做分析时，因为节点互相依赖，**不能直接拓扑排序一步算完**。LLVM / Clang 的经典解法是**在抽象域上跑单调不动点迭代**：

1. **有限高度格（Finite-Height Lattice）+ 单调传递函数**：
   以常量传播为例，每个变量的抽象状态只允许沿着偏序格**单向向上爬**：
   - 底元素 $\bot$（Unknown：尚无信息） $\to$ 具体常量 `Const(0)` $\to$ 顶元素 $\top$（Overdefined：非确定常量）。
   - 如果循环 `while(true) ++i` 第一次进来时 `i = Const(0)`，走一圈回边传来 `i = Const(1)`，通过合并算子 $\operatorname{join}(\text{Const}(0), \text{Const}(1)) = \top$，状态立刻封顶为 $\top$！**程序在现实里能跑一万年，但编译器的分析只需 2~3 步就瞬间收敛！**
2. **无限高度抽象域的杀手锏 —— Widening（拓宽）与 Narrowing（收窄）**：
   如果做“区间分析”，循环中可能会出现 $[0,0] \to [0,1] \to [0,2] \to [0,3] \to \cdots$ 的无限上升链。此时编译器引入 **Widening 算子**：一旦检测到上界在回边上连续膨胀，直接果断将其拓宽跳变到 $[0, +\infty]$，用牺牲局部精度换取**极速停机**；收敛后再视情况用一轮 **Narrowing** 稍微收紧边界恢复精度。
3. **复杂有环图的高效加速 —— Tarjan SCC 缩点成 Condensation DAG**：
   对于任意带环的有向依赖图，先用 $O(V+E)$ 的 **Tarjan 算法**找出所有**强连通分量（SCC，彼此互相可达的最大环团）**，把每个 SCC 缩成一个超级节点——**缩完点后的图必然是一个严格的 DAG（Condensation DAG）**！

```graphviz
digraph TarjanSCC {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_raw {
    label="原始有环图";
    color="#64748b"; fillcolor="#f8fafc"; style="filled,rounded";
    A -> B;
    B -> C [color="#ca8a04", penwidth=1.6];
    C -> D [color="#ca8a04", penwidth=1.6];
    D -> B [label=" 内部环", color="#ca8a04", penwidth=1.6];
    D -> E -> F;
  }

  subgraph cluster_dag {
    label="SCC 缩点后变成严格 Condensation DAG";
    color="#16a34a"; fillcolor="#f0fdf4"; style="filled,rounded";
    nA [label="A", fillcolor="#eff6ff", color="#2563eb"];
    nSCC [label="SCC {B, C, D}\n(内部跑 Worklist 到不动点)", fillcolor="#fde68a", color="#ca8a04", penwidth=1.8];
    nE [label="E", fillcolor="#eff6ff", color="#2563eb"];
    nF [label="F", fillcolor="#eff6ff", color="#2563eb"];
    nA -> nSCC -> nE -> nF [label=" 拓扑序单向推进", color="#16a34a"];
  }
}
```

于是求解策略变成：**SCC 之间按拓扑序单向推进，只有 SCC 内部才运行 Worklist 不动点迭代**。假设每个状态最多上升 $H$ 次，整体复杂度可控制在 $O((V + HE)C)$。

### 5.5 分析收敛 $\neq$ 变换收敛：LLVM `InstCombine` 如何防死循环？

注意区分：**“分析（Analysis）”只算标签不改代码，靠有限格保证收敛；而“变换（Transformation）”会真实增删指令！**
在 LLVM 的 `InstCombine`（功能最接近 MLIR Canonicalizer 的局部重写 Pass）里，如果一条规则尝试把计算“跨过 `PHI` 节点推到循环前驱块”，极易在循环回边上引发永无止境的指令复制与搬移振荡。因此 `InstCombine` 源码中专门写了 **Backedge 防重入检查**，结合**单向 Canonical Form（规范化方向）约定**（比如规定永远把 `x + x` 归一到 `x * 2` 或反之，绝不双向互转），才能确保优化变换本身不死循环。

### 5.6 涉及 `Region` 与 `func.func` 的 MLIR 代码到底该怎么分层优化？

面对套了多层 `scf.for`、`Region` 和多个 `func.func` 的复杂 MLIR 程序，千万不要试图把它们全部打平塞进同一张大图里！MLIR 的核心法宝是**分层优化（Hierarchical Optimization）**——在不同视图下采用不同策略：

1. **策略一：把 `Region` 当作一个原子黑盒节点**
   在 `scf.for` 外层消除连续两个相同的幂等算子 `ReLU(ReLU(x)) -> ReLU(x)`，根本不需要关心 `scf.for` 里面套了多少层循环，直接在外层 Block 的 SSA DAG 上用 Greedy Pattern 瞬间化简！
2. **策略二：递归深入 `Region` 内部做局部优化与 LICM**
   进入 `scf.for` 内部，对里面的纯计算消除 `x + 0`（Greedy Pattern），再用 **LICM（循环不变量外提）** 把不依赖循环变量且无副作用的计算搬到 `scf.for` 外面去。**编译器不需要消除循环，只要证明变换不破坏循环语义即可**。
3. **策略三：跨越 `Region` 边界的通用数据流分析（MLIR Interface 机制）**
   如果要证明“初值为 `7`、循环体每次都做 `+ 0`，那么循环结束返回值恒等于 `7`”，就必须穿透 `scf.for` 边界去追踪 `BlockArgument` 和 `scf.yield`。MLIR 不可能把所有方言硬编码进通用求解器，而是靠一套优雅的 **Operation Interfaces（操作接口契约）** 把不同层次的控制流统一起来：

```mermaid
flowchart TD
    Ops["各种异构算子<br/>scf.for | cf.br | func.call | 自定义 npu.pipeline"] -->|"各自实现语义接口"| Ifaces["MLIR 统一接口层<br/>RegionKindInterface (SSACFG/Graph)<br/>RegionBranchOpInterface (进出 Region 传值)<br/>CallOpInterface / CallableOpInterface<br/>MemoryEffectOpInterface / LoopLikeOpInterface"]
    Ifaces --> Solver["DataFlowSolver 通用数据流引擎<br/>状态管理 · 依赖追踪 · Worklist · 不动点"]
    Solver --> Clients["上层分析服务<br/>稀疏条件常量传播 (SCCP) | 活跃性分析 | 死代码分析"]

    style Ifaces fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style Solver fill:#f0fdf4,stroke:#16a34a
```

4. **多 `func.func` 相互递归的环怎么处理？**
   建立 **Call Graph（调用图）**，用 Tarjan 算法提取相互递归函数的 **SCC**，为每个函数维护一张**函数摘要（Function Summary：是否读写内存、返回值抽象格）**跑摘要不动点；做函数内联（Inlining）时则设置递归深度与代码膨胀预算。
5. **工程上的 `PassManager` 嵌套调度**：
   利用 `pm.nest<mlir::func::FuncOp>()` 隔离各函数优化范围（不仅可多线程并行，还改善局部性），并按 `canonicalize -> cse -> licm -> canonicalize` 顺序组合；因为内部和外部优化会互相创造新机会（Analysis Invalidation），必要时在外层对关键 Pass 做多阶段迭代。

---

## 六、AI / 可重构数据流 NPU 编译器架构落地指南

把前面所有理论全部收束到真实工程落地——假设你正在开发一款面向可重构数据流 NPU（包含 `SCORE`、`TCORE`、`SMEM`、`DMA` 与 `RVV` 等异构执行单元）的 MLIR 编译器，应该如何避免落入“一切皆 Greedy Pattern”的陷阱？

### 6.1 任务—算法精准选型表

**不要为了复用 MLIR Pattern 基础设施，而强迫所有优化都使用贪婪策略！** 应当按照问题的数学本质选型：

| 编译器核心任务 | 最适合的求解算法 | 底层原因 |
| :--- | :--- | :--- |
| **消除冗余 Op / Canonicalization** | MLIR Greedy Rewrite | 纯局部性质，易于通过单向规则设计势函数保证终止 |
| **跨方言合法化降级（Lowering）** | MLIR Dialect Conversion | 有明确的目标合法集合（Legal Target）与类型转换契约 |
| **常量传播 / 活跃性分析** | Worklist + 单调格（`DataFlowSolver`） | 有限高度格保证有环图也能快速到达最小不动点 |
| **线性算子链融合** | 动态规划（DP） | 存在无后效性边界约束时，能 $O(NK)$ 求出全局最优 |
| **复杂 DAG 融合 / Tile / Layout 联合寻优** | **Decision Trace + Beam / 滚动搜索 + Cost Model** | 决策强耦合、无法一步看清，需保留多候选与局部反悔空间 |
| **SMEM 片上内存分配** | Linear Scan / Graph Coloring | 存在生命周期与存储块碎片冲突 |
| **指令与流水线调度** | List Scheduling / Modulo Scheduling | 数据依赖 + 物理端口资源 + 循环间隔（II）约束 |
| **复杂等价表达式去重化简** | E-Graph（等式饱和） | 彻底摆脱规则顺序依赖（Phase Ordering） |

### 6.2 六层解耦的优化器架构 & NPU 四层图模型

对于高难度的 NPU 编译器，**强烈建议将“策略搜索（Decision）”与“IR 改写（Rewrite）”彻底解耦**，并在 IR 抽象层级上严格隔离四种不同性质的图：

```mermaid
flowchart TD
    subgraph Arch["一、解耦的优化器六层架构"]
        D["1. Optimization Driver (Worklist · 不动点 · 迭代预算)"] --> S["2. Optimization Strategy (Greedy / Beam / Rolling Search / DP)"]
        S --> G["3. Candidate Generator (Fusion / Split / Tiling / Layout)"]
        S <--> CM["4. Cost Model (Latency · SMEM · Register · 利用率)"]
        G & CM --> LC["5. Legality & Convergence Controller<br/>(硬件合法性校验 + 势函数/重复状态检查 + 接受或回滚)"]
        LC --> RW["6. IR Rewriter (PatternRewriter 执行改写并通知受影响节点)"]
    end

    subgraph NPULayers["二、可重构 NPU 编译器四层 IR 图模型"]
        L1["第一层: Tensor 计算图<br/>纯计算 DAG -> 算子融合、Tiling、Layout 分析"] --> L2["第二层: 单次 SCORE Pipeline 内部图<br/>若硬件无内部反馈，在 Op::verify() 中用 O(V+E) 强制校验为 DAG!"]
        L2 --> L3["第三层: 跨 Pipeline 循环调度<br/>SCF + 循环携带依赖 + Double Buffer / 软件流水线"]
        L3 --> L4["第四层: Runtime / RISC-V 控制流<br/>配置、等待完成事件状态机、通用 CFG + 副作用分析"]
    end

    style LC fill:#fefce8,stroke:#ca8a04
    style L2 fill:#eff6ff,stroke:#2563eb
```

> [!TIP] 架构点睛：`Op::verify()` 强制守卫 + 跨层隔离
> 如果你的硬件设计规定“一个 `npu.pipeline` 严格对应一次 `SCORE` 无反馈组合执行”，最聪明的做法是在 `PipelineOp::verify()` 里直接用 $O(V+E)$ 的拓扑排序做**环检测与端口校验**！一旦在 Dialect 边界通过 Verifier 守住了“内部必为 DAG”的契约，后续几十个针对 Pipeline 内部拓扑调度、端口映射的优化 Pass 就彻底卸下了“会不会出现控制流环”的包袱；而跨执行的状态反馈，则清晰地留在第三层 `SCF` 循环或第四层异步事件图里处理。

---

## 七、核心理论知识地图与开发者自查清单

### 7.1 面向编译器开发者的必学理论阶梯

| 理论基石 | 重要程度 | 在编译器里解决的真实问题 |
| :--- | :---: | :--- |
| **Fixed-point Theory（不动点理论）** | ★★★★★ | 科学定义什么是优化完成的“稳定状态” |
| **Well-founded Ordering & Potential Function** | ★★★★★ | 证明任意贪婪重写规则集“有限步必停” |
| **Monotone Lattice Theory（单调格理论）** | ★★★★★ | 保证有环 CFG/Region 上的数据流分析必定收敛 |
| **Term Rewriting & Confluence（纽曼引理）** | ★★★★★ | 排查规则冲突，降低优化结果对执行顺序的依赖 |
| **Abstract Interpretation & Widening** | ★★★★☆ | 处理无限循环与无限上升抽象域的收敛与精度平衡 |
| **Heuristic Search & E-Graph** | ★★★★☆ | 突破贪婪局部最优陷阱与 Phase Ordering 死锁 |

### 7.2 动手自查题（检验是否真正吃透）

1. **为什么说“Worklist 算法本身不保证收敛”？** 如果你在 MLIR 中发现 Pass 卡死在 `applyPatternsGreedily`，并且确认 `maxIterations = 10` 没有被突破，问题可能出在哪里？
2. **如果某个 Lowering 规则把 1 个高层 Op 拆成了 5 个底层 Op，Op 总数暴增，还能用势函数证明它一定会停下来吗？** 该如何构造这个函数？
3. **为什么给互逆规则 `Add(x, x) <-> Mul(x, 2)` 分别设置 `benefit = 100` 和 `benefit = 1` 依然会无限循环？** 应该怎么修？
4. **“有记忆、能衍生、可回溯”的滚动搜索和动态规划（DP）里的 `parent` 指针回溯，在本质上有什么区别？** 在真实编译器里如何低成本实现回溯而不每次 `Operation::clone()` 整张 IR？
5. **在没有修改任何代码的情况下，为什么一个包含 `while(true)` 死循环的 C++ 函数，编译器的常量传播与可达定义分析却能在有限步内稳稳停下来？**

<details>
<summary>点击展开自查题参考答案要点</summary>

1. **Worklist 只是减少重复扫描的调度容器**；若内层队列弹出某 Op 重写后反复唤醒邻居（例如两条互逆规则无限循环），外层循环根本没机会进入第 2 轮，因此 `maxIterations = 10` 拦不住内层无限震荡。必须设置 `maxNumRewrites` 预算并消除规则集内的环。
2. **可以！** 使用**字典序势函数（`std::tuple`）**，把“高层未下沉 Op 数量”放在最高优先级维度，把“底层 Op 数量”放在低优先级维度；只要最高优先级严格减小，总 Op 数增加依然严格推进良基序，必然有限步停机。
3. **`PatternBenefit` 只是同一根 Op 匹配多个规则时的“排序优先级”**，当 IR 变成 `Mul(x, 2)` 时，优先级为 100 的 `Add` 规则根本不匹配，于是优先级为 1 的规则必然触发并把它变回 `Add(x, x)`。必须规定唯一规范化方向（Canonical Form，如统一保留左移或乘法之一），彻底删除逆向规则。
4. **DP 的“回溯”叫解的恢复（Solution Reconstruction）**，前提是子问题已全部求得最优并合并，只是倒推找路径；而**滚动搜索的回溯**是撤销临时局部试错、重新打开窗口尝试其他分支。在真实 AI 编译器中，最佳工程实践是 **Decision Trace**——仅在轻量的调度决策树上搜索和分支衍生，获胜后再一次性做真实 MLIR Rewrite。
5. 因为编译器做的是**抽象解释（Abstract Interpretation）**而非具体执行：分析状态在**有限高度的格**上单调上升（例如从 $\bot \to \text{Const}(0) \to \top$），一旦穿过循环回边遇到不同值，Join 算子瞬间把状态升到顶元素 $\top$ 并保持不变，从而在 2~3 轮迭代内达到不动点。

</details>
