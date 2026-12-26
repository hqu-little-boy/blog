---
author: hqu-little-boy
pubDatetime: 2026-12-26T03:40:00Z
title: 从四次提交读懂 Triton CombineBroadcastMulReduce：归约里只有一条加法，为什么还不能换成矩阵乘法？
featured: false
draft: false
tags:
  - Triton
  - MLIR
  - LLVM
  - C++
  - AI编译器
description: 从 2×2 矩阵手算到 TTIR 实验，沿返回值读懂 tt.reduce 的 Region 和 SSA，定位空生产者、额外广播与 DotOp::create 重载错误，再证明 i8 为什么能用 i32 累加后截断。
---

给你两个数 3 和 7，下面这段代码返回多少？

```mlir
^bb0(%a: f32, %b: f32):
  %s = arith.addf %a, %a : f32
  tt.reduce.return %s : f32
```

答案是 6。把第二个 `%a` 改成 `%b` 才是 10。两段代码都有两个参数，只有一条浮点加法，最后也都返回了加法的结果。假如编译器只数了加法指令，没看它读了谁，就可能把 6 优化成 10。

[上一篇 CombineDotAndAdd](/posts/triton-combine-dot-add-pass-lab/)里，我们面前已经有一个矩阵乘法 `tt.dot`，要判断能否把外面的加法搬进去。这次更早一步：**程序里根本没有 `tt.dot`。编译器凭什么写出第一条？**

沿着 `ttlr-lab` 的 B4 练习，打开 `lib/Transforms/Combine.cpp`。下面四个版本可以用同一份输入对照：

<div class="overflow-x-auto">

| 提交      | 对照实验                                                   |
| --------- | ---------------------------------------------------------- |
| `710912e` | 保留每个操作的名字，只改加法的一根输入线，还能融合吗？     |
| `de395be` | 直接对函数参数求和，为什么连“这是不是乘法”都可能问不出来？ |
| `8e40dbf` | 去掉两条插入维度的操作，矩阵还找得回来吗？                 |
| `2f1995e` | 乘积已经溢出了，把截断推迟到最后，结果会变吗？             |

</div>

## 先在纸上做一次广播

张量可以先理解为多维数组。每个维度的长度按顺序排成 **形状（shape）**，维度个数叫 **秩（rank）**，维度的编号叫 **轴（axis）**，从 0 开始。给两个矩阵：

```text
A = [1  2]      B = [5  6]
    [3  4]          [7  8]
```

要求乘积右上角的元素，拿 A 的第 0 行和 B 的第 1 列，对应位置相乘后求和：`1×6 + 2×8 = 22`。这叫两个向量的点积。把每一行和每一列都这样配对，就得到了矩阵乘法。

在 Triton 内核中，假设 `a` 和 `b` 是已经加载的矩阵块，可以用下面的写法表达这组索引关系。这是形状示意，不是完整内核；Python 前端对小整数、半精度的类型提升要另外看，后面的类型实验直接从中间代码开始。

```python
x = a[:, :, None]
y = b[None, :, :]
p = x * y
out = tl.sum(p, axis=1)
```

`:` 保留整条轴，`None` 在所在位置插入一条长度为 1 的轴。A 从 `[M,K]` 变为 `[M,K,1]`，B 从 `[K,N]` 变为 `[1,K,N]`。这里 M 是行数，N 是列数，K 是每个点积含有的乘积数。插轴没有复制元素。相乘时两边都要能按 `(i,k,j)` 取值，长度为 1 的维度就反复读下标 0。这种让同一个值在多个位置参与运算的规则叫 **广播（broadcast）**。

```graphviz
digraph product {
  graph [bgcolor="transparent", ranksep=0.4, nodesep=0.32]
  node [shape=box, style=rounded, margin="0.25,0.12", fontsize=13]
  a [label="A[i,k]   2×2"]
  b [label="B[k,j]   2×2"]
  x [label="A[i,k,0]   2×2×1"]
  y [label="B[0,k,j]   1×2×2"]
  l [label="沿 j 重复\n1, 2 不随列号变"]
  r [label="沿 i 重复\n6, 8 不随行号变"]
  p [label="固定 i=0, j=1\nP[0,:,1] = [6, 16]"]
  c [label="沿 k 求和\nC[0,1] = 22"]
  a -> x -> l -> p; b -> y -> r -> p; p -> c
}
```

要看清第三个维度，不妨每次固定一个 k。下面每一张小表的行是 i，列是 j。第一张取 A 的第一列与 B 的第一行，两两相乘；第二张换到下一列、下一行：

```text
P[:,0,:]        P[:,1,:]        C
[ 5   6]    +   [14  16]    =   [19  22]
[15  18]        [28  32]        [43  50]
```

把一条轴上的多个值按某个规则合成一个值，叫 **归约（reduce）**。此处用加法，消掉中间的 k，留下 i 和 j。写成公式就是：

```text
X[i,k,j] = A[i,k]           Y[i,k,j] = B[k,j]
P[i,k,j] = X[i,k,j] × Y[i,k,j]
C[i,j]   = Σ(k=0…K-1) P[i,k,j] = Σ(k=0…K-1) A[i,k] × B[k,j]
```

如果把最后一步换成最大值，右上角会得到 16。形状还是 `[2,2]`。所以形状能告诉我们**哪几个数聚到了一起**，却不能告诉我们**它们怎么合并**。

## 把代码交给编译器

MLIR 是构建编译器的基础设施。编译过程中用来表示程序的代码叫 IR（中间表示），下面是 Triton 的 TTIR。`tt` 和 `arith` 叫方言，分别定义 Triton 操作和通用算术操作。一条操作称为 Operation，简称 Op。把下面的完整函数保存成 `sum.mlir`，对应 `test/combine/b4.mlir` 的第一例，给中间值换了更好记的名字。

```mlir
tt.func @sum(%a: tensor<32x16xf32>, %b: tensor<16x32xf32>) -> tensor<32x32xf32> {
  %ax = tt.expand_dims %a {axis = 2 : i32} : tensor<32x16xf32> -> tensor<32x16x1xf32>
  %x = tt.broadcast %ax : tensor<32x16x1xf32> -> tensor<32x16x32xf32>
  %by = tt.expand_dims %b {axis = 0 : i32} : tensor<16x32xf32> -> tensor<1x16x32xf32>
  %y = tt.broadcast %by : tensor<1x16x32xf32> -> tensor<32x16x32xf32>
  %p = arith.mulf %x, %y : tensor<32x16x32xf32>
  %r = "tt.reduce"(%p) <{axis = 1 : i32}> ({
  ^bb0(%u: f32, %v: f32):
    %s = arith.addf %u, %v : f32
    tt.reduce.return %s : f32
  }) : (tensor<32x16x32xf32>) -> tensor<32x32xf32>
  tt.return %r : tensor<32x32xf32>
}
```

`@sum` 是函数名。`tensor<32x16xf32>` 是 32 行、16 列的 32 位浮点张量。`%p = arith.mulf %x, %y` 对同一位置的元素做乘法，`%x`、`%y` 是它读入的操作数（operand），`%p` 是结果（result）。每个 `%名字` 在自己的作用域中只定义一次，可以被引用多次。这种表示叫静态单赋值（SSA）。后面说“沿 SSA 往回走”，就是从一次引用找到它的定义。

在 `ttlr-lab` 中，使用项目指定的 LLVM/MLIR 开发包（SDK），先构建命令行工具。Pass 是编译器对程序执行的一轮分析或变换，`--lab-combine` 选择本地合并 Pass，`--verify-each` 要求每轮 Pass 后检查 IR 是否仍然合法。

```bash
SDK=$(realpath ../llvm-24-b010a18d)
cmake -S . -B build -G Ninja -DSDK="$SDK"
cmake --build build -j2
build/ttir-opt --verify-each --lab-combine sum.mlir
```

先不要急着读输出。请在输入中分别找到 `%r` 和 `%s` 的类型。前者是整张 `32×32` 的结果，后者只是一个 `f32`。这个尺度差异解释了为什么要进入 `tt.reduce` 内部。

## 710912e：一条 reduce 里藏着两层程序

