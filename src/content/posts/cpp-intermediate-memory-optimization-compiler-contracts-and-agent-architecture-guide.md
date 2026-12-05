---
author: hqu-little-boy
pubDatetime: 2026-12-05T05:30:00Z
title: C++ 中间内存优化、编译器语义契约与 Agent 时代算子编译器架构完全教程
featured: false
draft: false
tags:
  - C++
  - 编译原理
  - 编译器优化
  - AI编译器
  - MLIR
  - 算子融合
  - 语义契约
  - Agent
  - 教程
description: 面向编译原理初学者与 AI/NPU 编译器开发者的系统深度教程。从“a + b + c 是否会自动消除中间内存”这一经典问题出发，彻底辨析标量寄存器复用与容器/Tensor 中间 Buffer 消除的本质差异，拆解 In-place 原地计算、Loop/Operator Fusion 算子融合、C++ 表达式模板、RVO/Move 语义的底层机理与访存账本；进一步映射到 AI 编译器的 Bufferization、Memory Planning 与 Dataflow 融合第一性原理；随后深入大型数组与缓存变换场景，系统建立合法性（Legality）、收益（Profitability）、策略（Policy）与决策权（Authority）四层优化边界模型，解析机制与策略分离、图编译器 vs 算子编译器的设计哲学，以及 IR 中 Constraint / Hint / Permission 的契约表达；最后剖析 Agent 时代如何将“封闭固化的优化 Pass”拆解为“正交数学与硬件原语 + 确定性编译器核心 + Profiler 闭环”的现代算子编译器架构。全文对每个首次出现的专业术语均附零门槛解释，并配备 12 张 Graphviz 与 Mermaid 可视化图表。
---

> **导读**：在编写高性能 C++ 代码或开发 AI/NPU 编译器时，一个看似简单却直击编译器设计本质的问题是：
>
> **“写下 `d = a + b + c`，编译器会自动帮我消掉中间内存吗？还是必须手写原地修改（`+=`）或显式融合？”**
>
> 沿着这个问题往下深挖，你会连续撞上编译器工程中最核心的四层追问：
>
> 1. **技术机制层**：基本类型（如 `int`）和大型对象（如 `Vector` / `Tensor`）在编译器眼里有什么根本区别？`In-place` 原地计算、`Loop Fusion` 循环融合、`Expression Templates` 表达式模板、`RVO / Move` 语义分别在消除“分配”还是消除“访存”？
> 2. **AI 编译器映射层**：在 MLIR 等多层编译器中，一个中间 SSA Value（如 `%0`）究竟如何一步步落地成独立 Buffer、复用 Buffer，还是不落内存的寄存器/硬件数据流？
> 3. **优化边界与语义契约层**：面对大型数组和缓存变换（Cache Blocking / Tiling / DMA 双缓冲），即使某项优化**语义合法**，编译器就一定“有权”偷偷做吗？图编译器和算子编译器在“自动优化”与“显式控制”之间如何划分职责？
> 4. **Agent 时代架构演进层**：传统编译器将人类总结的规则固化在封闭的 Pass 里，这是否反而限制了搜索空间的上界？在 Agent 能够推导数学关系（如 Online Softmax）和生成代码的今天，算子编译器应该保留什么、拆解什么、暴露什么？
>
> 本教程面向希望系统打通 **C++ 底层性能 $\to$ AI 编译器核心 $\to$ 编译器架构哲学** 的学习者。**文中每个首次出现的专业名词都会给出通俗解释**，并配备 **12 张 Graphviz 与 Mermaid 可视化图表**，帮助你建立完整而清晰的编译器知识图谱。
>
> 如果你想配合本博客的其他专题延伸学习，可以参考：
>
> - [《MLIR Destination-Passing Style（DPS）与 Bufferization 完全指南》](/posts/mlir-dps-destination-passing-style-and-bufferization-guide/)
> - [《MLIR 算子融合、Phase Ordering 与 LLVM TrailingObjects 指南》](/posts/mlir-operator-fusion-phase-ordering-and-llvm-trailing-objects-guide/)
> - [《编译器指令调度与数值语义契约指南》](/posts/compiler-instruction-scheduling-and-numerical-semantics-contract-guide/)
> - [《DSL 到 MLIR Pipeline vs Func 编译器架构指南》](/posts/dsl-to-mlir-pipeline-vs-func-compiler-architecture-guide/)
> - [《贪婪优化收敛性、MLIR Pattern 机制与搜索回溯完全指南》](/posts/greedy-convergence-mlir-pattern-sliding-search-and-cyclic-ir-complete-tutorial/)

---

## 目录（Table of contents）

---

## 零、初学者前置核心名词速查表（Primer）

在正式开始之前，先快速过一遍下文高频出现的术语。**不必死记硬背——正文中每一个概念首次出场时，都会结合代码和图示做直观解释。**

| 术语 / 缩写 | 英文全称 | 零门槛通俗解释 |
| :--- | :--- | :--- |
| **标量与张量** | Scalar vs. Vector / Tensor | **标量**是单个数字（如 `int a = 3`）；**向量/数组/张量**是成批排列的一组数字（如包含 100 万个浮点数的矩阵），需要向内存申请一块连续空间（Buffer）来存放。 |
| **寄存器与主存** | Register vs. Main Memory (DRAM) | **寄存器**是 CPU/NPU 核心内部速度极快但容量极小（几十到几百字节）的“手边工作台”；**主存/片外显存**是容量很大但读写慢几十上百倍的“大仓库”。 |
| **中间 Buffer** | Intermediate Buffer | 连续计算（如 `(a + b) + c`）中，为了暂存第一步 `a + b` 的结果而专门开辟的一块内存缓冲区。 |
| **访存** | Memory Access | 处理器从主存或缓存中**读取**数据、或把计算结果**写入**内存的过程。对大多数向量/张量计算而言，访存带宽比算术计算本身更耗时。 |
| **原地计算** | In-place Computation | 不新开一块输出内存，而是直接把计算结果写回到已有的一块内存里（例如 `d += c`，复用 `d` 原来的空间）。 |
| **算子/循环融合** | Operator / Loop Fusion | 把本来分成两趟循环、中间需要写回内存再读出的两个操作，合并到**同一趟循环**中完成，中间结果直接放在寄存器或片上高速通道里传递，彻底不进慢速内存。 |
| **表达式模板** | Expression Templates | C++ 的一种编译期元编程技巧：写 `a + b + c` 时先不真算，而是拼出一棵“待计算公式树”，等到真正赋值 `d = ...` 时再由编译器展开成单趟融合循环。 |
| **RVO / Move** | Return Value Optimization / Move Semantics | C++ 消除函数返回值**对象拷贝**的两种机制：RVO 让结果直接构造在调用者指定位置；Move（移动语义）只转移堆内存指针的所有权，不复制底层数组数据。 |
| **IR 与 SSA** | Intermediate Representation / Static Single Assignment | **中间表示**是编译器内部的“程序草稿”；**SSA（静态单赋值）**要求每个变量在静态代码里只赋值一次，便于编译器追踪数据流向。 |
| **Lowering 与 Bufferization** | Lowering & Bufferization | **Lowering（降级）**指把高层抽象一步步翻译成底层硬件指令；**Bufferization（缓冲化）**特指在 AI 编译器中，把抽象的、只代表数学值的 `tensor` 落实成具体物理内存 `memref` 的过程。 |
| **别名与副作用** | Aliasing & Side Effects | **别名**指两个看似不同的指针/引用其实指向同一块内存；**副作用**指函数除了返回值外，还修改了外部状态（如改全局变量、打印日志、修改堆内存）。 |
| **合法性与收益** | Legality & Profitability | **合法性**问“这样改写会不会算错或破坏语义”；**收益**问“这样改写到底能不能真的跑更快”。 |
| **语义契约** | Semantic Contract | 编程语言（或 DSL）与编译器之间白纸黑字的约定：哪些行为编译器**必须原封不动保留**，哪些实现细节编译器**有权自由变换**。 |
| **机制与策略分离** | Mechanism vs. Policy | **机制**是“能不能做到某个变换”（如怎么融合循环）；**策略**是“什么时候、对谁、按什么顺序用这个变换”。好的架构往往把两者分开。 |
| **Pass 与 E-Graph** | Compiler Pass & Equivalence Graph | **Pass** 是编译器对 IR 执行的一趟遍历分析或改写流程；**E-Graph（等价图）**是一种能同时保存多种等价改写方案的数据结构，最后再统一挑最优解。 |

下面是全文的知识演进路线图：

```mermaid
flowchart TD
    Q["核心起点：C++ 中的 a + b + c 会自动消掉中间内存吗？"] --> C1["一、C++ 中间内存优化机制<br/>标量寄存器复用 vs 容器堆 Buffer<br/>In-place vs Loop Fusion | 表达式模板 | RVO/Move 辨析"]
    C1 --> C2["二、映射到 AI 编译器第一性原理<br/>SSA Value != 物理内存<br/>Memory Planning vs In-place Bufferization vs Fusion"]
    C2 --> C3["三、数组级变换、缓存局部性与语义契约<br/>Tiling 与局部最优陷阱 | As-if Rule 与浮点重结合<br/>Legality / Profitability / Policy / Authority"]
    C3 --> C4["四、图编译器 vs 算子编译器的边界<br/>自动优化 vs 显式控制 | 表达完备性与优化诊断<br/>Constraint / Hint / Permission 三元 IR 建模"]
    C4 --> C5["五、Agent 时代的算子编译器重构<br/>突破封闭 Pass 的 0..N 上限 | Online Softmax 算法重构<br/>正交数学原语 + 确定性编译器核心 + Profiler 闭环"]

    style Q fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style C1 fill:#f0fdf4,stroke:#16a34a
    style C2 fill:#fefce8,stroke:#ca8a04
    style C3 fill:#fff7ed,stroke:#ea580c
    style C4 fill:#f3e8ff,stroke:#9333ea
    style C5 fill:#ecfeff,stroke:#0891b2
```

