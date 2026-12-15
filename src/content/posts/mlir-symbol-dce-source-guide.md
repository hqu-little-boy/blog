---
author: hqu-little-boy
pubDatetime: 2026-12-15T13:48:00Z
title: MLIR 源码精读：SymbolDCE.cpp 如何找到藏在循环里的引用，又删掉互相调用的函数？
featured: false
draft: false
tags:
  - MLIR
  - Triton
  - 编译原理
  - AI编译器
  - NPU
  - C++
  - 教程
description: 用 LLVM 23 跑通死符号消除，从 SSA 与符号引用的区别讲到嵌套符号表、可见性和工作列表，逐步跟踪 getSymbolUses 如何扫描循环、make_early_inc_range 如何安全删除定义，再回到 Triton 和 NPU 资源建模。
---

一个函数没有任何调用者，编译器把它留了下来。另两个函数各有一个调用者，编译器把它们一起删了。你能在运行前猜出原因吗？

把下面这段程序保存为 `cycle.mlir`。MLIR 是一个支持多层次中间表示的编译器框架。**中间表示**（IR）是编译器用来描述和改写程序的数据结构，下面是它的文本形式。`module` 把一组定义放在一起，`func.func` 定义函数，`func.call` 发起调用。`() -> ()` 表示没有输入，也没有返回值。先把 `private` 理解为只有本模块内才能直接使用这个名字。

```mlir
module {
  func.func @main() { return }
  func.func private @A() {
    func.call @B() : () -> ()
    return
  }
  func.func private @B() {
    func.call @A() : () -> ()
    return
  }
}
```

```bash
mlir-opt-23 cycle.mlir --symbol-dce
```

```mlir
module {
  func.func @main() {
    return
  }
}
```

`mlir-opt-23` 是运行 MLIR 优化的命令行工具。一次独立的分析或变换叫 **Pass**。这里运行的 Symbol Dead Code Elimination（SymbolDCE，死符号消除）沿名字引用寻找必须保留的定义。可以用名字引用的定义叫 **符号**（Symbol）。函数、全局变量和设备程序的入口都可以是符号。

```dot
digraph cycle {
  rankdir=LR
  node [shape=box style=rounded]
  outside [label="模块外的潜在调用者" shape=plaintext]
  main [label="@main" color="#059669"]
  outside -> main [style=dashed]
  subgraph cluster_dead {
    label="没有入口通向这里"
    color="#dc7657"
    a [label="@A"]
    b [label="@B"]
    a -> b
    b -> a
  }
}
```

`@main` 默认公开，外部程序可以调用它。把它改名为 `@exported`，结论不变。`@A` 和 `@B` 互相调用，却没有一条从公开入口通向它们的路径。试着在 `@main` 的 `return` 前加一行 `func.call @A() : () -> ()`，再跑一次，两个函数都会留下。这里讨论的是编译结果，运行这组没有退出条件的递归调用会出问题。

[上一篇的 CSE](/posts/mlir-cse-source-guide/)（公共子表达式消除）问两次计算能否共用结果。今天的问题是整个定义还有谁需要。删掉整段函数可以减少后续把高级操作转换成低级指令的工作，也可能缩小目标文件。即使即时编译（JIT，即运行时才编译）耗时下降，原本就不执行的函数消失后，设备上的计算内核也未必跑得更快。

本文对照 LLVM [SymbolDCE.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/SymbolDCE.cpp) 的 `main` 分支，实验用 Ubuntu LLVM 23.1.8。两者可能不同步，尤其是模块属性的打印和解析语法。下文用函数名和关键语句定位，方便对照不同版本。

## 一、为什么顺着 %a 能找到使用者，顺着 @foo 却不行

### 两种引用，两个查询入口

```mlir
func.func @calc(%x: i32, %y: i32, %z: i32) -> i32 {
  %a = arith.addi %x, %y : i32
  %b = arith.muli %a, %z : i32
  return %b : i32
}
```

`i32` 表示 32 位整数。每一条加法、乘法和返回指令都是一个 **Operation**（操作，简称 Op）。加法读入的 `%x` 和 `%y` 叫操作数（Operand），产出的 `%a` 是结果（Result）。这些带 `%` 的值采用静态单赋值形式（SSA），每个值在程序文本中只有一个定义。

MLIR 为值记录使用它的位置，形成使用列表（UseList）。从 `%a` 调用 `getUsers()` 能找到乘法操作。严格说，用户是 `arith.muli`，`%b` 是这个用户产生的结果。`use_empty()` 检查列表是否为空。即使列表为空，删除操作前还要考虑写内存等可观察的副作用。

再看一段可直接运行的 `chain.mlir`。

```mlir
module {
  func.func @main() {
    func.call @foo() : () -> ()
    return
  }
  func.func private @foo() {
    func.call @bar() : () -> ()
    return
  }
  func.func private @bar() { return }
  func.func private @unused() { return }
}
```

```bash
mlir-opt-23 chain.mlir --mlir-print-op-generic
mlir-opt-23 chain.mlir --symbol-dce
```

第一条命令关闭方便人读的专用语法，打印通用形式。找到调用 `@foo` 的一行。

```mlir
"func.call"() <{callee = @foo}> : () -> ()
```

操作名后的空括号说明这次调用没有 SSA 操作数。被调函数的名字记录在 `callee` 中。**属性**（Attribute）是附在操作上的结构化静态信息。这里 `callee` 是操作固有的字段，通用形式用 `<{...}>` 打印，值为 `FlatSymbolRefAttr`，即只有一段名字的符号引用属性（`SymbolRefAttr`）。

```dot
digraph uses {
  rankdir=LR
  node [shape=box]
  subgraph cluster_value {
    label="SSA 值"
    add [label="arith.addi"]
    mul [label="arith.muli"]
    add -> mul [label="%a"]
    mul -> add [style=dashed label="沿操作数找定义"]
  }
  subgraph cluster_name {
    label="符号引用"
    call [label="func.call"]
    table [label="module 的符号表"]
    def [label="func.func @foo"]
    call -> table [label="callee = @foo"]
    table -> def [label="查 foo"]
  }
}
```

`func.func` 这个定义操作本身没有 SSA 结果。即便函数执行后会返回整数，那个整数也是调用操作在调用点产生的结果。因此在定义操作上检查 `fooOp->use_empty()`，看不到 `callee` 中的引用。第二条命令留下 `@main → @foo → @bar`，只删除 `@unused`。

### 一个操作可以同时有两种名字

**方言**（Dialect）是 MLIR 中一组相关操作、类型和属性的集合。例如 `func` 方言提供函数操作，`arith` 方言提供算术操作。操作名标识种类，符号名区分具体定义。

| 文本 | 操作名 | 符号名 |
| --- | --- | --- |
| `func.func @foo` | `func.func` | `foo` |
| `func.func @bar` | `func.func` | `bar` |
| `tt.func @kernel` | `tt.func` | `kernel` |
| `module @device` | `builtin.module` | `device` |