`"tt.reduce"` 带引号，是 MLIR 的通用操作语法。`(%p)` 是外层输入，`<{axis = 1 : i32}>` 记录轴编号，`({ ... })` 中的大括号包住了一段嵌套程序。末尾冒号之后的 `(输入类型) -> 输出类型` 描述整条操作。`tt.reduce.return` 只交回**一次合并**的结果；最外面的 `tt.return` 才把整张矩阵交给函数调用者。

### 为什么 getCombineOp() 拿不到 AddFOp？

先去 `include/triton/Dialect/Triton/IR/TritonOps.td` 搜 `TT_ReduceOp`。`.td` 是 TableGen 的输入文件。MLIR 用它声明操作结构，再生成 C++ 类和访问函数，这套声明机制叫 ODS（Operation Definition Specification）。摘出三个字段：

```tablegen
let arguments = (ins Variadic<TT_Tensor>:$srcs, I32Attr:$axis);
let results = (outs Variadic<TT_Type>:$result);
let regions = (region SizedRegion<1>:$combineOp);
```

`$` 后面是字段名。`Variadic` 表示数量可变，`SizedRegion<1>` 表示这片区域恰好有一个块。**Region（区域）** 是一组 Block（块），每个块有自己的参数和一串按顺序排列的操作。`^bb0` 是块标签，括号里是块参数。块末尾决定如何结束这个块的操作叫 Terminator（终结操作）。

```mermaid
flowchart TD
  R["tt.reduce · 外层操作"] --> P["输入 %p · 32×16×32"]
  R --> G["Region · combineOp"]
  R --> O["结果 %r · 32×32"]
  G --> B["Block · ^bb0"]
  B --> A["块参数 %u、%v"]
  B --> F["操作 0 · arith.addf"]
  B --> T["操作 1 · tt.reduce.return"]
```

图中的线表示归属，不是数据流。`getCombineOp()` 的名字来自 `$combineOp`，返回的是 `Region &`，不是里面那条加法。以下 C++ 片段放在 `using namespace mlir;` 的上下文中，`op` 是 `triton::ReduceOp`，假设已通过验证器（verifier，即检查操作结构和类型是否合法的代码）。

```cpp
Region &region = op.getCombineOp();    // 也可用 op->getRegion(0)
Block &block = region.front();         // ^bb0
Operation &first = block.front();      // arith.addf
Operation *end = block.getTerminator(); // tt.reduce.return
BlockArgument u = block.getArgument(0);
BlockArgument v = block.getArgument(1);
```

`&` 在变量声明中表示引用，`*` 在这里声明指针。`op.getAxis()` 用具体操作的访问器取整数 1，`op.getAxisAttr()` 取保存这个整数的属性对象。`op->` 则访问底层通用的 `Operation`，例如 `op->getOperand(0)` 和 `op.getSrcs()[0]` 都能取到 `%p`。两个 `front()` 取出的东西不同，原因跟下一行一样。

### hasSingleElement 到底在数什么？

```cpp
if (!llvm::hasSingleElement(block.without_terminator()))
  return false;
```

把 `Range` 理解为能从头迭代到尾的一段元素。试着写出 `for (Block &b : region)` 和 `for (Operation &inner : block)`，冒号左边就告诉了我们元素是什么。对同一段输入：

<div class="overflow-x-auto">

| 传入的范围                   | 每次迭代取到  | 数量 | `hasSingleElement` |
| ---------------------------- | ------------- | ---: | ------------------ |
| `op->getRegions()`           | Region        |    1 | true               |
| `region`                     | Block         |    1 | true               |
| `block`                      | Operation     |    2 | false              |
| `block.getArguments()`       | BlockArgument |    2 | false              |
| `block.without_terminator()` | Operation     |    1 | true               |
| `end->getOperands()`         | Value         |    1 | true               |

</div>

`without_terminator()` 只是给出不含末尾操作的遍历范围，没有把返回指令从 IR 里删掉。下面是 `hasSingleElement` 的等价思路：

```cpp
auto it = std::begin(range);
auto last = std::end(range);
return it != last && ++it == last;
```

先排除空范围。`&&` 左边为假，右边就不执行，避免在空范围上向前走。若有第一个元素，只再走一步，看是否已经到尾。它不要求容器实现 `size()`，也不用为了区分 1 和 100 而数完 100 个。这里 `SizedRegion<1>` 已约束块数，源码直接取 `front()`；分析任意未知区域时，不能把这个前提也带过去。

### 找到加法有四种办法，哪一种能回答开头的问题？

```cpp
// 1. 看第一条；此处 block 非空。
auto firstAdd = dyn_cast<arith::AddFOp>(&block.front());

// 2. 打印直属操作；想看返回指令就直接遍历 block。
for (Operation &inner : block.without_terminator())
  inner.dump();

// 3. 只看直属的浮点加法；walk 还能递归进入嵌套区域。
for (auto add : block.getOps<arith::AddFOp>())
  add.dump();
region.walk([](arith::AddFOp add) { add.dump(); });

// 4. 问返回的到底是哪一个值。
auto ret = cast<triton::ReduceReturnOp>(block.getTerminator());
Value returned = ret->getOperand(0);
auto add = returned.getDefiningOp<arith::AddFOp>();
```

`dump()` 用于调试打印。`cast<T>` 表示调用者确信类型是 T；`dyn_cast<T>` 用来试探，类型不对就返回空。前三种适合摸清块里有什么。第四种从 `%s` 开始，找的是实际生产返回值的操作。即使找到了，还要看两根输入线。

```graphviz
digraph arguments {
  graph [bgcolor="transparent", nodesep=0.28, ranksep=0.4]
  node [shape=box, style=rounded, fontsize=13, margin="0.2,0.1"]
  subgraph cluster_sum {
    label="返回 10"
    u [label="%u = 3"]; v [label="%v = 7"]
    a [label="addf"]; r [label="return %s"]
    u -> a; v -> a; a -> r
  }
  subgraph cluster_double {
    label="返回 6"
    x [label="%u = 3"]; y [label="%v = 7"]
    {rank=same; x; y}
    b [label="addf"]; t [label="return %s"]
    x -> b; x -> b; b -> t
  }
}
```

现在箭头表示数据流。在右图，`%v` 根本没有使用者。下面是第一版的完整判断，注意它沿着图从下往上读。

```cpp
static bool isAddReduction(triton::ReduceOp op) {
  if (op->getNumOperands() != 1 || op->getNumResults() != 1)
    return false;

  Block &block = op.getCombineOp().front();

  if (!llvm::hasSingleElement(block.without_terminator()))
    return false;

  auto ret = cast<triton::ReduceReturnOp>(block.getTerminator());

  Operation *combineOp = ret->getOperand(0).getDefiningOp();

  if (!isa_and_nonnull<arith::AddFOp, arith::AddIOp>(combineOp))
    return false;

  if (combineOp->getBlock() != &block)
    return false;

  Value lhs = block.getArgument(0);
  Value rhs = block.getArgument(1);

  Value x = combineOp->getOperand(0);
  Value y = combineOp->getOperand(1);

  return (x == lhs && y == rhs) || (x == rhs && y == lhs);
}
```

`isa_and_nonnull<A,B>` 要求指针非空，并且操作属于 A、B 中至少一种。`arith.addf` 是浮点加，`arith.addi` 是整数加。`getBlock() != &block` 排除返回外部定义的操作结果。最后的 `==` 比较 SSA 值的身份，不比较运行时数字。即使这一次恰巧 `%u` 和 `%v` 都是 3，也不能拿两次 `%u` 代替两个不同参数。

<div class="overflow-x-auto">

| 改动归约体                       | 在哪一步被认出                         |
| -------------------------------- | -------------------------------------- |
| `return u + v` 或 `return v + u` | 两种参数对应关系均接受                 |
| `return u + u`                   | 第二根输入线不对                       |
| 做了 `u + v` 却 `return u`       | 返回的是块参数，没有生产操作           |
| `return u + c`，c 来自外部       | 加法在块内，但 c 不是另一个块参数      |
| `return (u + v)²`                | 不止一条计算，且返回值的生产者是乘法   |
| `return u² + v`                  | 最后一条虽是加法，输入却是乘法结果和 v |

</div>

这些是对**给定块**调用判断函数的结果。完整 Pass 可能先简化块。比如另外写一条无人使用的纯乘法，仍返回 `u + v`，语义不变，原样交给这个函数却会被拒绝。因此“恰好一条计算且是加法”既不能独自证明求和，也不是表达求和必须满足的条件。实现选择了容易检查的一小类写法。误拒通常只少做一次优化，误收却可能改掉结果。

