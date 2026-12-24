---
author: hqu-little-boy
pubDatetime: 2026-12-24T14:19:00Z
title: 从四次提交读懂 Triton CombineDotAndAdd：把偏置搬进点积，为什么会把 1 算成 0？
featured: false
draft: false
tags:
  - Triton
  - MLIR
  - LLVM
  - C++
  - AI编译器
description: 从一次减法改错符号和一次 SSA 支配失败出发，逐行读懂 DotOpInterface、Use 与 User、OperationState 和 APInt。再追到 NVIDIA WGMMA 的部分累加，手算 maxNumImpreciseAcc 如何改变偏置参与计算的时机。
---

假设矩阵乘法分两段算，一个输出元素的两个部分和恰好是 `16777216` 和 `-16777216`。最后给结果加上偏置 `1`。先让两个大数抵消，再加 1，答案是 1。把 1 填进矩阵乘法的初始累加器呢？如果每次相加都舍入到单精度浮点数，答案可能变成 **0**。

这道题有意思的地方在于，翻开 Triton 的中间代码，根本看不到这两个大数。眼前只有一条 `tt.dot` 和一条加法。要看见改变的那对括号，得一直追到后端怎样拆分矩阵乘法。

先从更好查错的整数开始。[上一篇 CombineSelectAndLoad](/posts/triton-combine-select-load-pass-lab/)从消费者往回找加载指令。这次反过来，从产生结果的点积往下找消费者。沿着 `ttlr-lab` 的 B3 练习读 `lib/Transforms/Combine.cpp`，四次提交各留下一道可以自己验证的问题：

| 提交 | 先猜答案，再读代码 |
| --- | --- |
| `496bcb7` | 同一条加法两次引用点积，算一个使用者还是两次使用？ |
| `7ca4ceb` | 减号左右不再写反，为什么正确答案是 −7，改完却得到 13？ |
| `3116b8b` | 不再生成非法程序，为什么新增的测试仍然要求另一种输出？ |
| `3cc23b4` | 何时可以把两个常量先相加？为什么带精度限制的普通点积和缩放点积走不同分支？ |

## 先认出第三个输入

MLIR 是构建编译器的一套基础设施。编译器在生成机器码之前使用的程序表示叫 IR（中间表示），这里读的是 Triton 的 TTIR。名字里的 `tt` 和 `arith` 是方言，即一组有各自语法和语义的操作。每条操作叫 Operation，简称 Op。下面是一份可以单独保存为 `bias.mlir` 的输入：

```mlir
tt.func @integer_bias(%a: tensor<16x16xi8>, %b: tensor<16x16xi8>,
                      %x: tensor<16x16xi32>) -> tensor<16x16xi32> {
  %zero = arith.constant dense<0> : tensor<16x16xi32>
  %d = tt.dot %a, %b, %zero : tensor<16x16xi8> * tensor<16x16xi8> -> tensor<16x16xi32>
  %r = arith.addi %d, %x : tensor<16x16xi32>
  tt.return %r : tensor<16x16xi32>
}
```

`@integer_bias` 是函数名，`%a` 等是值名。`tensor<16x16xi8>` 是 16 行、16 列、每个元素 8 位的整数张量。`dense<0>` 用一个 0 表示全部 256 个元素都是 0，这种重复同一个元素的常量叫 **splat 常量**。输入是 i8，输出是 i32；加法对两个同形状张量中对应位置逐个相加。这里称 `%x` 为偏置，只是指额外加上的张量，没有隐式的向量广播。

对 `A[M,K]` 和 `B[K,N]`，取 A 的第 i 行与 B 的第 j 列，对应元素相乘再求和，得到一个点积 `P[i,j]`。K 是被求和消去的维度，叫归约轴。`tt.dot` 一次描述一整块这样的输出，还接受一个累加初值 C：

```text
P[i,j] = A[i,0] × B[0,j] + … + A[i,K-1] × B[K-1,j]
D[i,j] = P[i,j] + C[i,j]
R[i,j] = D[i,j] + X[i,j]
```

以后省略下标，写成 `D = P + C`。累加器是保存并更新部分和的位置，第三个输入指定它的初值。纯矩阵乘法也要传 C，只不过传零。现在考虑普通回绕整数运算，`(P + 0) + X` 可以直接写成 `P + X`。目标函数体只剩：

```mlir
%d = tt.dot %a, %b, %x : tensor<16x16xi8> * tensor<16x16xi8> -> tensor<16x16xi32>
tt.return %d : tensor<16x16xi32>
```

```mermaid
flowchart TD
  subgraph pre[融合前]
    A["A、B、零初值"] --> D["tt.dot"]
    D -->|%d| J["arith.addi"]
    X["偏置 X"] --> J
    J -->|%r| R["tt.return"]
  end
  subgraph post[融合后]
    B["A、B"] --> E["tt.dot"]
    Y["偏置 X"] -->|输入 2| E
    E -->|%d| S["tt.return"]
  end
```

图中箭头表示数据依赖。融合消去的是 TTIR 里的一条独立加法。它是否对应更少的机器指令，等读完后端再判断。

## 496bcb7：从一个结果找到唯一的输入槽

Pass 是编译器的一轮分析或变换。`--lab-combine` 把若干局部改写规则（Pattern）交给 `applyPatternsGreedily`：驱动器反复尝试匹配、重写和简化，直到没有进一步变化或达到限制。这次注册时多加了一个名字：

```cpp
patterns.add<CombineAddPtr, CombineSelectAndLoad, CombineDotAndAdd>(ctx);
```

第一版开头如下：

```cpp
struct CombineDotAndAdd : OpInterfaceRewritePattern<triton::DotOpInterface> {
  using OpInterfaceRewritePattern::OpInterfaceRewritePattern;

  LogicalResult matchAndRewrite(triton::DotOpInterface op,
                                PatternRewriter &rewriter) const override {
    if (!op->hasOneUse())
      return failure();
    auto res = op->getOpResult(0);
    auto compute = *res.getUsers().begin();
    // 后面检查 compute 的具体类型
```

`struct ... : ...` 表示继承，尖括号告诉基类匹配什么，`using` 继承构造函数。`override` 让编译器检查这个方法确实重写了基类的虚函数。`PatternRewriter &` 是驱动器交给我们的改写工具的引用。`failure()` 表示这条规则不适用，应保持 IR 不变；`success()` 表示已完成改写。不要在创建了半条新计算链之后才决定返回失败。

上一篇的 `OpRewritePattern<arith::SelectOp>` 只把具体的 select 交给方法。这里的 **接口**（Interface）约定一组共同可调用的方法，不限定只能有一种 Op。打开 `include/triton/Dialect/Triton/IR/TritonOpInterfaces.td` 找 `DotOpInterface`，再到 `TritonOps.td` 找谁实现了它。`.td` 是 TableGen 的声明文件，MLIR 用其中的操作定义规范（ODS）生成 C++ 访问器和验证代码。

- `tt.dot` 计算 `AB + C`。
- `tt.dot_scaled` 先按对应因子缩放输入，抽象成 `scale(A, SA) × scale(B, SB) + C`。

两者都有 A、B、结果 D。`op.getD()` 调用接口方法，`op.getOperation()` 取出底层 `Operation *`，`op->getOperand(2)` 则透过包装访问通用操作。翻一下 scaled 的 `arguments`，值操作数依次是 `a, b, c, a_scale?, b_scale?`；打印格式却把 `scale` 放在对应输入旁。**数操作数要看声明顺序，不能数打印文本里的百分号。** 这个位置约定只对已核对的两类操作成立。

### 一条乘法，为什么打印两次？

SSA 是静态单赋值：一个值只有一个定义，可以在多个地方被引用。`Value` 是编译器指向这个值的句柄，不是运行时矩阵本身。下面先用标量把每一次引用画出来：