---

## 一、C++ 中的 `a + b + c`：标量、对象与中间内存消除的本质差异

面对 `a + b + c` 这个最朴素的表达式，编译器能不能自动消除中间内存？标准答案是：**不一定，完全取决于 `a、b、c` 是基本数据类型（标量），还是需要动态管理内存的对象（如向量 `Vector`、矩阵、张量 `Tensor`）。**

这里其实混杂了两个完全不同层次的优化问题：
1. **临时变量消除（Temporary Variable Elimination）**：把 `int tmp = a + b;` 消掉，不让它占栈内存。
2. **中间 Buffer 消除（Intermediate Buffer Elimination）**：把承载上百万个元素的堆内存缓冲区及整趟读写省掉。

### 1.1 基本数据类型（标量）：编译器自动完成寄存器复用

先看最简单的整数相加：

```cpp
int compute(int a, int b, int c) {
    return a + b + c;
}
```

从源码的语法树语义上，这等价于先算一个临时变量 `tmp`，再加 `c`：

```cpp
int tmp = a + b;
int result = tmp + c;
return result;
```

> **新手名词解释——寄存器（Register）与 ABI 传参约定**：
> 寄存器是 CPU 内部最贴近算术逻辑单元（ALU）的极高速存储槽位。在 RISC-V 架构的调用约定（ABI）中，函数的前三个整数参数通常直接通过 `a0`、`a1`、`a2` 这三个寄存器传入，返回值也放在 `a0` 中。

当开启编译器优化（如 GCC/Clang 的 `-O2` 或 `-O3`）后，编译器生成的 RISC-V 汇编指令通常是这样的：

```asm
addw a0, a0, a1   # 直接用 a0 寄存器的值加上 a1，结果写回 a0 覆盖旧值
addw a0, a0, a2   # 再用 a0 加上 a2，结果仍留在 a0 中作为返回值
ret               # 函数返回
```

可以看到，整个过程**零内存读写、零栈空间分配**。中间结果 `a + b` 直接就地复用物理寄存器 `a0`：

```graphviz
digraph ScalarRegisterReuse {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_regs {
    label="函数入口参数寄存器（无需读主存）";
    style="rounded,dashed";
    color="#94a3b8";
    a0 [label="寄存器 a0\n存放参数 a", fillcolor="#f1f5f9", color="#64748b"];
    a1 [label="寄存器 a1\n存放参数 b", fillcolor="#f1f5f9", color="#64748b"];
    a2 [label="寄存器 a2\n存放参数 c", fillcolor="#f1f5f9", color="#64748b"];
  }

  op1 [label="addw a0, a0, a1\na0 = a + b（直接覆盖复用 a0）", fillcolor="#dcfce7", color="#16a34a"];
  op2 [label="addw a0, a0, a2\na0 = (a + b) + c（结果直接作为返回值）", fillcolor="#dcfce7", color="#16a34a"];

  a0 -> op1;
  a1 -> op1;
  op1 -> op2 [label=" 中间结果留在寄存器 a0", color="#16a34a", penwidth=1.6];
  a2 -> op2;
}
```

> [!TIP] 不必为了性能把标量手写成 `+=`
> 在上面按值传参的例子中，即使你手写成：
> ```cpp
> a += b;
> a += c;
> return a;
> ```
> 编译器在 `-O2/-O3` 下生成的机器指令通常完全一致。**而且需要注意**：如果 `a` 是按引用传入（`int& a`），手写 `a += b` 会直接修改调用方的原始变量，语义与 `a + b + c` 并不等价！

为什么编译器敢对 `int` 这么做？因为 `int` 是语言内置的基本数据类型（Built-in Type），编译器对它的大小、生命周期、算术规则和**无副作用（No Side Effects）**一清二楚，且现代编译器拥有成熟的**寄存器分配（Register Allocation）**与**标量替换（Scalar Replacement）**机制，能直接把临时变量留在寄存器里。

---

### 1.2 容器与张量对象（Vector / Tensor）：为什么 `-O3` 也消除不了中间 Buffer？

现在把主角换成自己写的向量类 `Vector`（或深度学习里的 `Tensor`）。

> **新手名词解释——运算符重载（Operator Overloading）**：
> C++ 允许我们给自定义类（比如 `Vector`）重新定义 `+` 号的含义，这本质上就是写了一个名为 `operator+` 的普通函数。当你写 `a + b` 时，编译器其实是在帮你调用 `operator+(a, b)`。

假设 `operator+` 实现如下：

```cpp
Vector operator+(const Vector& a, const Vector& b) {
    Vector result(a.size()); // 向堆内存（Heap）申请一块新 Buffer！

    for (size_t i = 0; i < a.size(); ++i) {
        result[i] = a[i] + b[i];
    }

    return result;
}
```

当你写下看似优雅的一行代码：

```cpp
Vector d = a + b + c;
```

编译器按运算符左结合律展开，等价于两次独立的函数调用：

```cpp
Vector tmp = operator+(a, b);   // 1. 分配并填满一整块 Temp Buffer
Vector d   = operator+(tmp, c); // 2. 再读出 Temp Buffer，分配并填满 Output Buffer D
                                // 3. 语句结束，销毁 tmp 并释放 Temp Buffer
```

它的执行与内存流向如下图所示：

```graphviz
digraph VectorOverload {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  A [label="Vector A (主存)", fillcolor="#f1f5f9", color="#64748b"];
  B [label="Vector B (主存)", fillcolor="#f1f5f9", color="#64748b"];
  C [label="Vector C (主存)", fillcolor="#f1f5f9", color="#64748b"];

  Add1 [label="第 1 趟循环: operator+(A, B)", fillcolor="#eff6ff", color="#2563eb"];
  Tmp  [label="Temp Buffer (额外堆内存分配)\n写入一次，随后立刻被读出一次，最后释放", fillcolor="#fef3c7", color="#d97706", penwidth=1.6];
  Add2 [label="第 2 趟循环: operator+(Temp, C)", fillcolor="#eff6ff", color="#2563eb"];
  Out  [label="Output Buffer D (主存)", fillcolor="#dcfce7", color="#16a34a"];

  A -> Add1;
  B -> Add1;
  Add1 -> Tmp [label=" 全量写入", color="#d97706"];
  Tmp -> Add2 [label=" 全量读出", color="#d97706"];
  C -> Add2;
  Add2 -> Out [label=" 全量写入", color="#16a34a"];
}
```

即使你把编译优化拉满到 `-O3`，通用 C++ 编译器通常**依然无法**帮你：
- 消掉 `Temp Buffer` 的动态内存分配（`new` / `malloc`）；
- 消掉对 `Temp Buffer` 的全量写入和全量重读；
- 把两趟 `for` 循环自动融合成一趟循环。

**为什么编译器不敢动？** 主要有三大障碍：
1. **分配器与副作用黑盒**：`Vector` 构造函数内部调用了堆内存分配器（`malloc`/`operator new`）以及潜在的异常/计数逻辑。编译器无法轻易证明“少调一次堆分配”不会改变程序外部可观察行为（例如内存池统计、自定义 `new` 钩子、OOM 异常）。
2. **别名分析（Alias Analysis）障碍**：所谓**别名**，就是两个不同名字的指针或引用可能指向同一块内存。编译器在合并两趟循环前，必须证明 `a`、`b`、`c`、`result` 之间绝没有重叠内存（比如 `c` 恰好就是 `a` 的一部分视图），但在复杂封装和跨函数调用下，指针别名证明往往失败。
3. **跨循环调度与生命周期约束**：两趟独立循环中间夹杂着对象的构造与析构边界，跨越堆对象的生命周期去做跨循环融合（Loop Fusion），远远超出了通用 C++ 编译器的默认保守优化能力。

---

### 1.3 原地计算（In-place）：只消除了“分配”，没消除“访存”

很多人的第一反应是：那我改成手写原地计算（In-place）不就行了吗？

```cpp
Vector d = a + b; // 分配 Output Buffer D，第一趟循环写入 A+B
d += c;           // 原地修改 D，第二趟循环把 D 读出、加 C、写回 D
```

其中 `operator+=` 的实现为：

```cpp
Vector& Vector::operator+=(const Vector& other) {
    for (size_t i = 0; i < size(); ++i) {
        data[i] += other[i];
    }
    return *this;
}
```

来看看此时的数据流发生了什么变化：

