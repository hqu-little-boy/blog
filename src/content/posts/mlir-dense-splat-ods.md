---
author: hqu-little-boy
pubDatetime: 2026-12-19T09:16:18Z
title: 从 dense<2.0> 到自定义 MLIR Op：读懂 Splat 重写、ODS Getter 与 Trait 验证
draft: false
featured: false
tags:
  - Triton
  - MLIR
  - AI编译器
  - C++
  - 教程
description: 给 Triton 的 SplatCombine 加上稠密常量支持，再编译一个 score-opt，从生成的 C++ 和四条错误诊断追踪 Operand、Property、Trait 继承与验证顺序。
---

给一个只认识 `tt.splat` 的优化加上常量支持，最容易写出这样的分支：

```cpp
if (auto c = operand.getDefiningOp<arith::ConstantOp>()) {
  if (!isa<RankedTensorType>(c.getResult().getType()))
    continue;
  scalarOperands.push_back(c.getResult());
}
```

拿 `%c = arith.constant dense<2.0> : tensor<8xf32>` 试一下。判断通过了，但放进 `scalarOperands` 的还是整个张量。再把常量改成八个不同的数，判断依然通过。更隐蔽的是那个 `continue`：遇到不支持的输入，它会少收集一个操作数，后面的参数就错位了。

这三个问题分别要从**值、常量内容、重写契约**入手。我们先让优化跑起来，再沿着 `getResult()`、`getValue()`、`getSrc()` 追到生成它们的源码。最后自己定义 `score.add`，故意送入四段错误的中间表示（IR），看哪一层先把它们拦下来。

下文示例使用 Triton 3.9.0 环境、单独构建的 Triton 源码树和 LLVM `18f9e623` 工具包。Python 虚拟环境不等于 C++ 开发包；后者要有头文件、静态库和 `mlir-tblgen`。两个实验都不需要启动 GPU。

### 如何跟着本文动手

两组实验可以分别运行。为避免把教学片段误当作完整文件，先列出需要保存的代码块：

| 目的 | 要保存的文件 | 成功的标志 |
|---|---|---|
| 看常量到底存了什么 | 第一节 `attrs.mlir`；第二节标明的 `tt.cpp` 两部分顺次拼接 | 显式四个 2 归一为 splat，而正负零没有 |
| 验证重写边界 | 第二节 `splat.mlir`，复用同一个 `ttir-opt` | 两个结果由标量扩展，另两条加法保留张量形式 |
| 只研究代码生成 | 第五节 `ScoreOps.td`、`generate.sh` | 能在同一目录对比 `records.txt`、`.h.inc` 和 `.cpp.inc` |
| 研究字段和验证 | 第八节完整 `main.cpp`、`ok.mlir`、`check.mlir`，接续第五节的生成目录 | 同一个错误节点在两个验证入口得到不同答案，五组诊断测试通过 |

如果暂时没有 C++ 工具链，可以先用表格手算两道题：为什么 `2.0 > x` 会被一个看似正确的收集循环改成 `x > 2.0`？为什么把父类的固定 Trait 改成默认参数后，连没有显式传参的减法也会失去这个 Trait？两处错误都不会直接出现在最终 IR 的语法上。

## 一、为什么八个 2.0 还需要新建一条常量指令？

```mlir
%a = tt.splat %x : f32 -> tensor<8xf32>
%c = arith.constant dense<2.0> : tensor<8xf32>
%r = arith.addf %a, %c : tensor<8xf32>
```

`tt` 和 `arith` 是方言（Dialect）的名字。方言把一组操作、类型和属性组织起来。`tt.splat` 把一个标量复制到每个位置；`arith.addf` 做浮点加法。`tensor<8xf32>` 是一个有 8 个元素的一维张量，每个元素是 32 位浮点数。`dense<2.0>` 用一个数表示所有位置都是 2.0。

`%x` 是一个 SSA 值。SSA 是静态单赋值：每个值只有一个定义，可以被使用多次。`%x` 运行时是多少并不重要，重要的是同一次 `splat` 在每个位置都用它。对任意合法下标 `i`，有：

```text
a[i] = x               c[i] = 2.0
r[i] = addf(x, 2.0)    与 i 无关
```

所以可以先算标量，再恢复原来的张量类型：

```mlir
%two = arith.constant 2.0 : f32
%s = arith.addf %x, %two : f32
%r = tt.splat %s : f32 -> tensor<8xf32>
```

这里没有改变加法顺序，也没有把八个数相加。它只把八个位置**相同的计算**提到外面。IR 从逐元素加法变成标量加法，不代表最终 GPU 恰好少了七条指令；线程布局、后端优化以及原来的张量是否还有用户都会影响成本。

```graphviz
digraph G {
  rankdir=TB;
  node [shape=box,style=rounded];
  x [label="%x : f32"];
  a [label="tt.splat → %a"];
  c [label="arith.constant → %c"];
  attr [label="dense<2.0> : tensor<8xf32>",shape=note];
  add [label="arith.addf → %r"];
  x -> a [label="SSA 输入"];
  attr -> c [style=dashed,label="value 属性"];
  a -> add [label="输入 0"];
  c -> add [label="输入 1"];
}
```

图中实线是值的传递，虚线是操作自身携带的数据。沿左路往回走，能找到 `%x`。沿右路走到 `arith.constant` 就没路了：它有一个结果、**零个 SSA 输入**。右上角那个便签是 Attribute（属性），没有 `%` 名字。

### 从同一行 IR 取出五种不同的东西

假设 `c` 已经是 `arith::ConstantOp`，在一个返回 `LogicalResult`（成功或失败）的匹配函数里写：

```cpp
Value result = c.getResult();                         // %c
Type type = result.getType();                         // tensor<8xf32>
auto tensor = dyn_cast<RankedTensorType>(type);
if (!tensor) return failure();
TypedAttr value = c.getValue();                       // dense<2.0> : tensor<8xf32>
auto dense = dyn_cast<DenseElementsAttr>(value);
if (!dense || !dense.isSplat()) return failure();
Type element = tensor.getElementType();                // f32
Attribute one = dense.getSplatValue<Attribute>();      // 2.0 : f32
```

`isa<T>` 只问“是不是”；`dyn_cast<T>` 尝试取得目标类型的视图，不符合时得到空句柄；`cast<T>` 要求调用者已经证明类型正确。对可能为空的裸指针可用 `dyn_cast_or_null<T>`。这里没有把浮点数转换成整数，也没有复制张量。

**只想拿 `tensor<8xf32>` 时，第二行就够了。** 要查询形状再做第三行。如果已经在 `for (Value operand : op->getOperands())` 里，直接查 `operand.getType()`，即使它是没有定义操作的函数参数也能工作。合法的这条常量还有另一条路径：`dense.getType()` 与 `result.getType()` 相等。

| 对 `tensor` 的查询 | 本例结果 | 更换类型后要注意什么 |
|---|---|---|
| `getRank()` | `1` | 秩是轴的个数，不是元素个数 |
| `getShape()` | `[8]` | `ArrayRef<int64_t>` 是只读视图，不是新分配的数组 |
| `getDimSize(0)` | `8` | 零秩 `tensor<f32>` 没有第 0 轴 |
| `hasStaticShape()` | `true` | `tensor<?x8xf32>` 秩为 2，但第一个维度动态 |
| `getNumElements()` | `8` | 先确认静态；`tensor<2x4xf32>` 也是 8，但形状不同 |
| `getElementType()` | `f32` | 比较运算的输出可能换成 `i1` |
| `getEncoding()` | 空属性 | 编码可携带布局信息，重建时不能随手丢掉 |

`RankedTensorType` 只保证秩已知。`tensor<*xf32>` 连秩都未知；`tensor<0xf32>` 有秩、有静态形状，却没有元素。不要把这些条件合成一个判断。

### 哪些属性能用 `isSplat()`？

把下面两行放到一起看。类型完全相同，第二行若只取第一个数，位置 1、2、3 的答案都会错。

```mlir
%u = arith.constant dense<2.0> : tensor<4xf32>
%v = arith.constant dense<[2.0, 3.0, 4.0, 5.0]> : tensor<4xf32>
```

判断常量时先问表示方式，再问内容特征。下面是选择 `dyn_cast` 目标的路线图，箭头表示筛选范围，**不是**逐条 C++ 继承关系。`TypedAttr`、`ElementsAttr` 等接口让不同表示共享查询能力。

```mermaid
flowchart TD
  A[Attribute] --> T[TypedAttr：携带类型]
  T --> I[IntegerAttr：包括 index 和 i1]
  T --> F[FloatAttr]
  T --> E[ElementsAttr：元素集合]
  E --> D[DenseElementsAttr]
  E --> S[SparseElementsAttr]
  E --> R[DenseResourceElementsAttr]
  D --> DI[DenseIntElementsAttr]
  D --> DF[DenseFPElementsAttr]
  D --> DS[DenseStringElementsAttr]
```

| 表示 | 例子 | 该查什么 |
|---|---|---|
| 标量 | `2.0 : f32`、`2 : i32`、`true` | `FloatAttr`、`IntegerAttr`、`BoolAttr`，没有张量形状 |
| 普通稠密 | `dense<2> : tensor<8xi32>` | `getElementType()`、`getNumElements()`、`isSplat()` |
| 稀疏 | `sparse<[[1], [4]], [5, 8]> : tensor<8xi32>` | `getIndices()` 给坐标，`getValues()` 给显式值；逻辑内容是 `[0,5,0,0,8,0,0,0]` |
| 资源型稠密 | `dense_resource<weights> : tensor<4096x4096xf32>` | 通过句柄引用资源，完整文件还需要资源定义；不能当普通 dense 直接取值 |

稀疏表示尤其容易误判：即使显式存储的值全是 5，未列出的位置仍是 0。资源数据也未必值得为一次匹配全部读入。因此本例只接收 `DenseElementsAttr`。`isSplat()` 查询是否是单元素重复表示，不是让编译器证明任意表达式恒等，更不是用浮点 `==` 循环比较。必须先判断再调 `getSplatValue`，否则会违反其断言前提。

想写一个常量分类器时，先判断具体视图，再判断一般视图：

```cpp
StringRef classify(Attribute a) {
  if (isa<BoolAttr>(a)) return "bool";
  if (isa<IntegerAttr>(a)) return "integer or index";
  if (isa<FloatAttr>(a)) return "float";
  if (isa<DenseFPElementsAttr>(a)) return "dense float";
  if (isa<DenseIntElementsAttr>(a)) return "dense integer";
  if (isa<DenseElementsAttr>(a)) return "other dense";
  if (isa<SparseElementsAttr>(a)) return "sparse";
  if (isa<DenseResourceElementsAttr>(a)) return "resource";
  return "other";
}
```

`dense<true> : tensor<8xi1>` 会走稠密整数分支而非标量布尔分支。`dense<2.0>` 的 `f16` 和 `f32` 版本都会命中稠密浮点。如果先匹配 `DenseElementsAttr` 并返回，两个专用分支就都没有机会了。

需要做数值分析时，在相应的专用视图上检查 `isSplat()` 后，用 `getSplatValue<APInt>()` 或 `getSplatValue<APFloat>()` 取得 LLVM 的任意位宽整数或指定浮点语义的数值。这里只搬运常量，保留原始类型即可。本版 `BuiltinAttributes.h` 的派生属性重载相当于：

```cpp
return llvm::cast<T>(getSplatValue<Attribute>());
```

可见 `getSplatValue<TypedAttr>()` **包含一次有前提的强制转换**。已知是数值属性可以这么写；通用匹配器用 `dyn_cast<TypedAttr>(one)` 更容易处理不支持的情况。

还会遇到 `ArrayAttr`（属性列表）、`DictionaryAttr`（名字到属性的映射）、`DenseI64ArrayAttr`（如 `array<i64: 1, 2>` 的紧凑配置数组）、`StringAttr`、`TypeAttr`、`SymbolRefAttr`（如 `@foo`）、`UnitAttr`（以存在表示开关）、`AffineMapAttr`（仿射映射）。它们是描述 IR 的工具，不能推断都可作为 `arith.constant` 的值。特别是 `array<i64: 1, 2>` 并非 `dense<[1, 2]> : tensor<2xi64>`。

### 打开 `BuiltinAttributes.h`：同名模板为什么有两份？

读 `dense.getSplatValue<TypedAttr>()` 时，先把圆括号和尖括号分开。`()` 表示没有运行时参数，`<TypedAttr>` 在编译 C++ 时选择返回视图。它并不是让运行时读取一份名叫 TypedAttr 的额外数据。

在 `$LLVM_ROOT/include/mlir/IR/BuiltinAttributes.h` 搜 `getSplatValue() const`，会看见两段互补的条件。以下保留了决定重载选择的部分：

```cpp
template <typename T>
std::enable_if_t<!std::is_base_of<Attribute, T>::value ||
                     std::is_same<Attribute, T>::value, T>
getSplatValue() const {
  assert(isSplat() && "expected the attribute to be a splat");
  return *value_begin<T>();
}

template <typename T>
std::enable_if_t<std::is_base_of<Attribute, T>::value &&
                     !std::is_same<Attribute, T>::value, T>
getSplatValue() const {
  return llvm::cast<T>(getSplatValue<Attribute>());
}
```

`std::enable_if_t<条件, T>` 可以读成“条件为真时，这个候选的返回类型才是 `T`”。条件为假时，模板替换失败，该候选退出重载选择。这里用的是 C++ 的 SFINAE 规则，不是两次运行时 `if`。分别代入四种类型：

| `T` | 是 `Attribute` 自身或派生类吗 | 就是 `Attribute` 吗 | 实际走哪条路径 |
|---|---|---|---|
| `APFloat` | 否 | 否 | 第一条，读浮点数值 |
| `Attribute` | 是 | 是 | 第一条，读一般属性 |
| `FloatAttr` | 是 | 否 | 第二条，先读一般属性，再强转成浮点属性 |
| `TypedAttr` | 是 | 否 | 第二条，先读一般属性，再强转成带类型的属性 |

第二条为什么不会无限递归？因为内部显式把 `T` 换成了 `Attribute`，下一次只有第一条成立。第一条的 `value_begin<T>()` 得到元素迭代器，前面的 `*` 是解引用，读出所指元素。能只取一个，是因为调用者已经验证 `isSplat()`。断言是在提醒调用方遵守契约，不能指望关闭断言后的构建替你处理非均匀数据。

还有两个彼此独立的前提。`dense<2> : tensor<4xi32>` 的确是 splat，但它不能按 `FloatAttr` 读取；`dense<[1.0, 2.0]> : tensor<2xf32>` 的确是浮点数据，却不能调用 `getSplatValue`。这就是为什么只用 `isa<DenseFPElementsAttr>` 或只用 `isSplat()` 都不能支撑所有取值方式。

### 六个常量做一次对照：打印成列表就一定不是 splat 吗？

把下列文件存为 `attrs.mlir`。第二节的 `ttir-opt` 在应用规则之前遍历常量并打印检查值。先预测 `%c` 和 `%d` 的答案，这两个例子专门用来检验“相等”是什么意思。

```mlir
module {
  tt.func @attrs() {
    %a = arith.constant 2.0 : f32
    %b = arith.constant dense<2.0> : tensor<8xf32>
    %c = arith.constant dense<[2, 2, 2, 2]> : tensor<4xi32>
    %d = arith.constant dense<[0.0, -0.0]> : tensor<2xf32>
    %e = arith.constant dense<true> : tensor<8xi1>
    %f = arith.constant dense<2.0> : tensor<2x4xf16>
    tt.return
  }
}
```

驱动里负责观察的是下面这段，先读一遍，不必另建文件。`walk` 根据回调形参的具体操作类型筛选节点。`if (!d) return;` 只结束本次回调，不会中止整个 Pass。`llvm::errs()` 写标准错误流，这样标准输出仍然能作为下一条命令的合法 IR 输入。

```cpp
getOperation().walk([](arith::ConstantOp c) {
      auto &os = llvm::errs();
      os << "inputs=" << c->getNumOperands() << " result=" << c.getResult().getType()
         << " attr=" << c.getValue() << "\n";
      auto d = dyn_cast<DenseElementsAttr>(c.getValue());
      if (!d) return;
      os << "  n=" << d.getNumElements() << " elem=" << d.getElementType()
         << " fp=" << isa<DenseFPElementsAttr>(d) << " int=" << isa<DenseIntElementsAttr>(d)
         << " splat=" << d.isSplat();
      if (d.isSplat()) os << " one=" << d.getSplatValue<Attribute>();
      os << "\n";
    });
```

