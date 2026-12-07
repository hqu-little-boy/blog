---
author: hqu-little-boy
pubDatetime: 2026-12-07T07:35:00Z
title: MLIR 函数内联与源码精讲完全指南：从 SymbolTable、IsolatedFromAbove 到 InlinerPass.cpp、SCC 自底向上优化与收益模型
featured: false
draft: false
tags:
  - MLIR
  - LLVM
  - 编译原理
  - 函数内联
  - SymbolTable
  - CallGraph
  - SCC
  - AI编译器
  - C++
  - 教程
description: 面向编译器初学者与 AI 编译器学习者的 MLIR 函数内联（Inlining）全链路源码教程。首先从零补齐读懂 MLIR 优化 Pass 必须掌握的前置基石：Operation/Region/Block 嵌套结构、SSA Value 与 Symbol/SymbolRef 符号引用机制、OpTrait::SymbolTable 与 mlir::SymbolTable 作用域查找、IsolatedFromAbove 多线程隔离原理以及 Pass 运行作用域契约；随后结合 LLVM commit b010a18d2b64 逐行精讲 lib/Transforms/InlinerPass.cpp，彻底剖析 Inliner-Canonicalizer-CSE 优化铁三角、CallGraph 与 SCC 自底向上凝聚图遍历、TableGen 与 CRTP、Pass Options 与 InlinerConfig 解耦、isProfitableToInline 阈值（0U/普通整数/-1U）与 External Node 断言契约、顺序依赖陷阱、runPipelineHelper 动态嵌套流水线以及底层 Inliner.cpp 的 InlineHistory 递归防爆与 Clone/Move 机制；文中对每个首次出现的专业术语均给出白话解释，并配备 17 张 Graphviz 与 Mermaid 可视化图表及可动手验证的 mlir-opt 实验与 13 步断点调试路线。
---