### 换成 Matcher，或者直接读上游的辅助函数

Matcher 是描述“希望看到什么表达式”的匹配器。保留上面的块结构检查，只把浮点返回表达式写成 `mlir/IR/Matchers.h` 的形式：

```cpp
using mlir::matchers::m_Val;
auto matches = [&](Value a, Value b) {
  return matchPattern(returned, m_Op<arith::AddFOp>(m_Val(a), m_Val(b)));
};
return matches(u, v) || matches(v, u);
```

`[&]` 让这个局部函数按引用访问外面的 `returned`。`m_Op` 约束生产者，`m_Val` 要求某个参数就是指定的值。注意 `m_Val` 在 `mlir::matchers` 里。要同时接受整数加，还得给 `AddIOp` 写同等判断并检查溢出标志；此时源码里的多类型 `isa_and_nonnull` 更短。

也可以直接读 `lib/Dialect/Triton/IR/Ops.cpp` 的 `ReduceOp::getSingleCombiner()`。它从终结操作取回生产者，要求两个输入、一个结果，核对参数映射。反序映射还要求 `OpTrait::IsCommutative`。Trait 是操作声明自己满足的性质，Commutative 指交换两个操作数不改变该运算的含义。乘法和按位与也能交换，所以还要判断返回的操作是不是加法。这里的 **Single 指可提取一个直接合并两个参数的操作**；读一遍函数就会发现，它没有数 `without_terminator()` 里的指令。拿它替换本地函数时，别把两者的接受范围当成完全相同。

## 同一条 tt.reduce 还能写出什么？

没有一个叫作“归约种类”的固定枚举。轴决定合并哪些位置，区域决定两份状态如何合成一份，输入个数决定每份状态有几个分量。可以分别改变它们。

### 换一条指令，或者换一条轴

先固定 `tt.reduce.return %s`，只替换 `%s` 的定义，整数例需要把输入、块参数和结果元素类型一起改成整数。

<div class="overflow-x-auto">

| 每次合并                  | 典型操作                                | 对应 C++ 类型               |
| ------------------------- | --------------------------------------- | --------------------------- |
| 浮点和、整数和            | `arith.addf`、`arith.addi`              | `AddFOp`、`AddIOp`          |
| 浮点积、整数积            | `arith.mulf`、`arith.muli`              | `MulFOp`、`MulIOp`          |
| 浮点最大、最小            | `arith.maximumf`、`arith.minimumf`      | `MaximumFOp`、`MinimumFOp`  |
| 忽略单侧 NaN 的最大、最小 | `arith.maxnumf`、`arith.minnumf`        | `MaxNumFOp`、`MinNumFOp`    |
| 有符号/无符号最大         | `arith.maxsi`、`arith.maxui`            | `MaxSIOp`、`MaxUIOp`        |
| 有符号/无符号最小         | `arith.minsi`、`arith.minui`            | `MinSIOp`、`MinUIOp`        |
| 按位与、或、异或          | `arith.andi`、`arith.ori`、`arith.xori` | `AndIOp`、`OrIOp`、`XOrIOp` |

</div>

NaN 是浮点数中表示“非数”的特殊值。`maximumf` 遇到 NaN 传播 NaN，`maxnumf` 在只有一边是 NaN 时选另一边。笼统地说“都是 max”会丢掉这层区别。同理，归约体内部的 `mulf` 是把一串数连乘；要认矩阵乘法，`mulf` 得在外面产生那串数，里面做 `addf`。

再把输入换成 `[32,16,64]`，三个长度刻意不同。消掉轴 0 得 `[16,64]`，消掉轴 1 得 `[32,64]`，消掉轴 2 得 `[32,16]`。如果只有一条轴呢？

```mlir
%r = "tt.reduce"(%x) <{axis = 0 : i32}> ({
^bb0(%u: f32, %v: f32):
  %s = arith.addf %u, %v : f32
  tt.reduce.return %s : f32
}) : (tensor<128xf32>) -> f32
```

结果是标量 `f32`。通用分析可以用 `getElementTypeOrSelf(op->getResult(0).getType())`，张量取元素类型，标量就返回自身。B4 后面能直接 `cast<RankedTensorType>`，是因为已经确认输入秩为 3，消掉一条轴后还有两条。`RankedTensorType` 表示已知维度个数的张量类型。

### 两个输入，为什么会有四个块参数？

求最大值所在的位置叫 ArgMax。给 `[3,7,2,7]`，除了最大值 7，还希望同分时取较小下标 1。单独归约数值会丢掉位置。把每份状态改成 `(值, 下标)`，每次比较两份状态，然后用**同一个条件**选回两个分量。下面只讨论有限浮点数，下标为非负 i32。

```mlir
%max, %idx = "tt.reduce"(%values, %indices) <{axis = 1 : i32}> ({
^bb0(%v0: f32, %i0: i32, %v1: f32, %i1: i32):
  %gt = arith.cmpf ogt, %v0, %v1 : f32
  %eq = arith.cmpf oeq, %v0, %v1 : f32
  %lt = arith.cmpi slt, %i0, %i1 : i32
  %tie = arith.andi %eq, %lt : i1
  %left = arith.ori %gt, %tie : i1
  %v = arith.select %left, %v0, %v1 : f32
  %i = arith.select %left, %i0, %i1 : i32
  tt.reduce.return %v, %i : f32, i32
}) : (tensor<32x16xf32>, tensor<32x16xi32>) -> (tensor<32xf32>, tensor<32xi32>)
```

`ogt`、`oeq` 是有序浮点大于、等于比较，`slt` 是有符号整数小于。比较产生一位布尔值 `i1`。`select` 条件为真选前者，否则选后者。手算 `(7,1)` 对 `(7,3)`：`gt=false`、`eq=true`、`lt=true`，所以选左边。若值选左边而下标另算一次最大值，很容易把不同位置拼成一对。

```mermaid
flowchart TD
  A["左状态 · 参数 0,1 · (7,1)"] --> C{"值更大，或相等且下标更小？"}
  B["右状态 · 参数 2,3 · (7,3)"] --> C
  C -->|是| L["同时取 v0 与 i0"]
  C -->|否| R["同时取 v1 与 i1"]
  L --> T["tt.reduce.return · 两个操作数"]
  R --> T
```

回到 `Ops.cpp`，沿 `ReduceOp::verify()` 和 `verifyRegions()` 找共享的检查逻辑。对 n 个输入，外层有 n 个结果，块有 2n 个参数，终结操作有 n 个操作数。前一半是左状态，后一半是右状态，不是把每个分量的左右值交错放置：

```cpp
unsigned n = op->getNumOperands();
for (unsigned i = 0; i < n; ++i) {
  Value left = block.getArgument(i);
  Value right = block.getArgument(i + n);
  llvm::errs() << i << ": " << left.getType() << " / " << right.getType() << "\n";
}
```

这段例子会给出 `0: f32 / f32` 和 `1: i32 / i32`。B4 入口先拒绝多输入、多输出，否则就连 `getArgument(1)` 都读错角色了。

### 自定义合并：为什么在线 Softmax 里也能找到 addf？

Softmax 要把一组指数除以它们的总和。为了防止直接求指数过大，可先减去这组数的最大值。在线算法不保存全部历史值，只维护每段的最大值 `m` 和修正后的指数和 `l = Σ exp(x - m)`。两段各自用了不同的基准，不能直接相加。先取共同的 `m = max(m1,m2)`，再利用 `exp(x-m) = exp(x-m1) × exp(m1-m)` 改写第一段，第二段同理。合并体可以写成：

```mlir
^bb0(%m1: f32, %l1: f32, %m2: f32, %l2: f32):
  %m = arith.maximumf %m1, %m2 : f32
  %d1 = arith.subf %m1, %m : f32
  %d2 = arith.subf %m2, %m : f32
  %e1 = math.exp %d1 : f32
  %e2 = math.exp %d2 : f32
  %s1 = arith.mulf %l1, %e1 : f32
  %s2 = arith.mulf %l2, %e2 : f32
  %l = arith.addf %s1, %s2 : f32
  tt.reduce.return %m, %l : f32, f32
```

