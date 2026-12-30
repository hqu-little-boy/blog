---
author: hqu-little-boy
pubDatetime: 2026-12-26T09:50:00Z
title: 从四次提交读懂 Triton CombineDescriptorLoadAndReshape：同样是删掉一个 1，为什么只能从左边删？
featured: false
draft: false
tags:
  - Triton
  - MLIR
  - LLVM
  - C++
  - AI编译器
description: 从第 5 号 batch 的地址算起，复现共享 Load 误改、双指针漏检和七组上游差分，沿着 TTIR、Verifier 和 GPU 布局代码追到降秩加载只能省略前导单例维的原因。
---

下面两块数据都有 8192 个元素，最后都要交给一个接收二维矩阵的算子。哪一行可以把 `reshape` 删掉，让加载操作直接返回矩阵？

```text
A: [  1, 128, 64] → [128, 64]
B: [128,   1, 64] → [128, 64]
```

答案是 A。最让我困惑的是 B：中间那个轴只有一个位置，索引永远是 0，删掉它既不改变元素个数，也不改变顺序。为什么非要把这条 `reshape` 留在程序里？

我们先写出一个认为 A、B 都能融合的版本，再跟着编译器走到它需要把二维形状恢复为三维的地方。到那里，试着只看 `[128, 64]`，自己把那个 `1` 填回去。

[上一篇 CombineBroadcastMulReduce](/posts/triton-combine-broadcast-mul-reduce-pass-lab/)里的 `reduce` 是归约，把多个数合成一个数。这次测试名里的 `rank_reduce` 是**降秩**：张量的形状（shape）是一排轴长，秩（rank）就是这排数的个数。轴长为 1 的轴叫**单例维**。删掉它，秩从 3 降到 2，没有任何两个数被相加。

本文沿 `ttlr-lab` 的 B5 练习读 `lib/Transforms/Combine.cpp`。四次提交是连续的，改的都是这一个文件：

| 提交      | 这一轮要回答的问题                                   |
| --------- | ---------------------------------------------------- |
| `2eac931` | 要消掉 reshape，究竟改哪一个对象？                   |
| `01689e4` | 谁只能被用一次？跳过 `1` 的循环会读到哪里？          |
| `ecbba19` | 两边都过滤掉 `1`，为什么七组输入还有四组与上游不同？ |
| `0bbc85e` | 怎样把下游恢复形状的规则反过来，写成匹配条件？       |

## 先分清三个形状：整张表、一次读取的块、返回值

打开 `test/combine/b5.mlir`，找到第 19 行。MLIR 是一套构建编译器中间表示（IR）的基础设施。这里读的是 Triton 使用的中间表示 TTIR，`tt.` 和 `arith.` 分别标明操作属于 Triton 和算术这两套操作集合，MLIR 称它们为方言（dialect）。

```mlir
tt.func @test_rank_reduce_desc_load(%0: !tt.tensordesc<1x128x64xf16>) -> (tensor<128x64xf16>) {
  %c0 = arith.constant 0 : i32
  %l = tt.descriptor_load %0[%c0, %c0, %c0] : !tt.tensordesc<1x128x64xf16> -> tensor<1x128x64xf16>
  %r = tt.reshape %l : tensor<1x128x64xf16> -> tensor<128x64xf16>
  tt.return %r : tensor<128x64xf16>
}
```

从函数签名开始读。`@` 后面是函数名；`%` 开头的是值的名字，`%0` 不是整数零。MLIR 用静态单赋值（SSA）表示数据依赖：一个值只有一个定义，可以被使用多次。这里 `%0` 由函数参数引入，真正的整数零由下一行 `arith.constant` 定义，类型 `i32` 表示 32 位整数。

`!tt.tensordesc<1x128x64xf16>` 是张量描述符的类型。可以把描述符想成一份搬运配置：从哪个基地址出发，原张量每个轴有多长，沿各轴走一步要跨过多少个元素（步长，stride），一次读多大的块。类型里能直接读出的是**块形状**和元素类型 `f16`（16 位浮点），不能从这里读出整张表有多大。`tensor<1x128x64xf16>` 才是加载所得的数据块的类型。

假设做批量矩阵乘法，一批有 32 个矩阵，每个矩阵有 1024 行、1024 列。一个 Triton 程序实例负责其中一小块（tile）。用 Python 切片模拟一次不越界的读取：

```python
# 假设 A.shape == (32, 1024, 1024)，三个轴依次为 batch、行、列
batch, m, k = 0, 0, 0
l = A[batch:batch+1, m:m+128, k:k+64]  # (1, 128, 64)
r = l.squeeze(0)                        # (128, 64)
```

`batch:batch+1` 取一个矩阵但保留轴；如果写成整数索引 `A[batch, ...]`，Python 在取数时就去掉了这个轴。`squeeze(0)` 专门去掉长度为 1 的第 0 轴，这里和 `l.reshape(128, 64)` 的逻辑效果相同。于是二维矩阵可以和另一块 `[64, 256]` 的矩阵相乘，产生 `[128, 256]` 的结果。

```mermaid
flowchart TD
  A["整张表：32 × 1024 × 1024"] -->|"起点 b, m, k"| B["一次读取：1 × 128 × 64"]
  B -->|"r[i,j] = l[0,i,j]"| C["左矩阵：128 × 64"]
  C --> D["矩阵乘法"]
  E["右矩阵：64 × 256"] --> D
  D --> F["输出块：128 × 256"]
```

回到 `%l` 那行。方括号里的三个 `%c0` 表示从 `(0,0,0)` 开始读。冒号后 `->` 左边是描述符类型，右边是结果类型。再下一行 `%r` 的箭头两侧是 reshape 的输入与输出类型。最后 `tt.return` 把 `%r` 交给调用者，类型必须与函数签名一致。

### 把 batch 换成 5，为什么不能连第一个坐标一起删？

假设矩阵按行连续存放，三个步长以元素为单位分别是 `1024*1024`、`1024`、`1`。取编号为 5 的矩阵，块内 `(i,j)` 对应的元素偏移为：

```text
offset = 5 * 1048576 + (m + i) * 1024 + (k + j)
```

当 `m=k=i=j=0` 时，偏移是 5,242,880 个元素。每个 `f16` 占 2 字节，距离基地址正好 10 MiB。删掉第一个坐标而不调整基地址，就会丢掉这 10 MiB。**块内的 batch 索引只能取 0，块在整张表里的 batch 起点却可以是 5。**

所以我们想得到的是这样的 IR（这里把参数改名为 `%d`，沿用起点 0）：

