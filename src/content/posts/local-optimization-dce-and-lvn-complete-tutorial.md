---
author: hqu-little-boy
pubDatetime: 2026-11-30T10:45:00Z
title: 编译器局部优化完全指南：从死代码消除（DCE）到局部值编号（LVN）的算法直觉、图解与 C++17 实战
featured: false
draft: false
tags:
  - 编译原理
  - 编译器优化
  - 死代码消除
  - 局部值编号
  - C++
  - 教程
description: 面向初学者的编译器局部优化系统教程（基于 Cornell CS6120 与 Bril IR）。从“局部/全局/过程间”三大优化分类出发，结合多张 Graphviz 与 Mermaid 可视化图表，深入剖析死代码消除（单次遍历、迭代收敛、基于覆盖变量的局部 DCE 及跨基本块陷阱）与局部值编号（LVN 的“值与变量分离”哲学、值表与环境映射、CSE/复制传播/常量折叠/交换律规范化/变量重命名）。每个专业术语均在首次出现时附带通俗解释，并在对应章节随堂附带 5 份各自独立可编译运行的 C++17 实验源码与实测输出。
---

> **导读**：为什么同样一段 C++ 或 Python 代码，开了编译器优化（比如 `-O2`）之后运行速度能快上好几倍？因为编译器在背后默默充当了一位“精打细算的工程管家”——把算了却没人用的废代码删掉、把重复算了两遍的表达式直接复用、把能提前算出来的常量在编译期就算好。
>
> 本文基于康奈尔大学经典课程 **CS6120（Advanced Compilers，高级编译器）** 的两节核心内容（**P3：局部优化与死代码消除** 与 **L4：局部值编号**），带你从零打通编译器后端/中端最经典、最优雅的两大基础优化技术：
>
> 1. **死代码消除（DCE, Dead Code Elimination）**：如何安全地删掉对程序最终输出毫无贡献的指令？为什么删一次不够，需要“迭代到收敛”？基本块内部的“覆盖赋值”又该如何捕捉？
> 2. **局部值编号（LVN, Local Value Numbering）**：为什么只需要“值表 + 环境映射”两个小表格，走一遍基本块就能**同时**搞定公共子表达式消除（CSE）、复制传播（Copy Propagation）、常量折叠（Constant Folding）和死代码铺垫？
>
> 为了照顾**零基础初学者**，本文在每一个专业名词首次出现时都会给出通俗解释，配备 **9 张 Graphviz 与 Mermaid 可视化图表**，并在每个核心章节随堂提供**独立、短小、可直接编译运行的 C++17 实验源码**，方便你边学边改边跑。

---

## 目录（Table of contents）

---

## 零、初学者前置核心名词速查表

在正式发车前，花 1 分钟扫一眼下面这张“行军词典”。正文中第一次出现这些概念时，我们还会结合具体代码和图解再细讲一遍：

| 术语 / 缩写 | 英文全称 | 通俗解释 |
| :--- | :--- | :--- |
| **IR（中间表示）** | Intermediate Representation | 编译器内部的“通用草稿纸语言”。源码先翻译成结构规整的 IR，方便统一做优化，再翻译成各种 CPU 的机器码。 |
| **Bril** | Big Red Intermediate Language | 康奈尔大学设计的一种极简教学用 IR，指令像“三地址码”一样简单清晰，非常适合手写优化器练习。 |
| **基本块（BB）** | Basic Block | 一段**直线执行、绝不拐弯**的指令序列：只能从第 1 条进，只能从最后 1 条出，中间没有任何分支跳转。 |
| **控制流图（CFG）** | Control Flow Graph | 把基本块当成“节点”、把 `if/else`/循环跳转当成“箭头”画出来的程序路线图。 |
| **副作用（Side Effect）** | Side Effect | 指令除了给变量赋值之外，对外部世界产生可观测影响的行为（例如 `print` 打印输出、写内存、读写磁盘）。 |
| **纯指令（Pure Instruction）** | Pure Instruction | 只做计算并把结果赋值给目标变量、**没有任何副作用**的指令（如 `add`、`mul`）。 |
| **定义（Def）与使用（Use）** | Definition & Use | 给变量赋值称为**定义**（如 `x = ...`）；把变量当作参数读取称为**使用**（如 `add x, y` 中的 `x` 和 `y`）。 |
| **死代码消除（DCE）** | Dead Code Elimination | 删除“执行了但对程序输出没有任何影响”的代码，让程序更精简、跑得更快。 |
| **局部值编号（LVN）** | Local Value Numbering | 在单个基本块内，给每个独一无二的计算**值**分配编号，从而把“变量名”和“计算值”解绑的统一优化框架。 |
| **公共子表达式消除（CSE）** | Common Sub-expression Elimination | 发现某个表达式之前已经算过、操作数也没变，直接拿旧结果来用，不再重复计算。 |
| **复制传播（Copy Propagation）** | Copy Propagation | 若 `y = id x`（只是把 `x` 抄给 `y`），后面用到 `y` 的地方直接改用 `x`，消除多余搬运。 |
| **常量折叠（Constant Folding）** | Constant Folding | 操作数在编译时就确定是常量时，编译器直接算出结果（如把 `4 + 2` 直接变成 `6`）。 |

下面是全篇的知识全景路线图：

```mermaid
flowchart TD
    Root["编译器局部优化全景图"] --> S1["一、优化分类<br/>局部(基本块) / 全局(函数CFG) / 过程间(跨函数)"]
    Root --> S2["二、死代码消除 (DCE)<br/>副作用识别 | 全局单次DCE | 迭代收敛"]
    Root --> S3["三、局部 DCE 与边界陷阱<br/>lastDef 覆盖消除 | 不可跨基本块"]
    Root --> S4["四、局部值编号 (LVN)<br/>值与变量分离 | 值表 + 环境映射"]
    Root --> S5["五、LVN 五大扩展优化<br/>复制传播 | 常量折叠 | 交换律 | 变量重命名"]
    Root --> S6["六、工程实践与总结<br/>动态指令计数 | 避坑清单 | 进阶路径"]

    S1 --> S2
    S2 --> S3
    S3 --> S4
    S4 --> S5
    S5 --> S6

    style Root fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style S1 fill:#f0fdf4,stroke:#16a34a
    style S2 fill:#fefce8,stroke:#ca8a04
    style S3 fill:#fff7ed,stroke:#ea580c
    style S4 fill:#f3e8ff,stroke:#9333ea
    style S5 fill:#ecfeff,stroke:#0891b2
    style S6 fill:#fef2f2,stroke:#dc2626
```

---

## 一、在动手之前：认识一下 Bril 指令与优化分类

### 1.1 初学者先看懂例子里的“指令长什么样”

在这篇文章中，我们会用类似 **Bril**（康奈尔大学 CS6120 课程使用的教学用 **IR，即中间表示 Intermediate Representation**）的伪代码来演示优化过程。为什么不用 C++ 直接演示？因为 C++ 语法里有循环、指针、隐式类型转换、运算符重载等太多干扰项，而优化器的核心逻辑需要看清每一步**操作（Opcode）**、**输入参数（Args）**和**输出目标（Dest）**。

在 Bril 风格的三地址指令中，每条指令都像下面这样直白：

```text
dest: type = opcode arg1, arg2
```

- **`dest`（目标变量，Destination）**：计算结果存到哪个变量里（像 `print` 这种只输出不赋值的指令就没有 `dest`）。
- **`opcode`（操作码，Operation Code）**：要执行的动作，比如 `const`（生成常量）、`add`（加法）、`mul`（乘法）、`id`（原样复制变量值）、`print`（打印到屏幕）。
- **`args`（操作数/参数，Arguments）**：参与计算的数据来源，可以是变量名，也可以是 `const` 后面的数字字面量。

### 1.2 根据“视野范围”，编译器优化分为三大类

编译器在做优化时，能看到的代码范围越大，能发掘的优化机会就越多，但分析难度和耗时也会呈指数级上升。根据**处理控制流（Control Flow，即程序执行时的跳转、分支与循环路线）**的方式，编译器优化可分为三类：

#### 1. 局部优化（Local Optimization）
- **视野范围**：**单个基本块（Basic Block）**内部。
  - *名词解释*：**基本块**是一段“单入口、单出口”的直线代码序列——程序只能从第 1 条指令走进来，顺着一条一条往下执行，直到最后 1 条指令才能跳走；中间既不能半路跳出，也不能从外面半路插队跳进来。
- **核心特点**：不需要处理复杂的 `if/else` 或循环控制流，只需像“扫地机”一样**从头到尾线性扫描**指令序列即可。
- **优势**：实现极其简单，分析速度极快。
- **典型代表**：基本块内的公共子表达式消除、局部死代码消除、局部值编号（LVN）。