单元素段 `[2]`、`[3]` 的状态分别是 `(2,1)`、`(3,1)`。合并后是 `(3, exp(-1)+1)`，而不是 `(3,2)`。最后确实有一条 `addf`，但它加的是重新缩放过的部分和。示例忽略空段、无穷和 NaN；并行归约还要考虑不同分组（结合性）和可能的次序交换（交换性）。能把一个函数写进区域，不代表它在任意并行顺序下都给出相同结果。

## de395be：沿着 SSA 走到尽头

现在离开内部区域，看外层 `%p`。重写规则叫 Pattern，它先匹配条件，再改变 IR。`OpRewritePattern<triton::ReduceOp>` 指定从 `tt.reduce` 开始尝试，因而进入 `matchAndRewrite` 时，`op` 已经是一个 `ReduceOp`。`failure()` 表示这条规则不适用，正常情况下不等于整个 Pass 失败。

```cpp
if (!isAddReduction(op))
  return failure();
if (op.getAxis() != 1)
  return failure();
auto src = op.getOperand(0);
auto srcRankedTensor = dyn_cast_or_null<RankedTensorType>(src.getType());
if (!srcRankedTensor || srcRankedTensor.getRank() != 3)
  return failure();
```

先检查 `!`。若草稿写成 `if (isAddReduction(op)) return failure();`，编译器不会报错，但正确的求和全被提前放走了。第一份提交里这个方向已经正确。真正留下的问题在下一步：

```cpp
auto mul = src.getDefiningOp();
auto isMul = isa<arith::MulFOp, arith::MulIOp>(mul);
```

试试这份 `arg.mlir`。保留 rank、轴和归约算法，只把乘积改成由函数调用者提供：

```mlir
tt.func @small_f32(%p: tensor<4x16x8xf32>) -> tensor<4x8xf32> {
  %r = "tt.reduce"(%p) <{axis = 1 : i32}> ({
  ^bb0(%u: f32, %v: f32):
    %s = arith.addf %u, %v : f32
    tt.reduce.return %s : f32
  }) : (tensor<4x16x8xf32>) -> tensor<4x8xf32>
  tt.return %r : tensor<4x8xf32>
}
```

这时 `%p` 的类型仍然正确，来源却变了。MLIR 的 `Value` 可能是操作结果 `OpResult`，也可能是块参数 `BlockArgument`。函数的输入是入口块的参数，与归约里的 `%u`、`%v` 一样，没有一条定义它的操作。`getDefiningOp()` 合法地返回空指针。想问参数来自哪个块，用 `getOwner()`；想问它排第几，用 `getArgNumber()`。哪怕打印名叫 `%arg3`，在当前块里也可能是第 0 个，不能从名字推断编号。更不能沿 `%u.getDefiningOp()` 找到外部张量，如何把张量元素送入合并体是 `tt.reduce` 的语义。

第一版把空指针交给要求非空的 `isa`，我这里在 `--lab-combine arg.mlir` 上得到 `Segmentation fault`，shell 退出状态为 139。开启断言的环境也可能先报断言失败。第二版只加两行：

```diff
 auto mul = src.getDefiningOp();
+if (!mul || mul->getNumOperands() != 2)
+  return failure();
 auto isMul = isa<arith::MulFOp, arith::MulIOp>(mul);
```

`||` 左边为真就不再解引用空指针。第二版到第四版都正常退出并保留归约。对已验证的 `mulf` 和 `muli`，二元结构已有保证，真正不可省的是安全处理“没有生产者”。若允许两个候选类型，可以像检查返回值时那样用 `isa_and_nonnull`；若已知要浮点乘法，用 `src.getDefiningOp<arith::MulFOp>()` 一步完成查找和类型筛选，找不到就返回空句柄。第四版正是按类型分支这样写的。

## 8e40dbf：插入了哪条轴，不等于广播了哪条轴

在 `sum.mlir` 里，顺着 `%p` 的两个操作数找到 `tt.broadcast`。第一版写法和下面的简写分别展示两侧的查找方式：

```cpp
auto lhs = dyn_cast_or_null<triton::BroadcastOp>(
    mul->getOperand(0).getDefiningOp());
auto rhs = mul->getOperand(1).getDefiningOp<triton::BroadcastOp>();
if (!lhs || !rhs)
  return failure();
```

`expand_dims` 明写了 `axis`，`broadcast` 没写。从哪儿找？去 `Ops.cpp` 读 `BroadcastOp::verify()`：源和结果的秩要相等；如果源维度不为 1，它就必须与目标维度相等。所以对经过验证的静态形状，逐项比较就够了。

```cpp
static SmallVector<unsigned> getBroadcastAxes(triton::BroadcastOp op) {
  auto srcShape = op.getSrc().getType().getShape();
  auto dstShape = op.getType().getShape();

  SmallVector<unsigned> axes;

  for (unsigned i = 0; i < srcShape.size(); ++i) {
    if (srcShape[i] != dstShape[i])
      axes.push_back(i);
  }

  return axes;
}
```

`SmallVector<unsigned>` 收集无符号轴编号，少量元素可直接存在容器自身的空间里。以 `1×16×1 → 32×16×64` 为例，循环三次分别看到 `(0,1,32)`、`(1,16,16)`、`(2,1,64)`，得到 `{0,2}`。喜欢把索引和数值一起读，也可以使用 LLVM 的同步枚举：

```cpp
for (auto [axis, srcDim, dstDim] : llvm::enumerate(srcShape, dstShape))
  if (srcDim != dstDim)
    axes.push_back(axis);
```

对原本 `[1,16]` 的张量，固定在轴 2 插入 1，得到 `[1,16,1]`。再看三种操作：

<div class="overflow-x-auto">

| 广播目标     | 插入轴 | 实际发生变化的轴 |
| ------------ | -----: | ---------------- |
| `[1,16,64]`  |      2 | `{2}`            |
| `[32,16,64]` |      2 | `{0,2}`          |
| `[32,16,1]`  |      2 | `{0}`            |

</div>

所以“源维度是 1”“轴 2 发生了变化”“只有轴 2 发生变化”是三个不同的问题。最后一种才是 B4 所需的约束。可以写成 `llvm::hasSingleElement(axes) && axes.front() == 2`。这一次 Element 又变了，是 `unsigned`。

### 一个会差 16 倍的反例

`b4.mlir` 的 `extra_broadcast` 保留了两条完全正确的 `expand_dims`，却在 K 上也发生了广播：

```text
左：[32,1] → [32,1,1] → [32,16,32]    变化轴 {1,2}
右：[1,32] → [1,1,32] → [32,16,32]    变化轴 {0,1}
```

若某一对元素是 3 和 7，沿 K 求和会加 16 次 21，得到 336。若直接拿最初两个矩阵做点积，公共维度只有 1，答案是 21。只检查“左边有没有广播轴 2，右边有没有广播轴 0”就会漏掉这个错误。源码先检查两个向量长度都为 1，再读 `[0]`，同时也避免在空向量上越界。

在对照的 Triton `edc9cda7e3` 中，`lib/Dialect/Triton/Transforms/Combine.cpp` 的 `isBroadcastAlongAxis` 没有收集向量，而是写了：

```cpp
if ((srcShape[i] != dstShape[i]) != (i == axis))
  return false;
```

把两边分别命名为 `changed` 和 `expected`，就成了 `if (changed != expected)`。指定轴没变，拒绝；其他轴变了，也拒绝。两种写法都要求实际发生扩展，因此 M 或 N 为 1 时，有一侧没有变化轴，仍然可能漏掉数学上成立的点积。

### 把形状证明用到底

前两版还要追到两个 `ExpandDimsOp`，检查轴分别为 2、0，再用 `getSrc()` 取回二维输入。试着把 `sum.mlir` 的参数直接改成 `%ax: tensor<32x16x1xf32>` 和 `%by: tensor<1x16x32xf32>`，删除两行 `tt.expand_dims`。这就是 `b4.mlir` 的第二例。此处两个参数没有生产者，`dyn_cast_or_null` 安全地拒绝了它们。程序没崩，但点积也没出现。

既然已经证明左边只扩展末轴、右边只扩展首轴，广播源的形状就只能是 `[M,K,1]` 和 `[1,K,N]`。要恢复矩阵，只需去掉那两个长度为 1 的维度。第三版改成：