编译完第二节的驱动，运行 `./ttir-opt --lab-reorder-broadcast attrs.mlir 2>&1`。本地实际输出：

```text
inputs=0 result=f32 attr=2.000000e+00 : f32
inputs=0 result=tensor<8xf32> attr=dense<2.000000e+00> : tensor<8xf32>
  n=8 elem=f32 fp=1 int=0 splat=1 one=2.000000e+00 : f32
inputs=0 result=tensor<4xi32> attr=dense<2> : tensor<4xi32>
  n=4 elem=i32 fp=0 int=1 splat=1 one=2 : i32
inputs=0 result=tensor<2xf32> attr=dense<[0.000000e+00, -0.000000e+00]> : tensor<2xf32>
  n=2 elem=f32 fp=1 int=0 splat=0
inputs=0 result=tensor<8xi1> attr=dense<true> : tensor<8xi1>
  n=8 elem=i1 fp=0 int=1 splat=1 one=true
inputs=0 result=tensor<2x4xf16> attr=dense<2.000000e+00> : tensor<2x4xf16>
  n=8 elem=f16 fp=1 int=0 splat=1 one=2.000000e+00 : f16
construct 0
construct 0
before=0 cached=0 fresh=0
module {
  tt.func @attrs() {
    tt.return
  }
}
```

从第一行读到最后一行，有四个值得停下来的地方：

1. `%a` 明明是常量，却没有第二行 `n=...`。它是一个 `FloatAttr`，在 `dyn_cast<DenseElementsAttr>` 处就退出回调了。反过来，下面五条都有 0 个输入，不能靠输入数量区分标量、张量。
2. `%c` 写的是四个显式整数，打印出来变成了 `dense<2>`。本版解析过程中把这组相同元素归一成重复表示。Pattern 应该看解析后的属性，不要搜索输入字符串有没有方括号。
3. `%d` 中 `+0.0` 与 `-0.0` 做普通浮点相等比较会相等，符号位却不同，实测 `splat=0`。例如在保留有符号零的 IEEE 浮点语义下，`1 / +0.0` 与 `1 / -0.0` 给出不同符号的无穷大。若自己写循环用 `==` 判断，再拿第 0 个元素覆盖其他位置，就把可观察的差异消掉了。
4. `%e` 的 `one=true` 没有打印 `: i1`，不代表类型丢失；`%f` 与 `%b` 都有八个元素，取出的属性分别保留 `f16` 与 `f32`。最后函数体里却只剩 `tt.return`，因为所有常量都没有用户，贪心驱动顺手删除了无用操作。若在驱动结束后才遍历，就什么都观察不到。

### 沿两条路径提取 tensor 类型，在哪一步分叉？

把问题换成“找出所有输入中形状为 `[8]` 的张量”。如果先要求生产者是常量，会把函数参数和计算结果全部漏掉。下面两段返回同一种 C++ 类型，作用域却不相同：

```cpp
RankedTensorType getTensor(Value v) {
  return dyn_cast<RankedTensorType>(v.getType());
}

RankedTensorType getDenseTensor(Value v) {
  auto c = v.getDefiningOp<arith::ConstantOp>();
  if (!c) return {};
  auto d = dyn_cast<DenseElementsAttr>(c.getValue());
  if (!d) return {};
  return dyn_cast<RankedTensorType>(d.getType());
}
```

对 `tensor<8xf32>` 函数参数，第一段返回类型，第二段在 `!c` 处失败；对 `arith.constant 2.0 : f32`，第一段在类型转换处失败，第二段在 `!d` 处失败；对 `dense<2.0> : vector<8xf32>`，第二段能取到 dense，但最后一步仍失败。**元素集合、张量、均匀张量是三种不同的集合。** 此处返回的 `{}` 是空类型句柄，不是一个空张量。

## 二、先匹配全部输入，再物化常量

物化（materialization）就是把编译器手里的属性变成能被另一条指令引用的 SSA 值。真正补上的只有这一步：

```cpp
auto scalar = arith::ConstantOp::create(rewriter, c.getLoc(), scalarAttr);
Value input = scalar.getResult();
```

但把它写在第一次遇到常量的地方会出错。考虑 `%r = arith.addf %c, %arg : tensor<8xf32>`。`%c` 是重复常量，`%arg` 是普通张量参数。处理第一个输入时若已插入标量常量，处理第二个才发现无法证明各位置相同，返回 `failure()` 时 IR 已被修改。不能指望贪心驱动稍后清理无用代码来弥补失败路径。

```mermaid
flowchart TD
  A[检查根操作与结果类型] --> B{还有输入吗}
  B -->|有| C{输入来源}
  C -->|tt.splat| D[按原下标保存已有标量]
  C -->|重复数值常量| E[保存下标和属性]
  C -->|其余| X[失败：尚未改动 IR]
  D --> B
  E --> B
  B -->|没有| F[按下标物化所有待建常量]
  F --> G[创建标量计算]
  G --> H[按原结果类型 splat 并替换]
```

### 可以直接放进实验驱动的单结果版本

Pattern 是一条匹配和替换规则，根操作是当前尝试改写的那条指令。Pass 是在某个 IR 范围上运行的编译步骤；它可以把多条规则交给贪心驱动，让驱动反复尝试直到没有变化或达到限制。`PatternRewriter` 负责通知驱动哪些操作被插入、替换或删除。

下面把范围收窄到 `addf` 和 `cmpf`，便于逐条核对语义。本节使用单结果版本，后面会把它和驱动拼成一个实际可编译的文件。将下面整段保存为 `tt.cpp` 的第一部分。

```cpp
#include "mlir/Dialect/Utils/StructuredOpsUtils.h"
#include "mlir/IR/Matchers.h"
#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/Math/IR/Math.h"
#include "triton/Dialect/Triton/IR/Dialect.h"
#include "mlir/IR/PatternMatch.h"
#include "mlir/Interfaces/SideEffectInterfaces.h"
#include "mlir/Pass/Pass.h"
#include "mlir/Tools/mlir-opt/MlirOptMain.h"
#include "mlir/Transforms/GreedyPatternRewriteDriver.h"
#include "mlir/IR/BuiltinAttributes.h"
using namespace mlir;

struct Combine : OpTraitRewritePattern<OpTrait::Elementwise> {
  using OpTraitRewritePattern::OpTraitRewritePattern;
  LogicalResult matchAndRewrite(Operation *op,
                                PatternRewriter &rw) const override {
    if (!isa<arith::AddFOp, arith::CmpFOp>(op) ||
        !op->hasTrait<OpTrait::Scalarizable>() || !isPure(op) ||
        !op->getDiscardableAttrDictionary().empty())
      return failure();
    auto out = dyn_cast<RankedTensorType>(op->getResult(0).getType());
    if (!out || out.getEncoding() || !out.hasStaticShape() ||
        out.getNumElements() == 0)
      return failure();

    SmallVector<Value> args(op->getNumOperands());
    SmallVector<std::pair<unsigned, TypedAttr>> pending;
    for (auto [i, v] : llvm::enumerate(op->getOperands())) {
      auto t = dyn_cast<RankedTensorType>(v.getType());
      if (!t || t.getEncoding() || t.getShape() != out.getShape())
        return failure();
      if (auto s = v.getDefiningOp<triton::SplatOp>()) {
        args[i] = s.getSrc();
        continue;
      }
      auto c = v.getDefiningOp<arith::ConstantOp>();
      if (!c) return failure();
      auto d = dyn_cast<DenseElementsAttr>(c.getValue());
      if (!d || !d.isSplat()) return failure();
      auto a = dyn_cast<TypedAttr>(d.getSplatValue<Attribute>());
      if (!a || !arith::ConstantOp::isBuildableWith(a, t.getElementType()))
        return failure();
      pending.emplace_back(i, a);
    }

    for (auto [i, a] : pending)
      args[i] = arith::ConstantOp::create(rw, op->getLoc(), a).getResult();
    SmallVector<Type> types{out.getElementType()};
    Operation *inner = mlir::clone(rw, op, types, args);
    rw.replaceOpWithNewOp<triton::SplatOp>(op, out, inner->getResult(0));
    return success();
  }
};
```

逐行读时，先找到最后一个 `return failure()`。在它之前只填本地容器，在它之后才调用会修改 IR 的方法。`SmallVector` 是 LLVM 为短序列优化的容器；这里用带大小的构造函数分配槽位，而不是 `reserve`。后者只留容量，不会让 `args[i]` 成为合法访问。

用 `cmpf ogt, %c, %a` 手推一次。`ogt` 表示有序大于：任一输入为 NaN 时为假。比较不满足交换律，正好能发现错误的收集顺序。

| 时刻 | `args[0]` | `args[1]` | `pending` |
|---|---|---|---|
| 初始 | 空 | 空 | 空 |
| 读 `%c` | 空 | 空 | `(0, 2.0 : f32)` |
| 读 `%a` | 空 | `%x` | `(0, 2.0 : f32)` |
| 物化后 | `%two` | `%x` | 已消费 |

若把两类输入分别 `push_back` 后拼在一起，就可能得到 `%x > 2.0`。代入 `x = 1.0`，正确结果是 `true`，错误结果是 `false`，两份 IR 却都能通过类型验证。

### 为什么不能创建后再 `verify()` 试错？

`verify()` 检查 IR 是否满足定义，不检查改写前后对所有输入是否等价。失败还可能已经发出错误诊断；只擦除候选计算不会擦除先前物化的常量。这里改用以下证据：

- `Elementwise` 是 Trait（操作声明的公共特性），说明逐位置计算；`Scalarizable` 表明支持相应的标量形式。逐元素不自动保证有合法的同名标量形式。
- `isPure` 同时考虑可安全推测执行与无内存效果。只查 `isMemoryEffectFree` 不等于证明能任意移动计算。空张量、动态形状、带编码或带未分析附加属性的情况在这个实验中保守跳过。
- 两个具体操作都恰有两个输入、一个结果，没有内部区域或控制流后继。若改用 `MatchAnyOpTypeTag()`，在访问第 0 个结果前必须重新建立这些前提，也要排除零输入操作。
- 标量结果类型来自**输出**。`cmpf` 输入为 `f32`，输出却是 `i1`。最后复用完整的 `out`，而不是从第一个输入拼一个新类型。
- 本例使用带新类型和输入的 `mlir::clone`，保留比较谓词等操作信息。若用 `OperationState(loc, name, args, types, op->getAttrs())` 自行重建，必须另外核对原生 Properties 是否完整传递，以及依赖秩或布局的配置能否复用。后文会实际生成一个这样的字段。

### 逐个解释原分支里的三个 `continue`

试着把最初那个 `else if` 改造成只负责识别的函数。规定成功时恰好输出一种东西：已有标量，或者等待物化的属性。两个输出槽都没有值才代表不匹配。以下是上面 `for` 循环的另一种组织方式，不必追加进实验文件。

```cpp
struct ScalarSource {
  Value existing;
  TypedAttr literal;
};

FailureOr<ScalarSource> describe(Value v) {
  auto t = dyn_cast<RankedTensorType>(v.getType());
  if (!t) return failure();
  if (auto s = v.getDefiningOp<triton::SplatOp>())
    return ScalarSource{s.getSrc(), {}};
  auto c = v.getDefiningOp<arith::ConstantOp>();
  if (!c) return failure();
  auto d = dyn_cast<DenseElementsAttr>(c.getValue());
  if (!d || !d.isSplat()) return failure();
  auto a = dyn_cast<TypedAttr>(d.getSplatValue<Attribute>());
  if (!a || !arith::ConstantOp::isBuildableWith(a, t.getElementType()))
    return failure();
  return ScalarSource{{}, a};
}
```

`FailureOr<T>` 是“失败或一个 `T`”。两个 `{}` 出现在不同位置，第一个成功分支没有待建属性，第二个成功分支没有现存值。调用者仍需执行根操作和形状检查。将其放回循环，可以看到每个 `continue` 到底在证明什么：

```cpp
SmallVector<ScalarSource> sources;
for (Value v : op->getOperands()) {
  auto src = describe(v);
  if (failed(src)) return failure();  // 不能 continue
  sources.push_back(*src);
}
SmallVector<Value> scalars;
for (const ScalarSource &src : sources) {
  if (src.existing) {
    scalars.push_back(src.existing);
    continue;                          // 已给当前槽位提供一个值
  }
  auto c = arith::ConstantOp::create(rw, op->getLoc(), src.literal);
  scalars.push_back(c.getResult());    // 循环自然进入下一个输入
}
```

在纯检查循环中，识别成功后 `continue` 表示当前输入已通过；在收集循环中，必须先给当前槽位一个值才可以 `continue`；在识别失败处则该 `return failure()`。如果第一个参数在收集时被跳过，第二个参数就成了左操作数。即使碰巧碰到一个允许可变输入数量的操作，验证器未必能从数量上发现这个错误。

`arith::ConstantOp::isBuildableWith` 还回答了一个 `TypedAttr` 回答不了的问题：这个属性和请求的类型能不能交给 **arith 这个方言**创建常量？有类型是一个接口能力，某个具体操作接受它是另一项契约。若想接受其他方言的常量生产者，也可把生产者识别换成 `matchPattern(v, m_Constant(&dense))`，然后仍检查 `isSplat()`、标量属性和目标方言的构造条件。扩大匹配范围不等于允许把任何属性塞进 `arith.constant`。

### 从一个输出推广到两个：不能用第一个输出类型套所有结果

考虑无符号扩展加法，它同时返回低位和以及溢出标记。假设 `%u` 是反复出现的 `i32`，每个位置都加一。对于输入全是 `0xffffffff` 的情况，结果应是全零整数张量和全真的布尔张量。

```mlir
%sum, %carry = arith.addui_extended %lhs, %rhs
    : tensor<8xi32>, tensor<8xi1>
```

本篇驱动不会匹配它，因为根操作白名单只有 `addf` 和 `cmpf`。若单独确认了目标操作有合法的标量形式，结果数量固定且非零，各结果与输入的形状一致，可把单结果部分推广如下。注意在创建任何常量前收集 `types`：

```cpp
SmallVector<Type> types;
for (Type type : op->getResultTypes()) {
  auto t = dyn_cast<RankedTensorType>(type);
  if (!t || t.getEncoding() || t.getShape() != out.getShape())
    return failure();
  types.push_back(t.getElementType());
}
// 此处才执行前面的物化循环，得到 args。
Operation *inner = mlir::clone(rw, op, types, args);
SmallVector<Value> replacements;
for (auto [oldType, scalar] :
     llvm::zip_equal(op->getResultTypes(), inner->getResults())) {
  auto s = triton::SplatOp::create(rw, op->getLoc(), oldType, scalar);
  replacements.push_back(s.getResult());
}
rw.replaceOp(op, replacements);
```

`zip_equal` 按位置配对等长序列，它不会帮你推断如何补齐缺失的输出。手算时写出下标 0 对应 `tensor<8xi32> → i32 → tensor<8xi32>`，下标 1 对应 `tensor<8xi1> → i1 → tensor<8xi1>`。每一个替换值都必须满足原来该结果的所有使用点。`replaceOp` 替换的是一条操作的整组结果，不能只给它 `%sum` 再希望 `%carry` 自动保留。

### 拼出能运行的 Pass：是谁把 `op` 交给 `matchAndRewrite` 的？

把下段接在 `tt.cpp` 第一部分的 `struct Combine` 后面。我们特意保留一个观察常量的 `walk`，这样拿同一个二进制既能查属性，又能验证优化。