#### 2. 全局优化（Global Optimization）
- **视野范围**：**整个函数**内部。
- **核心特点**：需要跨过多个基本块，分析完整的**控制流图（CFG, Control Flow Graph，把基本块当作节点、把跳转分支当作有向边的图结构）**。
- **挑战**：分支合并、循环回边等控制流会让变量的值变得不确定，优化难度显著增加。
- **特别提醒**：在编译原理中，**“全局（Global）”指的是单个函数内部，而不是整个程序**！

#### 3. 过程间优化（Inter-procedural Optimization, IPO）
- **视野范围**：**多个函数之间**（跨函数边界）。
- **核心特点**：需要构建**调用图（Call Graph）**来分析函数之间的调用关系与参数传递。
- **复杂度**：最高，不仅分析慢，往往还需要把整个程序（多个源文件）一起加载进来。
- **典型代表**：**函数内联（Inlining**，把被调用的小函数代码直接原地展开到调用点，消除函数调用开销）、**过程间常量传播**（发现某函数所有调用点传入的参数都是 `5`，直接把函数体内的该参数替换成 `5`）。

> [!TIP] 容易读混的专业术语提醒
> 局部优化和全局优化因为都局限在**单个函数内部**，合称为**过程内优化（intra-procedural optimization）**；而跨函数的叫**过程间优化（inter-procedural optimization）**。
>
> 英文里 `intra-`（内部）和 `inter-`（之间）发音非常相似，口头讨论时极易听混，因此工程和教学中**建议直接使用“局部（Local）”和“全局（Global）”**这两个词。

下面这张 Graphviz 图清晰对比了三类优化的“视野边界”：

```graphviz
digraph OptScopes {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_inter {
    label="3. 过程间优化 (Inter-procedural)：跨多个函数";
    style="filled,rounded";
    color="#9333ea";
    fillcolor="#faf5ff";

    subgraph cluster_global {
      label="2. 全局优化 (Global / Intra-procedural)：整个函数 foo() 的 CFG";
      style="filled,rounded";
      color="#2563eb";
      fillcolor="#eff6ff";

      subgraph cluster_local {
        label="1. 局部优化 (Local)：单个基本块";
        style="filled,rounded";
        color="#16a34a";
        fillcolor="#dcfce7";

        BB1 [label="基本块 BB1\na = const 4\nb = const 2\nsum = add a b\nbranch cond", fillcolor="#bbf7d0", color="#15803d"];
      }

      BB2 [label="基本块 BB2\nx = mul sum 2", fillcolor="#dbeafe", color="#1d4ed8"];
      BB3 [label="基本块 BB3\ny = call bar(sum)", fillcolor="#dbeafe", color="#1d4ed8"];
      BB4 [label="基本块 BB4\nprint z", fillcolor="#dbeafe", color="#1d4ed8"];

      BB1 -> BB2 [label="true"];
      BB1 -> BB3 [label="false"];
      BB2 -> BB4;
      BB3 -> BB4;
    }

    BarFunc [label="另一个函数 bar(p)\nreturn add p 1", fillcolor="#f3e8ff", color="#7e22ce"];
    BB3 -> BarFunc [label="函数调用边 (Call Edge)", style=dashed, color="#7e22ce"];
  }
}
```

---

## 二、死代码消除（Dead Code Elimination, DCE）

**死代码消除（DCE）**是编译器最基础、也最立竿见影的优化技术之一：把那些**执行了也不会对程序最终输出产生任何影响**的“无用代码”直接删掉，从而减少指令数，让程序执行更快。

### 2.1 什么时候一条指令可以安全删除？

一条指令要想被安全地判定为“死代码（Dead Code）”，必须同时满足以下 **3 个缺一不可的条件**：

1. **指令赋值给一个变量**（即存在目标变量 `dest`）。
2. **该变量在函数中从未被任何其他指令使用**（没有任何指令把它当成 `args`）。
3. **指令没有副作用（Side Effect）**。

> [!IMPORTANT] 什么是“副作用（Side Effect）”与“纯指令（Pure Instruction）”？
> - **纯指令（Pure Instruction）**：它就像数学里的纯函数——唯一的任务就是算出一个结果并存进目标变量 `dest`，既不改变屏幕显示，也不修改全局内存或文件。如果没人用它的结果，整条指令就可以人间蒸发。例如 `c = add a, b`。
> - **有副作用的指令（Side-effecting Instruction）**：除了赋值（或者根本不赋值）之外，还会对外部产生可观测的影响。典型的比如 **`print` 指令**（向控制台输出）、写内存（Store）、抛出异常、修改全局变量或发起网络请求。**即使它没有返回值，或者返回值没人用，也绝不能删掉！**

### 2.2 全局死代码消除（单次遍历算法）

最朴素的全局 DCE 算法只需做**两趟线性扫描**：

1. **第一趟（收集使用集合）**：遍历程序中的所有指令，把每条指令用到的所有输入变量 `arg` 都放进一个集合 `usedVars` 中。
2. **第二趟（过滤无用指令）**：再遍历一遍指令。如果一条指令**没有目标变量**、或者**有副作用**、或者它的目标变量 **`dest` 出现在 `usedVars` 里**，就保留；否则直接删除！

**伪代码**：

```text
function globalDCE(program):
    usedVars = {}
    for each instruction in program:
        for each arg in instruction.args:
            usedVars.add(arg)

    result = []
    for each instruction in program:
        if instruction.dest == null or instruction.hasSideEffects():
            result.add(instruction)
        else if instruction.dest in usedVars:
            result.add(instruction)
        // 否则删除指令

    return result
```

**独立可运行 C++17 实验源码（`01_global_dce.cpp`）**：

```cpp
#include <iostream>
#include <string>
#include <unordered_set>
#include <vector>

struct Instruction {
    std::string dest;               // 空字符串表示无目标变量（如 print）
    std::string type;
    std::string opcode;
    std::vector<std::string> args;

    bool hasSideEffects() const {
        return opcode == "print";
    }
};

std::vector<Instruction> globalDCE(const std::vector<Instruction>& instructions) {
    std::unordered_set<std::string> usedVars;
    for (const auto& inst : instructions) {
        if (inst.opcode == "const") continue;  // 常量字面量不是变量引用
        for (const auto& arg : inst.args) {
            usedVars.insert(arg);
        }
    }

    std::vector<Instruction> result;
    for (const auto& inst : instructions) {
        if (inst.dest.empty() || inst.hasSideEffects()) {
            result.push_back(inst);
        } else if (usedVars.find(inst.dest) != usedVars.end()) {
            result.push_back(inst);
        }
    }
    return result;
}

void printProgram(const std::string& title, const std::vector<Instruction>& prog) {
    std::cout << "=== " << title << " ===\n";
    for (const auto& inst : prog) {
        if (!inst.dest.empty()) std::cout << "  " << inst.dest << ": " << inst.type << " = ";
        else std::cout << "  ";
        std::cout << inst.opcode;
        for (const auto& arg : inst.args) std::cout << " " << arg;
        std::cout << "\n";
    }
}

int main() {
    std::vector<Instruction> prog = {
        {"a", "int", "const", {"5"}},
        {"b", "int", "const", {"10"}},
        {"c", "int", "add", {"a", "b"}},
        {"", "void", "print", {"a"}}
    };

    printProgram("Original", prog);
    printProgram("After single globalDCE", globalDCE(prog));
    return 0;
}
```

编译运行（`g++ -std=c++17 -O2 -Wall -Wextra 01_global_dce.cpp -o 01_global_dce && ./01_global_dce`）实测输出：

```text
=== Original ===
  a: int = const 5
  b: int = const 10
  c: int = add a b
  print a
=== After single globalDCE ===
  a: int = const 5
  b: int = const 10
  print a
```

Wait——你有没有敏锐地发现一个问题？在上面的输出里，`c = add a, b` 被删掉之后，`b = const 10` 其实也没有人用了，为什么 `b` 还留在那里？！

### 2.3 单次遍历的局限性：链式死代码

看下面这个更有代表性的例子，我们把指令之间的**数据依赖关系**画出来就一目了然了：

```text
a = const 5
b = const 10
c = add a, b    # c 只被 d 使用
d = mul c, 2    # d 从未被使用
print a
```

如果只跑**一次** `globalDCE`：
- 在第一趟收集 `usedVars` 时，`d = mul c, 2` 这条指令本身虽然是死的，但它**把 `c` 放进了 `usedVars`**！
- 结果第二趟扫描时，算法只敢删除 `d = mul c, 2`，却不敢删除 `c = add a, b`（因为 `c` 在 `usedVars` 里），更别提 `b = const 10` 了！

这种“一环扣一环、整条链条最终都没用”的代码，叫作**链式死代码（Chained Dead Code）**。

---

## 三、迭代优化：一直删到程序不再变化（收敛）

既然删掉下游的死代码（`d`）后，上游的 `c` 才会暴露出“无人使用”的真面目，最直观的办法是什么？——**套一个 `while` 循环，反复执行 `globalDCE`，直到程序大小不再改变为止！**

在编译原理中，这种“不断重复优化直到没有任何新变化发生”的状态，叫做**收敛（Convergence）**，或者**到达不动点（Fixed Point）**。

