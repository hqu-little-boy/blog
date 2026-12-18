---
author: hqu-little-boy
pubDatetime: 2026-12-18T02:25:00Z
title: 从 SplatCombine 写起：MLIR 重写规则、死代码清理与分析缓存实战
featured: false
draft: false
tags:
  - Triton
  - MLIR
  - AI编译器
  - C++
  - 教程
description: 用 Triton 和可编译的 MLIR 23 小工具复现一条广播重排规则，从 getResult 越界追到 Trait、接口与贪婪重写，再用计数实验观察旧 splat 的去留和 Analysis 失效时机。
---

把一条只优化浮点加法的规则推广到所有合适的算子，原来能跑的测试突然崩了。

```text
Assertion 'resultNumber < getNumResults() &&
           "Result number is out of range for operation"' failed.
```

修好越界，再给优化前后各加一行统计。输出里已经找不到张量加法了，统计却说还有一个。更奇怪的是，代码里一次也没写删除旧广播，其中一个广播却消失了，另一个还在。

这三个现象可以用同一段程序复现或解释。读完后，你可以自己编译一个 `lab-opt`，对照输出回答三个问题——谁把操作送进规则，谁负责删除旧操作，谁负责更新统计。

[上一篇源码精读](/posts/triton-reorder-broadcast/)从坐标映射讲了两种广播。这里从编写编译器的角度动手，聚焦把一个标量铺满张量的 `splat`。只需要能读基本的 C++ 类、模板和匿名函数。

## 一、先跑一张有分支的计算图

编译器把程序表示成便于分析和修改的**中间表示**（IR）。MLIR 是一套支持多个抽象层次的 IR 基础设施。每条操作（Operation，简称 Op）有名字，点号前面是组织相关操作和类型的**方言**（Dialect）。例如 `arith.addf` 是算术方言的浮点加法，`tt.splat` 属于 Triton 方言。这里的 Triton IR 也常简写成 TTIR。

`f32` 是一个 32 位浮点数的类型。`tensor<4xf32>` 是含四个这种数的张量。给 `tt.splat` 一个标量 2，四个位置就都是 2。它描述值的构成，不要求分配四格内存再写四次。

先保存 `input.mlir`。函数的三个返回值让三条路径都能影响外部，避免无用计算提前被删掉。

```mlir
module {
  tt.func @chain(%a: f32, %b: f32, %x: tensor<4xf32>)
      -> (tensor<4xf32>, tensor<4xi1>, tensor<4xf32>) {
    %A = tt.splat %a : f32 -> tensor<4xf32>
    %B = tt.splat %b : f32 -> tensor<4xf32>
    %s = arith.addf %A, %B fastmath<contract> : tensor<4xf32>
    %e = math.exp %s : tensor<4xf32>
    %m = arith.cmpf ogt, %s, %B : tensor<4xf32>
    %p = arith.mulf %A, %x : tensor<4xf32>
    tt.return %e, %m, %p : tensor<4xf32>, tensor<4xi1>, tensor<4xf32>
  }
}
```

每个 `%名字` 指一个**静态单赋值**（SSA）值，在这段代码里都有唯一的定义。等号右边读取的值叫操作数（Operand），左边产生的值叫结果（Result）。函数入口的 `%a` 等是入口基本块的参数。基本块是按顺序排列的一段操作。块参数没有定义它的那条操作。

沿实线读数据。先猜一下，若 `%a = 2`、`%b = 3`、`%x = [1,3,5,7]`，哪条路径必须保留张量计算？

```graphviz
digraph chain {
  node [shape=box,style=rounded]
  a [label="%a = 2"]; b [label="%b = 3"]; x [label="%x = [1,3,5,7]"]
  A [label="%A = splat"]; B [label="%B = splat"]
  s [label="%s = addf"]; e [label="%e = exp"]; m [label="%m = cmpf ogt"]; p [label="%p = mulf"]
  a -> A; b -> B; A -> s; B -> s; s -> e; s -> m; B -> m; A -> p; x -> p
  {rank=same; e; m; p}
}
```

`%s` 四处都是 5，所以 `%e` 四处都是自然指数函数的值 exp(5)。`ogt` 是有序大于，要求两边都不是 NaN（非数）且左边更大。这里 5 大于 3，`%m` 四处都是真。`%p` 却是 `[2,6,10,14]`，一次标量乘法再铺满无法表达这个答案。

保存 `run.py`，使用安装了 Triton 3.9.0 的 Python 运行。本实验只解析和变换 IR，无需启动 GPU。这里调用的是包内部接口。

```python
from triton._C.libtriton import ir, passes
ctx = ir.context()
ir.load_dialects(ctx)
mod = ir.parse_mlir_module("input.mlir", ctx)
pm = ir.pass_manager(ctx)
passes.ttir.add_reorder_broadcast(pm)
pm.run(mod, "reorder")
print(mod)
```

```bash
~/.venvs/triton/bin/python run.py
```

下面是实际输出的函数体，省略了源码位置标记。打印器重新编号很正常，按定义和引用对应即可。

```mlir
%0 = tt.splat %arg0 : f32 -> tensor<4xf32>
%1 = arith.addf %arg0, %arg1 fastmath<contract> : f32
%2 = math.exp %1 : f32
%3 = tt.splat %2 : f32 -> tensor<4xf32>
%4 = arith.cmpf ogt, %1, %arg1 : f32
%5 = tt.splat %4 : i1 -> tensor<4xi1>
%6 = arith.mulf %0, %arg2 : tensor<4xf32>
tt.return %3, %5, %6 : tensor<4xf32>, tensor<4xi1>, tensor<4xf32>
```

请记住两个数。**张量加法从 1 变成 0，广播总数却从 2 变成 3。** 加法两个下游各需要返回张量，乘法还要用原来的 `%A`。把广播条数当作优化成败的唯一标准，会误判这个例子。

## 二、从一个位置证明推广条件

把铺满同一形状的动作记成 S。在任意合法坐标 i 上，S(a)[i] 都等于 a。假设张量操作 F 在每个位置都按相同的标量规则 f 计算，参数顺序和计算选项保持一致，就能逐行代入。

```text
F(S(a), S(b))[i]
= f(S(a)[i], S(b)[i])    逐元素定义
= f(a, b)                铺满的定义
= S(f(a, b))[i]          恢复原形状
```