```cpp
namespace {
struct TensorAdds {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(TensorAdds)
  unsigned count = 0;
  explicit TensorAdds(Operation *root) {
    root->walk([&](arith::AddFOp a) {
      if (isa<RankedTensorType>(a.getType()))
        ++count;
    });
    llvm::errs() << "construct " << count << "\n";
  }
};

struct Lab : PassWrapper<Lab, OperationPass<ModuleOp>> {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(Lab)
  StringRef getArgument() const override { return "lab-reorder-broadcast"; }
  StringRef getDescription() const override { return "Sink splats and trace analysis"; }

  void runOnOperation() override {
    getOperation().walk([](arith::ConstantOp c) {
      auto &os = llvm::errs();
      os << "inputs=" << c->getNumOperands() << " result=" << c.getResult().getType()
         << " attr=" << c.getValue() << "\n";
      auto d = dyn_cast<DenseElementsAttr>(c.getValue());
      if (!d) return;
      os << "  n=" << d.getNumElements() << " elem=" << d.getElementType()
         << " fp=" << isa<DenseFPElementsAttr>(d) << " int=" << isa<DenseIntElementsAttr>(d)
         << " splat=" << d.isSplat();
      if (d.isSplat()) os << " one=" << d.getSplatValue<Attribute>();
      os << "\n";
    });
    unsigned before = getAnalysis<TensorAdds>().count;
    RewritePatternSet patterns(&getContext());
    patterns.add<Combine>(&getContext());
    if (failed(applyPatternsGreedily(getOperation(), std::move(patterns)))) {
      signalPassFailure();
      return;
    }
    unsigned cached = getAnalysis<TensorAdds>().count;
    getAnalysisManager().clear();
    unsigned fresh = getAnalysis<TensorAdds>().count;
    llvm::errs() << "before=" << before << " cached=" << cached
                 << " fresh=" << fresh << "\n";
  }
};
} // namespace

int main(int argc, char **argv) {
  DialectRegistry registry;
  registry.insert<func::FuncDialect, arith::ArithDialect,
                  math::MathDialect, triton::TritonDialect>();
  PassRegistration<Lab>();
  return failed(MlirOptMain(argc, argv, "Splat lab\n", registry));
}
```

从 `main` 向上读：

1. `registry.insert` 注册解析这份 IR 所需的方言。`PassRegistration<Lab>()` 则注册命令行可选的编译步骤。一个解决“读得懂哪些指令”，一个解决“认识哪些命令行选项”。
2. `OperationPass<ModuleOp>` 让 `Lab::getOperation()` 在这里指整个模块。`patterns.add<Combine>` 建立规则，`applyPatternsGreedily` 负责在模块内部寻找根操作。`matchAndRewrite` 的参数 `op` 因而是某条加法、比较等候选，不是这个模块本身。
3. 一个候选返回 `failure()` 表示“不适用”，驱动还会尝试其他规则或其他候选。驱动整体返回失败才进入 `signalPassFailure()`。把这两个层次搞反，程序里有一条普通张量加法就会令整个编译失败。
4. 成功路径把张量运算换成标量运算和一次 `tt.splat`。新的标量加法依然是 `arith.addf`，但它的结果不能转成 `RankedTensorType`，下一次匹配自然停止；新的 `tt.splat` 不在白名单中。这给了本规则一个简单的停止理由。
5. `TensorAdds` 在构造时扫描一次模块。第二次查询有可能复用缓存，所以示例特意在第三次前清除缓存来对照。这里的 `clear()` 是为了观察分析生命周期，不是每个 Pattern 都需要做的事。

使用 Bash，在一个新的实验目录里保存源文件。以下链接命令对应本地 Linux 静态库和已构建的 Triton IR 对象目录。`-I` 需要同时覆盖手写头文件、构建产生的 `.inc` 与 LLVM 头文件；只有 Python 包通常找不到后两者。

```bash
export LLVM_ROOT="$HOME/.triton/llvm/llvm-ubuntu-arm64"
export TRITON_SRC="$HOME/git/triton"
export TRITON_BUILD="$TRITON_SRC/debug"
L=$LLVM_ROOT; T=$TRITON_SRC; B=$TRITON_BUILD
"$L/bin/clang++" -std=c++20 -fno-rtti -fno-exceptions \
  -I"$T/include" -I"$B/include" -isystem "$L/include" tt.cpp \
  "$B"/lib/Dialect/Triton/IR/CMakeFiles/TritonIR.dir/*.o \
  -Wl,--start-group "$L"/lib/libMLIR*.a "$L"/lib/libLLVM*.a -Wl,--end-group \
  -lpthread -ldl -lz -lzstd -lm -o ttir-opt
./ttir-opt --lab-reorder-broadcast attrs.mlir
```

如果报 `Ops.h.inc file not found`，先查 `$B/include` 下是否已经生成对应文件；如果链接器报告找不到 `triton::SplatOp` 的符号，检查 `TritonIR.dir` 的对象文件以及 LLVM 版本是否匹配。安装路径不是优化算法的一部分，换机器时应替换成本地构建路径。

### 实验一：为什么优化后还看得见原常量？

把完整输入存成 `splat.mlir`。不要只粘贴四条算术指令：`%x` 和 `%y` 由函数入口块定义，四个返回值保留了我们要观察的使用链。

```mlir
module {
  tt.func @mixed(%x: f32, %y: tensor<8xf32>) -> (tensor<8xf32>, tensor<8xi1>, tensor<8xf32>, tensor<8xf32>) {
    %a = tt.splat %x : f32 -> tensor<8xf32>
    %c = arith.constant dense<2.0> : tensor<8xf32>
    %d = arith.constant dense<[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0]> : tensor<8xf32>
    %sum = arith.addf %a, %c : tensor<8xf32>
    %gt = arith.cmpf ogt, %c, %a : tensor<8xf32>
    %unknown = arith.addf %c, %y : tensor<8xf32>
    %vary = arith.addf %a, %d : tensor<8xf32>
    tt.return %sum, %gt, %unknown, %vary : tensor<8xf32>, tensor<8xi1>, tensor<8xf32>, tensor<8xf32>
  }
}
```

```bash
./ttir-opt --lab-reorder-broadcast splat.mlir
# 对照：另一条命令跑上游 Pass，并非本文实验驱动
"$TRITON_BUILD/bin/triton-opt" --triton-reorder-broadcast splat.mlir
```

实验驱动实测输出节选，省略长数组 `%cst_0` 的定义和函数外壳：

```mlir
%cst = arith.constant 2.000000e+00 : f32
%cst_1 = arith.constant dense<2.000000e+00> : tensor<8xf32>
%0 = tt.splat %arg0 : f32 -> tensor<8xf32>
%1 = arith.addf %arg0, %cst : f32
%2 = tt.splat %1 : f32 -> tensor<8xf32>
%3 = arith.cmpf ogt, %cst, %arg0 : f32
%4 = tt.splat %3 : i1 -> tensor<8xi1>
%5 = arith.addf %arg1, %cst_1 : tensor<8xf32>
%6 = arith.addf %0, %cst_0 : tensor<8xf32>
```

先读 `%3`：常量在左，谓词仍是 `ogt`。再读 `%4`：扩展的是比较结果，不是原浮点数。最后倒着追 `%5` 和 `%6`，它们仍分别使用张量常量和原 `tt.splat`。改写的是消费者，不是把生产者的每个使用点都改成标量。`%5` 中加数次序变了，是交换律允许的规范化，别把它当作 `cmpf` 也能换序的依据。

驱动另打印 `before=3 cached=3 fresh=2`。它统计的是张量加法：三条中只有一条被改写。中间的 3 是同一 Pass 里尚未清理的分析缓存，不是第二次遍历的结果。这个现象在[前一篇 SplatCombine 实验](/posts/mlir-splat-combine-pass-lab/)中专门讨论过。

扩充回归用例时可以按下表预测。两边都是常量时，常量折叠（编译时直接算出答案）可能抢先发生，不能要求一定打印两条标量常量和一条加法。

| 左输入 | 右输入 | 这条规则的判断 |
|---|---|---|
| `tt.splat` | `tt.splat` | 复用两个标量 |
| `tt.splat` | 重复 dense | 物化右侧 |
| 重复 dense | `tt.splat` | 物化左侧，用非交换运算测试 |
| 重复 dense | 重复 dense | 两者均可物化，也可能先折叠 |
| `tt.splat` | 非均匀 dense 或普通参数 | 拒绝 |
| 重复 dense | 普通参数 | 拒绝，检查失败前没有插入操作 |

## 三、从 `Operation *` 到 `getLhs()`：点号和箭头各查哪一层？

`Operation` 是通用 IR 节点，在 MLIR 中是 `final` 类。`arith::AddFOp` 并不继承它。具体操作是一个强类型包装，持有指向同一个节点的指针，知道第几个输入叫什么。

```mermaid
classDiagram
  OpState --> Operation : 持有指针
  OpState <|-- Op
  Op <|-- AddFOp
  Op <|-- ConstantOp
  Op <|-- SplatOp
  class Operation {
    getOperand(i)
    getResult(i)
    getAttr(name)
  }
  class OpState {
    getOperation()
    getLoc()
  }
  class AddFOp {
    getLhs()
    getRhs()
  }
  class ConstantOp {
    getValue()
  }
  class SplatOp {
    getSrc()
  }
```

```cpp
if (auto add = dyn_cast<arith::AddFOp>(op)) {
  assert(add.getOperation() == op);
  assert(add.getLhs() == add->getOperand(0));
  assert(add.getRhs() == op->getOperand(1));
}
```

`add.` 在包装类上找成员；`add->` 通过重载的箭头访问底层 `Operation`。没有复制计算。别把 `OpState`（已有节点的包装基类）与 `OperationState`（创建新节点前的构造数据）混为一谈。

### 用一个值区分定义、使用点和用户

```mlir
%a = arith.constant 2.0 : f32
%b = arith.addf %a, %a : f32
```

```graphviz
digraph Uses {
  node [shape=box];
  a [label="OpResult %a"];
  l [label="OpOperand #0"];
  r [label="OpOperand #1"];
  b [label="同一条 arith.addf"];
  a -> l; a -> r; l -> b; r -> b;
  {rank=same; l; r;}
}
```

设 `op` 指向加法。`getOperand(i)` 拿被引用的值，`getOpOperand(i)` 拿引用发生的槽位。两者的差别决定了你是在改一条边，还是在替换一个值的所有用途。

```cpp
assert(op->getOperand(0) == op->getOperand(1));
assert(&op->getOpOperand(0) != &op->getOpOperand(1));
Value a = op->getOperand(0);
for (OpOperand &use : a.getUses()) {
  llvm::outs() << use.getOwner()->getName() << " #"
               << use.getOperandNumber() << "\n";
  assert(use.get() == a);
}
```

输出包含 `arith.addf #0` 和 `arith.addf #1`，不依赖顺序。`getUsers()` 只给拥有这些使用点的操作，同一个用户可能出现两次。反向沿 `a.getDefiningOp()` 能找回常量。另一种 `Value` 是 Block Argument（块参数），例如函数入口的 `%x`，它没有定义操作。`v.getDefiningOp<triton::SplatOp>()` 已把“有定义者”和“定义者类型正确”合在一起了。

### 通用 Getter 速查：先决定要沿哪条边走

| 要查的信息 | 在 `Operation *op` 上调用 | 返回或注意事项 |
|---|---|---|
| 身份 | `getName()`、`getName().getStringRef()` | 名称对象、字符串视图，如 `arith.addf` |
| 来源 | `getDialect()`、`getContext()`、`getLoc()` | 方言、管理 IR 对象的上下文、源码位置；未注册方言需防空 |
| 输入值 | `getNumOperands()`、`getOperand(i)`、`getOperands()`、`getOperandTypes()` | 数量、`Value`、输入范围、类型范围 |
| 输入槽 | `getOpOperand(i)`、`getOpOperands()` | `OpOperand &`、使用槽位集合 |
| 输出 | `getNumResults()`、`getResult(i)`、`getResults()`、`getResultTypes()` | 数量、`OpResult`、结果范围、类型范围 |
| 使用关系 | `getUses()`、`getUsers()` | 汇总所有输出；指定结果时用 `getResult(i).getUses()` |
| 命名属性 | `getAttrs()`、`getAttrDictionary()`、`getAttr("value")` | 名值对、字典、单个属性，缺失时检查空句柄 |
| 指定表示 | `getAttrOfType<DenseElementsAttr>("value")` | 名称或类型不匹配都取不到 |
| 存储视图 | `getPropertiesAsAttribute()`、`getDiscardableAttrs()`、`getDiscardableAttr(name)` | 固有数据的属性表示、附加属性集合、指定附加项 |
| 向内 | `getNumRegions()`、`getRegion(i)`、`getRegions()` | 操作拥有的区域 |
| 向外 | `getBlock()`、`getParentRegion()`、`getParentOp()` | 所在块、所在区域、直接父操作 |
| 祖先 | `getParentOfType<ModuleOp>()` | 向外跨层查找最近匹配者 |
| 相邻指令 | `getPrevNode()`、`getNextNode()` | 同一块里的前后节点，边界为空 |
| 控制流 | `getNumSuccessors()`、`getSuccessor(i)`、`getSuccessors()` | 显式后继块数量、`Block *`、后继集合 |

`Operation` 不能统一提供“我的结果类型”这个单数概念。`func.return` 没有结果，`arith.addui_extended` 同时产生和与溢出位。强类型包装能借助单结果 Trait 提供 `getType()`；写通用规则则先检查数量，再取 `getResult(i).getType()`。

Region（区域）装着 Block（基本块），块有参数和有序的操作序列。以 `scf.if` 为例，两个分支在不同区域；`scf.yield` 把该分支算出的值交回外层。

```mlir
%r = scf.if %cond -> (i32) {
  scf.yield %a : i32
} else {
  scf.yield %b : i32
}
```

```cpp
for (Region &region : op->getRegions())
  for (Block &block : region)
    for (Operation &nested : block)
      llvm::outs() << nested.getName() << "\n";
```

这里只打印直接包含的操作，这个例子是两次 `scf.yield`。反过来，从 `yield` 调 `getParentOp()` 是 `scf.if`，而 `getParentOfType<func::FuncOp>()` 可以继续越过它找到外围函数。再看 `cf.cond_br %cond, ^bb1, ^bb2`：这条分支在块末尾，没有下一条同块指令，却有两个后继块。物理顺序、嵌套关系、控制流图（CFG）和 SSA 数据依赖是四种不同关系。

### 对照官方操作和 Triton 操作推断专用 Getter

ODS（Operation Definition Specification，操作定义规范）用 `.td` 文件声明字段和约束。TableGen 是读取这些声明的语言和工具体系，`mlir-tblgen` 根据展开后的记录生成 C++。字段名往往能预测 Getter，返回类型则要看约束。

| 操作 | 读法 | 容易忽略的地方 |
|---|---|---|
| `arith.addf` | `getLhs()`、`getRhs()`、`getResult()`、`getFastmath()` | `getFastmathAttr()` 取原属性，浮点优化标志会影响语义 |
| `arith.constant` | `getValue()`、`getValueAttr()`、`getResult()` | 前两个在这里都是带类型的属性，第三个才是值 |
| `arith.cmpf` | `getPredicate()`、`getPredicateAttr()`、`getLhs()`、`getRhs()` | 前者可与 `arith::CmpFPredicate::OGT` 比较，后者用于传递属性 |
| `arith.select` | `getCondition()`、`getTrueValue()`、`getFalseValue()` | 对应第 0、1、2 个输入 |
| `memref.load` | `getMemRef()`、`getIndices()`、`getMemRefType()` | `memref` 是内存引用；二维访问 `%buf[%i,%j]` 的下标是一个范围 |
| `scf.for` | `getLowerBound()`、`getUpperBound()`、`getStep()`、`getInitArgs()` | 是循环外传入的值，不是循环体参数 |
| `tt.splat`、`tt.broadcast` | `getSrc()`、`getResult()` | 前者从标量扩展，后者可把 `2×1` 张量扩为 `2×4`，不保证所有位置相同 |
| `tt.load` | `getPtr()`、`getMask()`、`getOther()`、`getCache()`、`getEvict()`、`getIsVolatile()` | 指针、可选掩码与替代值、缓存及驱逐策略、易变标记 |
| `tt.addptr` | `getPtr()`、`getOffset()`、`getResult()` | 基址与偏移都是值 |
| `tt.make_tensor_descriptor` | `getBase()`、`getShape()`、`getStrides()`、`getPadding()` | 本地 `TritonOps.td` 的步长是 `Variadic<I64>`，不要按别的版本猜额外字段 |