### 3.1 迭代到收敛的算法与优缺点

**伪代码**：

```text
function iterativeDCE(program):
    changed = true
    while changed:
        oldSize = program.size()
        program = globalDCE(program)
        changed = (program.size() != oldSize)
    return program
```

- **优点**：
  - **实现极其简单**：只需把单次遍历算法包在一个 `while` 循环里。
  - **能彻底清理任意长度的链式死代码**：上一轮删掉的指令，会自然解放下一轮的清理目标。
- **缺点**：
  - **不是理论上最高效的实现**：如果一条死代码链有 $N$ 层深，最坏需要扫描整个程序 $N+1$ 遍（工业级编译器通常会用 **Worklist 工作表算法**沿着逆向依赖边逐个消除，只需 $O(V+E)$）。但在教学和中小规模函数上，迭代到收敛性价比极高！

### 3.2 图解链式死代码的迭代收敛过程

下面用 Graphviz 追踪上面那个例子，看第 1 轮、第 2 轮、第 3 轮是如何把整条死分支连根拔起的：

```graphviz
digraph IterativeDCE {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_r1 {
    label="第 1 轮：初始状态 → 删掉末端 d";
    style="filled,rounded";
    color="#dc2626";
    fillcolor="#fef2f2";

    A1 [label="a = const 5\n(被 print 使用 → 保留)", fillcolor="#dcfce7", color="#15803d"];
    B1 [label="b = const 10\n(被 c 使用 → 暂留)", fillcolor="#fef9c3", color="#a16207"];
    C1 [label="c = add a, b\n(被 d 使用 → 暂留)", fillcolor="#fef9c3", color="#a16207"];
    D1 [label="d = mul c, 2\n(无人使用 → 第1轮删除!)", fillcolor="#fee2e2", color="#b91c1c", style="filled,rounded,dashed"];
    P1 [label="print a\n(有副作用 → 根保留)", fillcolor="#dbeafe", color="#1d4ed8"];

    A1 -> P1;
    A1 -> C1;
    B1 -> C1;
    C1 -> D1;
  }

  subgraph cluster_r2 {
    label="第 2 轮：d 消失后 c 暴露 → 删掉 c";
    style="filled,rounded";
    color="#ea580c";
    fillcolor="#fff7ed";

    A2 [label="a = const 5\n(保留)", fillcolor="#dcfce7", color="#15803d"];
    B2 [label="b = const 10\n(仍被 c 使用 → 暂留)", fillcolor="#fef9c3", color="#a16207"];
    C2 [label="c = add a, b\n(无人使用 → 第2轮删除!)", fillcolor="#fee2e2", color="#b91c1c", style="filled,rounded,dashed"];
    P2 [label="print a\n(保留)", fillcolor="#dbeafe", color="#1d4ed8"];

    A2 -> P2;
    A2 -> C2;
    B2 -> C2;
  }

  subgraph cluster_r3 {
    label="第 3 轮：c 消失后 b 暴露 → 删掉 b（第 4 轮无变化，收敛结束）";
    style="filled,rounded";
    color="#16a34a";
    fillcolor="#f0fdf4";

    A3 [label="a = const 5\n(保留)", fillcolor="#dcfce7", color="#15803d"];
    B3 [label="b = const 10\n(无人使用 → 第3轮删除!)", fillcolor="#fee2e2", color="#b91c1c", style="filled,rounded,dashed"];
    P3 [label="print a\n(保留)", fillcolor="#dbeafe", color="#1d4ed8"];

    A3 -> P3;
  }
}
```

最终收敛结果极其干净：
```text
a = const 5
print a
```

**独立可运行 C++17 实验源码（`02_iterative_dce.cpp`）**：

```cpp
#include <iostream>
#include <string>
#include <unordered_set>
#include <vector>

struct Instruction {
    std::string dest;
    std::string type;
    std::string opcode;
    std::vector<std::string> args;

    bool hasSideEffects() const {
        return opcode == "print";
    }
};

std::vector<Instruction> globalDCE(const std::vector<Instruction>& instructions) {
    std::unordered_set<std::string> usedVars;
    for (const auto& inst : instructions) {
        if (inst.opcode == "const") continue;
        for (const auto& arg : inst.args) {
            usedVars.insert(arg);
        }
    }

    std::vector<Instruction> result;
    for (const auto& inst : instructions) {
        if (inst.dest.empty() || inst.hasSideEffects() ||
            usedVars.find(inst.dest) != usedVars.end()) {
            result.push_back(inst);
        }
    }
    return result;
}

std::vector<Instruction> iterativeDCE(std::vector<Instruction> program) {
    bool changed;
    do {
        size_t oldSize = program.size();
        program = globalDCE(program);
        changed = (program.size() != oldSize);
    } while (changed);
    return program;
}

void printProgram(const std::string& title, const std::vector<Instruction>& prog) {
    std::cout << "=== " << title << " ===\n";
    for (const auto& inst : prog) {
        if (!inst.dest.empty()) std::cout << "  " << inst.dest << ": " << inst.type << " = ";
        else std::cout << "  ";
        std::cout << inst.opcode;
        for (const auto& arg : inst.args) std::cout << " " << arg;
        std::cout << "\n";
    }
}

int main() {
    std::vector<Instruction> prog = {
        {"a", "int", "const", {"5"}},
        {"b", "int", "const", {"10"}},
        {"c", "int", "add", {"a", "b"}},
        {"d", "int", "mul", {"c", "c"}},
        {"", "void", "print", {"a"}}
    };

    printProgram("Original", prog);
    printProgram("After single globalDCE", globalDCE(prog));
    printProgram("After iterativeDCE", iterativeDCE(prog));
    return 0;
}
```

编译运行（`g++ -std=c++17 -O2 -Wall -Wextra 02_iterative_dce.cpp -o 02_iterative_dce && ./02_iterative_dce`）实测输出：

```text
=== Original ===
  a: int = const 5
  b: int = const 10
  c: int = add a b
  d: int = mul c c
  print a
=== After single globalDCE ===
  a: int = const 5
  b: int = const 10
  c: int = add a b
  print a
=== After iterativeDCE ===
  a: int = const 5
  print a
```

---

## 四、局部死代码消除：捕捉“还没用就被覆盖”的赋值

### 4.1 全局 DCE 也抓不到的浪费

把眼光放回单个基本块内部，来看下面这段非常常见的代码：

```text
x = const 5
y = const 10
x = add y, 1    # 这里覆盖了 x，而上面的 x = const 5 从未被用过！
print x
```

人眼扫一眼就知道第 1 条 `x = const 5` 纯属多余——`x` 刚被赋成 `5`，还没来得及被任何人读取，就被第 3 条重新赋值成 `y + 1` 给覆盖掉了。

但前面写的 `globalDCE` **删不掉**第 1 条！为什么？因为 `globalDCE` 只记住了“变量名 `x` 有没有被使用过”。第 4 行的 `print x` 确实使用了 `x`，于是 `globalDCE` 误以为所有对 `x` 的赋值都很有用，不敢动第 1 条。

### 4.2 基于覆盖变量的局部 DCE 原理与算法

为了解决“同一变量名在不同时刻被重复定义”的问题，我们提出**局部死代码消除（Local DCE）**的判定规则：

如果满足以下 **3 个条件**，就可以安全删除前一次赋值：
1. 指令 $i$ 给变量 $V$ 赋值（定义 $V$）。
2. 在**同一个基本块内**，后续的指令 $j$（$j > i$）再次给变量 $V$ 赋值（覆盖 $V$）。
3. 在指令 $i$ 与指令 $j$ 之间，变量 $V$ **从未被任何指令当成参数使用过**（甚至指令 $j$ 自己的参数里也没有用旧 $V$）。

#### 核心数据结构：`lastDef`
我们维护一张哈希表 **`lastDef`（最近未使用的定义表）**：
- **Key**：变量名 `V`
- **Value**：变量 `V` 最近一次被赋值、且**到目前为止还没被使用过**的那条指令索引 `i`。

遍历基本块中的每条指令 `i` 时，严格遵循**“先查使用，再查定义”**的顺序：
1. **先处理读取（`args`）**：如果指令 `i` 用到了变量 `arg`，说明 `arg` 之前的定义是有价值的！立刻把 `arg` 从 `lastDef` 中**移除**（表示“已经消费过了，不能删”）。
2. **再处理写入（`dest`）**：如果指令 `i` 给 `dest` 赋值，先查一下 `dest` 是否还躺在 `lastDef` 里：
   - 如果还在，说明**上一个给 `dest` 赋值的指令还没被人用过，现在又要被覆盖了**——直接把 `lastDef[dest]` 标记为删除！
   - 最后更新 `lastDef[dest] = i`，记录最新的这次定义。

> [!NOTE] 为什么必须是“先查使用，再查定义”？
> 想想看 `x = add x, 1` 这条指令！它既**读了**旧的 `x`，又**写了**新的 `x`。如果先处理定义，就会错误地认为前面的 `x` 没被使用而把它删掉！先查 `args` 再查 `dest`，就能保证 `x = add x, 1` 正确地保留前面的 `x`。