```mlir
tt.func @test_rank_reduce_desc_load(%d: !tt.tensordesc<1x128x64xf16>) -> tensor<128x64xf16> {
  %c = arith.constant 0 : i32
  %l = tt.descriptor_load %d[%c, %c, %c] : !tt.tensordesc<1x128x64xf16> -> tensor<128x64xf16>
  tt.return %l : tensor<128x64xf16>
}
```

这叫**降秩加载**。描述符仍然是三维，仍然传三个坐标，只有 load 的结果变成二维。逻辑数据量始终是 `1 × 128 × 64 × 2 = 16384` 字节，即 16 KiB。少一条 TTIR 操作不等于少一次硬件访存，更不能据此推断加速了多少。

## 第一版：改的是 load，为什么从 reshape 开始找？

编译器里一次有明确任务的处理叫 Pass。`--lab-combine` 这个 Pass 注册了多条局部重写规则（Pattern），再用 `applyPatternsGreedily` 贪心地反复尝试它们。第一版 `2eac931` 的规则如下，先别急着判断开头那行 `hasOneUse()` 对不对。

```cpp
struct CombineDescriptorLoadAndReshape
    : OpRewritePattern<triton::ReshapeOp> {
  using OpRewritePattern::OpRewritePattern;

  LogicalResult matchAndRewrite(triton::ReshapeOp op,
                                PatternRewriter &rewriter) const override {
    if (!op->hasOneUse()) {
      return failure();
    }
    auto src = op.getSrc();
    auto load = src.getDefiningOp<triton::DescriptorLoadOp>();
    if (!load) {
      return failure();
    }
    rewriter.modifyOpInPlace(
        load, [&] { load.getResult().setType(op.getResult().getType()); });
    auto loadRes = load.getResult();
    rewriter.replaceOp(op, loadRes);
    return success();
  }
};
```

`OpRewritePattern<triton::ReshapeOp>` 把匹配入口限定为 reshape。`using` 继承基类构造函数；`override` 让编译器检查是否真的覆盖了基类方法。`LogicalResult` 表示本次匹配是否成功；这里的 `failure()` 只是「这条规则不适用」，不等于编译失败。

一个操作（Operation）消耗的值叫操作数（operand），产生的值叫结果（result）。从消费者 reshape 出发，只要沿它唯一的输入回溯一次，就知道生产者是谁，不必枚举某个 load 后面的所有操作。

| C++ 表达式                                      | 在原始例子中拿到什么                         |
| ----------------------------------------------- | -------------------------------------------- |
| `op`                                            | 定义 `%r` 的 `tt.reshape` 操作               |
| `op.getSrc()`                                   | 输入值 `%l`，不是 load 操作本身              |
| `src.getDefiningOp<triton::DescriptorLoadOp>()` | 定义 `%l` 的操作，且要求类型恰好是描述符加载 |
| `load.getResult()`                              | 同一个 `%l`，从生产者这一侧取到              |
| `op.getResult().getType()`                      | `%r` 的类型 `tensor<128x64xf16>`             |

如果 reshape 直接读取函数参数，该参数没有定义它的操作；如果读取加法结果，定义者类型不对。两种情况都拿不到有效的 `load`。`op.getSrc()` 里的点访问具体操作包装类生成的接口，`op->hasOneUse()` 则通过包装类访问底层通用 `Operation` 接口。

### 在操作定义里找到箭头右边的类型

打开实验仓库的 `include/triton/Dialect/Triton/IR/TritonOps.td`，搜索 `TT_DescriptorLoadOp`。`.td` 是 TableGen 的声明文件，MLIR 用它描述操作并生成一部分 C++ 接口。节选：

```tablegen
let arguments = (ins
  Arg<TT_TensorDescType, "", [MemRead<GlobalMemory>]>:$desc,
  Variadic<I32>:$indices,
  OptionalAttr<AnyAttr>:$cachePolicy
);
let results = (outs TT_Tensor:$result);
let assemblyFormat = [{
  $desc `[` $indices `]`
  attr-dict `:` qualified(type($desc)) `->` type($result)
}];
let hasVerifier = 1;
```

`$desc` 是描述符，`MemRead` 声明这里读取全局内存。`Variadic` 表示坐标个数可变，本例有三个 `i32`。可选的缓存策略是属性，打印时归入属性字典 `attr-dict`，不是第五个 SSA 输入。`outs` 只有一个结果。`assemblyFormat` 规定文本怎么打印：箭头后直接打印 `type($result)`。现在就能回答「要改哪一处」了：

```diff
- -> tensor<1x128x64xf16>
+ -> tensor<128x64xf16>
```

操作名、四个输入、属性、加载位置、结果数量都没变。操作也没有一个 `removed_axis` 属性能告诉后端刚才删的是哪个轴。记住这一点，第三版还会用到。

### 类型不可变，为什么还能 setType？

把最里面一行展开：

```cpp
auto value = load.getResult();
auto target = op.getResult().getType();
rewriter.modifyOpInPlace(load, [&] {
  value.setType(target);
});
rewriter.replaceOp(op, value);
```

`value` 是指向同一个 SSA 结果的轻量句柄，复制句柄没有复制一次加载。`[&]` 是 C++ 匿名函数的引用捕获，函数体可以使用外层的 `value` 和 `target`。`PatternRewriter` 是管理重写的对象，`modifyOpInPlace` 让重写驱动得知原操作发生了修改。它不会替我们推导新类型是否合法。

张量类型本身没有被改写。可以把 `setType` 想成让 `%l` 从引用旧类型改为引用另一个类型。其他恰好引用旧类型的值不受影响，但**所有读取 `%l` 的地方都会看到新类型**。对于这个单结果操作，`load->getResult(0).setType(target)` 和上面的写法操作同一结果。

如果反过来，手里只有二维结果，想构造三维类型，可以这样写：

```cpp
auto oldTy = cast<RankedTensorType>(load.getResult().getType());
auto newTy = oldTy.clone(ArrayRef<int64_t>{1, 128, 64});
// 对本文没有布局编码的例子，也可以显式构造：
auto plainTy = RankedTensorType::get({1, 128, 64}, oldTy.getElementType());
```

`RankedTensorType` 表示秩已知的张量类型。`clone(shape)` 改形状，`clone(elementType)` 改元素类型，`clone(shape, elementType)` 同时改两者。这里的 clone 保留原编码（encoding，描述元素如何分配到线程等资源的布局信息），保留下来的编码不一定适合新秩。显式 `get` 的例子没有提供编码。构造出类型、描述符允许这个结果、原来的消费者能读这个结果，是三个不同的问题。比如三维描述符恢复原三维块与二维描述符凭空升到三维，目标类型可以相同，合法性却不同。