`Variadic` 表示零到多个，如 `for (Value i : load.getIndices())`；`Optional` 表示零或一个，如 `if (Value mask = load.getMask())`。多个可变段还需要知道各段边界，不能简单假设“最后一个输入就是 other”。

有些 Getter 体现的是语义，不止是重命名。看循环：

```mlir
%sum = scf.for %i = %lb to %ub step %step
    iter_args(%acc = %init) -> (f32) {
  %next = arith.addf %acc, %x : f32
  scf.yield %next : f32
}
```

`getInitArgs()` 是 `%init`，`getRegionIterArgs()` 是 `%acc`，`getInductionVar()` 是 `%i`，即 `getBody()->getArgument(0)`。`getBody()` 给循环体块，`getRegion()` 给包含它的区域，`getResults()` 才是循环外的 `%sum`。第一次迭代把 `%init` 绑定给 `%acc`，后续迭代接收上一次的 `%next`。

另一个检验点是 `func.func @add(%a: f32, %b: f32) -> f32` 的函数定义。设 `f` 是 `func::FuncOp`：

```cpp
f.getSymName();          // add
f.getFunctionType();     // (f32, f32) -> f32
f.getNumArguments();     // 2
f.getArgument(0);        // 入口块参数 %a（有函数体时）
f->getNumOperands();     // 0
f.getResultTypes();      // 签名中有一个 f32
f->getResultTypes();     // 定义函数的这条操作没有 SSA 输出
```

这里 `.` 和 `->` 连同名方法的答案都不同。签名在说“调用函数会得到什么”，底层节点在说“定义函数这一步产生了什么”。

### 阅读生成源码一：`getLhs()` 为什么取一个范围的第一个元素？

前面用 `getOperand(0)` 解释过 `getLhs()`。如果真去看生成文件，会发现它没有直接写 `getOperand(0)`。先借用第五节生成的 `ScoreOps.h.inc`，找到 `class AddOp : public ...`，向下读三段方法：

```cpp
std::pair<unsigned, unsigned> getODSOperandIndexAndLength(unsigned index) {
  return {index, 1};
}
::mlir::Operation::operand_range getODSOperands(unsigned index) {
  auto [start, length] = getODSOperandIndexAndLength(index);
  return getOperation()->getOperands().slice(start, length);
}
::mlir::TypedValue<::mlir::RankedTensorType> getLhs() {
  return ::llvm::cast<::mlir::TypedValue<::mlir::RankedTensorType>>(
      *getODSOperands(0).begin());
}
```

把表达式从里面往外剥。令底层的输入序列为 `[%a, %b]`，调用 `getLhs()`：

| 步骤 | 临时结果 | 这一步在做什么 |
|---|---|---|
| `getODSOperandIndexAndLength(0)` | `{0,1}` | 第 0 组从物理槽 0 起，占一个槽 |
| `.slice(0,1)` | `[%a]` | 在原序列上切出长度为 1 的视图，第二个参数是长度 |
| `.begin()` | 指向该组第一个槽的迭代器 | 还没有得到 `Value` |
| `*...begin()` | `%a` | 取出这个槽引用的值 |
| `cast<TypedValue<RankedTensorType>>` | 仍是 `%a` | 用 ODS 已验证的类型约束提供更具体的静态视图 |

为什么先切片？因为 ODS 的第几个**字段组**和底层第几个**实际操作数**并不总是一一对应。二元加法恰好每组长度为 1，`getRhs()` 才等于 `getOperand(1)`。再看 `Value.h` 中两个版本的 `getType()`：

```cpp
// Value
Type getType() const { return impl->getType(); }
// 带具体类型参数 Ty 的值包装
Ty getType() const { return llvm::cast<Ty>(Value::getType()); }
```

`auto lhs = add.getLhs()` 保留后者，`Value lhs = add.getLhs()` 则只能在 `Value` 的静态接口里查找。`auto` 没有在运行时猜类型，它保留了生成器写出来的 C++ 返回类型。把 `AnyRankedTensor` 放宽到 `AnyType` 后，即使输入文件一个字都没改，原来的 `.getType().getShape()` 也可能不再编译。这是在修改方言定义时应当同时检查调用方的原因。

### 阅读生成源码二：`tt.load` 的可选参数究竟怎么定位？

比较下列三条独立的 load。`%p` 是指针张量，`%m` 为逐元素布尔掩码，`%other` 是掩码为假时的替代值。这里假设变量已由外部定义。

```mlir
%a = tt.load %p : tensor<8x!tt.ptr<f32>>
%b = tt.load %p, %m : tensor<8x!tt.ptr<f32>>
%c = tt.load %p, %m, %other : tensor<8x!tt.ptr<f32>>
```

按字段顺序，三组永远叫 `ptr`、`mask`、`other`。但这三条指令只分别拥有 1、2、3 个实际输入。不存在的输入不会在底层数组里保留一个空槽。打开 Triton 构建目录的 `Ops.cpp.inc`，本版实现为：

```cpp
std::pair<unsigned, unsigned>
LoadOp::getODSOperandIndexAndLength(unsigned index) {
  ::llvm::ArrayRef<int32_t> sizeAttr = getProperties().operandSegmentSizes;
  unsigned start = 0;
  for (unsigned i = 0; i < index; ++i)
    start += sizeAttr[i];
  return {start, sizeAttr[index]};
}
```

这里的 `AttrSizedOperandSegments` Trait 描述了操作数按段记录长度的方案。`operandSegmentSizes` 是每一段的长度，而非起始下标。第 `k` 段从前 `k` 段长度之和开始。手算三遍：

| 实际数组 | 分段长度 | 组 1 的 `(start,length)` | 组 2 的 `(start,length)` |
|---|---|---|---|
| `[%p]` | `[1,0,0]` | `(1,0)` | `(1,0)` |
| `[%p,%m]` | `[1,1,0]` | `(1,1)` | `(2,0)` |
| `[%p,%m,%other]` | `[1,1,1]` | `(1,1)` | `(2,1)` |

```graphviz
digraph Segments {
  node [shape=box];
  ptr [label="字段组 0：ptr"];
  mask [label="字段组 1：mask"];
  other [label="字段组 2：other"];
  p [label="槽 0：%p"];
  m [label="槽 1：%m"];
  empty [label="结尾：长度为 0 的视图",style=dashed];
  ptr -> p [label="(0,1)"];
  mask -> m [label="(1,1)"];
  other -> empty [label="(2,0)",style=dashed];
  {rank=same; ptr; mask; other;}
  {rank=same; p; m; empty;}
}
```

图中画的是第二行 `[%p,%m]`。虚线框是范围边界，不是第三个 SSA 槽位。

在第一行，`start == 1` 等于数组长度。取从结尾开始的空范围合法，直接访问 `getOperand(1)` 却越界。再看 `Ops.h.inc`，为什么同样是生成 Getter，`getMask()` 比加法多了一个条件：

```cpp
::mlir::TypedValue<::mlir::Type> getMask() {
  auto operands = getODSOperands(1);
  return operands.empty() ? ::mlir::TypedValue<::mlir::Type>{}
      : ::llvm::cast<::mlir::TypedValue<::mlir::Type>>(*operands.begin());
}
```

`if (Value m = load.getMask())` 判断的是有没有这个输入，**不是**判断运行时的掩码全真还是全假。即使 `%m` 是全假的张量，`if` 仍会进入。要证明元素全假，还要继续查定义和常量内容，正好回到第一节。

### 阅读生成源码三：同叫 `getShape`，为什么有时返回 SSA 值？

`memref.load %buffer[%i, %j]` 的 `getIndices()` 给出两个值。因为下标可以运行时求得，ODS 写的是 `Variadic<Index>:$indices`。同理，本版 `tt.make_tensor_descriptor` 将底层地址、形状和步长建模为 SSA 输入，而 `padding` 是配置。现在比较三种写法：

```cpp
for (Value dim : desc.getShape()) {
  llvm::outs() << dim.getType() << "\n";
  if (auto c = dim.getDefiningOp<arith::ConstantOp>())
    llvm::outs() << c.getValue() << "\n";
}
for (Value stride : desc.getStrides())
  llvm::outs() << stride.getType() << "\n";
```

| 表达式 | 形状信息在哪儿 | 遍历时拿到什么 |
|---|---|---|
| `tensorTy.getShape()` | 张量类型 | `int64_t`，动态维可能是哨兵值 |
| 自定义 `DenseI64ArrayAttr:$shape` 的 `getShape()` | 静态配置属性 | 整数数组视图，可拿来构造另一份配置 |
| 描述符操作的 `getShape()` | 可变长操作数组 | `Value`，可能要到运行时才知道具体大小 |

不要把第一个的动态哨兵当作实际长度，也不要把第三个 `Value` 的 `getType()` 当成尺寸值。`%n : i32` 告诉你长度用 32 位整数表达，并没有告诉你它是 8 还是 1024。

### 用一个函数把四条访问路径串起来

```mlir
module {
  func.func @twice(%x: f32) -> f32 {
    %two = arith.constant 2.0 : f32
    %a = arith.addf %x, %two : f32
    %b = arith.mulf %a, %a : f32
    return %b : f32
  }
}
```

设回调拿到了 `arith::MulFOp mul`。下面四段分别先走到使用者、生产者、父节点和相邻节点。先预测每行输出，再读注释。

```cpp
for (Operation *u : mul.getResult().getUsers())
  llvm::outs() << u->getName() << "\n";            // func.return
Value a = mul.getLhs();
auto add = a.getDefiningOp<arith::AddFOp>();
if (!add) return;
llvm::outs() << add->getName() << "\n";            // arith.addf
llvm::outs() << add->getParentOp()->getName() << "\n"; // func.func
llvm::outs() << add->getPrevNode()->getName() << "\n"; // arith.constant
llvm::outs() << bool(add.getLhs().getDefiningOp());    // 0
llvm::outs() << bool(add.getRhs().getDefiningOp());    // 1
```

上面直接解引用父节点和前驱节点只针对给定输入。通用代码要判空。现在把另一条无关指令插到加法和乘法之间：`mul->getPrevNode()` 改变，`mul.getLhs().getDefiningOp()` 仍是加法。再让 `%a` 同时被第二个乘法使用，`a.getUses()` 的长度会增加，定义位置仍然唯一。想找可融合的生产者，必须沿 SSA 走；想检查是否跨过了带副作用的指令，还要单独分析顺序和控制流。

## 四、自己生成 Getter：用五个字段定义只有两个输入的操作

现在把读源码的方向反过来。假设要为一个教学用计算引擎定义 `score` 方言，先看实验中 `score-opt` 实际打印的操作（换行排版）：

```mlir
%1 = "score.compute"(%0, %0)
  <{axis = 0 : i64, enable_relu = true, mode = 2 : i32}>
  {score.estimated_cycles = 100 : i64}
  : (tensor<8xf32>, tensor<8xf32>) -> tensor<8xf32>
```

这是通用语法：带引号的操作名后是输入列表，尖括号中是 Properties 的属性化表示，接着是附加属性字典，冒号后是输入到结果的类型签名。这里没有给 `score.compute` 定制简写语法。

```tablegen
let arguments = (ins AnyRankedTensor:$lhs, AnyRankedTensor:$rhs,
                     I64Attr:$axis, BoolAttr:$enable_relu, I32Prop:$mode);
let results = (outs AnyRankedTensor:$output);
```

`ins`、`outs` 是这两个 DAG 表达式的头，后面是有名字的参数。这里 DAG 指 TableGen 组织参数的树状表达式，并不是运行时的 SSA 数据流。冒号左边决定约束，右边 `$` 后面是字段名。即便写 `I32:$my_attribute` 它仍是一个 SSA 输入。

| 声明 | 如何传数据 | 本版具体 Op 的 Getter |
|---|---|---|
| `AnyRankedTensor:$lhs`、`$rhs` | Operand，引用已有 SSA 值 | `getLhs()`、`getRhs()` 返回 `TypedValue<RankedTensorType>` |
| `I64Attr:$axis` | Attribute，整数属性句柄 | `getAxisAttr()` 取 `IntegerAttr`，`getAxis()` 返回 `uint64_t` |
| `BoolAttr:$enable_relu` | Attribute，布尔属性句柄 | `getEnableReluAttr()`、`getEnableRelu()` |
| `I32Prop:$mode` | Property，原生字段 | `getMode()` 返回 `int32_t` |
| `AnyRankedTensor:$output` | Result，定义新 SSA 值 | `getOutput()` |

这解释了两处 C++ 差异。第一，`getAxis()` 不是天然的有符号轴号。如果允许 `-1` 表示最后一维，要设计好符号语义，例如明确从 `getAxisAttr().getValue().getSExtValue()` 取有符号解释，再检查边界。第二，`auto lhs = op.getLhs()` 保留强类型，能写 `lhs.getType().getShape()`；先赋给普通 `Value`，静态返回类型就退回 `Type`，必须重新 `dyn_cast<RankedTensorType>`。运行时张量没有变，变的是编译器从 C++ 声明中知道的信息。

### 为什么不把所有整数都写成 I32？

| 写法 | 当前操作怎么读 | 可以由上游运行时计算吗 | 建立 SSA 使用边吗 |
|---|---|---|---|
| `I32:$mode` | `Value`，文本中为 `%mode` | 可以 | 是 |
| `I32Attr:$mode` | `IntegerAttr` 或转换后的整数 | 不可以 | 否 |
| `I32Prop:$mode` | 原生整数成员 | 不可以 | 否 |

`%mode = arith.constant 2 : i32` 即使编译时已知，传给下一条指令的 `%mode` 仍然是 Operand。反过来，若比较模式是固定的 `ogt`，就没有必要让它占一个输入槽。通用优化能沿 SSA 跟踪使用、传播常量、删除无用定义；固定配置则由操作自身解释。

Attribute 通常是由 `MLIRContext` 管理、不可变且相同内容可共享的对象。改变一个操作的属性通常是换句柄，不是把所有共享者的属性内容一起改掉。Property 允许操作拥有自己的存储，例如一个原生整数，并提供转换成属性以便打印、解析的机制。

**字段的声明类别和底层存储位置是两个问题。** 采用 Properties 存储的操作也可以把固有 Attribute 的句柄放进结构体。上面的操作可以这样理解（不是生成代码原文）：

```cpp
struct Properties {
  IntegerAttr axis;
  BoolAttr enable_relu;
  int32_t mode;
};
```

```graphviz
digraph Storage {
  node [shape=box];
  op [label="score.compute"];
  inputs [label="2 个输入槽\n%0, %0"];
  props [label="Properties"];
  dict [label="附加字典\nscore.estimated_cycles"];
  handles [label="属性句柄\naxis / enable_relu"];
  native [label="原生整数\nmode"];
  op -> inputs; op -> props; op -> dict;
  props -> handles; props -> native;
}
```

固有属性（inherent）由操作定义，例如比较谓词；附加属性（discardable）不属于该操作固有字段，例如示例中的周期估计。不要仅凭 `<{...}>` 就推断里面全是 `I32Prop`，也别以为 `getAttrs()` 等价于整个原生结构体。复制或改写时还要判断附加信息在新操作上是否仍成立。

设计时可以先问：运行时才知道的地址、循环次数用 Operand；固定轴、舍入模式、分块参数优先用 Attribute；确实要原生存储时再选 Property。类型里已有的形状和元素类型直接推导，不再存第二份。依赖调度、硬件配置或整张图的估计值，通常更适合交给 Analysis（对 IR 计算并缓存的分析结果）。

`arguments` 外还有 `results`、`regions` 和 `successors`。例如 `let regions = (region AnyRegion:$body);` 生成区域访问器 `getBody()`，`let successors = (successor AnySuccessor:$dest);` 生成目标块访问器 `getDest()`。后继应放在满足控制流要求的终结操作上，不要为了得到 Getter 给普通加法随意加后继。

### 拆开文本语法：为什么 `getNumOperands()` 不是 `arguments` 的长度？

把三条操作都写成通用形式，暂时忽略自定义打印器如何省略默认配置。以下是数据布局的对照；各工具版本可能多打印默认属性。

```mlir
%two = "arith.constant"() <{value = 2.0 : f32}> : () -> f32
%sum = "arith.addf"(%x, %two) : (f32, f32) -> f32
%r = "score.compute"(%a, %b)
  <{axis = 0 : i64, enable_relu = true, mode = 2 : i32}>
  : (tensor<8xf32>, tensor<8xf32>) -> tensor<8xf32>
```