```cpp
Value a = triton::ReshapeOp::create(
    rewriter, op.getLoc(), lhsSrc.getType().getShape().drop_back(), lhsSrc);
Value b = triton::ReshapeOp::create(
    rewriter, op.getLoc(), rhsSrc.getType().getShape().drop_front(), rhsSrc);
```

`getShape()` 给出 `ArrayRef<int64_t>`，即只引用一段已有整数的视图。`drop_back()` 返回不含末项的视图，`drop_front()` 返回不含首项的视图；这两个 C++ 调用不会搬动张量。`tt.reshape` 才是在 IR 中按新形状解释元素的操作。`[M,K,1]` 的 `(i,k,0)` 展平后编号是 `(i×K+k)×1+0`，与 `[M,K]` 的 `i×K+k` 相同。右侧的 `(0,k,j)` 也保留 `k×N+j`。这里既没转置，也没丢元素。

第一版对**第一例**的实测输出如下，直接复用二维参数：

```mlir
  tt.func @test_combine_broadcast_mul_reduce(%arg0: tensor<32x16xf32>, %arg1: tensor<16x32xf32>) -> tensor<32x32xf32> {
    %cst = arith.constant dense<0.000000e+00> : tensor<32x32xf32>
    %0 = tt.dot %arg0, %arg1, %cst : tensor<32x16xf32> * tensor<16x32xf32> -> tensor<32x32xf32>
    tt.return %0 : tensor<32x32xf32>
  }
```

第四版对**前两例**的输出如下，留意第一例的两条 `expand_dims`：

```mlir
  tt.func @test_combine_broadcast_mul_reduce(%arg0: tensor<32x16xf32>, %arg1: tensor<16x32xf32>) -> tensor<32x32xf32> {
    %cst = arith.constant dense<0.000000e+00> : tensor<32x32xf32>
    %0 = tt.expand_dims %arg0 {axis = 2 : i32} : tensor<32x16xf32> -> tensor<32x16x1xf32>
    %1 = tt.expand_dims %arg1 {axis = 0 : i32} : tensor<16x32xf32> -> tensor<1x16x32xf32>
    %2 = tt.reshape %0 : tensor<32x16x1xf32> -> tensor<32x16xf32>
    %3 = tt.reshape %1 : tensor<1x16x32xf32> -> tensor<16x32xf32>
    %4 = tt.dot %2, %3, %cst : tensor<32x16xf32> * tensor<16x32xf32> -> tensor<32x32xf32>
    tt.return %4 : tensor<32x32xf32>
  }
  tt.func @test_combine_broadcast_mul_reduce_reshape(%arg0: tensor<32x16x1xf32>, %arg1: tensor<1x16x32xf32>) -> tensor<32x32xf32> {
    %cst = arith.constant dense<0.000000e+00> : tensor<32x32xf32>
    %0 = tt.reshape %arg0 : tensor<32x16x1xf32> -> tensor<32x16xf32>
    %1 = tt.reshape %arg1 : tensor<1x16x32xf32> -> tensor<16x32xf32>
    %2 = tt.dot %0, %1, %cst : tensor<32x16xf32> * tensor<16x32xf32> -> tensor<32x32xf32>
    tt.return %2 : tensor<32x32xf32>
  }
```

新实现对两种来源统一创建 `reshape`。第一例现在反而多了几条形状操作。不能把“有机会抵消”写成“这个 Pass 已经抵消”，也不能从 TTIR 出现过三维张量推断 GPU 一定分配了对应大小的显存。

## 编译器列了十几个 DotOp::create，先看哪一个？

现在有了两个二维输入 `a`、`b`。下面是写规则时很自然的一次错误尝试，不是历史提交里的成品。我用 Clang 23 对这行做了单独的语法检查：

```cpp
triton::DotOp::create(r, op.getLoc(), op.getResult().getType(), a, b);
```

```text
error: no matching function for call to 'create'
... no known conversion from 'PatternRewriter' to '::mlir::ImplicitLocOpBuilder &' for 1st argument
... no known conversion from 'type_range' (aka 'ValueTypeRange<ResultRange>') to '::mlir::Value' for 3rd argument
... requires at least 6 arguments, but 5 were provided
```

这几行来自不同候选函数。别照着第一条把 `r` 强转成别的类型。Builder 是负责在指定位置创建操作的对象，`PatternRewriter` 是会把改动通知给重写驱动的构造器。它可以当 `OpBuilder &` 用。`Location` 是诊断所关联的源码位置，不是新操作插入到哪个块的意思。我们已经提供了 `op.getLoc()`，可以先划掉所有自带位置的 `ImplicitLocOpBuilder` 候选。

### 用三份文件回答三个问题

```bash
rg -A35 'def TT_DotOp\s*:' include/triton/Dialect/Triton/IR/TritonOps.td
rg 'static DotOp create\(' build -g 'Ops.h.inc' | grep 'OpBuilder &builder, .*Location'
rg 'DotOp::(create|build)\(' build -g 'Ops.cpp.inc'
```

1. `.td` 解释**为什么要这些参数**。`tt.dot` 做 `D = A × B + C`。`$a`、`$b`、`$c` 是三个操作数，`$d` 是结果，`$inputPrecision` 和 `$maxNumImpreciseAcc` 是控制精度的属性。C 是参与累加的初值，不能像带默认值的属性一样省略。
2. 生成的 `Ops.h.inc` 告诉我们**本版本有哪些可调用签名**。搜不到就先检查生成步骤有没有完成。下面摘出实际签名，省略命名空间。
3. `Ops.cpp.inc` 解释**参数如何放入操作**。跟进 `create` 调用的构造逻辑，看 `build` 如何填充 `OperationState`（正在构造的操作的类型、操作数和属性等信息）。不要手改生成文件，下次生成会覆盖它。

```cpp
static DotOp create(OpBuilder &builder, Location location,
                    Type d, Value a, Value b, Value c,
                    InputPrecision inputPrecision = InputPrecision::IEEE,
                    uint32_t maxNumImpreciseAcc = 0);
```

对照错误调用，显式指定结果类型的形式至少要 6 个实参。第三个位置需要一个 `Type`，而 `ReduceOp` 的 ODS 写的是 `Variadic<TT_Type>:$result`。即使这次只返回一个，生成的 `op.getResult()` 依然是一组结果，`.getType()` 得到一组类型。要先取元素，再取类型：

<div class="overflow-x-auto">

| 表达式                                    | 读到的东西                            |
| ----------------------------------------- | ------------------------------------- |
| `op.getResult()`                          | 命名为 result 的整个结果范围          |
| `op.getResult()[0]` 或 `op->getResult(0)` | 第一个 SSA 结果                       |
| `op->getResult(0).getType()`              | 单个结果的类型                        |
| `op->getResultTypes()`                    | 所有结果类型，可交给 `TypeRange` 重载 |

</div>

另一个候选确实接受 5 个参数，但它是 `create(builder, loc, a, b, c)`，从输入推导结果类型。第三个位置需要的是 **Value**，这正是上面 `type_range` 无法转换成 `Value` 那行诊断的来历。还有接收 `TypeRange` 和 `ValueRange` 的通用版本，后者要把三个操作数打包在一起。看到 `InputPrecisionAttr` 和 `IntegerAttr` 的版本则是在要 MLIR 属性对象；直接传枚举和整数时看另一个重载。无论挑哪种，漏掉 C 都不行。

### 给零一个 SSA 名字

```cpp
auto resultTy = cast<RankedTensorType>(op->getResult(0).getType());
auto zeroAttr = rewriter.getZeroAttr(resultTy);
auto zero = arith::ConstantOp::create(rewriter, op.getLoc(), resultTy, zeroAttr);
auto dot = triton::DotOp::create(rewriter, op.getLoc(), resultTy,
                                 a, b, zero.getResult());
rewriter.replaceOp(op, dot.getResult());
return success();
```

这是同类型浮点路径。`resultTy` 说“需要 `tensor<32x32xf32>`”，`zeroAttr` 说“所有位置都是零”。`dense<0.0>` 用一个重复值描述整个常量，这叫 splat 表示。`zero` 是生成常量的操作，`zero.getResult()` 才是 `%cst`。类型、编译期属性、操作和 SSA 值，分别回答四个问题。