下面是 `localDCE` 算法的状态机流程：

```mermaid
flowchart TD
    Start(["遍历基本块第 i 条指令 inst"]) --> ReadArgs["1. 检查读取：遍历 inst.args<br/>从 lastDef 中移除每个 arg<br/>(表示旧定义已被消费，安全了)"]
    ReadArgs --> HasDest{"2. 检查写入：<br/>inst.dest 是否非空？"}
    HasDest -- "否 (如 print)" --> NextInst(["进入下一条指令 i+1"])
    HasDest -- "是" --> InLastDef{"lastDef 中是否已存在 inst.dest？"}
    InLastDef -- "是 (刚定义又被覆盖且中间未用!)" --> MarkDel["标记 deleted[lastDef[dest]] = true"]
    InLastDef -- "否" --> UpdateDef["更新 lastDef[dest] = i"]
    MarkDel --> UpdateDef
    UpdateDef --> NextInst
```

**伪代码**：

```text
function localDCE(basicBlock):
    lastDef = {}  // 变量 -> 指令索引
    deleted = [false] * len(basicBlock)

    for i in range(len(basicBlock)):
        inst = basicBlock[i]

        // 1. 检查使用：如果变量被使用，从 lastDef 中移除
        for arg in inst.args:
            lastDef.remove(arg)

        // 2. 检查定义
        if inst.dest != null:
            if inst.dest in lastDef:
                // 标记之前的定义为删除
                deleted[lastDef[inst.dest]] = true

            // 更新 lastDef
            lastDef[inst.dest] = i

    // 构建结果
    result = []
    for i in range(len(basicBlock)):
        if not deleted[i]:
            result.add(basicBlock[i])

    return result
```

**独立可运行 C++17 实验源码（`03_local_dce.cpp`）**：

```cpp
#include <iostream>
#include <string>
#include <unordered_map>
#include <vector>

struct Instruction {
    std::string dest;
    std::string type;
    std::string opcode;
    std::vector<std::string> args;
};

std::vector<Instruction> localDCE(const std::vector<Instruction>& basicBlock) {
    std::unordered_map<std::string, size_t> lastDef;
    std::vector<bool> deleted(basicBlock.size(), false);

    for (size_t i = 0; i < basicBlock.size(); ++i) {
        const auto& inst = basicBlock[i];

        // 1. 先检查使用：如果变量被读取，从 lastDef 中移除
        if (inst.opcode != "const") {
            for (const auto& arg : inst.args) {
                lastDef.erase(arg);
            }
        }

        // 2. 再检查定义：若上次定义至今未被使用，则标记删除前一条定义
        if (!inst.dest.empty()) {
            auto it = lastDef.find(inst.dest);
            if (it != lastDef.end()) {
                deleted[it->second] = true;
            }
            lastDef[inst.dest] = i;
        }
    }

    std::vector<Instruction> result;
    for (size_t i = 0; i < basicBlock.size(); ++i) {
        if (!deleted[i]) {
            result.push_back(basicBlock[i]);
        }
    }
    return result;
}

void printProgram(const std::string& title, const std::vector<Instruction>& prog) {
    std::cout << "=== " << title << " ===\n";
    for (const auto& inst : prog) {
        if (!inst.dest.empty()) std::cout << "  " << inst.dest << ": " << inst.type << " = ";
        else std::cout << "  ";
        std::cout << inst.opcode;
        for (const auto& arg : inst.args) std::cout << " " << arg;
        std::cout << "\n";
    }
}

int main() {
    std::vector<Instruction> block = {
        {"x", "int", "const", {"5"}},
        {"y", "int", "const", {"10"}},
        {"one", "int", "const", {"1"}},
        {"x", "int", "add", {"y", "one"}},
        {"", "void", "print", {"x"}}
    };

    printProgram("Original", block);
    printProgram("After localDCE", localDCE(block));
    return 0;
}
```

编译运行（`g++ -std=c++17 -O2 -Wall -Wextra 03_local_dce.cpp -o 03_local_dce && ./03_local_dce`）实测输出：

```text
=== Original ===
  x: int = const 5
  y: int = const 10
  one: int = const 1
  x: int = add y one
  print x
=== After localDCE ===
  y: int = const 10
  one: int = const 1
  x: int = add y one
  print x
```

### 4.3 致命警告：局部优化绝不能跨越基本块边界！

初学者最容易犯的错误，就是把 `localDCE` 不分青红皂白地直接跑在“整个函数”上。**千万不能这样做！**

看下面这个包含条件分支的例子：

```text
L:
  a = const 5
  branch cond, L_end, K
K:
  a = const 10
L_end:
  print a
```

下面这张对比图，左边是安全的单个基本块内部覆盖，右边则是跨越基本块边界时会酿成的惨痛 Bug：

```graphviz
digraph LocalDCEBoundary {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_safe {
    label="合法：单个基本块内部（直线执行）";
    style="filled,rounded";
    color="#16a34a";
    fillcolor="#f0fdf4";

    S1 [label="0: x = const 5\n(被 2 覆盖且未用 → 安全删除!)", fillcolor="#fee2e2", color="#b91c1c", style="filled,rounded,dashed"];
    S2 [label="1: y = const 10", fillcolor="#dcfce7", color="#15803d"];
    S3 [label="2: x = add y, 1", fillcolor="#dcfce7", color="#15803d"];
    S4 [label="3: print x", fillcolor="#dbeafe", color="#1d4ed8"];
    S1 -> S2 -> S3 -> S4;
  }

  subgraph cluster_danger {
    label="危险陷阱：跨基本块边界（存在控制流分支）";
    style="filled,rounded";
    color="#dc2626";
    fillcolor="#fef2f2";

    L [label="基本块 L\na = const 5\nbranch cond, L_end, K", fillcolor="#fef9c3", color="#a16207"];
    K [label="基本块 K\na = const 10", fillcolor="#fef9c3", color="#a16207"];
    End [label="基本块 L_end\nprint a", fillcolor="#dbeafe", color="#1d4ed8"];

    L -> End [label="cond 为 true\n(必须用到 a=5!)", color="#16a34a", fontcolor="#15803d"];
    L -> K [label="cond 为 false"];
    K -> End [label="用到 a=10"];
  }
}
```

如果把 `L` 和 `K` 当成一条直线去扫描：算法看到 `L` 里定义了 `a = 5`，紧接着 `K` 里又定义了 `a = 10`，就可能错误地把 `a = const 5` 删掉！但实际上只要 `cond` 为真，程序会直接跳过 `K` 进入 `L_end` 打印 `a`——此时程序就彻底算错了！

因此：**`localDCE` 必须严格限制在单个基本块内（且每进入一个新基本块，都要清空 `lastDef`）**；如果真想跨基本块消除死赋值，必须升级使用全局的**数据流分析（Dataflow Analysis，例如活跃变量分析 Liveness Analysis）**。

---

## 五、局部值编号（Local Value Numbering, LVN）

学完了 DCE，我们接着进入康奈尔 CS6120 第 4 讲的重头戏——**局部值编号（LVN, Local Value Numbering）**。

如果说 `localDCE` 是一把只管清理废代码的“小剪刀”，那么 **LVN 就是一把瑞士军刀**：它只需线性扫描一遍基本块，就能**同时消除或暴露三种完全不同形式的冗余**！

### 5.1 三种冗余形式：LVN 到底在消除什么？

先认识一下程序里最常见的三大**冗余（Redundancy，即多余重复的工作）**：

| 冗余类型 | 英文全称 | 通俗例子 | LVN 的应对方式 |
| :--- | :--- | :--- | :--- |
| **死代码消除** | Dead Code Elimination (DCE) | 算了 `sum2` 却没人用（尤其是被 LVN 变成 `id` 之后） | 配合简单 DCE 清理 |
| **复制传播** | Copy Propagation | `y = id x; z = add y, 1`（多此一举中转一遍 `y`） | 直接改写为 `z = add x, 1` |
| **公共子表达式消除** | Common Sub-expression Elimination (CSE) | `s1 = add a, b; s2 = add a, b`（算了两遍相同的加法） | 发现已算过，直接变成 `s2 = id s1` |

### 5.2 核心哲学：“值（Value）”与“变量（Variable）”分离

为什么普通的代码很容易藏匿冗余，让编译器看不出来？因为代码是用**变量名**来写的，而变量名随时可以被覆写、起别名、倒来倒去！

LVN 的天才之处在于它转换了视角——**把“变量”和底层正在被计算的“值”彻底解绑（Disentangle）**：

- **变量（Variable）**：只是贴着名字的“临时储物盒”，不同时刻可以装不同的东西，多个盒子也可以装一模一样的东西。
- **值（Value）**：才是计算本身的抽象结果，是**不可变的**。只要算式和操作数的本质一样，算出来的就是同一个“值”。