先遮住尖括号，只读双引号后那对圆括号。第一行空、第二行两个、第三行两个，这就是三条操作各自的 SSA 输入数量。再遮住圆括号，读尖括号：第一行有 `value`，第三行有三个配置。把冒号右侧 `(输入类型) -> 结果类型` 看作对前面值的类型说明，别再把它数成一组新输入。

从第三行追到 `.td`，`AnyRankedTensor` 在 `ins` 位置声明一个输入，在 `outs` 位置声明一个结果。`I64Attr` 属于属性约束，`I32Prop` 属于 Property 定义。`ins` 这个词指操作定义的参数集合，并不是“全部塞进 `getOperands()`”。如果还分不清，试着给同一个字段 `$mode` 写三个互斥的版本：

```tablegen
// 三个不同操作，各自只有一个 arguments 字段。
def Score_RuntimeOp : Score_Op<"runtime"> {
  let arguments = (ins I32:$mode);
}
def Score_ConfigOp : Score_Op<"config"> {
  let arguments = (ins I32Attr:$mode);
}
def Score_NativeOp : Score_Op<"native"> {
  let arguments = (ins I32Prop:$mode);
}
```

这是可另加进 `.td` 来观察生成文件的练习，下面主实验不依赖它们。三个类都能有 `getMode()`，但第一个能写 `getMode().getDefiningOp()`，第二个能写 `getModeAttr()`，第三个可以从 `getProperties().getMode()` 读原生字段。若要让命令行工具解析这三个新操作，除了重新生成还要把类加入 `addOperations`。

一个更实际的决策是“归约轴能否是输入”。如果规定编译时就知道轴，就能在验证时把 `axis` 与输入秩比较，并静态推导结果类型。如果轴可能由上游运算产生，必须通过 SSA 输入传递。哪怕当前测试中 `%axis` 恰好来自 `arith.constant`，其他合法程序仍可能传入运行时值。此时要么保守推导类型，要么设计额外运行时检查，不能把上游常量当作这类操作永远满足的承诺。

### 从一个 `-1` 追踪四条读取路径

先看第八节可执行的 `--inspect-score` 在一个具体节点上的结果。它只把前面 `axis` 改为 `-1 : i64`，故意用一个最高位为 1 的输入暴露转换差异。`score.compute` 在这里是字段实验，没有定义负轴是否有效的业务限制。

```text
operands=2 results=1
axis=18446744073709551615 signed=-1 relu=1 mode=2
props={axis = -1 : i64, enable_relu = true, mode = 2 : i32}
attrs={axis = -1 : i64, enable_relu = true, score.estimated_cycles = 100 : i64}
discardable={score.estimated_cycles = 100 : i64}
lookup axis=1 mode=0
slot 0: tensor<8xf32> from score.add
slot 1: tensor<8xf32> from score.add
```

请在输出中圈出三个不对称之处：`axis` 能在 `props` 和 `attrs` 里都找到，`mode` 只在 `props` 里，`score.estimated_cycles` 则只在后两种字典视图里。下面逐行解释这些现象是怎么产生的。

**第一条路径：`getAxis()` 的返回值是怎么来的？**

```cpp
// ScoreOps.h.inc，ComputeOp 内部
::mlir::IntegerAttr getAxisAttr() {
  return ::llvm::cast<::mlir::IntegerAttr>(getProperties().axis);
}
uint64_t getAxis();

// ScoreOps.cpp.inc
uint64_t ComputeOp::getAxis() {
  auto attr = getAxisAttr();
  return attr.getValue().getZExtValue();
}
```

`getProperties().axis` 是存储成员，`getAxisAttr()` 把它作为 `IntegerAttr` 返回。`IntegerAttr::getValue()` 得到 `APInt`，它保存指定位宽的整数字位。最后 `getZExtValue()` 按无符号方式读出。`i64` 的 64 个 1 可以解释为有符号的 `-1`，也可以解释为 `2^64 - 1`，即本次输出的 `18446744073709551615`。两条读取路径没有改变存储中的任何一位。

去 `mlir/IR/CommonAttrConstraints.td` 搜 `def I64Attr`，本版写的是：

```tablegen
def I64Attr : TypedSignlessIntegerAttrBase<
    I64, "uint64_t", "64-bit signless integer attribute">;
```

所以不能从名字中有 `I64` 就推断 C++ Getter 一定返回 `int64_t`。若规定负轴从末尾数，可以在**确认有秩**后这样写：

```cpp
int64_t axis = getAxisAttr().getValue().getSExtValue();
int64_t rank = getLhs().getType().getRank();
if (axis < -rank || axis >= rank)
  return emitOpError("axis out of range: ") << axis << " for rank " << rank;
if (axis < 0) axis += rank;
```

对 `tensor<2x4xf32>`，`rank=2`，合法区间 `[-2,2)`；`-1` 归一为 1，`-2` 归一为 0，`2` 与 `-3` 拒绝。零秩张量没有可选轴，上述区间为空。如果方言规定不支持负轴，应明确拒绝，不要悄悄替调用者取模。

**第二条路径：`getMode()` 为什么没有 `getModeAttr()`？**

```cpp
int32_t getMode() { return getProperties().getMode(); }
void setMode(int32_t newMode) { getProperties().setMode(newMode); }
```

这里是原生字段。`getPropertiesAsAttribute()` 能把整个结构转换成打印和解析需要的属性表示，所以 `mode = 2 : i32` 出现在 `props` 中。可序列化为属性，不等于生成器一定为这个字段建立了同名的固有 Attribute 查询入口。

**第三条路径：`op->getAttr("mode")` 为什么返回空？**

打开 `Operation.h`，先读通用层，再读 `ScoreOps.cpp.inc` 的具体分派。以下返回路径来自本地版本：

```cpp
Attribute getAttr(StringRef name) {
  if (getPropertiesStorageSize()) {
    if (std::optional<Attribute> inherentAttr = getInherentAttr(name))
      return *inherentAttr;
  }
  return attrs.get(name);
}
```

```cpp
std::optional<mlir::Attribute> ComputeOp::getInherentAttr(
    ::mlir::MLIRContext *ctx, const Properties &prop, llvm::StringRef name) {
  if (name == "axis") return prop.axis;
  if (name == "enable_relu") return prop.enable_relu;
  return std::nullopt;
}
```

```mermaid
flowchart TD
  A[按名字查 getAttr] --> B{有 Properties 存储吗}
  B -->|有| C{具体 Op 认识这个固有属性名吗}
  C -->|axis 或 enable_relu| D[返回固有属性句柄]
  C -->|未命中| E[回到普通字典]
  B -->|无| E
  E --> F{字典命中吗}
  F -->|周期估计| G[返回附加属性]
  F -->|本例的 mode| H[返回空句柄]
  I[具体操作 getMode] --> J[直接读取原生 int32_t]
```

当名字是 `axis`，第二段命中第一条返回，第一段随即返回属性。名字是 `mode` 时，第二段没有对应分支，返回 `std::nullopt`，第一段退回普通字典查找；字典里只有周期估计，所以返回空。`getAttrOfType<IntegerAttr>("mode")` 只是在这条路径后面再做类型判断，无法把未找到的字段变出来。注意 `std::optional<Attribute>` 还区分“没有这种固有字段”和“认识该固有字段，但可选属性当前为空”，不要把这两个层次提前折叠成一次非空判断。

**第四条路径：为什么 `attrs` 里又能看到附加信息？**

`getAttrDictionary()` 提供可见命名属性的字典视图，`getDiscardableAttrDictionary()` 只取附加部分。对照实测，假定把 `getAttrs()` 中每一个名字和值都抄进新的 `OperationState`，你抄到了 `axis`、`enable_relu`、周期估计，却漏了 `mode`。更糟的是，即使抄到了周期估计，换成标量计算之后这个估计还可靠吗？所以重写时需要逐项回答：哪些固有信息必须保留、哪些依赖形状的字段要重新推导、哪些附加信息应该失效。这也解释了第二节为何没有把任意自定义操作都放进标量化白名单。

## 五、从空文件到 `score::AddOp`：TableGen 究竟继承了什么？

下面独立构建第二个程序，不依赖第一节的 Triton 对象文件。先准备一个空目录，将下面的完整文件保存为 `ScoreOps.td`。第六节检查它生成的 C++，第八节再链接成 `score-opt`。如果只想看 Trait 展开，生成阶段就够了，甚至不需要 C++ 链接器。

下面按源文件顺序拆解 `ScoreOps.td`。`include` 引入官方定义；`def` 建立一条具体记录（Record），`class` 定义可复用的记录模板，`let` 为已有字段赋值。

```tablegen
include "mlir/IR/OpBase.td"
include "mlir/IR/Properties.td"

def Score_Dialect : Dialect {
  let name = "score";
  let cppNamespace = "::score";
}
class Score_Op<string mnemonic, list<Trait> extra = []>
    : Op<Score_Dialect, mnemonic, extra>;

def TensorContract : NativeOpTrait<"ScoreTensorResult">;
class Score_TensorOp<string mnemonic, list<Trait> extra = []>
    : Score_Op<mnemonic, !listconcat([TensorContract], extra)> {
  let results = (outs AnyRankedTensor:$output);
}
class Score_BinaryOp<string mnemonic, list<Trait> extra = []>
    : Score_TensorOp<mnemonic, extra> {
  let arguments = (ins AnyRankedTensor:$lhs, AnyRankedTensor:$rhs);
  let extraClassDeclaration = [{
    ::mlir::Type getInputElementType();
  }];
  let extraClassDefinition = [{
    ::mlir::Type $cppClass::getInputElementType() {
      return getLhs().getType().getElementType();
    }
  }];
}
def Score_AddOp : Score_BinaryOp<"add", [Commutative]> {
  let hasVerifier = 1;
}
def Score_SubOp : Score_BinaryOp<"sub">;
def Score_ComputeOp : Score_TensorOp<"compute"> {
  let arguments = (ins AnyRankedTensor:$lhs, AnyRankedTensor:$rhs,
                       I64Attr:$axis, BoolAttr:$enable_relu, I32Prop:$mode);
}
// Intentionally weaker ODS constraint to isolate the trait check.
def Score_ProbeOp : Score_Op<"probe", [TensorContract]> {
  let results = (outs AnyType:$output);
}
```

### 先生成，暂时不编译：把 TableGen 和 C++ 错误分开

把这一段保存为 `generate.sh`，从 `ScoreOps.td` 所在目录运行 `source generate.sh`。用 `source` 是因为后续命令要继续使用里面的 `L` 和 `out`。每次运行都创建一个新目录；不要混用上一次实验的旧头文件和这次的新实现。

```bash
L=${LLVM_ROOT:-$HOME/.triton/llvm/llvm-ubuntu-arm64}
export LLVM_ROOT="$L"
out=$(mktemp -d)
gen() {
  "$L/bin/mlir-tblgen" -I "$L/include" ScoreOps.td "-gen-$1" -o "$out/$2.inc"
}
gen dialect-decls Dialect.h
gen dialect-defs Dialect.cpp
gen op-decls ScoreOps.h
gen op-defs ScoreOps.cpp
"$L/bin/mlir-tblgen" -I "$L/include" -print-records ScoreOps.td > "$out/records.txt"
grep -nE 'class AddOp :|getLhs\(|getAxis\(|getMode\(' "$out/ScoreOps.h.inc"
grep -nE 'getInputElementType|verifyInvariants' "$out/ScoreOps.cpp.inc"
```

`gen op-decls ScoreOps.h` 先由 Bash 把 `$1` 换成 `op-decls`、`$2` 换成 `ScoreOps.h`，形成 `-gen-op-decls` 和 `ScoreOps.h.inc`。这跟 `.td` 中 `$lhs` 的命名、`$cppClass` 的替换都不是同一套语法。`-print-records` 则只让 TableGen 展开记录，并不生成 C++ 操作类。我们有意同时留下两份证据：记录里有什么、生成器最终取用了什么。

### 第一次读 `.td`，从官方 `Op` 的三个形参开始

在 `mlir/IR/OpBase.td` 中查到的外壳是：

```tablegen
class Op<Dialect dialect, string mnemonic, list<Trait> props = []> {
  Dialect opDialect = dialect;
  string opName = mnemonic;
  // 省略其他字段
  list<Trait> traits = props;
  code extraClassDeclaration = ?;
  code extraClassDefinition = ?;
}
```

这里有个容易被前一节带偏的名字：形参 `props` 的类型是 `list<Trait>`，不是第四节的原生 `Properties` 结构体。`?` 表示尚未初始化，具体记录可以通过 `let` 设置。`Score_Op` 把第一个实参固定为自定义的 `Score_Dialect`，所以 `Score_Op<"add">` 展开为 `Op<Score_Dialect, "add", []>`。`mnemonic` 是助记符，`name = "score"` 给出方言前缀，合起来得到 IR 操作名 `score.add`；`cppNamespace` 决定类属于 `::score`。

继续区分三个经常长得很像的名字：`Score_AddOp` 是记录名，`score.add` 是运行时 IR 名，`score::AddOp` 是生成的 C++ 类名。把 `"add"` 改为 `"plus"` 不等于把所有 C++ 调用都改成 `PlusOp`。要确认结果，先查记录的 `opName`，再查头文件的 `class AddOp` 与 `getOperationName()`。

`include` 只是引入定义；`class Score_BinaryOp` 声明了一套可复用布局，并不直接注册指令。到了 `def Score_AddOp`，TableGen 才有一条具体记录可交给生成器。查看 `$out/records.txt` 中从 `def Score_AddOp {` 到配对右括号的内容，摘出本版实际字段：

```text
string opName = "add";
dag arguments = (ins AnyRankedTensor:$lhs, AnyRankedTensor:$rhs);
dag results = (outs AnyRankedTensor:$output);
bit hasVerifier = 1;
list<Trait> traits = [TensorContract, Commutative];
```

`arguments` 来自二元层，`results` 来自张量层，`hasVerifier` 在具体叶子上设置，`traits` 是多层计算得到的字段。生成器看到的是一条已经展开的记录。

为什么把 `TensorContract` 固定在中间层？将来 `score.store` 或 `score.yield` 可以没有结果。如果根类就规定必须有一个张量输出，这两个操作也会被错误拦截。实验里的 `score.compute` 直接复用单张量输出层，自己声明五个字段；`score.sub` 与 `score.add` 共享二元布局，但减法没有交换律。

```mermaid
flowchart TD
  O[官方 Op] --> S[Score_Op：固定方言]
  S --> T[Score_TensorOp：一个张量结果和 TensorContract]
  T --> B[Score_BinaryOp：两个输入和推导方法]
  B --> A[Score_AddOp：交换律和专用验证]
  B --> M[Score_SubOp]
  T --> C[Score_ComputeOp：自定义配置]
  S --> P[Score_ProbeOp：故意放宽输出类型]
```

这张图画的是 `.td` 的复用关系。TableGen 先展开记录，再为每个具体 `def` 生成 C++ 类；它不会照图创建一棵 C++ 继承树。因此没有可直接 `dyn_cast<Score_BinaryOp>` 的同名 C++ 基类。

### 手算一次 `!listconcat`，再故意丢一个参数

TableGen 的 `!` 引出内建运算符（Bang Operator），`!listconcat` 是拼接，`!not` 才是取反。把上面的 `add` 从叶子向根代入：

```text
Score_BinaryOp<"add", [Commutative]>
→ Score_TensorOp<"add", [Commutative]>
→ Score_Op<"add", !listconcat([TensorContract], [Commutative])>
→ Op<Score_Dialect, "add", [TensorContract, Commutative]>
```

`Score_BinaryOp` 不必再写 `TensorContract`，它只要把自己的 `extra` 转发给父类。若希望二元层额外固定一个已定义的 `BinaryInput`，把父类实参改成 `!listconcat([BinaryInput], extra)`。展开后就是 `[TensorContract, BinaryInput, Commutative]`。