```graphviz
digraph VectorInplace {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  A [label="Vector A", fillcolor="#f1f5f9", color="#64748b"];
  B [label="Vector B", fillcolor="#f1f5f9", color="#64748b"];
  C [label="Vector C", fillcolor="#f1f5f9", color="#64748b"];

  Add1 [label="第 1 趟循环: D = A + B", fillcolor="#eff6ff", color="#2563eb"];
  BufD [label="Output Buffer D\n（复用了输出空间，0 额外 Buffer 分配）", fillcolor="#dcfce7", color="#16a34a"];
  Add2 [label="第 2 趟循环: D += C (In-place)", fillcolor="#dcfce7", color="#16a34a"];

  A -> Add1;
  B -> Add1;
  Add1 -> BufD [label=" 第 1 次写入 D"];
  BufD -> Add2 [label=" 仍需从内存读回 D!", color="#dc2626", penwidth=1.6];
  C -> Add2;
  Add2 -> BufD [label=" 第 2 次写回 D", color="#16a34a", style=dashed];
}
```

这里有一个非常关键、却极易被忽视的结论：

> [!IMPORTANT] 原地计算的真实代价
> **In-place 只消除了“额外中间 Buffer 的内存分配与峰值空间占用”，却没有消除“中间结果的内存读写（访存）”！**
> 第一次循环依然要把 `a + b` 全部写入主存 `d`；第二次循环依然要把 `d` 从主存完整读出来，加上 `c` 后再写回 `d`。如果 `Vector` 很大（装不进 CPU 缓存），内存带宽依然承受了完全相同的压力。

---

### 1.4 计算融合（Loop / Operator Fusion）：把中间结果彻底留在寄存器

真正既省空间、又省带宽的解法是**计算融合（Fusion）**：把两趟循环合并成一趟，让元素级别的中间结果永远不落主存：

```cpp
Vector d(a.size());

for (size_t i = 0; i < a.size(); ++i) {
    d[i] = a[i] + b[i] + c[i];
}
```

在每次迭代 `i` 中，`a[i] + b[i]` 的标量结果直接躺在 CPU 寄存器里，紧接着加上 `c[i]`，最后**只写一次主存 `d[i]`**：

```graphviz
digraph VectorFused {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Ai [label="读取 A[i]", fillcolor="#f1f5f9", color="#64748b"];
  Bi [label="读取 B[i]", fillcolor="#f1f5f9", color="#64748b"];
  Ci [label="读取 C[i]", fillcolor="#f1f5f9", color="#64748b"];

  subgraph cluster_kernel {
    label="Fused Kernel（单趟循环内部，纯寄存器直连）";
    style="rounded,dashed";
    color="#16a34a";
    r1 [label="reg = A[i] + B[i]\n（中间结果留在寄存器，绝不写回内存）", fillcolor="#dcfce7", color="#16a34a"];
    r2 [label="reg = reg + C[i]", fillcolor="#dcfce7", color="#16a34a"];
    r1 -> r2 [color="#16a34a", penwidth=1.8];
  }

  Store [label="Store D[i]（全流程唯一一次写入主存）", fillcolor="#eff6ff", color="#2563eb"];

  Ai -> r1;
  Bi -> r1;
  Ci -> r2;
  r2 -> Store;
}
```

---

### 1.5 三种方案的量化性能账本对比

假设 `a`、`b`、`c` 都是包含 **100 万个 FP32（单精度浮点数，每个 4 字节）** 的 `Vector`，也就是每个向量占 **4 MB**。忽略 CPU Cache 缓存命中、写分配（Write-Allocate）和分配器管理开销，单纯看**逻辑访存流量**：

| 对比指标 | 普通 `a + b + c` | 手写 In-place（`d = a + b; d += c`） | 计算融合 Fusion（单循环） |
| :--- | :---: | :---: | :---: |
| 加法算术次数 | 200 万次 | 200 万次 | 200 万次 |
| 循环执行趟数 | 2 趟 | 2 趟 | **1 趟** |
| 额外中间内存分配 | **4 MB**（`tmp`） | 0 | 0 |
| 数据读取量（Read） | 读 `a,b` (8 MB) + 读 `tmp,c` (8 MB) = **16 MB** | 读 `a,b` (8 MB) + 读 `d,c` (8 MB) = **16 MB** | 读 `a,b,c` = **12 MB** |
| 数据写入量（Write） | 写 `tmp` (4 MB) + 写 `d` (4 MB) = **8 MB** | 写 `d` (4 MB) + 写 `d` (4 MB) = **8 MB** | 写 `d` = **4 MB** |
| **总逻辑访存量** | **24 MB** | **24 MB** | **16 MB（下降 33.3%）** |

可以用下面的流程图直观对比三者的带宽消耗结构：

```mermaid
flowchart LR
    subgraph M1["方案 1：普通 a + b + c（总访存 24 MB | 额外分配 4 MB）"]
        direction LR
        R1["读 16 MB"] --> W1["写 8 MB"]
    end
    subgraph M2["方案 2：In-place 原地计算（总访存 24 MB | 额外分配 0 MB）"]
        direction LR
        R2["读 16 MB"] --> W2["写 8 MB"]
    end
    subgraph M3["方案 3：Loop Fusion 计算融合（总访存 16 MB | 额外分配 0 MB）"]
        direction LR
        R3["读 12 MB"] --> W3["写 4 MB"]
    end

    style M1 fill:#fef2f2,stroke:#dc2626
    style M2 fill:#fefce8,stroke:#ca8a04
    style M3 fill:#f0fdf4,stroke:#16a34a,stroke-width:2px
```

因为向量逐元素加法属于典型的**内存带宽受限型（Memory-bound）**计算（算力极轻，耗时几乎全卡在搬运数据上），逻辑访存量从 24 MB 降到 16 MB，在纯带宽受限条件下的**理想加速比直接达到 $24 / 16 = 1.5\times$**！

由此可见：**In-place（内存复用）和 Fusion（计算融合）是两种完全不同的优化，千万不能混为一谈。**

---

### 1.6 既要 `a + b + c` 的优雅写法，又要自动融合？——表达式模板（Expression Templates）

既然普通 `operator+` 会导致两趟循环，而手写单层融合循环又让业务代码变得冗长，C++ 能不能两全其美？

答案是可以，这就是 **Eigen**、**Blaze**、**XTensor** 等著名 C++ 数学库的核心基石——**表达式模板（Expression Templates）**。

> **新手名词解释——延迟求值（Lazy Evaluation）**：
> “不到万不得已绝不动手干活”。表达式模板让 `a + b` 根本不去开循环算加法，而是返回一个轻量级的“公式描述对象”，只记录“我要把左边和右边加起来”。直到最后赋值给 `d` 时，才一次性把整棵公式树合并计算。

传统写法返回的是算完的新 `Vector`：

```cpp
Vector operator+(const Vector& a, const Vector& b); // 立刻开循环算完并分配内存
```

表达式模板中的 `operator+` 返回的是一个**代表加法公式的模板类对象**（内部只保存对左右操作数的轻量引用，占几个指针大小，没有任何数组 Buffer）：

```cpp
template <typename LHS, typename RHS>
struct AddExpr {
    const LHS& lhs;
    const RHS& rhs;

    // 按下标按需计算第 i 个元素的值，没有自己的存储空间！
    float operator[](size_t i) const {
        return lhs[i] + rhs[i];
    }
};

template <typename LHS, typename RHS>
AddExpr<LHS, RHS> operator+(const LHS& a, const RHS& b) {
    return {a, b};
}
```

当你写下 `Vector d = a + b + c;` 时，编译器在**编译期**构建出了一棵类型嵌套的**表达式树（Expression Tree）**：

```graphviz
digraph ExprTree {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Root [label="AddExpr<AddExpr<Vector, Vector>, Vector>\n（仅含引用，不占任何数组内存）", fillcolor="#dcfce7", color="#16a34a"];
  Left [label="AddExpr<Vector, Vector>\n（代表 a + b 的公式节点）", fillcolor="#dcfce7", color="#16a34a"];
  A [label="Vector A", fillcolor="#f1f5f9", color="#64748b"];
  B [label="Vector B", fillcolor="#f1f5f9", color="#64748b"];
  C [label="Vector C", fillcolor="#f1f5f9", color="#64748b"];

  Root -> Left [label=" lhs"];
  Root -> C [label=" rhs"];
  Left -> A [label=" lhs"];
  Left -> B [label=" rhs"];
}
```

真正触发循环计算，发生在最后的赋值运算符 `operator=` 中：

```cpp
template <typename Expr>
Vector& Vector::operator=(const Expr& expr) {
    for (size_t i = 0; i < size(); ++i) {
        data[i] = expr[i]; // 在这里按元素递归展开！
    }
    return *this;
}
```

经过 C++ 编译器的**模板实例化（Template Instantiation）**与**函数内联（Inlining）**，`expr[i]` 被直接内联展开为 `(a[i] + b[i]) + c[i]`。最终生成的机器码**完全等价于手写的单趟融合循环**：

```cpp
for (size_t i = 0; i < size(); ++i) {
    d[i] = a[i] + b[i] + c[i];
}
```

#### 表达式模板的适用边界（什么时候不能盲目融合？）

表达式模板虽强，但并非万能银弹。遇到以下三种典型场景时，强行延迟求值反而会出错或变慢，需要显式物化（Materialize）出临时对象：
1. **存在别名冲突（Aliasing）**：例如 `v = M * v`（矩阵乘自身并写回自己），若边算边写会覆盖后续元素还要读取的旧 `v`，导致算错。
2. **中间结果被重复使用（Common Subexpression）**：例如 `auto t = a + b; d = t * t + sin(t);`，如果 `t` 是延迟表达式而非真实缓存，会导致 `a + b` 被重复计算 3 次。
3. **计算密集型重算子（如矩阵乘法 GEMM）**：大型矩阵乘法的分块优化与指令排布极度复杂，直接逐元素 `expr[i][j]` 延迟求值会失去局部性复用，通常需要单独调度并显式求值。