### 5.3 LVN 的三大核心部件

为了实现“变量与值分离”，LVN 只维护两个极小的数据结构，外加一种值表示法：

#### 1. 值表（Value Table）
一张记录“至今出现过的所有独一无二的计算值”的档案表，核心包含三列：

| 列名 | 英文 | 含义 |
| :--- | :--- | :--- |
| **编号（Number）** | Value Number | 每个独一无二的值分配到的唯一身份证号（正整数 `1, 2, 3, ...`）。 |
| **值（Value）** | Value Tuple | 以元组形式表达的计算逻辑，例如 `(add, #1, #2)`。 |
| **规范变量（Canonical Variable）** | Canonical Variable | **当前用来代表这个值的“官方发言人”变量名**（通常是第一次算出该值的变量）。 |

#### 2. 环境映射（Environment / Cloud）
记录**此时此刻，每个变量名指向哪个值编号**的实时花名册：

```text
变量名 (String)  --->  值编号 (Int)
```

这就像解释器运行时的变量环境，只不过里面存的不是运行时的具体数字 `42`，而是编译期抽象的**值编号 `#3`**。

#### 3. 值元组（Value Tuple）
如何表示一个计算？LVN 用结构化的元组：

```text
(操作码 opcode, 操作数1的值编号, 操作数2的值编号, ...)
```

例如：
- 常量 `(const, 4)`
- 加法 `(add, #1, #2)` —— 注意：**元组里存的是操作数的值编号 `#1, #2`，而不是变量名 `a, b`！**

正因为元组里存的是**编号而不是变量名**，哪怕后面把 `a` 改名抄给了 `x`（`x = id a`），再算 `add x, b`，由于 `x` 的值编号依然是 `#1`，构造出来的值元组还是 `(add, #1, #2)`——冗余瞬间原形毕露！

下面这张 Graphviz 图生动展示了“环境映射”是如何把“变量名”和“值表中的真实计算”解绑的：

```graphviz
digraph LVNModel {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_env {
    label="环境映射 (Environment / Cloud)\n记录：此刻每个变量手里拿着哪个值编号";
    style="filled,rounded";
    color="#2563eb";
    fillcolor="#eff6ff";

    va [label="变量 a", fillcolor="#dbeafe", color="#1d4ed8"];
    vb [label="变量 b", fillcolor="#dbeafe", color="#1d4ed8"];
    vs1 [label="变量 sum1", fillcolor="#dbeafe", color="#1d4ed8"];
    vs2 [label="变量 sum2\n(发现和 sum1 同值!)", fillcolor="#fef9c3", color="#a16207"];
  }

  subgraph cluster_vt {
    label="值表 (Value Table)\n编号 | 值元组 (opcode, arg_nums) | 规范变量";
    style="filled,rounded";
    color="#16a34a";
    fillcolor="#f0fdf4";

    n1 [label="#1  |  (const, 4)        |  规范变量: a", fillcolor="#dcfce7", color="#15803d"];
    n2 [label="#2  |  (const, 2)        |  规范变量: b", fillcolor="#dcfce7", color="#15803d"];
    n3 [label="#3  |  (add, #1, #2)     |  规范变量: sum1", fillcolor="#bbf7d0", color="#15803d"];
  }

  va -> n1 [label="指向 #1"];
  vb -> n2 [label="指向 #2"];
  vs1 -> n3 [label="首次创建 #3"];
  vs2 -> n3 [label="查表命中 #3!\n改为 sum2 = id sum1", color="#dc2626", fontcolor="#b91c1c", style=dashed];
}
```

### 5.4 LVN 基础算法流程与伪代码

对基本块中的每一条指令，LVN 依次执行以下 4 步：

1. **查操作数编号，构造值元组**：去环境映射里查每个 `arg` 当前对应的值编号（如果某个变量是基本块外部传入的参数、之前没在块里定义过，就给它新分配一个外部值编号）。拼出 `(opcode, arg_nums...)`。
2. **查值表（结构相等比对）**：
   - **如果已存在（命中！说明之前算过）**：取出它对应的**规范变量** `canonical_var`，把当前指令改写成简单的复制指令 `dest = id canonical_var`！环境映射里把 `dest` 也指向这个已有的值编号 `num`。
   - **如果不存在（未命中，这是一个新值）**：分配一个新的值编号 `next_num++`，把 `(num, value, dest)` 插入值表；同时把当前指令的参数全部替换成各自编号对应的**规范变量名**（顺手完成复制传播！）；环境映射里记录 `var_to_num[dest] = num`。
3. **扫尾清理**：LVN 跑完后，原来重复计算的指令变成了 `sum2 = id sum1`，而且后续指令也改成了直接用规范变量 `sum1`。此时再跑一遍前面学过的 **迭代 DCE**，这些变成空壳的 `id` 指令就会被自动删个精光！

**伪代码**：

```text
table = {}       // 值元组 -> {num, value, canonical_var}
var_to_num = {}  // 变量名 -> 值编号
next_num = 1

for each instruction in block:
    // 1. 构造值元组（使用操作数的值编号）
    args_num = [get_or_create_num(arg) for arg in instruction.args]
    value = (instruction.opcode, args_num)

    if value in table:
        // 2a. 冗余命中 - 替换为复制规范变量
        num = table[value].num
        canonical_var = table[value].canonical_var
        replace instruction with: dest = id canonical_var
    else:
        // 2b. 新值 - 插入值表并用规范变量重写参数
        num = next_num++
        table[value] = {num, value, instruction.dest}
        new_args = [find_by_num(var_to_num[arg]).canonical_var for arg in instruction.args]
        replace instruction with: dest = opcode new_args

    // 3. 更新环境映射
    var_to_num[instruction.dest] = num
```

**独立可运行 C++17 基础版实验源码（`04_basic_lvn.cpp`）**：

```cpp
#include <iostream>
#include <string>
#include <unordered_map>
#include <vector>

struct Value {
    std::string opcode;
    std::vector<int> args;

    bool operator==(const Value& other) const {
        return opcode == other.opcode && args == other.args;
    }
};

struct ValueHash {
    std::size_t operator()(const Value& v) const {
        std::size_t h = std::hash<std::string>{}(v.opcode);
        for (int arg : v.args) {
            h ^= std::hash<int>{}(arg) + 0x9e3779b9 + (h << 6) + (h >> 2);
        }
        return h;
    }
};

struct TableEntry {
    int num;
    Value value;
    std::string canonicalVar;
};

struct Instruction {
    std::string dest;
    std::string type;
    std::string opcode;
    std::vector<std::string> args;

    bool hasSideEffects() const {
        return opcode == "print";
    }
};

class BasicLVN {
private:
    std::vector<TableEntry> table;
    std::unordered_map<std::string, int> varToNum;
    std::unordered_map<Value, int, ValueHash> valueToNum;
    int nextNum = 1;

    const TableEntry* findByNum(int num) const {
        for (const auto& entry : table) {
            if (entry.num == num) return &entry;
        }
        return nullptr;
    }

    int getOrCreateExternalNum(const std::string& var) {
        auto it = varToNum.find(var);
        if (it != varToNum.end()) return it->second;
        int num = nextNum++;
        Value externalVal{"__param", {num}};
        table.push_back({num, externalVal, var});
        valueToNum[externalVal] = num;
        varToNum[var] = num;
        return num;
    }

public:
    std::vector<Instruction> optimize(const std::vector<Instruction>& block) {
        table.clear();
        varToNum.clear();
        valueToNum.clear();
        nextNum = 1;

        std::vector<Instruction> result;
        for (const auto& inst : block) {
            // 有副作用或无目标变量的指令（如 print）：将参数替换为规范变量后保留
            if (inst.dest.empty() || inst.hasSideEffects()) {
                Instruction rewritten = inst;
                for (auto& arg : rewritten.args) {
                    arg = findByNum(getOrCreateExternalNum(arg))->canonicalVar;
                }
                result.push_back(rewritten);
                continue;
            }

            // 常量指令直接按字面量构造值元组
            if (inst.opcode == "const") {
                int cval = std::stoi(inst.args[0]);
                Value val{"const", {cval}};
                auto it = valueToNum.find(val);
                if (it != valueToNum.end()) {
                    varToNum[inst.dest] = it->second;
                    result.push_back({inst.dest, inst.type, "id", {findByNum(it->second)->canonicalVar}});
                } else {
                    int num = nextNum++;
                    table.push_back({num, val, inst.dest});
                    valueToNum[val] = num;
                    varToNum[inst.dest] = num;
                    result.push_back(inst);
                }
                continue;
            }

            // 构造值元组，并准备规范化参数
            std::vector<int> argNums;
            std::vector<std::string> canonicalArgs;
            for (const auto& arg : inst.args) {
                int num = getOrCreateExternalNum(arg);
                argNums.push_back(num);
                canonicalArgs.push_back(findByNum(num)->canonicalVar);
            }
            Value val{inst.opcode, argNums};

            auto vit = valueToNum.find(val);
            if (vit != valueToNum.end()) {
                int num = vit->second;
                varToNum[inst.dest] = num;
                result.push_back({inst.dest, inst.type, "id", {findByNum(num)->canonicalVar}});
            } else {
                int num = nextNum++;
                table.push_back({num, val, inst.dest});
                valueToNum[val] = num;
                varToNum[inst.dest] = num;
                result.push_back({inst.dest, inst.type, inst.opcode, canonicalArgs});
            }
        }
        return result;
    }
};

void printProgram(const std::string& title, const std::vector<Instruction>& prog) {
    std::cout << "=== " << title << " ===\n";
    for (const auto& inst : prog) {
        if (!inst.dest.empty()) std::cout << "  " << inst.dest << ": " << inst.type << " = ";
        else std::cout << "  ";
        std::cout << inst.opcode;
        for (const auto& arg : inst.args) std::cout << " " << arg;
        std::cout << "\n";
    }
}

int main() {
    std::vector<Instruction> block = {
        {"a", "int", "const", {"4"}},
        {"b", "int", "const", {"2"}},
        {"sum1", "int", "add", {"a", "b"}},
        {"sum2", "int", "add", {"a", "b"}},
        {"prod", "int", "mul", {"sum1", "sum2"}},
        {"", "void", "print", {"prod"}}
    };

    BasicLVN lvn;
    printProgram("Original", block);
    printProgram("After BasicLVN", lvn.optimize(block));
    return 0;
}
```