`create` 只插入新操作。`replaceOp` 才将所有引用旧 `%r` 的地方接到点积结果，并删除旧归约。若直接以 dot 作为最终结果，也能写 `rewriter.replaceOpWithNewOp<triton::DotOp>(op, resultTy, a, b, zero.getResult())`，位置取自旧操作。下一版的整数路径要在 dot 后面再插入一步，所以拆开写更方便。

## 2f1995e：生成五条 dot，为什么反而不如两条？

用最后一版的 `test/combine/b4-extensions.mlir` 反测第三版。它有四个函数，`@flags` 里有两次归约。一共五次机会，第三版五次都改写了。`--verify-each` 正常退出。接着看 `@wrap_i8`，它生成的是：

```mlir
%2 = tt.dot %0, %1, %cst : tensor<4x16xi8> * tensor<16x8xi8> -> tensor<4x8xi8>
```

为什么没有报错？翻到本地方言 `Ops.cpp` 的 `DotOp::verify()`：它检查两个输入元素的位宽；当 A、B 都没有编码（encoding，即描述张量布局等信息的类型附加项）时，这个自定义检查直接成功。其他结构约束依然生效，但验证器不会替我们检查“这个改写是否保留旧运算的溢出约定”，也不保证特定 GPU 有对应指令。

### 把最终规则从头读一遍

下面是 `2f1995e` 的完整主体。辅助函数 `getBroadcastAxes` 没变，前面第一版 `isAddReduction` 中的 `isa_and_nonnull` 检查之后增加了以下条件：

```cpp
if (auto add = dyn_cast<arith::AddIOp>(combineOp))
  if (add.getOverflowFlags() != arith::IntegerOverflowFlags::none)
    return false;
```

```cpp
struct CombineBroadcastMulReduce : OpRewritePattern<triton::ReduceOp> {
  using OpRewritePattern::OpRewritePattern;

  LogicalResult matchAndRewrite(triton::ReduceOp op,
                                PatternRewriter &rewriter) const override {
    if (!isAddReduction(op)) {
      return failure();
    }

    if (op.getAxis() != 1)
      return failure();

    auto src = op.getOperand(0);
    auto srcRankedTensor = dyn_cast_or_null<RankedTensorType>(src.getType());
    if (!srcRankedTensor)
      return failure();
    auto srcRank = srcRankedTensor.getRank();
    if (srcRank != 3)
      return failure();

    Type elemTy = srcRankedTensor.getElementType();
    bool isInt8 = elemTy.isSignlessInteger(8);
    if (isInt8) {
      auto mulI = src.getDefiningOp<arith::MulIOp>();
      if (!mulI || mulI.getOverflowFlags() != arith::IntegerOverflowFlags::none)
        return failure();
    } else if ((!elemTy.isF32() && !elemTy.isF16()) ||
               !src.getDefiningOp<arith::MulFOp>()) {
      return failure();
    }

    auto mul = src.getDefiningOp();
    auto lhs = mul->getOperand(0);
    auto rhs = mul->getOperand(1);
    auto lhsBroadCast =
        dyn_cast_or_null<triton::BroadcastOp>(lhs.getDefiningOp());
    auto rhsBroadCast =
        dyn_cast_or_null<triton::BroadcastOp>(rhs.getDefiningOp());
    if (!lhsBroadCast || !rhsBroadCast) {
      return failure();
    }

    auto lhsAxes = getBroadcastAxes(lhsBroadCast);
    auto rhsAxes = getBroadcastAxes(rhsBroadCast);
    if (lhsAxes.size() != 1 || rhsAxes.size() != 1) {
      return failure();
    }
    if (lhsAxes[0] != 2 || rhsAxes[0] != 0) {
      return failure();
    }

    auto lhsSrc = lhsBroadCast.getSrc();
    auto rhsSrc = rhsBroadCast.getSrc();

    // 广播轴已确定，只需去掉广播源的单例维：[M,K,1] 和 [1,K,N]。
    Value a = triton::ReshapeOp::create(
        rewriter, op.getLoc(), lhsSrc.getType().getShape().drop_back(), lhsSrc);
    Value b = triton::ReshapeOp::create(
        rewriter, op.getLoc(), rhsSrc.getType().getShape().drop_front(), rhsSrc);

    auto resultTy = cast<RankedTensorType>(op->getResult(0).getType());

    // 无溢出标志时，逐步取低 8 位与 i32 累加后一次截断等价。
    auto accTy = isInt8 ? resultTy.clone(rewriter.getI32Type()) : resultTy;
    auto zero = arith::ConstantOp::create(rewriter, op.getLoc(), accTy,
                                         rewriter.getZeroAttr(accTy));
    Value result = triton::DotOp::create(rewriter, op.getLoc(), accTy, a, b, zero);
    if (isInt8)
      result = arith::TruncIOp::create(rewriter, op.getLoc(), resultTy, result);
    rewriter.replaceOp(op, result);
    return success();
  }
};
```

`using OpRewritePattern::OpRewritePattern` 继承基类的构造函数，`override` 让编译器检查这个方法确实覆盖了基类的虚函数。读函数体时，可以在第一条 `ReshapeOp::create` 前画一条线。上面所有不适用的路径都能直接退出，下面开始修改 IR，不再中途返回 `failure()`。尤其注意 `else if` 的两层逻辑：既不是 f32 也不是 f16，**或者** 找不到 `mulf`，就拒绝。先前那次不带模板参数的 `src.getDefiningOp()` 又出现了，但走到这里的两条路径都已经确认过生产者。

`isSignlessInteger(8)` 选中的是 `i8`。signless 表示类型不固定有符号或无符号解释，具体操作决定怎样看待这些位。`resultTy.clone(rewriter.getI32Type())` 保留形状，换掉元素类型。`accTy` 表示累加器类型。最终版实际输出：

```mlir
  tt.func @wrap_i8(%arg0: tensor<4x16x1xi8>, %arg1: tensor<1x16x8xi8>) -> tensor<4x8xi8> {
    %cst = arith.constant dense<0> : tensor<4x8xi32>
    %0 = tt.reshape %arg0 : tensor<4x16x1xi8> -> tensor<4x16xi8>
    %1 = tt.reshape %arg1 : tensor<1x16x8xi8> -> tensor<16x8xi8>
    %2 = tt.dot %0, %1, %cst : tensor<4x16xi8> * tensor<16x8xi8> -> tensor<4x8xi32>
    %3 = arith.trunci %2 : tensor<4x8xi32> to tensor<4x8xi8>
    tt.return %3 : tensor<4x8xi8>
  }
```

`trunci` 是整数截断，保留最低的若干位，不会把过大的正数钳到最大正数。先算两个非零项，其余 14 项取零。每项都是 `100×2`：

```mermaid
flowchart TD
  I["100×2 + 100×2"] --> A["每次乘法取低 8 位"]
  I --> B["i32 中计算乘积"]
  A --> C["0xC8 + 0xC8 · 即 −56 + −56"]
  B --> D["200 + 200 = 400 · 0x190"]
  C --> E["i8 加法 · 0x90"]
  D --> F["trunci · 0x90"]
  E --> G["同一位串 10010000"]
  F --> G
```

`0x` 表示十六进制，每位对应 4 个二进制位。`0x90` 当无符号数看是 144，按有符号补码解释则是 `144−256 = −112`。两条路径相等的是位串，不必先争论把它打印成哪个整数。

### 为什么这个例子能推广到任意 K？

把低 8 位记为 `T(x) = x mod 256`，即除以 256 后落在 0 到 255 的余数。写 `a = 256q + r`、`b = 256p + s`。相加时除了 `r+s`，其余部分都是 256 的倍数。相乘展开得到 `256²qp + 256qs + 256pr + rs`，也只有 `rs` 可能影响低 8 位。所以：

```text
T(T(a) + T(b)) = T(a + b)
T(T(a) × T(b)) = T(a × b)
```

从任意归约树的叶子开始，每用一次这两条等式，就能把一次截断往外挪，直到只剩最外面一次。即便宽累加也按 32 位回绕，丢掉的是 `2³²` 的整数倍，而 `2³²` 又是 256 的倍数。相同的 i8 位串按有符号或无符号扩展也只相差 256 的倍数。这些论证都依赖**非饱和的模运算**。假如某一步饱和到边界，差值就未必是 256 的倍数了。