| 二元层调用父类的方式，假定收到 `[Commutative]` | 最终显式 Trait 列表 |
|---|---|
| `Score_TensorOp<mnemonic>` | `TensorContract`；父类使用自己的默认值 |
| `Score_TensorOp<mnemonic, extra>` | `TensorContract, Commutative` |
| `Score_TensorOp<mnemonic, [BinaryInput]>` | `TensorContract, BinaryInput`；丢了叶子参数 |
| `Score_TensorOp<mnemonic, !listconcat([BinaryInput], extra)>` | 三者都在 |

再比较两种看似等价的父类：

```tablegen
class ByDefault<string m, list<Trait> more = [TensorContract]>
    : Score_Op<m, more>;
class Always<string m, list<Trait> more = []>
    : Score_Op<m, !listconcat([TensorContract], more)>;
```

省略第二个参数时，两者相同。显式传 `[]` 时，前者变空，后者仍有 `TensorContract`；传 `[Commutative]` 时，前者只有交换律，后者两者都有。**继承字段、传递模板实参、拼接列表是三件事。** 普通 `let traits = [...]` 还可能直接覆盖继承字段。部分新版 TableGen 支持 `let append traits = [...]` 或 `let prepend traits = [...]`，分别追加到末尾和开头；要先确认工具版本，本文实验只依赖显式拼接。

### 做两次破坏性对照，但只改临时副本

下面这组例子有一个容易答错的问题：如果把 `TensorContract` 写成张量层的默认参数，`Score_SubOp` 没有显式传入任何额外 Trait，它会保留这个默认值吗？不要只看最末尾的 `def`，要看**直接调用张量层的是谁**。

```bash
python3 - "$out" <<'PY'
import pathlib, sys
out = pathlib.Path(sys.argv[1])
s = pathlib.Path('ScoreOps.td').read_text()
(out / 'Lost.td').write_text(s.replace(
    'Score_TensorOp<mnemonic, extra>', 'Score_TensorOp<mnemonic>'))
(out / 'Default.td').write_text(s.replace(
    'class Score_TensorOp<string mnemonic, list<Trait> extra = []>',
    'class Score_TensorOp<string mnemonic, list<Trait> extra = [TensorContract]>')
    .replace('!listconcat([TensorContract], extra)', 'extra'))
PY
for f in ScoreOps.td "$out/Lost.td" "$out/Default.td"; do
  printf '\n%s\n' "$f"
  "$L/bin/mlir-tblgen" -I "$L/include" -print-records "$f" |
    awk '/^def Score_(Add|Sub)Op / {name=$2} name && /list<Trait> traits =/ {print name,$0; name=""}'
done
```

本地展开结果，省略其他自动推导的结构特性：

| 文件 | `Score_AddOp.traits` | `Score_SubOp.traits` |
|---|---|---|
| 原文件 | `[TensorContract, Commutative]` | `[TensorContract]` |
| `Lost.td` | `[TensorContract]` | `[TensorContract]` |
| `Default.td` | `[Commutative]` | `[]` |

第一份副本还给出了 `warning: unused template argument: Score_BinaryOp:extra`。二元层接收参数却不使用它，因此加法的交换律被丢掉。张量层本身仍会拼接固定列表，所以 `TensorContract` 还在。

第二份副本里最该解释的是右下角的 `[]`。`Score_SubOp` 省略的是**二元层**的实参，于是二元层取默认值 `extra=[]`。它调用的是 `Score_TensorOp<"sub", []>`，已经显式传入空列表。张量层的默认值根本没有机会被选择。若此时继续编译 C++，`AddOp::verify()` 里调用的 `getOutputElementType()` 也会因失去 Trait 而不可用。先看记录就能定位原因，不必等链接或解析用户 IR。

### 如果要给整个根类加公共特性，应该改哪一层？

假设一组操作确实都满足 `Common`，二元层另外需要 `Binary`。下面 `Common`、`Binary` 是占位的 Trait 记录名，示意如何分工，不要和主实验一起重复定义 `Score_Op`。

```tablegen
class Score_Op<string m, list<Trait> more = []>
    : Op<Score_Dialect, m, !listconcat([Common], more)>;
class Score_TensorOp<string m, list<Trait> more = []>
    : Score_Op<m, !listconcat([TensorContract], more)>;
class Score_BinaryOp<string m, list<Trait> more = []>
    : Score_TensorOp<m, !listconcat([Binary], more)>;
class Score_UnaryOp<string m, list<Trait> more = []>
    : Score_TensorOp<m, more>;
```

| 具体操作经哪条路径加入 | 最终列表 |
|---|---|
| `Score_Op<"store">` | `[Common]` |
| `Score_UnaryOp<"exp">` | `[Common, TensorContract]` |
| `Score_BinaryOp<"sub">` | `[Common, TensorContract, Binary]` |
| `Score_BinaryOp<"add", [Commutative]>` | `[Common, TensorContract, Binary, Commutative]` |

每层只列自己的增量，根层当然也能固定追加。但不要把“固定追加”理解为语言级不可覆盖：后代仍能重新赋值 `let traits = [...]`。这是一种基类设计约定，不是禁止子类修改字段的权限机制。

本机还实际跑了 `let append` 的最小例子。把下面保存为 `Append.td`，运行 `"$L/bin/mlir-tblgen" -print-records Append.td`，`Derived` 的 `xs` 为 `[1, 2]`。

```tablegen
class Base { list<int> xs = [1]; }
def Derived : Base { let append xs = [2]; }
```

换成 `let prepend xs = [2];` 目标是 `[2, 1]`，普通 `let xs = [2];` 则覆盖为 `[2]`。同理可以在继承后的 `traits` 字段上追加。拼接顺序从“父层固定项在前”变为“已有条目在前”，验证器之间存在依赖时不要只看集合里有哪些名字，还应检查顺序和依赖声明。

还有一些常用表达式，读 Triton 的 `.td` 时可以在纸上先求值：

```tablegen
def Demo {
  list<int> xs = [1, 2, 3, 4];
  list<int> twice = !foreach(x, xs, !mul(x, 2)); // [2, 4, 6, 8]
  list<int> big = !filter(x, xs, !gt(x, 2));     // [3, 4]
  int first = !head(xs);                          // 1
  list<int> rest = !tail(xs);                     // [2, 3, 4]
  bit nonempty = !not(!empty(xs));                 // 1
  int n = !if(nonempty, !size(xs), 0);             // 4
  string fullName = "score." # "add";             // score.add
}
```

同一套语法还有 `!add`、`!sub`、`!shl`、`!eq`、`!and`、`!or`、`!range` 和 `!strconcat`。例如 `!if(isCommutative, [Commutative], [])` 在生成期选择列表，不会给硬件增加一次分支。不要把 `Commutative` 当作优化提示随意添加：它是允许交换输入的语义承诺，本实验假设教学加法满足该条件。

## 六、两个 extraClass 字段分别把代码放在哪里？

`extraClassDeclaration` 和 `extraClassDefinition` 是 MLIR ODS 规定的字段名，不是 TableGen 语言关键字。可以像下面这样查根定义和生成结果：

```bash
grep -nE 'class Op<|extraClass|hasVerifier|dag arguments' "$LLVM_ROOT/include/mlir/IR/OpBase.td"
grep -nE 'getInputElementType' "$out"/*.inc
```

`let` 只能设置已有字段。自行定义 `code myExtraFunction` 可以让 TableGen 认识该记录字段，但若生成器不读取它，最终 C++ 仍不会多出方法。`[{ ... }]` 包的是代码文本，TableGen 处理外层记录，里面的 C++ 语法最终由 C++ 编译器检查。

```mermaid
flowchart TD
  T[ScoreOps.td] --> G[mlir-tblgen]
  G -->|gen-op-decls| H[ScoreOps.h.inc：类内声明]
  G -->|gen-op-defs| C[ScoreOps.cpp.inc：类外实现]
  H --> M[main.cpp 包含生成文件]
  C --> M
  R[C++ Trait 模板] --> M
  M --> L[编译和链接 score-opt]
  L --> V[读取 check.mlir 并执行验证]
```

`generate.sh` 除了生成方言声明和定义，还做了这两步：

```bash
"$LLVM_ROOT/bin/mlir-tblgen" -I "$LLVM_ROOT/include" ScoreOps.td \
  -gen-op-decls -o "$out/ScoreOps.h.inc"
"$LLVM_ROOT/bin/mlir-tblgen" -I "$LLVM_ROOT/include" ScoreOps.td \
  -gen-op-defs -o "$out/ScoreOps.cpp.inc"
```

看实测生成文件。头文件里 `AddOp` 和 `SubOp` 各有一份 `::mlir::Type getInputElementType();`。实现文件中 `$cppClass` 已分别替换成具体类名：

```cpp
::mlir::Type AddOp::getInputElementType() {
  return getLhs().getType().getElementType();
}
::mlir::Type SubOp::getInputElementType() {
  return getLhs().getType().getElementType();
}
```

同一查询有三种放法：

| 写法 | 最后出现在哪里 | 适合什么 |
|---|---|---|
| 在 `extraClassDeclaration` 中连函数体一起写 | `.h.inc` 的类内 | 简单 Getter；通常隐式 `inline`，改动可能让许多包含方重编译 |
| 只在该字段声明，在手写 `.cpp` 定义 | 头文件声明和独立编译单元 | 复杂验证、硬件推导；重依赖放在实现文件，便于断点导航 |
| 类内声明加 `extraClassDefinition` | `.h.inc` 声明、`.cpp.inc` 类外定义 | 同一模板为多个具体类生成各自实现 |

C++ 的 `inline` 规则不保证优化器把调用展开。只写 `extraClassDefinition` 也不能凭空新增类成员：没有类内声明通常在编译期报“不匹配任何声明”。反过来，声明了又被调用，却没给出定义，通常在链接期才报 `undefined reference`。

举个无需额外存属性的类内实现，把它加在已有的 `extraClassDeclaration` 中即可：

```cpp
::llvm::ArrayRef<int64_t> getOutputShape() {
  return getOutput().getType().getShape();
}
int64_t getStaticElementCount() {
  auto t = getOutput().getType();
  return t.hasStaticShape() ? t.getNumElements() : ::mlir::ShapedType::kDynamic;
}
```

`getOutputShape()` 的数据已经由结果类型管理。再存一个 `shape` 属性反而会产生新问题：某次重写只更新了结果类型，两个形状互相矛盾，谁才是真值？

### 用同一个函数试三种写法，而不是只对比文件名

以主实验的 `getInputElementType()` 为基准。它已经用第三种方式生成了两个类外定义。下面的变体应当**替换**原有两段 `extraClass...`，不是附加到已有定义后。

**变体 A：把函数体放进类内。**

```tablegen
let extraClassDeclaration = [{
  ::mlir::Type getInputElementType() {
    return getLhs().getType().getElementType();
  }
}];
```

重新生成后，在 `.h.inc` 中可以看到函数体，在 `.cpp.inc` 中不再有这份类外定义。类内定义默认具有 `inline` 语义，这让多个编译单元包含同一份头文件定义成为可能。它没有要求优化器消除调用。类内函数若使用新的硬件描述类型，所有包含这个头的翻译单元也必须能读懂这些声明。

**变体 B：头文件只承诺接口，源文件提供实现。**

```tablegen
let extraClassDeclaration = [{
  ::mlir::Type getInputElementType();
}];
```

```cpp
// 放在包含生成头文件之后，位于全局作用域
mlir::Type score::AddOp::getInputElementType() {
  return getLhs().getType().getElementType();
}
mlir::Type score::SubOp::getInputElementType() {
  return getLhs().getType().getElementType();
}
```

这里为什么手写两次？因为 `Score_BinaryOp` 只是一条 TableGen 模板，没有一个可供链接的 `score::BinaryOp::getInputElementType`。如果两个类需要复杂且一致的推导，可以让各自成员转调同一个普通 C++ 函数。若 `SubOp` 的声明从未被使用，缺定义不一定立即报错；真正产生符号引用才容易在链接期暴露。

**变体 C：保留主实验的 `$cppClass`。** 当 `mlir-tblgen` 处理 `Score_AddOp` 时生成 `AddOp::getInputElementType`，处理 `Score_SubOp` 时生成另一份 `SubOp::getInputElementType`。占位符替换发生在生成期，不是 C++ 模板运行时多态。若只留下 `extraClassDefinition`，编译器看见 `AddOp::getInputElementType()` 时却在类声明里找不到它。`verify()` 是容易混淆的例外：若设了 `hasVerifier = 1`，生成器已经代为声明，不能再手工重复声明一次。

调试时用失败阶段反推问题：`let` 名字拼错优先查 `.td` 记录；`no declaration matches` 同时对照 `.h.inc` 和类外定义；`undefined reference` 则要确认定义存在且对应目标文件参加了链接。把三者统称为“TableGen 没生成 Getter”会在错误的文件里排查很久。

## 七、Trait 从字符串到 C++ 模板：`cast` 的前提谁保证？

在 `ScoreOps.td` 故意让两个名字不同：

```tablegen
def TensorContract : NativeOpTrait<"ScoreTensorResult">;
```

左边是 `.td` 列表中用的记录名，字符串是默认 `::mlir::OpTrait` 命名空间下的 C++ 模板名。下面是本机 `ScoreOps.h.inc` 的 `AddOp` 基类列表，去掉命名空间前缀并换行：

```cpp
class AddOp : public Op<AddOp,
    OpTrait::ZeroRegions, OpTrait::OneResult,
    OpTrait::OneTypedResult<RankedTensorType>::Impl,
    OpTrait::ZeroSuccessors, OpTrait::NOperands<2>::Impl,
    OpTrait::OpInvariants, OpTrait::ScoreTensorResult,
    OpTrait::IsCommutative> {
  // ...
};
```

实际列表比手算的两个长。`OneResult` 和 `NOperands<2>::Impl` 来自结构，`OpInvariants` 接入生成的约束检查，`TensorContract` 变成 `ScoreTensorResult`，`Commutative` 变成 `IsCommutative`。搜索 `TensorContract` 找不到 C++ 类并不说明 Trait 丢了。

再读 `OpDefinition.h`。下面是省略细节的 C++ 结构：

```cpp
template<class Concrete, template<class> class... Traits>
class Op : public OpState, public Traits<Concrete>... {};
```

具体类把自己作为参数交给父模板，称为 CRTP（奇异递归模板模式）。`...` 把模板包逐项展开，于是 `AddOp` 间接继承了 `ScoreTensorResult<AddOp>`，可以直接调用它的公有 Getter。运行时没有按字符串寻找 `getOutputElementType` 的过程。

### `this->getOperation()` 为什么不会递归调用自己？

实际 `OpDefinition.h` 中有两个同名方法。为了看清查找路径，保留下面三个片段，省略无关成员：

```cpp
// OpState
Operation *getOperation() { return state; }
Operation *operator->() const { return state; }

// TraitBase<ConcreteType, TraitType> 的 protected 成员
Operation *getOperation() {
  auto *concrete = static_cast<ConcreteType *>(this);
  return concrete->getOperation();
}

// Op<ConcreteType, Traits...>
using OpState::getOperation;
```

站在 `ScoreTensorResult<AddOp>` 的成员函数里，`this` 指向 Trait 子对象，不是直接指向底层 IR 的 `Operation *`。`this->getOperation()` 先找到依赖基类 `TraitBase` 的辅助函数。里面的 `static_cast<ConcreteType *>(this)` 把子对象指针调整回包装对象 `AddOp *`。`concrete->getOperation()` 在具体包装的继承链里查找，`Op` 用 `using OpState::getOperation` 引入了真正取 `state` 的版本，最终返回底层节点。

```text
ScoreTensorResult<AddOp>::getOutputElementType()
  → getScoreResultType()
    → TraitBase 的 getOperation()
      → static_cast<AddOp *>(this)
        → OpState::getOperation() → Operation *
          → getResult(0) → getType() → cast<RankedTensorType>
    → getElementType()
```

要区分两个转换：`static_cast<AddOp *>` 根据 C++ 模板继承关系在包装对象内部调整指针；`cast<RankedTensorType>` 使用的是 MLIR 类型系统，要求目标 IR 的结果确实是有秩张量。前者能编译，不意味着后者的 IR 前提已成立。

配套 `main.cpp` 中的完整 Trait：