编译运行（`g++ -std=c++17 -O2 -Wall -Wextra 04_basic_lvn.cpp -o 04_basic_lvn && ./04_basic_lvn`）实测输出：

```text
=== Original ===
  a: int = const 4
  b: int = const 2
  sum1: int = add a b
  sum2: int = add a b
  prod: int = mul sum1 sum2
  print prod
=== After BasicLVN ===
  a: int = const 4
  b: int = const 2
  sum1: int = add a b
  sum2: int = id sum1
  prod: int = mul sum1 sum1
  print prod
```

---

## 六、LVN 的五大强力扩展优化（从“能用”到“惊艳”）

基础版 LVN 已经能做公共子表达式消除和参数规范化了，但只要再多加几行小补丁，LVN 就能解锁 5 个威力巨大的扩展优化！

### 6.1 复制传播（Copy Propagation）
- **痛点**：基础版 LVN 遇到 `y = id x` 时，会傻傻地构造一个新元组 `(id, #1)`，分配一个新编号 `#2`。结果后面遇到 `z = add y, b` 时，构造的是 `(add, #2, #3)`，认不出它和 `add x, b`（`(add, #1, #3)`）其实是同一件事！
- **解法**：教 LVN 理解 `id` 的语义——**`id x` 产生的值和 `x` 完全相同**。处理 `dest = id x` 时，直接把 `var_to_num[dest]` 设为 `var_to_num[x]`，不分配新编号！

### 6.2 常量传播（Constant Propagation）与常量折叠（Constant Folding）
- **常量传播**：如果值编号 `#1` 已知是一个常量 `4`，那么当出现 `y = id x`（其中 `x` 指向 `#1`）时，直接把 `y = id x` 改成 `y = const 4`。
- **常量折叠**：当准备计算 `add #1, #2` 时，检查发现 `#1` 是常量 `4`、`#2` 是常量 `2`，编译器直接当场算出 `4 + 2 = 6`，把指令原地改写为 `z = const 6`，并把 `z` 也标记为常量 `6`！这会引发连锁反应——紧接着下一条依赖 `z` 的指令也能继续被折叠！

### 6.3 交换律规范化（Commutativity Canonicalization）
- **痛点**：代码里先写了 `sum1 = add a, b`，后面又写了 `sum2 = add b, a`。数学上 $a + b = b + a$，但值元组 `(add, #1, #2)` 和 `(add, #2, #1)` 长得不一样，哈希表查不到！
- **解法**：对于满足**交换律（Commutative）**的操作（如 `add`、`mul`），在构造值元组时强制把操作数编号**从小到大排序**（`if arg0 > arg1: swap(arg0, arg1)`）。这样 `add a, b` 和 `add b, a` 都会生成 `(add, #1, #2)`，完美命中！

### 6.4 隐蔽陷阱与变量重命名（Variable Renaming）

这是编写 LVN 时**最容易踩坑、也最考验功力**的地方！看下面这段完全合法的代码：

```text
x: int = add a, b     # 值 #3，规范变量是 x
// ... 这里用了一些指令 ...
x: int = mul c, d     # x 被重新赋值了！现在 x 装的是值 #4
y: int = add a, b     # 又算了一次 a + b（值 #3），打算复用到规范变量 x...
print y
```

**灾难发生了！**
如果 LVN 简单地看到 `y = add a, b` 命中了值 `#3`，查看值表发现 `#3` 的规范变量还是 `x`，于是把 `y = add a, b` 改写成 `y = id x`。
但是，在此之前 **`x` 已经被 `mul c, d` 覆盖掉了**！结果 `print y` 打印出来的变成了 `c * d`，而不是 `a + b`！

**解决方案：预判覆盖 + 变量重命名（Variable Renaming）**
当扫描到指令 `i` 给变量 `x` 赋值时，往后看一眼本基本块里后续还会不会有人再给 `x` 赋值：
- 如果 `x` **在后面还会被覆盖**，我们就提前把这一次定义的目标变量名重命名为一个不会撞车的“安全马甲”，比如 **`x_v1`**（同时值表里登记的规范变量也是 `x_v1`，而环境映射依然记录 `var_to_num["x"] = #3`）。
- 这样一来，即使后面原来的 `x` 被新指令覆写了，旧值 `#3` 的规范变量 **`x_v1`** 依然完好无损地活着！`y = add a, b` 就会安全地改写成 `y = id x_v1`！

下面这张 Graphviz 图清晰对比了“直接覆盖的 Bug”与“变量重命名救场”的区别：

```graphviz
digraph LVNRename {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_bug {
    label="错误做法：不重命名直接复用旧规范变量 x";
    style="filled,rounded";
    color="#dc2626";
    fillcolor="#fef2f2";

    B1 [label="1: x = add a, b  (值#3, 规范变量=x)", fillcolor="#dcfce7", color="#15803d"];
    B2 [label="2: x = mul c, d  (覆盖了变量 x!)", fillcolor="#fef9c3", color="#a16207"];
    B3 [label="3: y = id x      (灾难: 拿到的是 c*d 而非 a+b!)", fillcolor="#fee2e2", color="#b91c1c"];
    B1 -> B2 -> B3;
  }

  subgraph cluster_fix {
    label="正确做法：发现 x 后续会被覆盖，提前重命名为 x_v1";
    style="filled,rounded";
    color="#16a34a";
    fillcolor="#f0fdf4";

    F1 [label="1: x_v1 = add a, b  (值#3, 规范变量=x_v1)", fillcolor="#dcfce7", color="#15803d"];
    F2 [label="2: x = mul c, d     (覆盖 x 不影响 x_v1!)", fillcolor="#dbeafe", color="#1d4ed8"];
    F3 [label="3: y = id x_v1      (正确复用旧值 a+b!)", fillcolor="#bbf7d0", color="#15803d"];
    F1 -> F2 -> F3;
  }
}
```

把上面所有扩展拼在一起，就是完整的 LVN 主循环决策流：

```mermaid
flowchart TD
    Start(["读取基本块第 i 条指令"]) --> IsSide{"无目标变量或有副作用？<br/>(如 print)"}
    IsSide -- "是" --> RewriteArgs["把 args 替换为各自的规范变量名<br/>原样保留指令"]
    IsSide -- "否" --> CheckOverwrite{"变量 dest 后续还会被覆盖？"}
    CheckOverwrite -- "是" --> Rename["targetDest = 生成新名字 dest_vK"]
    CheckOverwrite -- "否" --> KeepName["targetDest = dest"]
    Rename --> Dispatch{"判断指令类型"}
    KeepName --> Dispatch

    Dispatch -- "const C" --> ConstLookup{"(const, C) 是否已在值表？"}
    ConstLookup -- "是" --> EmitConstId["改写为 targetDest = id 规范变量"]
    ConstLookup -- "否" --> AllocConst["分配新编号并记为常量<br/>输出 targetDest = const C"]

    Dispatch -- "id src" --> CopyProp["取 src 值编号 num<br/>若为常量→改写为 const C<br/>否则→改写为 id 规范变量"]

    Dispatch -- "普通计算 op" --> MakeTuple["查 args 编号并按交换律排序<br/>构造规范值元组 val"]
    MakeTuple --> CanFold{"所有操作数都是已知常量？"}
    CanFold -- "是" --> FoldConst["编译期算出结果 C<br/>改写为 targetDest = const C"]
    CanFold -- "否" --> ValLookup{"val 是否已在值表？"}
    ValLookup -- "是 (CSE 命中!)" --> EmitId["改写为 targetDest = id 规范变量"]
    ValLookup -- "否 (新计算)" --> AllocNew["分配新编号存入值表<br/>用规范变量重建 args"]

    RewriteArgs --> Next(["更新环境映射，进入下一条指令"])
    EmitConstId --> Next
    AllocConst --> Next
    CopyProp --> Next
    FoldConst --> Next
    EmitId --> Next
    AllocNew --> Next
```