---

### 1.7 常见误区澄清：RVO 和 Move 语义能消除中间内存吗？

很多 C++ 开发者会把 **RVO（返回值优化）** 和 **Move（移动语义）** 与“消除中间内存”混淆。实际上，它们解决的完全是另一类问题——**避免对象本身的多余复制**，而不是消除计算过程中的中间结果。

| 优化技术 | 它真正解决的问题 | 能否消除 `a + b + c` 的中间计算 Buffer？ |
| :--- | :--- | :---: |
| **RVO / NRVO** | 消除函数返回对象时的拷贝/移动构造（让 `return result;` 直接构造在接收者的位置） | **不能**（`a + b` 函数体内部构造 `result` 时仍必须分配中间 Buffer） |
| **Move Semantics（移动语义）** | 转移堆内存指针的所有权，避免把整个数组深拷贝一份（Shallow pointer swap） | **不能**（`tmp` 的那块堆 Buffer 依然在计算 `a + b` 时被分配、写满又读出） |
| **In-place（原地计算）** | 复用已有的输出 Buffer，省去额外分配 | **省了分配，但没省中间访存** |
| **Expression Templates（表达式模板）** | 延迟求值，在赋值点把树形表达式展开成单层循环 | **能**（针对逐元素运算可彻底消除中间 Buffer 与访存） |
| **Loop Fusion（循环融合）** | 将多个连续循环合并为一趟，消除中间数组落地 | **能**（从根本上把中间结果留在寄存器） |
| **Scalar Replacement（标量替换）** | 将局部小数组/结构体拆散成独立标量变量 | 辅助将小规模中间数据放进寄存器 |
| **Register Allocation（寄存器分配）** | 把活跃期短、标量化后的中间结果分配到硬件寄存器 | **能**（对标量和融合后的标量中间值有效） |

一句话总结区分：**Move 和 RVO 省的是“搬箱子（复制容器）”的力气，而计算融合省的是“先装进箱子再拆箱（中间结果写入内存又读出）”的开销。**

---

## 二、映射到 AI 编译器：Bufferization、Memory Planning 与 Operator Fusion 的第一性原理

理解了 C++ 中的这三种机制，你就已经拿到了理解现代 AI 编译器（如 **MLIR**、**XLA**、**TVM**、**IREE**）核心优化流水线的钥匙。

### 2.1 SSA Value 不是物理内存

在 MLIR 这类现代 AI 编译器的高层 IR（如 `arith`、`linalg`、`tensor` Dialect）中，你写下类似 `a + b + c` 的计算：

```mlir
%0 = arith.addf %a, %b : tensor<1024xf32>
%1 = arith.addf %0, %c : tensor<1024xf32>
```

> **新手名词解释——SSA Value 与值语义（Value Semantics）**：
> 这里的 `%0` 是一个 **SSA Value（静态单赋值变量）**。在高层张量（`tensor`）抽象下，它遵循**值语义**——它只是一份纯粹的“数学计算结果代号”，**并不天然对应硬件上的一块物理内存地址**。

当编译器把这份高层 IR 一步步向下翻译（**Lowering**）到真正能在 NPU/GPU/CPU 上跑的底层代码时，围绕 `%0` 究竟要不要变成一块真实的物理内存，编译器有三种截然不同的战略选择：

```graphviz
digraph MLIRLoweringStrategies {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  subgraph cluster_s1 {
    label="策略一：独立计算（Naive Bufferization）";
    style="rounded";
    color="#d97706";
    s1_a1 [label="Add 1", fillcolor="#f1f5f9", color="#64748b"];
    s1_mem [label="独立中间 Buffer\n(DRAM / SMEM)", fillcolor="#fef3c7", color="#d97706"];
    s1_a2 [label="Add 2", fillcolor="#f1f5f9", color="#64748b"];
    s1_a1 -> s1_mem -> s1_a2;
  }

  subgraph cluster_s2 {
    label="策略二：内存规划与原地复用\n(Memory Planning & In-place)";
    style="rounded";
    color="#0d9488";
    s2_a1 [label="Add 1", fillcolor="#f1f5f9", color="#64748b"];
    s2_a2 [label="Add 2", fillcolor="#f1f5f9", color="#64748b"];
    s2_buf [label="Shared Output Buffer\n（按生命周期复用同一块空间）", fillcolor="#ccfbf1", color="#0d9488"];
    s2_a1 -> s2_buf [label="写"];
    s2_buf -> s2_a2 [label="读"];
    s2_a2 -> s2_buf [label="原地覆写", style=dashed];
  }

  subgraph cluster_s3 {
    label="策略三：算子融合\n(Operator Fusion / Dataflow)";
    style="rounded";
    color="#16a34a";
    s3_a1 [label="Add 1", fillcolor="#dcfce7", color="#16a34a"];
    s3_a2 [label="Add 2", fillcolor="#dcfce7", color="#16a34a"];
    s3_a1 -> s3_a2 [label=" 寄存器 / 硬件 Dataflow\n（零中间内存读写）", color="#16a34a", penwidth=2.0];
  }
}
```

对应到 AI 编译器的具体模块中，我们第一部分讲过的 C++ 优化技术几乎是一一对应的：

| C++ 优化概念 | AI 编译器中的对应 Pass / 阶段 |
| :--- | :--- |
| 表达式模板（延迟构建公式树） | 延迟求值、计算图（Computation Graph）构建 |
| `In-place`（`d += c`） | **In-place Bufferization**（原地缓冲化：允许新算子直接覆写不再使用的旧 Buffer） |
| 作用域结束回收复用 Buffer | **Memory Planning（内存规划）** + **Liveness Analysis（活跃性分析）** |
| `Loop Fusion`（单趟循环） | **Operator Fusion / Loop Fusion（算子/循环融合）** |
| 中间值留在 CPU 寄存器 | **Register / Local Storage Forwarding**（寄存器或硬件数据流通道直传） |
| 彻底不给 `tmp` 开内存 | **Intermediate Buffer Elimination（中间缓冲消除）** |

### 2.2 第一性原理：三层优化为什么不能互相替代？

> **新手名词解释——活跃性分析（Liveness Analysis）**：
> 分析每一个变量或 Buffer 从“被写入生成”到“最后一次被读取”之间的时间区间（即生命周期）。如果 Buffer X 死后，Buffer Y 才诞生，两者就能安全地共用同一段物理内存地址。

如果站在第一性原理的角度审视内存开销，AI 编译器之所以需要同时设计 **Memory Planning**、**In-place Bufferization** 和 **Operator Fusion**，是因为它们回答的是三个递进层次的根本问题：

1. **Memory Planning（内存规划）**：既然某个中间结果**必须物化进内存**（例如跨了无法融合的算子边界），且生命周期不重叠，**如何减少峰值内存占用？**（对应复用空间）
2. **In-place Bufferization（原地缓冲化）**：既然某个算子**必须读写内存**，且输入 Buffer 之后不再被别人使用，**能否直接在原地覆写它，免去申请新输出 Buffer？**（对应消除额外分配）
3. **Operator Fusion（算子融合）**：**这个中间结果是否根本就不需要进入内存？** 能否直接通过寄存器或 NPU 硬件内部的数据流通道（Dataflow Pipeline）直接喂给下一个计算单元？（对应**从根本上消除数据搬运**）

越往后，优化的收益越大——不仅省内存容量，更直接砍掉了最昂贵的访存带宽消耗（当然，第三种策略需要硬件具备相应的寄存器容量或直连数据通路）。

---

## 三、从标量到复杂数组与缓存变换：优化的边界与语义契约

理解了“怎么消掉中间内存”，我们立刻要面对一个更深、更工程化的编译器核心问题：

**“只要技术上能做且算术结果一致，编译器就应该自动帮用户消除中间内存、融合循环并做缓存变换吗？”**

把目光从简单的标量移开，放进**大型数组（Array）**、**片上高速缓存（Cache / Shared Memory）**以及**显式硬件调度**的真实场景，答案会变得无比深刻：**编译器能不能做（Legality）** 与 **编译器应不应该擅自做（Policy & Authority）**，是两件完全不同的事。

### 3.1 大型数组 `Array d = a + b + c` 的四种合法实现策略

假设 `a`、`b`、`c` 是长度为 $N$ 的大型数组，用户写下 `Array d = a + b + c;`。在满足输入不可变且无别名的前提下，编译器至少有四种数学计算结果完全等价的实现策略：

- **方案 A（严格按数组运算边界分两阶段执行）**：
  ```cpp
  for (int i = 0; i < N; ++i) tmp[i] = a[i] + b[i];
  for (int i = 0; i < N; ++i) d[i]   = tmp[i] + c[i];
  ```
- **方案 B（自动原地复用 `d`）**：
  ```cpp
  for (int i = 0; i < N; ++i) d[i]  = a[i] + b[i];
  for (int i = 0; i < N; ++i) d[i] += c[i];
  ```
- **方案 C（自动循环融合，单趟寄存器传递）**：
  ```cpp
  for (int i = 0; i < N; ++i) d[i] = a[i] + b[i] + c[i];
  ```