```mlir
%v = arith.addf %a, %b : f32
%m = arith.mulf %v, %v : f32
%s = arith.subf %v, %c : f32
%r = arith.addf %m, %s : f32
```

```graphviz
digraph uses {
  graph [rankdir=TB, nodesep=0.28, ranksep=0.45, bgcolor="transparent"]
  node [shape=box, style=rounded, fontsize=13, margin="0.36,0.14"]
  p [label="arith.addf"]
  v [shape=ellipse, label="%v : OpResult"]
  a [label="OpOperand 0"]
  b [label="OpOperand 1"]
  c [label="OpOperand 0"]
  m [label="arith.mulf → %m"]
  s [label="arith.subf → %s"]
  r [label="arith.addf → %r"]
  p -> v; v -> {a b c}; {a b} -> m; c -> s; {m s} -> r
}
```

`OpResult` 是生产者的输出，`OpOperand` 是消费者的一个输入槽。槽里引用某个值就形成一次 **Use**；拥有那个槽的操作叫 **User**。因此图中 `%v` 有三次 Use，两个不同的 User。用下面的代码在第一条加法处检查它（假定 `addOp` 是该加法的 C++ 包装，示例在 `mlir` 命名空间下）：

```cpp
OpResult v = addOp->getResult(0);
assert(v.getOwner() == v.getDefiningOp());
assert(v.getOwner()->getResult(v.getResultNumber()) == v);
llvm::SmallPtrSet<Operation *, 4> unique;
for (OpOperand &use : v.getUses()) {
  Operation *user = use.getOwner();
  unique.insert(user);
  assert(use.get() == v);
  llvm::outs() << user->getName() << " #" << use.getOperandNumber() << "\n";
}
llvm::outs() << v.getNumUses() << " uses, " << unique.size() << " users\n";
```

一种可能的输出是：

```text
arith.subf #0
arith.mulf #1
arith.mulf #0
3 uses, 2 users
```

使用链的次序不保证与文本顺序一致。`getUsers()` 相当于对每个 Use 取 `use.getOwner()`，不会去重。只想统计不同指针可以用上面的 `SmallPtrSet`（头文件 `llvm/ADT/SmallPtrSet.h`），还要保留首次遇到顺序可用 `llvm::SetVector`。别把集合大小为 1 当成 `hasOneUse()`。

| 从哪里出发 | 调用 | 到达哪里 |
| --- | --- | --- |
| 一个 `OpResult` | `getOwner()`、`getResultNumber()` | 生产者、它的第几个输出 |
| 一个 `OpOperand` | `getOwner()`、`getOperandNumber()` | 消费者、它的第几个输入 |
| 消费者 | `getOperand(i)`、`getOpOperand(i)` | 被引用的值、槽本身；复数形式分别遍历值和槽 |
| 任意 `Value` | `getDefiningOp<T>()` | 尝试找到类型为 T 的定义操作，失败返回空句柄 |
| 一个块参数 `BlockArgument` | `getOwner()` | 所属块；`getDefiningOp()` 返回空指针 |
| 一个值 | `getType()`、`getLoc()`、`getContext()` | 类型、源位置、管理类型和方言等对象的上下文 |
| 一个值 | `getParentBlock()`、`getParentRegion()` | 定义所在的基本块与包围它的区域 |

基本块（Block）是按顺序排列的一段操作，区域（Region）可以包含多个块。函数入口参数也是块参数，所以不能对任意 `Value` 直接假设有生产者。图中乘法的两个槽还满足：

```cpp
OpOperand &l = mulOp->getOpOperand(0);
OpOperand &r = mulOp->getOpOperand(1);
assert(&l != &r && l.get() == r.get());
Value local = mulOp->getOperand(0);
local = newValue;  // 只改局部句柄
rewriter.modifyOpInPlace(mulOp, [&] { l.set(newValue); }); // 才改左槽
```

回到上一篇：`loaded.getDefiningOp<triton::LoadOp>()` 向上找生产者；向下检查是否全部用在 select 的真分支，用 `getUsers()` 只能判断消费者类型，还得看槽号：

```cpp
for (OpOperand &u : loaded.getUses())
  if (!isa<arith::SelectOp>(u.getOwner()) || u.getOperandNumber() != 1)
    return failure();  // select 的 0、1、2 分别是条件、真值、假值
```

没有任何使用时循环也会通过。如果还要求至少有一次使用，要另查 `use_empty()`。

### Operation 与结果的 hasOneUse 等价吗？

单结果时等价。多结果时，Operation 合计所有输出，Value 只看自己。试着读一次带进位的无符号加法：

```mlir
%sum, %carry = arith.addui_extended %a, %b : i32, i1
%x = arith.addi %sum, %c : i32
%y = arith.select %carry, %a, %b : i32
```

`%sum` 和 `%carry` 的 Owner 相同，结果号分别是 0 和 1，使用链独立。两个结果各用一次，操作合计用了两次。如果只剩 `%carry` 被用，操作的 `hasOneUse()` 为真，但 `getResult(0).use_empty()` 也为真！这时去解引用第零个结果的 `getUsers().begin()` 就错了。结果号与打印机起的 `%0`、`%1` 无关，连续三条单结果操作的结果号全是 0。

| 两个输出各用几次 | 第一个结果恰好一次 | 第二个结果恰好一次 | 整个操作恰好一次 |
| --- | --- | --- | --- |
| 0、0 | 否 | 否 | 否 |
| 1、0 | 是 | 否 | 是 |
| 0、1 | 否 | 是 | 是 |
| 1、1 | 是 | 是 | 否 |
| 2、1 | 否 | 是 | 否 |

对一个值，`getNumUses()` 要遍历整条使用链，U 次使用花 O(U)；`use_empty()` 和 `hasOneUse()` 只检查链头和必要的下一项，花 O(1)。`hasNUses(n)` 最多需要看到第 n+1 项，`hasNUsesOrMore(n)` 看到第 n 项即可。读源码可从 `mlir/IR/Value.h` 的 `user_begin()` 和 `use_begin()` 进入。

第四版把第一版开头改成了：

```cpp
Value result = op.getD();
if (!result.hasOneUse())
  return failure();
Operation *add = *result.getUsers().begin();
```

`Operation *` 里的星号声明指针，右边的星号解引用迭代器。先证明只有一项，才能安全取出它。`add` 只是变量名，此刻它也可能是 `tt.return`。真正要排除的是这两类输入：

```mlir
// 情况一：另一个输出需要未加偏置的 D
%r = arith.addi %d, %x : tensor<16x16xi32>
tt.return %d, %r : tensor<16x16xi32>, tensor<16x16xi32>
```

直接改 Dot 会把 `(P, P+X)` 改成 `(P+X, P+X)`。第二类更隐蔽：

```mlir
%r = arith.addi %d, %d : tensor<16x16xi32>
```

这里只有一个不同的消费者，却引用了两次。如果把所谓的“另一边”接回 Dot，Dot 的初值就会引用自己的输出。单次使用既防止误改共享结果，也排除了这个自依赖。

## 从匹配到创建：Arith 为什么没有一个通用的 add？

回到第一版，接下来这几行就是后来两次修补的起点：

```cpp
if (!isa<arith::AddFOp, arith::AddIOp, arith::SubFOp, arith::SubIOp>(compute))
  return failure();
auto lhs = compute->getOperand(0);
auto rhs = compute->getOperand(1);
auto lhsIsOpResult = lhs == res;
auto computeOperand = lhsIsOpResult ? rhs : lhs;
```

`isa<T, U>` 判断是否为列出的任一种类型。`lhs == res` 比较的是不是同一个 SSA 值，不比较矩阵内容。三目表达式 `条件 ? 真值 : 假值` 在 `%d + %x` 里选右边，在 `%x + %d` 里选左边，两次都取到 X。对于减法，这一步还能找到 X，却不能抹掉 X 原来在哪一边。