证明没有使用加法的交换律，所以减法也可以，但不能调换左右输入。换成一个参数就能解释 `math.exp`，三个参数就能解释融合乘加 `math.fma`。融合乘加在一次最终舍入中计算乘积与加数之和，重建时还要保留这个操作，随手拆成乘法和加法可能改变舍入结果。

把张量计算改写成标量计算称为**标量化**。沿着数据流把广播挪到消费它的计算之后，称为广播下沉（sinking）。先用反例划清它的边界。

| 假设放宽的条件 | 拿四个相同输入做实验 | 哪一步失去依据 |
|---|---|---|
| 允许跨位置读取 | 归约求和把四个 2 合成 8，前缀和得到 2、4、6、8 | 无法单独看位置 i |
| 允许隐式读取执行位置 | 假设四个执行通道分别算 10 加自己的编号 | 同样的显式参数会得到 10、11、12、13 |
| 允许每算一个元素就更新外部计数器 | 返回值一样，计数器可能增加 4 或 1 | 只证明了结果值相等 |
| 只要求一侧铺满 | 第一节的乘法 | 另一侧不能代入固定标量 |
| 允许空张量且标量操作可能出错 | 原来没有位置需要计算，现在可能执行一次整数除零 | 逐点证明没有覆盖新增执行 |

GPU 的 lane 指一组协同执行线程中的一个通道。上表为了直观假设一个位置对应一个通道，实际映射由布局决定。Triton 的 program 是一次程序实例，实例编号可以在不同实例之间变化。若编号已经作为显式标量传给 `tt.splat`，同一实例内依旧可以利用铺满性质。无需证明所有实例拿到相同的值。

### 把语义问题交给谁回答

MLIR 提供几种不同的信息来源。混用它们往往会漏掉条件。

| 信息 | 查询示例 | 能回答的问题 |
|---|---|---|
| 属性 Attribute | `add.getFastmath()` | 这一次浮点计算允许哪些放宽 |
| 特征 Trait | `op->hasTrait<OpTrait::Elementwise>()` | 这类操作是否声明逐元素性质 |
| 接口 Interface | `dyn_cast<MemoryEffectOpInterface>(op)` | 能否通过统一方法查询资源读写等效果 |
| 具体数据流 | `v.getDefiningOp<triton::SplatOp>()` | 这个输入在此处是否直接由铺满操作产生 |

`Elementwise` 给出逐元素关系，`Scalarizable` 进一步承诺可以用同一操作的标量形式表达单个元素的计算。反方向构造张量或向量则涉及 `Tensorizable`、`Vectorizable`。在 MLIR 23 中可以直接打开 `include/mlir/IR/OpDefinition.h` 阅读这些声明旁的例子。

`isMemoryEffectFree` 关注读、写、分配、释放等内存效果。`isSpeculatable` 关注能否在原本可能不执行的路径上提前执行，整数除法的除数可能为零就值得警惕。`isPure` 同时要求两者。这里选它作为保守筛选，可能放弃一些留在原控制流中本来合法的变换。即便满足它，仍要检查逐元素关系和标量形式。

`op->getName().getDialectNamespace()` 返回诸如 `arith` 的字符串视图。把范围限定在熟悉的 `arith` 和 `math` 便于审查属性与类型。再搜索名字里是否有 `lane` 就没有多少帮助了。一个名叫 `device.sample` 的自定义操作完全可能读硬件状态。接入新方言时要检查其定义和实现是否兑现特征的承诺。

## 三、从加法专用规则走到按特征分发

一条**重写模式**（Pattern）描述从哪个操作出发、什么条件下可以改写、改成什么。出发点称为根操作。这里选择加法为根，从两个输入向上找定义。这样一次就能看到两条边。

```cpp
struct SplatCombine : OpRewritePattern<arith::AddFOp> {
  using OpRewritePattern::OpRewritePattern;

  LogicalResult matchAndRewrite(arith::AddFOp op,
                                PatternRewriter &rw) const override {
    auto a = op.getLhs().getDefiningOp<triton::SplatOp>();
    auto b = op.getRhs().getDefiningOp<triton::SplatOp>();
    if (!a || !b)
      return failure();
    auto sum = arith::AddFOp::create(rw, op.getLoc(), a.getSrc(),
                                     b.getSrc(), op.getFastmath());
    rw.replaceOpWithNewOp<triton::SplatOp>(op, op.getType(), sum.getResult());
    return success();
  }
};
```

这是原始 TTIR 规则的核心片段，适用于示例中普通加法。`PatternRewriter` 是驱动器交给规则的编辑工具，能把插入、替换、删除事件告知驱动器。`getLoc()` 保留诊断用的来源位置。`fastmath<contract>` 允许符合条件的浮点运算收缩成融合运算，不能在重建时随意打开或丢掉。若版本还支持额外的舍入属性，需一并处理。

`arith::AddFOp` 是底层 `Operation *` 的类型化包装。`op.getOperation()` 能取回指针。从通用指针出发，`dyn_cast<arith::AddFOp>(raw)` 会检查并在不匹配时给出空包装；`cast` 则要求调用方已经证明类型正确。对加法，`getLhs()` 对应 `getOperand(0)`，`getRhs()` 对应 `getOperand(1)`。换成任意操作，连有没有第二个输入都得先确认。

### 为什么换了基类就要写构造函数

`using OpRewritePattern::OpRewritePattern` 是 C++ 的继承构造函数语法。模板参数已经告诉基类用哪个操作名筛选，基类还负责把通用指针转成强类型再调用你的函数。注册时 `patterns.add<SplatCombine>(ctx)` 把参数转交给构造函数。`ctx` 是管理方言、类型等共享对象的 `MLIRContext`。

直接继承 `RewritePattern` 时需要选择根的范围。下面两个初始化列表二选一，函数体都可以是空的。

```cpp
// 写在对应派生类内部
OnlyAdd(MLIRContext *ctx)
    : RewritePattern(arith::AddFOp::getOperationName(), 1, ctx) {}

AnyRoot(MLIRContext *ctx, PatternBenefit benefit = 1)
    : RewritePattern(MatchAnyOpTypeTag(), benefit, ctx) {}
```

`MatchAnyOpTypeTag` 是用来选中“任意根”这个构造函数重载的标记。派生类的公开构造函数可以封装受保护的基类入口，也可以顺便保存阈值等配置。`PatternBenefit` 是多条规则竞争同一个根时的相对优先级，默认策略通常先试较高者。它既不承诺提速倍数，也无法安排全模块先做完 A 再做 B。