### 6.5 进阶版 LVN 独立可运行 C++17 实验源码（`05_advanced_lvn.cpp`）

下面这份独立源码在基础版之上加入了**复制传播、常量传播/折叠、交换律规范化、防覆盖变量重命名**，并串联 `cleanupDCE` 进行收尾：

```cpp
#include <algorithm>
#include <iostream>
#include <optional>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

struct Instruction {
    std::string dest;
    std::string type;
    std::string opcode;
    std::vector<std::string> args;

    bool hasSideEffects() const {
        return opcode == "print";
    }
};

struct Value {
    std::string opcode;
    std::vector<int> args;

    bool operator==(const Value& other) const {
        return opcode == other.opcode && args == other.args;
    }
};

struct ValueHash {
    std::size_t operator()(const Value& v) const {
        std::size_t h = std::hash<std::string>{}(v.opcode);
        for (int arg : v.args) {
            h ^= std::hash<int>{}(arg) + 0x9e3779b9 + (h << 6) + (h >> 2);
        }
        return h;
    }
};

struct TableEntry {
    int num;
    Value value;
    std::string canonicalVar;
    bool isConst = false;
    int constVal = 0;
};

class AdvancedLVN {
private:
    std::vector<TableEntry> table;
    std::unordered_map<std::string, int> varToNum;
    std::unordered_map<Value, int, ValueHash> valueToNum;
    int nextNum = 1;
    int renameCounter = 0;

    const TableEntry* findEntryByNum(int num) const {
        for (const auto& entry : table) {
            if (entry.num == num) return &entry;
        }
        return nullptr;
    }

    int getOrCreateExternalVarNum(const std::string& var) {
        auto it = varToNum.find(var);
        if (it != varToNum.end()) return it->second;

        int num = nextNum++;
        Value externalVal{"__param", {num}};
        table.push_back({num, externalVal, var, false, 0});
        valueToNum[externalVal] = num;
        varToNum[var] = num;
        return num;
    }

    Value canonicalize(Value v) const {
        if ((v.opcode == "add" || v.opcode == "mul") &&
            v.args.size() == 2 && v.args[0] > v.args[1]) {
            std::swap(v.args[0], v.args[1]);
        }
        return v;
    }

    std::optional<int> tryConstantFold(const Value& v) const {
        if (v.args.size() != 2) return std::nullopt;
        const TableEntry* lhs = findEntryByNum(v.args[0]);
        const TableEntry* rhs = findEntryByNum(v.args[1]);
        if (!lhs || !rhs || !lhs->isConst || !rhs->isConst) return std::nullopt;

        if (v.opcode == "add") return lhs->constVal + rhs->constVal;
        if (v.opcode == "mul") return lhs->constVal * rhs->constVal;
        if (v.opcode == "sub") return lhs->constVal - rhs->constVal;
        if (v.opcode == "div" && rhs->constVal != 0) return lhs->constVal / rhs->constVal;
        return std::nullopt;
    }

    bool isOverwrittenLater(const std::vector<Instruction>& block, size_t curIdx, const std::string& var) const {
        for (size_t j = curIdx + 1; j < block.size(); ++j) {
            if (block[j].dest == var) return true;
        }
        return false;
    }

public:
    std::vector<Instruction> optimize(const std::vector<Instruction>& block) {
        table.clear();
        varToNum.clear();
        valueToNum.clear();
        nextNum = 1;
        renameCounter = 0;

        std::vector<Instruction> result;

        for (size_t i = 0; i < block.size(); ++i) {
            const auto& inst = block[i];

            if (inst.dest.empty() || inst.hasSideEffects()) {
                Instruction rewritten = inst;
                for (auto& arg : rewritten.args) {
                    arg = findEntryByNum(getOrCreateExternalVarNum(arg))->canonicalVar;
                }
                result.push_back(rewritten);
                continue;
            }

            std::string targetDest = isOverwrittenLater(block, i, inst.dest)
                ? (inst.dest + "_v" + std::to_string(++renameCounter))
                : inst.dest;

            if (inst.opcode == "const") {
                int cval = std::stoi(inst.args[0]);
                Value val{"const", {cval}};
                auto it = valueToNum.find(val);
                if (it != valueToNum.end()) {
                    varToNum[inst.dest] = it->second;
                    result.push_back({targetDest, inst.type, "id", {findEntryByNum(it->second)->canonicalVar}});
                } else {
                    int num = nextNum++;
                    table.push_back({num, val, targetDest, true, cval});
                    valueToNum[val] = num;
                    varToNum[inst.dest] = num;
                    result.push_back({targetDest, inst.type, "const", {std::to_string(cval)}});
                }
                continue;
            }

            if (inst.opcode == "id") {
                int srcNum = getOrCreateExternalVarNum(inst.args[0]);
                const TableEntry* entry = findEntryByNum(srcNum);
                varToNum[inst.dest] = srcNum;
                if (entry->isConst) {
                    result.push_back({targetDest, inst.type, "const", {std::to_string(entry->constVal)}});
                } else {
                    result.push_back({targetDest, inst.type, "id", {entry->canonicalVar}});
                }
                continue;
            }

            std::vector<int> argNums;
            std::vector<std::string> canonicalArgs;
            for (const auto& arg : inst.args) {
                int num = getOrCreateExternalVarNum(arg);
                argNums.push_back(num);
                canonicalArgs.push_back(findEntryByNum(num)->canonicalVar);
            }

            Value val = canonicalize({inst.opcode, argNums});
            if (auto folded = tryConstantFold(val); folded.has_value()) {
                int cval = folded.value();
                Value cValTuple{"const", {cval}};
                auto cit = valueToNum.find(cValTuple);
                int num = (cit != valueToNum.end()) ? cit->second : nextNum++;
                if (cit == valueToNum.end()) {
                    table.push_back({num, cValTuple, targetDest, true, cval});
                    valueToNum[cValTuple] = num;
                }
                varToNum[inst.dest] = num;
                result.push_back({targetDest, inst.type, "const", {std::to_string(cval)}});
                continue;
            }

            auto vit = valueToNum.find(val);
            if (vit != valueToNum.end()) {
                int num = vit->second;
                varToNum[inst.dest] = num;
                result.push_back({targetDest, inst.type, "id", {findEntryByNum(num)->canonicalVar}});
            } else {
                int num = nextNum++;
                table.push_back({num, val, targetDest, false, 0});
                valueToNum[val] = num;
                varToNum[inst.dest] = num;
                result.push_back({targetDest, inst.type, inst.opcode, canonicalArgs});
            }
        }
        return result;
    }
};

// 配合简短迭代 DCE 清理 LVN 遗留的死指令
std::vector<Instruction> cleanupDCE(std::vector<Instruction> prog) {
    bool changed;
    do {
        size_t oldSize = prog.size();
        std::unordered_set<std::string> used;
        for (const auto& inst : prog) {
            if (inst.opcode == "const") continue;
            for (const auto& a : inst.args) used.insert(a);
        }
        std::vector<Instruction> next;
        for (const auto& inst : prog) {
            if (inst.dest.empty() || inst.hasSideEffects() || used.count(inst.dest)) {
                next.push_back(inst);
            }
        }
        prog = std::move(next);
        changed = (prog.size() != oldSize);
    } while (changed);
    return prog;
}

void printProgram(const std::string& title, const std::vector<Instruction>& prog) {
    std::cout << "=== " << title << " ===\n";
    for (const auto& inst : prog) {
        if (!inst.dest.empty()) std::cout << "  " << inst.dest << ": " << inst.type << " = ";
        else std::cout << "  ";
        std::cout << inst.opcode;
        for (const auto& arg : inst.args) std::cout << " " << arg;
        std::cout << "\n";
    }
}

int main() {
    AdvancedLVN lvn;

    // 场景 A：CSE + 交换律 + 防覆盖重命名
    std::vector<Instruction> progA = {
        {"sum1", "int", "add", {"a", "b"}},
        {"sum2", "int", "add", {"b", "a"}},
        {"x", "int", "id", {"sum1"}},
        {"x", "int", "mul", {"c", "d"}},
        {"sum3", "int", "add", {"a", "b"}},
        {"prod", "int", "mul", {"sum2", "sum3"}},
        {"", "void", "print", {"prod"}}
    };
    auto optA = lvn.optimize(progA);
    printProgram("Scenario A: Original", progA);
    printProgram("Scenario A: After AdvancedLVN", optA);
    printProgram("Scenario A: After LVN + DCE", cleanupDCE(optA));

    // 场景 B：常量折叠 + 复制传播
    std::vector<Instruction> progB = {
        {"x", "int", "const", {"4"}},
        {"y", "int", "const", {"2"}},
        {"z", "int", "add", {"x", "y"}},
        {"z_copy", "int", "id", {"z"}},
        {"w", "int", "mul", {"z_copy", "x"}},
        {"", "void", "print", {"w"}}
    };
    auto optB = lvn.optimize(progB);
    printProgram("Scenario B: Original", progB);
    printProgram("Scenario B: After AdvancedLVN", optB);
    printProgram("Scenario B: After LVN + DCE", cleanupDCE(optB));

    return 0;
}
```