### 创建一条加法和判断一条加法是两件事

Arith 按数值语义而非每种位宽来划分操作。`i8`、`i32`、`i64` 这类未在类型上指定符号的整数以及 `index`（索引类型）用 `addi`，`f16`、`bf16`、`f32`、`f64` 用 `addf`。张量和向量看元素类型。整数除法却要区分有符号和无符号：同一串 8 位的 `11111110`，按 −2 除以 2 得 −1，按 254 除以 2 得 127。

```mlir
%i = arith.addi %a, %b : i32
%j = arith.addi %u, %v : vector<8xi16>
%f = arith.addf %p, %q : tensor<4x8xf32>
```

可以在 C++ 层提供统一入口。下面约定输入是 Arith 支持的标量或同形同类型张量、向量，使用默认属性；`FailureOr<Value>` 把失败与成功得到的值放在同一种返回类型里。

```cpp
static FailureOr<Value> createAdd(OpBuilder &b, Location loc, Value l, Value r) {
  if (l.getType() != r.getType()) return failure();
  Type e = getElementTypeOrSelf(l.getType());
  if (isa<FloatType>(e))
    return arith::AddFOp::create(b, loc, l, r).getResult();
  if (e.isSignlessInteger() || isa<IndexType>(e))
    return arith::AddIOp::create(b, loc, l, r).getResult();
  return failure();
}
```

`OpBuilder` 是创建并插入操作的工具，`PatternRewriter` 也能当作它使用。`getElementTypeOrSelf` 对 `tensor<4x8xf32>` 取 `f32`，对 `f32` 仍返回自身。它也能从内存引用 `memref` 取出元素类型，**并不代表**可以让 `arith.addf` 直接对两个内存引用做加法。若是开放输入的公共函数，还得检查容器。调用方先 `if (failed(sum)) return failure();`，再用 `*sum`。重建已有加法时还要另外决定原来的溢出或浮点属性能否继承。

### 怎样复用匹配条件，又不把乘法也当成加法？

如果只用一次，第一版的 `isa` 列表足够。若多个 Pass 都要分辨加、加减、四则运算，可以把返回布尔值的判断函数（谓词）按组组合。下面是教学工具，不是仓库里的新增代码：

```cpp
template <typename... Ops> struct OpGroup {
  static bool match(Operation *op) { return op && isa<Ops...>(op); }
};
using Add = OpGroup<arith::AddIOp, arith::AddFOp>;
using Sub = OpGroup<arith::SubIOp, arith::SubFOp>;
using Mul = OpGroup<arith::MulIOp, arith::MulFOp>;
using Div = OpGroup<arith::DivSIOp, arith::DivUIOp, arith::DivFOp>;
using Rem = OpGroup<arith::RemSIOp, arith::RemUIOp, arith::RemFOp>;

template <typename... Groups> bool isAnyOf(Operation *op) {
  return (Groups::match(op) || ...);
}
```

`...` 接受一串模板参数；最后一行是 C++17 的折叠表达式，`isAnyOf<Add, Sub>(p)` 展开为 `Add::match(p) || Sub::match(p)`。`op &&` 让块参数的空生产者也能安全传入。`isAnyOf<Add, Sub, Mul, Div>(p)` 故意不包括取余、带进位加法和特殊取整除法。若每个分支还要执行不同代码，可用 `llvm::TypeSwitch<Operation *, Kind>(p).Case<arith::AddIOp, arith::AddFOp>([](auto){ return Kind::Add; }).Default([](Operation *){ return Kind::Other; })`，其中 `Kind` 是自己定义的枚举。

Trait 是附着在操作类上的性质。例如 `OpTrait::Elementwise` 表示逐元素，`OpTrait::IsCommutative` 表示可交换。即使再要求两个输入、一个输出、输入输出同类型，`arith.muli` 和 `arith.xori` 也能符合这些条件。**把常量挪到可交换二元运算的右边，只需要交换能力；把 X 接到 Dot 的累加器，需要知道消费者确实在做加法。** 同样，能查询浮点快速数学标志的 `arith::ArithFastMathInterface` 不能区分加法和乘法。

若能控制方言定义，可以用 `NativeOpTrait` 标出 `AddLike`。若已有多个方言且不想改上游类，可定义有方法的接口，用外部模型（ExternalModel）把现有 Op 接到接口上。下面仅展示接线，假设已经用 TableGen 生成 `ArithmeticOpInterface`，约定无参方法 `getArithmeticKind()` 返回 `Kind`，并在加载方言前将注册表交给上下文：

```cpp
template <typename T, Kind K>
struct Model : ArithmeticOpInterface::ExternalModel<Model<T, K>, T> {
  Kind getArithmeticKind(Operation *) const { return K; }
};
// 在注册 DialectRegistry 的函数中：
registry.addExtension(+[](MLIRContext *ctx, arith::ArithDialect *) {
  arith::AddIOp::attachInterface<Model<arith::AddIOp, Kind::Add>>(*ctx);
  arith::AddFOp::attachInterface<Model<arith::AddFOp, Kind::Add>>(*ctx);
});
```

这样 `dyn_cast<ArithmeticOpInterface>(p)` 成功后就能问类别。普通外部注册不能用同样方式给已有类补一个原生 Trait。这里只处理两种加法，引入整套接口反而会把最重要的数值检查藏起来。

### OperationState：第一版为什么重建了一条算术操作？

第一版把 C 叫 `bias`，把 X 叫 `computeOperand`。`!!bias` 只检查句柄是否有效，`!isZeroIntegerOrFloat(bias)` 才在尝试排除零初值。C 为零时直接把输入 2 改成 X；否则它要在 Dot 前创建 `C op X`，其中 `op` 由原消费者决定：

```cpp
OperationState state(op->getLoc(), compute->getName(),
                     {bias, computeOperand}, {compute->getResultTypes()},
                     compute->getAttrs());
Operation *newCompute = rewriter.create(state);
auto newComputeResult = newCompute->getResult(0);
rewriter.modifyOpInPlace(op, [&]() {
  op->setOperand(2, newComputeResult);
});
// 两条路径最后都执行
rewriter.replaceOp(compute, res);
```

`OpState` 是已有操作的轻量包装基类；**`OperationState` 是待建操作的构造信息**。把构造器逐项展开，更容易看出编译器什么时候真正创建了值：

```cpp
OperationState state(op->getLoc(), compute->getName());
state.addOperands({bias, computeOperand});
state.addTypes(compute->getResultTypes());
state.addAttributes(compute->getAttrs());
Operation *created = rewriter.create(state);
Value value = created->getResult(0);
```

`addOperands` 追加已存在的输入 **Value**。新输出还不存在，只能 `addTypes` 指定 **Type**，多结果就按顺序给多个类型。`getLoc()` 选择诊断用的源位置，不决定插在哪一行。`getName()` 提供操作名，譬如 `arith.subi`。这条通用路径没有调用 `AddIOp` 的专用构造方法，不要指望它自动补全返回类型。若操作提供 `InferTypeOpInterface`，可以另行调用它推导。

沿用原属性也有边界。`addAttribute(name, attr)` 加一个，`addAttributes` 批量加；可丢弃的附加提示用 `getDiscardableAttr` 单独筛选。现代 MLIR 的固有数据可能放在强类型的 Properties 中，例如比较谓词或操作数分段大小。检查本版的 `getAttrs()` 能表示哪些内容，必要时查看 `getPropertiesAsAttribute()` 或 `state.getOrAddProperties<T>()`。不要把这几行当成能复制任意区域、控制流后继和自定义存储的克隆器。只换输入且结果类型不变，常常更适合用：