本例已经有 `%r` 的完整类型，直接复用即可。先让 `%l` 具备 `%r` 的类型，再让 `replaceOp` 把 `%r` 的每次使用改接到 `%l` 并删除 reshape。先做完所有匹配检查再动手，不能改了一半才 `return failure()`。

## 第一个反例：一条 return 就能让第一版出错

把下面的函数保存为 `shared.mlir`。和原例相比，只多返回一份原始三维块。

```mlir
tt.func @shared(%d: !tt.tensordesc<1x128x64xf16>) -> (tensor<1x128x64xf16>, tensor<128x64xf16>) {
  %c = arith.constant 0 : i32
  %l = tt.descriptor_load %d[%c, %c, %c] : !tt.tensordesc<1x128x64xf16> -> tensor<1x128x64xf16>
  %r = tt.reshape %l : tensor<1x128x64xf16> -> tensor<128x64xf16>
  tt.return %l, %r : tensor<1x128x64xf16>, tensor<128x64xf16>
}
```

图里每条边代表一次使用（use），也就是某个输入槽引用了这个值。使用这个值的操作叫用户（user）。请分别数一数 `%l` 和 `%r` 发出了几条边。

```graphviz
digraph uses {
  rankdir=TB;
  node [shape=box];
  L [label="descriptor_load\n%l : 1 × 128 × 64"];
  R [label="reshape\n%r : 128 × 64"];
  T [shape=record,label="{tt.return|{<a> 0: 三维 | <b> 1: 二维}}"];
  L -> R [label="%l"];
  L -> T:a [label="%l"];
  R -> T:b [label="%r"];
}
```

第一版问的是 `op->hasOneUse()`。`op` 是 reshape，`%r` 确实只用一次，于是重写继续。`setType` 使左边那条直达返回槽 0 的边也变成二维；`replaceOp` 又让槽 1 接到同一个值。函数签名仍然要求槽 0 是三维。

在配置好实验仓库的 LLVM/MLIR 开发包后，可以按下面的方法切换版本。为避免覆盖正在做的练习，用 `git archive` 将快照解到临时目录；`SDK` 指向与实验匹配、含 `lib/cmake/mlir` 和 `bin/FileCheck` 的 LLVM 安装目录。以下命令从 `ttlr-lab` 根目录运行，`shared.mlir` 放在当前目录。

```bash
export SDK=/path/to/llvm-sdk
lab=$(mktemp -d)
git archive 2eac931 | tar -x -C "$lab"
cmake -S "$lab" -B "$lab/build" -G Ninja -DSDK="$SDK"
cmake --build "$lab/build" --target ttir-opt -j4
opt="$lab/build/ttir-opt"
"$opt" --lab-combine --verify-each shared.mlir
```

`--verify-each` 要求在每个 Pass 后检查 IR 的合法性。负责这类检查的代码叫验证器（Verifier）。第一轮实验的错误摘录如下，自动打印的 `%1` 是重写后 load 的结果，不要靠编号认操作：

```text
error: type of return operand 0 ('tensor<128x64xf16>') doesn't match function result type ('tensor<1x128x64xf16>') in function @test_rank_reduce_desc_load
note: see current operation: "tt.return"(%1, %1) : (tensor<128x64xf16>, tensor<128x64xf16>) -> ()
```

当时直接改了原测试，所以诊断里的函数名仍是 `@test_rank_reduce_desc_load`。最有用的是 `(%1, %1)`：原来两条返回路径已经合成了同一个值。

反过来，把原始单返回值函数末尾改成下面两行：

```mlir
%a = arith.addf %r, %r : tensor<128x64xf16>
tt.return %a : tensor<128x64xf16>
```

`%r` 只有一个用户 `arith.addf`，却有两次使用。第一版拒绝融合，而 `%l` 只被 reshape 读了一次。把加法改成 `arith.addf %l, %l` 就行，两个输入都需要二维，`replaceOp` 会一起替换。

```graphviz
digraph shared_reshape {
  node [shape=box];
  L [label="load：%l 只有一次使用"];
  R [label="reshape：%r 有两次使用"];
  A [shape=record,label="{arith.addf|{<x> 左操作数 | <y> 右操作数}}"];
  L -> R;
  R -> A:x [label="%r"];
  R -> A:y [label="%r"];
}
```

这就解释了 `01689e4` 的修复：把检查从 reshape 移到 load。已知当前 reshape 至少占了一次使用，再要求总共恰好一次，就排除了所有旁路。它是这套**原地改类型**方案的充分保护条件，不代表任何实现都必须拒绝共享生产者。

```cpp
auto load = op.getSrc().getDefiningOp<triton::DescriptorLoadOp>();
if (!load || !load->hasOneUse())
  return failure();
```

`||` 短路求值，没找到 load 就不访问右侧。第二版重跑共享用例，返回行恢复为两个不同的值：

```mlir
tt.return %0, %1 : tensor<1x128x64xf16>, tensor<128x64xf16>
```

## 第二个反例：验证通过，为什么测试仍然应该失败？

回到第一版，打开 B5 的 `@merge_non_singleton`。它做的是 `[2,64,64] → [128,64]`，要把前两个轴合并。输出矩阵第 63 行来自第一块的最后一行，第 64 行已经来自第二块的第一行：

```text
r[63, j] = l[0, 63, j]
r[64, j] = l[1,  0, j]
```

这里轴 0 的索引会改变，不能像 `l[0,i,j]` 那样固定为 0。第一版没检查形状，实验中 `--verify-each` 仍然通过，输出却成了：

```mlir
%0 = tt.descriptor_load %arg0[%c0_i32, %c0_i32, %c0_i32] : !tt.tensordesc<2x64x64xf16> -> tensor<128x64xf16>
tt.return %0 : tensor<128x64xf16>
```

为什么函数返回类型这次没有报警？它确实收到了二维矩阵。那 load 自己呢？沿 `hasVerifier = 1` 找到实验仓库 `lib/Dialect/Triton/IR/Ops.cpp:1827` 的 `verifyDescriptorLoadStoreOp`。它检查元素类型，然后比较：

```cpp
unsigned blockNumels = product(blockShape);
unsigned tensorNumels = product(tensorShape);
if (blockNumels != tensorNumels) {
  // 报错
}
```

`product` 是把所有维度乘起来。两边都是 8192，当然通过。**这份实验版验证器没有检查轴的位置。** 后面会看到，换一个 Triton 版本，报错的阶段会变。