- **方案 D（自动缓存分块 Tiling + 局部内存复用）**：
  > **新手名词解释——缓存分块（Tiling / Cache Blocking）**：
  > 当数组太大（比如 100 MB）塞不进只有几百 KB 的片上高速缓存（Cache 或 GPU/NPU 的 SMEM）时，把大数组切成一小块一小块（长度为 `TILE`），让中间结果 `local[TILE]` 刚好能完整留在高速缓存里被下一阶段立刻读走，避免去慢速主存绕一圈。
  ```cpp
  for (int t = 0; t < N; t += TILE) {
      int len = std::min(TILE, N - t);
      for (int i = 0; i < len; ++i) local[i]   = a[t + i] + b[t + i];
      for (int i = 0; i < len; ++i) d[t + i]   = local[i] + c[t + i];
  }
  ```

这四种方案虽然数学结果相同，但在物理执行和内存行为上天差地别：

```graphviz
digraph ArrayStrategies {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  A [label="方案 A: 独立全数组 Buffer\n额外分配: N | 全数组遍历 2 趟\n完整物化中间结果 tmp[N]", fillcolor="#fef2f2", color="#dc2626"];
  B [label="方案 B: 自动原地复用\n额外分配: 0 | 全数组遍历 2 趟\n复用输出 d[N]，但仍两趟读写", fillcolor="#fefce8", color="#ca8a04"];
  C [label="方案 C: 自动循环融合\n额外分配: 0 | 全数组遍历 1 趟\n中间结果留在寄存器，彻底无物化", fillcolor="#dcfce7", color="#16a34a"];
  D [label="方案 D: 缓存分块 Tiling\n额外分配: TILE | 分块交错执行\n仅在片上局部内存物化 local[TILE]", fillcolor="#eff6ff", color="#2563eb"];

  A -> B [style=invis];
  B -> C [style=invis];
  C -> D [style=invis];
}
```

| 执行特征维度 | 方案 A（独立 Buffer） | 方案 B（原地复用） | 方案 C（循环融合） | 方案 D（分块 Tiling） |
| :--- | :---: | :---: | :---: | :---: |
| **额外 Buffer 大小** | $N$ | $0$ | $0$ | $\text{TILE}$ |
| **全数组计算阶段** | 2 阶段 | 2 阶段 | 1 阶段 | 分块交错多阶段 |
| **内存访问顺序** | 原始顺序 | 改变（写后立即读 `d`） | 改变（交错读 `a,b,c`） | 彻底重组（按 Tile 跳跃） |
| **缓存行为（Cache）** | 原始 | 改变 | 改变（需同时容下 4 条流） | 改变（高度局部化） |
| **硬件资源需求** | 基础 | 基础 | 更高寄存器需求 | 需片上 Local Buffer |

---

### 3.2 加入缓存变换后，为什么“局部优化”反而可能搞垮全局性能？

在简单例子里，方案 C（融合）和方案 D（分块）看起来稳赚不赔。但在真实的高性能数组计算与异构芯片（GPU/NPU）开发中，**编译器擅自实施一次“局部看起来很美”的循环融合或缓存变换，完全可能让整体性能断崖式下跌！**

看看循环融合（Loop Fusion）带来的正反两面影响：

| 正面收益 | 潜在负面代价（为什么会变慢？） |
| :--- | :--- |
| 消除中间内存分配与搬运 | **寄存器压力（Register Pressure）暴增**：融合后变量同时存活，导致寄存器装不下被迫溢出（Spill）回慢速栈内存 |
| 提高时间局部性（Temporal Locality） | **缓存冲突（Cache Conflict / Thrashing）**：原来一趟只流式访问 2 个数组，融合后同时激活 4~8 条数据流，互相把彼此挤出高速缓存（Cache 组相联冲突） |
| 减少 Kernel 启动（Launch）开销 | **降低并行度 / 占用率（Occupancy）**：单个融合 Kernel 吃掉太多寄存器或 SMEM，导致硬件同时只能调度更少的线程块 |
| 减少循环控制开销与部分同步 | **破坏向量化（Vectorization）与流水线**：融合后的大循环体分支复杂或存在跨步依赖，导致编译器无法生成高效 SIMD 向量指令，或打乱原有的 DMA 双缓冲调度 |

> **新手名词解释——DMA 与 Ping-pong Buffer（双缓冲）**：
> **DMA（直接内存访问）**是芯片上专门负责在“慢速大仓库（主存）”和“高速工作台（片上 SMEM）”之间搬运数据的搬运工，它可以和计算单元同时工作。**Ping-pong Buffer（乒乓缓冲）**就是准备 A、B 两块工作台：计算单元算 A 台数据时，DMA 同时往 B 台搬下一批数据；算完瞬间互换角色，让搬运时间完全隐藏在计算时间背后。

试想一下，某位性能工程师已经精心设计好了：
- 严丝合缝匹配片上容量的**分块大小（Tile Size）**；
- 精细编排的 **SMEM 空间划分**与 **Ping-pong Buffer**；
- **DMA 搬运与计算重叠**的异步流水线；
- 多计算引擎（Engine）之间的协同并行节奏。

此时，如果编译器在没有通知用户的情况下，偷偷自作主张把其中两个循环融合了，或者改写了数据布局，**就会直接击穿用户精心搭建的全局执行策略**——更灾难的是，用户发现性能退化后，甚至根本不知道编译器在背地里修改了什么！

---

### 3.3 优化的四层边界模型与三层语义契约

面对这种冲突，成熟的编译器架构必须回答以下**四层递进问题**：

| 边界层次 | 核心拷问 | 说明 |
| :--- | :--- | :--- |
| **1. 合法性（Legality）** | **能不能改？** | 变换后是否严格满足语言语义、别名依赖、同步规则与数值精度？ |
| **2. 收益性（Profitability）** | **值不值得改？** | 结合 Cost Model（代价模型），变换后总体性能（耗时、能耗、内存）是否真的变好？ |
| **3. 策略性（Policy）** | **默认该不该改？** | 即使合法且看似有收益，编译器是应该默认悄悄执行，还是留作可选项？ |
| **4. 决策权（Authority）** | **谁说了算？** | 决定采用方案 A/B/C/D 的最终拍板权，究竟属于用户，还是属于编译器？ |

这进一步引出了编译器工程中至关重要的三层架构概念——**语义、契约与实现**：

```mermaid
flowchart TD
    S["1. 用户语义（Semantics）<br/>用户要求计算什么？哪些可观察行为与结果必须保留？"] --> C["2. 语义契约（Semantic Contract）<br/>语言/DSL 与编译器的边界约定：必须保证什么？允许改变什么？谁拥有决策权？"]
    C --> I["3. 实现策略（Implementation）<br/>在契约划定的安全区内：内存分配、算子融合、分块、指令调度、寄存器分配"]

    style S fill:#eff6ff,stroke:#2563eb
    style C fill:#fefce8,stroke:#ca8a04,stroke-width:2px
    style I fill:#f0fdf4,stroke:#16a34a
```

#### 典型案例辨析：C++ 的 As-if Rule 与浮点重结合

> **新手名词解释——As-if Rule（如同原则）**：
> C++ 标准赋予编译器的基本授权原则：只要优化后的程序对外表现出的**可观察行为（Observable Behavior）**（如 I/O 输出、对 `volatile` 变量的访问、返回值）与严格按源码逐句执行完全一致，编译器可以任意重排、删减甚至替换内部实现。

用这个视角就能立刻看清下面两段代码为什么待遇截然不同：

1. **整数常量折叠（允许自动优化）**：
   ```cpp
   int x = 2 * 3 + 4; // 编译器直接算出 10
   ```
   因为整数加乘满足结合律且无外部副作用，C++ 语言的契约早已赋予编译器直接折算成 `10` 的权限，无需用户额外授权。

2. **浮点数结合律改写（默认禁止擅自重排）**：
   ```cpp
   float d = (a + b) + c; // 不能无条件擅自改成 a + (b + c)！
   ```
   在实数数学里 $(a+b)+c = a+(b+c)$ 绝对成立；但在计算机的 IEEE 754 浮点数里，由于每步加法都会发生**舍入（Rounding）**，甚至可能触发**上溢（Overflow）**或 `NaN`，改变加法顺序会导致最终结果比特级不一致！因此，除非用户通过编译参数（如 `-ffast-math`）或数值语义属性（FastMath Flags）**显式授予权限**，否则编译器绝不可越界重排。

```mermaid
flowchart LR
    subgraph Space1["全部技术上可行的变换（如数学等价改写、跨边界激进融合）"]
        subgraph Space2["符合程序语义的变换（满足 As-if Rule、不改变数值与同步语义）"]
            subgraph Space3["语义契约允许的变换（未被用户锁定、符合控制权约定）"]
                Best(["契约空间内的合法最优解"])
            end
        end
    end

    style Space1 fill:#f8fafc,stroke:#94a3b8,stroke-dasharray: 5 5
    style Space2 fill:#eff6ff,stroke:#3b82f6
    style Space3 fill:#f0fdf4,stroke:#16a34a,stroke-width:2px
    style Best fill:#16a34a,color:#ffffff,stroke:#15803d
```