编译运行（`g++ -std=c++17 -O2 -Wall -Wextra 05_advanced_lvn.cpp -o 05_advanced_lvn && ./05_advanced_lvn`）实测输出：

```text
=== Scenario A: Original ===
  sum1: int = add a b
  sum2: int = add b a
  x: int = id sum1
  x: int = mul c d
  sum3: int = add a b
  prod: int = mul sum2 sum3
  print prod
=== Scenario A: After AdvancedLVN ===
  sum1: int = add a b
  sum2: int = id sum1
  x_v1: int = id sum1
  x: int = mul c d
  sum3: int = id sum1
  prod: int = mul sum1 sum1
  print prod
=== Scenario A: After LVN + DCE ===
  sum1: int = add a b
  prod: int = mul sum1 sum1
  print prod
=== Scenario B: Original ===
  x: int = const 4
  y: int = const 2
  z: int = add x y
  z_copy: int = id z
  w: int = mul z_copy x
  print w
=== Scenario B: After AdvancedLVN ===
  x: int = const 4
  y: int = const 2
  z: int = const 6
  z_copy: int = const 6
  w: int = const 24
  print w
=== Scenario B: After LVN + DCE ===
  w: int = const 24
  print w
```

---

## 七、端到端完整示例演练

### 示例 1：公共子表达式消除 + 交换律 + 复制传播 + DCE 联合流水线

假设输入基本块如下（其中 `a, b, c, d` 为外部传入参数）：

```text
sum1: int = add a b
sum2: int = add b a     # 交换律等价于 add a b！
x: int    = id sum1
x: int    = mul c d     # 覆盖了 x！
sum3: int = add a b     # 依然等于 sum1，绝不能误用新的 x
prod: int = mul sum2 sum3
print prod
```

经过 **LVN + 迭代 DCE** 的两段式流水线处理后，整个程序演化如下：

```graphviz
digraph PipelineEx1 {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  Raw [label="原始基本块 (7 条指令)\n\nsum1 = add a b\nsum2 = add b a\nx = id sum1\nx = mul c d\nsum3 = add a b\nprod = mul sum2 sum3\nprint prod", fillcolor="#fef2f2", color="#dc2626"];

  AfterLVN [label="经过 LVN 后 (7 条指令)\n\nsum1 = add a b\nsum2 = id sum1        (CSE+交换律)\nx_v1 = id sum1        (防覆盖重命名)\nx = mul c d\nsum3 = id sum1        (安全复用 sum1)\nprod = mul sum1 sum1  (复制传播)\nprint prod", fillcolor="#fefce8", color="#ca8a04"];

  AfterDCE [label="经过迭代 DCE 清理后 (仅剩 3 条!)\n\nsum1 = add a b\nprod = mul sum1 sum1\nprint prod", fillcolor="#dcfce7", color="#16a34a"];

  Raw -> AfterLVN [label="1. 跑一遍 LVN"];
  AfterLVN -> AfterDCE [label="2. 跑迭代 DCE\n(删掉 sum2, x_v1, x, sum3)"];
}
```

原本 7 条指令（包含 3 次加法、2 次乘法、1 次复制），最后被压缩成短短 3 条指令，零多余计算！

### 示例 2：常量折叠连锁反应

**原始代码**：
```text
x: int = const 4
y: int = const 2
z: int = add x y
z_copy: int = id z
w: int = mul z_copy x
print w
```

**逐行追踪**：
1. `x = const 4` -> 值 `#1: (const, 4)`，常量值 `4`。
2. `y = const 2` -> 值 `#2: (const, 2)`，常量值 `2`。
3. `z = add x y` -> `#1` 和 `#2` 都是常量，当场折叠！直接变成 `z = const 6`，值 `#3: (const, 6)`。
4. `z_copy = id z` -> 复制传播 + 常量传播，直接变成 `z_copy = const 6`（指向 `#3`）。
5. `w = mul z_copy x` -> `#3`（`6`）和 `#1`（`4`）都是常量，再次触发折叠！直接变成 `w = const 24`，值 `#4: (const, 24)`。
6. `print w` -> 保留。

再经过一轮迭代 DCE，由于 `x, y, z, z_copy` 全都不再被 `w` 和 `print` 使用，整段代码直接坍缩为极致精简的 2 条指令：

```text
w: int = const 24
print w
```

---

## 八、工程实践与注意事项

在真实编译器（如 LLVM 或 Bril 工具链）中落地局部优化时，有几个工程原则非常重要：

### 8.1 正确性验证与性能测量
- **正确性永远排第一**：优化后的程序必须与原始程序产生**完全一致的输出和可观测副作用**。哪怕能省掉一半指令，只要改错了哪怕一个边界条件，优化器就是失败的。
- **动态指令计数（Dynamic Instruction Count）**：
  - *名词解释*：**静态指令数**是指代码文件里写了几行指令；**动态指令数**是指程序真正从头到尾跑完一遍、实际一共执行了多少条指令（比如一个循环体里只有 3 条指令，但循环跑了 1000 次，它贡献的动态指令数就是 3000）。
  - 在 Bril 工具链中，常用 `-p`（profile）标志来统计动态指令执行次数，对比优化前后的动态指令减少百分比，作为评估优化效果的硬指标。

### 8.2 实现细节避坑清单
1. **工作流建议**：写一个自动化测试脚本跑通所有测试用例（对比优化前后的执行输出与动态指令数），避免每次改代码后手动敲长串命令行；先写出简单、正确的基础版（MVP），再逐步叠加常量折叠、交换律、变量重命名等扩展。
2. **值比较必须用结构相等（Structural Equality）**：在 C++ 中必须为 `Value` 结构体重载 `operator==` 和自定义哈希函数 `ValueHash`（比较 `opcode` 字符串和 `args` 整数向量的内容），千万不要去比较对象指针地址！
3. **只做有把握的局部性假设**：LVN 与 `localDCE` 都是**局部优化**，一旦跨出基本块遇到分支/循环，就必须升级到**全局值编号（GVN, Global Value Numbering）**或全局数据流分析。
4. **其他常见局部优化拓展**：在掌握了 DCE 和 LVN 之后，你还可以顺藤摸瓜学习**强度削减（Strength Reduction**，例如把开销较大的 `x * 2` 替换成开销更低的 `x + x` 或左移 `x << 1`）、**代数恒等式化简**（如 `x + 0 -> x`、`x * 1 -> x`、`x * 0 -> 0`、`x - x -> 0`）。

---

## 九、总结与进阶练习建议

### 核心要点回顾
1. **优化作用域分层**：局部优化盯紧单个基本块（简单高速）、全局优化俯瞰整个函数 CFG、过程间优化打通跨函数调用边界。
2. **DCE 抓住两件事**：跨指令要看清“无用定义 + 无副作用”且通过**迭代到收敛**消除链式死代码；基本块内通过 `lastDef` 消除被覆盖的死赋值，但**绝不可跨越基本块边界**。
3. **LVN 的核心洞见**：将**值（不可变计算结果）**与**变量（可变名字容器）**彻底解耦，通过“值表 + 环境映射”一次遍历同时解决 CSE 与参数规范化，再辅以 `id` 语义、常量折叠、交换律排序和防覆盖重命名，最后交给 DCE 收尾。

### 动手练习建议（由浅入深）
1. **实现基础 DCE**：先写单次 `globalDCE`，再套外层循环升级为 `iterativeDCE`，最后加入基本块切分与 `localDCE`。
2. **实现基础 LVN**：支持 CSE 与环境映射重建参数，并与 DCE 串联测试。
3. **叠加 LVN 扩展**：依次补齐 `id` 复制传播、常量折叠（包括布尔比较与逻辑运算如 `eq`、`lt`、`and`）、交换律规范化（`add`/`mul`/`eq`）以及变量覆盖重命名。
4. **挑战进阶**：思考如果把 `localDCE` 和 `LVN` 放到循环或 `if/else` 构成的完整 CFG 上会发生什么，尝试了解 **数据流分析（Dataflow Analysis）** 与 **全局值编号（GVN）**。

---

## 参考资料

1. Cornell CS6120: Advanced Compilers 课程讲义（Lesson 3 & Lesson 4）
2. [Bril: A Compiler Intermediate Representation for Learning](https://capra.cs.cornell.edu/bril/)
3. 《Engineering a Compiler》（《编译器设计》）局部优化与值编号相关章节
4. LLVM 优化框架文档（Dead Code Elimination / GVN Pass）