## 第二版：手动跑一遍双指针，找出它没比较的维度

切换时只需替换四次提交里唯一变化的文件，重新构建同一个工具。后面的 `ecbba19` 和 `0bbc85e` 也用这个函数。

```bash
build_rev() {
  git show "$1:lib/Transforms/Combine.cpp" > "$lab/lib/Transforms/Combine.cpp" &&
    cmake --build "$lab/build" --target ttir-opt -j4
}
build_rev 01689e4
```

第二版除了修正 use，还在查找 load **之前**加了下面这段。`getRank()` 取轴数，`getDimSize(i)` 取第 `i` 个轴的长度，下标从 0 开始。`i`、`j` 是分别在两排轴长上前进的游标。

```cpp
auto srcTy = op.getSrc().getType();
auto dstTy = op.getType();
auto rank = std::min(srcTy.getRank(), dstTy.getRank());
for (int i = 0, j = 0; i < rank && j < rank; ++i, ++j) {
  if (srcTy.getDimSize(i) == 1) {
    i++;
  }
  if (dstTy.getDimSize(j) == 1) {
    j++;
  }
  if (srcTy.getDimSize(i) != dstTy.getDimSize(j)) {
    return failure();
  }
}
```

先拿正例 `[1,128,64] → [128,64]` 算。`rank=min(3,2)=2`。进循环时 `(i,j)=(0,0)`，跳过源头的 `1` 后比较 `128==128`。循环尾再各加一，变成 `(2,1)`。此时 `i<2` 为假，循环结束。**两个 64 根本没比较。** 正例给出了正确结果，却不能证明循环正确。

### 漏检：让没比较的尾巴真的不一样

用下面两排整数做纸面推演，不要求特定硬件接受六维描述符：

```text
src = [1, 2, 1, 4, 8, 2]
dst = [   2,    4,   16]
```

两边乘积都是 128，`rank=3`。

| 轮次 | 入口 `(i,j)` | 跳过 `1` 后比较                 | 循环尾  |
| ---- | ------------ | ------------------------------- | ------- |
| 1    | `(0,0)`      | `src[1] == dst[0]`，即 `2 == 2` | `(2,1)` |
| 2    | `(2,1)`      | `src[3] == dst[1]`，即 `4 == 4` | `(4,2)` |

下一轮 `4 < 3` 不成立，`[8,2]` 与 `[16]` 的差异被放过了。两个游标跳过的维数不同，较短一侧的长度不能同时代表两边的终点。

### 误拒绝：连续两个 1

`[1,1,128,64] → [128,64]` 的第一轮只执行一次 `if`，`i` 从 0 变成 1，接下来比较的是 `1 != 128`。于是本该合并的两个前导单例维反而让匹配失败。

### 越界：循环入口的检查保护不了循环体里的自增

手推 `[128,64,1] → [128,64,1,1]`。前两轮都相等，第三轮入口 `i=2` 合法。读到 `src[2]==1` 后执行 `i++`，接着访问 `src[3]`，但源只有三个轴。这是源码能推出的越界路径，不是一次已观测到的崩溃。更糟的是，此时尚未检查生产者，普通函数参数后面的 reshape 也能走到这里。

最后还有一个方向问题：`[128,64] → [1,128,64]` 会跳过目标开头的 `1`。第二轮实验真的把它融合了。即便把 `if` 换成安全的 `while`，也没有回答为什么允许往目标里加维度。

## 第三版：算法终于正确地回答了一个问错的问题

`ecbba19` 用两个独立循环，每边按自己的秩遍历。`SmallVector` 是 LLVM 的可变长数组，少量元素可直接存放在容器内部。`push_back` 将元素追加到尾部，`!=` 比较长度和对应元素，顺序也在比较范围内。

```cpp
auto srcRank = srcTy.getRank();
auto dstRank = dstTy.getRank();
SmallVector<int64_t> srcShape;
SmallVector<int64_t> dstShape;
for (int i = 0; i < srcRank; ++i) {
  auto dim = srcTy.getDimSize(i);
  if (dim != 1)
    srcShape.push_back(dim);
}
for (int i = 0; i < dstRank; ++i) {
  auto dim = dstTy.getDimSize(i);
  if (dim != 1)
    dstShape.push_back(dim);
}
if (srcShape != dstShape)
  return failure();
```

这次没有在读数组前偷偷递增下标。连续十个 `1` 也能全部跳过。它准确实现了 `removeAllOnes(src) == removeAllOnes(dst)`。

为什么这个想法这么有吸引力？用六个数就能看清楚。假设按最后一轴变化最快的顺序读，下面三个张量展开都是 `1,2,3,4,5,6`：

```text
[2,1,3] : [[[1,2,3]], [[4,5,6]]]
[1,2,3] : [[[1,2,3],   [4,5,6]]]
[2,3]   :  [[1,2,3],   [4,5,6]]
```

对普通 reshape，第一行和第二行都能得到第三行。可是想把 reshape 吸收到 load 里，还得问：第三行的行索引对应原块的哪个轴？第一行是轴 0，第二行是轴 1。过滤所有 `1` 的过程正好抹掉了这个区别。

### 用同一份输入跑两个优化器

差分测试是把相同输入交给两个实现，比较结果。实验版运行 `ttir-opt --lab-combine`，上游运行 `triton-opt --triton-combine`。下面脚本可以保存为 `compare.py`。每次只构造一个函数，避免另一个函数留下的 reshape 干扰判断；没有成功退出的进程单独报告，不能把空输出误算成融合。

```python
import subprocess
import sys

cases = [
    ('1x128x64', '128x64'),
    ('1x1x128x64', '128x64'),
    ('2x64x64', '128x64'),
    ('128x64', '1x128x64'),
    ('128x1x64', '128x64'),
    ('128x64x1', '128x64'),
    ('1x128x64', '128x1x64'),
]

def make_ir(a, b):
    indices = ', '.join(['%c'] * len(a.split('x')))
    return f'''tt.func @f(%d: !tt.tensordesc<{a}xf16>) -> tensor<{b}xf16> {{
  %c = arith.constant 0 : i32
  %l = tt.descriptor_load %d[{indices}] : !tt.tensordesc<{a}xf16> -> tensor<{a}xf16>
  %r = tt.reshape %l : tensor<{a}xf16> -> tensor<{b}xf16>
  tt.return %r : tensor<{b}xf16>
}}'''

def run(tool, flag, ir):
    p = subprocess.run([tool, flag, '--verify-each'], input=ir,
                       text=True, capture_output=True)
    if p.returncode:
        raise RuntimeError(f'{tool}: {p.returncode}\n{p.stderr}')
    assert 'tt.descriptor_load' in p.stdout
    return p.stdout

for a, b in cases:
    ir = make_ir(a, b)
    x = run(sys.argv[1], '--lab-combine', ir)
    y = run(sys.argv[2], '--triton-combine', ir)
    def state(text):
        return 'kept' if 'tt.reshape' in text else 'fused'
    print(a, b, state(x), state(y), 'same text:', x == y)
```