```cpp
IRMapping map;
map.map(oldLhs, newLhs);
map.map(oldRhs, newRhs);
Operation *copy = rewriter.clone(*oldOp, map);
```

映射按值而非槽号生效；如果两个槽原来引用同一个值，却要分别换成不同值，不能用两个同键映射来做。

反过来，若连输出类型也要改，`OperationState` 就很顺手。试把两个 `tt.splat`（把标量复制到每个元素的操作）之后的比较移到标量上：

```mlir
%a1 = tt.splat %a : f32 -> tensor<128xf32>
%b1 = tt.splat %b : f32 -> tensor<128xf32>
%p = arith.cmpf olt, %a1, %b1 : tensor<128xf32>
// 目标：先做一次有序小于比较，再复制布尔结果
%q = arith.cmpf olt, %a, %b : f32
%p1 = tt.splat %q : i1 -> tensor<128xi1>
```

在已经限定为可安全标量化、属性可复用的单结果算术或比较操作后，方法主体可以写成：

```cpp
auto ty = dyn_cast<RankedTensorType>(op->getResult(0).getType());
if (!ty) return failure();
SmallVector<Value> scalars;
for (Value v : op->getOperands()) {
  auto s = v.getDefiningOp<triton::SplatOp>();
  if (!s) return failure();
  scalars.push_back(s.getSrc());
}
OperationState st(op->getLoc(), op->getName());
st.addOperands(scalars);
st.addTypes(ty.getElementType());
st.addAttributes(op->getAttrs());
Operation *scalar = rewriter.create(st);
rewriter.replaceOpWithNewOp<triton::SplatOp>(op, ty, scalar->getResult(0));
return success();
```

`olt` 表示两个值都不是 NaN 且左边小于右边。输入是 `f32`，结果却是 `i1`。若从 `scalars.front()` 抄类型，比较就会错误地产生浮点数。这也解释了为什么通用重建要分别考虑输入、输出和属性。回到 B3，第一版即使全抄对了，仍有一个 `OperationState` 帮不了的忙：它不检查换了括号以后减号管的是谁。

## 7ca4ceb：交换了两个输入，答案从 7 变成 13

拿 `test/combine/errors/subtraction.mlir` 的第一个函数做个小实验。把零换成 2，把减法改成偏置在左。不要照搬原来的检查注释，原测试检查的是零初值。

```mlir
tt.func @reverse(%a: tensor<16x16xi8>, %b: tensor<16x16xi8>,
                 %bias: tensor<16x16xi32>) -> tensor<16x16xi32> {
  %c = arith.constant dense<2> : tensor<16x16xi32>
  %d = tt.dot %a, %b, %c : tensor<16x16xi8> * tensor<16x16xi8> -> tensor<16x16xi32>
  %r = arith.subi %bias, %d : tensor<16x16xi32>
  tt.return %r : tensor<16x16xi32>
}
```

第一版固定用 `{bias, computeOperand}`，即 `{C, X}`。第二版改成在原来 D 的位置放 C：

```cpp
SmallVector<mlir::Value> operands;
if (lhsIsOpResult) {
  operands.push_back(bias); // 旧变量名，指 C
  operands.push_back(rhs);
} else {
  operands.push_back(lhs);
  operands.push_back(bias);
}
```

`SmallVector` 是小规模时可以直接在对象内部存放元素的动态数组。这里 `push_back` 的先后次序决定了减号的方向。下列是四版实际输出的关键行，省略类型；打印后 `%arg2` 是 X，`%cst` 是 2：

```mlir
// 496bcb7
%0 = arith.subi %cst, %arg2
%1 = tt.dot %arg0, %arg1, %0

// 7ca4ceb 和 3116b8b
%0 = arith.subi %arg2, %cst
%1 = tt.dot %arg0, %arg1, %0

// 3cc23b4
%0 = tt.dot %arg0, %arg1, %cst
%1 = arith.subi %arg2, %0
```

选一个元素，令 `P=10, X=5`。只要 A 的这一行首项为 2，B 的这一列首项为 5，其余项为零就能实现。代入上面的 IR 手算：

| 版本 | 返回表达式 | 代入 |
| --- | --- | --- |
| 输入及第四版 | `X − (P + C)` | `5 − (10 + 2) = −7` |
| 第一版 | `P + (C − X)` | `10 + (2 − 5) = 7` |
| 第二、三版 | `P + (X − C)` | `10 + (5 − 2) = 13` |

第二版把 C 和 X 的次序修对了，却把 `−P` 变成了 `+P`。把两个方向写在一起就能看见差别：

```text
(P+C)−X =  P + (C−X)    可以只动 C（普通模整数）
X−(P+C) = −P + (X−C)    还得反转乘积的符号
```

第三版只在 `if (!hasBias)` 内拒绝 `SubFOp` 和 `SubIOp`。这修好了零初值时两个方向都误算成 `P+X` 的问题，仓库的 `@dot_minus_bias` 和 `@bias_minus_dot` 通过了，但 C=2 的例子绕过了保护。第四版直接从消费者白名单里删除所有减法。这组数也适合自己补成回归测试：要求 `tt.dot` 仍吃常量 2，`subi` 的右边引用 Dot，最后返回减法结果。

### 练习：只处理 P−X，能不能给 X 加负号？

若 C=0 且使用模整数，`P−X = P+(0−X)`。但 `Value neg = -x;` 不会生成一条 IR 指令。编译器在运行 C++，而 X 也许要等 GPU 执行时才有值。必须描述一条**将来**求负的操作。下面是独立练习，不是第四版的行为：

```cpp
static Value createNeg(PatternRewriter &rw, Location loc, Value x) {
  Type t = x.getType();
  Type e = getElementTypeOrSelf(t);
  if (isa<FloatType>(e))
    return arith::NegFOp::create(rw, loc, x).getResult();
  if (!e.isSignlessInteger() && !isa<IndexType>(e)) return {};
  if (auto shaped = dyn_cast<ShapedType>(t))
    if (!shaped.hasStaticShape()) return {};
  auto attr = rw.getZeroAttr(t);
  if (!attr) return {};
  Value zero = arith::ConstantOp::create(rw, loc, attr);
  return arith::SubIOp::create(rw, loc, zero, x).getResult();
}
```

同样限定在常见 Arith 标量、固定向量和张量。`{}` 返回空句柄，调用处可检查 `if (!neg) return failure();`。动态形状的整数张量不能只凭类型知道要构造多大的零张量，需要运行时维度。浮点有专门的 `negf`，不要想当然用浮点 `+0.0 - x` 代替，尤其要考虑零的符号。想让构造时就尝试折叠常量，可以用 `rw.createOrFold<arith::NegFOp>(loc, x)`。

```mlir
%nf = arith.negf %f : tensor<8xf32>
%z = arith.constant dense<0> : tensor<8xi32>
%ni = arith.subi %z, %i : tensor<8xi32>
%true = arith.constant true
%not = arith.xori %mask, %true : i1
```

最后一个是**逻辑取反**。`i1` 只有 0 和 1，模 2 的 `0−1` 仍是 1，算术求负不会翻转掩码。异或 1 才是 `0→1, 1→0`，对应 `arith::XOrIOp::create(rw, loc, mask, one)`，其中 `one` 可用 `rw.getOneAttr(mask.getType())` 构造常量。更宽整数按位取反要异或全 1 位串，不是数值 1。即使实现了整数求负，动态 X 仍要花一条减法，未必值得融合；反向的 `X−P` 更没有因此解决。

## 3116b8b：验证器不报错了，FileCheck 为什么还失败？

看 `test/combine/errors/dominance.mlir` 的 `@late_bias`。偏置不是函数参数本身，而是它的平方：