```mermaid
flowchart TD
  R["待处理的 Operation"] --> N["按名字筛选"]
  R --> T["按 Trait 筛选"]
  R --> I["按 Interface 筛选"]
  R --> U["任意根"]
  N --> A["OpRewritePattern 或指定名字的 RewritePattern"]
  T --> B["OpTraitRewritePattern"]
  I --> C["OpInterfaceRewritePattern"]
  U --> D["RewritePattern 加 MatchAnyOpTypeTag"]
  A --> M["检查本次输入与类型"]
  B --> M
  C --> M
  D --> M
```

固定几种操作时还可以用模板批量注册。假设把通用匹配主体提取成 `combineImpl(Operation *, PatternRewriter &)`，就能保留按名字筛选的优点。

```cpp
template <typename Op>
struct Typed : OpRewritePattern<Op> {
  using OpRewritePattern<Op>::OpRewritePattern;
  LogicalResult matchAndRewrite(Op op, PatternRewriter &rw) const override {
    return combineImpl(op.getOperation(), rw);
  }
};
// 在 runOnOperation 中
patterns.add<Typed<arith::AddFOp>, Typed<arith::MulFOp>>(ctx);
```

当范围本来就由逐元素性质决定时，可以直接用 `OpTraitRewritePattern<OpTrait::Elementwise>`。下一节先看看为什么这样缩小候选仍不能省掉结构检查。

## 四、断言为什么发生在 dyn_cast 那一行

在任意根版本中，下面一行看起来已经做了动态检查。

```cpp
auto ty = dyn_cast<RankedTensorType>(op->getResult(0).getType());
```

从最里面读。C++ 必须先求出 `getResult(0)`，再取类型，最后才能调用 `dyn_cast`。第一节的 `tt.return` 用了三个操作数，却产生零个 SSA 结果。它向函数调用者返回值，在当前块里没有产生可供下一条指令读取的新值。碰到这种候选，第一步就越界了。仅凭断言不能确定当时是哪条操作，可在取结果前打印 `op->getName()` 和 `op->getNumResults()`。

```cpp
if (op->getNumResults() != 1 || op->getNumOperands() == 0)
  return failure();
auto ty = dyn_cast<RankedTensorType>(op->getResult(0).getType());
if (!ty)
  return failure();
```

排除零输入还能防止一个逻辑漏洞。对 `arith.constant` 遍历所有输入，循环执行零次，“没发现非 splat 输入”照样成立。常量需要单独提取值。多结果也可以有合法优化，例如 `arith.addui_extended` 同时返回和与进位。若要支持它，先为每个结果分别取元素类型，创建一次多结果标量操作，再按原顺序为和与进位各建一个 splat，最后一次 `replaceOp` 传入两项。只替换第一项会丢掉进位的使用者。

### 已经知道类型，为什么还要检查形状

合法 IR 中每个现存 SSA 值都有类型。**秩**（rank）是轴的数量，**形状**（shape）记录各轴长度。知道类型、知道秩、知道每个长度是三件事。

| 类型 | 秩 | 形状 | 解释 |
|---|---:|---|---|
| `f32` | 不适用 | 不适用 | 标量 |
| `tensor<f32>` | 0 | `[]` | 零维张量，有一个元素 |
| `tensor<0xf32>` | 1 | `[0]` | 一维空张量 |
| `tensor<4x8xf32>` | 2 | `[4,8]` | 静态形状 |
| `tensor<?x8xf32>` | 2 | `[?,8]` | 第一个长度运行时确定 |
| `tensor<*xf32>` | 未知 | 未知 | 只知道元素为浮点数 |

前四种张量都是 `RankedTensorType`，最后一种是 `UnrankedTensorType`。对动态二维类型，`getRank()` 是 2，`getDimSize(0)` 是 `ShapedType::kDynamic`。先用 `hasStaticShape()` 再数元素。更宽的 `ShapedType` 也覆盖向量和内存引用，直接拿它当 splat 目标会放得太宽。表中是 MLIR 类型系统能表达的情形，各方言操作另有自己的限制。

创建新操作时，能否**推导**结果类型又是另一个问题。`InferTypeOpInterface` 允许操作根据输入、属性等信息计算结果类型。只给 `f16`，无法猜出 `arith.extf` 想扩到 `f32` 还是 `f64`。只给一个 `f32`，同样推不出 splat 该铺成四格还是八格。这里可以直接利用旧结果。

| 操作 | 拆出标量后的输入 | 从原结果取出的元素类型 |
|---|---|---|
| `arith.addf` | `f32, f32` | `f32` |
| `arith.cmpf` | `f32, f32` | `i1`，一位真假值 |
| `arith.extf` | `f16` | 原目标若为 `tensor<4xf32>`，就取 `f32` |
| `arith.select` | `i1, f32, f32` | `f32`，条件决定选哪个数据值 |

比较语法末尾标注的是被比较的输入类型。若从第一个输入抄结果类型，比较会错成浮点数，选择会错成布尔值。这张表只说明类型关系，能否进入某条规则还取决于具体版本的特征和输入形式。

## 五、编译自己的 lab-opt

下面用系统 MLIR 23 的 `tensor.splat` 做独立实验。它对静态形状也能表达铺满，动态维度还可以显式传长度。系统版 `mlir-opt-23` 没有注册这里用的 Triton 方言。Python 包里的 Triton 与本机 LLVM 也可能使用不同的二进制接口，两个实验各自使用自己的工具链。

在 `input.mlir` 所在目录生成输入，保留相同的数据依赖。下面的文本替换只针对本例固定的语法。

```bash
sed -e 's/tt.func/func.func/' -e 's/tt.return/func.return/' \
    -e 's/tt.splat/tensor.splat/' -e 's/f32 -> tensor/tensor/' \
    input.mlir > test.mlir
mlir-opt-23 test.mlir
```

把下面完整代码保存为 `lab.cpp`。**Pass** 是由编译器调度的处理阶段。这里把局部规则 `Combine`、统计张量加法的分析 `TensorAdds`、组织两者的 Pass `Lab` 和命令行入口放在一个文件中，便于下断点。第一次读可以先跳过统计部分。

