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

配套文件：[本篇实验目录](https://github.com/hqu-little-boy/blog/tree/main/examples/score-ods) · [已有的 Triton 重写驱动](https://github.com/hqu-little-boy/blog/tree/main/examples/splat-combine/advanced)。下文命令从博客仓库根目录执行。实验使用 Triton 3.9.0 环境、单独构建的 Triton 源码树和 LLVM `18f9e623` 工具包。Python 虚拟环境不等于 C++ 开发包；后者要有头文件、静态库和 `mlir-tblgen`。两个实验都不需要启动 GPU。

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

下面把范围收窄到 `addf` 和 `cmpf`，便于逐条核对语义。对应头文件和 `Combine` 的完整多结果版本见 [tt.cpp](https://github.com/hqu-little-boy/blog/blob/main/examples/splat-combine/advanced/tt.cpp)。本节单结果版用于解释如何改原分支，后面的实测使用仓库多结果版。

```cpp
#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/Utils/StructuredOpsUtils.h"
#include "mlir/IR/BuiltinAttributes.h"
#include "mlir/IR/PatternMatch.h"
#include "mlir/Interfaces/SideEffectInterfaces.h"
#include "triton/Dialect/Triton/IR/Dialect.h"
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

仓库版还用 `matchPattern(v, m_Constant(&dense))` 匹配能折叠出相应属性的常量，而不把生产者写死为 `arith.constant`。它为每个输出收集元素类型，再用 `zip_equal` 一一配对原结果类型与新标量结果。想对照上游实现，打开 `lib/Dialect/Triton/Transforms/ReorderBroadcast.cpp`，依次找 `isSplat`、`MoveSplatAfterElementwisePattern` 和 `expandElementwiseResults`。

### 实验一：为什么优化后还看得见原常量？

```bash
export LLVM_ROOT="$HOME/.triton/llvm/llvm-ubuntu-arm64"
export TRITON_SRC="$HOME/git/triton"
export TRITON_BUILD="$TRITON_SRC/debug"
lab=examples/splat-combine/advanced
input=examples/score-ods/splat.mlir
# 已有 ttir-opt 时可跳过构建；路径按本机修改
(cd "$lab" && bash build.sh)
"$lab/ttir-opt" --lab-reorder-broadcast "$input"
# 另一条命令跑的是上游 Pass，不是实验驱动
"$TRITON_BUILD/bin/triton-opt" --triton-reorder-broadcast "$input"
```

`splat.mlir` 让同两个值参与四次计算，并全部返回，避免未使用的结果被删除。`%y` 是普通张量参数，`%d` 是 1 到 8 的非均匀浮点张量。

```mlir
%sum = arith.addf %a, %c : tensor<8xf32>
%gt = arith.cmpf ogt, %c, %a : tensor<8xf32>
%unknown = arith.addf %c, %y : tensor<8xf32>
%vary = arith.addf %a, %d : tensor<8xf32>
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

## 五、从空文件到 `score::AddOp`：TableGen 究竟继承了什么？

先运行第二个实验。`build.sh` 在新的临时目录生成文件，把目录路径输出到标准输出；下文 `out` 始终指这个目录。脚本使用 Linux 静态链接布局，与上面的实验驱动一致。

```bash
cd examples/score-ods
out=$(bash build.sh)
rg -n 'class AddOp :|getLhs\(|getAxis\(|getMode\(' "$out/ScoreOps.h.inc"
rg -n 'getInputElementType|verifyInvariants' "$out/ScoreOps.cpp.inc"
"$out/score-opt" check.mlir -split-input-file -verify-diagnostics
```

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
```

`Dialect` 和 `Op` 是官方提供的。`Score_Dialect`、`Score_Op` 是我们起的名字。`mnemonic` 是助记符，例如 `"add"`，拼上方言前缀是 `score.add`。`cppNamespace` 决定 C++ 中写 `score::AddOp`。`list<Trait>` 是特性列表，省略实参时默认空。到这里 `Score_Op` 只固定方言，没有额外附加任何 Trait。

```tablegen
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
```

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
rg -n 'class Op<|extraClass|hasVerifier|dag arguments' "$LLVM_ROOT/include/mlir/IR/OpBase.td"
rg -n 'getInputElementType' "$out"/*.inc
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

`build.sh` 除了生成方言声明和定义，还做了这两步：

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

对于 `Score_TensorOp`，`(outs AnyRankedTensor:$output)` 已规定恰好一个有秩张量。`AnyType` 放行任意类型，`AnyTensor` 不要求已知秩，`Optional<AnyRankedTensor>` 还允许零个，`Variadic<AnyRankedTensor>` 允许零到多个。只有当前固定声明同时保证数量和类型。约束最终会变成 C++ 布尔检查；读到 `CPred` 时，可以把 `$_self` 理解为生成器待替换的被检查对象。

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

### 实验二：让每一层单独失败一次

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
rg -n 'TT_LoadOp|\$mask|\$other' "$TRITON_SRC/include/triton/Dialect/Triton/IR/TritonOps.td"
rg -n 'class LoadOp :|getMask\(' "$TRITON_BUILD/include/triton/Dialect/Triton/IR/Ops.h.inc"
rg -n 'class (AddFOp|CmpFOp|ConstantOp) :' "$LLVM_ROOT/include/mlir/Dialect/Arith/IR/ArithOps.h.inc"
rg -n 'verifyTraits|verifyInvariantsImpl|verifyInvariants\(Operation' "$LLVM_ROOT/include/mlir/IR/OpDefinition.h"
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

这是接口设计示意，不是本例注册的方言。要看能实际生成的接口，可继续读[配套的成本接口实验](https://github.com/hqu-little-boy/blog/tree/main/examples/splat-combine/iface)。如果周期数随布局和缓存状态变化，把它交给带目标上下文的成本模型，比在每条操作上固定一个数字更可靠。

最后再读一次开头的 `%c`。想问“它多大”，查 `operand.getType()`；想问“谁产生它”，沿 `getDefiningOp()`；想问“是不是每个位置都是 2.0”，进入 `getValue()` 的属性表示，检查 `isSplat()` 后再取值。到了要把 2.0 传给标量加法的那一刻，才需要物化。把这几个问题分开，就能解释为什么原来的 `getResult()` 没有写错 API，却拿错了要传给下一条指令的东西。

### 对照源码与规范

- [MLIR Language Reference](https://mlir.llvm.org/docs/LangRef/)：操作、SSA、区域、Properties 和属性字典。
- [Builtin Dialect](https://mlir.llvm.org/docs/Dialects/Builtin/) 与 [Arith Dialect](https://mlir.llvm.org/docs/Dialects/ArithOps/)：核对常量表示、比较谓词与类型约束。
- [Pattern Rewriter](https://mlir.llvm.org/docs/PatternRewriter/) 与 [Traits](https://mlir.llvm.org/docs/Traits/)：匹配失败的约定、标量化和验证钩子。
- [Defining Dialects: Operations](https://mlir.llvm.org/docs/DefiningDialects/Operations/)：ODS 字段、生成方法、验证顺序。
- [TableGen Programmer’s Reference](https://llvm.org/docs/TableGen/ProgRef.html)：记录继承、`let` 和 Bang Operators。