**符号表**（SymbolTable）划出一个名字查找的范围，称为作用域。可以把上例的模块想成一张从 `foo` 到函数定义地址的表。真实实现有三个层次，详见 [MLIR 符号文档](https://mlir.llvm.org/docs/SymbolsAndSymbolTables/)。

- `OpTrait::SymbolTable` 是操作的特征（Trait），告诉通用代码这里建立一个名字空间。
- `SymbolOpInterface` 是符号接口，约定如何查询一个定义的名称、可见性和丢弃权限。不同方言可以提供自己的实现。
- C++ 类 `mlir::SymbolTable` 提供建索引、查找、插入、删除等操作。

```mlir
module {
  module @device {
    func.func nested @kernel() { return }
  }
}
```

外层匿名模块建立表，自身没有供外界查找的名字。内层模块既是外表中的 `device`，又拥有一张包含 `kernel` 的表。函数是内表中的符号，函数体没有因此建立一张新的符号表。`nested` 允许符合可见性规则的外层使用者通过路径访问它。

```dot
digraph path {
  node [shape=box style=rounded]
  outer [label="外表"]
  dev [label="module @device\n外表中的定义，内表的拥有者"]
  kernel [label="func.func nested @kernel"]
  outer -> dev [label="第 1 段 device"]
  dev -> kernel [label="第 2 段 kernel"]
}
```

读取 `@device::@kernel` 时必须逐段查表。把 `device::kernel` 当作一个长字符串塞进外表就找不到目标。稍后我们会看到，一次引用还会给存活集合贡献两个定义。

## 二、把删除问题改写成从根出发的搜索

把每个定义画成一个点，从引用者向被引用定义画箭头。**根**（Root）是无须别人引用就必须保留或开始扫描的对象。沿箭头走任意有限步能到达的定义叫**可达**。本次分析把这样的定义标为存活（Live），剩下的符号才有机会删除。

```mermaid
flowchart TD
  A["检查 Pass 的运行对象"] --> B["找到必须保留的符号和普通扫描起点"]
  B --> C{"工作列表还有任务吗？"}
  C -->|有| D["取出一个操作，处理内部作用域"]
  D --> E["收集引用并解析名字"]
  E --> F["首次发现的定义标记并入队"]
  F --> C
  C -->|空| G["清除未标记的符号"]
  E -->|无法确定扫描边界| H["报告失败，跳过清除"]
```

这种先标记、再清除的设计叫 **Mark-and-Sweep**，也常见于垃圾回收。先考虑单层符号表，把普通操作也当作图中的起点。令 $R$ 为起点集合，$Refs(S)$ 为从集合 $S$ 中的对象沿引用走一步能找到的定义。

$$
L_0=R,\qquad L_{i+1}=L_i\cup Refs(L_i)
$$

当 $L_{i+1}=L_i$ 时，再走一步也没有新发现，这叫**固定点**。最后只取其中的符号。嵌套情形还需要在进入存活的子表时补充起点，并把引用路径上的中间定义计入。

开头的反例揭示了引用计数的两个漏洞。`@main` 在 IR 内的计数为零，外部仍可能需要它。`@A`、`@B` 的计数各为一，哪怕反复删除计数为零的私有函数，也无法打破这个环。

图中彼此都能到达的一组最大节点集合叫**强连通分量**（SCC）。内联器把被调用函数的计算搬到调用处，处理递归时需要安排变换顺序，可以利用 SCC。这里一条路径只要进入环一次，遍历就能覆盖整个环。无人进入时，一个节点也不会标记。无需先把环识别出来。

### 源码阅读路线

| 位置 | 读代码时要回答的问题 |
| --- | --- |
| [runOnOperation 开头](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/SymbolDCE.cpp#L41-L62) | 能否从这里开始分析？调用者可能藏在哪里？ |
| [computeLiveness 前半段](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/SymbolDCE.cpp#L81-L104) | 哪些定义立即存活？哪些普通操作也要扫描？ |
| [工作列表循环](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/SymbolDCE.cpp#L110-L152) | 哪些区域由本次扫描覆盖？何时切换表？ |
| [名称解析与标记](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/SymbolDCE.cpp#L153-L172) | 一条引用会发现几个定义？怎样避免重复？ |
| [回到清除阶段](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/SymbolDCE.cpp#L63-L76) | 如何边遍历边删除？ |

## 三、第一道判断，能否看见所有可能的引用

`runOnOperation()` 取得本次 Pass 的运行对象。源码要求它拥有 `OpTrait::SymbolTable`。给 `chain.mlir` 试一条故意错误的命令。

```bash
mlir-opt-23 chain.mlir --pass-pipeline='builtin.module(func.func(symbol-dce))'
```

`--pass-pipeline` 用括号指定在哪一层操作上运行哪些 Pass。这里要求在各个函数上运行。函数有名字，却没有管理同级 `@bar`、`@unused` 的表。即使能看完 `@foo` 的函数体，也无法据此断定同级还有谁会用 `@bar`。改为 `builtin.module(symbol-dce)` 才有合适的分析入口。

### 三种可见性

**可见性**（Visibility）约束哪些地方可以合法引用一个名字。先看 `visibility.mlir`。

```mlir
module {
  func.func @public_unused() { return }
  func.func private @private_unused() { return }
  func.func nested @nested_unused() { return }
}
```

```bash
mlir-opt-23 visibility.mlir --symbol-dce
```

只剩 `@public_unused`。想象一个运行时系统按名称加载计算内核。调用发生在当前 IR 之外，编译器看不到那行代码。这种允许还有未知调用者的前提叫开放世界假设。

| 可见性 | 什么地方可能引用它 | 在上例中的推理 |
| --- | --- | --- |
| `public`，省略时的默认值 | 可能超出当前可见 IR | 按默认接口保留 |
| `private` | 所属符号表作用域内部 | 表内没有存活引用 |
| `nested` | 可见 IR 中还可能有外层路径引用 | 这里已从最外层开始扫描 |

`nested` 描述引用权限。上例把它写在顶层函数上就能工作。再把它放进子模块，结果会依赖 Pass 从哪一层开始。

### 同一份 nested.mlir，两条命令

```mlir
module {
  module @device {
    func.func nested @kernel() { return }
  }
}
```

```bash
mlir-opt-23 nested.mlir --symbol-dce
mlir-opt-23 nested.mlir --pass-pipeline='builtin.module(builtin.module(symbol-dce))'
```

```mermaid
flowchart TB
  subgraph A["从最外层开始"]
    direction TB
    O["外层引用者也在分析范围"] --> D["公开的 @device 仍保留"]
    D --> K["没有引用，可删 @kernel"]
  end
  subgraph B["只分析子模块"]
    direction TB
    P["未扫描的外层可能引用目标"] -.-> Q["@device 是本次分析入口"]
    Q --> R["保留 @kernel"]
  end
```

第一条命令留下空的 `@device`。第二条命令留下 `@kernel`。两次输入都没有外层引用，差别在于第二次根本没去检查外层。添加一条与 `@device` 同级的 `"example.launch"() {target = @device::@kernel} : () -> ()`，再加 `--allow-unregistered-dialect` 运行，第一条命令也会保留函数。

### 把 symbolTableIsHidden 代入源码

```cpp
bool symbolTableIsHidden = true;
SymbolOpInterface symbol = dyn_cast<SymbolOpInterface>(symbolTableOp);
if (symbolTableOp->getParentOp() && symbol)
  symbolTableIsHidden = symbol.isPrivate();
```

`dyn_cast` 尝试取得接口，条件中的 `symbol` 表示成功取得。先问一句，**本次分析是否可以排除从未扫描的上层进入这张表的引用？** 从顶层开始，没有父操作，初值为真。单独从有父操作、实现符号接口的表开始，就看这张表自身是否私有。

进入子表时，父层已经掌握的信息还要带下来。源码中的 `symbol` 此时指子表操作对应的接口。

```cpp
bool symIsHidden = symbolTableIsHidden || !symbol || symbol.isPrivate();
```

父层已经覆盖相关上层范围，或者子表没有符号接口，或者子表本身私有，都会让本次递归的隐藏标记为真。`!symbol` 严格对应接口转换失败，不能机械替换成“名字字符串为空”。

| 分析起点 | 起点的 Hidden | 进入公开子表后 | 进入私有子表后 |
| --- | --- | --- | --- |
| 顶层模块 | 真 | 真 | 真 |
| 单独运行的内层公开模块 | 假 | 假 | 真 |
| 单独运行的内层 nested 模块 | 假 | 假 | 真 |
| 单独运行的内层私有模块 | 真 | 真 | 真 |

这里的“隐藏”相对于分析边界。即使外层范围已经全看过，公开函数仍可能有 IR 外的使用者。还有第二道判断。

## 四、第二道判断，定义允许被丢弃吗

```cpp
bool isDiscardable = (symbolTableIsHidden || symbol.isPrivate()) &&
                     symbol.canDiscardOnUseEmpty();
```

先算括号。即使表的 Hidden 为假，表内私有符号的合法引用仍局限在本表。再看 [SymbolInterfaces.td](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/SymbolInterfaces.td) 中的默认实现，`canDiscardOnUseEmpty()` 对非公开符号返回真。方言可以覆盖这个接口，例如一种必须保留的注册记录可以拒绝被丢弃。

| 符号 | Hidden | 括号结果 | 默认接口 | 需要立即标记吗 |
| --- | --- | --- | --- | --- |
| public | 真 | 真 | 假 | 需要 |
| public | 假 | 假 | 假 | 需要 |
| private | 真 | 真 | 真 | 暂不需要 |
| private | 假 | 真 | 真 | 暂不需要 |
| nested | 真 | 真 | 真 | 暂不需要 |
| nested | 假 | 假 | 真 | 需要 |

可以用下面的判断图手算任意组合。假设所属表会保留，且分析成功。

```mermaid
flowchart TD
  A{"Hidden 为真或符号私有？"} -->|否| R["立即标记为根"]
  A -->|是| B{"接口允许无引用时丢弃？"}
  B -->|否| R
  B -->|是| C{"传播结束前从存活对象到达？"}
  C -->|是| L["作为依赖保留"]
  C -->|否| D["清除阶段删除"]
```

试算两个容易出错的例子。第一，某私有定义覆盖接口返回假。即便零引用也会入根集合。第二，公开定义覆盖接口返回真，但 Hidden 为假。第一个括号已经失败，仍要保留。

`canDiscardOnUseEmpty()` 回答的是语义许可。`symbolKnownUseEmpty()` 尝试证明给定范围内没有使用。假设一条私有链 `@deadA → @deadB → @deadC` 无人从外部进入，后两个确实各有一个使用。若据此把它们直接标活，就失去了整条删除的机会。

## 五、computeLiveness 如何记住进度

`runOnOperation()` 建好存活集合和查找缓存，把它们连同当前表操作、Hidden 标记传给 `computeLiveness()`。每次递归有自己的工作列表（Worklist），专门放还要处理的操作。

```cpp
DenseSet<Operation *> liveSymbols;
SymbolTableCollection symbolTable;
// 以下是每次进入 computeLiveness 时创建的局部变量
SmallVector<Operation *, 16> worklist;
```

- `DenseSet` 是哈希集合，可以快速判断成员是否已经出现。存放 `Operation *`，即实际定义的地址。`@device0` 和 `@device1` 各有一个 `@helper`，若只存字符串，保留一个就会误保另一个。
- `SymbolTableCollection` 按拥有表的操作区分索引。首次需要某张表时才为它建索引，后续查找可以复用。跨层共享缓存，无须为每次调用重新遍历模块。实现见 [SymbolTable.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/IR/SymbolTable.cpp)。
- `SmallVector` 是能就地容纳少量元素的可增长数组。这里的 16 是内置容量，任务超过 16 个仍可继续添加。`push_back` 从尾部添加，`pop_back_val` 从尾部取走最后一个，形成后进先出（LIFO）的栈。

### 哪些操作先进入栈

MLIR 的操作可以包含 **Region**（区域），每个区域包含若干 **Block**（块），每个块又按顺序放置操作。函数体是区域的例子。源码扫描当前表的第 0 个区域里每个块的直接成员，先不展开函数体。

| 直接成员 | 写入 liveSymbols | 放入 worklist |
| --- | --- | --- |
| 没有符号接口的普通操作 | 否 | 是 |
| 不可丢弃的符号 | 是 | 首次标记时放入 |
| 可丢弃的符号 | 不主动标记 | 等待引用发现 |

为什么普通操作也要入栈？保存下面的 `ref.mlir`。`example.user` 是为了实验临时写的操作，没有定义符号，也没有区域。双引号包住通用操作名。允许未注册方言的选项让工具接受这个例子。

```mlir
module {
  func.func private @foo() { return }
  "example.user"() {target = @foo} : () -> ()
}
```

```bash
mlir-opt-23 ref.mlir --allow-unregistered-dialect --symbol-dce
sed 's/target = @foo/target = "foo"/' ref.mlir |
  mlir-opt-23 --allow-unregistered-dialect --symbol-dce
```

第一次没有公开函数，初始 `liveSymbols` 为空，栈里却有 `example.user`。处理它时发现 `@foo`，函数保留。第二次把属性换成普通字符串（`StringAttr`），函数被删。两次都保留 `example.user`，因为清除阶段只检查符号。若业务真的用字符串加载函数，必须把依赖显式表达出来，或把入口设为不可丢弃。

### 把两个容器并排写在纸上

对 `chain.mlir`，栈顶在右侧。集合中的顺序只为阅读方便。

| 刚做完的动作 | liveSymbols | worklist |
| --- | --- | --- |
| 扫描模块成员 | main | main |
| 处理 main | main、foo | foo |
| 处理 foo | main、foo、bar | bar |
| 处理 bar | main、foo、bar | 空 |

`@main` 一出栈就不再等待处理，但它的标记一直在。`@unused` 根本没有入栈。源码把“发现”和“安排下一次处理”连在一起。

```cpp
if (liveSymbols.insert(resolvedSymbol).second)
  worklist.push_back(resolvedSymbol);
```

插入返回值的 `.second` 表示这次是否新增元素。把例子改成下图，试着在处理 `@C` 前预测下一轮栈里的内容。

```dot
digraph mark {
  rankdir=LR
  node [shape=box]
  main [label="@main"]
  a [label="@A"]
  b [label="@B"]
  c [label="@C"]
  x [label="@X" style=dashed]
  y [label="@Y" style=dashed]
  main -> a -> b -> c
  c -> a [label="已标记"]
  x -> y -> x
}
```

| 步骤 | 出栈 | 新增标记 | 栈顶 |
| --- | --- | --- | --- |
| 0 | 初始化 | main | main |
| 1 | main | A | A |
| 2 | A | B | B |
| 3 | B | C | C |
| 4 | C | 无，A 已出现 | 空 |
| 5 | 清除 | X、Y 始终没有标记 | 空 |

有限 IR 中有 $V$ 个符号，集合只增不减，成功的首次插入最多 $V$ 次。普通操作沿有限的区域嵌套结构向下展开。引用环不会制造新的区域，因而不会造成无限递归。对固定的引用图，换成先进先出也能得到同样的可达集合。这里没有反复改写表达式的过程，无需给重写轮数设上限。

## 六、为什么检查直接父操作，就能找到循环深处的调用

这是整个文件中最容易把变量看错的地方。先读下面三行，猜一猜执行到这里时 `op` 指向谁。

```cpp
Operation *parentOp = op->getParentOp();
if (!parentOp->hasTrait<OpTrait::SymbolTable>())
  continue;
```

保存为 `scan.mlir`。`index` 是常用于索引和循环边界的整数类型，`i1` 是一位整数，这里表示真假。`scf` 方言提供结构化控制流，`scf.for` 以步长 1 从 0 迭代到上界之前，`scf.if` 在条件为真时执行内部操作。

```mlir
module {
  func.func @main(%n: index, %cond: i1) {
    %zero = arith.constant 0 : index
    %one = arith.constant 1 : index
    func.call @A() : () -> ()
    scf.for %i = %zero to %n step %one {
      func.call @B() : () -> ()
      scf.if %cond {
        func.call @C() : () -> ()
        func.call @D() : () -> ()
      }
    }
    return
  }
  func.func private @A() { return }
  func.func private @B() { return }
  func.func private @C() { return }
  func.func private @D() { return }
  func.func private @unused() { return }
}
```

```bash
mlir-opt-23 scan.mlir --symbol-dce
mlir-opt-23 scan.mlir --mlir-print-op-generic | grep -E 'callee|scf.yield'
```

四个被调用函数全留下，`@unused` 消失。第二条命令还能看到专用语法省略的 `scf.yield`，它标明区域正常结束。下面只画与作用域有关的父子关系，省略区域和块。

```dot
digraph scan {
  node [shape=box style=rounded]
  m [label="module\n唯一的符号表" color="#0284c7"]
  f [label="func.func @main\n本次扫描入口" color="#059669"]
  loop [label="scf.for"]
  cond [label="scf.if"]
  a [label="call @A"]
  b [label="call @B"]
  c [label="call @C"]
  d [label="call @D"]
  m -> f
  f -> {a loop}
  loop -> {b cond}
  cond -> {c d}
}
```

### 第一次停在 getParentOp 时，op 是 @main

`@main` 是根，刚从栈顶取出。直接父操作是 `module`，通过检查。**真正找到调用的是接下来的 `SymbolTable::getSymbolUses(op)`。** 它收到整个函数作为扫描入口。名字中的 Uses 容易误读，这个单参数重载收集入口及其范围内发出的引用。要问“谁在使用 `@main`”，还需要指定要查找的目标和搜索范围。

沿 `@C` 这条路径展开，编译器检查函数本身、函数体中的操作、循环体和条件体，最后读到调用的 `callee`。它遍历 IR 的静态结构，循环执行一万次也只有一处 `call @C`。同一个函数体中的另外三处调用也在这次查询的覆盖范围内。

```mermaid
sequenceDiagram
  participant W as 工作列表
  participant S as 引用收集
  participant T as 外层模块的表
  W->>W: 取出 main，记下有区域的 for
  W->>W: main 的直接父操作为 module
  W->>S: getSymbolUses(main)
  S->>S: 穿过 for 和 if，检查操作属性
  S-->>W: 返回四条 SymbolUse
  loop 每条引用
    W->>T: 从同一张表开始查名字
    T-->>W: 返回定义路径
    W->>W: 首次标记的定义入栈
  end
```

每条 `SymbolUse` 记录谁持有引用以及引用是什么。下表按源码文本顺序展示，不依赖收集器的实际返回顺序。

| `use.getUser()` | `use.getSymbolRef()` | 查表起点 | 成功解析的定义 |
| --- | --- | --- | --- |
| 函数体中的调用 | `@A` | module | 函数 A |
| 循环体中的调用 | `@B` | module | 函数 B |
| 条件体第一处调用 | `@C` | module | 函数 C |
| 条件体第二处调用 | `@D` | module | 函数 D |

这里有三个不同的操作指针。`op` 指向扫描入口函数，`use.getUser()` 指向具体调用，`resolvedSymbol` 指向被调函数的定义。给这三个指针分别打日志，就不会把 `getParentOp()` 理解成在 `call @C` 上取父节点。

### “一次找到”究竟省了什么

假设换一种写法，遍历每条调用并从那里逐级向上找最近的表。下表每跨一条父子边记一步。

| 调用 | 向上走的路径 | 步数 |
| --- | --- | ---: |
| A | call → main → module | 2 |
| B | call → for → main → module | 3 |
| C | call → if → for → main → module | 4 |
| D | call → if → for → main → module | 4 |

合计 13 步。当前写法在 `@main` 这个扫描入口就确定四条引用共享的查表起点。**一次收集，四次名称解析。** 仍要访问下面的操作，也仍会对其他出栈任务做父操作检查。13 是假设方案在这棵树上为四条调用定位作用域的步数，不能据此推断加速了 13 倍。

### 已经扫过循环，为什么还把循环放进工作列表

回到父操作检查之前。当前任务没有符号表特征时，源码还做了一次结构检查。为避免内外层同名变量混淆，下段把内层变量改名为 `child`。

```cpp
for (auto &region : op->getRegions())
  for (auto &block : region.getBlocks())
    for (Operation &child : block)
      if (child.getNumRegions())
        worklist.push_back(&child);
```

两次遍历会看见一些相同的操作。可以用一张执行表核对各自的目的。

| 从栈里取出的对象 | 先发现的带区域子操作 | 直接父操作 | 本轮调用 getSymbolUses 吗 |
| --- | --- | --- | --- |
| main | for | module | 是，覆盖 A、B、C、D |
| 新标记的 A、B、C、D 各自出栈 | 无 | module | 是，分别检查各自的函数体 |
| for | if | main | 否 |
| if | 无 | for | 否 |

`func.call` 是没有区域的叶子，作为函数体中的子操作不会在这段循环里入栈。`for` 出栈时，`if` 已经在执行 `continue` **之前**入栈。即使跳过本轮引用收集，寻找深层符号表的工作也在继续。若把父检查提前到函数开头，会怎样？

```dot
digraph scopes {
  node [shape=box]
  m [label="外层 module"]
  p [label="普通容器，有 Region"]
  q [label="另一层普通容器"]
  t [label="内层 SymbolTable" color="#d97706"]
  u [label="内部使用者"]
  h [label="内部 @helper"]
  m -> p -> q -> t [label="包含"]
  t -> {u h}
  u -> h [style=dashed label="引用"]
}
```

内表可能隔着任意层普通容器。如果在 `q` 处因为父操作不是表就直接返回，`t` 根本没有机会接受独立分析。同时，外层引用收集器又必须在 `t` 的区域前停下。两条路都没覆盖内表，清除时便可能误删 `@helper`。[官方回归测试](https://github.com/llvm/llvm-project/blob/main/mlir/test/Transforms/test-symbol-dce.mlir) 的 `test.nested_nosymboltable_region` 正好可以拿来检查这个边界。

## 七、进入 SymbolTable.cpp，看清一次扫描的边界

### 收集器如何识别方言里的引用

在 [walkSymbolRefs](https://github.com/llvm/llvm-project/blob/main/mlir/lib/IR/SymbolTable.cpp#L536-L556) 中，先看 `getRawDictionaryAttrs()` 取得的属性字典，再通过 `walkInherentAttrs` 访问操作固有属性。这也解释了为什么通用打印格式中放在 `<{...}>` 里的 `callee` 能被找到。遍历复合属性时会继续寻找 `SymbolRefAttr`。把 `ref.mlir` 的普通操作换成下面一行试试。

```mlir
"example.user"() {config = {targets = [@foo, @device::@kernel]}} : () -> ()
```

这里有两条引用。外面是按键存值的字典，`targets` 是数组。访问到一个符号引用后，回调返回 `skip()`，停止往这条属性的内部走。因此 `@device::@kernel` 作为一条完整路径交给解析器。若再把后缀 `@kernel` 单独拿到外表查找，就可能凭空多保留一个同名函数。

[walkSymbolUses](https://github.com/llvm/llvm-project/blob/main/mlir/lib/IR/SymbolTable.cpp#L561-L596) 负责决定哪些操作要交给属性扫描器。下面的伪代码展示边界，实际实现还处理遍历中断等细节。

```text
扫描一个操作：
  如果它可能建立未知符号表，报告无法分析
  收集操作自身属性中的引用
  如果它建立了符号表，到这里停止
  对每个区域中的每个块，继续检查块内操作
```

“检查表操作自身的属性”和“进入表的区域”是两件事。前者可以属于外层作用域，后者需要内层的表。`computeLiveness` 在工作列表中遇到表，会先递归计算其内部存活性，返回后仍走到直接父操作检查处，这样表自身携带的外层引用也有机会被处理。

### 同名函数实验

保存为 `shadow.mlir`。先猜哪一个 `@helper` 会被删除，再运行 `mlir-opt-23 shadow.mlir --symbol-dce`。

```mlir
module {
  func.func private @helper() { return }
  module @inner {
    func.func private @helper() { return }
    func.func @main() {
      func.call @helper() : () -> ()
      return
    }
  }
}
```

```dot
digraph shadow {
  node [shape=box]
  subgraph cluster_outer {
    label="外表"
    outer [label="@helper（删）" style=dashed]
    subgraph cluster_inner {
      label="@inner 的内表"
      color="#d97706"
      caller [label="@main 中的 call"]
      inner [label="@helper（留）"]
      caller -> inner [label="本表解析" color="#059669"]
    }
    caller -> outer [label="不能跨表绑定" style=dashed arrowhead=tee color="#dc7657"]
  }
}
```

内层 `@main` 的直接父操作是 `@inner`，因此查的是内表。若删掉内层定义，再去运行工具，直接调用的验证会报错。不能把这里的名字查找想成 C++ 逐级向外寻找同名变量。

### 没找到引用、无法收集、无法解析

```cpp
std::optional<SymbolTable::UseRange> uses = SymbolTable::getSymbolUses(op);
```

`std::optional` 能表达“有一个结果”与“连结果都不能给”。`UseRange` 是可遍历的使用记录集合。结合下一步查表，实际要区分四种状态。

| 观察结果 | 已知信息 | 控制流 |
| --- | --- | --- |
| 有结果，集合空 | 可靠地扫描过，没发现引用 | 处理下一项任务 |
| 有结果，集合非空 | 找到了引用 | 逐条解析 |
| `std::nullopt` | 无法可靠划定扫描范围 | 报错，Pass 失败，不清除 |
| 某一条 lookup 失败 | 已取得引用，没有解析出完整路径 | 跳过这一条，继续其他引用 |

用 `unknown.mlir` 重现第三种情况。

```mlir
module {
  func.func private @foo() { return }
  "unknown.container"() ({
  }) : () -> ()
}
```

```bash
mlir-opt-23 unknown.mlir --allow-unregistered-dialect --symbol-dce
```

诊断中有 `operation contains potentially unknown symbol table`。即使花括号里什么都没有，这个操作仍有一个区域。当前 [isPotentiallyUnknownSymbolTable](https://github.com/llvm/llvm-project/blob/main/mlir/lib/IR/SymbolTable.cpp#L17-L23) 检查 `getNumRegions() == 1 && !op->getDialect()`。工具不知道这对括号里是否要另起一张表。穿透可能把引用绑错，跳过可能漏掉依赖。允许解析未注册方言也无法补足这项语义。

再用一条零区域操作制造第四种情况。

```bash
sed 's/target = @foo/target = @missing/' ref.mlir |
  mlir-opt-23 --allow-unregistered-dialect --symbol-dce
```

此时工具保留 `example.user`，删除 `@foo`。这个未注册操作没有专用验证器要求 `@missing` 存在。`func.call` 等已注册操作有自己的合法性检查，未解析的调用可能在 Pass 运行前就被拒绝。不要把 lookup 失败自动解读为外部函数。

## 八、resolvedSymbols 为什么要返回整条路径

```cpp
resolvedSymbols.clear();
if (failed(symbolTable.lookupSymbolIn(parentOp, use.getSymbolRef(),
                                      resolvedSymbols)))
  continue;
```

`resolvedSymbols` 是一条引用独享的解析结果，复用同一块存储前先清空。对于 `@device::@kernels::@matmul`，按 [lookupSymbolInImpl](https://github.com/llvm/llvm-project/blob/main/mlir/lib/IR/SymbolTable.cpp#L387-L416) 逐步展开。

| 查找起点 | 当前段 | 已取得的定义 |
| --- | --- | --- |
| 外表 | device | device |
| device 的表 | kernels | device、kernels |
| kernels 的表 | matmul | device、kernels、matmul |

第一段从当前表内部查找，可以命中本表的私有定义。要继续走，前一段必须能提供符号表。跨入下一张表后，不能从外面用嵌套路径去访问里面的私有成员。若整条查询失败，调用方直接 `continue`，不会拿已经填好的前缀当成一次成功解析。

成功时循环标记路径上的**每一个**定义。假如只保护叶子，清除阶段一旦删掉父模块，里面的函数也跟着消失。反过来，保留模块并不会让它的所有子成员自动存活。只有进入这张表，才按内部各个成员的可见性和引用关系重新选择根。

试把下面的程序保存为 `library.mlir`。

```mlir
module {
  func.func @main() { return }
  module @library attributes {sym_visibility = "private"} {
    func.func @kernel() { return }
  }
}
```

`mlir-opt-23 library.mlir --symbol-dce` 只留下 `@main`。`@library` 自己没有从根可达，算法不会为了查找内部的公开函数而主动将它入栈。这里使用 LLVM 23 接受的 `attributes {sym_visibility = "private"}`。LLVM `main` 的测试中还能看到 `<sym_visibility = "private">`，本机 23.1.8 解析后者会在尖括号处报错。

## 九、完整手推一次跨表传播

把下面的 `full.mlir` 作为一次小测验。先遮住后面的表格，自己写下初始栈。尤其注意 `@matmul` 在哪一层工作列表中首次出现。

```mlir
module {
  func.func @main() {
    func.call @prepare() : () -> ()
    return
  }
  func.func private @prepare() { return }
  func.func private @deadA() {
    func.call @deadB() : () -> ()
    return
  }
  func.func private @deadB() {
    func.call @deadA() : () -> ()
    return
  }
  module @device {
    func.func nested @matmul() {
      func.call @helper() : () -> ()
      return
    }
    func.func private @helper() { return }
    func.func nested @unused_kernel() { return }
  }
  "example.launch"() {kernel = @device::@matmul} : () -> ()
}
```

```dot
digraph full {
  node [shape=box style=rounded]
  main [label="@main"]
  prep [label="@prepare"]
  main -> prep
  launch [label="example.launch" shape=ellipse]
  subgraph cluster_device {
    label="@device 的内部"
    color="#0284c7"
    mm [label="@matmul"]
    helper [label="@helper"]
    unused [label="@unused_kernel" style=dashed]
    mm -> helper
  }
  dev [label="@device"]
  launch -> dev [label="路径第 1 段"]
  launch -> mm [label="路径第 2 段"]
  da [label="@deadA" style=dashed]
  db [label="@deadB" style=dashed]
  da -> db -> da
}
```

**初始化。** 外层 Hidden 为真。`main` 和 `device` 公开，立即标活。`prepare` 和两个死函数都是私有候选。`launch` 是必须检查的普通操作。下表的栈顶仍在右侧。

| 处理完 | 外层栈 | 新标记 | 依据 |
| --- | --- | --- | --- |
| 初始扫描 | main、device、launch | main、device | 默认丢弃权限 |
| launch | main、device、matmul | matmul | 路径里的 device 已经标记 |
| matmul | main、device、helper | helper | 从 matmul 的直接父表 device 查找 |
| helper | main、device | 无 | 只有 return |
| device | main | 无 | 递归分析内表，三个成员都不需要强制成为新根 |
| main | prepare | prepare | 外表中的直接调用 |
| prepare | 空 | 无 | 传播结束 |

最值得停下来的是第三行。`@matmul` 此时在**外层栈**，但它所在的 IR 位置没有变。假如直接用本轮 `computeLiveness` 的参数 `symbolTableOp` 查 `@helper`，搜索就从外表开始了。使用 `op->getParentOp()` 还能解决这个跨层入栈的问题。

轮到 `device` 时，递归调用拿到新的空栈和同一个 `liveSymbols`。父层 Hidden 为真，传入的 Hidden 也为真。`matmul`、`helper` 已由外层任务发现，`unused_kernel` 既不强制保留也无人引用。这解释了为什么递归返回后不会把已经保留的成员忘掉。

```bash
mlir-opt-23 full.mlir --allow-unregistered-dialect --symbol-dce
```

```mlir
module {
  func.func @main() {
    call @prepare() : () -> ()
    return
  }
  func.func private @prepare() {
    return
  }
  module @device {
    func.func nested @matmul() {
      call @helper() : () -> ()
      return
    }
    func.func private @helper() {
      return
    }
  }
  "example.launch"() {kernel = @device::@matmul} : () -> ()
}
```

共删除三个符号。再做一次只改一行的实验，把 `kernel = @device::@matmul` 改为 `kernel = @device`。模块仍然保留，内部的 `matmul` 失去入口，`helper` 跟着消失。两次运行的差别正好是从第二段路径开始能到达的那部分定义。

## 十、清除阶段为什么可以直接 erase

`computeLiveness` 成功返回，所有递归层的工作列表才都处理完毕。若收集失败，`runOnOperation` 调用 `signalPassFailure()`，根本走不到这里。源码遍历分析对象下的各张表，在每张表的块里执行如下循环。

```cpp
for (Operation &op : llvm::make_early_inc_range(block)) {
  if (isa<SymbolOpInterface>(&op) && !liveSymbols.count(&op)) {
    op.erase();
    ++numDCE;
  }
}
```

`isa` 检查接口，`count` 对集合成员返回 0 或 1。`erase()` 移除并销毁操作，`numDCE` 记录执行删除的次数。这里无须重查可见性，所有强制保留的根和可达依赖都已标记。

把上例的 `@prepare` 移到文件第一行的模块开头。初始扫描遇到它时，`@main` 还没出栈。如果当场删掉所有未标记的操作，就会破坏后面才发现的调用。**工作列表清空之前，未标记只能说明尚未发现。** 这也是为什么完整传播与统一删除必须分开。

死环内部的调用用属性记录名字，不会像 SSA 操作数那样在被调函数的结果上挂一条使用记录。清除时可以先删 `deadA` 再删 `deadB`，等清除结束，两个调用点都消失了。这个推理不能直接套用到有 SSA 使用者的普通操作。

这里没有由模式匹配驱动的反复重写过程，无须通过 `PatternRewriter`（通知重写驱动器 IR 发生了哪些变化的工具）维护匹配任务。局部 `SymbolTableCollection` 在删除后也不再查表。自己写 Pass 时，若删完还要查名字，必须同步更新索引或让旧缓存失效。

## 十一、make_early_inc_range 如何让循环安全走到下一项

### 删完 B，谁还知道 C 在哪里

**迭代器**（Iterator）是记录容器中当前位置的对象。`*it` 取出当前位置的元素，叫解引用，`++it` 移到下一项。`end()` 是越过末尾的标记，不可解引用。普通范围 `for` 在这里大致展开为下面的形式。故意保留一个错误，先不要运行。

```cpp
auto it = block.begin();
auto last = block.end();
for (; it != last; ++it) {
  Operation &op = *it;
  if (shouldErase(op))
    op.erase();  // 如果删掉当前节点，循环尾部的 ++it 怎么办？
}
```

MLIR 的 [Block](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/Block.h) 用侵入式链表组织操作。所谓侵入式，指连接相邻节点需要的信息由节点自身携带。移除 B 后，A 和 C 可以重新相连，指向 B 的迭代器却不会自动改指 C。继续递增失效迭代器会导致未定义行为，偶然得到正确输出也不能说明代码安全。

```dot
digraph iter {
  node [shape=box]
  subgraph cluster_bad {
    label="普通循环，删除 B 之后"
    bad [label="it" shape=plaintext]
    gone [label="B 已销毁" style=dashed color="#dc7657"]
    bad -> gone [style=dashed color="#dc7657" label="失效"]
    a [label="A"]
    c [label="C"]
    d [label="D"]
    {rank=same a gone c d}
    a -> c -> d
  }
  subgraph cluster_safe {
    label="提前递增，删除 B 之前"
    op [label="当前引用 op" shape=plaintext]
    it [label="底层 it" shape=plaintext]
    aa [label="A"]
    bb [label="B"]
    cc [label="C"]
    dd [label="D"]
    {rank=same aa bb cc dd}
    aa -> bb -> cc -> dd
    op -> bb
    it -> cc [color="#059669"]
  }
}
```

先手写一次修复。循环头的第三项特意留空。

```cpp
for (auto it = block.begin(); it != block.end();) {
  Operation &op = *it;
  ++it;
  if (shouldErase(op))
    op.erase();
}
```

| 时刻 | 本轮 op | 底层 it | 链表 |
| --- | --- | --- | --- |
| 走到 B | 尚未绑定 | B | A → B → C → D |
| `Operation &op = *it` | B | B | A → B → C → D |
| `++it` | B | C | A → B → C → D |
| `op.erase()` | 已失效，不能再读 | C | A → C → D |
| 下一轮取得元素并前进 | C | D | A → C → D |

取元素和前进还可以合写成 `Operation &op = *it++;`。后置递增返回旧位置，解引用的是旧位置，语句结束时 `it` 已经前进。删除最后一个元素时，提前存下的刚好是 `end()`。

### LLVM 把递增藏在了解引用里

[STLExtras.h 中的 early_inc_iterator_impl](https://github.com/llvm/llvm-project/blob/main/llvm/include/llvm/ADT/STLExtras.h#L593-L655) 是迭代器适配器，即包装原迭代器、改变部分操作行为的对象。以下仅保留关键语义，省略继承、类型推导细节和断言。

```cpp
decltype(auto) operator*() {
  return *I++;
}

EarlyIncIterator &operator++() {
  return *this;
}
```

`I` 是底层迭代器。范围 `for` 仍然按原来的顺序调用外层迭代器的方法。变化发生在这些方法内部。

```mermaid
flowchart TB
  subgraph Normal["普通迭代器"]
    A["解引用取得 B"] --> B["循环体删除 B"]
    B --> C["尾部尝试从失效位置前进"]
  end
  subgraph Early["提前递增适配器"]
    D["解引用取得 B，底层已到 C"] --> E["循环体删除 B"]
    E --> F["尾部不再移动底层位置"]
    F --> G["下一轮从 C 开始"]
  end
```

若外层 `operator++` 再移动一次，就会跳过 C。启用相应检查的 LLVM 构建还用 `IsEarlyIncremented` 防止连续解引用两次，或没取当前元素就递增。用常规范围 `for` 正好满足“一次解引用、一次递增”的协议，随意把它交给可能多次读取同一位置的算法就不合适。

名字末尾的 `range` 指能提供 `begin()` 和 `end()` 的范围。`make_early_inc_range(block)` 包装这两个位置，没有拷贝整个块。对这里的链表，构造范围只需常数时间和额外空间。

### 用独立 C++ 程序验证相邻删除与尾部删除

保存为 `early.cpp`，仅依赖标准库。特意让 2、3 相邻，最后一个元素 6 也要删除。若底层位置多走一步，结果马上会暴露问题。

```cpp
#include <iostream>
#include <list>

int main() {
  std::list<int> data{1, 2, 3, 4, 5, 6};
  for (auto it = data.begin(); it != data.end();) {
    auto current = it++;
    std::cout << "current=" << *current << " next=";
    if (it == data.end())
      std::cout << "end";
    else
      std::cout << *it;
    if (*current % 2 == 0 || *current == 3) {
      data.erase(current);
      std::cout << " erased";
    }
    std::cout << '\n';
  }
  for (int x : data)
    std::cout << x << ' ';
  std::cout << '\n';
}
```

```bash
c++ -std=c++17 -Wall -Wextra early.cpp -o early
./early
```

```text
current=1 next=2
current=2 next=3 erased
current=3 next=4 erased
current=4 next=5 erased
current=5 next=6
current=6 next=end erased
1 5
```

**使用条件是删除当前项后，预存的下一位置和结束位置都仍然有效。** `std::list`、`std::map` 和这里的操作链表满足单独删除当前节点的要求。`std::vector` 在中间删除时，后续元素要前移，指向删除位置及其后的迭代器都会失效。`std::deque` 在中间删除也没有所需保证。即使在链表里，一次连带销毁已预存的下一节点也会出问题。

最后区分两个安全问题。存活性分析证明能删 B。提前递增保证删完 B 还能接着走。任何一项都不能替另一项提供保证。

## 十二、符号引用图、调用图和活跃变量分析

### 取得函数值就足以让定义存活

**调用图**（CallGraph）用边表达谁可能调用谁。符号引用还包括取得函数值、引用全局权重、指向设备入口等关系。保存为 `indirect.mlir`。

```mlir
module {
  func.func @main() {
    %fn = func.constant @callback : () -> ()
    func.call_indirect %fn() : () -> ()
    return
  }
  func.func private @callback() { return }
}
```

`func.constant` 把函数符号转换为一个函数类型的 SSA 值。`func.call_indirect` 通过这个值间接调用。运行 `mlir-opt-23 indirect.mlir --symbol-dce`，`@callback` 保留。再删掉间接调用那一行，单独执行 SymbolDCE，定义仍然保留。只要 `func.constant` 还在，扫描器就能读到它的引用，不必推断 `%fn` 将来流向哪个调用点。

```dot
digraph indirect {
  node [shape=box]
  value [label="func.constant"]
  callback [label="func.func @callback"]
  call [label="func.call_indirect"]
  value -> callback [label="符号引用 @callback"]
  value -> call [label="SSA 值 %fn" style=dashed]
}
```

这也解释了源码为什么无须先建一张完整的图。处理某个存活任务时，收集引用并查表，就得到了这个节点向外的边。这叫**按需遍历**。不可达函数体中的调用通常不需要为标记而逐条解析，但最终清除仍有遍历和销毁的成本。

### computeLiveness 里的 Live 指什么

经典活跃变量分析关心某个程序点之后，一条路径上是否还可能读到某个值。控制流图（CFG）用基本块作点，用可能的执行转移作边。在传统变量模型下，记 `Use` 为块内先于定义就读到的变量，`Def` 为块内定义，`Succ` 为可能的后继块。入口和出口的活跃集合满足

$$
LiveOut(B)=\bigcup_{S\in Succ(B)}LiveIn(S)
$$

$$
LiveIn(B)=Use(B)\cup(LiveOut(B)\setminus Def(B))
$$

比如 `x = a + b` 之后用 `x` 做最后一次乘法，乘法前可能还要给 `x` 留寄存器，乘法后就可以释放。信息从后继往前传。SymbolDCE 则从保留根沿引用向前走，给整个定义一个存活标记。它不会为函数里每一行计算一份可释放的寄存器列表。

### 被永假分支包住的引用算不算

保存为 `branch.mlir`。

```mlir
module {
  func.func @main() {
    %no = arith.constant false
    scf.if %no {
      func.call @helper() : () -> ()
    }
    return
  }
  func.func private @helper() { return }
}
```

```bash
mlir-opt-23 branch.mlir --symbol-dce
mlir-opt-23 branch.mlir --canonicalize --symbol-dce
mlir-opt-23 branch.mlir --symbol-dce --canonicalize
```

| 顺序 | 最终还有调用吗 | 最终还有 helper 定义吗 |
| --- | --- | --- |
| 只清理符号 | 有 | 有 |
| 先简化，再清理符号 | 无 | 无 |
| 先清理符号，再简化 | 无 | 有 |

`canonicalize` 运行规范化规则，把能证明永远不执行的分支化简掉。第三行中，引用消失时 SymbolDCE 已经执行完。再补一次符号清理即可。这是观察 Pass 顺序最直接的实验。

同理，两个公开函数即使函数体逐字相同，也可能需要各自的导出名字。SymbolDCE 不做函数合并，也不会推断全程序入口列表、擅自把公开函数改成私有。掌握完整外部使用信息后缩小可见性的变换叫内部化（Internalization），它能为后续清理提供更强的前提。

## 十三、如何估算真实开销

现成图上有 $V$ 个点、$E$ 条边，常规可达性搜索的时间为 $O(V+E)$。这里只把图当作理解工具，输入实际是一棵包含区域、属性和许多非符号操作的 IR。

以四个调用的实验为例，令 $N$ 为访问的操作数，$K$ 为引用数，$D$ 为操作嵌套的最大深度。若每条引用分别爬到符号表，遍历和定位作用域的粗略上界是 $O(N+KD)$。若同一作用域批量收集，假设每个操作被访问常数次，属性访问按常数加引用数计，这一部分可以按 $O(N+K)$ 理解。真正的名称解析还没开始。

| 成本 | 影响大小的因素 |
| --- | --- |
| 找根 | 已进入的符号表有多少直接成员 |
| 找内表、收集引用 | 操作、区域、块和复合属性的大小 |
| 建表与查找 | 各表首次建索引的成本，以及每条路径的段数 |
| 标记 | 首次插入、重复命中、入栈出栈 |
| 清除 | 遍历表和销毁整棵被删子树的成本 |

一个有一万条算术操作、只有一次调用的函数，引用图只多一条边，却可能要扫描一万条指令。缓存已经建立且哈希查询平均为常数时，长度为 $d$ 的路径仍约需 $O(d)$ 次工作。空间方面，除存活集合外，还有普通操作任务、递归调用栈、缓存索引、一次扫描返回的引用集合和路径缓冲。仅给符号计数无法描述整个 Pass 的峰值内存。

## 十四、在 Triton 里单独运行一次 SymbolDCE

Triton 用来编写设备计算内核。它的前端会生成 Triton IR（TTIR），其中 `tt.func` 和 `tt.call` 分别描述函数和调用。在本机 Triton 3.9.0 的 NVIDIA 后端，可以直接检查 `make_ttir` 的顺序。

```bash
~/.venvs/triton/bin/python - <<'PY'
import inspect
import triton
from triton.backends.nvidia.compiler import CUDABackend
print(triton.__version__)
print(inspect.getsource(CUDABackend.make_ttir))
PY
```

```mermaid
flowchart TD
  A["Inliner 内联调用"] --> B{"capability 整除 10 后小于 9？"}
  B -->|是| C["把张量描述符改写为指针形式"]
  B -->|否| D["Canonicalizer 简化表达式"]
  C --> D
  D --> E["Combine 组合计算"]
  E --> F["ReorderBroadcast 调整广播顺序"]
  F --> G["CSE 合并重复计算"]
  G --> H["SymbolDCE 清理失去引用的定义"]
  H --> I["Loop Unroll 展开循环"]
```

设调用点原先是 `%y = tt.call @square(%x) : (f32) -> f32`。内联后这里可以直接做乘法。内联器有时也会清掉没有使用者的函数，后续简化还可能让别的引用消失。为了单独验证符号清理，手写一份仍有旧定义的中间状态，保存为 `square.ttir`。`f32` 是 32 位浮点数，`!tt.ptr<f32>` 是指向这种数据的指针。`tt.store` 将结果写到指定地址。

```mlir
module {
  tt.func private @square(%x: f32) -> f32 {
    %y = arith.mulf %x, %x : f32
    tt.return %y : f32
  }
  tt.func public @kernel(%p: !tt.ptr<f32>, %x: f32) {
    %y = arith.mulf %x, %x : f32
    tt.store %p, %y : !tt.ptr<f32>
    tt.return
  }
}
```

保存下面的 `demo.py`，用 `~/.venvs/triton/bin/python demo.py` 运行。这里用 Triton 自带的内部 Python 绑定注册方言，系统的通用 `mlir-opt-23` 不需要认识 `tt.func`。绑定接口可能随版本变化。

```python
from triton._C.libtriton import ir, passes

ctx = ir.context()
ir.load_dialects(ctx)
mod = ir.parse_mlir_module("square.ttir", ctx)
pm = ir.pass_manager(ctx)
passes.common.add_symbol_dce(pm)
pm.run(mod, "only-symbol-dce")
print(mod)
```

输出中只剩公开的 `@kernel`，内部仍有 `arith.mulf` 和 `tt.store`。再把 **kernel 内**的乘法换回上面的 `tt.call`，运行同一脚本，`@square` 就保留下来。两个函数起初有相同乘法，这个事实对删除与否没有影响。实验只改写 TTIR，不启动 GPU，也没有测量内核运行时间。

## 十五、迁移到 NPU，哪些硬件对象适合做符号

考虑一台神经网络处理器（NPU）。主机运行时或设备上的 RISC-V 控制程序可能按名字启动内核。DMA（直接内存访问）引擎按配置搬运数据。下面用假想的 `npu` 方言讨论设计，代码仅作示意。

```text
npu.dma_config private @config0 { ... }
npu.dma_config private @config1 { ... }
npu.kernel public @score_add {
  npu.dma_start {config = @config0}
  npu.wait ...
}
```

```dot
digraph npu {
  node [shape=box]
  host [label="主机运行时 / RV64 控制程序"]
  kernel [label="@score_add"]
  start [label="dma_start"]
  cfg [label="@config0"]
  dead [label="@config1\n无存活引用" style=dashed]
  host -> kernel [style=dashed label="IR 外按名启动"]
  kernel -> start [label="包含"]
  start -> cfg [label="config 属性"]
}
```

若 `npu.kernel` 和配置定义实现了符号接口，`config` 采用符号引用属性，默认规则会保留入口和 `config0`，删除 `config1`。这里有三个设计检查点。

1. **谁知道入口？** 如果只有主机知道 `score_add`，把它做成可丢弃的私有定义会丢失入口。可以保留公开可见性，或在 IR 中保留一条注册操作对它的真实引用。
2. **配置是否真的能丢弃？** 静态权重、可按名复用的描述表适合考虑符号建模。若硬件按固定槽号读取某张表，且 IR 里没有表达这个依赖，仅凭没有符号引用就删除它会改变行为。需要显式表达使用关系或拒绝丢弃。
3. **这里是定义还是一次执行？** 启动 DMA、写内存映射寄存器（MMIO）、等待完成、触发 SCORE 或 TCORE 执行都可能产生可观察效果。哪怕没有 SSA 结果，删除也可能破坏同步。要用内存效果、事件或表示顺序依赖的令牌来表达这些约束。

读硬件 IR 时，可以分别画三张图。名字依赖决定要留下哪些定义，SSA 边记录计算结果交给谁，副作用和同步约束决定哪些执行行为必须发生、顺序能否改变。

## 十六、用断点把推理变成证据

本机 `mlir-opt-23 --version` 标明是优化构建。下面是有调试信息的 LLVM 构建可用的观察路线。没有调试符号时，可以先用命令行打印变换前后的 IR。

```bash
mlir-opt-23 full.mlir --allow-unregistered-dialect --symbol-dce \
  --mlir-print-ir-before=symbol-dce --mlir-print-ir-after=symbol-dce
```

| 顺序 | 断点或搜索关键词 | 建议记录 |
| --- | --- | --- |
| 1 | `SymbolDCE::runOnOperation` | 当前分析入口是外层还是内层模块 |
| 2 | `symbolTableIsHidden` 初始化 | 父操作是否存在，表自身的可见性 |
| 3 | `SymbolDCE::computeLiveness` | 当前表、局部栈与共享集合 |
| 4 | `isDiscardable` | 括号和接口各自的返回值 |
| 5 | `worklist.pop_back_val` | 下一个处理谁 |
| 6 | `symIsHidden` | 递归时传入的隐藏标记 |
| 7 | `SymbolTable::getSymbolUses` | 扫描入口是否为 main |
| 8 | `walkSymbolUses` | 到哪个操作停止下钻 |
| 9 | `walkSymbolRefs` | 在哪一项属性中找到 callee |
| 10 | `SymbolTableCollection::getSymbolTable` | 首次建表还是复用已有表 |
| 11 | `lookupSymbolInImpl` | 当前查哪张表，已解析几段 |
| 12 | `liveSymbols.insert` | 走回环的起点时，是否还入栈 |
| 13 | `op.erase()` | 被删定义和提前保存的下一位置 |

继续阅读时，建议先在 [SymbolTable.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/IR/SymbolTable.cpp) 里跟着 `@device::@matmul` 走一遍，再用 [SymbolInterfaces.td](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/SymbolInterfaces.td) 和 [test-symbol-dce.mlir](https://github.com/llvm/llvm-project/blob/main/mlir/test/Transforms/test-symbol-dce.mlir) 对照可见性。想比较跨函数优化，再读 [CallGraph.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Analysis/CallGraph.cpp) 和 [Inliner.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/Utils/Inliner.cpp)。

回到开头的三个函数。`@main` 留下，因为它有 IR 之外的潜在调用者。`@A`、`@B` 消失，因为通向它们的所有边都来自同一个不可达的环。再把调用藏进循环，答案依旧由同一条规则决定。**先确定必须保留的根，再从正确的符号表解析每条引用，直到没有新定义可标记。** 此时才轮到 `erase()`。