```cpp
#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/Math/IR/Math.h"
#include "mlir/Dialect/Tensor/IR/Tensor.h"
#include "mlir/IR/PatternMatch.h"
#include "mlir/Interfaces/SideEffectInterfaces.h"
#include "mlir/Pass/Pass.h"
#include "mlir/Tools/mlir-opt/MlirOptMain.h"
#include "mlir/Transforms/GreedyPatternRewriteDriver.h"

using namespace mlir;
namespace {
struct Combine : OpTraitRewritePattern<OpTrait::Elementwise> {
  using OpTraitRewritePattern::OpTraitRewritePattern;

  LogicalResult matchAndRewrite(Operation *op,
                                PatternRewriter &rw) const override {
    if (op->getNumResults() != 1 || !op->getNumOperands() ||
        op->getNumRegions() || op->getNumSuccessors())
      return failure();
    auto ty = dyn_cast<RankedTensorType>(op->getResult(0).getType());
    if (!ty || !ty.hasStaticShape() || ty.getNumElements() == 0 ||
        ty.getEncoding() || !isa<IntegerType, FloatType>(ty.getElementType()))
      return failure();
    auto ns = op->getName().getDialectNamespace();
    if ((ns != "arith" && ns != "math") ||
        !op->hasTrait<OpTrait::Scalarizable>() || !isPure(op) ||
        !op->getDiscardableAttrDictionary().empty())
      return failure();

    SmallVector<Value> args;
    for (Value v : op->getOperands()) {
      auto s = v.getDefiningOp<tensor::SplatOp>();
      if (!s)
        return rw.notifyMatchFailure(op, "expected a direct splat");
      if (s.getType() != ty.clone(s.getInput().getType()))
        return failure();
      args.push_back(s.getInput());
    }

    Operation *inner = mlir::clone(rw, op, TypeRange{ty.getElementType()}, args);
    rw.replaceOpWithNewOp<tensor::SplatOp>(op, ty, inner->getResult(0));
    return success();
  }
};

struct TensorAdds {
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
                  math::MathDialect, tensor::TensorDialect>();
  PassRegistration<Lab>();
  return failed(MlirOptMain(argc, argv, "Splat lab\n", registry));
}
```

以下命令使用 Linux 上的 LLVM 和 MLIR 23 开发包及共享库。`llvm-config-23` 给出安装路径，`-I` 用于找头文件，`-L` 用于链接，`rpath` 让运行时也能找到对应的库。

```bash
p=$(llvm-config-23 --prefix)
clang++-23 -std=c++17 -I"$p/include" lab.cpp -L"$p/lib" \
  -Wl,-rpath,"$p/lib" -lMLIR -lLLVM -o lab-opt
./lab-opt --lab-reorder-broadcast --verify-each test.mlir > out.mlir
cat out.mlir
```

标准错误流会打印三行。重定向后 `out.mlir` 里只有 IR，可以继续输入其他工具。

```text
construct 1
construct 0
before=1 cached=1 fresh=0
```

### 按实际执行顺序读代码

1. `DialectRegistry` 告诉解析器认识哪些方言。`PassRegistration<Lab>()` 注册命令行参数，`MlirOptMain` 提供解析、执行和打印。注册规则和注册 Pass 发生在不同位置。
2. `PassWrapper` 给自定义类补齐 Pass 框架需要的基础行为。`OperationPass<ModuleOp>` 指定当前处理单位是模块。宏为本文件内部定义的类提供类型标识。
3. `runOnOperation()` 取得当前模块的统计，建立 `RewritePatternSet`。`std::move` 把规则集交给贪婪驱动器，后者不断尝试局部变换。
4. `Combine` 的根已按逐元素特征筛过。它仍排除带区域（Region，容纳基本块的嵌套结构）和后继块（Successor，控制流可以跳往的块）的操作。以 `scf.if` 为例，两个分支里还有自己的指令和返回路径，简单换输入输出无法处理这些结构。
5. `SmallVector<Value>` 用内联空间存放少量值句柄。循环沿**使用到定义**的方向反查每个生产者，只接受直接铺满。`ty.clone(...)` 在这里构造换了元素类型的张量类型，用它核对输入形状，同时允许比较的输入和结果有不同的元素类型。
6. `mlir::clone` 是另一个层次的复制，按原操作创建带新结果类型和新输入的操作。最后用原始完整结果类型铺回去，替换根。这时才返回成功。

```mermaid
flowchart TD
  A["逐元素候选"] --> B{"单结果、有输入、无嵌套和后继？"}
  B -->|是| C{"静态非空、支持的结果类型？"}
  C -->|是| D{"允许的方言、可标量化、纯计算、属性可处理？"}
  D -->|是| E{"每条边都能取到同形状的 splat 来源？"}
  E -->|是| F["克隆标量操作"]
  F --> G["铺回原类型并替换根"]
  B -->|否| H["保持 IR 原样"]
  C -->|否| H
  D -->|否| H
  E -->|否| H
```

### 把核心规则接回 TTIR

在已有的 `ttir-opt` 工程中，保留对应版本的 Triton 头文件、方言注册和原来的 `registerReorderBroadcastPass()`。将 `Combine` 里的 `tensor::SplatOp` 两处换成 `triton::SplatOp`，两处 `s.getInput()` 换成 `s.getSrc()`。若所用版本没有相同的 `getType()` 便捷方法，可以用 `s->getResult(0).getType()`。在原 Pass 的 `runOnOperation` 注册 `patterns.add<Combine>(&getContext())`，保留驱动器失败处理，描述改为 `Move tt.splat after scalarizable elementwise operations`。实验用统计和第二个 `main` 无需搬入。

这条迁移路径需用目标工程绑定的 LLVM 重新编译。本文实际编译的是上面的独立程序。第一节跑的是 Triton 包自带的规则，两者支持范围不同。

### 为什么不直接复制所有属性

可以把 `OperationState` 看成建造操作前填写的参数表。对一个已确认能通过属性完整重建的简单操作，下面展示等价的构建思路。

```cpp
OperationState state(op->getLoc(), op->getName());
state.addOperands(args);
state.addTypes(ty.getElementType());
state.addAttributes(op->getAttrs());
Operation *inner = rw.create(state);
```

`state` 本身还没插入 IR，`create` 才执行插入。只保留操作名会丢失 `cmpf` 的比较谓词，例如 `ogt` 与 `olt` 分别表示有序大于和有序小于。现代 MLIR 还用 Properties 存储操作固有字段，属性视图与底层存储并非一一对应。实验选择已有的克隆工具，避免为每个操作手写重建逻辑。