```bash
upstream=/path/to/triton-opt
build_rev ecbba19
python3 compare.py "$opt" "$upstream"
```

`a.split('x')` 把 `1x128x64` 拆成三个部分，所以生成三个坐标；即使 `b` 是二维，坐标数也不跟着变。`fused` 表示没有剩下 reshape，`kept` 表示还在。最后一列另比整份打印文本，跨版本时如果只是变量命名或格式变动，也会出现 `False`，需要再读 IR。

下面是原实验七组差分记录，第四版的结果也放在一起，便于逐行找出是哪条限制起了作用。

<div class="overflow-x-auto">

| load → reshape        | 第三版 | 上游 | 第四版 | 决定结果的条件   |
| --------------------- | ------ | ---- | ------ | ---------------- |
| `1×128×64 → 128×64`   | 融合   | 融合 | 融合   | 去掉一个前导 1   |
| `1×1×128×64 → 128×64` | 融合   | 融合 | 融合   | 去掉两个前导 1   |
| `2×64×64 → 128×64`    | 保留   | 保留 | 保留   | 不能合并 2 和 64 |
| `128×64 → 1×128×64`   | 融合   | 保留 | 保留   | 升秩             |
| `128×1×64 → 128×64`   | 融合   | 保留 | 保留   | 删除中间轴       |
| `128×64×1 → 128×64`   | 融合   | 保留 | 保留   | 删除末轴         |
| `1×128×64 → 128×1×64` | 融合   | 保留 | 保留   | 同秩移动单例维   |

</div>

第三版只有前三行一致。若只加 `srcRank > dstRank`，可以挡住升秩和同秩移动，但中间、末尾两个反例依然漏网。上游选择不优化只是线索，还不能解释为什么。下面去看使用这个结果的代码。

## 下游拿到二维结果后，究竟怎样恢复三维？

编译器把高层操作逐渐翻译成更接近目标硬件的操作，这个过程叫 lowering。以 NVIDIA 路径为例，TMA（Tensor Memory Accelerator）是按描述符搬运多维数据块的硬件机制。生成相关操作之前，编译器需要决定数据怎样分布在 GPU 的线程块和存储空间里，也就是布局（layout）。

打开上游 `lib/Dialect/TritonGPU/Transforms/DescriptorMemoryLayouts.cpp`。不要只搜 `rank reduction`，从 `AssignDescriptorMemoryLayouts::getUseInfo` 的 load 分支读变量来源。以下摘自 `edc9cda7e3`：

```cpp
auto resultTy = cast<RankedTensorType>(op->getResult(0).getType());
// 中间省略选择布局编码的代码
auto shape = resultTy.getShape();
auto rank = info.descriptor.getType().getShape().size();
info.shape = expandToRank(shape, rank);
```

第一个参数是 **load 的结果形状**，第二个参数是**描述符的轴数**，不是完整的描述符形状。函数收到 `([128,64], 3)`，并没有收到原来那个 `1` 在哪个位置。

```cpp
SmallVector<int64_t> expandToRank(ArrayRef<int64_t> shape, int rank) {
  SmallVector<int64_t> result(rank, 1);
  assert(shape.size() <= rank);
  auto rankDiff = rank - shape.size();
  std::copy(shape.begin(), shape.end(), result.begin() + rankDiff);
  return result;
}
```

`result(rank, 1)` 创建 `rank` 个 1，不是创建 `[rank,1]`。`std::copy` 把从 `begin()` 到 `end()` 之前的所有元素复制到第三个参数指定的位置。手算一次：

```text
rank = 3，shape = [128,64]
初始化 result              [1,   1,  1]
rankDiff = 3 - 2 = 1
从 result[1] 开始复制           128, 64
最终 result                [1, 128, 64]
```

```mermaid
flowchart TD
  A["原块 A：1 × 128 × 64"] -->|"删轴 0"| X["结果 128 × 64，描述符秩 3"]
  B["原块 B：128 × 1 × 64"] -->|"假设允许删轴 1"| X
  X -->|"右对齐，左边补 1"| Y["恢复为 1 × 128 × 64"]
  Y --> C["与 A 一致：行对应轴 1"]
  Y --> D["与 B 不同：B 的行原本在轴 0"]
```

这不是说编译器任何地方都查不到原始块形状。描述符还在，完全可以设想另一套实现去推导映射。关键是**这条布局路径采用右对齐，不搜索被删除的轴**。同文件的 `updateCGALayoutForShape` 在给 CGA 布局增加轴时也检查 `shape[i] == 1`，`i` 从 0 开始。这里 CTA 指 GPU 线程块，CGA 布局描述一组协作线程块如何分担数据；恢复轴时要保持这种分配对应的维度。

### 三个看似矛盾的实验：通过、断言、验证报错

要单独测试下游，不能把原始 `load + reshape` 交给正确的上游 Combine，否则它会保留 reshape。我们需要**直接构造假设已融合的结果**。下面是中间轴版本，保存为 `direct.mlir`：

```mlir
tt.func @f(%d: !tt.tensordesc<128x1x64xf16>) -> tensor<128x64xf16> {
  %c = arith.constant 0 : i32
  %l = tt.descriptor_load %d[%c, %c, %c] : !tt.tensordesc<128x1x64xf16> -> tensor<128x64xf16>
  tt.return %l : tensor<128x64xf16>
}
```

原实验在当时的上游调试构建中运行了以下三步：转换为面向 CUDA 计算能力 9.0 的 GPU IR、选择描述符编码、降低为 TMA 操作。

```bash
"$upstream" --convert-triton-to-tritongpu=target=cuda:90 \
  --triton-nvidia-optimize-descriptor-encoding \
  --triton-nvidia-tma-lowering direct.mlir
```

| 描述符块 → 直接加载结果 | 原实验观测                                     |
| ----------------------- | ---------------------------------------------- |
| `1×128×64 → 128×64`     | 流水线成功退出                                 |
| `128×1×64 → 128×64`     | 同样成功退出，没有运行 GPU 数值验证            |
| `128×64 → 1×128×64`     | 触发 `Assertion 'shape.size() <= rank' failed` |