还可以在本机枚举所有 65,536 对输入位串，检查一次加法和乘法。这里用 Python 整数模拟位运算，不调用 GPU：

```python
def signed(x):
    return x if x < 128 else x - 256

for a in range(256):
    for b in range(256):
        x, y = signed(a), signed(b)
        assert (a + b) % 256 == ((x + y) % 2**32) % 256
        assert (a * b) % 256 == ((x * y) % 2**32) % 256
print(signed(400 % 256))  # -112
```

### 为什么乘法和加法各要查一次？

`overflow<nsw>` 是 No Signed Wrap，要求不发生有符号溢出；`overflow<nuw>` 是 No Unsigned Wrap，要求不发生无符号溢出。违反约束会产生 poison，即一个带有无效语义、可能继续传播的值，并非承诺返回某个普通低位结果，也不是立即抛出异常。

- `100×2` 作为有符号 i8 已超过 127。给 `muli` 加 `nsw`，即使后续加法没有标志，也不能从第一步就套用普通回绕证明。
- 两项各为 `100×2`，乘法不带标志。按无符号数看，两个 200 相加超过 255。给归约体的 `addi` 加 `nuw`，问题出现在第二步。

`@flags` 正好把两个位置分开。第四版遇到它们都保留原式。这是一条保守边界，不等于断言任何消掉 poison 的改写都非法；要放宽条件，需要另一份关于哪些行为允许被具体化的证明。`@unsupported_i32` 则更直接：识别出整数求和并不意味着当前规则打算支持所有整数点积。

### 小矩阵究竟是哪次开始支持的？

上游对照版本在判断完互补广播后，还有一行：

```cpp
if (broadcastLhsShape[2] < 16 || broadcastRhsShape[0] < 16)
  return failure();
```

两个形状都是 `[M,K,N]`，被检查的是 N 和 M，不是 K。`@small_f32` 的 `M=4,K=16,N=8` 正好能区分。四份本地实现从一开始就没有这个尺寸判断。前两版错过这份输入是因为函数直接接收三维参数，第三版已经生成小矩阵点积。第四版才把它明确写进测试和设计文档。只读提交标题容易把这两个变化混在一起。

上游名为 `isAddF32` 的函数实际判断 `AddFOp` 且位宽 `<= 32`，不要从名字推断成只接受 f32。它用标量零和 `tt.splat` 构造初值，显式传 `InputPrecision::IEEE, 0`。本地用稠密零常量，走相同默认参数的重载，浮点只接受 f16、f32，另有上面的 i8 路径。我把 `@small_f32` 的 `f32` 全换成 `f16`，实测点积返回 `tensor<4x8xf16>`，没有自动提升为 f32。

### 为什么浮点数不能照搬这个证明？

取 f32 能精确表示的 `a = 1 + 2⁻²³`、`b = 1 − 2⁻²³`。精确乘积为 `1 − 2⁻⁴⁶`。按最近值舍入到 f32 得 1，再加 `−1` 得 0。若用融合乘加（FMA，即乘法和加法合在一起只舍入一次），结果是 `−2⁻⁴⁶`。可以用下面的代码模拟两次舍入与一次舍入，选取的中间结果在 Python 双精度里都能精确表示：

```python
import struct

def f32(x):
    return struct.unpack('f', struct.pack('f', x))[0]

a, b = 1 + 2**-23, 1 - 2**-23
print(f32(f32(a*b) - 1), f32(a*b - 1))
# 0.0 -1.4210854715202004e-14
```

这是舍入机制的反例，不是说某块 GPU 在这份 TTIR 上实测出了这个差值。IEEE 输入精度不规定整棵归约树的括号，也不单独保证乘加是否融合。B4 没有逐项检查浮点运算的 fast-math 标志（允许哪些近似或重排的约定）。若业务要求逐位相同，仍要核对源操作、目标点积、累加精度和具体后端的实现。形状识别、数值合法性、硬件能否生成指令、实际是否更快，是四个不同问题。

## 谁删掉了不用的乘法？

读完 `isAddReduction`，还有个疑问：它明明只检查、不删除，为什么给归约体塞一条多余乘法，最后仍可能融合？把下面的 `dead.mlir` 保存下来。`%cond` 是一个额外的布尔参数，`select` 的两个分支故意都指向 `%s`。

```mlir
tt.func @small_f32(%cond: i1, %a: tensor<4x16x1xf32>, %b: tensor<1x16x8xf32>) -> tensor<4x8xf32> {
  %x = tt.broadcast %a : tensor<4x16x1xf32> -> tensor<4x16x8xf32>
  %y = tt.broadcast %b : tensor<1x16x8xf32> -> tensor<4x16x8xf32>
  %p = arith.mulf %x, %y : tensor<4x16x8xf32>
  %r = "tt.reduce"(%p) <{axis = 1 : i32}> ({
  ^bb0(%u: f32, %v: f32):
    %d = arith.mulf %u, %v : f32
    %s = arith.addf %u, %v : f32
    %q = arith.select %cond, %s, %s : f32
    tt.reduce.return %q : f32
  }) : (tensor<4x16x8xf32>) -> tensor<4x8xf32>
  tt.return %r : tensor<4x8xf32>
}
```

```bash
build/ttir-opt --canonicalize dead.mlir
build/ttir-opt --lab-combine dead.mlir
build/ttir-opt --canonicalize --lab-combine --canonicalize --cse dead.mlir
```

第一条命令中，规范化（Canonicalization，把等价写法简化为便于后续处理的形式）之后，实测内部只剩：

```mlir
^bb0(%arg3: f32, %arg4: f32):
  %4 = arith.addf %arg3, %arg4 : f32
  tt.reduce.return %4 : f32
```

`%d` 没人用，且没有必须保留的行为，删除它叫死代码消除（DCE）。把两个分支相同的 `select` 直接折成现有值 `%s`，叫折叠（folding）。只调用 `isPure` 检查一条操作是否为纯操作，并不会做上述任意一种修改。

第二条命令没有显式 `--canonicalize`，我这里仍然得到了 `tt.dot`。答案在 `CombinePass::runOnOperation()`：

```cpp
  void runOnOperation() override {
    auto *ctx = &getContext();
    RewritePatternSet patterns(ctx);
    triton::AddPtrOp::getCanonicalizationPatterns(patterns, ctx);
    patterns.add<CombineAddPtr, CombineSelectAndLoad, CombineDotAndAdd,
                 CombineBroadcastMulReduce>(ctx);
    if (failed(applyPatternsGreedily(getOperation(), std::move(patterns))))
      signalPassFailure();
  }
```

`applyPatternsGreedily` 是贪心重写驱动，维护待处理操作的工作表。默认会尝试清掉显然无用的操作、做局部折叠并应用传给它的规则，改动后相关操作还可能重新入队。替换归约后，若旧 `%p` 没人再读，旧乘法以及随后失去用途的广播也可能陆续消失。这里没有保证在第一次查看 `tt.reduce` 之前，所有内部操作都已清理完。

注意单独注册的 `AddPtrOp::getCanonicalizationPatterns`。驱动不会因为叫 greedy 就自动收集整套方言规范化规则。完整的 Canonicalizer Pass 会收集方言及已注册操作提供的规范化规则。第三条命令把阶段顺序写明，末尾 `--cse` 是公共子表达式消除，尝试复用已有的等价计算。若把规则都塞进同一个集合，执行顺序就不等于先跑完一个阶段再跑下一个。

```mermaid
flowchart TD
  A["原始块 · mulf、addf、select、return"] --> B["规范化后 · addf、return"]
  B --> C["沿 return 找 addf 并核对两个参数"]
  C --> D{"外层形状和类型也符合？"}
  D -->|是| E["创建 dot，替换 reduce"]
  D -->|否| F["本规则不改动 IR"]
  E --> G["失去最后一个用途的纯操作可被清理"]
```

上图是显式分阶段时的读法。不要为了提高命中率，在返回布尔值的 `isAddReduction()` 内偷偷启动另一轮改写：如果它改过 IR，外层却因为轴不对返回 `failure()`，就违反了匹配失败不改变 IR 的约定。正确性应该靠当前检查保证，前置规范化只是让更多等价形式有机会命中。

### 三个只改一处的实验