```cpp
namespace mlir::OpTrait {
template <typename Concrete>
class ScoreTensorResult : public TraitBase<Concrete, ScoreTensorResult> {
public:
  static LogicalResult verifyTrait(Operation *op) {
    if (op->getNumResults() != 1)
      return op->emitOpError("requires exactly one result");
    Type t = op->getResult(0).getType();
    if (!isa<RankedTensorType>(t))
      return op->emitOpError("requires a ranked tensor result, got ") << t;
    return success();
  }
  RankedTensorType getScoreResultType() {
    return cast<RankedTensorType>(this->getOperation()->getResult(0).getType());
  }
  Type getOutputElementType() { return getScoreResultType().getElementType(); }
};
} // namespace mlir::OpTrait
```

`this->` 让编译器在依赖模板参数的基类中查找 `getOperation()`。`cast` 只是使用前提，不会替我们建立前提。要先验证结果数量再访问第 0 个，否则连报错的代码自己都可能越界。

对于 `Score_TensorOp`，`(outs AnyRankedTensor:$output)` 已规定恰好一个有秩张量。本版 `AnyType` 接受任意非 token 类型，`AnyTensor` 不要求已知秩，`Optional<AnyRankedTensor>` 还允许零个，`Variadic<AnyRankedTensor>` 允许零到多个。只有当前固定声明同时保证数量和类型。约束最终会变成 C++ 布尔检查；读到 `CPred` 时，可以把 `$_self` 理解为生成器待替换的被检查对象。

为什么 Trait 还要检查一遍？因为可以绕过公共基类，直接引用这个 Trait。为此专门添加探针：

```tablegen
def Score_ProbeOp : Score_Op<"probe", [TensorContract]> {
  let results = (outs AnyType:$output);
}
```

`%a = "score.probe"() : () -> i32` 满足这个宽松的 ODS 声明，却违反 Trait 的承诺。若 Trait 只在封闭的单结果基类里使用，重复验证可权衡；若可独立使用，最好由它保护自己的假设。

最后检查包含顺序和注册。Trait 模板必须在包含生成类之前可见。实验把它写在同一个 `.cpp` 前部，拆成头文件时应先 `#include "ScoreTraits.h"`。

```cpp
#include "Dialect.h.inc"
#define GET_OP_CLASSES
#include "ScoreOps.h.inc"
#include "Dialect.cpp.inc"
#define GET_OP_CLASSES
#include "ScoreOps.cpp.inc"

void score::ScoreDialect::initialize() {
  addOperations<AddOp, SubOp, ComputeOp, ProbeOp>();
}
```

`GET_OP_CLASSES` 选择生成文件中操作类相关的部分。再由 `DialectRegistry` 注册 `func::FuncDialect` 和 `score::ScoreDialect`，传给 `MlirOptMain`。如果只允许未注册方言解析文本而不真正注册这些操作，就不能指望框架知道我们的验证规则。

## 八、`hasVerifier = 1` 到底开启了什么？用四次失败定位

假设教学加法接受 `f16`、`bf16`、`f32`，两路输入元素类型必须相同，而输出可以不同。`f16` 和 `bf16` 都占 16 位，但指数和尾数分配不同，不能用位宽相同代替类型相同。三个 `AnyRankedTensor` 都通过时，这条关联约束仍可能失败。

`let hasVerifier = 1;` 让生成器为 `AddOp` 声明专用 `verify()`，不是开启整个 MLIR 验证系统。这个实验把实现写在 `main.cpp`：

```cpp
LogicalResult score::AddOp::verify() {
  auto lhs = getInputElementType();
  auto rhs = getRhs().getType().getElementType();
  auto supported = [](Type t) { return t.isF16() || t.isBF16() || t.isF32(); };
  if (lhs != rhs)
    return emitOpError("requires identical input element types, got ")
           << lhs << " and " << rhs;
  if (!supported(lhs) || !supported(getOutputElementType()))
    return emitOpError("requires f16, bf16 or f32 elements");
  return success();
}
```

这里 `getInputElementType()` 来自 `extraClassDefinition`，`getRhs()` 来自 ODS 输入字段，`getOutputElementType()` 来自 Trait。一个函数同时用到三种生成或复用机制。没有使用 `SameOperandsAndResultType`，因为它会把合法的 `f16 + f16 → f32` 一并拒绝。例子只演示元素类型契约，未定义广播规则；若硬件不支持广播，还应明确验证形状关系。

| 左输入 | 右输入 | 输出 | 判定依据 |
|---|---|---|---|
| `f16` | `f16` | `f32` | 允许不同输出精度 |
| `bf16` | `bf16` | `f16` | 同样允许 |
| `f16` | `bf16` | `f32` | 输入元素类型不同 |
| `i32` | `i32` | `f32` | 输入不在支持集合 |
| `f32` | `f32` | `i8` | 输出不在支持集合 |

若把 `hasVerifier` 放在 `Score_BinaryOp`，`AddOp`、`SubOp` 都要有实现。可以给两者分别写 `.cpp`，或在同一个 `extraClassDefinition` 中再加 `$cppClass::verify()`。声明已由开关生成，不必自己再声明。仅实现 Trait 的 `verifyTrait()` 不需要这个开关。

### `AnyRankedTensor` 如何变成一条具体错误消息？

首先在 `CommonTypeConstraints.td` 找到这两层：

```tablegen
def AnyRankedTensor : RankedTensorOf<[AnyType]>;
class RankedTensorOf<list<Type> allowedTypes, list<Pred> preds = [],
                     string summary = "ranked tensor">
  : ShapedContainerType<
      allowedTypes, And<!listconcat([IsRankedTensorTypePred], preds)>,
      summary, "::mlir::RankedTensorType">;
```

`[AnyType]` 描述允许的**元素类型**，并没有放宽容器必须有秩的要求。`IsRankedTensorTypePred` 固定加入谓词列表，外层 `And` 表示都要成立。第四个字符串同时告诉生成器应使用什么 C++ 类型。这样，同一个声明一头影响 `getLhs()` 的静态返回类型，一头影响验证器接受的 IR。

再看 `AddOp::verifyInvariantsImpl()`。本版为左右两组输入分别生成循环，然后重新把下标初始化为零来验证输出。下面摘取左输入和输出两段，省略右输入的同构部分：

```cpp
{
  unsigned index = 0; (void)index;
  auto valueGroup0 = getODSOperands(0);
  for (auto v : valueGroup0) {
    if (::mlir::failed(__mlir_ods_local_type_constraint_ScoreOps1(
            *this, v.getType(), "operand", index++)))
      return ::mlir::failure();
  }
  // getODSOperands(1) 继续使用同一个 index
}
{
  unsigned index = 0; (void)index;
  auto valueGroup0 = getODSResults(0);
  for (auto v : valueGroup0) {
    if (::mlir::failed(__mlir_ods_local_type_constraint_ScoreOps1(
            *this, v.getType(), "result", index++)))
      return ::mlir::failure();
  }
}
```

为什么它不直接调用 `getLhs().getType()`？前面的 Getter 内部已经使用带前提的强制转换。验证器此刻恰好要证明这个前提，所以先拿普通值组，再检查每个值的实际类型。`index++` 给当前元素传旧下标，再为下一个元素递增。两条输入全通过后，`index` 已变成 2，但结果用新作用域重新从 0 开始，因此错误消息写 `result #0`，不是 `result #2`。

继续搜索生成的局部函数名。其编号是实现细节，不宜硬编码。把本版嵌套的匿名函数展开成早返回，等价逻辑可读成：

```cpp
bool ok = isa<RankedTensorType>(type) &&
          !isa<TokenType>(cast<ShapedType>(type).getElementType());
if (!ok)
  return op->emitOpError(valueKind) << " #" << valueIndex
      << " must be ranked tensor of any non-token type values, but got " << type;
```

这里也能看到版本细节：本版 `AnyType` 排除 token。对 `i32`，左侧已经为假，`&&` 的短路规则保证右侧不会强转；对 `tensor<?x8xf32>`，有秩且元素为 `f32`，这里通过，至于能否用于静态形状重写由 Pattern 再决定。**IR 合法、满足某个硬件约束、适合一次特定优化**是三种不同的判断。

### 三个名字相似的入口，实际调用了谁？

先别看示意图，直接打开生成文件。本版 `ScoreOps.cpp.inc` 的关键分支如下，重新排版：

```cpp
::llvm::LogicalResult AddOp::verifyInvariants() {
  if (::mlir::succeeded(verifyInvariantsImpl()) && ::mlir::succeeded(verify()))
    return ::mlir::success();
  return ::mlir::failure();
}
::llvm::LogicalResult ProbeOp::verifyInvariants() {
  return verifyInvariantsImpl();
}
```

这说明本版 `add.verifyInvariants()` 不止检查 ODS，还调用自定义 `verify()`。但 `probe.verifyInvariants()` 只走生成的约束实现。若用它代替框架验证，就可能漏掉正想测试的 `TensorContract`。版本变化时，以生成文件和 `OpDefinition.h` 为准。

再找 `OpDefinition.h` 中**带 `Operation *` 参数的静态函数**，它和上面无参成员不是同一个函数：

```cpp
// Op<ConcreteType, Traits...> 中的关键逻辑，省略静态断言
static LogicalResult verifyInvariants(Operation *op) {
  return failure(
      failed(op_definition_impl::verifyTraits<Traits<ConcreteType>...>(op)) ||
      failed(cast<ConcreteType>(op).verify()));
}
```

继续追 `verifyTraits`，可以回答“我没在 `.td` 里声明 `verifyTrait`，框架怎么知道它存在？”下面是 `OpDefinition.h` 中检测和调用的核心结构：

```cpp
template <typename T, typename... Args>
using has_verify_trait = decltype(T::verifyTrait(std::declval<Operation *>()));
template <typename T>
using detect_has_verify_trait = llvm::is_detected<has_verify_trait, T>;

template <typename T>
LogicalResult verifyTrait(Operation *op) {
  if constexpr (detect_has_verify_trait<T>::value)
    return T::verifyTrait(op);
  else
    return success();
}
template <typename... Ts>
LogicalResult verifyTraits(Operation *op) {
  return success((succeeded(verifyTrait<Ts>(op)) && ...));
}
```

`decltype` 在不实际执行表达式的情况下检查表达式是否能成立。`std::declval<Operation *>()` 为这一检查提供假想参数，不会创建一个真的操作。`if constexpr` 让编译器为具有静态验证钩子的 Trait 保留调用，为没有钩子的 Trait 生成直接成功分支。`NativeOpTrait` 使模板进入类型参数包；是不是有验证逻辑，由 C++ 端进一步检测。没写 `hasVerifier` 不会让这段检测消失。

最后一行是 C++ 折叠表达式。假设只有三个 Trait `A`、`B`、`C`，可手动读成：

```cpp
return success(succeeded(verifyTrait<A>(op)) &&
               succeeded(verifyTrait<B>(op)) &&
               succeeded(verifyTrait<C>(op)));
```

这一次 `&&` 参与的是处理用户 IR 时的实际判断。`A` 失败则后两项都不会运行。再看上一段框架函数，那里是 `failed(...) || failed(...)`，虽然符号方向相反，结果一样：任一 Trait 失败就不会继续调用操作自己的 `verify()`。所以不要在某个后置钩子中补做前置结构检查，也不要把“断点没有进我的 verify”直接归因于注册失败。

生成列表中的 `OpInvariants` 把 `verifyInvariantsImpl()` 接到 Trait 验证序列中。后面的 `ScoreTensorResult` 再执行自己的检查，最后调用具体操作的 `verify()`。如果没有自定义版本，本版 `OpState` 提供受保护的默认成功钩子，外部代码不能据此假定每个包装类都有可公开调用的 `.verify()`。

| 调用 | 做什么 | 不要用它做什么 |
|---|---|---|
| `add.verify()` | 直接运行手写规则 | 不能指望它先验证槽位数量和类型 |
| `add.verifyInvariants()` | 运行该版本生成的成员函数 | 不能代替全部 Trait、区域、SSA 检查 |
| `mlir::verify(op)` | 通过 `mlir/IR/Verifier.h` 启动框架验证，默认递归 | 不能证明优化等价，也不验证传入子树之外的整个程序 |

要检查跨块的支配关系（在 SSA 控制流区域里，定义必须在到达使用点的每条相关路径上可用），应选包含这些块的外层操作作验证根。只传一条新建的加法，检查范围不足。

```mermaid
flowchart TD
  A[框架验证入口] --> B[结构 Trait：数量等]
  B --> C[ODS 字段约束]
  C --> D[一般 Trait 和接口验证]
  D --> E[操作自定义 verify]
  E --> F[递归检查内部 IR]
  F --> G[依赖区域内容的 verifyRegionTrait]
  G --> H[操作自定义 verifyRegions]
```

图中只画成功路径和主要钩子的相对顺序，省略通用结构及支配性检查的内部调度。需要读取内部操作已经验证过的内容时，用 `verifyRegionTrait()` 或 `hasRegionVerifier = 1` 对应的 `verifyRegions()`。普通 `create()` 不保证立即跑完整验证，Getter 也不会在每次调用前重验。解析器通常会验证，Pass 管理器还可以配置在各 Pass 后验证。

### 组装 `main.cpp`：把生成类、观察 Pass 和验证对照接起来

前面分别解释了每一块。下面给出完整的单文件版本，直接保存，不要再把前面零散定义重复粘贴进来。`--inspect-score` 负责第四节的字段观察；`--compare-verifiers` 在进入普通命令行驱动之前单独处理，目的是绕开解析器默认验证，构造一个尚未验证的节点，仅比较两个验证入口。

```cpp
#include "mlir/IR/Verifier.h"
#include "mlir/Pass/Pass.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/IR/Builders.h"
#include "mlir/IR/OpImplementation.h"
#include "mlir/Tools/mlir-opt/MlirOptMain.h"
using namespace mlir;

namespace mlir::OpTrait {
template <typename Concrete>
class ScoreTensorResult : public TraitBase<Concrete, ScoreTensorResult> {
public:
  static LogicalResult verifyTrait(Operation *op) {
    if (op->getNumResults() != 1)
      return op->emitOpError("requires exactly one result");
    Type t = op->getResult(0).getType();
    if (!isa<RankedTensorType>(t))
      return op->emitOpError("requires a ranked tensor result, got ") << t;
    return success();
  }
  RankedTensorType getScoreResultType() {
    return cast<RankedTensorType>(this->getOperation()->getResult(0).getType());
  }
  Type getOutputElementType() { return getScoreResultType().getElementType(); }
};
} // namespace mlir::OpTrait
#include "Dialect.h.inc"
#define GET_OP_CLASSES
#include "ScoreOps.h.inc"
#include "Dialect.cpp.inc"
#define GET_OP_CLASSES
#include "ScoreOps.cpp.inc"

void score::ScoreDialect::initialize() {
  addOperations<AddOp, SubOp, ComputeOp, ProbeOp>();
}
LogicalResult score::AddOp::verify() {
  auto lhs = getInputElementType();
  auto rhs = getRhs().getType().getElementType();
  auto supported = [](Type t) { return t.isF16() || t.isBF16() || t.isF32(); };
  if (lhs != rhs)
    return emitOpError("requires identical input element types, got ")
           << lhs << " and " << rhs;
  if (!supported(lhs) || !supported(getOutputElementType()))
    return emitOpError("requires f16, bf16 or f32 elements");
  return success();
}
struct Inspect : PassWrapper<Inspect, OperationPass<ModuleOp>> {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(Inspect)
  StringRef getArgument() const override { return "inspect-score"; }
  void runOnOperation() override {
    getOperation().walk([](score::ComputeOp c) {
      Operation *raw = c.getOperation();
      auto &os = llvm::errs();
      os << "operands=" << raw->getNumOperands()
         << " results=" << raw->getNumResults() << "\n";
      os << "axis=" << c.getAxis() << " signed="
         << c.getAxisAttr().getValue().getSExtValue()
         << " relu=" << c.getEnableRelu() << " mode=" << c.getMode() << "\n";
      os << "props=" << raw->getPropertiesAsAttribute() << "\n";
      os << "attrs=" << raw->getAttrDictionary() << "\n";
      os << "discardable=" << raw->getDiscardableAttrDictionary() << "\n";
      os << "lookup axis=" << bool(raw->getAttr("axis"))
         << " mode=" << bool(raw->getAttr("mode")) << "\n";
      for (OpOperand &use : raw->getOpOperands()) {
        Value v = use.get();
        os << "slot " << use.getOperandNumber() << ": " << v.getType();
        if (auto *def = v.getDefiningOp()) os << " from " << def->getName();
        else os << " block argument";
        os << "\n";
      }
    });
  }
};
int main(int argc, char **argv) {
  if (argc == 2 && StringRef(argv[1]) == "--compare-verifiers") {
    MLIRContext ctx;
    ctx.getOrLoadDialect<score::ScoreDialect>();
    OpBuilder b(&ctx);
    OperationState state(b.getUnknownLoc(), score::ProbeOp::getOperationName());
    state.addTypes(b.getI32Type());
    OwningOpRef<Operation *> node(Operation::create(state));
    auto probe = cast<score::ProbeOp>(node.get());
    llvm::errs() << "created: " << probe->getResult(0).getType() << "\n";
    bool local = succeeded(probe.verifyInvariants());
    llvm::errs() << "member=" << local << "\n";
    bool full = succeeded(mlir::verify(node.get()));
    llvm::errs() << "framework=" << full << "\n";
    return (local && !full) ? 0 : 1;
  }
  PassRegistration<Inspect>();
  DialectRegistry registry;
  registry.insert<func::FuncDialect, score::ScoreDialect>();
  return asMainReturnCode(MlirOptMain(argc, argv, "Score ODS lab\n", registry));
}
```