最后一行需要把描述符改成二维、坐标改为两个，并把 load、函数返回和 `tt.return` 的结果类型一起改为三维。传入 `expandToRank` 的是 `([1,128,64], 2)`，断言实际问的是 `3 <= 2`。这才是原记录里触发断言的输入。**中间轴例子没有触发这个断言**，因为 `2 <= 3` 成立；流水线退出成功也没证明最终数值正确。

写本文时又用本地上游 `triton-opt` 复测。原来的七组带 reshape 的输入结果与表中的上游列一致。但把 `direct.mlir` 单独送进去，甚至不必走到 TMA：

```bash
"$upstream" --triton-combine --verify-each direct.mlir
```

```text
error: 'tt.descriptor_load' op descriptor block shape [128, 1, 64] and tensor shape [128, 64] must match up to leading unit dimensions of the block
```

对照上游 `edc9cda7e3` 的 `lib/Dialect/Triton/IR/Ops.cpp:1931`，`DescriptorLoadOp::verify()` 调用的同名辅助函数现在有这段逻辑：

```cpp
ArrayRef<int64_t> keptBlockShape = blockShape;
if (blockShape.size() > tensorShape.size()) {
  size_t numDropped = blockShape.size() - tensorShape.size();
  if (llvm::all_of(blockShape.take_front(numDropped),
                   [](int64_t size) { return size == 1; }))
    keptBlockShape = blockShape.drop_front(numDropped);
}
if (keptBlockShape != tensorShape)
  // 发出上面的诊断
  ...
```

`take_front(1)` 取到的是 `[128]`，`all_of` 要求每一项都满足匿名函数给出的条件，显然失败。于是 `keptBlockShape` 仍是完整三维块，最后比较失败。实验仓库的乘积检查和这份上游代码不同，不能用一份源码去解释另一份二进制的所有输出。

还要区分两个问题：验证器允许原块与结果完全同形；优化规则却要求严格降秩。前者判断一条 load 是否合法，后者判断这条专门做降秩的规则是否应该出手。

## 第四版：把恢复过程倒过来写

设原 load 结果为 `L`，reshape 结果为 `R`。想让补维后回到 `L`，必须满足：

```text
k = len(L) - len(R) > 0
L = [1] * k + R            # Python 列表拼接
```

这个条件同时规定了方向、删除位置和保留部分。`0bbc85e` 的完整规则如下：

```cpp
struct CombineDescriptorLoadAndReshape : OpRewritePattern<triton::ReshapeOp> {
  using OpRewritePattern::OpRewritePattern;

  LogicalResult matchAndRewrite(triton::ReshapeOp op,
                                PatternRewriter &rewriter) const override {
    // 原地修改加载结果的类型，要求其他用户不再依赖原形状。
    auto load = op.getSrc().getDefiningOp<triton::DescriptorLoadOp>();
    if (!load || !load->hasOneUse())
      return failure();

    auto loadShape = load.getType().getShape();
    auto reshapeShape = op.getType().getShape();
    if (reshapeShape.size() >= loadShape.size())
      return failure();

    // 下游描述符布局通过在前端补 1 恢复原秩，因此只能删除前导单例维。
    // 例如 [M, 1, N] 变为 [M, N] 后会恢复成 [1, M, N]，原轴对应关系会丢失。
    for (int64_t dim : loadShape.drop_back(reshapeShape.size()))
      if (dim != 1)
        return failure();
    if (loadShape.take_back(reshapeShape.size()) != reshapeShape)
      return failure();

    rewriter.modifyOpInPlace(
        load, [&] { load.getResult().setType(op.getResult().getType()); });
    auto loadRes = load.getResult();
    rewriter.replaceOp(op, loadRes);
    return success();
  }
};
```

### 从 getShape() 读到 llvm::ArrayRef：它引用的是哪块内存？

把最终版里的 `auto` 展开，暂时不看其他代码：

```cpp
llvm::ArrayRef<int64_t> loadShape = load.getType().getShape();
llvm::ArrayRef<int64_t> reshapeShape = op.getType().getShape();
```

对于 `tensor<1x128x64xf16>`，`loadShape` 引用的是描述形状的 **3 个整数** `[1,128,64]`，不是加载得到的 8192 个 `f16`。所以 `loadShape.size()` 是 3，`loadShape[1]` 是 128。接下来所有切片都是编译器在读类型信息，不会让 GPU 再切一次数据块。

`llvm::ArrayRef<T>` 是一段连续内存上的只读视图。打开 LLVM 的 `include/llvm/ADT/ArrayRef.h`，找到 `ArrayRef` 的两个数据成员：

```cpp
const T *Data = nullptr;  // 窗口从哪个元素开始
size_type Length = 0;     // 窗口里有多少个元素
```

`T` 在这里是 `int64_t`。`data()` 返回起点，`size()` 返回元素个数而非字节数。`begin()` 指向第一项，`end()` 指向最后一项的下一个位置，所以范围循环读到 `end()` 之前就停。复制 `ArrayRef` 只复制起点和长度，不会复制各个轴长。

这也解释了第三版和第四版为什么选不同的容器。第三版要从 `[128,1,64]` 中挑出第 0、2 项，跳过中间那项。它们在内存里不连续，单个 `ArrayRef` 不能把它们拼成 `[128,64]`，所以用 `SmallVector` 收集。第四版只在一个位置切开，左右各是一段连续区间，两个视图就够了。

**只读不等于拥有数据。** 不能通过 `ArrayRef` 给 `loadShape[0]` 赋值，它也不会延长底层数组的寿命。例如函数里创建局部 `SmallVector` 再把指向它的 `ArrayRef` 返回，函数一退出，视图就悬空了。这里的轴长由 MLIR 类型存储持有，`getShape()` 返回后仍能使用，不依赖临时的 `getType()` 句柄一直存在。

### drop_back 和 take_back：从同一个切口看两边

先只看名字。`back` 指从右端数，`front` 指从左端数；`drop` 返回排除指定部分后**剩下的**窗口，`take` 返回**指定部分本身**。例如从右端数 2 项：

```text
原数组                 [10, 20, 30 | 40, 50]
a.drop_back(2)         [10, 20, 30]          排除右边两项
a.take_back(2)                      [40, 50] 只取右边两项
```

两次都从 `a` 开始，第二次不受第一次影响。和 `std::vector::pop_back()` 不同，单独写一句 `a.drop_back(2);` 再读 `a.size()`，长度仍是 5。若要让变量本身改指向更短的窗口，需要接住返回值，例如 `a = a.drop_back(2);`，底层数组仍没变。