以 `test/combine/b4-extensions.mlir` 的第一条函数为底稿，每次从原稿重新开始。下面是第四版单独执行 `--lab-combine` 的结果。

1. 把 `arith.addf %u, %v` 改成 `arith.addf %u, %u`。输出保留 `arith.mulf` 和 `"tt.reduce"`。开头那条接错的线被拦下了。改成 `arith.mulf %y, %x` 而保持加法不变，也保留归约：内层加法允许反序，外层却固定左轴 2、右轴 0。若要扩展，须在确认各自只有一个变化轴后，将 `{0},{2}` 对应的两个广播源调换回来，不能直接拿 B 当左矩阵。
2. 让函数同时返回 `%r` 和 `%p`，函数结果改为 `(tensor<4x8xf32>, tensor<4x16x8xf32>)`，末行改为 `tt.return %r, %p : tensor<4x8xf32>, tensor<4x16x8xf32>`。输出里旧 `arith.mulf` 和新 `tt.dot` **同时存在**。B4 没有要求乘积只有一次使用，只替换归约，没有篡改另一个返回值。代价是点积可能重新做一遍乘法。
3. 给函数最前面加一个 `%bias: tensor<4x8xf32>` 参数，最后改成下面两行。点积本身还没出现在输入里，试着预测第三个操作数最终是谁。

```mlir
%z = arith.addf %r, %bias : tensor<4x8xf32>
tt.return %z : tensor<4x8xf32>
```

实际输出末尾是：

```mlir
%2 = tt.dot %0, %1, %arg0 : tensor<4x16xf32> * tensor<16x8xf32> -> tensor<4x8xf32>
tt.return %2 : tensor<4x8xf32>
```

`%arg0` 就是偏置。B4 只会构造零初值，但新点积只有一次使用，使用者是浮点加法，默认 `maxNumImpreciseAcc` 为 0，偏置在函数入口已经可用。于是上一篇的 B3 又能把加法搬进累加器。这也是为什么想弄清单条规则做了什么，不能只看整个 Pass 最后一行输出。i8 路径还有一层 `trunci` 隔开点积和外部加法，不能照搬同一推断。

## 给四次提交同一张考卷

`2f1995e` 将 B4 从只检查工具能否运行的 smoke test（冒烟测试）升级为 FileCheck 测试。FileCheck 是 LLVM 用来按顺序核对文本模式的工具。只要输入合法，就算把规则改成永远 `return failure()`，冒烟测试也可能全绿。现在需要连 SSA 连线都符合预期。

`b4.mlir` 有七个函数：标准输入、直接给三维参数是正例，额外广播、错误归约轴、更高秩、多结果、最大值是反例。`b4-extensions.mlir` 再加四个函数。这里摘出 `@wrap_i8` 的检查：

```mlir
// CHECK-LABEL: @wrap_i8(
// CHECK: %[[Z:.*]] = arith.constant dense<0> : tensor<4x8xi32>
// CHECK: %[[D:.*]] = tt.dot %{{.*}}, %{{.*}}, %[[Z]] : tensor<4x16xi8> * tensor<16x8xi8> -> tensor<4x8xi32>
// CHECK: %[[T:.*]] = arith.trunci %[[D]] : tensor<4x8xi32> to tensor<4x8xi8>
// CHECK: tt.return %[[T]]
```

`CHECK-LABEL` 划出函数边界，`[[Z:.*]]` 用正则捕获常量的名字，后面的 `[[Z]]` 要求复用刚才捕获的名字。`{{.*}}` 只匹配文本，不保存。顺着 D 和 T 往下读，必须是这条 dot 被截断、这次截断被返回。反例中的 `CHECK-NOT` 只约束相邻正向检查之间的区间，别误解为自动搜索整个函数。若要限制整段，需安排好边界并检查保留下来的关键操作。

标准环境跑最终版：

```bash
ctest --test-dir build -R '^combine-b4($|-)' --output-on-failure
```

要对比历史版本，不必切换当前工作目录。下面在 `ttlr-lab` 根目录使用 Bash，沿用前面的 `SDK`，固定第四版测试和工具，只更换 `Combine.cpp`。先保存输出再检查，方便分清工具失败与文本不匹配。

```bash
set -eu
lab=$(mktemp -d)
for v in 710912e de395be 8e40dbf 2f1995e; do
  dir="$lab/$v"
  mkdir "$dir"
  git archive 2f1995e | tar -x -C "$dir"
  git show "$v:lib/Transforms/Combine.cpp" > "$dir/lib/Transforms/Combine.cpp"
  cmake -S "$dir" -B "$dir/build" -G Ninja -DSDK="$SDK"
  cmake --build "$dir/build" -j2
  for name in b4 b4-extensions; do
    f="$dir/test/combine/$name.mlir"
    out="$dir/$name.out"
    if ! "$dir/build/ttir-opt" --verify-each --lab-combine "$f" > "$out"; then
      echo "$v $name: driver failed"
    elif "$SDK/bin/FileCheck" "$f" < "$out"; then
      echo "$v $name: PASS"
    else
      echo "$v $name: output mismatch"
    fi
  done
done
```

**本次实测的环境差异**：本机缺少项目指定的 `b010a18d` SDK，换用 LLVM 24 开发版 `18f9e623`，标准构建在生成 `Ops.h.inc` 时失败，报 `strict properties in assembly format requires prop-dict ... missing attribute 'arg_attrs'`，位置是 `CallOp`。这时还没编译到 B4。我改用 Clang 23、C++20 和本机 Triton `edc9cda7e3` 的生成头文件与 TritonIR 目标文件，四份原始 `Combine.cpp` 都额外包含 `mlir/IR/Dominance.h` 和 `mlir/Dialect/Utils/StaticValueUtils.h`。入口显式包含用到的方言头，去掉无关的 ReorderBroadcast 注册。下面是这组隔离驱动直接跑 `--verify-each --lab-combine` 和 FileCheck 的结果，不是四次完整工程构建或 GPU 测速。

<div class="overflow-x-auto">

| 规则版本  | `arg.mlir`  | `b4.mlir`              | `b4-extensions.mlir` |
| --------- | ----------- | ---------------------- | -------------------- |
| `710912e` | 段错误，139 | 1 条 dot，第 25 行失败 | 0 条，第 4 行失败    |
| `de395be` | 保留归约    | 1 条 dot，第 25 行失败 | 0 条，第 4 行失败    |
| `8e40dbf` | 保留归约    | 2 条 dot，通过         | 5 条，第 19 行失败   |
| `2f1995e` | 保留归约    | 2 条 dot，通过         | 2 条，通过           |

</div>

行号指**测试输入里的检查指令**。第 25 行在等直接接收三维参数的函数出现零常量；第 4 行在等小矩阵点积；第 19 行在等 i32 的零，而第三版给的是 i8。第三版多出来的三条点积，两条来自 `@flags`，一条来自 `@unsupported_i32`。留下的两条中，`@wrap_i8` 还必须改变累加类型。只数 `tt.dot` 无论如何也看不出这一步。

## 下次读到陌生的 Region

可以先写一个只读探针。下面只遍历直属块，遇到嵌套区域时再决定要不要递归。对未知操作不预设它一定有块、终结操作或单个结果。

```cpp
static void inspect(Operation *op) {
  for (Region &region : op->getRegions()) {
    for (Block &block : region) {
      for (BlockArgument arg : block.getArguments())
        llvm::errs() << "arg " << arg.getArgNumber() << ": " << arg.getType() << "\n";
      for (Operation &inner : block) {
        llvm::errs() << inner.getName() << "\n";
        for (Value input : inner.getOperands())
          input.dump();
        for (Value result : inner.getResults())
          result.dump();
      }
      if (!block.empty() && block.back().hasTrait<OpTrait::IsTerminator>())
        block.getTerminator()->dump();
    }
  }
}
```

第一次读 `tt.reduce`，可以用手指在纸上走两遍。第一遍按包含关系，从 `ReduceOp` 走进 Region、Block，找到 `tt.reduce.return`。第二遍顺着它实际返回的值往回走，问谁生产了它，生产者的两个输入各是谁。走到块参数就停下，回到外层重新从 `%p` 出发。

开头的 6 和 10 只差一根线。读懂这根线，才知道该保留哪条归约；再读懂广播轴和累加类型，才知道剩下的归约能换成哪一种点积。