克隆仍有语义边界。张量类型的 encoding 可以描述布局，discardable attributes 是附加在操作上的可丢弃属性。描述张量各轴的提示移到标量上就失去了轴。实验遇到带编码的结果或根上有附加属性时保守退出。[Triton 这份源码](https://github.com/triton-lang/triton/blob/edc9cda7e34c5d7c78fe8185a6b981942ba130fa/lib/Dialect/Triton/Transforms/ReorderBroadcast.cpp)里的 `expandElementwiseResults` 则专门把 `tt.contiguity`、`tt.divisibility` 和 `tt.constancy` 从内部操作移到扩展结果上。该源码还识别元素完全相同的稠密常量，并处理多结果。固定提交与本机 Python 包应分开看待。

例如 `arith.constant dense<2.0> : tensor<4xf32>` 没有 `tt.splat` 生产者。要支持它，可以先用 `matchPattern(v, m_Constant(&attr))` 提取 `DenseElementsAttr`，检查 `attr.isSplat()`，记下标量常量属性。等所有输入检查完，再创建相应标量常量。若想继续穿过任意计算链证明每个元素相同，就进入了**一致性分析**的范围，需要规定哪些操作保持一致性、分支合流如何处理以及何时放弃判断。

## 六、验证器、返回值和改写边界

`verify` 无法解析时，先包含 `mlir/IR/Verifier.h` 并使用 `mlir::verify(op)`。若编译通过而链接报未定义符号，检查是否链接了 `MLIRIR` 或包含它的共享库。验证器检查声明的类型、结构、属性和自定义约束。把合法的 `ogt` 换成合法的 `olt` 仍能通过验证，2 和 3 的比较结果却反过来了。

不要在普通 Pattern 中把下面的代码当作回滚机制。

```cpp
// 反例
Operation *tmp = rw.create(state);
if (failed(mlir::verify(tmp))) {
  rw.eraseOp(tmp);
  return failure();
}
```

插入和删除已经发出修改通知，验证失败还可能产生错误诊断。[重写契约](https://mlir.llvm.org/docs/PatternRewriter/)要求匹配确定之前保持 IR 不变。把所有可能拒绝候选的条件放到创建之前。成功时必须实际更新、替换或删除根。调试期让 `--verify-each` 检查阶段输出，再用语义测试检查值。

| 场合 | 该怎么返回 | 谁解释它 |
|---|---|---|
| 普通条件检查 | `success(ok)` 等价于 `failure(!ok)` | 调用方用 `succeeded` 或 `failed` 判断 |
| 合法 IR 没匹配上 | `failure()` 或 `rw.notifyMatchFailure(op, "expected splat")` | 驱动器可继续试别的规则 |
| 改写完成 | `success()` | 驱动器调度受影响操作 |
| 验证器发现真正错误 | `return emitOpError("...")` | 产生正式诊断并返回失败 |
| 要返回数据且可能失败 | `FailureOr<Type>` | 先判断 `failed(t)`，再取 `*t` |
| 查询可选信息 | `std::optional<T>` 与 `std::nullopt` | 允许正常缺省 |
| 数据流分析更新状态 | `ChangeResult::Change` 或 `NoChange` | 求解器判断是否需要传播变化 |
| 整个阶段无法完成 | `signalPassFailure(); return;` | Pass 管理器收到失败，函数本身返回 `void` |

例如把第一道检查单独抽出来，函数成功时还要交回一个类型，就可以这样写。

```cpp
FailureOr<Type> scalarResult(Operation *op) {
  if (op->getNumResults() != 1)
    return failure();
  auto t = dyn_cast<RankedTensorType>(op->getResult(0).getType());
  if (!t)
    return failure();
  return t.getElementType();
}
```

匹配失败是常态。完全没有可优化的操作，驱动器照样可以成功结束。反过来，规则一直成功也可能让整个阶段失败，例如两条相反的规则不停把铺满前移再后移。支持 LLVM 调试日志的构建可加 `-debug-only=greedy-rewriter` 观察失败原因，普通发行构建可能不接受这个选项。

## 七、究竟是谁删掉了旧 splat

先把第一节的变化定格在只改完加法的一刻。虚线是刚刚消失的使用关系。此刻 `%A` 还有乘法使用，`%B` 还有比较使用，两个都不能删。

```graphviz
digraph uses {
  node [shape=box,style=rounded]
  A [label="%A"]; B [label="%B"]; old [label="旧张量加法（已移除）",style=dashed]
  add [label="标量加法"]; S [label="新 splat"]; M [label="张量比较"]; P [label="张量乘法"]; E [label="张量 exp"]
  a -> A; b -> B; a -> add; b -> add
  A -> old [style=dashed]; B -> old [style=dashed]
  add -> S; S -> E; S -> M; B -> M; A -> P; x -> P
}
```

`replaceOpWithNewOp` 创建新的 splat，把旧加法的所有使用点接到它的结果上，移除旧加法。旧加法的两个输入各失去一次使用。等比较也标量化，`%B` 才失去最后一个使用点。等指数和比较都标量化，中间的加法结果也无需再铺满。

**死代码消除**（DCE）会清理结果无人使用且可安全移除的操作。贪婪驱动器维护一个待处理列表（worklist），通过监听器（listener）接收编辑通知。[驱动器源码](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/Utils/GreedyPatternRewriteDriver.cpp)可以沿着 `notifyOperationErased`、`addOperandsToWorklist`、`isOpTriviallyDead` 搜索。不同版本会调整筛选和死代码检查的实现。下面只画出与本例相关的路径。

```mermaid
flowchart TD
  A["替换旧比较"] --> B["删除事件让输入定义者有机会重新入队"]
  B --> C["取出旧 splat"]
  C --> D{"仍有使用点？"}
  D -->|有| E["保留，仍可尝试别的规则"]
  D -->|无| F{"这条操作可安全移除？"}
  F -->|是| G["驱动器调用 eraseOp"]
  F -->|否| E
```

驱动器还可以做折叠（folding，例如把已知常量的计算直接化简）和区域简化。操作自己提供的 fold 钩子与另行注册的规范化模式是两条路径。传入一个自建规则集不会自动收齐所有方言的规范化规则。

### 哪些删除必须自己完成

| 意图 | 在普通重写器中使用 | 原操作的命运 |
|---|---|---|
| 改某个字段 | `modifyOpInPlace` | 保留并发出修改通知 |
| 只换某个值的全部使用点 | `replaceAllUsesWith` | 仍存在 |
| 用现成值替换根 | `replaceOp` | 移除 |
| 新建操作并替换根 | `replaceOpWithNewOp` | 移除 |
| 直接移除，无结果需要接回 | `eraseOp` | 必须先证明无人使用且语义允许 |
| 附带产生无用的纯计算 | 交给贪婪驱动器的 DCE | 有其他使用点就保留 |

`replaceOp` 后再次 `eraseOp(op)` 会访问已经释放的对象。`use_empty()` 只说明结果没被用，写内存的 `tt.store` 本来就没结果，删除它会改变程序行为。若要消掉被覆盖的硬件配置写入，还须证明两次写之间无人读取、第一条不触发动作、没有其他可观察效果。这类证明属于专门的优化。

再看一个容易漏测的输入。

```mlir
%u = tensor.splat %a : tensor<4xf32>
%v = arith.addf %u, %u : tensor<4xf32>
```

这里有两个使用点（use），却只有一个不同的使用者（user）。若手动先删左输入的生产者，再问右输入是否无人使用，右边已经是悬空指针。必须手动清理时，对这类独立叶子先用 `llvm::SmallPtrSet<Operation *, 4>` 去重，替换完根后再逐个检查 `isOpTriviallyDead`。本例让驱动器清理更简单。

### 怎么证明规则会停

看一条没有分支的链，S 表示铺满，大写表示张量计算，小写表示标量计算。

```text
SQRT(EXP(ADD(S(a), S(b))))       3 个张量算术或数学操作
SQRT(EXP(S(add(a,b))))           2 个
SQRT(S(exp(add(a,b))))           1 个
S(sqrt(exp(add(a,b))))           0 个
```

要数范围内**所有**产生张量的算术和数学计算，包括此刻还匹配不上的那些。只数当前能匹配的根，第一次改写会让加法退出、指数进入，数量可能不变。只看本规则，每次删一个张量计算，增加标量计算和 splat，所选计数严格下降且下界为零。加入逆向规则后要重新证明。驱动器的迭代上限也不能代替证明，内层工作列表若不断产生工作，未必能走到下一轮。

## 八、runOnOperation、walk 和 Pattern 怎样配合

PassManager 按流水线调度 Pass。模块级 Pass 在当前模块上执行一次。若把函数级 Pass 嵌套调度到两个 `func.func`，则各执行一次，甚至可以并行。`tt.func` 对应 `triton::FuncOp`。函数级 Pass 要尊重作用域，不能顺手修改兄弟函数。`runOnOperation` 只提供入口，进入后要做什么由你决定。

```mermaid
flowchart TD
  P["PassManager"] --> R["runOnOperation"]
  R --> Q["只读 walk 或 getAnalysis"]
  R --> W["一次性修改用 IRRewriter"]
  R --> S["构造 RewritePatternSet"]
  Q -.->|提取稳定配置| S
  S --> G["applyPatternsGreedily"]
  G --> M["匹配局部规则"]
  M --> E["用驱动器给的 PatternRewriter 修改"]
  E -->|受影响节点| G
  G -->|达到不动点| Z["返回 Pass"]
```

### walk 走的是包含关系

`module.walk` 从模块进入函数，再进入块中的指令。`getDefiningOp` 沿数据依赖逆向走，`getUsers()` 沿数据依赖正向走。一个加法的两个生产者通常与它处于同一个块，遍历加法内部找不到它们。

只想统计广播时，可以写 `module.walk([&](tensor::SplatOp) { ++count; });`。回调的参数类型会筛选操作。需要跳过条件分支、找到第一个浮点加法就停时，可以这样写，涉及 `scf::IfOp` 时包含 `mlir/Dialect/SCF/IR/SCF.h`。

```cpp
Operation *found = nullptr;
WalkResult result = module.walk<WalkOrder::PreOrder>(
    [&](Operation *op) -> WalkResult {
      if (isa<scf::IfOp>(op))
        return WalkResult::skip();
      if (isa<arith::AddFOp>(op)) {
        found = op;
        return WalkResult::interrupt();
      }
      return WalkResult::advance();
    });
```

`advance()` 正常继续。`skip()` 剪掉当前节点的子树，后续兄弟仍会访问。`interrupt()` 结束整次遍历，本例的 `result.wasInterrupted()` 恰好表示找到了目标。若回调返回 `void`，普通 `return;` 只结束这一次回调。普通遍历默认后序，先子后父，要剪枝就显式选择先父后子的 `PreOrder`。

在 Pattern 外自己编辑 IR，用 `IRRewriter`，需要创建操作时先 `rw.setInsertionPoint(op)`。下面只演示前序遍历删除当前节点的安全写法，范围限制在模块内部的无用 splat。

```cpp
IRRewriter rw(module.getContext());
module.walk<WalkOrder::PreOrder>([&](Operation *op) -> WalkResult {
  if (isa<tensor::SplatOp>(op) && isOpTriviallyDead(op)) {
    rw.eraseOp(op);
    return WalkResult::skip();
  }
  return WalkResult::advance();
});
```

前序删除后必须阻止继续访问已销毁的内部结构。后序访问当前节点时子树已走完，可以直接删除当前节点。两种遍历都不保证自动回访此前看过的生产者。若先收集再统一修改，还要确保删除父节点不会让列表里的子节点指针失效，并先解决使用者依赖。

### 什么时候分阶段

- 只想打印、查找、做一次检查，用 `walk`。始终必须成立的约束适合写进操作验证器。只在特定硬件阶段才成立的限制适合单独检查，遇到错误时发诊断、打断遍历，再由 Pass 调用 `signalPassFailure()`。
- 局部规则会相互创造机会时，用同一个规则集。`applyPatternsGreedily(module, ...)` 处理模块内部区域，不要在每个操作的 `walk` 回调里重新构造整套规则。要从指定操作集合启动，可研究 `applyOpPatternsGreedily`。
- 必须先完成 splat 下沉，再规划布局时，分两次调用驱动器或拆两个 Pass。第二阶段创造的第一阶段机会不会自动重跑。可把注册逻辑提取为 `populateSplatPatterns(RewritePatternSet &patterns)`，让不同阶段复用。
- 需要全局决策时，先分析再把选定的配置按值传给规则，例如 `patterns.add<MyPattern>(ctx, minElements)`。自定义构造函数初始化基类和成员。阈值要靠目标机器的测量确定。
- 若要求低层化（lowering，即把高层操作翻译成更接近硬件的表示）结束后某种操作必须消失，使用 [Dialect Conversion](https://mlir.llvm.org/docs/DialectConversion/)。通过 `ConversionTarget` 标出非法操作，用 `OpConversionPattern` 和必要的 `TypeConverter` 完成转换。`applyPartialConversion` 要求明确非法的操作得到合法化，普通贪婪驱动器允许未匹配的操作留下。

## 九、亲眼观察 Analysis 什么时候失效

回到实验中的 `before=1 cached=1 fresh=0`。先注意 `TensorAdds` 特意只数返回有秩张量的加法。若只写 `isa<arith::AddFOp>`，一个张量加法换成一个标量加法，重算仍是 1，实验就测不出差别了。

**分析**（Analysis）是根据某一时刻的 IR 计算出的信息。比如支配关系描述到达某个位置是否必经另一个位置，活跃性描述某个值在哪些位置之后还可能被使用。为了避免反复计算，AnalysisManager 按操作作用域和分析类型标识（TypeID）缓存对象。两个函数各自的分析可以分开存放。`getAnalysis<T>()` 返回引用，初次请求才构造。

```mermaid
sequenceDiagram
  participant P as Lab Pass
  participant A as AnalysisManager
  participant G as Greedy Driver
  P->>A: 请求 TensorAdds
  A-->>P: 构造并返回 1
  P->>G: 执行规则
  G-->>P: 张量加法已变为标量
  P->>A: 再请求 TensorAdds
  A-->>P: 缓存命中 1
  P->>A: clear
  P->>A: 再请求 TensorAdds
  A-->>P: 重新扫描得到 0
```

这里有两个独立的时间点。替换完成时，旧统计在逻辑上已经过期。调用 `clear()` 时，缓存对象才被清掉。第一次读取把 `unsigned` 拷贝出来，所以清理后仍可打印。若保存 `auto &before`，清理后再访问它就可能发生释放后使用。

更危险的是分析保存 `DenseMap<Operation *, TileConfig>`，用操作地址索引分块配置。旧加法删除后，分析对象即便还活着，里面的键也可能已悬空。分配器还可能把同一地址给新操作，让查表意外命中旧配置。连仍然存活的 `math.exp` 也换了输入，依赖输入来源的结论需要重审。

### 把实验改成两次 Pass

在 `lab.cpp` 中暂时用下面内容替换 `runOnOperation`，仍用同一条编译命令构建，再用同一进程连续执行两次。

```cpp
void runOnOperation() override {
  unsigned n = getAnalysis<TensorAdds>().count;
  llvm::errs() << "read " << n << "\n";
  markAllAnalysesPreserved();
}
```

```bash
./lab-opt --pass-pipeline='builtin.module(lab-reorder-broadcast,lab-reorder-broadcast)' \
  test.mlir > /dev/null
```

保留声明时预期一次 `construct 1`、两次 `read 1`。删除保留声明再编译，默认规则下两次读取前各构造一次。两次单独启动进程不能观察这个差别，因为它们不共享缓存。

从 [Pass.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Pass/Pass.cpp) 搜索 `am.invalidate`，再到 [AnalysisManager.h](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/Pass/AnalysisManager.h) 看 `AnalysisMap`、`NestedAnalysisMap` 和 `isInvalidated`。常规 Pass 执行结束时，框架依据保留声明处理缓存，之后按需重建。保留声明是开发者的保证，框架不会逐条推导改写影响。

| 动作 | 生效时间与范围 |
|---|---|
| 不声明保留 | Pass 边界按默认规则淘汰未保留的分析 |
| `markAllAnalysesPreserved()` | 声明全部仍有效，适合只读 Pass |
| `markAnalysesPreserved<T>()` | 声明指定分析仍有效，需自己保证 |
| `getAnalysisManager().invalidate(pa)` | 立即依据保留集合及失效规则判断 |
| `getAnalysisManager().clear()` | 立即清掉当前及子级缓存，旧引用不可再用 |

例如只想保留支配信息，可以在**已证明相关控制流和区域结构保持有效**时用下面的代码。不要仅看自己的模式只改了加法就做此保证，驱动器自身也可能简化区域。

```cpp
AnalysisManager::PreservedAnalyses pa;
pa.preserve<DominanceInfo>();
getAnalysisManager().invalidate(pa);
```

### 一个分析依赖另一个分析

假设片上存储分配依赖张量活跃区间。只有旧分配方案和活跃区间均被保留时，才允许复用该方案。在分析类里显式表达依赖，以下 `LiveRanges` 和 `plan` 由工程实现。

```cpp
struct Allocation {
  Allocation(Operation *root, AnalysisManager &am) {
    plan(root, am.getAnalysis<LiveRanges>());
  }
  bool isInvalidated(const AnalysisManager::PreservedAnalyses &pa) {
    return !pa.isPreserved<Allocation>() ||
           !pa.isPreserved<LiveRanges>();
  }
};
```

`isInvalidated` 返回真表示丢弃。仅在构造函数里查询另一项分析，还没有写出这条失效规则。若随后直接内存访问（DMA）的搬运调度依赖分配结果，同样要追踪依赖。

**还有一种情况，等驱动器返回再清缓存已经太晚。** 在第一次替换加法之后，下一次匹配指数就可能读到旧数据，两次匹配之间没有回到 `runOnOperation`。一般按以下顺序考虑做法。

1. 能从当前根重新查到的信息，例如使用次数，匹配时现查。硬件容量、编译选项等稳定配置可以按值传入。
2. 全局信息只在下一阶段需要时，拆 Pass，或在阶段之间显式清理再请求。
3. 每次改写都要全局信息时，考虑增量维护。通过 `RewriterBase::Listener` 接收插入、替换、删除和原地修改通知，覆盖折叠、死代码清理、嵌套区域变化等路径。开发时定期全量重算，与增量结果比较。若覆盖不全，宁可重新分析。

## 十、给自己的方言定义一个操作接口

逐元素性质已有 Trait。当不同操作需要按各自逻辑回答“这次计算有多少次逻辑算术运算”时，可以定义一个带方法的接口。先看最小的生成实验。ODS 是 MLIR 的操作定义规范，TableGen 是读取这类声明并生成代码的工具。保存 `LabInterfaces.td`。

```tablegen
include "mlir/IR/OpBase.td"
def ComputeCostOpInterface : OpInterface<"ComputeCostOpInterface"> {
  let cppNamespace = "::mlir::lab";
  let methods = [
    InterfaceMethod<"Count logical arithmetic operations.",
                    "int64_t", "getComputeCost", (ins)>
  ];
}
```

`InterfaceMethod` 的四项依次给出说明、C++ 返回类型、方法名和参数列表。`(ins)` 表示无额外参数。运行以下命令生成声明和定义。

```bash
for kind in decls defs; do
  mlir-tblgen-23 -I "$(llvm-config-23 --includedir)" \
    -gen-op-interface-$kind LabInterfaces.td -o $kind.inc
done
grep getComputeCost decls.inc
```

生成文件里可以找到 `int64_t getComputeCost();` 和向具体操作转发的 `Model<ConcreteOp>`。这种把不同 C++ 类型隐藏在统一调用入口之后的做法称为类型擦除。实际工程可把生成步骤交给 CMake。

```cmake
set(LLVM_TARGET_DEFINITIONS LabInterfaces.td)
mlir_tablegen(LabInterfaces.h.inc -gen-op-interface-decls)
mlir_tablegen(LabInterfaces.cpp.inc -gen-op-interface-defs)
add_public_tablegen_target(LabInterfacesIncGen)
```

让方言库依赖 `LabInterfacesIncGen`，在公共头文件包含 `mlir/IR/OpDefinition.h`、`<cstdint>` 和生成的 `LabInterfaces.h.inc`，在一个实现文件包含公共头和 `LabInterfaces.cpp.inc`。接下来是假设已有 `Lab_Op` 基类且 C++ 命名空间为 `mlir::lab` 的接入片段，独立实验无需添加这些行。

```tablegen
include "LabInterfaces.td"
def Lab_AddOp : Lab_Op<"add",
    [DeclareOpInterfaceMethods<ComputeCostOpInterface>]> {
  let arguments = (ins F32:$lhs, F32:$rhs);
  let results = (outs F32:$result);
}
```

`DeclareOpInterfaceMethods` 让生成的操作类声明方法。给它补上实现，调用方就能从任意操作查询。

```cpp
int64_t mlir::lab::AddOp::getComputeCost() { return 1; }

void printCosts(ModuleOp module) {
  module.walk([](Operation *op) {
    if (auto cost = dyn_cast<mlir::lab::ComputeCostOpInterface>(op))
      llvm::errs() << op->getName() << " " << cost.getComputeCost() << "\n";
  });
}
```

同样的接口可以让矩阵乘法按每次乘加计两次浮点运算的约定返回 `2*M*N*K`。若维度动态或乘积会溢出，需要设计“未知”的返回方式。若规则只处理实现该能力的操作，可以派生 `OpInterfaceRewritePattern<mlir::lab::ComputeCostOpInterface>`。运算量只能辅助收益判断，不能代替第二节的等价条件。已有内存效果、类型推导等需求优先复用 [MLIR 公共接口](https://mlir.llvm.org/docs/Interfaces/)。

## 十一、把结论写成回归测试

恢复第五节的程序。FileCheck 按顺序在输出中匹配文本，`[[S:...]]` 捕获名字，`[[S]]` 要求后面使用同一个名字。这样既能容忍打印器重新编号，也能检查指数和比较是否共享同一条标量加法。保存 `check.txt`。

```text
CHECK-LABEL: func.func @chain(
CHECK-NOT: tensor.splat %arg1
CHECK: %[[A:[a-zA-Z0-9_]+]] = tensor.splat %arg0 : tensor<4xf32>
CHECK-NOT: tensor.splat %arg1
CHECK: %[[S:[a-zA-Z0-9_]+]] = arith.addf %arg0, %arg1 fastmath<contract> : f32
CHECK: %[[E:[a-zA-Z0-9_]+]] = math.exp %[[S]] : f32
CHECK: tensor.splat %[[E]] : tensor<4xf32>
CHECK: %[[M:[a-zA-Z0-9_]+]] = arith.cmpf ogt, %[[S]], %arg1 : f32
CHECK: tensor.splat %[[M]] : tensor<4xi1>
CHECK: arith.mulf %[[A]], %arg2 : tensor<4xf32>
```

```bash
./lab-opt --lab-reorder-broadcast --verify-each test.mlir > out.mlir
FileCheck-23 check.txt < out.mlir
./lab-opt --lab-reorder-broadcast out.mlir > twice.mlir
diff -u out.mlir twice.mlir
```

本机 MLIR 23 上检查通过，第二次运行得到 `before=0 cached=0 fresh=0`，两份 IR 无差异。`CHECK-NOT` 只约束相邻匹配之间的区间。若要在整份本例输出里排除旧的第二个广播，可以加 `FileCheck-23 --implicit-check-not='tensor.splat %arg1' check.txt < out.mlir`。这个测试依赖当前打印器的参数名和顺序，跨版本调整时要核对数据依赖。

再试几种改动，先预测哪项检查会失败。

| 改动 | 期望观察 |
|---|---|
| 让加法两边都用 `%A` | 同一生产者提供两次输入，没有重复释放 |
| 让加法右边改用 `%x` | 张量加法留下，连带阻断下游标量化 |
| 把 `ogt` 改成 `olt` | 标量比较也要变成 `olt`，原检查应失败 |
| 让一个输入来自均匀的稠密常量 | 独立规则只认直接 splat，留意驱动器折叠及上游规则的差异 |
| 增加一个无返回值的空函数体，只含 `func.return` | 任意根版本须在访问结果前拒绝零结果操作 |

最后再单独测性能。先固定输入形状、布局、目标设备和编译选项，对比打开和关闭规则后的低层指令、寄存器使用和预热后的执行时间。一个 `tensor<32x64xf32>` 有 2048 个逻辑位置，标量 IR 里只写一条加法，后端仍可能让多个线程各执行一次。没有设备测量，就只能报告 IR 的变化。

回到最初的三个现象。越界来自把任意候选当作单结果操作。两个旧广播去留不同，取决于各自最后一个使用点何时消失。统计读到旧值，则因为驱动器已经改完 IR，分析缓存还保留着先前的结论。下一次遇到类似问题，可以分别在**取结果之前、替换根之后、重新请求分析时**停下来检查，三个位置各看一件事。