```mlir
%zero = arith.constant dense<0> : tensor<16x16xi32>
%d = tt.dot %a, %b, %zero : tensor<16x16xi8> * tensor<16x16xi8> -> tensor<16x16xi32>
%x = arith.muli %bias, %bias : tensor<16x16xi32>
%r = arith.addi %d, %x : tensor<16x16xi32>
tt.return %r : tensor<16x16xi32>
```

前两版直接把 `%x` 填到 Dot 的第 2 号槽。运行 `--verify-each --lab-combine`，两版都得到以下诊断（摘录）：

```text
dominance.mlir:8:8: error: operand #2 does not dominate this use
  %d = tt.dot %a, %b, %zero ...
dominance.mlir:9:8: note: operand defined here (op in the same block)
  %x = arith.muli %bias, %bias ...
```

为什么错误指着 `%zero`？源位置仍指向**输入文件**；诊断的 `see current operation` 才是内存中改完的操作，里面已经是 `"tt.dot"(%arg0, %arg1, %1)`。`%1` 的定义还排在它后面。

在这里的 SSA 控制流区域里，一个定义支配某次使用，直观上指沿任意合法路径走到使用点时定义都已可用。同一块里看先后顺序；跨块不能靠源文件行号判定。第三版在动手之前问：

```cpp
DominanceInfo dom;
if (!dom.properlyDominates(computeOperand, op))
  return failure();
```

严格支配要求在进入目标操作前就可用，不能拿目标自己的结果当输入。在这个用例里答案是否，第三版保留原式。验证器检查 IR 的结构约束，通过；FileCheck 是按注释检查输出文本的工具，它要求看到：

```mlir
// CHECK-LABEL: @late_bias(
// CHECK: %[[X:.*]] = arith.muli %arg2, %arg2
// CHECK: %[[D:.*]] = tt.dot %arg0, %arg1, %[[X]]
// CHECK: tt.return %[[D]]
```

`CHECK-LABEL` 定位函数，`%[[X:.*]]` 先匹配字面 `%`，再用正则 `.*` 捕获名字，`%[[X]]` 引用刚才捕获的名字。普通 `CHECK` 向后寻找，不要求紧挨着。第三版找到乘法时，已经错过了唯一的 Dot，因此报 `dominance.mlir:4:11: error: CHECK: expected string not found in input`。这里测试要求比“没有非法使用”多走一步。

### 3cc23b4 的最后三行：先搬位置，再接线

```cpp
rewriter.moveOpBefore(op.getOperation(), add);
rewriter.modifyOpInPlace(op, [&] { op->setOperand(2, bias); });
rewriter.replaceOp(add, result);
```

下面每个框内从上往下表示块内顺序，框间箭头表示重写步骤，**不是**说乘法依赖 Dot。为了看清身份，保留原名。

```mermaid
flowchart TD
  A["D = dot(A,B,0)<br/>X = mul(b,b)<br/>R = add(D,X)<br/>return R"]
  B["X = mul(b,b)<br/>D = dot(A,B,0)<br/>R = add(D,X)<br/>return R"]
  C["X = mul(b,b)<br/>D = dot(A,B,X)<br/>R = add(D,X)<br/>return R"]
  D["X = mul(b,b)<br/>D = dot(A,B,X)<br/>return D"]
  A -->|moveOpBefore| B
  B -->|modifyOpInPlace| C
  C -->|replaceOp| D
```

`moveOpBefore` 把已有的 Dot 移至加法紧前方，不复制它，保存的 `result` 仍指向同一个输出。`setInsertionPoint(add)` 只设定下一条新建操作的位置，搬不动已有操作。`[&]` 是按引用捕获局部变量的 C++ 匿名函数，在 `modifyOpInPlace` 通知框架的修改范围内换槽。此刻千万别停下：临时的 R 多加了一次 X。`replaceOp` 把所有对 R 的引用改为 D 并删除加法。若旧零常量无人使用，死代码消除（DCE）可以清理它。用 Rewriter 而非裸 `moveBefore`，重写驱动器的监听器才有机会获知移动。

第四版实测函数体如下，注意现在 `%0` 是乘法，编号变了不代表重新创建了 Dot：

```mlir
%0 = arith.muli %arg2, %arg2 : tensor<16x16xi32>
%1 = tt.dot %arg0, %arg1, %0 : tensor<16x16xi8> * tensor<16x16xi8> -> tensor<16x16xi32>
tt.return %1 : tensor<16x16xi32>
```

为什么原加法处合适？A、B 原本支配 Dot，Dot 支配加法，所以 A、B 在加法处可用；X 本来就是加法输入，也在那里可用。D 又只有这一处使用，向后移不会把另一个使用者留在前面。反过来提前 X 就麻烦了：X 若依赖 Dot 后面的另一条计算，还得把那条一起搬；若是块参数，连可搬的定义操作都没有。

这个推理只解决值的可见性。`tt.dot` 在这里是纯计算，不读写外部内存；把 `load(ptr)` 移过 `store(ptr, new)` 则可能读到新值，即使验证器完全满意。第四版也没有显式限定同一块：若唯一的加法在循环体里，循环外的 Dot 被搬进去后，一次静态 Use 可能对应上百次执行。把规则推广到跨区域移动前，应单独检查控制流、执行次数、副作用与代价。

## 3cc23b4：读懂两个取反和一个三目表达式

知道最后三行如何改 IR，再往上看，什么输入才走得到那里？这一段最容易把“拒绝条件”读成“允许条件”：

```cpp
auto dot = dyn_cast<triton::DotOp>(op.getOperation());
if (auto addI = dyn_cast<arith::AddIOp>(add)) {
  if (!dot || addI.getOverflowFlags() != arith::IntegerOverflowFlags::none)
    return failure();
} else if (isa<arith::AddFOp>(add)) {
  if (dot ? dot.getMaxNumImpreciseAcc() != 0
          : !isa<triton::DotScaledOp>(op.getOperation()))
    return failure();
} else {
  return failure();
}
```

`isa<T>` 只问是不是；`dyn_cast<T>` 还取出具体包装，类型不对得到空句柄；`cast<T>` 用在已知类型正确时，判断错了可能触发断言。整数分支还要调用 `getOverflowFlags()`，所以取 `addI`；浮点分支只问消费者类型，用 `isa` 就够了。已经拿到 `DotOpInterface` 还要转一次，是因为普通 `DotOp` 才有这里要读的精度属性。

把浮点分支翻译成两句：如果是普通 Dot，属性非零就退出；否则，除非是 DotScaled，也退出。用肯定句读整个流程：

```mermaid
flowchart TD
  A{"D 恰好用一次？"} -->|是| B{"消费者"}
  A -->|否| N["保留原式"]
  B -->|addi| I{"普通 Dot 且无溢出标志？"}
  B -->|addf| F{"普通 Dot 且阈值为零<br/>或 DotScaled？"}
  B -->|其他| N
  I -->|否| N
  F -->|否| N
  I -->|是| Z{"能证明 C 为零？"}
  F -->|是| Z
  Z -->|是| X["新初值取 X"]
  Z -->|否| K{"整数加法、i8 × i8 到 i32<br/>且 C 和 X 都是均匀整数常量？"}
  K -->|是| S["新初值取定宽的 C + X"]
  K -->|否| N
  X --> M["移动 Dot、换初值、替换 Add"]
  S --> M
```