> **导读**：在刚接触 **MLIR（Multi-Level Intermediate Representation，多级中间表示）** 源码时，很多同学打开函数内联优化入口 [`lib/Transforms/InlinerPass.cpp`](https://github.com/llvm/llvm-project/blob/b010a18d2b648cab83c83967ff26b8fde11acdc6/mlir/lib/Transforms/InlinerPass.cpp)，往往会被一连串看似“每个单词都认识、连起来却不知所云”的代码和架构问题拦住：
>
> 1. 为什么 `runOnOperation()` 一上来就要检查 `!op->hasTrait<OpTrait::SymbolTable>()`？普通的 `func.func` 不也是函数吗，为什么不能直接在它上面跑内联？
> 2. 为什么 MLIR 的内联器要基于 **CallGraph（调用图）** 的 **SCC（强连通分量）** 做 **Bottom-up（自底向上）** 优化？遇到递归函数成环时怎么办？
> 3. `InlinerPass` 内部为什么还要嵌套运行 `Canonicalizer`（规范化器）？`0U`、普通整数和 `-1U` 三种内联阈值到底有什么本质区别？断言 `"unexpected external node"` 里的 **External Node** 又是什么？
> 4. 为什么 `InlinerPass.cpp` 代码很短，却能协调配置解析、收益判断、动态流水线和底层 `Inliner` 算法驱动？这对我们自己设计 **NPU / AI 编译器** 的优化 Pass 有什么直接借鉴意义？
>
> 本教程将**由浅入深、先筑基再精讲**：前两章手把手补齐读懂源码必需的 MLIR IR 与符号机制基础；中间四章结合对应 LLVM 提交（commit `b010a18d2b648cab83c83967ff26b8fde11acdc6`）逐块精讲 `InlinerPass.cpp` 与收益模型；后三章进一步穿透到底层驱动 `Inliner.cpp`、SSA/CFG 变换、算法复杂度分析、NPU 编译器架构启示以及 `mlir-opt` 实验与调试路线。**所有专业术语在首次出现时都会附带通俗解释**，并配备 **17 张 Graphviz 与 Mermaid 可视化图表**。

---

## 目录（Table of contents）

---

## 零、初学者前置核心名词速查表

在正式进入正题前，建议花 2 分钟快速浏览下表，建立全局术语坐标。**正文每次首次出现这些名词时，我们还会结合代码和图示展开白话讲解**：

| 术语 / 缩写 | 英文全称 / 原文 | 一句话白话解释 |
| :--- | :--- | :--- |
| **IR** | Intermediate Representation（中间表示） | 编译器内部用来表示程序的“草稿纸语言”，介于高级源码（C++/Python）与底层机器码之间。 |
| **Dialect** | 方言 | MLIR 的模块化“词汇表”。比如 `func` 方言专门管函数，`arith` 方言管加减乘除，`memref` 管内存。 |
| **Operation (Op)** | 操作 | MLIR 里最基本的组成单元。不仅 `a + b` 是 Operation，连**函数定义**和**整个模块**本身也是 Operation。 |
| **Region / Block** | 区域 / 基本块 | **Region** 是 Operation 肚子里的代码块（大括号 `{ ... }`）；**Block** 是没有内部跳转分支的顺序指令段。 |
| **SSA Value** | Static Single Assignment Value（静态单赋值值） | IR 中的虚拟数据变量（如 `%0`、`%x`），规定每个变量只能被赋值一次，数据依赖线清晰明确。 |
| **Def-Use / Use-Def** | 定义到使用 / 使用到定义 | **Def-Use** 是顺着数据找“谁用了我”；**Use-Def** 是逆着参数找“这个数据是谁算出来的”。 |
| **Symbol / SymbolRef** | 符号 / 符号引用 | 给函数、全局变量等 IR 对象起的具名身份证（如 `@foo`）；在调用处写 `@foo` 就是符号引用。 |
| **SymbolTable** | 符号表 | 记录“符号名称 $\to$ 对应 Operation”的具名作用域目录，用来把 `@foo` 解析成真正的函数实体。 |
| **Trait / Interface** | 特征 / 接口 | **Trait** 标记 Op 具备的某种结构性质（如“我是符号表”）；**Interface** 提供可被通用算法调用的标准方法。 |
| **IsolatedFromAbove** | 与上层 SSA 作用域隔离 | 禁止 Region 内部直接引用外部定义的 SSA 变量（`%0`），从而让编译器可以安全地多线程并行优化不同函数。 |
| **Pass / Pass Scope** | 编译遍 / Pass 作用域 | **Pass** 是编译器流水线上的一道优化工序；**Pass Scope** 规定这道工序被锚定在哪个层级的 Op 上运行。 |
| **CallGraph** | 调用图 | 描述“哪个可调用函数调用了哪个函数”的有向图。节点是函数，边是调用关系。 |
| **External Node** | 外部节点 | CallGraph 中的一个虚拟哨兵节点，没有函数体（`callableRegion` 为空），用来代表外部函数声明等无体目标。 |
| **SCC / DAG** | Strongly Connected Component / 有向无环图 | **SCC** 是图里互相可达的极大节点圈（如递归环）；把每个 SCC 缩成一个点后，任意有向图都会变成 **DAG**（没有环）。 |
| **Inliner** | 函数内联器 | 把被调用函数（Callee）的函数体嵌入调用者（Caller）中，消除调用边界并开启跨函数优化。 |
| **Canonicalizer / CSE** | 规范化器 / 公共子表达式消除 | **Canonicalizer** 按预定义规则把 IR 化简成标准形态；**CSE** 合并完全相同的纯计算以消除重复。 |
| **TableGen / CRTP** | TableGen / 奇异递归模板模式 | **TableGen** 用 `.td` 描述文件自动生成 C++ 基类；**CRTP** 让子类把自己作为模板参数传给父类以消除虚表开销。 |
| **Strategy Injection** | 策略注入 | 算法骨架把“是否值得做某事”的决策逻辑封装成回调函数（如 Lambda）从外部传入，做到框架与策略解耦。 |

---

## 一、前置筑基（上）：理解 MLIR 的 IR 结构、SSA 与 Symbol 符号机制

很多初学者在看 `InlinerPass.cpp` 时会卡在一句非常简短的检查上：

```cpp
if (!op->hasTrait<OpTrait::SymbolTable>()) { ... }
```

之所以看不懂，是因为它同时牵涉了 MLIR 的三个层级：**IR 表达层**（函数和指令长什么样）、**IR 引用机制层**（函数调用怎么找到被调函数）和**编译器优化层**（Pass 可以在哪一层作用域运行）。我们先从最基础的 IR 结构讲起。

### 1.1 `func.func` 为什么有两个 `func`？函数本身也是一个 `Operation`

假设有如下一段极其简单的 C++ 代码：

```cpp
int foo(int x) {
    return x + 1;
}

int bar(int y) {
    return foo(y);
}
```

用 MLIR 的 **Func Dialect（函数方言）** 和 **Arith Dialect（算术方言）** 来表达，就是下面这段 IR：

```mlir
module {
    func.func @foo(%x: i32) -> i32 {
        %c1 = arith.constant 1 : i32
        %r = arith.addi %x, %c1 : i32
        func.return %r : i32
    }

    func.func @bar(%y: i32) -> i32 {
        %r = func.call @foo(%y) : (i32) -> i32
        func.return %r : i32
    }
}
```

> **名词解释：Dialect（方言）与 Operation（操作）**
> 在 MLIR 中，指令/节点统一叫 **Operation**，名字格式通常是 `DialectName.OperationName`（`方言名.操作名`）。不同硬件或抽象层级都可以定义自己的方言，不会互相打架。

把上面这段 IR 里的每个操作拆开看：

| Operation | 所属 Dialect | Operation 名称 | 作用 |
| :--- | :--- | :--- | :--- |
| `func.func` | `func` | `func` | 定义或声明一个函数（第一个 `func` 是方言名，第二个 `func` 才是操作名） |
| `func.call` | `func` | `call` | 调用一个函数 |
| `func.return` | `func` | `return` | 函数返回（属于 **Terminator**，即基本块末尾的终结指令） |
| `arith.addi` | `arith` | `addi` | 整数加法 |
| `arith.constant` | `arith` | `constant` | 定义常量 |
| `builtin.module` | `builtin` | `module` | 模块容器（代码里简写的 `module { ... }` 就是 `builtin.module`） |

理解 MLIR 最关键的观念转折在于：**在 MLIR 中，函数不是脱离 Operation 体系的特殊语法外壳——函数本身就是一个 `Operation`。** 只不过有些 `Operation` 内部可以包含 **Region（区域）**，Region 内部包含 **Block（基本块）**，Block 内部又包含其他 `Operation`，形成一棵整齐的嵌套树：

```dot
digraph MLIRHierarchy {
    rankdir=TB;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10, color="#64748b"];

    Mod [label="Operation: builtin.module\n（顶层模块容器）", fillcolor="#e2e8f0", color="#475569"];
    ModReg [label="Module 的 Region", fillcolor="#f8fafc", color="#94a3b8"];
    ModBlk [label="Module 的 Block", fillcolor="#f1f5f9", color="#94a3b8"];

    Foo [label="Operation: func.func @foo\n（函数本身也是 Operation！）", fillcolor="#dbeafe", color="#2563eb"];
    Bar [label="Operation: func.func @bar", fillcolor="#dbeafe", color="#2563eb"];

    FooReg [label="foo 的 Region（函数体区域）", fillcolor="#eff6ff", color="#3b82f6"];
    FooBlk [label="foo 的入口 Block (^bb0(%x: i32))", fillcolor="#fef3c7", color="#d97706"];

    Op1 [label="Operation: arith.constant 1", fillcolor="#dcfce7", color="#16a34a"];
    Op2 [label="Operation: arith.addi %x, %c1", fillcolor="#dcfce7", color="#16a34a"];
    Op3 [label="Operation: func.return %r", fillcolor="#dcfce7", color="#16a34a"];

    Mod -> ModReg -> ModBlk;
    ModBlk -> Foo;
    ModBlk -> Bar;
    Foo -> FooReg -> FooBlk;
    FooBlk -> Op1;
    FooBlk -> Op2;
    FooBlk -> Op3;
}
```

因此在 C++ 源码层面上，模块、函数、加法指令和函数调用指令，统统都可以用同一个基类指针 `Operation *` 来表示。

---

### 1.2 什么是 SSA Value？为什么它不能直接表达跨函数调用？

> **名词解释：SSA Value（静态单赋值值）**
> **SSA（Static Single Assignment）** 是现代编译器最核心的 IR 规则：每个虚拟变量（在 MLIR 中写作 `%0`、`%x`）在静态代码里只能被定义（赋值）一次。这样一来，“这个数据从哪里来、流到哪里去”就完全确定，不需要再去猜变量被中途改写了多少次。

看一段普通计算 IR：

```mlir
%0 = arith.constant 10 : i32
%1 = arith.constant 20 : i32
%2 = arith.addi %0, %1 : i32
%3 = arith.muli %2, %1 : i32
```

这里的 `%0`、`%1`、`%2`、`%3` 都是 **SSA Value**，它们之间构成了一张清晰的数据依赖网：

```dot
digraph SSADefUse {
    rankdir=LR;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10, color="#2563eb"];

    C10 [label="%0 = arith.constant 10", fillcolor="#dbeafe", color="#2563eb"];
    C20 [label="%1 = arith.constant 20", fillcolor="#dbeafe", color="#2563eb"];
    Add [label="%2 = arith.addi %0, %1", fillcolor="#dcfce7", color="#16a34a"];
    Mul [label="%3 = arith.muli %2, %1", fillcolor="#fef3c7", color="#d97706"];

    C10 -> Add [label=" %0"];
    C20 -> Add [label=" %1"];
    Add -> Mul [label=" %2"];
    C20 -> Mul [label=" %1"];
}
```

在这个数据网里，编译器维护着两类极其高效的直接指针关系：
- **Use-Def（使用到定义）**：拿到 `arith.addi`，调用 `addOp->getOperand(0).getDefiningOp()`，不用查字符串 `%0`，直接顺着内存指针就能拿到定义它的 `arith.constant 10`（注：如果操作数是函数参数这类 **Block Argument（块参数）**，它的定义位置就是该 Block Argument 本身，而非某条 Op）。
- **Def-Use（定义到使用）**：拿到一个 Value `lhs`，遍历 `lhs.getUsers()`，直接拿到所有用到它的 Operation。

**既然 SSA Value 这么好用，为什么不把函数调用也用 SSA Value 来表达呢？** 观察下面这句调用：

```mlir
%r = func.call @foo(%y) : (i32) -> i32
```

里面同时出现了三种东西：
- `%r`：SSA Value（调用返回的结果）
- `%y`：SSA Value（传入的参数）
- `@foo`：**Symbol Reference（符号引用，要调用哪个函数）**

如果强行把函数定义成产生 SSA Value 的操作（比如假想写成 `%foo = func.func ...`，然后 `func.call %foo(%y)`），会立刻引发四个棘手问题：
1. **先调用后定义怎么办？** 如果 `bar` 写在 `foo` 前面，`%foo` 还没定义就被用了，直接违反 SSA 的 **Dominance（支配关系：定义必须支配所有使用）**；
2. **互相递归怎么办？** `A` 调用 `B` 且 `B` 调用 `A`，两个 SSA Value 互相等待对方先定义，死锁；
3. **多线程并发优化冲突怎么办？** 如果所有函数都共享指向 `%foo` 的 SSA Use-List（使用者链表），线程 1 优化函数 `A`、线程 2 优化函数 `B` 时就会同时修改 `%foo` 的链表，触发数据竞争；
4. **跨嵌套模块 / 全局变量怎么引用？** 函数可能需要引用外部模块函数或全局内存对象（如 `memref.global @weights`）。

为此，MLIR 在 SSA Value 之外，引入了第二套引用机制：**Symbol（符号）机制**。

---

### 1.3 什么是 Symbol 与 Symbol Reference？Generic Form 揭秘

可以把 **Symbol（符号）** 理解为：**一个带有名字、允许其他 Operation 通过名字来引用它的 Operation**。

例如下面这个通用实例：

```mlir
memref.global "private" @weights : memref<128xf32>

func.func @compute() {
    %w = memref.get_global @weights : memref<128xf32>
    func.return
}
```

这里 `@weights` 是全局权重内存对应的 Symbol，而 `func.func @compute` 是函数对应的 Symbol。我们把 `func.func @foo` 和 `func.call @foo` 展开成 MLIR 最底层的 **Generic Form（通用打印格式，剥去语法糖的真实内部存储）**，真相立刻水落石出：

```mlir
// func.func @foo(%x: i32) -> i32 的通用格式：
"func.func"() <{
    sym_name = "foo",
    function_type = (i32) -> i32
}> ({
^bb0(%arg0: i32):
    "func.return"(%arg0) : (i32) -> ()
}) : () -> ()

// %r = func.call @foo(%y) : (i32) -> i32 的通用格式：
%r = "func.call"(%y) <{callee = @foo}> : (i32) -> i32
```

注意看两个关键细节：
1. **`func.func` 本身没有任何 SSA 返回值**（最后是 `: () -> ()`），它的名字 `"foo"` 保存在名为 `sym_name` 的 **Attribute（静态属性）** 中；
2. `func.call` 里同时混用了两套机制：括号里的 `(%y)` 是传递数据的 **SSA Operand（操作数）**，而尖括号里的 `<{callee = @foo}>` 则是存储目标函数名的 **Attribute**，其 C++ 类型是 **`FlatSymbolRefAttr`**（`SymbolRefAttr` 的一种，用于表达单层非嵌套符号引用）。

在 C++ 中读取它们的方式完全不同：

```cpp
func::CallOp callOp = ...;
Value arg = callOp.getOperand(0);               // 获取 SSA 参数 %y
FlatSymbolRefAttr callee = callOp.getCalleeAttr(); // 获取符号引用 @foo
```

此时你手里只拿到了“名字 `@foo`”，还没拿到 `func.func @foo` 这个真实的 `Operation *`。把名字变成真实对象，就需要下一节的 **SymbolTable**。

---

### 1.4 什么是 SymbolTable 与 Symbol Lookup？

如果让你用 C++ 自己实现“按名字找函数”，最朴素的想法就是建一个哈希表：

```cpp
std::unordered_map<std::string, Operation *> symbolTable;
symbolTable["foo"]  = fooOp;
symbolTable["bar"]  = barOp;
```

这就是 **SymbolTable（符号表）** 的核心直觉。不过如果全程序只有一张全局大表，当两个嵌套子模块都有同名函数时就会冲突：

```mlir
module {
    module @CPU {
        func.func @compute() { func.return }
    }
    module @NPU {
        func.func @compute() { func.return }
    }
}
```

因此，MLIR 允许每个拥有符号表的容器各自管理自己的符号作用域（就像 C++ 的 `namespace`）。在支持嵌套路径引用的 Op 中，甚至可以写出 `@CPU::@compute` 和 `@NPU::@compute`（注：普通 `func.call` 使用 `FlatSymbolRefAttr`，只能引用同一扁平符号表内的 `@foo`，不支持直接写嵌套路径）。

#### 关键区分：`OpTrait::SymbolTable` vs `mlir::SymbolTable`

阅读源码时最容易混淆的两个相似名字：

| 概念 | 本质 | 职责 |
| :--- | :--- | :--- |
| `mlir::OpTrait::SymbolTable` | **Operation Trait（特征标签）** | 贴在某类 Operation 上，声明“这个容器定义了一个合法的符号表作用域”。 |
| `mlir::SymbolTable` | **C++ 工具类** | 传入一个带 `SymbolTable` Trait 的 `Operation *`，构造哈希表并提供 `lookup("foo")`、重命名、更新引用等操作。 |
| `SymbolOpInterface` | **Op 接口** | 为定义了 Symbol（即拥有 `sym_name`）的 Op 提供统一访问接口。 |
| `SymbolTableCollection` | **缓存集合** | 批量管理和缓存多个 `mlir::SymbolTable`，避免反复遍历重建。 |

所以源码里的这句检查：

```cpp
op->hasTrait<OpTrait::SymbolTable>()
```

**并不是**在检查某个哈希表对象是否已经被构造出来，也**不是**在检查 `op` 有没有名字；它检查的是：**当前这个 `op` 的类型在语义上是否被定义为一个符号表容器！**

当执行 **Symbol Lookup（符号查找）** 时，MLIR 的做法是寻找调用点向上最近的 `SymbolTable` 作用域并在该作用域内解析名字（注意：只在最近这一个符号表内找，找不到时不会继续自动向更外层符号表逐级冒泡）：

```cpp
Operation *calleeOp = SymbolTable::lookupNearestSymbolFrom(
    callOp.getOperation(), callOp.getCalleeAttr());
auto funcOp = dyn_cast_or_null<func::FuncOp>(calleeOp);
```

```mermaid
flowchart LR
    A["1. 读取指令中的符号引用<br/>func.call @foo → callee = @foo"] --> B["2. 沿父节点向上寻找<br/>最近的带 OpTrait::SymbolTable 的 Op<br/>（通常是 builtin.module）"]
    B --> C["3. 在该 SymbolTable 作用域中<br/>按名称 foo 匹配 sym_name"]
    C --> D{"找到定义？"}
    D -- "是" --> E["返回 Operation* (func.func @foo)"]
    D -- "否" --> F["返回 nullptr（非法引用或缺失符号）"]
```

---

### 1.5 为什么普通 `func.func` 不是 SymbolTable？

很多初学者会问：“`func.func @foo` 不是有名字吗？为什么它不是 SymbolTable？”

用计算机里的**文件系统**一对比就秒懂：
- **Symbol** 就像“有名字的文件或文件夹”（比如文件 `foo.txt`）；
- **SymbolTable** 就像“能够管理下一级文件名的目录”（比如文件夹 `/src`）；
- **Symbol Reference** 就像“文件名或路径字符串”；
- **Symbol Lookup** 就像“在目录里按名字打开文件”。

一个普通文件有自己的名字，不代表它能当作目录去装别的文件。对照 MLIR 的节点属性：

| Operation | 是不是 Symbol（有名字）？ | 有没有 `OpTrait::SymbolTable`（能管下级符号）？ |
| :--- | :--- | :--- |
| 顶层匿名 `module` | 否（匿名无 `sym_name`） | **是** |
| 具名子模块 `module @device` | **是**（可被外层引用） | **是**（内部管理自己的函数名） |
| 函数 `func.func @foo` | **是**（`sym_name = "foo"`） | **否**（它里面装的是计算块和指令，不是下级符号表） |
| 返回指令 `func.return` | 否 | 否 |

> **名词解释：Trait（特征）**
> Trait 是贴在 Operation 类上的“能力/约束徽章”。常见 Trait 包括：`IsTerminator`（块末尾终结指令）、`ZeroOperands`（无输入）、`SingleBlock`（Region 内只有一个基本块）、`SymbolTable`（定义符号表作用域），以及下一章的核心——**`IsolatedFromAbove`**。

---

## 二、前置筑基（下）：`IsolatedFromAbove`、Pass 作用域与为什么 Inliner 必须运行在 SymbolTable 上

### 2.1 `IsolatedFromAbove`：为什么函数不能直接用外部的 `%c10`？

**`IsolatedFromAbove`** 的字面意思就是：**与上层 SSA 作用域隔离**。

先看一个**普通 Region**（比如 `scf.if` 条件分支）：

```mlir
func.func @example(%cond: i1) -> i32 {
    %c10 = arith.constant 10 : i32
    %c20 = arith.constant 20 : i32

    %r = scf.if %cond -> i32 {
        %v = arith.addi %c10, %c20 : i32   // 合法！直接捕获外部 SSA Value
        scf.yield %v : i32
    } else {
        scf.yield %c10 : i32
    }
    func.return %r : i32
}
```

`scf.if` 没有 `IsolatedFromAbove`，所以它大括号里面可以直接抓取外面的 `%c10` 和 `%c20`。

但 `func.func` 贴了 **`IsolatedFromAbove`** 徽章，因此下面这种写法是**完全非法的**：

```mlir
// 非法 IR，仅作反例演示！
module {
    %c10 = arith.constant 10 : i32

    func.func @foo() -> i32 {
        func.return %c10 : i32   // 编译报错：无法跨越 IsolatedFromAbove 边界捕获 %c10
    }
}
```

```dot
digraph IsolationBoundary {
    rankdir=LR;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10];

    subgraph cluster_normal {
        label="普通 Region (如 scf.if)";
        style="rounded";
        color="#16a34a";
        bgcolor="#f0fdf4";
        OutVal1 [label="外部 SSA Value %c10", fillcolor="#dcfce7", color="#16a34a"];
        InOp1 [label="scf.if 内部算子\n可以直接读取 %c10", fillcolor="#bbf7d0", color="#16a34a"];
        OutVal1 -> InOp1 [label=" 允许直接捕获", color="#16a34a"];
    }

    subgraph cluster_iso {
        label="隔离 Region (IsolatedFromAbove: func.func)";
        style="rounded,dashed";
        color="#dc2626";
        bgcolor="#fef2f2";
        OutVal2 [label="外部 SSA Value %c10", fillcolor="#fee2e2", color="#dc2626"];
        InOp2 [label="func.func @foo 内部", fillcolor="#fecaca", color="#dc2626"];
        SymRef [label="func.func @bar\n通过 Symbol @foo 调用", fillcolor="#dbeafe", color="#2563eb"];
        OutVal2 -> InOp2 [label=" 禁止跨界 SSA 引用!", color="#dc2626", style=dashed];
        SymRef -> InOp2 [label=" 允许 Symbol 引用", color="#2563eb"];
    }
}
```

**为什么要如此绝情地隔离外部 SSA Value？答案是为了编译器多线程并行！**
试想编译器开启了 8 个 CPU 线程同时优化 8 个函数。如果函数 `A` 和函数 `B` 都能直接抓取外部的 `%c10`，线程 1 在化简 `A` 时删掉一条指令、修改 `%c10` 的 Use-List，同一时刻线程 2 正在遍历 `%c10` 的 Use-List，立刻发生多线程数据竞争甚至段错误崩溃！加上 `IsolatedFromAbove` 后，每个函数就成了 SSA 层面完全独立的“安全沙箱”，各线程互不干扰；而函数之间需要互相调用时，改走静态名称 `Symbol Reference`（`@foo`）即可。

---

### 2.2 Pass 的运行作用域：C++ 指针可达 $\neq$ Pass 语义授权

很多初学者以为每个 Pass 运行时都能随便改整个程序。但 MLIR 的 `PassManager` 允许把 Pass 锚定在**不同层级**的 Operation 上：
- **`builtin.module(cse)`**：在模块层级跑一次 CSE（`getOperation()` 返回 `builtin.module`）；
- **`builtin.module(func.func(cse))`**：对模块里的**每一个 `func.func` 并发**跑 CSE（`getOperation()` 返回具体的某个 `func.func`）。

这里有一个至关重要的工程契约：**即使你在 Function Pass 里通过 `getOperation()->getParentOp()` 用 C++ 指针拿到了外层 `Module` 的地址，也不代表你有权去读或改兄弟函数！** 因为兄弟函数此刻可能正被另一个线程里的 Pass 并行修改。

现在，把前面所有拼图合在一起，看 `Inliner` 必须同时干哪些活：
1. 在 Caller（比如 `bar`）里找到 `func.call @foo`；
2. 通过 Symbol Lookup 找到兄弟函数 `foo` 的定义；
3. 检查合法性与收益，把 `foo` 的函数体复制/移动到 `bar` 中，并完成 SSA 值映射；
4. 如果 `foo` 是 `private` 且再无其他引用，还要把 `foo` 从模块里删除！

很明显，这既要看 `bar`，又要改 `bar`，还要查甚至删兄弟函数 `foo`，还要在最近的符号表作用域里解析 `@foo`。因此，**`InlinerPass` 必须锚定在一个既包住所有参与内联的函数、又具备 `OpTrait::SymbolTable` 的容器上！**

```dot
digraph PassScopeCheck {
    rankdir=TB;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10, color="#64748b"];

    subgraph cluster_ok {
        label="合法配置：builtin.module(inline)";
        style="rounded";
        color="#16a34a";
        bgcolor="#f0fdf4";
        M1 [label="getOperation() → builtin.module\n具有 OpTrait::SymbolTable ✔", fillcolor="#dcfce7", color="#16a34a"];
        F1 [label="func.func @foo（被调用者）", fillcolor="#dbeafe", color="#2563eb"];
        B1 [label="func.func @bar（调用者）", fillcolor="#dbeafe", color="#2563eb"];
        M1 -> F1;
        M1 -> B1;
        B1 -> F1 [label=" @foo 在同一作用域内可查可改", color="#16a34a"];
    }

    subgraph cluster_err {
        label="非法配置：builtin.module(func.func(inline))";
        style="rounded,dashed";
        color="#dc2626";
        bgcolor="#fef2f2";
        M2 [label="builtin.module（超出当前 Pass 作用域）", fillcolor="#e2e8f0", color="#475569"];
        F2 [label="func.func @foo（兄弟节点，无权访问）", fillcolor="#fee2e2", color="#dc2626"];
        B2 [label="getOperation() → func.func @bar\n无 OpTrait::SymbolTable ✘\nsignalPassFailure()!", fillcolor="#fecaca", color="#dc2626"];
        M2 -> F2;
        M2 -> B2;
    }
}
```

而且源码写的是 `if (!op->hasTrait<OpTrait::SymbolTable>())`，而**不是** `if (!isa<ModuleOp>(op))`——前者面向“具备符号表能力的通用语义契约”，意味着只要你自定义的方言容器（如 `npu.module`）也贴了 `SymbolTable` 标签，就能直接复用这套通用内联 Pass。

---

### 2.3 一张表串联第一性原理知识地图

| 概念 | 第一性原理定位（回答什么根本问题？） |
| :--- | :--- |
| **Operation** | 如何统一表达指令、函数与模块容器？ |
| **SSA Value** | 如何在局部区域内直接表达计算数据之间的 Def-Use 依赖？ |
| **Symbol** | 如何给函数、全局变量等 IR 对象建立不受支配关系限制的具名身份？ |
| **Symbol Reference** | 如何在操作属性中通过名称（`@foo`）引用某个具名对象？ |
| **SymbolTable** | 如何以树状作用域组织名称并避免命名冲突？ |
| **Symbol Lookup** | 如何沿着最近符号表把名称解析回真实的 `Operation *`？ |
| **IsolatedFromAbove** | 如何阻断跨函数 SSA 捕获，换取多线程 Pass 安全并行？ |
| **Pass Scope** | 如何限定每个 Pass 的读写权限边界？ |
| **CallGraph** | 如何用有向图描述全局函数间的调用拓扑关系？ |
| **Inliner** | 如何利用符号解析与调用图打破函数边界，合并跨函数计算？ |

---

## 三、全景引入：函数内联（Inlining）与编译优化铁三角

打通了 IR 与符号机制的任督二脉，现在正式进入函数内联的源码世界。

### 3.1 函数内联究竟是什么？为什么是“过程间优化之王”？

看一段最直观的 MLIR 内联前后对比：

```mlir
// 内联前
func.func @add(%a: i32, %b: i32) -> i32 {
    %0 = arith.addi %a, %b : i32
    return %0 : i32
}

func.func @main(%x: i32) -> i32 {
    %c1 = arith.constant 1 : i32
    %0 = func.call @add(%x, %c1) : (i32, i32) -> i32
    return %0 : i32
}
```

经过内联后，`@add` 的函数体直接融入 `@main`：

```mlir
// 内联后
func.func @main(%x: i32) -> i32 {
    %c1 = arith.constant 1 : i32
    %0 = arith.addi %x, %c1 : i32
    return %0 : i32
}
```

如果 `@add` 满足私有且无其他调用等删除条件，原定义还可能被直接清除。

但内联的真正价值**绝不仅仅是省掉一次 `call`/`return` 的栈帧与跳转开销**。更重要的是：**它拆除了函数边界这堵“黑盒高墙”，让原本分处不同 Region 的信息在同一个作用域里“会师”**！例如当参数传入常量 `multiply(10, 20)` 时，内联前函数体并不知道参数是常量；内联后变成 `10 * 20`，紧接着配合 **Constant Folding（常量折叠，编译器直接算出常量表达式的结果）** 就能一口气化简成 `200`。对于 AI 编译器而言，Helper Function 内联后，里面的 Tensor 算子、Layout 转换、地址偏移计算与访存指令就能与外层 Caller 一起参与算子融合与代数化简。

---

### 3.2 编译优化铁三角：`Inliner`、`Canonicalizer`、`CSE` 如何协同？

在编译器流水线中，**Inliner（函数内联器）**、**Canonicalizer（规范化器）** 与 **CSE（Common Subexpression Elimination，公共子表达式消除）** 常组成一个高效“清理铁三角”：

| Pass | 核心角色 | 关键工作机制 | 典型效果举例 |
| :--- | :--- | :--- | :--- |
| **Inliner** | 跨过程优化的“破壁机” | 基于代价模型把 Callee 函数体嵌入 Caller | `call @helper(%1)` 消失，暴露出内部常量和计算 |
| **Canonicalizer** | IR 的“标准格式化工具” | 贪婪应用各 Op 预注册的规范化模式（`getCanonicalizationPatterns()`） | `x + 0 -> x`、`x * 1 -> x`、`x * 0 -> 0`、常量折叠 |
| **CSE** | 冗余计算的“清道夫” | 对**纯操作（无副作用）**按操作码和操作数算哈希去重，无需手写规则 | 若 `%0 = add %a, %b` 与 `%1 = add %a, %b` 同在，删掉 `%1` 并全部改用 `%0` |

```mermaid
flowchart LR
    A["1. Inliner（破壁）<br/>消除函数边界<br/>暴露参数常量与真实计算"] --> B["2. Canonicalizer（整形）<br/>常量折叠 / 代数化简<br/>统一 IR 规范形式"]
    B --> C["3. CSE（去重）<br/>基于哈希合并相同纯计算<br/>缩减 IR 规模"]
    C -.->|"函数体变小/暴露新直接调用<br/>改变下一轮内联收益"| A
```

正因为三者有这种“1 + 1 > 2”的互相促进关系，`InlinerPass` 才会在自己内部嵌入 `Canonicalizer`。

---

### 3.3 `InlinerPass.cpp` 在四层架构中的位置

结合大家常见的深度学习编译器栈（如 Triton），整条内联链路各司其职，而 `InlinerPass.cpp` 只是一层轻薄优雅的“框架胶水适配器”：

```dot
digraph CompilerFourLayers {
    rankdir=TB;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10, color="#64748b"];

    L1 [label="1. 顶层编排层（如 Triton compiler.py / Backend Stage）\n决定何时执行哪些编译阶段", fillcolor="#e2e8f0", color="#475569"];
    L2 [label="2. Pass 接入层（lib/Transforms/InlinerPass.cpp）\n解析命令行 Options、注入策略回调、把算法接入 PassManager", fillcolor="#dbeafe", color="#2563eb"];
    L3 [label="3. 算法驱动层（lib/Transforms/Utils/Inliner.cpp）\n构建/遍历 CallGraph SCC、Worklist 调度、InlineHistory 防无限递归、Clone/Move", fillcolor="#fef3c7", color="#d97706"];
    L4 [label="4. 语义与变换工具层（DialectInlinerInterface & InliningUtils.cpp）\n判断 Dialect 合法性、执行 SSA 映射与多 Block CFG 拆分", fillcolor="#dcfce7", color="#16a34a"];

    L1 -> L2 -> L3 -> L4;
}
```

把 `InlinerPass.cpp` 全部内容浓缩，核心就只有这 8 个组件：

| 源码符号 | 职责 |
| :--- | :--- |
| `defaultInlinerOptPipeline()` | 默认内联辅助优化流水线（向 `OpPassManager` 添加 `Canonicalizer`） |
| `class InlinerPass` | 继承自 TableGen 生成基类，把内联算法接入 Pass 系统 |
| 三个构造函数 | 分别初始化无参默认配置、自定义默认 Pipeline、自定义操作专用 Pipeline |
| `isProfitableToInline()` | 收益评估策略（比较 Callee 与 Caller 的 Op 数量比及特殊阈值） |
| `runOnOperation()` | 获取 `CallGraph` 分析、检查 `SymbolTable`、构造并启动 `Inliner` |
| `runPipelineHelper()` | `static` 桥接函数，允许外部 `Inliner` 调用 `Pass` 受保护的 `runPipeline` |
| `initializeOptions()` | 把命令行字符串 Options 转换成 `InlinerConfig` |
| `createInlinerPass()` | 工厂函数，对外返回 `std::unique_ptr<Pass>` |

---

## 四、图论核心：为什么 MLIR Inliner 要基于 CallGraph 的 SCC 自底向上优化？

源码文件头部注释直接点明了整个算法的心脏：

```cpp
// This file implements a basic inlining algorithm
// that operates bottom up over the
// Strongly Connect Components(SCCs) of the CallGraph.
```

> **版本说明**：下文凡涉及 `Inliner.cpp`、`Inliner.h` 与 `Passes.td` 的默认参数及底层遍历机制，均以对应的 LLVM commit `b010a18d2b648cab83c83967ff26b8fde11acdc6` 源码为准。

### 4.1 什么是 CallGraph？不要和 CFG 搞混

**CallGraph（调用图）** 的节点是“可调用对象（`CallGraphNode`）”，有向边是“调用关系（Caller $\to$ Callee）”。初学者常把编译器里几张图混为一谈，务必用下表区分清楚：

| 图结构 | 节点（Node）是什么？ | 边（Edge）代表什么？ | 分析范围 |
| :--- | :--- | :--- | :--- |
| **CFG（控制流图）** | Basic Block（基本块） | 分支/跳转流向 | 单个函数或 Region 内部 |
| **SSA Use-Def Graph** | Value、Operation | 数据流向依赖 | 局部 SSA 数据依赖 |
| **CallGraph（调用图）** | Callable Node（可调用对象） | 调用关系与外部边 | 跨函数、跨 Callable |
| **Region Tree** | Operation、Region | 嵌套包含关系 | IR 树状层级结构 |

即便每个函数内部只有一条直线（CFG 无任何循环），只要函数之间存在相互递归，整个程序的 CallGraph 照样可以出现有向环！

---

### 4.2 为什么不能直接拓扑排序？什么是 SCC 与凝聚图定理？

如果调用链是简单的无环链条 `A -> B -> C -> D`（即 **DAG，有向无环图**），那我们直接按逆拓扑顺序 `D -> C -> B -> A` 逐个内联就完事了。

可一旦遇到互递归：`A()` 调用 `B()`，`B()` 调用 `C()`，`C()` 又调回 `A()`，调用图就出现了有向环。`A` 依赖 `B`、`B` 依赖 `C`、`C` 依赖 `A`，**任何线性拓扑排序都无法同时满足这三条边**。

这时候图论里的 **SCC（Strongly Connected Component，强连通分量）** 就出场了：
- 在有向图中，如果一个节点子集里任意两个节点 $u, v$ 都满足 **双向可达**（$u \leadsto v$ 且 $v \leadsto u$），并且再也加不进任何其他节点（极大性），这个子集就是一个 **SCC**。
- **核心图论定理**：把任意有向图里的每一个 SCC 分别压缩（坍缩）成单个超级节点，得到的 **凝聚图（Condensation Graph）必定是 DAG（有向无环图）**！
  - *反证法一句话秒懂*：如果压缩后还能连成一个大环 $S_1 \to S_2 \to S_3 \to S_1$，说明 $S_1, S_2, S_3$ 之间彼此全部相互可达，那它们本来就该合并进同一个更大的 SCC，与“极大性”矛盾！

```dot
digraph CallGraphSCC {
    rankdir=TB;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10, color="#64748b"];

    subgraph cluster_raw {
        label="原始有环 CallGraph（无法直接拓扑排序）";
        style="rounded,dashed";
        color="#94a3b8";
        bgcolor="#f8fafc";
        Main1 [label="Main", fillcolor="#dbeafe", color="#2563eb"];
        A [label="A", fillcolor="#fee2e2", color="#dc2626"];
        B [label="B", fillcolor="#fee2e2", color="#dc2626"];
        C [label="C", fillcolor="#fee2e2", color="#dc2626"];
        D [label="D", fillcolor="#dcfce7", color="#16a34a"];

        Main1 -> A;
        A -> B [color="#dc2626"];
        B -> C [color="#dc2626"];
        C -> A [color="#dc2626", label=" 递归环"];
        C -> D;
    }

    subgraph cluster_dag {
        label="SCC 凝聚图（必定是 DAG，自底向上处理）";
        style="rounded";
        color="#16a34a";
        bgcolor="#f0fdf4";
        S3 [label="SCC #3: {Main}（第 3 步处理）", fillcolor="#dbeafe", color="#2563eb"];
        S2 [label="SCC #2: {A, B, C}（第 2 步整体迭代处理）", fillcolor="#fef3c7", color="#d97706"];
        S1 [label="SCC #1: {D}（第 1 步先处理叶子）", fillcolor="#dcfce7", color="#16a34a"];

        S3 -> S2;
        S2 -> S1;
    }
}
```

靠着这个定理，编译器不用要求程序不能写递归，只需用 LLVM 的 Tarjan 风格迭代器 `scc_iterator`（`runTransformOnCGSCCs()`）把有环图拆成一串 SCC 的逆拓扑序列即可。

---

### 4.3 为什么要 Bottom-up（自底向上），而不是 Top-down？

沿着 `A -> B -> C -> D` 这条链，自底向上（`D -> C -> B -> A`）与自顶向下（`A -> B -> C -> D`）的差异非常直观：

```mermaid
flowchart TD
    subgraph BottomUp["Bottom-up 自底向上（MLIR 采用）"]
        direction TB
        BU1["1. 先优化与内联叶子节点 D"] --> BU2["2. 再处理 C：内联进 C 的 D 已经精简完毕"]
        BU2 --> BU3["3. 再处理 B：拿到已充分化简的 C"]
        BU3 --> BU4["4. 最后处理 A：避免了基于未优化脏函数体误判代价"]
    end

    subgraph TopDown["Top-down 自顶向下（另一类启发式）"]
        direction TB
        TD1["1. 先在 A 里把 B 内联进来（此时 B 还没化简）"] --> TD2["2. 优势：更早知道 A 传入的实参常量上下文"]
        TD2 --> TD3["3. 劣势：可能把尚未折叠的大块冗余提前塞进上层"]
    end
```

需要注意，Bottom-up 并不是数学上保证“全局最优”的灵丹妙药，它是一种工程启发式策略——优势在于**让底层函数先瘦身优化，再决定要不要塞给上层调用者**，减少上层基于“虚胖”的未优化代码作出错误决策。

---

## 五、源码骨架精讲：头文件、TableGen、CRTP 与 `InlinerPass` 类设计

### 5.1 头文件与 TableGen 自动生成（`Passes.td`）

打开 `InlinerPass.cpp`，最上面几行头文件就把它的“装配工”定位暴露无遗：

```cpp
#include "mlir/Transforms/Passes.h"
#include "mlir/Analysis/CallGraph.h"
#include "mlir/Pass/PassManager.h"
#include "mlir/Transforms/Inliner.h"
#include "llvm/Support/DebugLog.h"
```

文件里**没有任何手写的 IR 改写或遍历代码**，全是组装 MLIR 现成组件。紧接着出现一段神秘宏：

```cpp
namespace mlir {
#define GEN_PASS_DEF_INLINERPASS
#include "mlir/Transforms/Passes.h.inc"
}
```

以及后面的类声明：

```cpp
class InlinerPass : public impl::InlinerPassBase<InlinerPass>
```

> **名词解释：TableGen 与 `.h.inc`**
> MLIR 不想让每个 Pass 作者手写几百行解析命令行参数、打印帮助信息、克隆 Pass 的样板代码，于是用一套叫 **TableGen** 的领域描述语言把所有 Pass 元信息写在 `Passes.td` 里，编译期由 `mlir-tblgen` 自动生成 C++ 头文件 `Passes.h.inc`。

```mermaid
flowchart LR
    A["Passes.td<br/>声明 Pass 名称、Option 与默认值"] --> B["mlir-tblgen 工具<br/>编译期代码生成"]
    B --> C["Passes.h.inc<br/>生成 impl::InlinerPassBase 模板类"]
    C --> D["InlinerPass.cpp<br/>继承 Base 并实现核心逻辑"]
```

因此，源码中直接使用的 `maxInliningIterations`、`inliningThreshold`、`defaultPipelineStr`、`opPipelineList` 四个成员变量，在 `.cpp` 里根本找不到手写声明——它们全藏在 TableGen 生成的 `InlinerPassBase` 里！查证对应 commit 的 [`Passes.td`](https://github.com/llvm/llvm-project/blob/b010a18d2b648cab83c83967ff26b8fde11acdc6/mlir/include/mlir/Transforms/Passes.td)，它们的默认值如下：

| C++ 成员变量 | 命令行 Pass Option | 默认值 |
| :--- | :--- | :--- |
| `defaultPipelineStr` | `default-pipeline` | `"canonicalize"` |
| `opPipelineList` | `op-pipelines` | 空 |
| `maxInliningIterations` | `max-iterations` | `4` |
| `inliningThreshold` | `inlining-threshold` | `-1U` |

### 5.2 CRTP 与匿名 `namespace`

`class InlinerPass : public impl::InlinerPassBase<InlinerPass>` 用的是 C++ 经典的 **CRTP（Curiously Recurring Template Pattern，奇异递归模板模式）**——派生类把自己当作模板参数传给基类。这样基类在编译期就能知道子类真实类型，生成类型 ID、Pass 克隆（`clonePass`）和选项绑定，同时不影响 `void runOnOperation() override;` 继续利用虚函数实现运行时多态。

此外，整个 `InlinerPass` 被包裹在**匿名 `namespace { ... }`** 中，使具体类只在当前 `.cpp` 翻译单元内可见；外部用户只能通过工厂函数 `mlir::createInlinerPass(...)` 拿到一个抽象基类指针 `std::unique_ptr<Pass>`，从而彻底隐藏实现细节。

---

### 5.3 默认辅助 Pipeline：为什么 Inliner 内部还要跑 Canonicalizer？

```cpp
static void defaultInlinerOptPipeline(OpPassManager &pm) {
    pm.addPass(createCanonicalizerPass());
}
```

注意：**这个函数是一个 Pipeline Builder（流水线构建器），调用它只是向 `OpPassManager` 登记了一个 Pass，并不是立刻执行！** 真正执行要等后续 `runPipeline()`。

为什么要在内联过程中穿插执行 `Canonicalizer`？看一个经典反馈例子：

```mlir
func.func private @mul(%x: i32) -> i32 {
    %c2 = arith.constant 2 : i32
    %r = arith.muli %x, %c2 : i32
    return %r : i32
}

func.func @main() -> i32 {
    %c10 = arith.constant 10 : i32
    %r = func.call @mul(%c10) : (i32) -> i32
    return %r : i32
}
```

1. **内联打通上下文**：`%r = arith.muli %c10, %c2`；
2. **Canonicalizer 消化机会**：立刻常量折叠成 `%c20 = arith.constant 20`；
3. **反向促进下一轮内联**：如果某一个函数体被 Canonicalizer 化简变小了，下一轮收益判断时它的体积就可能跌破阈值、从而变成“值得内联”！

因此，这形成了一个**两层 Pipeline** 的结构（注意它不是基于运行时 Profile 的动态搜索，而是静态 IR 变化驱动的局部反馈）：
- **外部 Pipeline**：`Inliner -> Canonicalizer -> CSE`（全局编译阶段）；
- **Inliner 内部 Pipeline**：在每个 SCC 迭代内部按需对每个 Callable 运行 `Canonicalizer` 或用户定制的清理流水线。

---

### 5.4 `InlinerPass` 的配置解耦、三构造函数与 Operation 专用 Pipeline

```cpp
class InlinerPass : public impl::InlinerPassBase<InlinerPass> {
public:
    using impl::InlinerPassBase<InlinerPass>::InlinerPassBase; // 继承基类构造函数
    InlinerPass();
    InlinerPass(const InlinerPass &) = default; // 支持 PassManager 并行克隆
    InlinerPass(std::function<void(OpPassManager &)> defaultPipeline);
    InlinerPass(std::function<void(OpPassManager &)> defaultPipeline,
                llvm::StringMap<OpPassManager> opPipelines);
    void runOnOperation() override;
private:
    LogicalResult initializeOptions(...) override;
    InlinerConfig config;
};
```

这里有四处值得学习的 C++ 与编译器工程细节：

1. **Pass Options 与 `InlinerConfig` 彻底解耦**：
   命令行 Options 面向框架用户，而 `InlinerConfig` 面向底层算法 `Inliner`。这样哪怕别人不走 Pass 命令行、想在自己的工具里直接调用 `Inliner` 算法（甚至传入自定义的 Clone Callback 或多块支持配置），也无需伪造一套命令行 Options 环境。
2. **三个构造函数采用 Delegating Constructor（委托构造）+ `std::move`**：
   无参构造 $\to$ 单参构造 $\to$ 全参构造，最终把初始化逻辑收口到唯一一处，用 `std::move` 转移按值传入的 `defaultPipeline` 与 `opPipelines`，避免拷贝开销。
3. **为什么 `opPipelines` 要同时存进 `opPipelineList` 和 `config` 两份？**
   一份喂给 Pass Option 层（便于 Pass 打印自身配置字符串），一份喂给 `InlinerConfig` 供算法实际查询。为了防止两份不同步，`initializeOptions()` 还会重新同步一次 `config`。
4. **Operation 专用 Pipeline 的 Key 是 Operation Name，不是函数名**：
   `llvm::StringMap<OpPassManager> opPipelines` 里的 Key 不是 `@main`、`@matmul` 这类 **Symbol Name**，而是 **`func.func`、`tt.func`、`gpu.func`、`mydialect.kernel` 这类 Operation 类型名**！因为 MLIR 是多方言框架，不同方言的函数体可能需要截然不同的清理 Pass。查询规则是**互斥替代**（找到专用 Pipeline 就跑专用的；找不到才退回默认 Builder；都没有就跳过）：

```mermaid
flowchart TD
    Op["待优化的 Callable Operation<br/>（如 func.func 或 tt.func）"] --> Lookup["提取 Operation Name<br/>查询 config.opPipelines"]
    Lookup --> Hit{"是否命中专用 Pipeline？"}
    Hit -- "是" --> RunOp["执行对应的专用 OpPassManager<br/>（替代默认流水线）"]
    Hit -- "否" --> HasDef{"是否存在 defaultPipeline Builder？"}
    HasDef -- "是" --> RunDef["用 Builder 构建并执行默认流水线<br/>（默认是 Canonicalizer）"]
    HasDef -- "否" --> Skip["跳过该步辅助优化"]
```

---

## 六、核心策略精讲：`isProfitableToInline()`、阈值分支与 External Node

`isProfitableToInline()` 是 `InlinerPass.cpp` 中唯一真正做优化决策的策略函数，短短二十余行却藏着极多值得推敲的细节。

### 6.1 Legality vs Profitability，以及 `ResolvedCall`

做内联决策必须把两个问题彻底分开：
- **Legality（合法性）**：能不能内联？内联后会破坏程序语义、硬件约束或 IR 不变量吗？
- **Profitability（收益性）**：值不值得内联？会不会带来严重的体积膨胀或性能退化？

参数 `const Inliner::ResolvedCall &resolvedCall` 描述的是**一个已经解析出目标函数节点的具体调用点（Call Site）**，至少携带了 `sourceNode`（调用者节点）和 `targetNode`（被调用者节点）。即使同一个 `@main` 函数里连续调用了两次 `@foo`，它们也是两个不同的 `Call Site`，因为前一次内联后 Caller 的体积已经变大，后一次的收益评估结果可能截然不同！

---

### 6.2 彻底搞懂阈值 `0U`、普通整数与 `-1U` 的三种行为

```cpp
if (inliningThreshold == 0U)
    return false;

if (inliningThreshold == -1U)
    return true;
```

首先看懂 C++ 后缀 `U`：`0U` 是无符号整数 `0`。而 `-1U` **并不是负数**，它等价于 `-(1U)`；根据无符号整数的模 $2^w$ 回绕规则（$-1 \pmod{2^w} = 2^w - 1$），在 32 位 `unsigned` 下：

$$
-1\text{U} = 4294967295 = \texttt{0xFFFFFFFF} = \texttt{UINT\_MAX}
$$

于是 `inliningThreshold` 把所有候选调用切成了截然不同的三种模式（初学者常在这里犯迷糊，下面掰开揉碎讲清楚）：

1. **`inliningThreshold == 0U` —— “所有候选调用都不通过收益判断”**
   - 意思是：对每一个已经解析目标的候选调用点 `resolvedCall`，`isProfitableToInline()` 在收益这一关直接 `return false`。
   - **注意**：它不是说这些调用“语法不合法”，而是策略上把“按收益内联”的总开关关掉了——再小的函数也认为“不值得内联”。（注意：Inliner 内部其他优化 Pass 如 Canonicalizer 仍可能运行！）
2. **普通非零整数（非 `-1U`） —— “按 Operation 数量比判断”**
   - 意思是：每个候选调用点都要现算一遍比例公式：被调函数（Callee）的静态 Op 数量相对于调用者（Caller）的 Op 数量有没有超过阈值允许的百分比？没超过才放行 `true`，超过了就拒绝 `false`。不同调用点可能得到不同结果。
3. **`inliningThreshold == -1U` —— “所有候选调用都通过收益判断”**
   - 意思是：跳过 Op 数量比例检查，收益这一关全部直接 `return true` 放行。
   - **千万注意**：这**不等于“强制内联（Always Inline）”**！收益通过只表示“体积比例这关不拦你”，后面真正的内联驱动 `shouldInline()` 还会检查递归限制、多 Block 结构限制、Dialect 合法性等——任何一条不满足，照样不会内联。
   - 由于 `Passes.td` 里把 `inlining-threshold` 的默认值设成了 `-1U`，说明该版本默认策略非常激进：**默认不通过 Op 比例限制内联**，代码膨胀主要交给迭代上限与递归历史来控制。

---

### 6.3 External Node（外部节点）到底是什么？为什么用 `assert` 拦它？

紧接着阈值分支，源码获取 Caller 与 Callee 的函数体 Region，并写了一条强硬断言：

```cpp
Region *callerRegion = resolvedCall.sourceNode->getCallableRegion();
Region *calleeRegion = resolvedCall.targetNode->getCallableRegion();
assert(calleeRegion && callerRegion && "unexpected external node");
```

初学者最容易困惑：**“External Node（外部节点）到底是什么？为什么没有函数体还能进 CallGraph？”**

根据 MLIR `CallGraphNode` 官方定义：CallGraph 里的节点严格分为两类：
- **普通内部节点**：对应模块里有完整定义的真实函数（比如 `func.func @foo(...) { ... }`），它拥有一个非空的 `callableRegion`（函数体）。
- **External Node（外部节点）**：是 CallGraph 里一个**虚拟的哨兵节点（Virtual Node）**，不对应任何具体函数体，`callableRegion` 为 `nullptr`，专门用来代表“跨出/进入当前 CallGraph 边界的调用”（比如只有声明没有定义的函数 `func.func private @external_func(i32) -> i32`，或者无法静态解析目标的间接调用）。

看一眼 `CallGraphNode` 的底层实现就彻底明白了：

```cpp
bool CallGraphNode::isExternal() const {
    return !callableRegion; // 没有 Region 就是 External Node
}

Region *CallGraphNode::getCallableRegion() const {
    assert(!isExternal() && "the external node has no callable region");
    return callableRegion;
}
```

现在再回头看 `isProfitableToInline()` 里的 `assert`：
1. 收益判断需要数出 Caller 和 Callee 里有多少个 Operation；
2. 外部节点连函数体 `Region` 都没有，拿什么去数 Operation？而且没有函数体根本无从内联；
3. 所以这条 `assert` 是一条**内部契约检查**（而非面向用户的错误恢复）：它明确要求上游驱动 `Inliner.cpp` 在调用 `profitabilityCb` 之前，必须先把外部节点过滤掉！（历史上早期版本曾对缺失 Region 静默 `return true`，后来改成了严谨的断言检查）。

```dot
digraph ExternalNodeContract {
    rankdir=LR;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10, color="#64748b"];

    subgraph cluster_ir {
        label="IR 中的两类函数";
        style="rounded,dashed";
        color="#94a3b8";
        bgcolor="#f8fafc";
        Def [label="已定义函数\nfunc.func @foo { ... }", fillcolor="#dcfce7", color="#16a34a"];
        Decl [label="仅声明的外部函数\nfunc.func private @ext(i32) -> i32", fillcolor="#fee2e2", color="#dc2626"];
    }

    subgraph cluster_cg {
        label="CallGraphNode 表示";
        style="rounded";
        color="#475569";
        bgcolor="#f1f5f9";
        NodeDef [label="普通节点\ncallableRegion != nullptr\nisExternal() == false", fillcolor="#dcfce7", color="#16a34a"];
        NodeExt [label="External Node（虚拟哨兵节点）\ncallableRegion == nullptr\nisExternal() == true", fillcolor="#fecaca", color="#dc2626"];
    }

    Filter [label="Inliner 驱动前置过滤\n仅内部节点可进入收益评估", fillcolor="#fef3c7", color="#d97706"];
    Profit [label="isProfitableToInline()\nassert(calleeRegion && callerRegion)", fillcolor="#dbeafe", color="#2563eb"];

    Def -> NodeDef -> Filter -> Profit;
    Decl -> NodeExt;
    NodeExt -> Filter [label=" 被拦截过滤", color="#dc2626", style=dashed];
}
```

---

### 6.4 `countOps` 到底数什么？收益公式、注释破绽与边界问题

```cpp
auto countOps = [](Region *region) {
    unsigned count = 0;
    region->walk([&](Operation *) { ++count; });
    return count;
};

unsigned callerOps = countOps(callerRegion);
if (callerOps == 0)
    return true;

unsigned ratio = countOps(calleeRegion) * 100 / callerOps;
return ratio <= inliningThreshold;
```

逐点拆解这段代码的门道：

1. **`region->walk` 数的是静态递归 Op 总数**：
   哪怕函数体里套了 `scf.if`、`scf.for` 嵌套 Region，`walk` 也会一并钻进去计数，并且**包含 `func.return` / `scf.yield` 等 Terminator**（但不包含最外层的 `func.func` 自身）。比如一个 `arith.constant` + `arith.cmpi` + `scf.if`（内含 `arith.addi` + `scf.yield` + `scf.yield`）+ `func.return`，`countOps` 结果是 **7**。
   **局限性**：`arith.addi` 算 1 个 Op，一行庞大的矩阵乘 `linalg.matmul` 自身也只算 1 个 Op（除非它内部含 Region），显然静态 Op 数并不等于动态执行指令数或 FLOPs。
2. **数学公式与数值样例**：
   $$R = \left\lfloor \frac{N_{\text{callee}} \times 100}{N_{\text{caller}}} \right\rfloor \le T$$
   假设 Caller 有 `100` 个 Op：若 Callee 有 `49` 个 Op，$R = 49\%$，阈值设为 `50` 时通过；若 Callee 有 `80` 个 Op，$R = 80\%$，阈值 `50` 时拒绝、阈值 `100` 时通过。
3. **源码里的两处注释破绽（精读源码务必以代码为准！）**：
   - 原文注释写着 `// Always inline empty callees`，可紧接着的 `if` 判断却是 **`if (callerOps == 0)`** 而不是 `calleeOps == 0`！实际效果是防止下一行分母 `callerOps` **除以零**（而且正常含调用指令的 Caller 至少有 1 个 Op，空 Callee 在分母非零时算出的 `ratio = 0` 本来就会通过普通正阈值）。
   - 另一句注释说 `// ratio <= 0U will always be false`，数学上 `0 <= 0` 明明为真，之所以永远返回 `false` 是因为开头早已被 `if (inliningThreshold == 0U) return false;` 拦走了。
4. **整数截断与溢出边界**：
   - `101 * 100 / 200 = 50`（实际 $50.5\%$ 被整数除法截断为 $50\%$，在阈值 `50` 下依然通过）；
   - `countOps(calleeRegion) * 100` 在 32 位 `unsigned` 下，若单个函数超过约 **4294 万个 Op** 会发生乘法溢出回绕（实际罕见但属于算法分析应有的边界意识）。

---

### 6.5 批判性思考：为什么这不是性能模型？内联竟然有“顺序依赖”！

首先，该函数完全没有考虑调用频率（热路径/冷路径）、寄存器压力、GPU Occupancy / Shared Memory 占用、Cache 命中、常量折叠潜在收益，也没有用模块总体积增量 $\Delta N = N_{\text{after}} - N_{\text{before}}$（若 `private` 函数只调用一次，内联后删掉原定义甚至可能让总 Op 数下降）。它只是一个目标硬件无关的“IR 静态比例过滤器”。

更隐蔽的一个现象是**内联决策的顺序依赖（Order Dependence）**：
假设 `Caller A` 初始有 `100` 个 Op，调用了 `B`（40 个 Op）和 `C`（60 个 Op），阈值设为 `50%`（忽略其他化简与删减，近似认为内联后 Caller 体积直接加上 Callee 体积）：

```mermaid
flowchart TD
    subgraph Order1["顺序一：先检查 B，再检查 C"]
        A1["Caller A = 100 Ops"] --> CheckB1["检查 B: 40*100/100 = 40% <= 50% ✔ 通过"]
        CheckB1 --> Grow1["A 膨胀为 ~140 Ops"]
        Grow1 --> CheckC1["检查 C: 60*100/140 = 42% <= 50% ✔ 也通过!"]
    end

    subgraph Order2["顺序二：先检查 C，再检查 B"]
        A2["Caller A = 100 Ops"] --> CheckC2["检查 C: 60*100/100 = 60% > 50% ✘ 拒绝"]
        CheckC2 --> CheckB2["检查 B: 40*100/100 = 40% <= 50% ✔ 通过"]
        CheckB2 --> Grow2["A 膨胀为 ~140 Ops<br/>（C 只能等下一轮迭代再重审才可能通过）"]
    end
```

这就完美回答了一个核心疑问：**为什么已经拒绝过的调用点，到了下一轮还要重新检查？** 因为前面别的函数内联进来后，Caller 的基数变大（或化简后变小）了，原本不达标的调用点可能在新一轮翻盘通过！

---

## 七、Pass 入口与动态流水线：`runOnOperation()`、`runPipelineHelper()` 与 `initializeOptions()`

### 7.1 `runOnOperation()`：组装环境与 Strategy Injection

```cpp
void InlinerPass::runOnOperation() {
    CallGraph &cg = getAnalysis<CallGraph>();
    Operation *op = getOperation();

    if (!op->hasTrait<OpTrait::SymbolTable>()) {
        op->emitOpError() << " was scheduled to run under the inliner, "
                          << "but does not define a symbol table";
        return signalPassFailure();
    }

    auto profitabilityCb = [this](const Inliner::ResolvedCall &call) {
        return isProfitableToInline(call, inliningThreshold);
    };

    Inliner inliner(op, cg, *this, getAnalysisManager(),
                    runPipelineHelper, config, profitabilityCb);

    if (failed(inliner.doInlining()))
        signalPassFailure();
}
```

这里面藏着四个 MLIR Pass 基础设施的核心知识点：

1. **`getAnalysis<CallGraph>()` 与 `AnalysisManager`**：
   不是每次现算一张 `CallGraph`，而是向 MLIR 的 `AnalysisManager` 申领：若上一道 Pass 声明保留了该分析结果就直接复用缓存，否则现算并缓存。因为 `InlinerPass` 会大幅改写 IR 且未声明保留 `CallGraph`，Pass 结束后该缓存会自动失效。
2. **`signalPassFailure()` vs `failure()`**：
   `runOnOperation()` 返回 `void` 而非 `LogicalResult`，所以出错时先用 `op->emitOpError()` 打诊断日志，再调用 `signalPassFailure()` 通知 `PassManager` 本 Pass 失败。**注意：Pass 失败不提供事务回滚**，已经改掉的 IR 不会自动复原。
3. **Strategy Injection（策略注入）**：
   Lambda `profitabilityCb` 捕获了 `this`（拿到成员 `inliningThreshold`），把双参数函数 `isProfitableToInline(call, threshold)` 适配成单参数回调 `bool(const ResolvedCall &)`。底层 `Inliner` 算法完全不用关心你用的是 Op 数量比还是 GPU 寄存器代价模型，只需问一句“这个调用点值得内联吗？”。
4. **注入 `Inliner` 的 7 个依赖参数**：`op`（IR 作用域）、`cg`（调用图）、`*this`（当前 Pass）、`getAnalysisManager()`（嵌套分析管理）、`runPipelineHelper`（动态流水线入口）、`config`（配置）、`profitabilityCb`（收益策略），随后 `inliner.doInlining()` 正式点火启动。

---

### 7.2 `runPipelineHelper()`：为什么 Pass 内部还能运行另一个 PassManager？

```cpp
static LogicalResult runPipelineHelper(Pass &pass, OpPassManager &pipeline,
                                       Operation *op) {
    return mlir::cast<InlinerPass>(pass).runPipeline(pipeline, op);
}
```

普通编译流水线在编译开始前就静态拼好了（如 `Inliner -> Canonicalizer -> CSE`）。但 `Inliner` 在跑之前根本不知道每个 SCC 里有哪些 Callable、各自要匹配哪条 `opPipelines`、一共需要跑几轮。因此必须依靠 **Dynamic Pass Pipeline（动态 Pass 流水线）**，在运行期对指定 `Operation` 动态执行一段 `OpPassManager`。

之所以不能在里面另起一个顶层 `PassManager`，是因为那样会割裂当前执行上下文（丢掉 `AnalysisManager` 缓存、Pass 调试插桩 Instrumentation 和失败状态传播）。必须调用 `Pass::runPipeline(pipeline, op)`；而偏偏 `Pass::runPipeline` 是 **`protected`** 成员函数，独立的 `Inliner` 类没权限直接调——于是 `InlinerPass.cpp` 写了一个 `static` 桥梁函数 `runPipelineHelper`，用 `mlir::cast<InlinerPass>(pass)`（严格类型契约强转，不可乱用）替驱动跨过访问权限限制：

```mermaid
sequenceDiagram
    participant Driver as "Inliner 算法驱动 (Inliner.cpp)"
    participant Helper as "runPipelineHelper() [static 桥]"
    participant Pass as "InlinerPass::runPipeline()"
    participant PM as "动态 OpPassManager (如 Canonicalizer)"

    Driver->>Helper: "传入 (*this, pipeline, callableOp)"
    Helper->>Pass: "mlir::cast<InlinerPass>(pass).runPipeline(...)"
    Pass->>PM: "复用当前 AnalysisManager 与调试环境执行"
    PM-->>Driver: "返回 LogicalResult (success / failure)"
```

---

### 7.3 `initializeOptions()`：字符串解析、生命周期陷阱与 `getNumOccurrences()`

这段函数负责在 Pass 解析命令行参数时同步更新 `InlinerConfig`，有四处 C++ 工程细节值得细品：

1. **先调用基类 `Pass::initializeOptions(options, errorHandler)`**：让框架先把 `--inline="max-iterations=8 inlining-threshold=50"` 解析填进基类成员。
2. **LLVM 字符串与回调类型分寸**：
   - `StringRef`（类比 `std::string_view`，只读不拥有）、`Twine`（轻量惰性拼接临时表达式）、`function_ref`（轻量非拥有回调引用，只在当前函数调用期间有效）用于解析瞬间；
   - 而存进 `InlinerConfig` 以后还要用的 Builder 必须用拥有型的 `std::function<void(OpPassManager &)>`。
3. **值捕获规避悬空引用**：
   ```cpp
   if (!defaultPipelineStr.empty()) {
       std::string defaultPipelineCopy = defaultPipelineStr;
       config.setDefaultPipeline([=](OpPassManager &pm) {
           (void)parsePassPipeline(defaultPipelineCopy, pm);
       });
   } else if (defaultPipelineStr.getNumOccurrences()) {
       config.setDefaultPipeline(nullptr);
   }
   ```
   - 为什么要把 `defaultPipelineStr` 拷成局部变量再用 `[=]` 值捕获？因为 `initializeOptions()` 返回后局部变量就销毁了，如果 Lambda 用 `[&]` 引用捕获，等后面真正内联时就会踩空成悬空引用！
   - 注意 `(void)parsePassPipeline(...)` 显式忽略了返回值，而且解析是**延迟发生**的（直到真正优化 Callable 时才解析字符串）。
   - **为什么要用 `defaultPipelineStr.getNumOccurrences()`？** 为了区分“用户压根没传这个参数”与“用户明确传了 `--inline='default-pipeline=""'` 要求**禁用默认流水线**”（类似 `std::optional` 的三态：`nullopt` vs `"canonicalize"` vs `""`）。
4. **`opPipelineList` 的 `try_emplace` 与空校验**：
   遍历 `opPipelineList` 时跳过 `!pipeline.empty()` 的空流水线（避免空专用流水线屏蔽默认流水线），然后调用 `pipelines.try_emplace(pipeline.getOpAnchorName(), pipeline)`——如果同一个 Operation Name 被配置了多次，**首次插入优先**，后续重复项不会覆盖第一条。

---

## 八、揭开底层驱动黑盒：`Inliner.cpp` 算法执行、SSA/CFG 改写与复杂度剖析

只停留在 `InlinerPass.cpp` 就像只看了汽车仪表盘。下面结合同 commit 下的 [`lib/Transforms/Utils/Inliner.cpp`](https://github.com/llvm/llvm-project/blob/b010a18d2b648cab83c83967ff26b8fde11acdc6/mlir/lib/Transforms/Utils/Inliner.cpp)、[`Inliner.h`](https://github.com/llvm/llvm-project/blob/b010a18d2b648cab83c83967ff26b8fde11acdc6/mlir/include/mlir/Transforms/Inliner.h) 与 [`InliningUtils.cpp`](https://github.com/llvm/llvm-project/blob/b010a18d2b648cab83c83967ff26b8fde11acdc6/mlir/lib/Transforms/Utils/InliningUtils.cpp)，把黑盒彻底打开。

### 8.1 为什么一个 SCC 内部还要迭代多轮？设 `max-iterations=0` 会怎样？

在 `Inliner::doInlining()` 底层，算法主要做三件事：按 SCC 自底向上遍历 CallGraph、在每个 SCC 内反复“化简 + 内联”、最后清扫不再被使用的死函数。其中 `inlineSCC()` 的外层结构形如：

```cpp
do {
    simplifyCurrentSCC(); // 运行 defaultPipeline 或 opPipelines
    if (!inlineAnyCalls())
        break;
} while (iterationsRemain());
```

- **为什么多轮**：第 1 轮把 `B` 内联进 `A` 后，可能暴露出原本藏在 `B` 里的间接调用或新调用点，经第 2 轮化简后即可继续内联；直到一整轮没有任何新调用被内联，或者达到 `maxInliningIterations`（默认 **4**）才退出。
- **重要细节**：`4` 指的是**一个 SCC 的外层“化简+内联”轮数上限**，绝不是“全程序最多内联 4 个函数”；而且因为用的是 **`do-while`** 循环，就算你在命令行传 `max-iterations=0`，第一轮也**依然会被执行**！想彻底按收益禁止内联，应该设 `inlining-threshold=0`。

---

### 8.2 递归炸弹怎么拆？`InlineHistory` 与 `shouldInline()` 五道关卡

哪怕外层只允许跑 1 轮，面对直接自递归 `A() { A(); }`，如果不加拦截，1 轮内的 **Worklist（待处理任务队列）** 也会不断把展开产生的新 `A()` 塞回队列里无限循环！

为此，`Inliner.cpp` 在同一轮的 Call Worklist 中维护了一张 **`InlineHistory`（内联展开来源历史链）**：每个被内联产生的新调用点都会记录“自己是从哪几个祖先目标展开出来的”，一旦发现新调用点的目标已经出现在自己的祖先历史链上，立刻拒绝再次展开！

加上收益模型与方言接口，每一个调用点都要闯过五道关卡：

```dot
digraph ShouldInlinePipeline {
    rankdir=TB;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10, color="#64748b"];

    Start [label="候选 Call Site (Worklist 弹出)", fillcolor="#e2e8f0", color="#475569"];
    G1 [label="关卡 1：InlineHistory 展开链检查\n防止同一展开链无限重复递归", fillcolor="#dbeafe", color="#2563eb"];
    G2 [label="关卡 2：通用结构限制\nTerminator Call、直接自/互递归、祖先 Region、多 Block 兼容性", fillcolor="#dbeafe", color="#2563eb"];
    G3 [label="关卡 3：isProfitableToInline()\nExternal Node 过滤后，按 0U / 比例阈值 / -1U 裁决", fillcolor="#fef3c7", color="#d97706"];
    G4 [label="关卡 4：DialectInlinerInterface\n由各 Dialect 决定语义与副作用是否允许内联", fillcolor="#fef3c7", color="#d97706"];
    Exec [label="关卡 5：执行内联 (Clone vs Move)\n按 Symbol Use List 判断唯一可丢弃使用则 Move，否则 Clone", fillcolor="#dcfce7", color="#16a34a"];
    Reject [label="跳过该 Call Site", fillcolor="#fee2e2", color="#dc2626"];

    Start -> G1 -> G2 -> G3 -> G4 -> Exec;
    G1 -> Reject [label=" 命中历史环", color="#dc2626", style=dashed];
    G2 -> Reject [label=" 结构不兼容", color="#dc2626", style=dashed];
    G3 -> Reject [label=" 收益不划算", color="#dc2626", style=dashed];
    G4 -> Reject [label=" 方言禁止", color="#dc2626", style=dashed];
}
```

> **Clone 还是 Move？**
> 如果 `@C` 被 `@A` 和 `@B` 两处同时调用，内联进 `@A` 时必须 **Clone（复制一份函数体）**，留着原版给 `@B`；但如果底层通过 **Symbol Use List** 追踪发现 `@C` 是 `private`（可丢弃）且全局仅剩这最后一处使用，就可以直接 **Move（整块搬移函数体 Region）**，省去复制 IR 节点与重映射内存的开销！注意，单凭 CallGraph 没调用边还不够安全，万一存在非 Call 类型的符号引用（如取函数地址），就必须靠 Symbol Use List 来把关。

---

### 8.3 从 SSA 和 CFG 视角看内联到底改了什么？

内联绝不是简单的文本复制粘贴，它必须严守 SSA 与 CFG 不变量：

1. **单 Block 内联 = SSA Value 映射替换（`IRMapping`）**：
   把 Callee 的入口 Block Argument（如 `%a`）映射到 Caller 传来的实参（`%x`），克隆函数体算出 `%new_r`，再把 Caller 里原 `func.call` 结果 `%v` 的所有使用者（Users）全部改接成 `%new_r`，最后删掉 `call` 与 `return`。
2. **多 Block 内联 = CFG 基本块拆分 + 合流参数（Block Argument / Phi）**：
   如果被调函数 `@choose(%cond)` 内部有 `cf.cond_br` 分出 `^bb1`（`return %c10`）和 `^bb2`（`return %c20`）两条返回路径，内联时必须把 Caller 在 `func.call` 之后的代码拆成一个新的续接块 **`^continue(%r: i32)`**：

```dot
digraph MultiBlockInliningCFG {
    rankdir=TB;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10, color="#64748b"];

    Entry [label="Caller 入口块：cf.cond_br %cond, ^bb1, ^bb2", fillcolor="#dbeafe", color="#2563eb"];
    BB1 [label="^bb1: %c10 = constant 10\ncf.br ^continue(%c10)", fillcolor="#fef3c7", color="#d97706"];
    BB2 [label="^bb2: %c20 = constant 20\ncf.br ^continue(%c20)", fillcolor="#fef3c7", color="#d97706"];
    Cont [label="^continue(%r: i32)  <-- 原 call 返回值变身 Block 参数（Phi）\n%out = arith.addi %r, %c1\nreturn %out", fillcolor="#dcfce7", color="#16a34a"];

    Entry -> BB1 [label=" true"];
    Entry -> BB2 [label=" false"];
    BB1 -> Cont [label=" 传入 %c10"];
    BB2 -> Cont [label=" 传入 %c20"];
}
```

现在你就彻底明白：如果 Caller 是一个只允许 `SingleBlock` 的硬件流水线 Region，那么碰到这种需要拆出多块的 `@choose` 函数，就会在 `shouldInline()` 的结构兼容性检查中被直接拦下！

---

### 8.4 多方言扩展性：Trait 与 Interface 的威力

MLIR 的 Inliner 之所以能同时服务 `func.func`、Triton `tt.func` 甚至你自定义的 NPU方言，靠的全是**面向接口与特征的抽象**：
- **`CallableOpInterface` / `CallOpInterface`**：告诉通用驱动“谁能被调用、谁是调用指令”；
- **`SymbolOpInterface` / `OpTrait::SymbolTable`**：提供符号定义与解析作用域；
- **`OpTrait::IsolatedFromAbove`**：提供 SSA 隔离安全边界；
- **`DialectInlinerInterface`**：把“带有特定硬件副作用的 Op（如 `npu.dma_start`、`npu.wait_event`）到底能不能被放进另一个 Region”的最终裁决权交回给方言作者自己。

---

### 8.5 算法复杂度与算法流派定性

1. **SCC 分解复杂度**：Tarjan 风格分解本身是 $O(|V| + |E|)$（$V$ 是 CallGraph 节点数，$E$ 是调用边数），但整趟内联由于会动态增删节点、反复跑 Canonicalizer，**远非线性复杂度**。
2. **重复计数带来的二次项隐患**：
   - 当阈值为 `0U` 或 `-1U` 时，`isProfitableToInline()` 自身是 $O(1)$；
   - 一旦启用普通整数阈值，单次检查需要 $O(N_c + N_t)$ 遍历统计 Op 数。假设一个大 Caller 初始有 $N_0$ 个 Op、里面有 $K$ 个候选调用，每次内联增大 $\Delta N$，在无缓存情况下仅计数成本就有可能出现：
     $$\sum_{i=0}^{K-1}(N_0 + i\Delta N) = K N_0 + \frac{K(K-1)}{2}\Delta N$$
   - 之所以没有轻易加 `DenseMap<Region *, unsigned>` 缓存，是因为一旦发生内联或规范化，缓存立刻面临**失效同步难题**，而默认阈值 `-1U` 本身就跳过了计数。
3. **无环 DAG 照样可能指数级代码膨胀**：
   如果 `A` 调 `B` 两次、`B` 调 `C` 两次……一共 $d$ 层且全部内联，最底层函数的副本数会达到 **$2^d$**（例如 8 层就是 $2^8 = 256$ 份！）。**算法能停机 $\neq$ 编译时间或产物大小可接受**。
4. **算法流派准确归类**：
   MLIR Inliner 属于**基于 SCC 图遍历、带有迭代上界与展开历史控制的启发式贪心优化**。它**不是**动态规划（没有最优子结构表），**不是**回溯搜索（`InlineHistory` 只防递归无限展开，不会因为内联完发现变慢就撤销回退），甚至在因为 `max-iterations = 4` 被硬性掐断时，也**未必**到达了真正的数学固定点（Fixed Point）。

---

## 九、工程启示、实战实验与源码调试路线

### 9.1 给 AI / NPU 编译器开发者的三大架构启示

如果你的目标硬件包含 `SCORE`、`TCORE`、`SMEM`、`DMA`、`CTRL`、`RVV` 等异构执行单元，`InlinerPass.cpp` 示范的三条工程准则可以直接复用：

1. **把优化算法从 Pass 胶水中彻底剥离**：
   不要把依赖分析、图遍历、硬件校验、代价计算和 IR 改写全部糊进一个 `runOnOperation()`。模仿 MLIR 分出：`Pass`（接入框架） $\to$ `Analysis`（依赖图） $\to$ `Driver`（遍历调度） $\to$ `Config`（参数） $\to$ `Cost Model`（收益回调） $\to$ `Interface`（合法性） $\to$ `Transform Utility`（改写 IR）。
2. **把硬件 Legality 与 Profitability 铁壁隔离**：
   - 端口是否匹配、SMEM 地址是否越界、**一个物理 Pipeline 严格对应一次 SCORE 执行且不可拆分融合**——这些属于 **Legality（红线）**，哪怕收益翻 10 倍也不能越雷池半步；
   - 减少多少 DDR 搬运、省下多少寄存器配置、会否压垮 SMEM 容量——这些属于 **Profitability（权衡）**，做成可插拔策略回调。
3. **慎重驾驭优化内部的嵌套迭代流水线**：
   对于“寄存器配置合并 $\leftrightarrow$ 地址表达式化简”这类互相创造机会的循环，可以效仿 `Inliner` 建局部迭代 Driver 并复用 `Canonicalizer`/`CSE`，但务必设计明确的停止条件与 Analysis 失效协议。

---

### 9.2 推荐亲自上手的 `mlir-opt` 实验清单

> **提示**：以下实验均依据 LLVM commit `b010a18d2b64` 源码接口与官方行为设计，未在本地实际运行 `mlir-opt`，具体输出排版与诊断文句请以你的本地构建版本为准。

#### 实验组 A：验证阈值、默认流水线与迭代次数（保存为 `inline.mlir`）

```mlir
module {
    func.func private @mul2(%x: i32) -> i32 {
        %c2 = arith.constant 2 : i32
        %r = arith.muli %x, %c2 : i32
        return %r : i32
    }
    func.func private @add1(%x: i32) -> i32 {
        %c1 = arith.constant 1 : i32
        %r = arith.addi %x, %c1 : i32
        return %r : i32
    }
    func.func @main() -> i32 {
        %c10 = arith.constant 10 : i32
        %0 = func.call @mul2(%c10) : (i32) -> i32
        %1 = func.call @add1(%0) : (i32) -> i32
        return %1 : i32
    }
}
```

1. **默认行为**：`mlir-opt inline.mlir --inline`（观察调用消失、私有函数删除及常量折叠成 `21`）；
2. **关闭收益通过**：`mlir-opt inline.mlir --inline="inlining-threshold=0"`（验证禁止内联 $\neq$ 禁止内部其他化简 Pass）；
3. **拔掉默认辅助流水线**：`mlir-opt inline.mlir --inline='default-pipeline=""'`（对比去掉 Canonicalizer 后常量表达式是否未被折叠）；
4. **对比迭代次数**：对比 `--inline="max-iterations=1"` 与 `--inline="max-iterations=4"`（简单链一轮 Worklist 即可吃干抹净，构造多层嵌套调用链更能看出多轮威力）；
5. **打印全程日志**：`mlir-opt inline.mlir --inline --mlir-print-ir-before-all --mlir-print-ir-after-all --debug-only=inliner-pass,inlining`（其中 `inliner-pass` 对应本文件日志，`inlining` 对应底层驱动日志）。

#### 实验组 B：验证 Symbol、Generic Form 与 Pass 作用域（保存为 `test.mlir`）

```mlir
module {
    func.func private @foo(%x: i32) -> i32 {
        %c1 = arith.constant 1 : i32
        %r = arith.addi %x, %c1 : i32
        func.return %r : i32
    }
    func.func @bar(%y: i32) -> i32 {
        %r = func.call @foo(%y) : (i32) -> i32
        func.return %r : i32
    }
}
```

1. **查看脱糖通用格式**：`mlir-opt test.mlir --mlir-print-op-generic`（亲眼确认 `sym_name = "foo"` 与 `callee = @foo`）；
2. **Module 级运行（成功）**：`mlir-opt test.mlir --pass-pipeline='builtin.module(inline)'`；
3. **Function 级运行（失败）**：`mlir-opt test.mlir --pass-pipeline='builtin.module(func.func(inline))'`（亲眼触发 `does not define a symbol table` 报错）；
4. **验证函数定义顺序无关性**：把 `@foo` 挪到 `@bar` 后面再运行 `mlir-opt test.mlir`，确认 Symbol 引用不受 SSA 支配关系约束。

---

### 9.3 源码断点调试 13 步路线图 & 延伸精读清单

如果你配置好了 LLVM/MLIR 调试环境，千万别只在 `InlinerPass.cpp` 原地打转，建议沿下面这条 13 步调用链下断点：

> **调试小技巧**：调试 Cost Model 时记得主动加上 `--inline="inlining-threshold=100"`！否则默认 `-1U` 会在 `isProfitableToInline` 第二行直接 `return true`，你根本走不到 `countOps` 和 `ratio` 的计算代码！

```mermaid
flowchart TD
    S1["1. InlinerPass::initializeOptions<br/>看 options 与字符串转 Config"] --> S2["2. InlinerPass::runOnOperation<br/>看 getOperation() 作用域与 SymbolTable 检查"]
    S2 --> S3["3. getAnalysis&lt;CallGraph&gt;<br/>看 CallGraph 构建与缓存命中"]
    S3 --> S4["4. Inliner::doInlining<br/>进入核心算法驱动"]
    S4 --> S5["5. runTransformOnCGSCCs<br/>看 Bottom-up SCC 访问序"]
    S5 --> S6["6. Inliner::Impl::inlineSCC<br/>看 do-while 迭代与停止条件"]
    S6 --> S7["7. Inliner::Impl::optimizeSCC<br/>看筛选哪些 Callable 进行局部优化"]
    S7 --> S8["8. Inliner::Impl::optimizeCallable<br/>看按 Op Name 匹配 opPipelines"]
    S8 --> S9["9. InlinerPass::runPipelineHelper<br/>看动态嵌套 Pass 执行"]
    S9 --> S10["10. Inliner::Impl::inlineCallsInSCC<br/>看 Call Worklist 与 InlineHistory"]
    S10 --> S11["11. Inliner::Impl::shouldInline<br/>看递归、结构与方言限制"]
    S11 --> S12["12. isProfitableToInline<br/>看 callerOps/calleeOps/ratio 算术"]
    S12 --> S13["13. inlineCall<br/>看 Clone/Move、IRMapping 与块拆分"]
```

**推荐按以下顺序精读对应提交（`b010a18d2b648cab83c83967ff26b8fde11acdc6`）的六份上游源码**：
1. [`mlir/lib/Transforms/Utils/Inliner.cpp`](https://github.com/llvm/llvm-project/blob/b010a18d2b648cab83c83967ff26b8fde11acdc6/mlir/lib/Transforms/Utils/Inliner.cpp)（SCC、Worklist、`InlineHistory`、Symbol Use 追踪核心）
2. [`mlir/include/mlir/Transforms/Inliner.h`](https://github.com/llvm/llvm-project/blob/b010a18d2b648cab83c83967ff26b8fde11acdc6/mlir/include/mlir/Transforms/Inliner.h)（`InlinerConfig` 与策略注入抽象）
3. [`mlir/lib/Transforms/Utils/InliningUtils.cpp`](https://github.com/llvm/llvm-project/blob/b010a18d2b648cab83c83967ff26b8fde11acdc6/mlir/lib/Transforms/Utils/InliningUtils.cpp)（SSA 映射、Block 拆分与 Region Clone 机械变换）
4. [`mlir/lib/Analysis/CallGraph.cpp`](https://github.com/llvm/llvm-project/blob/b010a18d2b648cab83c83967ff26b8fde11acdc6/mlir/lib/Analysis/CallGraph.cpp)（External Node 与 CallGraph 构造）
5. [`llvm/include/llvm/ADT/SCCIterator.h`](https://github.com/llvm/llvm-project/blob/b010a18d2b648cab83c83967ff26b8fde11acdc6/llvm/include/llvm/ADT/SCCIterator.h)（Tarjan SCC 算法工程实现）
6. [`mlir/include/mlir/Transforms/Passes.td`](https://github.com/llvm/llvm-project/blob/b010a18d2b648cab83c83967ff26b8fde11acdc6/mlir/include/mlir/Transforms/Passes.td)（TableGen Pass Options 声明）

---

## 十、全文总结

从第一性原理回望，设计一套工业级多方言函数内联器必须回答六个核心问题，而 MLIR 把它们优雅地拆分到了不同层级：

| 根本问题 | MLIR 的架构答案 |
| :--- | :--- |
| 1. 如何跨隔离作用域引用并定位函数？ | `Symbol` / `SymbolRefAttr` + `OpTrait::SymbolTable` |
| 2. 有哪些调用关系，存在递归环怎么办？ | `CallGraph`（含 `External Node` 哨兵）+ `SCC` 凝聚图转 DAG |
| 3. 按什么顺序遍历与改写？ | `SCC Bottom-up` 自底向上遍历（优化信息向上汇聚） |
| 4. 怎么兼顾合法性与策略定制？ | `DialectInlinerInterface` 管合法性 + `profitabilityCb` 管收益（`0U`/比例/`-1U`） |
| 5. 如何打破边界后趁热打铁再化简？ | `runPipelineHelper()` 动态嵌套 `Canonicalizer` + SCC 多轮迭代 |
| 6. 怎么防止递归爆栈与死代码残留？ | `InlineHistory` 展开链防重 + `max-iterations` 边界 + Symbol Use List 追踪 `Clone`/`Move` |

因此，`InlinerPass.cpp` 的价值并不在于写了多么高深的算法，而在于示范了如何把一个**可配置、可扩展、有独立算法驱动、支持动态嵌套流水线**的重磅优化 Pass，干净利落地接入大型编译器基础设施之中。
