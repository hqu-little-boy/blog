---
author: hqu-little-boy
pubDatetime: 2026-12-26T10:28:00Z
title: 读懂 Triton CombineReshapeAndUser：为什么给 reshape 加上 allow_reorder，后来又删掉了？
featured: false
draft: false
tags:
  - Triton
  - MLIR
  - LLVM
  - C++
  - AI编译器
description: 从 B5 里共用一条 reshape 的求和与直方图出发，逐行读懂 MLIR 改写，构造掩码和 ArgMax 反例，再从实测的 GPU 线性布局算出每个元素的位置，看保序的 reshape 如何省掉三条布局转换。
---

把 256 个整数摊成一排，一路求和，另一路统计每个数出现几次。编译器把这排数打乱，谁能发现？

这两个计算都发现不了。现在给第二路加上一排开关，只统计开关打开的位置。求和没变，直方图可能变了。麻烦在于，**改动前后，使用这排整数的操作仍然叫 `tt.reduce` 和 `tt.histogram`。**

这正是 `ttlr-lab` 的 B5 练习里一段十几行的代码遇到的问题。[上一篇](/posts/triton-combine-descriptor-load-reshape-pass-lab/)沿着 `tt.reshape` 的输入往回找，问加载能不能直接生成目标形状。这次沿输出往前走，问谁会观察元素的位置。读到最后，我们会在同一份 GPU 中间代码里看到两件看似矛盾的事：**元素顺序保住了，三条显式布局转换也消失了。**

## 先把两个版本的答案摆在一起

Triton 把程序写成编译器便于分析的中间表示（IR）。其中还没指定 GPU 线程布局的这一层常叫 TTIR。Pass 是编译器执行的一轮分析或变换，Combine 这一轮会尝试一组局部改写规则，每条规则叫一个 Pattern。

打开 `ttlr-lab/test/combine/b5.mlir` 的第一个函数。先别看注释里的标准答案：

```mlir
tt.func @test_reshape_reduce(%0: tensor<32x4x2xi32>) -> (i32, tensor<16xi32>) {
  %1 = tt.reshape %0 : tensor<32x4x2xi32> -> tensor<256xi32>
  %2 = "tt.reduce" (%1) ({
    ^bb0(%arg7: i32, %arg8: i32):
      %add = arith.addi %arg7, %arg8 : i32
      tt.reduce.return %add : i32
  }) {axis = 0 : i32} : (tensor<256xi32>) -> i32
  %3 = tt.histogram %1 : tensor<256xi32> -> tensor<16xi32>
  tt.return %2, %3 : i32, tensor<16xi32>
}
```

`tensor<32x4x2xi32>` 从右往左读：每个元素是 32 位整数 `i32`，三个轴分别长 32、4、2。把轴长写成一排叫形状（shape），轴的个数叫秩（rank）。`reshape` 改形状，`32 × 4 × 2 = 256`，输出只有一个轴。

`%1` 是一个值的名字。这里用的是 SSA（静态单赋值）表示：每个值只有一个定义，可以被读很多次。把名字换成 `%flat` 不影响计算，关键是两处读取都指向同一个定义。

B5 注明参考了 Triton `b7ddcf86c0`。那一版的 `--triton-combine` 输出如下，注意找出真正改变语义的地方：

```mlir
module {
  tt.func @test_reshape_reduce(%arg0: tensor<32x4x2xi32>) -> (i32, tensor<16xi32>) {
    %0 = tt.reshape %arg0 allow_reorder : tensor<32x4x2xi32> -> tensor<256xi32>
    %1 = "tt.reduce"(%0) <{axis = 0 : i32}> ({
    ^bb0(%arg1: i32, %arg2: i32):
      %3 = arith.addi %arg1, %arg2 : i32
      tt.reduce.return %3 : i32
    }) : (tensor<256xi32>) -> i32
    %2 = tt.histogram %0 : tensor<256xi32> -> tensor<16xi32>
    tt.return %1, %2 : i32, tensor<16xi32>
  }
}
```

先对齐名字。输入里的 `%0` 是参数，输出里的 `%0` 却是摊平后的张量。`axis` 从尾部的 `{...}` 打印到了前面的 `<{...}>`，值仍然是 0。外面多了一层 `module` 容器。把这些打印差异剥掉，只剩：

```diff
- %flat = tt.reshape %x               : tensor<32x4x2xi32> -> tensor<256xi32>
+ %flat = tt.reshape %x allow_reorder : tensor<32x4x2xi32> -> tensor<256xi32>
```

但我用本地较新的 `triton-opt` 对同一份 B5 跑 `--triton-combine`，第一条却是：

```mlir
%0 = tt.reshape %arg0 : tensor<32x4x2xi32> -> tensor<256xi32>
```

如果你也得到这一行，先别调试 Pattern 注册。下面是两套仓库各自的版本坐标，短哈希不能跨仓库使用：