现在和 [Triton 上游 Combine.cpp](https://github.com/triton-lang/triton/blob/edc9cda7e34c5d7c78fe8185a6b981942ba130fa/lib/Dialect/Triton/Transforms/Combine.cpp#L230) 对照。上游以 **Add** 为根，从右再左用 `getDefiningOp` 找 Dot；模板分别实例化 `DotOp + AddIOp`、`DotOp + AddFOp`、`DotScaledOp + AddFOp`，用 `if constexpr` 只为第二种编译精度检查。实验版以 **Dot** 为根，沿使用链找 Add，运行时区分三种组合。上游此版本只接受零初值，在该模板里没有实验版的整数标志过滤。两份代码不能逐行互换。

## 整数路线：什么时候能把两个常量先加起来？

### 第一道关：加法承诺了什么？

无标志的 `arith.addi` 保留位宽内的低位。i8 的 `127+1` 得到 `10000000`，解释为有符号数是 −128。`overflow<nsw>` 表示承诺不发生有符号回绕，`overflow<nuw>` 对应无符号回绕。违反相应承诺产生 poison，即 IR 中能沿后续计算传播的特殊结果，不代表处理器立刻抛出异常。两种标志可同时出现。

为什么不能把原属性原封不动地贴到新加法上？用 8 位缩小例子：`P=−100, C=100, X=100`。原来外层带 `nsw` 的加法是 `0+100`，结果有效；把同一标志放在 `C+X` 上，`100+100` 就会引入原来没有的 poison。这不证明所有删除标志的变换都非法，只说明换位置后不能照搬承诺。实验版遇到任何非 `none` 标志就退出，**连 C 为零也不例外**。

### 第二道关：不能证明是零，还是已经证明非零？

```cpp
Value bias = add->getOperand(add->getOperand(0) == result ? 1 : 0);
Value acc = op->getOperand(2);
if (!isZeroIntegerOrFloat(acc)) {
  // 还得证明别的条件
}
```

第四版终于把 X 叫 `bias`，把 C 叫 `acc`。`mlir/Dialect/Utils/StaticValueUtils.h` 里这个函数的参数是 `OpFoldResult`，可以装静态属性 Attribute 或 SSA 值 Value。传 `rw.getF32FloatAttr(0.0)` 和传一条浮点常量的结果都可以；不要由此推断每种复合属性与其 SSA 包装都走同一条匹配路径。这里传的是 Value。

```mlir
%z = arith.constant 0.0 : f32
%dense = arith.constant dense<0.0> : tensor<1x8xf32>
%s = tt.splat %z : f32 -> tensor<1x8xf32>
%b = tt.broadcast %s : tensor<1x8xf32> -> tensor<4x8xf32>
```

`%dense` 的定义者直接给出均匀常量；`%s` 是复制操作，`%b` 是把大小为 1 的维度扩展的广播操作。它们内容都是零，定义方式却不同。对尚未折叠的后两者，不要指望常量匹配器主动走完整条链。类似地，参数和还没折叠的 `1−1` 都不提供直接的常量零证据。驱动器若抢先把它们折叠成常量，Pattern 看到的已是另一份 IR。

如果要单独扩展“能看穿哪些操作”，可以明确列出保持零的两步，而不要递归穿透任意生产者：

```cpp
static bool isZeroLike(Value v) {
  while (v) {
    if (isZeroIntegerOrFloat(v)) return true;
    if (auto s = v.getDefiningOp<triton::SplatOp>()) v = s.getSrc();
    else if (auto b = v.getDefiningOp<triton::BroadcastOp>()) v = b.getSrc();
    else return false;
  }
  return false;
}
```

这是扩展示例，第四版没有调用它。上游的 `isZero` 则直接组合 `m_Zero()` 和 `m_AnyZeroFloat()`。后者包括正零和负零；要区分时可查 `m_PosZeroFloat()`、`m_NegZeroFloat()`。默认舍入时 `−0.0 + (+0.0)` 得正零，直接返回左边却是负零。识别到零本身不授予消除浮点加法的权限，还要看能否忽略零的符号等语义。

### 第三道关：六个条件和一个短路表达式

```cpp
if (!isZeroIntegerOrFloat(acc)) {
  APInt c, x;
  if (!isa<arith::AddIOp>(add) ||
      !getElementTypeOrSelf(op.getA()).isInteger(8) ||
      !getElementTypeOrSelf(op.getB()).isInteger(8) ||
      !getElementTypeOrSelf(acc).isInteger(32) ||
      !matchPattern(acc, m_ConstantInt(&c)) ||
      !matchPattern(bias, m_ConstantInt(&x)))
    return failure();
  auto type = cast<RankedTensorType>(acc.getType());
  bias = arith::ConstantOp::create(rewriter, add->getLoc(),
                                   DenseElementsAttr::get(type, c + x));
}
```

`||` 从左到右短路，任何一项取反后为真就退出。第一项拒绝浮点重结合（改变括号）；中间三项把范围限在 `i8 × i8 → i32`，这是本地扩展选定的类型组合，不是结合律要求输入必须为 8 位。最后两项要求 C、X 都能提取为整数常量。若已证明 C 是零，整个分支跳过，X 可以是动态值。

`matchPattern` 把值交给匹配器，`m_ConstantInt(&c)` 中 `&c` 是输出地址。`dense<3> : tensor<2x2xi32>` 的四个元素全是 3，成功后 `c.getBitWidth()` 是 32，`c.getSExtValue()` 是 3。若四个元素是 1、2、3、4，一个整数不能概括整个张量，匹配失败。`APInt` 是 LLVM 的任意位宽整数，位宽可选，**选好后这次相加不会自动扩位**。`APInt(8,255) + APInt(8,1)` 的低八位就是 0。不能靠 C++ 有符号 `int32_t` 溢出来模拟，后者有未定义行为。

令 `M = 2^32`。在实验采用的整数 Dot 也按相同位宽回绕的前提下：

```text
((P+C) mod M + X) mod M
= (P+C+X) mod M
= (P + ((C+X) mod M)) mod M
```

如果 Dot 在边界上饱和（超范围就夹到最大或最小值），证明就断了。缩成有符号 8 位，`P=120, C=20, X=−20`，先饱和得 `127−20=107`，先合常量得 `120+0=120`。元素类型只说明宽度，不能替硬件证明回绕语义。

为什么不接受 `C=3, X=参数`？第一版跑 `@nonzero_acc` 时确实把加法调到了前面，摘录如下（这个测试的 C 是 1）：

```mlir
%0 = arith.addi %arg2, %cst : tensor<16x16xi32>
%1 = tt.dot %arg0, %arg1, %0 : tensor<16x16xi8> * tensor<16x16xi8> -> tensor<16x16xi32>
```

加法仍有一次，Dot 还得等它。换成 `C=3, X=5`，编译器自己算出 8，运行时才真能少一条加法。前者是收益判断，前面的模运算推导才是合法性判断。

```graphviz
digraph folded {
  graph [rankdir=TB, ranksep=0.40, nodesep=0.32, bgcolor="transparent"]
  node [shape=box, style=rounded, fontsize=13, margin="0.36,0.14"]
  c [label="APInt(32, 3)"]; x [label="APInt(32, 5)"]
  sum [label="APInt(32, 8)"]; ty [label="tensor<16x16xi32>"]
  attr [label="DenseElementsAttr\ndense<8>"]
  op [label="arith.constant"]; v [shape=ellipse,label="%new_c"]
  d [label="tt.dot 的输入 2"]
  {c x} -> sum; {sum ty} -> attr; attr -> op -> v -> d
}
```

左边的数值不知道张量有几行几列。`cast<RankedTensorType>` 从原累加器取回已知秩（维数）的类型，连形状、元素类型以及可能存在的布局编码一起保留。`DenseElementsAttr::get(type, c+x)` 只需一个元素构造均匀属性，不必做 256 次加法。属性还不是输入值，`ConstantOp::create` 创建操作后才有输出。赋给 `bias` 用了单结果 Op 到 Value 的转换，显式写 `.getResult()` 也可以。此时只改了局部句柄，直到最后的 `setOperand` 才真正接回 Dot。

### 为什么只跑 @wrap 会误以为第一版已经全对了？

`test/combine/b3-accumulator.mlir` 的 `@wrap` 让 `C=2147483647`，`X=1`，还特意把 X 放在 `addi` 左边。**第一版和第四版都打印出**：

```mlir
%cst = arith.constant dense<-2147483648> : tensor<16x16xi32>
%0 = tt.dot %arg0, %arg1, %cst : tensor<16x16xi8> * tensor<16x16xi8> -> tensor<16x16xi32>
tt.return %0 : tensor<16x16xi32>
```

`0x7fffffff + 1 = 0x80000000`，打印成有符号十进制正是这个负数。第一版创建了常量之间的 `addi`，驱动器还能继续做常量折叠；第四版直接构造结果。只看最终常量，分不出是谁做的折叠。真正拉开差距的是同文件后两例：

| 函数 | 第一版实测 | 第四版实测 |
| --- | --- | --- |
| `@flagged` | 把 2 与 1 合成 `dense<3>` | 保留 `arith.addi %0, %cst_0 overflow<nsw>` 并返回它 |
| `@float_acc` | 把 2.0 与 1.0 合成 `dense<3.000000e+00>` | 保留 Dot 后的 `arith.addf` 并返回它 |

即使两个浮点常量都能精确表示，也不能随便提前相加。令 P 为 `2^24`，C 和 X 都是 1。单精度每次加 1 都可能舍回原值；一次加 2 却得到 `16777218`。接下来把这个现象放回 Dot 内部。

## 浮点路线：到 WGMMA 里找那对消失的括号

`b3.mlir` 末尾两个用例分别设置 `maxNumImpreciseAcc = 1 : i32` 和 `0 : i32`。前者保留浮点加法，后者可以继续融合。**这组输入用的是 f32，不是一次 FP8 硬件实验。** 要回答这个数在后端究竟数什么，需要换一个例子。

下面固定读 Triton `edc9cda7e3` 的 NVIDIA 路径。Lowering 是把上层操作逐步翻译到更接近硬件的操作。MMA 是矩阵乘累加指令；WGMMA 是由一组 warp 协同执行的版本，warp 是 GPU 的一组执行线程。这里只追踪一块结果，不模拟线程和寄存器布局。

### 谁把这个数填进 Dot？

[semantic.py](https://github.com/triton-lang/triton/blob/edc9cda7e34c5d7c78fe8185a6b981942ba130fa/python/triton/language/semantic.py#L1680) 在调用方没有指定时，两个输入都是 8 位浮点（FP8）就用后端默认值，其他情况设为 0。[NVIDIA compiler.py](https://github.com/triton-lang/triton/blob/edc9cda7e34c5d7c78fe8185a6b981942ba130fa/third_party/nvidia/backend/compiler.py) 在这个版本中给计算能力编号 89 和 90 设置 `2**30`，其余为 0。显式传入时前端还会检查 FP8 的值是否大于 K；不要把内部默认的大数直接照抄成调用参数。

普通 Dot 的 ODS 声明是 `DefaultValuedAttr<I32Attr, "0">:$maxNumImpreciseAcc`。默认属性可能在文本里省略，访问器依旧能读到 0。这里要分清三个层次：前端选择默认值，Combine 决定是否融合，后端根据值和硬件路径决定怎样累加。

### 先决定是否需要第二个累加器

看 [WarpGroupDotOp::needsPartialAccumulator](https://github.com/triton-lang/triton/blob/edc9cda7e34c5d7c78fe8185a6b981942ba130fa/lib/Dialect/TritonNvidiaGPU/IR/Ops.cpp#L361)：

```cpp
return isFP8 && accFP32 && maxNumImpreciseAcc <= aTensorTy.getShape()[1];
```

这里检查 A 的元素是否为该实现列出的 FP8 类型，D 是否为 32 位浮点（FP32）。二维 A 的形状是 `[M,K]`，所以最后一项是 `阈值 <= 整个 K`。FP32 说明结果用什么类型保存，并不保证矩阵指令内部每个乘积相加都像独立 IEEE 单精度加法那样舍入。部分累加（partial accumulation）就是让矩阵指令先算一小段，再用独立的 FP32 加法把段结果合并进总和。

以 `A[64,128] × B[128,64]` 为例。假设每条指令沿 K 消耗 32 项，一共四条，依次处理 `[0,32)`、`[32,64)`、`[64,96)`、`[96,128)`。**阈值按 K 上的项数计，不是指令条数、误差百分比、输出元素数或损失的有效位数。**

### 再决定什么时候合并

打开 [WGMMA.cpp 的内层循环](https://github.com/triton-lang/triton/blob/edc9cda7e34c5d7c78fe8185a6b981942ba130fa/third_party/nvidia/lib/TritonNVIDIAGPUToLLVM/DotOpToLLVM/WGMMA.cpp#L335)。这里局部变量 `K` 已经换了含义，是**一条指令**的归约宽度，本例为 32。摘出控制流，省去了构造硬件指令的参数：

```cpp
numLowPrecisionAcc += K;
bool requireAddAccumulator =
    needsPartialAccumulator &&
    (numLowPrecisionAcc >= maxNumImpreciseAcc || k == numRepK - 1);
Value mmaAcc = needsPartialAccumulator ? partialAcc : d;
// 此处创建 WGMMA，结果写回 mmaAcc
if (needsPartialAccumulator) partialAcc = mmaAcc;
else d = mmaAcc;
if (requireAddAccumulator) {
  d = d ? faddAccumulate(rewriter, loc, d, partialAcc, useInitialAcc)
        : partialAcc;
  useInitialAcc = Value();
  numLowPrecisionAcc = 0;
  partialAcc = Value();
}
```

`d` 是跨组总和，`partialAcc` 是组内部分和。`Value()` 清空的是编译器手里的句柄，不是向 GPU 发一条清零指令。若还没有总和，可以直接采用第一组结果。`k == numRepK - 1` 负责收尾，否则不满一组的末尾乘积就丢了。

阈值 64 时，用手指沿每条箭头走一次。每个 MMA 框省略了对应的 A、B 切片，只有加法框把组内结果并入总和：

```mermaid
flowchart TD
  Z0["组内从零开始"] --> A["MMA 0 · 计数 32"] --> B["MMA 1 · 计数 64"]
  B -->|部分和 Q0| F["FP32 加法 0"]
  C["初值 C"] --> F
  Z1["第二组从零开始"] --> G["MMA 2 · 计数 32"] --> H["MMA 3 · 计数 64"]
  H -->|部分和 Q1| J["FP32 加法 1"]
  F -->|跨组总和| J
  J --> D["输出 D"]
```

把 `MMA(i, acc)` 记作第 i 片矩阵乘累加，`FADD` 记作独立 FP32 合并。阈值远大于 K 时，直接让 `d` 从 C 开始依次过四条 MMA。阈值为 64 时，等价的调度示意为：

```text
Q0 = MMA(1, MMA(0, 0))
d  = FADD(C, Q0)
Q1 = MMA(3, MMA(2, 0))
d  = FADD(d, Q1)
```

假设 C 是确实要加的非零初值，固定上述 FP8 → FP32 路径，逻辑合并次数如下。表内每行都是四条 MMA，合并一次矩阵结果不等于只发一条标量指令。

| 阈值 | 分组方式 | 独立 FP32 合并次数 |
| --- | --- | --- |
| `2^30` | 超过整个 K，不启用部分累加 | 0 |
| 128 | 一组四条，最后和 C 合并 | 1 |
| 64 | 两组，每组两条 | 2 |
| 48 | 每次加 32，第二条才达到或超过 48 | 2 |
| 32 | 一条一组 | 4 |
| 0 | 每条之后都满足 `>= 0` | 4 |

阈值 48 说明它是按指令边界触发的门槛，不是能把一条 MMA 切开的硬上限。0 也不会把一条 MMA 变成 32 次独立加法。换成不满足 `isFP8` 的输入，连第一道开关都不会打开。还有一个有趣的对照：这里 0 和 32 分组相同，但 TTIR 的普通浮点 Dot 融合检查一个放行，一个拒绝。**后端的分组规则和前端的改写许可是两个判断。**

### 用三行数值把 1 算成 0

现在令原 C 为零。原先偏置 X 要等两组结果都出来才相加；若把 X 作为新初值，它会先和第一组相加。下面是假设采用这两种顺序的数值对照，不是说第四版会放行阈值 64：它恰好会拒绝。

```text
融合前：FADD(FADD(Q0, Q1), X)
融合后：FADD(FADD(X, Q0), Q1)
```

FP32 有 24 位二进制有效精度（包括隐含的最高位）。从 `2^24` 往上，相邻可表示数是 `16777216` 和 `16777218`。中间的 `16777217` 在默认的最近偶数舍入下回到前者。可用 Python 标准库在每一步强制舍入，而不是用默认双精度一路算到底：

```python
from ctypes import c_float
f = lambda x: c_float(x).value
p, q, x = 2**24, -(2**24), 1
print(f(f(p + q) + x), f(f(x + p) + q))
print(f(f(p + 1) + 1), f(p + (1 + 1)))
```

```text
1.0 0.0
16777216.0 16777218.0
```

第一行回答开头的问题：先抵消，1 留下；先加 1，这一位被舍掉，再抵消只剩 0。第二行回答 `@float_acc` 为什么连两个常量也要谨慎。它们展示的是 FP32 加法顺序的差别，不需要假设矩阵指令额外丢失精度，也不是 GPU 实测。`maxNumImpreciseAcc == 0` 只让这条规则继续，不会让浮点加法获得结合律。`arith.addf` 的 `fastmath<reassoc>` 是另一种明确的重结合许可，实验版没有读取它，不能从阈值反推它存在。

### 为什么 tt.dot_scaled 没有同样的判断？

翻回 [TritonOps.td](https://github.com/triton-lang/triton/blob/edc9cda7e34c5d7c78fe8185a6b981942ba130fa/include/triton/Dialect/Triton/IR/TritonOps.td)。普通 Dot 有 `inputPrecision` 和 `maxNumImpreciseAcc`；scaled 声明了可选的 `a_scale`、`b_scale`，输入格式、`fastMath` 和打包标志，却没有这个阈值访问器。上游模板和本地分支在这里都没有拿 scaled 的 `fastMath` 当这个阈值。实验里 `@test_combine_scale_dot_add_pattern` 即使打印 `fastMath = false` 也能融合。

以每 32 个 K 元素共享一个缩放因子的例子，忽略具体舍入，可以写成 `Q[g] = SA[g] × SB[g] × sum(A[k] × B[k], k 属于组 g)`。缩放块大小回答哪些输入共享因子；部分累加阈值回答几项之后把部分和并入总和。二者恰好同为 32 也不能互换。把所有因子设成 1，刚才的结合顺序反例仍然成立。没有同名属性，只能说明这条检查不适用，不能据此宣称 scaled 天然更精确。

## 把四个版本放在同一组测试下

在 [ttlr-lab 的第四版](https://github.com/hqu-little-boy/ttlr-lab/tree/3cc23b45a03351691f06a422bfeaa529e99cc443) 根目录，使用项目指定的 LLVM/MLIR SDK `b010a18d`，标准构建和测试入口如下。FileCheck 读取检查注释，和管道送来的实际输出逐项比对；`pipefail` 防止前一个命令失败却被后一个的退出码掩盖。

```bash
SDK=$(realpath ../llvm-24-b010a18d)
cmake -S . -B build -G Ninja -DSDK="$SDK"
bash test/combine/errors/check.sh

set -o pipefail
f=test/combine/errors/dominance.mlir
build/ttir-opt --verify-each --lab-combine "$f" | "$SDK/bin/FileCheck" "$f"
```

`check.sh` 构建 `ttir-opt` 后用正则 `^combine-b3($|-)` 选择 B3 测试，既有只验证运行的 smoke 测试，也有 FileCheck。要公平比较四版，不能直接数各自提交里注册的测试个数，前两版还没有后来的文件。下面的做法从 Git 对象中提取四份源码，不切换当前分支；固定第四版驱动和测试，只替换规则文件。运行前请确认当前仓库包含这些提交并已设置上面的 SDK：

```bash
set -euo pipefail
lab=$(mktemp -d)
for v in 496bcb7 7ca4ceb 3116b8b 3cc23b4; do
  mkdir "$lab/$v"
  git archive 3cc23b4 | tar -x -C "$lab/$v"
  git show "$v:lib/Transforms/Combine.cpp" > "$lab/$v/lib/Transforms/Combine.cpp"
  cmake -S "$lab/$v" -B "$lab/$v/build" -G Ninja -DSDK="$SDK"
  cmake --build "$lab/$v/build" --target ttir-opt -j4
  for name in b3 b3-accumulator errors/subtraction errors/dominance; do
    f="$lab/$v/test/combine/$name.mlir"
    out="$lab/$v/${name##*/}.out"
    if ! "$lab/$v/build/ttir-opt" --verify-each --lab-combine "$f" > "$out"; then
      echo "$v $name: optimizer failed"
    elif "$SDK/bin/FileCheck" "$f" < "$out"; then
      echo "$v $name: passed"
    else
      echo "$v $name: output mismatch"
    fi
  done
done
```

**实测环境与标准流程的区别**：本机只有 LLVM 24 开发版 `18f9e623`。直接构建在 TableGen 阶段报 `strict properties in assembly format requires prop-dict ... missing attribute 'arg_attrs'`。我改用 Clang 23、C++20，分别编译原始四份 `Combine.cpp`，复用本机 Triton `edc9cda7e3` 的生成头文件与 TritonIR 目标文件。入口显式包含所需方言头文件，去掉无关的 ReorderBroadcast 注册。另用 `-include mlir/IR/Dominance.h -include mlir/Dialect/Utils/StaticValueUtils.h` 补齐声明；缺后者时实际报 `use of undeclared identifier 'isZeroIntegerOrFloat'`。未修改匹配或重写逻辑。这是隔离运行四版规则的结果，不是四次完整工程构建或 GPU 执行结果。

| 第四版的测试文件 | `496bcb7` | `7ca4ceb` | `3116b8b` | `3cc23b4` |
| --- | --- | --- | --- | --- |
| `b3.mlir` | 第 17 行失配 | 第 17 行失配 | 第 17 行失配 | 通过 |
| `errors/subtraction.mlir` | 第 3 行失配 | 第 3 行失配 | 通过 | 通过 |
| `errors/dominance.mlir` | 验证失败 | 验证失败 | 第 4 行失配 | 通过 |
| `b3-accumulator.mlir` | 第 16 行失配 | 第 16 行失配 | 第 16 行失配 | 通过 |

行号指对应检查文件的报错位置。`b3.mlir` 第 17 行想在 Dot **之后**看到动态偏置加法；`b3-accumulator.mlir` 第 16 行想保留带标志的加法。一个文件失配不代表其中所有函数都错了，`@wrap` 正是反例。反过来，第三版减法文件通过也没有覆盖非零的 `X−D`。

想继续练习，可以给 `@flagged` 换成 `nuw` 并把初值改成零，验证标志检查早于零值快路径；再把 `%x` 换成 `%d`，验证单次使用检查。最后尝试给 `@reverse` 写三条相互引用的 `CHECK`，别只检查 `subi` 还在不在：前两版也有 `subi`，算出来却连符号都不对。

读到这里，再遇到 `setOperand(2, bias)`，先在纸上写下三个问题：谁还用旧结果？新的输入在哪一行才可用？偏置要在哪一次舍入前后加入？这三个答案分别藏在使用链、支配关系和后端的累加循环里。