### 回到降秩：drop_back 的参数到底是删掉的维数，还是留下的维数？

用 `[1,1,128,64] → [128,64]` 讲这段代码很容易糊弄过去，因为删掉两个也恰好留下两个。换成 **5 降到 3**，才能看清参数：

```text
L = [1, 1, 128, 1, 64]     R = [128, 1, 64]
     └──┘  └────────┘
    要删 2    要留 3

L.drop_back(3)  = [1, 1]       等于 L.take_front(2)
L.take_back(3)  = [128, 1, 64] 等于 L.drop_front(2)
```

所以传入的是目标秩 3。先把要留下的后缀暂时挡住，检查露出来的前缀是否全是 `1`；再只看后缀，检查它是否逐项等于 `R`。`for (int64_t dim : ...)` 每轮取到的是轴长，不是轴编号。前面的严格降秩判断也保证这两次切片不会超出源数组。

如果误把秩差 `5 - 3 = 2` 传给 `drop_back`，就会拿到 `[1,1,128]`。循环看到 128 就拒绝了本来合法的降秩。**reshape 要从左边删 2 维；为了检查这 2 维，视图要从右边排除 3 维。** 两个动作的方向恰好相反。

### 沿着 LLVM 源码追到 slice

下面是本次复测使用的 LLVM 头文件中相关实现。先看最底层的 `slice(N, M)`：`N` 是起始下标，`M` 是要保留的项数，**不是结束下标**。

```cpp
ArrayRef<T> slice(size_t N, size_t M) const {
  assert(N + M <= size() && "Invalid specifier");
  return ArrayRef<T>(data() + N, M);
}

ArrayRef<T> drop_back(size_t N = 1) const {
  assert(size() >= N && "Dropping more elements than exist");
  return slice(0, size() - N);
}

ArrayRef<T> take_back(size_t N = 1) const {
  if (N >= size())
    return *this;
  return drop_front(size() - N);
}
```

`data() + N` 是 C++ 指针运算，前进 `N` 个 `T`，不用自己再乘 `sizeof(T)`。`drop_front(k)` 内部返回 `slice(k, size() - k)`。把长度 5、参数 3 代进去：

```text
L.drop_back(3) → slice(0, 5 - 3) → ArrayRef(data() + 0, 2)
L.take_back(3) → drop_front(2)   → slice(2, 3)
                                 → ArrayRef(data() + 2, 3)
```

前一个窗口起点没动，只缩短长度；后一个窗口把起点移到下标 2，正好指向 128。这两次切片本身都只需常数时间。真正逐项读数据的是后面的 `for` 和 `!=`。`ArrayRef` 比较的是长度和元素内容，不要求两个窗口指向同一地址。

边界上 `take` 和 `drop` 不完全对称。仍以长度 5 的 `L` 为例：

| 调用参数     | `L.drop_back(n)`               | `L.take_back(n)` |
| ------------ | ------------------------------ | ---------------- |
| 省略，默认 1 | `[1,1,128,1]`                  | `[64]`           |
| `0`          | 完整窗口                       | 空窗口           |
| `5`          | 空窗口                         | 完整窗口         |
| `6`          | 违反调用前提，开启断言时会报错 | 完整窗口         |

`take_back()` 得到的是长度为 1 的 `ArrayRef`，若只想取最后那个整数，用非空数组的 `back()`。不要把 `take_back(6)` 的行为套到 `drop_back(6)` 上：关闭断言也不会帮后者截断，`size() - N` 会发生无符号下溢。最终版先判断目标秩，正好在切片之前排除了这种输入。

### 用一个不依赖 Triton 的小程序验证

保存为 `arrayref.cpp`。分别打印窗口起点相对原数组的偏移、窗口长度和实际元素。这里所有窗口都指向同一个仍然存活的数组，因此可以用指针相减得到元素偏移。

```cpp
#include <llvm/ADT/ArrayRef.h>
#include <cstdint>
#include <iostream>

int main() {
  int64_t dims[] = {1, 1, 128, 1, 64};
  llvm::ArrayRef<int64_t> shape(dims);
  auto print = [&](const char *name, llvm::ArrayRef<int64_t> view) {
    std::cout << name << " offset=" << (view.data() - dims)
              << " size=" << view.size() << " :";
    for (int64_t dim : view)
      std::cout << ' ' << dim;
    std::cout << '\n';
  };
  print("drop", shape.drop_back(3));
  print("take", shape.take_back(3));
  print("full", shape);
}
```

沿用前面的 `SDK`，让 `llvm-config` 提供这套 LLVM 对应的编译和链接参数：

```bash
c++ arrayref.cpp $("$SDK/bin/llvm-config" --cxxflags --ldflags --libs support --system-libs) -o arrayref
./arrayref
```

```text
drop offset=0 size=2 : 1 1
take offset=2 size=3 : 128 1 64
full offset=0 size=5 : 1 1 128 1 64
```

第一行就是范围循环实际访问的两个 `dim`；第二行就是要和 `reshapeShape` 比较的三个轴长；第三行证明两次切片之后，原窗口仍然覆盖完整的五个轴。

### 与上游的下标循环对照

对照上游 `lib/Dialect/Triton/Transforms/Combine.cpp` 的 `RankedReduceDescriptorLoads`，前缀检查用的是下标：

```cpp
for (int i = 0; i < loadRank - reshapeRank; ++i) {
  if (loadShape[i] != 1)
    return failure();
}
if (loadShape.take_back(reshapeRank) != reshapeShape)
  return failure();
```

上游遍历前 `5-3=2` 项，实验版遍历去掉最后 3 项后剩下的部分，访问的就是同两个元素。

### 再测两个能拆开前缀和后缀的输入

把下面两行加入 `compare.py` 的 `cases`。写本文时用上游工具复测的结果分别为 `fused`、`kept`：

```python
('1x128x1x64', '128x1x64'),
('1x128x64', '256x32'),
```

第一行保留了中间的 `1`，完全合法。规则从没说结果里不能有 `1`。第二行删掉的前缀确实是 `[1]`，总数也没变，但后缀 `[128,64]` 不等于 `[256,32]`。去掉 `take_back` 检查就会错放这一行。

还有个细节：验证器比较**描述符块**与最终结果，Pattern 比较**当前 load 结果**与 reshape 结果。为什么不直接用描述符？假设原块是 `[1,1,128,64]`，第一次加载已经合法地省略了一个前导 `1`，结果为 `[1,128,64]`。再省略一个得到 `[128,64]`，合起来仍然只是省略前导 `1`。一般地，若 `B = [1]*p + L` 且 `L = [1]*k + R`，代入就得到 `B = [1]*(p+k) + R`。这也说明推导依赖原始 load 已满足该形状约定，不能指望这条 Pattern 替宽松的旧验证器修复任意输入。