| 仓库与版本                                                                                                                          | 该去哪里看                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `ttlr-lab` 的 `2eac931` 到 `0bbc85e`                                                                                                | 前四次提交完成描述符加载降秩，另一个 Pattern 仍以 Reduce 为入口，直接返回失败   |
| `ttlr-lab` 的 `f96b605`                                                                                                             | `lib/Transforms/Combine.cpp:374` 实现 `CombineReshapeAndUser`，启用 B5 输出检查 |
| Triton 的 [`b7ddcf86c0`](https://github.com/triton-lang/triton/blob/b7ddcf86c0/lib/Dialect/Triton/Transforms/Combine.cpp#L197-L218) | 对应规则叫 `CombineReshapeReducePatterns`，名字不同，判断相同                   |
| Triton 的 [`b1c34b00c7`](https://github.com/triton-lang/triton/commit/b1c34b00c7)                                                   | 删除规则及注册，反过来检查 reshape 保序，补充 GPU 布局测试                      |
| Triton 的 [`d364bf1963`](https://github.com/triton-lang/triton/commit/d364bf1963)                                                   | 从编译器移除这项重排选项，前端参数为兼容性保留                                  |

本文的旧版输出用 B5 的检查行和历史源码核对；新版输出实测使用本地 `debug/bin/triton-opt`，对应源码工作目录为 `edc9cda7e3`。稍后我们会用同一工具跑上游新增的布局测试。

## 一行属性，究竟放弃了哪条保证？

把输入缩到能手算的大小。用元素原来的编号当作元素值，便于追踪：

```text
A = [[0, 1, 2, 3],
     [4, 5, 6, 7]]
```

普通摊平要求 `B[4*i+j] = A[i,j]`。比如 `A[1,0]` 必须出现在 `B[4]`。带 `allow_reorder` 时可以选第二行，仍然选第一行也合法：

```text
严格保序：0 1 2 3 4 5 6 7
按列交错：0 4 1 5 2 6 3 7
```

把原来每个位置一对一地映射到新位置叫**置换**。有重复值时也不能随便丢掉一个再复制另一个：`[1,1,2]` 和 `[1,2,2]` 的值种类相同，出现次数不同，后者不是前者的置换。允许置换既不改变类型，也不授权修改元素值。

从哪知道这个关键字是许可，而非必须执行的一条指令？打开实验仓库 `include/triton/Dialect/Triton/IR/TritonOps.td:563`。`.td` 是 TableGen 的描述文件，MLIR 用它声明操作的参数、结果、文本语法等，这套机制叫 ODS（Operation Definition Specification）。摘出三处：

```tablegen
// If allow_reorder is set the compiler is free to change the order of
// elements to generate more efficient code.
let arguments = (ins TT_Tensor:$src, UnitAttr:$allow_reorder, UnitAttr:$efficient_layout);
let results = (outs TT_Tensor:$result);
let assemblyFormat = "$src (`allow_reorder` $allow_reorder^)? (`efficient_layout` $efficient_layout^)? attr-dict `:` type($src) `->` type($result)";
```

`$src` 是运行时参与计算的输入，叫操作数（operand）。属性（attribute）则描述编译时已知的信息。`UnitAttr` 没有一个额外的布尔数值，靠**存在或缺席**表示开关。生成的 C++ 接口里，`getAllowReorder()` 判断是否存在，`setAllowReorder(true)` 添加，传 `false` 则移除。

读打印格式时找 `(...)?` 这个可选组。反引号包住要打印的字面关键字，`^` 标记决定该组是否出现的锚点。于是文本里有 `allow_reorder`，却没有 `allow_reorder = true`。旁边的 `efficient_layout` 是偏好保留目标布局的提示，不能代替改变逻辑顺序的许可。

### 为什么允许打乱，反而可能少搬数据？

GPU 上每个线程有自己的高速存储位置，叫寄存器。布局（layout）描述逻辑下标对应哪个线程、哪个寄存器。假设四个线程各持有上面矩阵的一列，且下游要求一维位置 `2t`、`2t+1` 由线程 `t` 持有。两个条件放到一起，就能算出谁缺哪个数：

| 线程 | 手里已有 | 保序且固定目标布局时需要 | 允许交错时可以留下 |
| ---- | -------- | ------------------------ | ------------------ |
| 0    | 0、4     | 0、1                     | 0、4               |
| 1    | 1、5     | 2、3                     | 1、5               |
| 2    | 2、6     | 4、5                     | 2、6               |
| 3    | 3、7     | 6、7                     | 3、7               |

线程 0 手里的 4 要交给线程 2，自己缺的 1 在另一个线程。硬件上，一组协同执行的线程叫 warp。组内可能用 shuffle 指令直接从另一线程取数，跨组可能要借助共享内存中转并同步。若允许按列交错，线程 0 手里的 4 可以直接当作位置 1 的值，摊平这一步就有机会不搬数据。

旧版在哪里用到这项自由？[布局推导代码](https://github.com/triton-lang/triton/blob/b7ddcf86c0/lib/Dialect/TritonGPU/IR/Dialect.cpp#L3745-L3761)先检查元素个数，再尝试：

```cpp
if (allowReorder && dstEnc)
  if (!isExpensiveView(srcShape, srcEnc, dstShape, dstEnc))
    return success();
```

`Enc` 是 encoding，即布局的编码。已经有候选目标编码 `dstEnc` 时，如果允许重排且判定这个视图不昂贵，就可以接受它。否则还会继续推导。这里没承诺一定消除指令。更重要的是，上表偷偷固定了一个条件：**谁规定线程 0 非得持有位置 0 和 1？** 最后的实验会放松这个条件，而不放松元素顺序。

## 从两个返回值倒推，谁需要知道原来的位置？

图中箭头表示值从定义流向使用它的操作。产生值的叫生产者，直接读取它的操作叫用户（User）。

```graphviz
digraph uses {
  graph [nodesep=0.55];
  node [shape=box, width=2.3, margin="0.25,0.1"];
  x [label="参数：32 × 4 × 2"];
  v [label="tt.reshape：256 个整数"];
  s [label="tt.reduce\n沿轴 0 求和"];
  h [label="tt.histogram\n无掩码，16 个桶"];
  r [label="tt.return"];
  x -> v;
  v -> s [label="%1"];
  v -> h [label="%1"];
  s -> r [label="i32"];
  h -> r [label="16 x i32"];
}
```

### 读懂带引号的 `"tt.reduce"`

归约（reduction）把一组值反复两两合成，最后留下一个结果。双引号是 MLIR 的通用操作写法。第一对圆括号 `(%1)` 列出输入；`({ ... })` 里面是区域（Region），也就是嵌在操作内部、描述怎样合并两个部分结果的一段程序。

```mlir
^bb0(%arg7: i32, %arg8: i32):
  %add = arith.addi %arg7, %arg8 : i32
  tt.reduce.return %add : i32
```

`^bb0` 是基本块（Block）的名字，冒号前面的两个参数代表这次拿来合并的两个数，不固定是第 7、8 号元素。`arith.addi` 做整数加法。块末尾的终结操作 `tt.reduce.return` 把和交回归约过程；函数末尾的 `tt.return` 才把最终答案交给调用者。要判断是求和还是取最大值，得进这个区域看，光读 `tt.reduce` 不够。

`axis` 指沿哪个轴合并。一维只有轴 0，所有元素进同一个组。这个没有溢出标志的 `i32` 加法按模 `2^32` 运算。交换两个加数（交换律）、改变括号位置（结合律）都不改变低 32 位。用无符号数写一个参考循环，比用可能发生有符号溢出的 C++ `int` 更准确：

```cpp
uint32_t sum = 0;
for (uint32_t x : input)
  sum += x;
```

这只是结果的参考算法，不要求 GPU 顺次相加。上面两种排列求和都得 28。

### 再读 `tt.histogram`

直方图把每种值出现的次数放到对应的桶（bin）里。这里输出 `tensor<16xi32>` 表示 16 个计数，不是把输入切成 16 段。用四个桶手算一次：

```text
原输入：0 1 2 1 3 2 2 0    桶 0、1、2、3 的计数：2 2 3 1
置换后：2 0 1 2 0 3 1 2    桶 0、1、2、3 的计数：2 2 3 1
```

对桶 `k`，每遇到 `x[i] == k` 就加 1。调换访问顺序不改变命中次数。注意**桶本身的位置仍然有意义**，不能把结果也打乱。

### 只改一个轴，为什么求和就不行了？

把刚才的八个数保留成两行四列，沿轴 1 求和。轴 1 是列下标，合并后保留行下标：

```text
原矩阵     各行之和       任意交错后    各行之和
0 1 2 3       6          0 4 1 5        10
4 5 6 7      22          2 6 3 7        18
```

总和仍是 28，但程序返回的是两个数。把 4 从第二组挪进第一组，破坏了每个输出对应的元素集合。反过来，`1×256` 沿轴 1、`256×1` 沿轴 0 都只有一组，普通整数求和也可以接受任意置换。实验代码只放行一维，因而会错过这两例。**只有一个归约组**解决的是分组问题，尚未解决多路输入如何配对的问题。

## 逐行读 `f96b605`：从向上找定义到向下查使用者

在实验仓库运行 `git show f96b605 -- lib/Transforms/Combine.cpp`。以前的占位实现继承 `OpRewritePattern<triton::ReduceOp>`，收到一个 Reduce 就返回 `failure()`。这次改成下面这样（省略注释）：

```cpp
struct CombineReshapeAndUser : OpRewritePattern<triton::ReshapeOp> {
  using OpRewritePattern::OpRewritePattern;

  LogicalResult matchAndRewrite(triton::ReshapeOp op,
                                PatternRewriter &rewriter) const override {
    if (op.getAllowReorder() || op.getType().getRank() != 1)
      return failure();

    for (Operation *user : op->getUsers())
      if (!isa<triton::ReduceOp, triton::HistogramOp>(user))
        return failure();

    rewriter.modifyOpInPlace(op, [&] { op.setAllowReorder(true); });
    return success();
  }
};
```

### 入口决定了哪些例子根本不会被看见

模板参数指定匹配的根操作，也就是驱动器拿什么操作来尝试这条规则。`using` 继承基类构造函数；`override` 让编译器检查函数确实覆盖了基类的虚函数。换了模板参数，回调第一个参数也要一起换。

从 Reduce 出发，可以用 `reduce.getSrcs()[0].getDefiningOp<triton::ReshapeOp>()` 沿输入找定义，但 `@histogram_only` 没有 Reduce，回调一次也轮不到。直接从 Reshape 出发，既不会漏掉它，也能集中检查共享结果的所有使用者。

`op` 是强类型包装对象，`op.getType()` 取这条单结果操作的**输出**类型；`op->` 还可以访问底层通用 `Operation` 的方法。把下面两行分别代入条件：

| 测试           | `op.getSrc().getType().getRank()` | `op.getType().getRank()` | 能否进入循环 |
| -------------- | --------------------------------: | -----------------------: | ------------ |
| `32×4×2 → 256` |                                 3 |                        1 | 能           |
| `256 → 16×16`  |                                 1 |                        2 | 不能         |

如果误查输入秩，恰好两个都判反。`@reduce_rows` 就是为了挡住后一种错误。

### `getUsers()` 里的「所有」比「至少一个」重要

`isa<A, B>(user)` 表示类型是 A **或** B。外面取反，再放进遇错就返回的循环，合起来是「每个用户都在白名单里」。第一张图里的 `tt.return` 不会被遍历到，因为它只直接读取和与桶计数。把函数签名和末尾改为 B5 里的 `@keep_order`，再数一次：

```mlir
tt.func @keep_order(%x: tensor<4x4xi32>) -> (tensor<16xi32>, tensor<8xi32>) {
  %v = tt.reshape %x : tensor<4x4xi32> -> tensor<16xi32>
  %h = tt.histogram %v : tensor<16xi32> -> tensor<8xi32>
  tt.return %v, %h : tensor<16xi32>, tensor<8xi32>
}
```

```mermaid
flowchart TD
  V["reshape 的结果 %v"] --> H["histogram：只数次数"]
  H -->|桶计数| R["return：调用者拿到两个张量"]
  V -->|直接返回原向量| R
```

新出现的那条直达边，足以否决改写。调用者能直接读 `v[1]`。同理，按固定地址写回的 `tt.store` 会把不同元素写进同一个地址，不能因为旁边还有求和就放行。

为什么不用上一篇的 `hasOneUse()`？第一张图的两个使用点都安全，第二张图也有两个使用点却不安全。数量无法区分两者。而且 `arith.addi %v, %v` 只有一个用户操作，却有两次使用（Use），分别占输入槽 0 和 1。`getUsers()` 沿使用关系取拥有者，不保证按操作去重；`getUses()` 保留每个槽本身。后者很快就会派上用场。

### 为什么要把一行 setter 放进 Lambda？

`[&] { ... }` 是一个捕获外部变量引用的匿名函数。`modifyOpInPlace` 在执行它的前后通知改写框架，框架因而知道哪个操作变了。直接调用 setter 虽然能改属性，却绕开了通知。这里不需要用 `replaceOp` 拿别的值替换结果，也不需要 `replaceOpWithNewOp` 创建新操作，所有使用点仍然指向原来的值。

文件末尾注册这条规则后调用 `applyPatternsGreedily`。这种贪心驱动器会持续尝试可用规则，被修改的操作可能再次被访问。第一次把属性从无改成有，返回 `success()`；第二次 `getAllowReorder()` 已为真，返回 `failure()`，意思是「本规则这次没有改写」，不是编译失败。否则反复设置同一个属性还报告成功，驱动器就可能一直以为有进展。

还有一个读源码的小练习：没有用户的 reshape 会怎样？单看这段代码，空循环不会触发 `failure()`。真实运行中无用的纯操作还可能先被驱动器清掉。不能把「代码显式要求至少一个用户」写进这版规则。

## 复现实验：让测试检查是否真的改了

在 `ttlr-lab` 的 `f96b605` 版本下，使用与项目匹配的 LLVM/MLIR SDK（项目 README 指向 `llvm-24-b010a18d`）：

```bash
export SDK=/path/to/llvm-24-b010a18d
cmake -S . -B build -G Ninja -DSDK="$SDK"
cmake --build build --target ttir-opt -j2
ctest --test-dir build -R '^combine-b5$' --output-on-failure

set -o pipefail
build/ttir-opt --verify-each --lab-combine test/combine/b5.mlir \
  | "$SDK/bin/FileCheck" test/combine/b5.mlir
```

本机只有 `18f9e623` 的 SDK。实测构建在生成 `Ops.cpp.inc` 时停在 `TritonOps.td:1147` 的 `CallOp`，报 `strict properties in assembly format requires prop-dict ... missing attribute 'arg_attrs'`。这发生在生成操作定义时，尚未运行 Combine。所以下表是**实验版源码和测试要求的结果**，不是本机 CTest 通过记录。

| B5 函数                      | 预期         | 约束了哪条判断                     |
| ---------------------------- | ------------ | ---------------------------------- |
| `test_reshape_reduce`        | 加属性       | 两个合法用户不能被单次使用限制挡掉 |
| `histogram_only`             | 加属性       | 不依赖 Reduce 触发                 |
| `keep_order`                 | 保序         | 一个直接返回就能否决               |
| `reduce_rows`                | 保序         | 检查输出秩                         |
| `test_rank_reduce_desc_load` | 消掉 reshape | 上一篇的前导单例维降秩             |
| `merge_non_singleton`        | 保留 reshape | 上一篇的非单例维不能随意合并       |

旧的 `combine-b5-smoke` 是冒烟测试，只要求命令成功。`--verify-each` 让验证器在各轮后检查 IR 合法性，什么也不改的占位实现同样可能通过。`f96b605` 改用 `add_filecheck_test(combine-b5 --lab-combine combine/b5.mlir)`，把输出交给 LLVM 的文本检查工具 FileCheck。`pipefail` 防止管道前面的工具失败被掩盖。文件头的 `// RUN:` 给上游测试驱动使用，直接执行 `ttir-opt` 不会替你执行注释。

最值得抄到自己测试里的是这四行：

```mlir
// CHECK-LABEL: @keep_order(
// CHECK: %[[V:.*]] = tt.reshape %arg0 : tensor<4x4xi32> -> tensor<16xi32>
// CHECK: tt.histogram %[[V]]
// CHECK: tt.return %[[V]],
```

`CHECK-LABEL` 划定函数边界。`[[V:.*]]` 用正则捕获名字，后两次 `[[V]]` 引用同一段文本。这样既不依赖编号，又能检查返回的是同一个值。`%arg0` 后面紧接冒号，中间插入 `allow_reorder` 就无法匹配，无需另写一个作用范围容易出错的 `CHECK-NOT`。

但这组测试还允许一种错误实现通过：只要用户名字对，就完全不看它的其他输入。

## 两个反例：一条边安全，不等于一对边可以拆开

### 带掩码的直方图：同一组值，数到了不同的桶

实验仓库 `TritonOps.td:1029` 写的是：

```tablegen
let arguments = (ins TT_IntTensor:$src, Optional<TT_BoolLike>:$mask);
```

`Optional` 表示第二个输入可以省略。掩码（mask）是一排真假值，只有为真的位置才参与统计。下面是可以单独保存为 `masked.mlir` 的探针：

```mlir
tt.func @masked(%x: tensor<2x2xi32>, %m: tensor<4xi1>) -> tensor<4xi32> {
  %v = tt.reshape %x : tensor<2x2xi32> -> tensor<4xi32>
  %h = tt.histogram %v, %m : tensor<4xi32> -> tensor<4xi32>
  tt.return %h : tensor<4xi32>
}
```

`i1` 是一位整数，表示开或关。`%m` 的类型按数据形状推导。代入旧规则：结果一维，只有一个 Histogram 用户，循环放行。现在交换第 0、1 个位置，同时交换第 2、3 个位置：

```text
                   数据       掩码       选中的值    桶计数
原来               0 1 2 3    1 0 1 0     0 2       1 0 1 0
只置换数据         1 0 3 2    1 0 1 0     1 3       0 1 0 1
两者用同一个置换   1 0 3 2    0 1 0 1     0 2       1 0 1 0
```

最后一行给出确切的安全条件：可以移动整对 `(值, 开关)`。给两条 reshape 各自发一张「可以任意置换」的许可证，并没有要求它们选**同一个**置换。

### 多输入归约：最大值没错，索引却错了

`TritonOps.td:861` 还有一个容易漏看的词：

```tablegen
let arguments = (ins Variadic<TT_Tensor>:$srcs, I32Attr:$axis);
```

`Variadic` 表示输入数量可变。以 ArgMax 为例，它要找最大值所在的位置。一种实现是把每个值与原始索引配成对，每次归约保留较大值及其伙伴。选互不相等的值，排除并列时怎么选的干扰：

```text
原来的对：(10,0) (30,1) (20,2) (40,3)  → (40,3)
只动数值：(40,0) (10,1) (30,2) (20,3)  → (40,0)
整体移动：(40,3) (10,0) (30,1) (20,2)  → (40,3)
```

即便合并二元组的函数满足交换律和结合律，第二行送进去的也已经不是原先那四对了。只测试最大值会漏掉这个错误，必须核对第二个结果。

这两个手算反例证明旧规则**授予的自由过多**，不是说每次编译都一定选错，更不是一次 GPU 错算实测。上游 `b1c34b00c7` 的提交说明明确指出这两种对应关系，采取的方案是整个删除 Pattern，而非继续扩大白名单。

## 有没有一个 Trait 能告诉我哪些用户不关心顺序？

先把问题精确到一个输入槽：固定其他输入，只把这个槽里的元素任意置换，所有可观察结果和副作用是否不变？设 `P` 是任意置换。下面三种等式回答不同的问题：

| 性质       | 等式              | 能做什么           |
| ---------- | ----------------- | ------------------ |
| 交换律     | `f(A,B) = f(B,A)` | 交换两个完整操作数 |
| 置换等变性 | `f(PX) = P f(X)`  | 置换跟着输出往下传 |
| 置换不变性 | `f(PX) = f(X)`    | 在这里停止追踪置换 |

对于有其他输入的操作，最后一行实际要问 `f(PA,B) = f(A,B)`。试一次逐元素整数加法就知道为什么不能借用交换律：

```text
A = [1,2,3,4]   B = [5,6,7,8]
A + B = B + A       = [6,8,10,12]
反转 A，再加 B       = [9,9,9,9]
同时反转 A 和 B 再加 = [12,10,8,6]
```

MLIR 的 Trait 是操作类型声明的特征，Interface 则是一组可由具体操作实现的查询方法。在这里涉及的 MLIR/Triton 定义中，没有一个现成的通用标记能直接证明任意输入槽的置换不变性。

- `OpTrait::IsCommutative` 回答第一行。它不允许把某一个张量内部打乱。
- `OpTrait::Elementwise` 表示逐位置计算。纯一元逐元素函数通常可传递置换，多输入时还要证明其余输入同步置换或本身不受影响，例如每个位置都是同一个常数。
- `SameOperandsAndResultShape`、`SameOperandsAndResultType` 约束形状或类型，`InferTypeOpInterface` 负责推导类型。向量反转也能保持形状和类型。
- `MemoryEffectOpInterface` 描述内存效果，`ConditionallySpeculatable` 讨论能否提前执行，`SingleBlock` 约束区域结构。没有写内存、能提前算、只有一个块，都不保证结果与位置无关。

### 哪些计算值得继续追？

| 判定         | 例子                                                                       | 必须核对的条件                                                     |
| ------------ | -------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 可以作为终点 | 全局整数加、乘、最小、最大、按位与或异或、Any、All、非零计数、无掩码直方图 | 一个归约组，数值语义允许，结果不带原位置                           |
| 有条件的终点 | 排序、均值、方差、范数                                                     | 排序只返回确定次序的值，不携带原索引；统计计算要核对精度和求值顺序 |
| 可以传递置换 | 一元绝对值、符号扩展、逐元素指数                                           | 所有输出的使用点仍要继续查                                         |
| 需要维护配对 | 逐元素二元运算、点积、带掩码统计、值与索引归约                             | 单独置换一个输入通常不行                                           |
| 不能直接放行 | 前缀扫描、按索引读取、分组归约、返回向量、按固定地址写回                   | 分别观察前缀、位置、组别或外部可见顺序                             |

表里有些是数学计算，不一定有同名 Triton 操作。尤其不要把「求和」一概视为无条件安全。单精度浮点里，`(1e20 + -1e20) + 1` 得 1，而 `1e20 + (-1e20 + 1)` 可能得 0。还要看是否允许重新结合、怎样处理 NaN 和正负零。自定义区域若只返回左参数，虽然满足结合律，却不满足交换律。这样的函数是否符合具体并行归约契约要另查；通过结构验证不等于满足数学契约。

## 如果保留旧版练习，怎样把规则收紧？

下面是针对旧 ODS 的教学设计，未编译验证，不是新版上游的修复。先限定一个容易独立证明的子集，再考虑扩展。第一层检查归约内部：

```cpp
static bool invariantReduce(triton::ReduceOp op) {
  if (op.getSrcs().size() != 1 || op->getNumResults() != 1 ||
      op.getAxis() != 0)
    return false;
  auto ty = dyn_cast<RankedTensorType>(op->getOperand(0).getType());
  if (!ty || ty.getRank() != 1)
    return false;

  Region &region = op->getRegion(0);
  if (!llvm::hasSingleElement(region))
    return false;
  Block &block = region.front();
  if (block.getNumArguments() != 2 ||
      !llvm::hasSingleElement(block.without_terminator()))
    return false;

  Operation *body = &block.front();
  Operation *ret = block.getTerminator();
  if (body->getNumOperands() != 2 || body->getNumResults() != 1 ||
      !isa<triton::ReduceReturnOp>(ret) || ret->getNumOperands() != 1 ||
      ret->getOperand(0) != body->getResult(0))
    return false;

  Value a = block.getArgument(0), b = block.getArgument(1);
  Value x = body->getOperand(0), y = body->getOperand(1);
  if (!((x == a && y == b) || (x == b && y == a)))
    return false;

  if (auto add = dyn_cast<arith::AddIOp>(body))
    return add.getOverflowFlags() == arith::IntegerOverflowFlags::none;
  if (auto mul = dyn_cast<arith::MulIOp>(body))
    return mul.getOverflowFlags() == arith::IntegerOverflowFlags::none;
  return isa<arith::MaxSIOp, arith::MaxUIOp, arith::MinSIOp,
             arith::MinUIOp, arith::AndIOp, arith::OrIOp,
             arith::XOrIOp>(body);
}
```

`dyn_cast` 同时做类型检查和转换，失败时得到空句柄。`hasSingleElement` 要求恰好一个元素，`without_terminator()` 把块末的返回操作排除。为什么还要比对 SSA 值？把原例改成 `arith.addi %a, %a`，操作名没变，却把一个参数用两次。再试试算完 `%a + %b` 但直接返回 `%a`，这就需要检查返回边。最后排除带溢出承诺的加乘，因为换一种合并顺序可能令原本不溢出的中间步骤溢出，不能再直接套用模运算证明。

第二层把判断从用户细化到使用点。`OpOperand` 表示操作的一个输入槽，`getOwner()` 取操作，`getOperandNumber()` 取从 0 开始的槽号：

```cpp
static bool invariantUse(OpOperand &use) {
  Operation *user = use.getOwner();
  if (auto r = dyn_cast<triton::ReduceOp>(user))
    return invariantReduce(r);
  if (auto h = dyn_cast<triton::HistogramOp>(user))
    return use.getOperandNumber() == 0 && !h.getMask();
  return false;
}

// 在 matchAndRewrite 内替换原来的匹配条件，保留原地修改。
Value v = op.getResult();
if (op.getAllowReorder() || op.getType().getRank() != 1 ||
    v.use_empty() || !llvm::all_of(v.getUses(), invariantUse))
  return failure();
rewriter.modifyOpInPlace(op, [&] { op.setAllowReorder(true); });
return success();
```

这版宁可漏掉全真掩码，也不猜它恒为真。测试时在 B5 原有四个相关用例之外，加上单独整数求和、已有属性、带掩码统计和多输入归约。前两个应各出现一次关键字，后两个都不应新增。多输入例要逐条检查两边的 reshape，别只看结果类型。

### 多个方言要共用这套判断怎么办？

方言（Dialect）是一组相关操作和类型，例如 `tt`、`arith`。如果每增加一个方言都要改 Combine 的类型列表，可以让操作自己回答。下面是自定义接口的 TableGen 草图：

```tablegen
def PermutationInvariantOpInterface
    : OpInterface<"PermutationInvariantOpInterface"> {
  let methods = [
    InterfaceMethod<
      "Can this operand alone be arbitrarily permuted?",
      "bool", "isPermutationInvariant", (ins "unsigned":$operandIndex)
    >
  ];
}
```

约定返回 `true` 必须保证其他槽不动时所有可观察行为不变。Histogram 实现检查 `index == 0 && !getMask()`，Reduce 实现调用上面的区域检查。生成接口并为操作注册实现后，调用方只依赖这一份契约：

```cpp
auto iface = dyn_cast<PermutationInvariantOpInterface>(use.getOwner());
return iface && iface.isPermutationInvariant(use.getOperandNumber());
```

没有接口就拒绝。无法改第三方方言定义时，可以用 MLIR 的 `ExternalModel` 在外部实现接口并通过方言注册表挂接。这个布尔查询只表达「单独置换也安全」，不能拿两个独立的 `true` 或两份布局提示代替「要求同步置换」的关系描述。

### 直接用户不满足，整条链却满足

把 `i8` 有符号整数扩展到 `i32`（`arith.extsi` 保留数值并扩宽位数），再取绝对值，最后做全局整数求和。先扩宽还避免了 `-128` 的绝对值无法用有符号 `i8` 表示的问题。

```text
输入                 -3   1  -2   4
扩宽、取绝对值        3   1   2   4   → 和为 10
置换后输入           -2  -3   4   1
扩宽、取绝对值        2   3   4   1   → 和为 10
```

绝对值向量不同，所以不能在 `abs` 停下。若 `g` 等变、`s` 不变，就能一步步消去置换：`s(g(PX)) = s(Pg(X)) = s(g(X))`。这就是把一个局部查询扩展为数据流分析的理由：沿着定义到使用点的边，跟踪顺序差异还能不能被观察到。

```mermaid
flowchart TD
  V["逐个检查当前值的使用点"] --> K{"当前槽的性质？"}
  K -->|不变| OK["这条路径通过"]
  K -->|等变| P{"输入相容？"}
  K -->|未知或敏感| NO["拒绝放宽"]
  P -->|否| NO
  P -->|是| D["递归检查结果的使用点"]
  D -->|有一条失败| NO
  D -->|全部通过| OK
  OK --> ALL{"全部通过？"}
  ALL -->|是| YES["这次置换不可观察"]
  ALL -->|否| NO
```

如果再把绝对值向量直接返回，新增路径立刻推翻结论。真正跨控制流实现时，还要处理循环、多个结果、分支汇合，以及同一个值在不同置换假设下的缓存。遇到未知路径就保守拒绝，不能把「已经访问」当成「已经证明」。

## 上游删了规则，布局转换还消得掉吗？

现在回到四线程例子里那个隐藏的假设。上游没有要求优化器在 TTIR 阶段认出所有安全用户，而是在带线程布局的 TritonGPU IR（常写作 TTGIR）上验证另一条路：**固定逻辑下标，让下标到硬件的映射适应现有数据。**

在 Triton 源码目录运行下面的 Bash 命令。`OPT` 指向已构建的工具，`FC` 指向 LLVM 的 FileCheck：

```bash
set -e -o pipefail
OPT=debug/bin/triton-opt
FC=/path/to/llvm/bin/FileCheck
testfile=test/TritonGPU/combine.mlir
out=$(mktemp)
"$OPT" "$testfile" -split-input-file -allow-unregistered-dialect \
  -tritongpu-remove-layout-conversions -cse > "$out"
"$FC" "$testfile" < "$out"
grep -A7 'func @reshape_masked_histogram' "$out"
```

`-split-input-file` 把测试文件按分隔标记拆开处理，`-allow-unregistered-dialect` 允许测试含未注册方言。真正跑的变换是消除布局转换和公共子表达式消除（CSE，复用重复计算），**没有 `--triton-combine`**。本机这一整份文件的 FileCheck 通过，覆盖单输入归约、多输入归约、普通和带掩码直方图。不要把这里的上游 GPU 测试与实验仓库的 B5 混为一谈。

先在 `@reshape_masked_histogram` 的输入中找 `ttg.convert_layout`。它保留逻辑张量，改变元素分布。原来有三处：

```graphviz
digraph layouts {
  graph [nodesep=0.55];
  node [shape=box, width=2.3, margin="0.25,0.1"];
  x [label="load 数据"];
  m [label="load 掩码"];
  cx [label="转换 1：改成行优先"];
  cm [label="转换 2：改成行优先"];
  rx [label="保序摊平数据"];
  rm [label="保序摊平掩码"];
  h [label="histogram"];
  out [label="转换 3：改成桶布局"];
  x -> cx -> rx -> h;
  m -> cm -> rm -> h;
  h -> out;
}
```

这是实际输出的函数体：

```mlir
%0 = tt.load %arg0 : tensor<32x8x!tt.ptr<i32>, #blocked>
%1 = tt.load %arg1 : tensor<32x8x!tt.ptr<i1>, #blocked>
%2 = tt.reshape %0 : tensor<32x8xi32, #blocked> -> tensor<256xi32, #linear>
%3 = tt.reshape %1 : tensor<32x8xi1, #blocked> -> tensor<256xi1, #linear>
%4 = tt.histogram %2, %3 : tensor<256xi32, #linear> -> tensor<16xi32, #blocked1>
tt.return %4 : tensor<16xi32, #blocked1>
```

两条 `load` 后面直接跟两条 `reshape`，统计结果直接返回。三个转换都不在了。两条摊平操作还在，数据是 `i32`，掩码是 `i1`，二者都用了 `#linear`。究竟什么样的布局能同时做到这些？往函数上面翻，找到别名定义：

```mlir
#blocked = #ttg.blocked<{sizePerThread = [1, 1], threadsPerWarp = [32, 1], warpsPerCTA = [1, 4], order = [0, 1]}>
#linear = #ttg.linear<{register = [[4]], lane = [[8], [16], [32], [64], [128]], warp = [[1], [2]], block = []}>
```

### 手算一次 `#linear`，找到第 13 号元素

这里一个线程块（CTA）有 4 个 warp，每个 warp 有 32 个线程。线程在 warp 内的编号叫 lane。共 128 个线程，处理 256 个位置，每个线程有两个元素槽。`register` 在这里指线程内的逻辑槽号，不是最终机器指令里的寄存器名字。

`#linear` 里的每个小列表告诉我们：硬件坐标的某一位从 0 变 1，对逻辑下标贡献哪一位。一般按位异或组合；本例的贡献位互不重叠，所以直接相加即可：

| 硬件坐标       | 可取值  | 对一维下标的贡献                                  |
| -------------- | ------- | ------------------------------------------------- |
| `register = r` | 0、1    | `4*r`                                             |
| `lane = l`     | 0 到 31 | 五个二进制位分别贡献 8、16、32、64、128，即 `8*l` |
| `warp = w`     | 0 到 3  | 两位分别贡献 1、2，即 `w`                         |

合起来，`k = 8*l + 4*r + w`。想找 `k = 13`，拆成 `8 + 4 + 1`，所以在 warp 1、lane 1、槽 1。再从原矩阵反算：每行 8 列，第 13 号元素应是第 1 行第 5 列（从 0 开始）。源布局中 32 个 lane 覆盖 32 行，4 个 warp 覆盖相邻四列，第二个槽再跨 4 列，正好是 `行 = l = 1`、`列 = w + 4*r = 5`。

再看同一线程的另一个槽：`8 + 0 + 1 = 9`。**线程拿的是位置 9 和 13，逻辑向量却仍按 0、1、2、3……编号。** 掩码的第 13 位也随同样的映射找到第 13 个数据。现在可以回答开头的问题了：线程不必持有两个连续位置，保序也就不必先凑出行优先的物理分布。

可以用这段 Python 穷举整个映射，不用 GPU：

```python
seen = set()
for w in range(4):
    for lane in range(32):
        for r in range(2):
            row, col = lane, w + 4*r
            k = 8*lane + 4*r + w
            assert k == 8*row + col
            seen.add(k)
assert seen == set(range(256))
print(len(seen))  # 256
```

这里证明的是这份布局的下标对应关系，实测的是中间代码里三条显式转换消失。直方图本身仍然需要协作统计，不能据此宣称整个内核零通信，或给出没有测过的加速比。

## 把这个问题带到别的硬件上

假设一块神经网络加速器的片上存储分成四个可并行访问的存储体（bank），分别放着 `(0,4)`、`(1,5)`、`(2,6)`、`(3,7)`。如果后面只做全局整数求和，可以证明顺序不影响结果。若还要读取掩码，先问地址生成器能否让数据和掩码按相同的逻辑下标取出，再考虑是否真需要额外的直接内存搬运（DMA）、临时缓冲区和同步。

下次在编译器里看到一条昂贵的重排，可以先在纸上写出 `逻辑位置 → 硬件位置`。这次历史上的两种方案改的是等号两边不同的东西：旧 Pattern 试图证明逻辑位置可以变；新版测试展示了逻辑位置不变时，硬件映射仍然可以选。用一个掩码位、一个原始索引，或者像上面那样追踪第 13 号元素，就能检查自己的方案究竟保住了什么。