编译器优化绝不是在一个无边无际的集合里求性能最大值 $\max \operatorname{Performance}(P')$，而是在**语义契约 $C$ 划定的合法空间 $\mathcal{L}(P, C)$ 内**求解：

$$
\max_{P' \in \mathcal{L}(P, C)} \operatorname{Performance}(P')
$$

---

### 3.4 机制与策略分离（Mechanism vs. Policy）与四大工程属性

为什么现代系统设计如此强调不能让编译器“暗中越权”？因为对于高性能底层开发而言，以下四大工程属性往往比某一次局部微调提速更重要：

- **可预测性（Predictability）**：用户写完代码后，能否大致推算出生成指令、内存占用与数据流向？
- **可控性（Controllability）**：当默认优化适得其反时，用户能否精确开启、关闭或调整某个变换？
- **可解释性（Explainability）**：当性能不达预期时，用户能否看懂编译器到底做了什么决策、为什么这么做？
- **可组合性（Composability）**：用户手写的优化（比如分块）能否与编译器自动优化（比如向量化、指令调度）安全拼接，而不互相打架？

这背后正是计算机系统架构最经典的思想之一——**机制与策略分离（Mechanism vs. Policy）**：
- **机制（Mechanism）**：“编译器**具备能力**做循环融合、做分块、做 Buffer 复用。”
- **策略（Policy）**：“**什么时候**开启、**对哪段代码**开启、**按什么顺序**组合、**由谁拍板**开启。”

**拥有优化机制，绝不意味着编译器应该垄断优化策略。**

---

## 四、图编译器 vs 算子编译器：不同抽象层级的职责与权限设计

既然优化权限的划分取决于“用户究竟想表达什么”，那么把编译器按**抽象层级**拆开看，很多设计争论就会豁然开朗——尤其是 **图编译器（Graph Compiler）** 与 **算子编译器（Operator / Kernel Compiler）** 的本质分野。

### 4.1 两种截然不同的编译器设计哲学

| 对比维度 | 图编译器（Graph Compiler） | 算子编译器（Operator / Kernel Compiler） |
| :--- | :--- | :--- |
| **典型用户** | 算法工程师 / 模型开发者 | 高性能 Kernel 工程师 / 底层性能调优专家 |
| **用户描述的内容** | **计算目标（What to compute）**：神经网络拓扑、算子连接关系 | **计算目标 + 算法与执行策略（How to compute）**：数据分块、片上存储布局、异步流水线 |
| **优化主导权** | **自动优化型**：用户把主要执行决策权委托给编译器 | **显式控制型**：用户自己做性能设计，编译器在契约允许范围内高效落地 |
| **默认行为建议** | 积极执行图结构重写、算子融合、全局内存规划 | 严格忠实于用户表达的算法与硬件策略，硬件底层细节可自动优化，高层策略变换需**显式授权** |

可以用下面的流程对比这两种编译器如何分配决策权：

```mermaid
flowchart LR
    subgraph Auto["自动优化型哲学（典型图编译器）"]
        direction TB
        A1["用户：仅描述计算目标<br/>(MatMul -> Add -> ReLU)"] --> A2["编译器：全自动分析<br/>图结构改写 + 算子融合 + 全局内存规划"]
        A2 --> A3["编译器：独自决定执行策略"]
        A3 --> A4["生成融合后的目标代码"]
    end

    subgraph Explicit["显式控制型哲学（典型底层算子编译器）"]
        direction TB
        E1["用户：描述计算 + 显式执行策略<br/>(Load Tile -> Compute -> Store)"] --> E2["编译器：保留用户契约边界<br/>分析瓶颈并给出诊断反馈"]
        E2 --> E3["用户：决定是否授权变换<br/>(或由显式关键字放开特定优化)"]
        E3 --> E4["编译器：在合法契约内做指令选择与寄存器分配"]
    end

    style Auto fill:#eff6ff,stroke:#2563eb
    style Explicit fill:#f0fdf4,stroke:#16a34a
```

试想一下：在算子编译器中，Kernel 工程师花了一周时间精心排布了片上存储与流水线，如果编译器后端默默地把用户的策略重新拆装组合，实际上就出现了**两个优化主体（用户 vs 编译器）互相干扰、相互覆写**的灾难局面。

---

### 4.2 “允许用户写出坏代码”与“表达完备性”的深层含义

在算子编译器设计中，有一种非常深刻的设计观点：

> **“算子编译器应该提供编译完备性，让用户既可以写出好的代码，也可以写出坏的代码；编译器只负责提供适当的反馈，除非用户显式授权，否则不擅自篡改用户的算法与执行策略。”**

初听这句话可能会觉得反直觉：编译器难道不应该把“坏代码”都自动改好吗？理解这句话需要抓住两个核心：

1. **这里的“坏代码”指合法但非预设最优的代码，而非非法代码**：
   越界访问、违反同步锁顺序、超出物理内存容量的程序是**非法代码**，编译器必须报错拦截；而“分两段算、没有做融合”的代码是完全合法的——编译器**无法百分百确定**这到底是新手无意写出的性能浪费，还是高手为了避开寄存器溢出、为了拆分到两个异构硬件 Engine、为了留出调试观测点或凑成异步流水线而**刻意为之**的设计。

2. **这里的“编译完备性”指表达能力的充分性与正交组合性**：
   编译器不能只允许用户调用几个编译器开发者预先写死的高性能模板（比如只支持固定路径 `Tiling → DMA → TensorCore → WriteBack`）。真正的完备性，是把足够正交的基础数学与硬件原语暴露出来，让理解硬件的用户能够自由拼出诸如：
   `Tiling → DMA → RVV（标量/向量单元）→ SCORE（流式计算核心）→ TensorCore`
   这类编译器开发者甚至从未预设过的新奇高速路径！

而当编译器检测到明显的性能浪费（如本可融合的 4 MB 中间 Buffer）时，最优雅的做法不是静默越权篡改，而是发出**优化诊断建议（Optimization Remark）**：

```text
[Optimization Remark]
检测到连续的逐元素计算阶段：
  - 中间 Buffer 占用：4 MB
  - 预计融合后可消除 8 MB 逻辑访存流量
当前处于严格契约模式，未授权跨阶段融合。
提示：若确认无需保留中间阶段边界，可通过显式属性 `enable_fusion` 授权编译器融合。
```

这样既守住了可预测性与控制权，又没有放弃指导用户优化的责任。

---

### 4.3 算子编译器的四层权限划分与 IR 三元契约建模

要把上述哲学真正写进编译器代码里，不能只靠口头约定，必须在 **IR（中间表示）** 设计上划分清晰的抽象层次与约束类型。

#### 1. 算子编译器的四层权限模型

```graphviz
digraph FourLayerAuthority {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  L1 [label="L1: 数学语义层（用户拥有绝对决定权）\n计算公式、数据类型、舍入规则、累加精度、Reduction 数值语义", fillcolor="#eff6ff", color="#2563eb"];
  L2 [label="L2: 算法与执行策略层（用户控制，或显式委托给编译器）\n循环结构、Tiling 分块、Fusion 融合、缓存策略、内存复用", fillcolor="#fefce8", color="#ca8a04"];
  L3 [label="L3: 硬件映射层（用户与编译器协同决定）\n并行轴映射、计算单元选择 (RVV/SCORE/Tcore)、SMEM 分配、DMA 调度", fillcolor="#fff7ed", color="#ea580c"];
  L4 [label="L4: 底层代码生成层（主要由编译器自动完成）\n指令选择 (ISel)、寄存器分配 (RA)、合法指令调度、机器码编码", fillcolor="#dcfce7", color="#16a34a"];

  L1 -> L2 -> L3 -> L4;
}
```

需要注意一个常见误区：**“硬件相关”不等于“编译器可以随便改”**。一旦用户在 L2/L3 显式指定了某个物理端口、同步事件或 DMA 时序，这些硬件相关描述同样构成了必须遵守的语义契约；只有那些用户未显式锁定的硬件细节（尤其是 L4 的寄存器分配与机器指令选择），才由编译器全权自动完成。

具体到各类常见优化，在显式控制型算子编译器中的推荐策略如下：

| 优化技术 | 建议的自动化策略 | 原因说明 |
| :--- | :---: | :--- |
| 常量折叠、无副作用死代码消除 | **自动执行** | 属于纯粹消除冗余的等价化简，不改变算法结构与可观察行为 |
| 寄存器分配、指令选择、地址计算优化 | **自动执行** | 属于 L4 底层代码生成职责，人类通常无需手工接管 |
| 合法范围内的局部指令调度 | **自动执行** | 在不违反数据/同步/数值契约的前提下隐藏硬件延迟 |
| 改变用户指定的 Tiling / 缓存策略 / 跨显式 Pipeline 融合 | **需显式授权** | 直接改写了用户的算法结构与片上资源规划 |
| 浮点重结合、降低计算精度、改变 Reduction 累加顺序 | **需数值语义许可** | 会改变浮点舍入误差与边界行为（NaN/溢出） |
| 自动 In-place / 自动 Double Buffering | **取决于内存与调度契约** | 涉及别名安全与片上存储容量预算 |

#### 2. IR 中的三元信息建模与三模式接口

为了让编译器里的几十个 Pass 都能严格遵守边界，IR 中应当明确区分三类元信息（例如通过 MLIR 的 Attribute 或 Trait 表达）：

1. **Constraint（硬性约束）**：不可逾越的红线，所有 Pass 与 Lowering **必须无条件遵守**（如“此 Pipeline 边界禁止拆分或融合”、“不可改变累加顺序”）。
2. **Hint（优化提示）**：用户提供的性能建议，编译器**可以采纳，也可以根据硬件资源实际情况忽略**（如“建议尝试展开 4 次”）。
3. **Permission（优化授权）**：用户显式交出的决策权（如 `allow_fusion = true`），表示在满足合法性（Legality）的前提下**允许编译器实施变换**。

配合面向可重构数据流 NPU 等异构芯片的 DSL，编译器还可以提供三种渐进控制模式（概念接口示例），将 **合法性（Legality）**、**收益（Profitability）** 和 **用户授权（Permission）** 解耦为三个独立判断条件：

```python
# 模式一：Automatic（类似高层描述，完全委托编译器做合法融合、分块与调度）
@kernel(mode="auto")
def compute_auto(a, b, c):
    return a + b + c

# 模式二：Controlled（保留结构，显式勾选愿意交给编译器的优化权限）
@kernel(
    mode="controlled",
    allow_fusion=True,
    allow_buffer_reuse=True,
    allow_reassociation=False # 严格禁止浮点重结合
)
def compute_ctrl(a, b, c):
    tmp = a + b
    return tmp + c

# 模式三：Explicit（完全显式控制片上存储与计算单元边界，编译器仅做验证与合法 Lowering）
@kernel(mode="explicit")
def compute_explicit(a, b, c):
    tmp = smem.alloc(a.shape)
    with pipeline(engine="score"):
        tmp = a + b
    with pipeline(engine="score"):
        out = tmp + c
    return out
```

---

### 4.4 业界主流编译器的光谱定位与辩证边界

把“自动决策 vs 用户控制”和“高层抽象 vs 底层抽象”作为两个坐标轴，业界主流编译器各自落在了不同的位置：

```graphviz
digraph CompilerSpectrum {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  XLA [label="XLA\n（高层图表达 + 高度自动优化）", fillcolor="#eff6ff", color="#2563eb"];
  Triton [label="Triton\n（用户定 Block/Tile 划分，编译器自动管向量化/访存合并/部分 SMEM）", fillcolor="#f0fdf4", color="#16a34a"];
  TVM [label="TVM TensorIR / MetaSchedule\n（用户/搜索器显式组合 Schedule Primitives + 自动调优）", fillcolor="#fefce8", color="#ca8a04"];
  Transform [label="MLIR Transform Dialect\n（用独立 IR 显式编程控制另一份 IR 的变换顺序）", fillcolor="#f3e8ff", color="#9333ea"];
  CUDA [label="CUDA C++\n（用户精细控制线程层次与 SMEM，编译器专注底层指令级优化）", fillcolor="#fff7ed", color="#ea580c"];

  XLA -> Triton -> TVM -> Transform -> CUDA [label=" 用户控制权递增 / 底层透明度递增", color="#64748b"];
}
```

最后需要补充两点**辩证思考**，避免陷入极端化教条：
- **图编译器也不能无限制优化**：图编译器虽然可以改动图结构，但同样必须严守数值精度、副作用（如 I/O、原子操作）、随机数确定性等契约底线。
- **全部显式授权也有高昂的工程代价**：如果连最基本的优化都要用户手写开关，不仅会极大拉高使用门槛，还会导致同一份代码难以跨硬件迁移，甚至让各种优化关键词之间互相冲突。**最成熟的体系不是非黑即白，而是允许用户自主选择控制粒度。**

---

## 五、Agent 时代的算子编译器重构：拆解封闭 Pass 与开放数学原语

前面四章，我们解决的是“传统人类用户 vs 编译器”如何划分权力的问题。而当 **AI Agent（具备代码生成、数学推导与硬件实测反馈迭代能力的智能体）** 进入研发流程后，一个更根本的编译器架构问题浮出了水面：

**“编译器本身，是否还应该作为高级优化策略的主要创造者？”**

### 5.1 传统固化 Pass Pipeline 的“0 到 N”能力边界

在传统编译器架构中，优化流程是这样运转的：

1. 人类编译器开发者观察到某种硬件现象或优化规律；
2. 把识别条件、代价模型（Cost Model）、改写规则（Pattern）和执行策略全部硬编码进一个封闭的 C++ **Pass** 中（例如一个包办一切的 `OptimizeMatMulPass`）；
3. 编译器按固定顺序跑完这一串预设 Pass。

假设编译器开发者总共实现了 $N$ 个高级优化变换 $\{T_1, T_2, \dots, T_N\}$，这就会形成一个难以突破的 **“0 到 N”能力边界**：

- **被固化的搜索空间**：即使数学上或硬件物理特性上存在更巧妙的融合、分块或算法等价结构，只要它落在了 $\{T_1, \dots, T_N\}$ 组合可达空间之外，传统 Pass Pipeline 就**绝对推导不出来**。
- **“收敛回平庸模板”的困境**：有时高级用户或 Agent 好不容易写出了一段绕开常规套路的精妙代码，结果一进传统编译器的规范化/重写 Pass，反而被强行匹配并“收敛”回了开发者预设的平庸模式。
- **极高的演化成本**：每出现一种新算法或新硬件特性，都必须去修改编译器 C++ 源码、新增 Pass，还要小心处理它与原有几十个 Pass 之间的顺序冲突（Phase Ordering）。

把一个封闭庞大的优化 Pass **拆解**为可正交组合的基础原语，是突破这一限制的关键一步：

```graphviz
digraph OpenComposition {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  subgraph cluster_closed {
    label="传统封闭式优化 Pass（策略硬编码在编译器内部）";
    style="rounded";
    color="#dc2626";
    C_Pass [label="OptimizeMatMulPass (黑盒)\n内部写死：识别 -> 定死 Tile 尺寸 -> 循环重排 -> 分配 SMEM -> 向量化 -> 插双缓冲", fillcolor="#fef2f2", color="#dc2626"];
  }

  subgraph cluster_open {
    label="拆解为正交基础原语 + 开放组合（由用户或 Agent 探索创造）";
    style="rounded";
    color="#16a34a";
    P [label="正交基础能力集合（DSL / Transform 原语）\nTile | Split | Reorder | Cache | Fuse | Map | Reduce | Pipeline | Sync", fillcolor="#eff6ff", color="#2563eb"];
    S1 [label="组合方案 1: Tile -> Cache -> Pipeline", fillcolor="#f0fdf4", color="#16a34a"];
    S2 [label="组合方案 2: Split -> Reorder -> Fuse", fillcolor="#f0fdf4", color="#16a34a"];
    S3 [label="组合方案 3: 结合数学重构的全新算法表达", fillcolor="#dcfce7", color="#16a34a", penwidth=1.6];

    P -> S1;
    P -> S2;
    P -> S3;
  }

  C_Pass -> P [label=" 拆解：将策略决策权移出封闭 Pass", color="#64748b", style=dashed];
}
```

---

### 5.2 为什么“暴露数学能力”比“暴露优化 Pass”上限更高？——以 Online Softmax 为例

相比“调优分块大小、调换循环顺序”，Agent + 开放数学原语带来的真正质变在于**算法级重构（Algorithmic Restructuring）**。深度学习中最经典的 **Softmax** 就是一个绝佳例子。

Softmax 的数学定义为：

$$
y_i = \frac{e^{x_i - m}}{\sum_j e^{x_j - m}}, \quad \text{其中 } m = \max_j x_j
$$

如果按公式直观拆解，传统实现需要遍历向量三趟（涉及多次完整中间访存）：
1. 第一趟遍历输入，算出全局最大值 $m$；
2. 第二趟遍历输入，算 $e^{x_i - m}$ 并累加得到分母和 $s$（若想省计算还需保存庞大的中间指数数组）；
3. 第三趟遍历，除以 $s$ 归一化输出。

如果编译器只暴露了一个黑盒的 `softmax` 算子或几个普通的循环融合 Pass，任何 Pass 都很难从这三趟独立循环的局部 Pattern 里“凭空发明”出更好的跨阶段算法。

但如果在实数数学关系上展开推导，我们会发现**Online Softmax** 满足增量递推状态更新公式：每读入一个新元素（或新分块）$x$，只需维护当前局部最大值 $m$ 和局部指数和 $s$：

$$
m' = \max(m, x)
$$

$$
s' = s \cdot e^{m - m'} + e^{x - m'}
$$

通过数学等价变换，求最大值与求指数和被合并成了一个**单趟在线递推状态更新**（这正是 **FlashAttention** 能彻底消除庞大注意力中间矩阵落盘显存的核心数学基础！）。

```graphviz
digraph OnlineSoftmaxCompare {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=9];

  subgraph cluster_trad {
    label="传统三趟实现（仅靠局部 Loop Fusion 难以跨越）";
    style="rounded";
    color="#64748b";
    T1 [label="Pass 1: 遍历输入求 Max m", fillcolor="#f1f5f9", color="#64748b"];
    T2 [label="Pass 2: 再读输入算 Exp 与 Sum s", fillcolor="#f1f5f9", color="#64748b"];
    T3 [label="Pass 3: 归一化输出", fillcolor="#f1f5f9", color="#64748b"];
    T1 -> T2 -> T3;
  }

  subgraph cluster_online {
    label="开放数学原语重构：Online Softmax";
    style="rounded";
    color="#16a34a";
    O1 [label="单趟在线递推更新状态 (m, s) -> (m', s')\n只需基础原语：Max / Exp / 状态更新 / 局部存储", fillcolor="#dcfce7", color="#16a34a", penwidth=1.6];
    O2 [label="归一化输出", fillcolor="#f0fdf4", color="#16a34a"];
    O1 -> O2;
  }
}
```

> [!NOTE] 数学重构的语义细节
> 需要留意的是，Online Softmax 在实数域上等价，但浮点运算的**舍入误差行为**与三趟计算并不完全逐比特一致（这也呼应了第三章的数值语义契约）；同时在最终归一化阶段，依然需要能够再次读取输入 $x_i$ 或在分块内部暂存局部结果。

但这个例子深刻地证明了一件事：**增加一种高级优化方案，不一定需要去编译器里硬写一个新的 C++ Pass；只要 DSL 足够开放、把基础数学与硬件控制原语暴露清楚，Agent 就能直接写出重构后的新算法 DSL 程序！**

从搜索空间的角度来看，两者的覆盖范围完全不在一个量级：

```graphviz
digraph SearchSpace {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];

  subgraph cluster_hw {
    label="1. 硬件物理支持且满足语义契约的全部合法实现空间";
    style="rounded,dashed";
    color="#94a3b8";
    subgraph cluster_dsl {
      label="2. 开放数学与硬件原语 DSL 可表达的程序空间（含算法重构解）";
      style="rounded";
      color="#16a34a";
      fillcolor="#f0fdf4";
      subgraph cluster_pass {
        label="3. 传统固化 Pass 组合的可达空间（0..N 边界）";
        style="rounded";
        color="#2563eb";
        fillcolor="#eff6ff";
        OldOpt [label="传统优化器能找到的局部极值", fillcolor="#dbeafe", color="#2563eb"];
      }
      NewOpt [label="新算法重构 / 跨层融合最优解\n（如 Online Softmax、定制跨 Engine 流水线）", fillcolor="#dcfce7", color="#16a34a", penwidth=1.8];
    }
  }
}
```

---

### 5.3 业界前沿探索：从可编程调度到面向 Agent 的 DSL

这一思路并非凭空设想，实际上正好契合了编译器领域近年的几大演进脉络：

1. **MLIR Transform Dialect**：把“做什么计算（Payload IR）”和“怎么变换它（Transform IR）”彻底拆开，允许外部控制流精确编排对哪些 Op 执行哪些变换与顺序，实现机制与策略的彻底解耦。
2. **TVM TensorIR / MetaSchedule**：不再把最优调度写死在 C++ Pass 里，而是暴露可组合的 Schedule Primitives（分块、绑定、缓存读写），交由搜索器结合真机硬件 Profiler 实测调优。
3. **Equality Saturation（等价饱和 / E-Graph）**：通过数学等价重写规则，在 E-Graph 中同时保留转换前后的所有等价表达（避免过早收敛到单一分支），延迟到最后再根据代价模型提取最优解，彻底缓解 Pass 顺序冲突（Phase Ordering）问题。
4. **PyTorch KernelAgent**：利用多 Agent 编排自动生成并迭代修改 Triton GPU Kernel，直接读取真机硬件性能反馈闭环优化，在 KernelBench L1 的 100 个任务中有 65 个超过了默认 `torch.compile` 的性能。
5. **$\mu$CUTLASS（2026 研究）**：专门针对 GPU Kernel 优化 Agent 重新设计一套紧凑 DSL——在保留核心优化控制权的同时降低语法噪音，并结合硬件理论性能上限（Speed-of-Light Guidance）引导 Agent 搜索。这正印证了“**为 Agent 与数学关系重新设计 DSL 接口**”的架构方向。

---

### 5.4 辩证审视：拆解“封闭策略”，而非消灭“编译器确定性核心”

在推进“拆掉绝大多数 Pass”这一架构理念时，必须保持清醒的工程边界意识，避免从一个极端走向另一个极端：

1. **Pass 只是组织形式，真正要拆的是“硬编码的封闭策略”**：
   可参数化、单职责、可组合、可验证的小粒度 Pass（或 Pattern），本身依然是编译器最可靠的工程积木，它可以作为工具被 Agent 调用，无需连载体一起消灭。
2. **Agent 存在推理与搜索预算限制**：
   开放整个数学空间不等于 Agent 每次都能瞬间找到全局最优解；如果连基础表达都被剥离，Agent 的搜索空间反而可能发生组合爆炸、成本飙升且结果不稳定。
3. **数学等价 $\neq$ 程序语义等价，正确性裁决权必须留在编译器**：
   实数分配律 $(a+b)c = ac + bc$ 在浮点算术中并不绝对成立，随机测试（Fuzzing）也无法证明所有边界输入下的等价性。**别名检查、内存依赖、同步死锁检测、数值语义与硬件资源超限检查，必须由确定性的编译器核心一票否决。**
4. **绝不让 Agent 重新发明已经成熟的基础优化**：
   常量折叠、死代码消除（DCE）、公共子表达式消除、局部地址计算化简、寄存器分配、合法机器指令选择——这些领域传统编译器已经千锤百炼且确定性极强，让 LLM/Agent 每次重新推导纯属浪费推理算力。

---

### 5.5 面向 Agent 的现代算子编译器参考架构

综合以上所有的技术机理、语义契约与分工边界，我们可以勾勒出一套**“开放表达 + 确定性编译器核 + 实测闭环”**的现代算子编译器架构：

```mermaid
flowchart TD
    User["1. 用户定义目标<br/>数学语义 · 数值精度契约 · 性能目标"] --> Agent["2. Agent 优化决策层<br/>数学关系推导 (如 Online Softmax) · 算法重构 · 策略探索"]
    Agent -->|"生成/改写程序"| DSL["3. 开放 DSL 表达层<br/>基础数学原语 | 索引映射 | 存储控制 | 并行轴 | 数据流与同步原语"]
    DSL --> Core["4. 确定性编译器核心（不可动摇的底座）<br/>语义与契约校验 | 资源约束检查 | 授权范围内常规优化 | Lowering | 寄存器分配与机器码生成"]
    Core <-->|"开放分析查询接口 (API)<br/>依赖查询 / 寄存器压力估算 / SMEM 占用 / 合法性诊断"| Agent
    Core --> HW["5. 硬件执行 (NPU / GPU / CPU)"]
    HW --> Prof["6. Profiler 实测与验证反馈<br/>正确性比对 · 延迟 · 带宽 · Cache 行为 · 算力利用率"]
    Prof -->|"结构化性能瓶颈反馈，驱动下一轮演化"| Agent

    style User fill:#f8fafc,stroke:#64748b
    style Agent fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style DSL fill:#f3e8ff,stroke:#9333ea
    style Core fill:#fefce8,stroke:#ca8a04,stroke-width:2px
    style HW fill:#f1f5f9,stroke:#475569
    style Prof fill:#f0fdf4,stroke:#16a34a
```

在这套架构中，传统编译器与外部智能体各司其职：

| 职责模块 | 最适合的承担者 | 核心价值 |
| :--- | :--- | :--- |
| **算法重构与数学关系推导** | 人类专家 / Agent | 突破预设模板，发现如 Online Softmax 的本质性算法改进 |
| **复杂执行策略探索** | Agent / AutoTuner | 依据实测反馈探索分块、流水线与跨 Engine 协同 |
| **常规确定性局部优化** | 传统编译器核心 | 常量折叠、DCE、地址化简、指令选择、寄存器分配 |
| **语义契约、依赖与资源合法性校验** | 确定性编译器核心 | 守住正确性底线，保证任何情况下不生成非法硬件指令 |
| **可观测性分析查询服务（Query API）** | 编译器向 Agent 暴露 | 让 Agent 直接查询内存依赖、寄存器压力估算、SMEM 占用、Pipeline 合法性与优化失败原因，告别盲目试错 |
| **最终真实性能裁决** | 硬件 Profiler / Benchmark | 取代不准确的静态 Cost Model，以真机实测结果为准 |

---

## 六、总结

回到最初的那个问题——**“C++ 中的 `a + b + c` 会不会自动消掉中间内存？”** 我们现在可以站在整个编译系统架构的高度给出一个立体而完整的总结：

1. **在机制层**：标量靠寄存器复用自动消除中间内存；对象与张量靠普通运算符重载无法跨边界自动融合，**In-place 只消除了空间分配，唯有 Loop/Operator Fusion（或 C++ 表达式模板）才能把中间结果留在寄存器/片上通道里，从根本上消除中间访存。**
2. **在 AI 编译器层**：SSA Value 本身不占用内存。Lowering 时通过 **Memory Planning** 减少峰值占用、通过 **In-place Bufferization** 复用已有内存、通过 **Operator Fusion / Dataflow** 彻底不进内存，三者层层递进。
3. **在边界与契约层**：随着数组级缓存变换与硬件调度的介入，局部最优可能破坏全局最优。编译器必须严格区分 **Legality（合法性）、Profitability（收益）、Policy（策略）与 Authority（决策权）**，通过 **Constraint / Hint / Permission** 将机制与策略分离。
4. **在架构演进层**：图编译器偏向“基于目标的自动优化”，算子编译器偏向“提供表达完备性与可预测的显式控制”。面向 Agent 时代，把硬编码策略从封闭 Pass 中拆解出来，将正交的数学与硬件原语开放给外部探索，同时把依赖分析、合法性校验与底层代码生成沉淀为**确定性的编译器核心底座**，正是现代高性能编译器的演进方向。