```mermaid
flowchart TD
  A["遇到 tt.reshape"] --> B{"输入由 descriptor_load 定义，且 load 只用一次？"}
  B -->|否| N["不改 IR，返回 failure"]
  B -->|是| C{"目标秩 n 严格更小？"}
  C -->|否| N
  C -->|是| D{"去掉末尾 n 项后，前缀全是 1？"}
  D -->|否| N
  D -->|是| E{"最后 n 项与目标逐项相同？"}
  E -->|否| N
  E -->|是| F["改 load 结果类型，再替换 reshape"]
```

## 让测试真的检查到这条规则

原实验在第四版重编后，七组输入逐一比较打印出的完整 IR，七组相同；`ctest` 中名字带 `combine` 的测试也通过了 10/10。这里有个容易误读的地方：B5 文件里还有一条 `allow_reorder` 检查，但这四次提交中的 `CombineReshapeAndUser` 明明一直只返回 `failure()`。为什么也能全绿？

```bash
build_rev 0bbc85e
python3 compare.py "$opt" "$upstream"
ctest --test-dir "$lab/build" -R combine --output-on-failure
ctest --test-dir "$lab/build" -N -V -R combine-b5
```

最后一行只列出测试命令，不运行。看 `CMakeLists.txt` 就能发现：

```cmake
foreach(group b2 b3 b5)
  add_test(NAME combine-${group}-smoke COMMAND ttir-opt --verify-each --lab-combine
    ${PROJECT_SOURCE_DIR}/test/combine/${group}.mlir)
endforeach()
```

B5 是冒烟测试（smoke test），只要求工具成功执行。文件头的 `// RUN:` 是给相应测试驱动读的指令，直接运行 `ttir-opt` 不会自动执行注释里的管道。`// CHECK:` 也是注释，必须把输出交给 LLVM 的文本检查工具 FileCheck 才有约束力。

B5 里 `@test_reshape_reduce` 要求给一维归约前的 reshape 加 `allow_reorder`，即允许重排元素；它还把同一结果送给直方图。`@reduce_rows` 则要求二维逐行归约前保留原来的 reshape 形式。这是另一条规则的工作。要单测本文内容，可以只抽出描述符相关的两个函数和检查指令：

```bash
set -o pipefail
b5="$lab/test/combine/b5.mlir"
sed -n '/^\/\/ CHECK-LABEL: test_rank_reduce_desc_load/,/^}/p; /^\/\/ CHECK-LABEL: @merge_non_singleton(/,/^}/p' \
  "$b5" > "$lab/desc.mlir"
"$opt" --verify-each --lab-combine "$lab/desc.mlir" | \
  "$SDK/bin/FileCheck" "$lab/desc.mlir"
```

`pipefail` 使管道前面的优化器失败也能反映到退出状态。两个范围分别从测试标签取到函数结尾。先读原正例：

```mlir
// CHECK: %[[R:.+]] = tt.descriptor_load {{.*}} : !tt.tensordesc<1x128x64xf16> -> tensor<128x64xf16>
// CHECK: tt.return %[[R]]
```

`{{.*}}` 允许中间出现任意文本；`[[R:.+]]` 把匹配到的非空文本记作 `R`，下一行 `[[R]]` 引用同一段文本。这样不必猜打印器叫它 `%0` 还是 `%1`。这里明确检查了结果变二维、返回值来自这次 load。若还要排除中间残留的 reshape，可以在两条正向检查之间加入 `// CHECK-NOT: tt.reshape`，它只检查前后两个匹配点之间的区间。

再看 `@merge_non_singleton` 的检查：

```mlir
// CHECK-LABEL: @merge_non_singleton(
// CHECK: %[[L:.*]] = tt.descriptor_load {{.*}} -> tensor<2x64x64xf16>
// CHECK: %[[R:.*]] = tt.reshape %[[L]] : tensor<2x64x64xf16> -> tensor<128x64xf16>
// CHECK: tt.return %[[R]]
```

`CHECK-LABEL` 用函数名划分检查区域。这里不仅要求出现一次 reshape，还要求它读的是上一行捕获的 `L`，返回的是 reshape 定义的 `R`。第一版把 load 改成二维，第一条 `CHECK` 就无法匹配。不过第三版也能通过这两个原有用例，仍然需要一个能区分第三版和第四版的反例。

### 留一道真正防回退的测试

把下面的函数连同检查注释保存为 `middle.mlir`。与 `direct.mlir` 不同，这次输入是合法的，保留显式 reshape 正是预期结果。

```mlir
// CHECK-LABEL: @middle_singleton(
// CHECK: %[[L:[a-zA-Z0-9_]+]] = tt.descriptor_load {{.*}} -> tensor<128x1x64xf16>
// CHECK: %[[R:[a-zA-Z0-9_]+]] = tt.reshape %[[L]] : tensor<128x1x64xf16> -> tensor<128x64xf16>
// CHECK: tt.return %[[R]] : tensor<128x64xf16>
tt.func @middle_singleton(%d: !tt.tensordesc<128x1x64xf16>) -> tensor<128x64xf16> {
  %c = arith.constant 0 : i32
  %l = tt.descriptor_load %d[%c, %c, %c] : !tt.tensordesc<128x1x64xf16> -> tensor<128x1x64xf16>
  %r = tt.reshape %l : tensor<128x1x64xf16> -> tensor<128x64xf16>
  tt.return %r : tensor<128x64xf16>
}
```

```bash
"$opt" --verify-each --lab-combine middle.mlir | "$SDK/bin/FileCheck" middle.mlir
```

用第三版跑，过滤后的两排数都是 `[128,64]`，第一条形状检查就应该失败；换成第四版，`drop_back(2)` 留下 `[128]`，规则退出，三维 load 和二维 reshape 都在。再把 `128x1x64` 全部换成 `1x128x64`，这次应改用正例检查，因为同一段 C++ 会走到 `replaceOp`。

回到开头的两块数据。两者当然都能交给二维矩阵乘法。区别在于，删掉显式 reshape 之后，A 的行索引依然能靠右对齐找到原轴，B 的行索引却会被配到长度为 1 的轴上。读下一条融合规则时，也可以做这个小实验：**先把准备删除的操作遮住，再让下游只用剩下的输入、类型和属性，还原它需要的那条信息。** 这次被遮住的，恰好是那个看起来最无关紧要的 `1` 的位置。