构建命令接续第五节的 `source generate.sh`。为避免误用旧目录，先确认 `$out` 下四个 `.inc` 都存在。如果新开了终端，重新 `source generate.sh` 即可。

```bash
"$L/bin/clang++" -std=c++20 -fno-rtti -fno-exceptions \
  -I"$out" -isystem "$L/include" main.cpp \
  -Wl,--start-group "$L"/lib/libMLIR*.a "$L"/lib/libLLVM*.a -Wl,--end-group \
  -lpthread -ldl -lz -lzstd -lm -o "$out/score-opt"
"$out/score-opt" --compare-verifiers
```

这条命令的完整实测输出：

```text
created: i32
member=1
error: 'score.probe' op requires a ranked tensor result, got 'i32'
framework=0
```

```mermaid
flowchart TD
  P[同一条 score.probe：结果 i32] --> M[成员 verifyInvariants]
  P --> F[框架 mlir::verify]
  M --> A[生成的 AnyType 检查通过]
  A --> OK[成员验证成功]
  F --> S[OneResult 结构检查通过]
  S --> O[OpInvariants 调用字段检查：通过]
  O --> T[ScoreTensorResult 检查结果类型]
  T --> E[不是有秩张量：框架验证失败]
```

逐行还原它做了什么：

1. `ctx.getOrLoadDialect<score::ScoreDialect>()` 确保 `score.probe` 是一个已注册、有验证信息的操作。否则测到的可能只是未知操作的通用行为。
2. `OperationState` 暂存操作名、位置和人为指定的 `i32` 结果类型。`Operation::create` 确实建出了它，第一行证明创建没有先跑完整验证。节点没有插入任何块，`OwningOpRef` 负责离开作用域时释放它。不要用这种方式把故意无效的节点插入正在重写的模块。
3. `probe.verifyInvariants()` 走生成的成员路径。`AnyType` 允许 `i32`，没有自定义 `verify()`，所以 `member=1`。这里千万不能调用 `probe.getScoreResultType()`；虽然 C++ 有这个方法，IR 还没满足它的前提。
4. `mlir::verify(node.get())` 走注册的框架路径，执行 `ScoreTensorResult::verifyTrait()`，给出错误并返回失败，故 `framework=0`。这个小测试只有在一成一败时才返回进程状态 0。终端看见 `error` 是这个特定负例的预期行为，不表示其他编译错误可以忽略。

再把下面保存为 `ok.mlir`，运行 `"$out/score-opt" --inspect-score ok.mlir -o /dev/null`，即可看到第四节的完整字典对照。`-o /dev/null` 只丢弃最后打印的 IR，不影响观察 Pass 写入的标准错误流。

```mlir
func.func @ok(%x: tensor<8xf16>) -> tensor<8xf32> {
  %a = "score.add"(%x, %x) : (tensor<8xf16>, tensor<8xf16>) -> tensor<8xf32>
  %b = "score.compute"(%a, %a) <{axis = -1 : i64, enable_relu = true, mode = 2 : i32}> {score.estimated_cycles = 100 : i64} : (tensor<8xf32>, tensor<8xf32>) -> tensor<8xf32>
  return %b : tensor<8xf32>
}
```

把 `score.compute` 的第二个输入换成函数参数时，先注意 `%x` 是 `tensor<8xf16>`，必须同时把该行输入类型签名的第二项改成 `tensor<8xf16>`，否则在 SSA 类型解析处就会失败。成功后，槽 0 仍来自 `score.add`，槽 1 则走 `block argument` 分支。`score.compute` 这里只声明了两个张量参数，未继承 `score.add` 的输入元素一致要求。这个练习能把“同一个方言里有哪些约束是公共的”落到实处。

### 实验二：让每一层单独失败一次

将下面五段完整保存为 `check.mlir`。注意保持每个 `expected-error` 与目标行相邻。

```mlir
func.func @ok(%x: tensor<8xf16>) -> tensor<8xf32> {
  %a = "score.add"(%x, %x) : (tensor<8xf16>, tensor<8xf16>) -> tensor<8xf32>
  %b = "score.compute"(%a, %a) <{axis = 0 : i64, enable_relu = true, mode = 2 : i32}> {score.estimated_cycles = 100 : i64} : (tensor<8xf32>, tensor<8xf32>) -> tensor<8xf32>
  return %b : tensor<8xf32>
}
// -----
func.func @bad(%x: tensor<8xf16>, %y: tensor<8xbf16>) {
  // expected-error @+1 {{requires identical input element types}}
  %a = "score.add"(%x, %y) : (tensor<8xf16>, tensor<8xbf16>) -> tensor<8xf32>
  return
}
// -----
// expected-error @+1 {{requires a ranked tensor result}}
%a = "score.probe"() : () -> i32
// -----
func.func @wrong_result(%x: tensor<8xf16>) {
  // expected-error @+1 {{result #0 must be}}
  %a = "score.sub"(%x, %x) : (tensor<8xf16>, tensor<8xf16>) -> i32
  return
}
// -----
// expected-error @+1 {{expected 2 operands, but found 0}}
%a = "score.sub"() : () -> i32
```

`check.mlir` 中用 `// -----` 分开独立输入。`-split-input-file` 逐段处理，`-verify-diagnostics` 将诊断和 `expected-error @+1`（下一行应报指定错误）对比。测试成功意味着该通过的通过、该失败的以指定原因失败，而不是所有 IR 都合法。

```bash
"$out/score-opt" check.mlir -split-input-file -verify-diagnostics
```

本地五段都符合预期。第一段 `@ok` 验证 `f16 + f16 → f32`，并往返打印含属性、原生字段和附加字典的 `score.compute`。其余四段分别隔离一个条件：

| 故意输入 | 匹配到的诊断片段 | 为什么在这里失败 |
|---|---|---|
| `score.add` 输入 `tensor<8xf16>` 与 `tensor<8xbf16>` | `requires identical input element types` | 两边都是有秩张量，必须等专用 `verify()` 比较 |
| `score.probe` 返回 `i32` | `requires a ranked tensor result` | `AnyType` 放行，公共 Trait 拒绝 |
| `score.sub` 给足两个张量输入，返回 `i32` | `result #0 must be` | ODS 的 `AnyRankedTensor` 先拒绝 |
| `score.sub` 没有输入，返回 `i32` | `expected 2 operands, but found 0` | 结构检查先失败，根本没走到结果类型检查 |

最后两条是排查验证器时很有用的对照。最初只写 `"score.sub"() : () -> i32` 想测试结果类型，实际却报了输入数量。要观察后面的验证层，必须先让前面的层全部通过。可以不用测试框架，直接观察一条实际错误：

```bash
printf '%s\n' '%a = "score.probe"() : () -> i32' | "$out/score-opt"
```

此命令预期以非零状态退出。`probe` 没有 `hasVerifier = 1`，照样能报错。这就是“谁提供检查”和“谁调度检查”的区别。

类似的生成开关还有 `hasFolder`（`fold`，尝试简化或折叠）、`hasCanonicalizer`（`getCanonicalizationPatterns`，提供规范化规则）、`hasCanonicalizeMethod`（单个 `canonicalize` 方法）、`hasCustomAssemblyFormat`（自定义 `parse` 和 `print`）。它们声明扩展点，不会替你写业务逻辑，也不意味着每次验证都会运行折叠或规范化。

## 九、遇到下一个陌生 Getter，怎么自己查？

假设现在要查 `tt.load` 的 `getMask()`。先看 `.td` 确认它是可选输入，再看生成类确认返回值，最后才看调用者如何处理空掩码。本地 Triton 的生成文件叫 `Ops.h.inc`，并不一定叫 `TritonOps.h.inc`。

```bash
grep -nE 'TT_LoadOp|\$mask|\$other' "$TRITON_SRC/include/triton/Dialect/Triton/IR/TritonOps.td"
grep -nE 'class LoadOp :|getMask\(' "$TRITON_BUILD/include/triton/Dialect/Triton/IR/Ops.h.inc"
grep -nE 'class (AddFOp|CmpFOp|ConstantOp) :' "$LLVM_ROOT/include/mlir/Dialect/Arith/IR/ArithOps.h.inc"
grep -nE 'verifyTraits|verifyInvariantsImpl|verifyInvariants\(Operation' "$LLVM_ROOT/include/mlir/IR/OpDefinition.h"
```

同名 Getter 可能在适配器、Properties 结构和具体操作类中各出现一次。搜索时先定位 `class ... : public ::mlir::Op<...>`，再看所在作用域。查不到就看父模板、Trait、Interface 和 `extraClassDeclaration`，不要默认方法都在手写的 `.cpp`。

自己设计接口时也可以反过来选：

| 需求 | 合适的落点 |
|---|---|
| 输入布局一致，想复用 `$lhs`、`$rhs` | TableGen 公共基类 |
| 根据已有字段推导输入元素类型 | 类内 Getter 或类外实现 |
| 多个类要共享一个方法和同一条前置条件 | C++ Trait 与 `verifyTrait()` |
| 操作各不相同，调度器却要问同一个问题 | OpInterface，即操作可实现的统一行为接口 |
| 需要全图、目标芯片和当前调度才能回答 | 独立分析或成本模型 |

例如，`score.add`、`tcore.matmul` 和 `dma.copy` 不必拥有相同的输入布局。若各自实现一个假设的 `NPUExecutionInterface`，调度器就能按能力查询，而不是按操作名堆分支：

```cpp
if (auto exec = dyn_cast<NPUExecutionInterface>(op)) {
  auto reads = exec.getReadBuffers();
  auto writes = exec.getWriteBuffers();
  auto engine = exec.getExecutionEngine();
}
```

这是接口设计示意，不是本例注册的方言。如果周期数随布局和缓存状态变化，把它交给带目标上下文的成本模型，比在每条操作上固定一个数字更可靠。

### 一次源码阅读练习：同一个 `get` 的四种来源

假设在一段陌生的调度代码中遇到：

```cpp
auto lhs = add.getLhs();
auto input = add.getInputElementType();
auto output = add.getOutputElementType();
auto where = add.getLoc();
```

不依赖 IDE 的“跳到定义”，怎样区分它们？

```bash
grep -nE 'getLhs\(|getInputElementType\(|getOutputElementType\(|getLoc\(' \
  ScoreOps.td "$out/ScoreOps.h.inc" "$out/ScoreOps.cpp.inc" main.cpp
grep -nE 'class OpState|class TraitBase|class Op :|getLoc\(' \
  "$L/include/mlir/IR/OpDefinition.h"
```

- `getLhs()`：先找 `$lhs`。记录中没有出现这个 C++ 方法的函数体，`.h.inc` 却有方法，因为命名字段触发生成。若命中 `ValueT getLhs()`，往上读类名，可能是在通用适配器中；处理实际 Op 请继续找到 `TypedValue<RankedTensorType> getLhs()`。
- `getInputElementType()`：头文件只有声明，`ScoreOps.cpp.inc` 各有一份 `AddOp::`、`SubOp::` 定义。回到 `.td` 搜 `$cppClass::getInputElementType`，就能找到写一份而生成两份的源头。
- `getOutputElementType()`：在生成类中找不到定义。先读 `AddOp` 的完整基类参数，找到 `ScoreTensorResult`，再跳到 `main.cpp` 的 Trait 模板。若代码库把它放进独立头文件，应搜 `class ScoreTensorResult` 而不是 `AddOp::getOutputElementType`。
- `getLoc()`：同样不需要当前操作声明。它是包装基类转发给底层节点的公共方法。`add.getLoc()` 与 `add->getLoc()` 读取同一位置，不能因此推断所有点号、箭头方法都等价，函数签名的反例仍然成立。

这四行分别落在命名字段、生成的扩展实现、原生 Trait 和公共包装层。下一次遇到 `getInductionVar()` 这种从循环体参数推导出来的接口，再额外查 `extraClassDeclaration`、手写 `.cpp` 和相关 Interface。决定读哪一层的依据是返回值从哪里来，而不是方法名有没有 `get` 前缀。

### 把报错放回正确的时间点

| 时间点 | 可以观察到的产物 | 故意改动 | 先检查哪里 |
|---|---|---|---|
| TableGen 展开记录 | `records.txt` | 二元层吞掉 `extra` | `unused template argument` 与最终 `traits` |
| 生成 C++ | `.h.inc` 和 `.cpp.inc` | 改 `AnyRankedTensor` 为更宽的约束 | Getter 返回类型和生成谓词是否一起改变 |
| C++ 编译 | 类与模板实例 | 不让 Trait 模板在生成类之前可见 | `ScoreTensorResult` 是否在预期命名空间、是否已定义 |
| C++ 链接 | `score-opt` | 保留 `hasVerifier` 而移除被调用的定义 | `score::AddOp::verify()` 的符号是否存在 |
| 解析用户 IR | 操作、SSA 输入与结果 | 用未定义的 `%x` 或不符的签名 | 先修 SSA 绑定与语法，别急着改验证器 |
| 验证用户 IR | 结构、字段、共享与专用约束 | 给 `probe` 一个 `i32` | 比较成员路径和框架路径 |
| 执行优化规则 | 重写后的 IR | 把常量改成 `[+0.0,-0.0]` | `isSplat()` 是否仍成立，是否保持不匹配时 IR 不变 |

这解释了一个看似矛盾的现象：`!listconcat` 早在构建工具时就算完了，但它影响的 `verifyTrait()` 却可能到几天后编译某个用户程序时才真正执行。两者之间的桥梁是已经生成并编译进工具的具体 C++ 类型。

最后再读一次开头的 `%c`。想问“它多大”，查 `operand.getType()`；想问“谁产生它”，沿 `getDefiningOp()`；想问“是不是每个位置都是 2.0”，进入 `getValue()` 的属性表示，检查 `isSplat()` 后再取值。到了要把 2.0 传给标量加法的那一刻，才需要物化。把这几个问题分开，就能解释为什么原来的 `getResult()` 没有写错 API，却拿错了要传给下一条指令的东西。

### 对照源码与规范

- [MLIR Language Reference](https://mlir.llvm.org/docs/LangRef/)：操作、SSA、区域、Properties 和属性字典。
- [Builtin Dialect](https://mlir.llvm.org/docs/Dialects/Builtin/) 与 [Arith Dialect](https://mlir.llvm.org/docs/Dialects/ArithOps/)：核对常量表示、比较谓词与类型约束。
- [Pattern Rewriter](https://mlir.llvm.org/docs/PatternRewriter/) 与 [Traits](https://mlir.llvm.org/docs/Traits/)：匹配失败的约定、标量化和验证钩子。
- [Defining Dialects: Operations](https://mlir.llvm.org/docs/DefiningDialects/Operations/)：ODS 字段、生成方法、验证顺序。
- [TableGen Programmer’s Reference](https://llvm.org/docs/TableGen/ProgRef.html)：记录继承、`let` 和 Bang Operators。
