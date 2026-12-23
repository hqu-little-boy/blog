---
author: hqu-little-boy
pubDatetime: 2026-12-23T14:02:00Z
title: 从四次提交复现 Triton CombineAddPtr：为什么先加两个偏移量，地址会差 16 GiB？
featured: false
draft: false
tags:
  - Triton
  - MLIR
  - LLVM
  - C++
  - AI编译器
description: 从 isa<IntegerType>(offset) 的编译错误出发，沿 SSA 找到两条 tt.addptr，读懂类型、Builder、APInt 和常量折叠。用写反的判断检验 FileCheck，再追踪指针属性该从哪里复制、何时复制、谁能看见修改。
---

我在两条指针加法之间挪了一对括号。第一次，编译器说整数加法的类型不对。第二次，类型都对了，验证器不再报错，但程序可能把向前走变成向后走。第三次，地址算对了，指针上的对齐信息却不见了。

先看这段程序。`%p` 指向一个 32 位浮点数，`%i` 和 `%j` 是以**元素**为单位的偏移。`tt.addptr` 计算指针，不读取指针指向的内存。

```mlir
tt.func @offset64(%p: !tt.ptr<f32>, %i: i64, %j: i64) -> !tt.ptr<f32> {
  %x = tt.addptr %p, %i : !tt.ptr<f32>, i64
  %y = tt.addptr %x, %j : !tt.ptr<f32>, i64
  tt.return %y : !tt.ptr<f32>
}
```

把函数体换成下面三行，最后返回的指针会变吗？如果把所有 `i64` 改成 `i32` 呢？如果两个 `i32` 恰好是常量 `10` 和 `15` 呢？

```mlir
%sum = arith.addi %i, %j : i64
%new = tt.addptr %p, %sum : !tt.ptr<f32>, i64
tt.return %new : !tt.ptr<f32>
```

两边都做了两次加法。优化的价值在于把一段整数计算从指针链中独立出来。后面如果能把 `10 + 15` 算成 `25`，就只剩一次地址计算。动态输入未必能减少机器指令，更不能单凭这两行预测 GPU 加速比。

[上一篇 ReorderBroadcast 实验](/posts/triton-reorder-broadcast-pass-lab/)把计算挪到广播之前。这一篇把加法挪到地址计算之前。两次都要问：**被挪过的那一步，做了什么隐含转换？**

## 先把四个版本和两个工具分清

编译器读写的程序形式叫中间表示（IR）。这里是 Triton 基于 MLIR 构造的 TTIR。MLIR 把相关的操作和类型组织成**方言**：`tt` 负责 Triton 操作，`arith` 负责算术。执行一轮分析或变换的编译步骤叫 **Pass**。Pass 里负责识别并改写一种局部结构的规则叫 **Pattern**，决定按什么顺序尝试规则的代码叫 **Driver**。

| 实验仓库提交 | 打开这个版本时，先做一个预测 |
| --- | --- |
| `d1b26d3` | 只匹配标量 64 位偏移。外层换掉了，内层会消失吗？ |
| `1626127` | 加入张量、常量和溢出判断。明明算出了溢出，为什么还会合并？ |
| `79f8b8f` | 修复条件并保存三个地址属性。为什么先缓存再替换？ |
| `8fd10ab` | B1 接入输出检查。旧版测试为什么可能放过前面的错误？ |

在实验仓库根目录执行下面的命令。`git show 提交:路径` 只读那个版本的文件，不用切换分支。上游源码对照固定在测试文件注明的 `b7ddcf86c0`，它与实验仓库是两份 Git 历史。

```bash
git show d1b26d3:lib/Transforms/Combine.cpp
git diff d1b26d3 1626127 -- lib/Transforms/Combine.cpp
git diff 1626127 79f8b8f -- lib/Transforms/Combine.cpp
git diff 79f8b8f 8fd10ab -- CMakeLists.txt test/combine/b1.mlir
```

第一版在 `CMakeLists.txt` 把 `lib/Transforms/Combine.cpp` 加入 `ttir-opt`，在 `tools/ttir-opt.cpp` 调用 `registerCombinePass()`。前者使代码进入可执行文件，后者通过 `PassRegistration<CombinePass>()` 注册命令行入口。`getArgument()` 返回 `lab-combine`。能解析 `tt.addptr` 只说明方言注册了，不代表工具认识这个 Pass。

```bash
# 实验仓库 8fd10ab，SDK 是含 MLIR 头文件、库和工具的开发包
export SDK=/path/to/llvm-24-b010a18d
cmake -S . -B build -G Ninja -DSDK="$SDK" -DCMAKE_BUILD_TYPE=Debug
cmake --build build -j4
f=test/combine/b1.mlir
build/ttir-opt --verify-each --lab-combine "$f"
```

只想先看答案，有上游工具时可以直接对同一个输入运行：

```bash
triton-opt --verify-each --triton-combine "$f"
```

不要把上游的 `--triton-combine` 传给实验工具。也别只看 LLVM 大版本：若生成 `Ops.h.inc` 时就报 `strict properties ... missing attribute 'arg_attrs'`，先检查 SDK 提交和 CMake 缓存。此时 C++ 规则还没开始编译。

## 第一版：一条操作里有几个类型？

把镜头拉近到第一条操作（Operation，下面简称 Op）。等号右边的 `%p`、`%i` 是输入，叫操作数（Operand）；左边的 `%x` 是输出，叫结果（Result）。百分号开头的名字引用一个值。这里使用静态单赋值形式（SSA）：每个值只有一个定义，可以被多处使用。`%x` 既是第一条的结果，也是第二条的操作数。

```mlir
%x = tt.addptr %p, %i : !tt.ptr<f32>, i64
```

不要靠冒号后类型出现的顺序猜含义。到 `include/triton/Dialect/Triton/IR/TritonOps.td` 搜索 `TT_AddPtrOp`。`.td` 是 TableGen 的输入文件，MLIR 用其中的操作定义规范（ODS）生成 C++ 访问器、构造函数和验证代码。摘出关键几行：

```tablegen
let arguments = (ins TT_PtrLike:$ptr, TT_IntLike:$offset);
let results = (outs TT_PtrLike:$result);
let assemblyFormat = "$ptr `,` $offset attr-dict `:` type($result) `,` type($offset)";
```

`ins` 和 `outs` 列输入和输出，冒号后的 `$ptr` 等是定义中的名字。`assemblyFormat` 描述打印和解析格式，反引号包住要原样出现的标点，`attr-dict` 是可选的属性字典。原来第一个类型写的是 **`type($result)`**！同一定义的 `TypesMatchWith` 约束结果和指针类型相同，所以它看起来也像在写 `%p` 的类型。

| 表达式（此处 `op` 是第一条） | 得到什么 | 再问一个问题 |
| --- | --- | --- |
| `op.getPtr()` | `%p` | `getType()` 得到 `!tt.ptr<f32>` |
| `op.getOffset()` | `%i` | `getType()` 得到 `i64` |
| `op.getResult()` | `%x` | `getType()` 得到 `!tt.ptr<f32>` |
| `op.getType()` | 单结果的类型 | 不是第二个输入的类型 |
| `cast<triton::PointerType>(op.getPtr().getType()).getPointeeType()` | `f32` | 这是所指元素，不是偏移位宽 |

最后一行只适用于已知是标量指针的例子。把 `%i` 改成 `i32`，其他两种类型都不必改。`f32` 决定这里走一个元素是 4 字节；它不决定用多少位表示步数，也不决定地址宽度。

### 从一次 clangd 报错认识四套对象

```cpp
auto offset = op.getOffset();
if (mlir::isa<IntegerType>(offset)) // 故意写错
  return failure();
```

编辑器里的 C++ 语言服务 clangd 报：

```text
static assertion failed due to requirement
'std::is_convertible<mlir::IntegerType, mlir::Value>::value':
casting from a non-convertible type
```

`auto` 让编译器推导 C++ 类型，没有把 `%i` 变成 C++ 整数。`isa<T>(x)` 在 `x` 所属的对象体系内问“是不是 T”。把 `IntegerType` 拿去问一个 `Value`，这个问题在编译 C++ 时就不成立，根本没有机会返回 `false`。

```mermaid
flowchart TD
  A["AddPtrOp"] -->|getOffset| B["Value · %i"]
  B -->|getType| C["Type · i64"]
  C -->|dyn_cast| D["IntegerType"]
  D -->|getWidth| E["64"]
  B -->|getDefiningOp| F["定义它的 Op，或空"]
  A -->|getDiscardableAttr| G["Attribute · 如 16 : i32"]
```

| 要问的问题 | 写法 |
| --- | --- |
| 值来自块参数还是操作结果？ | `isa<BlockArgument>(v)`、`isa<OpResult>(v)` |
| 值的数据类型是整数吗？ | `isa<IntegerType>(v.getType())` |
| 定义这个值的是哪条操作？ | `v.getDefiningOp<arith::ConstantOp>()` |
| 静态属性值是整数属性吗？ | 对非空属性用 `isa<IntegerAttr>(attr)` |

函数的形参是入口基本块的参数。基本块是一段按顺序执行的操作，块参数没有定义它的 Op。`%c = arith.constant 16 : i32` 则同时出现四种对象：整条常量操作、结果 `%c`、结果类型 `i32`、描述常量内容的属性 `16 : i32`。

改成 `.getType()` 只修好了编译错误。若要求**两个都是**整数，拒绝条件是“至少一个不是”，而不是“至少一个是”。第一版进一步要求 64 位：

```cpp
if (!offset.getType().isInteger(64) ||
    !addOffset.getType().isInteger(64))
  return failure();
```

如果入口是通用的 `Operation *raw`，先做 `auto op = dyn_cast<triton::AddPtrOp>(raw);`，检查 `if (!op) return failure();`，再用具名接口。只有已经确认操作种类和参数位置时，`raw->getOperand(1)` 才能读作偏移。`dyn_cast` 不匹配时返回空句柄；`cast` 则要求调用者已经有证明，不能用它试探输入。

### 一次查清类型类别、具体类型和参数

`IntegerType` 是 C++ 类，`i32` 和 `i64` 是这个类表示的两个具体类型，位宽是参数。`FloatType` 则涵盖多种浮点格式。`ShapedType` 是暴露形状查询能力的公共接口。下面是按用途整理的索引，不是 C++ 继承树。方言还能扩展类型，所以没有一份封闭的全集。

| 要识别的对象 | C++ 入口 | 例子与继续查询的方法 |
| --- | --- | --- |
| 整数 | `IntegerType` | `i1`、`i5`、`i13`、`i128`；`getWidth()`、`isSignless()` |
| 浮点 | `FloatType` | `f16`、`bf16`、`f32`、`f64`、`f8E5M2`；`getWidth()` |
| 索引 | `IndexType` | `index`；`isIndex()`，常用于循环下标和形状 |
| 复数 | `ComplexType` | `complex<f32>`；`getElementType()` 取实部和虚部共用的类型 |
| 张量 | `TensorType` | `RankedTensorType` 或 `UnrankedTensorType` |
| 向量 | `VectorType` | `vector<4xf32>`、可伸缩的 `vector<[4]xf32>`；`isScalable()` |
| 内存引用 | `BaseMemRefType` | `MemRefType` 或 `UnrankedMemRefType`；查看布局、内存空间 |
| 函数签名 | `FunctionType` | `(i32, f32) -> i64`；`getInputs()`、`getResults()` |
| 组合、占位、未知类型 | `TupleType`、`NoneType`、`OpaqueType` | 一个 `tuple<i32, f32>` 结果不同于两个结果；`none` 不等于零个结果；允许未知方言时可保留不透明类型 |
| 方言定义的类型 | `triton::PointerType`、`triton::TensorDescType` | `!tt.ptr<f32>`、`!tt.tensordesc<64x128xf16>`；别把后者当指针张量 |

`isInteger(32)` 只问是不是 32 位整数。要精确匹配 `i32`，还有一个参数不能漏：符号约定。

| 对 `ty` 的判断 | `i32` | `si32` | `ui32` | `index` |
| --- | --- | --- | --- | --- |
| `isInteger(32)` | 是 | 是 | 是 | 否 |
| `isSignlessInteger(32)` | 是 | 否 | 否 | 否 |
| `isSignedInteger(32)` | 否 | 是 | 否 | 否 |
| `isUnsignedInteger(32)` | 否 | 否 | 是 | 否 |
| `isIntOrIndex()` | 是 | 是 | 是 | 是 |

**Signless 是类型没指定解释方式，不是 unsigned。** 同一组 `i32` 位可以交给 `arith.divsi` 做有符号除法，也可以交给 `arith.divui` 做无符号除法。全 1 的 32 位分别解释为 `-1` 和 `4294967295`。后面检查偏移时用哪种解释，得看它怎样进入地址计算。

`index` 的机器表示取决于目标和降低配置。降低（lowering）是把较抽象的操作和类型逐步翻译为更接近目标机器的形式。哪怕最终也是 64 位，`index` 仍不是 `i64`，需要时显式写 `%k = arith.index_cast %i : index to i64`。

```cpp
// 查询类别后再读参数；也可以 switch (it.getWidth()) 分派不同位宽。
if (auto it = dyn_cast<IntegerType>(ty))
  llvm::errs() << it.getWidth() << " signless=" << it.isSignless() << '\n';
if (isa<IntegerType, FloatType>(ty))
  llvm::errs() << ty.getIntOrFloatBitWidth() << '\n';

// 反方向：用 Builder 构造类型，不会因此插入计算指令。
auto i5 = rewriter.getIntegerType(5);
auto i64 = rewriter.getI64Type();
auto u32 = IntegerType::get(rewriter.getContext(), 32, IntegerType::Unsigned);
auto f32 = rewriter.getF32Type();
auto tile = RankedTensorType::get({ShapedType::kDynamic, 8}, f32);
auto sig = FunctionType::get(rewriter.getContext(), {tile, i64}, {f32});
```

`f16`、`bf16` 和 `i16` 的位宽都是 16。若后端只接受前两种，用 `ty.isF16() || ty.isBF16()`，不能只看 16。类似地，能创建 `i5` 不表示目标有 5 位加法指令，后端还要决定扩展或打包方式。

### `tensor<128x!tt.ptr<f32>>` 要拆几次？

张量（Tensor）把多个元素组成一个值。形状（Shape）列出每个维度的长度，秩（Rank）是维度的数量。`tensor<4x8xf32>` 同时满足 `isa<ShapedType>`、`isa<TensorType>` 和 `isa<RankedTensorType>`，却不满足 `isa<FloatType>`。浮点数藏在里面。

```graphviz
digraph Layers {
  node [shape=box,style=rounded,margin="0.42,0.14"];
  t [label="tensor<128x!tt.ptr<f32>>",width=3.6];
  s [label="getShape()\n[128]"]; p [label="getElementType()\n!tt.ptr<f32>"];
  f [label="getPointeeType()\nf32"]; a [label="getAddressSpace()\n地址空间"];
  t -> s; t -> p; p -> f; p -> a;
}
```

```cpp
Type outer = op.getPtr().getType();
Type item = getElementTypeOrSelf(outer);
auto ptr = dyn_cast<triton::PointerType>(item);
if (!ptr) return failure();
Type pointee = ptr.getPointeeType();
```

`getElementTypeOrSelf` 在 `mlir/IR/TypeUtilities.h` 中声明。这里它剥掉一层带形状的外壳，标量原样返回。它不会解引用指针，更不会替你从内存取值。对 `tensor<8xi64>` 直接调用 `isInteger(64)` 得到假，剥一层才得到 `i64`。这就是第一版漏掉张量的原因。

| 类型 | `hasRank()` | `getRank()` | `hasStaticShape()` |
| --- | --- | --- | --- |
| `tensor<f32>` | 真 | 0 | 真 |
| `tensor<4x8xf32>` | 真 | 2 | 真 |
| `tensor<?x8xf32>` | 真 | 2 | 假 |
| `tensor<?x?xf32>` | 真 | 2 | 假 |
| `tensor<*xf32>` | 假 | 不可调用 | 假 |

`?` 缺的是某一维的大小，`*` 缺的是维数。先问 `hasRank()` 再取 `getShape()`；先确认有第 1 维再取 `getDimSize(1)`；静态张量才能直接用 `getNumElements()` 算总数。`4×8` 得到 32 个元素，不是 32 字节。带布局的张量还可以用 `getEncoding()` 取编码，即方言附加的布局等信息。完整类型比较不会忽略它。

同样有形状，`tensor<4x8xf32>` 表示值，`vector<4x8xf32>` 常用于一条指令处理多个元素的向量计算，但不保证占一个寄存器。`memref<4x8xf32, strided<[8, 1]>, 3>` 引用内存：沿两轴走一步分别跨 8、1 个元素，空间编号 3 的含义由目标规定。`arith.addf` 产生新值，`memref.store` 改变存储内容。把张量计算落实到缓冲区读写的过程叫缓冲化（Bufferization）。不能因为三者都能问形状，就把它们当成 `tt.addptr` 都接受的类型。

### 在自己的 Pattern 里打印一次

把这个辅助函数放在 `Combine.cpp` 的匿名命名空间里，在 `matchAndRewrite` 开头调用 `dumpOperands(op.getOperation());`。`llvm::enumerate` 配合 C++17 结构化绑定同时拿到原下标和值。调试写 `errs()`，把标准输出留给后面的 IR 检查。

```cpp
static void dumpOperands(Operation *raw) {
  for (auto [n, v] : llvm::enumerate(raw->getOperands())) {
    Type ty = v.getType();
    llvm::errs() << "operand " << n << ": " << ty;
    if (auto s = dyn_cast<ShapedType>(ty)) {
      if (s.hasRank()) llvm::errs() << " rank=" << s.getRank();
      llvm::errs() << " element=" << s.getElementType();
    }
    Type elem = getElementTypeOrSelf(ty);
    if (auto i = dyn_cast<IntegerType>(elem))
      llvm::errs() << " bits=" << i.getWidth();
    else if (auto p = dyn_cast<triton::PointerType>(elem))
      llvm::errs() << " pointee=" << p.getPointeeType();
    llvm::errs() << '\n';
  }
}
```

对标量和张量各调用一次，预期分别看到：

```text
operand 0: !tt.ptr<f32> pointee=f32
operand 1: i64 bits=64

operand 0: tensor<8x!tt.ptr<f32>> rank=1 element=!tt.ptr<f32> pointee=f32
operand 1: tensor<8xi32> rank=1 element=i32 bits=32
```

## 从 `%y` 逆着箭头找 `%p`

```graphviz
digraph Rewrite {
  graph [nodesep=0.32,ranksep=0.45];
  node [shape=box,style=rounded,margin="0.34,0.12"];
  subgraph cluster_old {
    label="原来";
    p [label="%p"]; i [label="%i"]; j [label="%j"];
    x [label="%x = tt.addptr"]; y [label="%y = tt.addptr"]; r [label="tt.return"];
    p -> x; i -> x; x -> y; j -> y; y -> r;
  }
  subgraph cluster_new {
    label="合并后";
    q [label="%p"]; a [label="%i"]; b [label="%j"];
    s [label="%sum = arith.addi"]; n [label="%new = tt.addptr"]; ret [label="tt.return"];
    a -> s; b -> s; q -> n; s -> n; n -> ret;
  }
}
```

箭头从定义指向使用者。匹配却从左图的 `%y` **逆着**指针输入走。下面是第一版去掉注释后的主体：

```cpp
struct CombineAddPtr : OpRewritePattern<triton::AddPtrOp> {
  using OpRewritePattern::OpRewritePattern;

  LogicalResult matchAndRewrite(triton::AddPtrOp op,
                                PatternRewriter &rewriter) const override {
    auto src = op.getPtr();
    auto add = src.getDefiningOp<triton::AddPtrOp>();
    if (!add) return failure();
    auto offset = op.getOffset();
    auto addOffset = add.getOffset();
    if (!offset.getType().isInteger(64) || !addOffset.getType().isInteger(64))
      return failure();
    auto newOffset = rewriter.create<arith::AddIOp>(op.getLoc(), addOffset, offset);
    rewriter.replaceOpWithNewOp<triton::AddPtrOp>(
        op, op.getType(), add.getPtr(), newOffset.getResult());
    return success();
  }
};
```

`OpRewritePattern<...>` 限定根操作是 `tt.addptr`，所以参数已经有具体类型。`using` 继承基类构造函数；`const` 限制修改规则对象自身，不禁止通过 `rewriter` 修改程序；`override` 让 C++ 检查签名确实覆盖基类虚函数。`LogicalResult` 表达本次匹配成功或失败。

| 根 `op` | `src` | `add` | `add.getPtr()` | `addOffset` | `offset` |
| --- | --- | --- | --- | --- | --- |
| 产生 `%x` 的操作 | `%p` | 空，块参数 | 不可访问 | — | 尚未执行到 |
| 产生 `%y` 的操作 | `%x` | 产生 `%x` 的操作 | `%p` | `%i` | `%j` |

把两行之间插进一条无关计算，第二行照样能找到第一行。反过来，两条指针加法即便相邻，只要都从 `%p` 出发，第二行就找不到第一行。所谓“连续”说的是依赖，不是行号。

### `replaceOpWithNewOp` 后面的参数谁说了算？

`PatternRewriter` 是规则修改 IR 的入口。先读 `mlir/IR/PatternMatch.h` 里的签名：

```cpp
template <typename OpTy, typename... Args>
OpTy replaceOpWithNewOp(Operation *op, Args &&...args);
```

`OpTy` 是要创建的类。`Args...` 是可变模板参数包，`Args &&...` 在这里是转发引用；实现把这组参数逐个转交给新操作的构造器（Builder）。**旧 `op` 在参数包之外**。把本例展开成两步，就看得见实际传给 Builder 的信息：

```cpp
auto fresh = rewriter.create<triton::AddPtrOp>(
    op.getLoc(), op.getType(), add.getPtr(), newOffset.getResult());
rewriter.replaceOp(op, fresh->getResults());
```

`getLoc()` 是源位置，组合接口从旧操作取得它。`op.getType()` 是新指针结果的类型。`newOffset` 是整条 `arith::AddIOp`，`newOffset.getResult()` 才是它产生的 `%sum`。单结果包装类有时允许隐式转成值，但显式写出来便于看清数据流。不要用 C++ 的 `addOffset + offset`：编译器持有的是两个值的句柄，不知道程序运行时传来的整数。

为什么 `arith::AddIOp` 在位置后只传两个值，`AddPtrOp` 却多传一个类型？到生成文件查，不要凭“数学上能推出来”猜 C++ 重载：

```bash
inc=build/include/triton/Dialect/Triton/IR/Ops.h.inc
rg -A110 'class AddPtrOp :' "$inc" | rg 'static void build'
rg -A150 'class AddIOp :' "$SDK/include/mlir/Dialect/Arith/IR/ArithOps.h.inc" | rg 'static void build'
```

以对照用的上游生成文件为例，省去命名空间后有这一条：

```cpp
static void build(OpBuilder &builder, OperationState &state,
                  Type result, Value ptr, Value offset);
```

前两个参数由框架提供，`OperationState` 暂存待构造操作的信息。剩下三个正对应 `op.getType()`、`add.getPtr()`、`newOffset.getResult()`。`arith.addi` 另有可从输入推导结果类型的构造路径。区分两个问题：文本里可以省略什么，由打印解析格式决定；C++ 里可以省略什么，由可用的构造重载决定。

### 删除的是哪一个？

`replaceOpWithNewOp` 创建新操作，把旧结果的所有使用改接到新结果，擦除旧根，返回新操作。这里新旧结果都必须是一个 `!tt.ptr<f32>`。直接拿 `%sum : i64` 替换 `%y` 会让 `tt.return` 收到整数。数量和类型都匹配也只是结构条件，框架不会帮我们证明地址相等。

| API | 这一步做完还剩什么？ |
| --- | --- |
| `create` | 新旧都在，旧使用关系不变 |
| `replaceAllUsesWith` | 使用关系改接，旧定义仍在 |
| `replaceOp` | 用已有结果改接，旧根被擦除 |
| `replaceOpWithNewOp` | 先创建，再完成上一行 |
| `eraseOp` | 删除操作，调用者要保证结果没有遗留使用且删除合法 |
| `modifyOpInPlace` | 保留操作身份，在通知范围内修改 |

第一版的 Pass 这样调度：

```cpp
RewritePatternSet patterns(ctx);
triton::AddPtrOp::getCanonicalizationPatterns(patterns, ctx);
patterns.add<CombineAddPtr>(ctx);
walkAndApplyPatterns(getOperation(), std::move(patterns));
```

第一行准备规则集合，第二行请操作提供规范化规则（把等价写法化成更统一的形式），第三行加入自己的规则。最后把集合交给单次遍历驱动器。调用注册接口不等于跑了完整的规范化 Pass，也不意味着自动调用所有操作的折叠函数。

替换的是 `%y`，不是 `%x`。若 `%x` 仅供 `%y` 使用，替换后它成了无用计算。删除不再使用且无可观察副作用的操作叫死代码消除（DCE）。单次遍历不会额外替你做通用 DCE。若函数返回的是 `%x, %y`，即使有 DCE 也必须保留 `%x`。试着把返回类型改成 `(!tt.ptr<f32>, !tt.ptr<f32>)`，最后写 `tt.return %x, %y : !tt.ptr<f32>, !tt.ptr<f32>`。判断优化有没有发生，要看第二个结果是否改从 `%p` 出发，不能只数 `tt.addptr`。

## 第二版：能造出加法，不代表应该造

### 第一关：能不能组成一个合法的 `arith.addi`？

调试过程中曾经得到两条诊断。下面保留关键类型，省去路径和默认标志：

```text
error: 'arith.addi' op requires the same type for all operands and results
  %y = tt.addptr %x, %j : !tt.ptr<f32>, i32
       ^
note: see current operation: %0 = "arith.addi"(%arg1, %arg2) : (i64, i32) -> i64

error: 'arith.addi' op requires the same type for all operands and results
note: see current operation: %3 = "arith.addi"(%1, %0)
      : (tensor<8xi16>, tensor<8xi32>) -> tensor<8xi16>
```

箭头为什么指着 `tt.addptr`？我们把 `op.getLoc()` 传给了新加法。**箭头指出位置，`see current operation` 展示真正出错的操作。** 双引号那行是通用打印形式，括号中列输入类型，箭头后是结果类型。从这里读，比从简写猜哪个值错了更快。

```mlir
tt.func @mixed_width(%p: !tt.ptr<f32>, %i: i64, %j: i32) -> !tt.ptr<f32> {
  %x = tt.addptr %p, %i : !tt.ptr<f32>, i64
  %y = tt.addptr %x, %j : !tt.ptr<f32>, i32
  tt.return %y : !tt.ptr<f32>
}
```

两次 `tt.addptr` 各自合法，它们之间传递的是指针。改写后 `%i` 和 `%j` 第一次成为同一条加法的输入。`SameOperandsAndResultType` 是操作声明的特征（Trait，即可复用的性质或约束），要求两个输入与输出完整同型。Builder 可以先造出不满足约束的操作，验证器（Verifier）随后才检查。没有 C++ 式的自动整数提升。

若另有证明表明需要符号扩展，可以显式写 `%j64 = arith.extsi %j : i32 to i64` 再加。B1 选择拒绝这类合并。张量那例即使 `10 + 15` 一定放得下，`tensor<8xi16>` 和 `tensor<8xi32>` 仍不能直接加。只比元素类型也不够：`tensor<8xi32>` 与 `tensor<16xi32>` 剥掉形状后都成了 `i32`。后者是类型比较的独立反例，不要求原始指针链能接受不同形状。

```cpp
if (lhs.getType() != rhs.getType()) return false;
Type elemTy = getElementTypeOrSelf(lhs.getType());
```

顺序不能反：先比较不允许丢失的信息，再抽取各自共有的元素性质。这两条诊断说明缺少有效类型保护会发生什么；**已提交的第二版在调用点还单独检查了同型**，不要把混合位宽报错误归到下面那个逻辑错误上。

### 第二关：同型的 `i32` 为什么也会错？

`@overflow32` 把输入钉在边界上：

```mlir
tt.func @overflow32(%p: !tt.ptr<f32>) -> !tt.ptr<f32> {
  %max = arith.constant 2147483647 : i32
  %one = arith.constant 1 : i32
  %x = tt.addptr %p, %max : !tt.ptr<f32>, i32
  %y = tt.addptr %x, %one : !tt.ptr<f32>, i32
  tt.return %y : !tt.ptr<f32>
}
```

先明确推导前提：用 64 位模运算计算地址，窄偏移先按有符号数扩到 64 位，元素步长为 4 字节，不另附越界或不许回绕的承诺。模运算即只保留低 64 位。这里比较地址表达式，不进行越界访存，也不把 C++ 指针加法当作无限制的整数算术。

符号扩展（`sext`）把原最高位复制到所有新增高位，保留有符号值。原程序先扩展两次再相加。新程序先做无溢出标志的 `arith.addi`，只留下低 32 位，再扩展一次。

```graphviz
digraph Width {
  node [shape=box,style=rounded,margin="0.40,0.14"];
  in [label="i32：0x7fffffff 与 1"];
  a [label="先分别扩展到 i64"];
  b [label="先做 i32 加法\n0x80000000"];
  c [label="0x0000000080000000\n+2147483648 个元素"];
  d [label="0xffffffff80000000\n−2147483648 个元素"];
  in -> a; in -> b; a -> c [label=" 相加  "]; b -> d [label=" 符号扩展  "];
}
```

相差 `2147483648 - (-2147483648) = 4294967296` 个元素。乘 4 得 `17179869184` 字节，除以 `2^30` 正是 **16 GiB**。改变的是扩展发生的位置。拿纸笔算 `i8` 的 `127 + 1` 也一样：先扩展得到 `128`，先加得到 `0x80`，扩展后是 `-128`。

一般地，要比较的是：

```text
原式：p + 4 × (sext64(a) + sext64(b))
新式：p + 4 × sext64(add_i32(a, b))
```

若有符号和能由原位宽表示，符号扩展不会改变这个和，两式相等。这是充分条件。对 `i64` 则没有窄位宽到宽位宽这道边界，`(p + 4a) + 4b` 和 `p + 4(a + b)` 在模 `2^64` 下相等。**不是 `i64` 不会溢出。** 换目标时要核对地址空间的索引宽度、偏移扩展方式、额外语义约束。实验代码硬编码了 64，没有查询目标数据布局。

### 用 `APInt` 在原位宽上做实验

`llvm::APInt` 是任意精度整数，意思是构造时可以选位宽，不是运算会无限扩宽。`APInt(5, 31)` 保存五个 1，有符号解释是 `-1`，无符号解释是 `31`。若拿宿主机 `int64_t` 做 `2147483647 + 1`，它只会告诉你放进 64 位没问题，答非所问。

```cpp
#include "llvm/ADT/APInt.h"
#include "llvm/Support/raw_ostream.h"

int main() {
  for (int a : {10, 127, -128, -10}) {
    int b = a == -128 ? -1 : (a == 127 ? 1 : 15);
    llvm::APInt x(8, a, true), y(8, b, true);
    bool so = false, uo = false;
    auto z = x.sadd_ov(y, so);
    (void)x.uadd_ov(y, uo);
    llvm::outs() << a << " + " << b << " -> " << z.getSExtValue()
                 << " signed=" << so << " unsigned=" << uo << '\n';
  }
}
```

保存为 `offset.cpp`，用同一套 SDK 的 `llvm-config` 查询头文件和链接参数：

```bash
c++ offset.cpp $("$SDK/bin/llvm-config" --cxxflags --ldflags --libs support --system-libs) -o offset
./offset
```

```text
10 + 15 -> 25 signed=0 unsigned=0
127 + 1 -> -128 signed=1 unsigned=0
-128 + -1 -> 127 signed=1 unsigned=1
-10 + 15 -> 5 signed=0 unsigned=1
```

最后一行最有用。`-10` 的 8 位图案按无符号解释为 `246`，加 `15` 超过 `255`，按有符号解释却只有 `5`。因此使用 `sadd_ov` 而不是 `uadd_ov` 的依据是地址计算里的符号扩展，不是 `i8` 自己带有符号。

`APInt sadd_ov(const APInt &rhs, bool &overflow) const` 返回截到原位宽的和，通过引用写出溢出标志。规则只关心证明，故用 `(void)` 忽略和。`ssub_ov`、`smul_ov` 等也遵循类似命名。`getSExtValue()` 在这个 8 位例子里安全，不要用它无条件装下任意宽整数。

### 怎样从运行时的 `Value` 得到编译期整数？

第二版引入的辅助函数如下，省略空行。相关声明在 `mlir/IR/Matchers.h`、`mlir/IR/TypeUtilities.h` 和 `llvm/ADT/APInt.h`。

```cpp
static bool canCombineOffsets(Value lhs, Value rhs) {
  if (lhs.getType() != rhs.getType()) return false;
  Type elemTy = getElementTypeOrSelf(lhs.getType());
  auto intTy = dyn_cast<IntegerType>(elemTy);
  if (!intTy || !intTy.isSignless()) return false;
  if (intTy.getWidth() == 64) return true;

  llvm::APInt lhsVal, rhsVal;
  if (!matchPattern(lhs, m_ConstantInt(&lhsVal)) ||
      !matchPattern(rhs, m_ConstantInt(&rhsVal)))
    return false;
  bool overflow = false;
  (void)lhsVal.sadd_ov(rhsVal, overflow);
  return !overflow;
}
```

`m_ConstantInt(&lhsVal)` 构造匹配器，传地址是让匹配器成功时把提取出的整数写回。`matchPattern` 返回是否匹配。`||` 短路意味着左边取不到常量就直接退出，后面不会读没填好的结果。这不同于只问是不是零的 `m_Zero()` 或只问是不是常量的 `m_Constant()`。

在 `Matchers.h` 找 `constant_int_value_binder`：它能从 `IntegerAttr` 取数，也能从 **Splat** 属性取出重复的那个元素。Splat 表示所有位置都填相同值，例如 `dense<10> : tensor<8xi32>`。一个 `APInt` 足以代表八个位置。`dense<[1, 2]> : tensor<2xi32>` 不是均匀常量，不能只挑第一个位置证明全部安全。`%i` 这样的函数参数更没有可直接提取的数值。匹配失败只说明这里没有证明，不能反推一定溢出。

```mermaid
flowchart TD
  A["找到内层 AddPtr"] --> B{"完整类型相同？"}
  B -->|否| F["拒绝改写"]
  B -->|是| C{"元素是 signless 整数？"}
  C -->|否| F
  C -->|是| D{"位宽等于 64？"}
  D -->|是| S["允许改写"]
  D -->|否| E{"两边都能提取常量？"}
  E -->|否| F
  E -->|是| G{"有符号加法溢出？"}
  G -->|是| F
  G -->|否| S
```

### 做一次代码审查：条件算对了，调用点呢？

先别往下读。把 `@offset64` 和 `@overflow32` 分别代入 `1626127` 的真实调用点：

```cpp
if (offset.getType() != addOffset.getType())
  return failure();
if (canCombineOffsets(offset, addOffset)) {
  return failure();
}
auto newOffset = rewriter.create<arith::AddIOp>(op.getLoc(), addOffset, offset);
```

| 输入 | 辅助函数 | 第二版接下来做什么 | 应该做什么 |
| --- | --- | --- | --- |
| 两个动态 `i64` | 真 | 退出 | 合并 |
| 两个动态 `i32` | 假 | 创建加法 | 保留 |
| `i32` 的 `10 + 15` | 真 | 退出 | 合并 |
| `i32` 的最大值加一 | 假 | 创建加法 | 保留 |
| `i64` 与 `i32` | 没调用 | 外层先退出 | 保留 |

`true` 表示可以合并，`failure()` 表示不要改写。第三版的修复只有一个字符：

```diff
-    if (canCombineOffsets(offset, addOffset)) {
+    if (!canCombineOffsets(offset, addOffset)) {
       return failure();
     }
```

现在完整类型检查有两份，可以在整理时只保留辅助函数里那份。别在第二版直接删外层判断，否则混合位宽也会被写反的逻辑放进来。所有可能 `return failure()` 的前置检查都应在第一次 `create` 之前完成：普通 Pattern 失败不会替你自动撤销刚才插入的加法。

### `dense<25>` 是谁算出来的？

第二版还有一项独立改动：把单次遍历换成贪婪重写。贪婪是指反复尝试当前可用的局部简化；驱动器用工作列表（Worklist）记录待处理操作，直到没有更多变化或触及限制。

```cpp
if (failed(applyPatternsGreedily(getOperation(), std::move(patterns))))
  signalPassFailure();
```

`failure()` 可以只是这条规则不适用；整个 Driver 没能完成，例如反复改回原形导致不收敛，才在这里通过 `signalPassFailure()` 通知 Pass 管理器。两者不能混用。

看 B1 的 `@test_combine_addptr_pattern`。输入并没有直接写 `dense<10>`：

```mlir
%off0 = arith.constant 10 : i32
%off1 = arith.constant 15 : i32
%base_ = tt.splat %base : !tt.ptr<f32> -> tensor<8x!tt.ptr<f32>>
%idx0 = tt.splat %off0 : i32 -> tensor<8xi32>
%idx1 = tt.splat %off1 : i32 -> tensor<8xi32>
%ptr0 = tt.addptr %base_, %idx0 : tensor<8x!tt.ptr<f32>>, tensor<8xi32>
%ptr1 = tt.addptr %ptr0, %idx1 : tensor<8x!tt.ptr<f32>>, tensor<8xi32>
```

`tt.splat` 是一条操作，`dense<10>` 是一个属性。它们描述的值可能相同，匹配入口却不同。到 `lib/Dialect/Triton/IR/Ops.cpp` 搜索 `SplatOp::fold`。折叠（Fold）是利用已知输入把操作化成已有值或常量属性。这里能从常量输入构造 `SplatElementsAttr`。而 `%base` 是函数参数，复制指针的那条 `tt.splat` 仍要保留。

```mermaid
flowchart TD
  A["两个常量分别经过 tt.splat"] --> B["折叠得到 dense 10 和 dense 15"]
  B --> C["匹配两个均匀常量，检查 10 + 15"]
  C --> D["创建张量 arith.addi，替换外层指针"]
  D --> E["整数加法折叠为 dense 25"]
  D --> F["清理不再使用的内层指针"]
```

这是修正条件后的逻辑依赖，不是对 Driver 访问顺序的保证。上游工具在 B1 的实际输出中，这个函数的主体是：

```mlir
%cst = arith.constant dense<25> : tensor<8xi32>
%0 = tt.splat %arg0 : !tt.ptr<f32> -> tensor<8x!tt.ptr<f32>>
%1 = tt.addptr %0, %cst : tensor<8x!tt.ptr<f32>>, tensor<8xi32>
tt.return %1 : tensor<8x!tt.ptr<f32>>
```

这也回答了为什么前面可以扔掉 `sadd_ov` 的返回值。规则负责判断能不能加，IR 里插入的是普通加法，折叠负责把它算成常量。要区分这些贡献，可以只跑 `build/ttir-opt --canonicalize "$f"` 对照；它不是同一套规则，也不能把前后输出当成每个中间步骤的日志。

## 第三版：地址算对了，为什么还要看花括号？

把两个动态 `i64` 换回去，给外层多写一对花括号。这样可以把属性传播与常量折叠分开测试。

```mlir
tt.func @keep_outer(%p: !tt.ptr<f32>, %i: i64, %j: i64) -> !tt.ptr<f32> {
  %x = tt.addptr %p, %i {tt.divisibility = 16 : i32} : !tt.ptr<f32>, i64
  %y = tt.addptr %x, %j {tt.divisibility = 4 : i32, tt.disallowed = 42 : i32} : !tt.ptr<f32>, i64
  tt.return %y : !tt.ptr<f32>
}
```

这里把标注当作输入已经保证的事实，测试的是搬运规则，不是让验证器从任意参数推导出对齐。合并后的指针该带 `16`、`4`，还是两者都不带？

取 `%p = 0x1000`，`%i = 4`，`%j = 1`。`%x = 0x1010` 能被 16 整除；`%y = 0x1014` 能被 4 整除，却不能被 16 整除。`%new = 0x1000 + 5 × 4 = 0x1014`。我们证明的是 `%new` 与 `%y` 等价，从未证明它等于 `%x`。

| 外层结果的性质 | 一维直观例子 | 不要误读成 |
| --- | --- | --- |
| `tt.divisibility`，整除性 | 标量地址 `0x1010` 满足 16 字节对齐 | 所有后续偏移都保持相同对齐 |
| `tt.contiguity`，连续性 | 元素索引 `[0,1,2,3,8,9,10,11]` 每组四个连续 | 所有八个都连续 |
| `tt.constancy`，常值性 | `[x,x,x,x,y,y,y,y]` 每组四个相同 | `x`、`y` 必须是编译期常量 |

Triton 的 AxisInfo 是按轴记录这类性质的分析，还考虑分组边界。上表用于建立直觉，不是从任意数组反推精确属性的算法。这里结果逐位置等价，形状和编码也没变，因而可以保留外层的三项信息。漏传可能使下游无法证明向量访存满足对齐要求；错传更强的对齐承诺可能使下游作出错误选择。

### 名字和值分开看，才知道 Trait 为什么帮不上忙

在第三版 `matchAndRewrite` 开头能看到一段注释掉的打印代码。把它改成下面这样，放在替换前：

```cpp
for (NamedAttribute a : op->getAttrs()) {
  StringAttr name = a.getName();
  Attribute value = a.getValue();
  llvm::errs() << name.getValue() << " = " << value
               << " integer=" << isa<IntegerAttr>(value) << '\n';
}
```

对 `@keep_outer` 的外层预期看到两项（顺序不是重点）：

```text
tt.disallowed = 42 : i32 integer=1
tt.divisibility = 4 : i32 integer=1
```

```graphviz
digraph Named {
  node [shape=box,style=rounded,margin="0.40,0.14"];
  a [label="NamedAttribute A"]; b [label="NamedAttribute B"];
  x [label="tt.divisibility"]; y [label="tt.disallowed"];
  v [label="IntegerAttr\n16 : i32"];
  a -> x [label=" 名称 "]; a -> v [label=" 值 "];
  b -> v [label=" 值 "]; b -> y [label=" 名称 "];
}
```

图中故意把两个值都换成 `16 : i32`。`NamedAttribute` 由名字 `StringAttr` 和内容 `Attribute` 配对组成。`MLIRContext` 是管理类型和属性等共享存储的上下文；在同一个上下文中，相同整数属性甚至可以共用同一份底层存储，这叫唯一化（uniquing）。**单看值不仅类别相同，连对象都可能是同一个。** 字段含义在名字里。

MLIR 还区分固有信息（Inherent，操作定义的一部分，如比较谓词）和可丢弃属性（Discardable，附加信息）。具体版本可以把固有信息放进 Properties，即操作的结构化数据字段。`getAttr`、`getAttrs` 是通用查询；只处理附加信息时用 `getDiscardableAttr`、`getDiscardableAttrs` 和 `setDiscardableAttr` 表达意图。可丢弃表示不靠它定义这条操作的核心计算，不表示可以随便编造一个值。

### 第三版的做法：先保存，再替换，再通知

保留前面的 `canCombineOffsets`，把第一版 `matchAndRewrite` 的函数体换成下面这段，即可串起完整的第三版逻辑。这里省去重复类型检查，统一用内层、外层的顺序传偏移。

```cpp
auto add = op.getPtr().getDefiningOp<triton::AddPtrOp>();
if (!add) return failure();
Value lhs = add.getOffset(), rhs = op.getOffset();
if (!canCombineOffsets(lhs, rhs)) return failure();

auto sum = rewriter.create<arith::AddIOp>(op.getLoc(), lhs, rhs);
mlir::NamedAttrList attrs;
static constexpr llvm::StringLiteral names[] = {
    "tt.divisibility", "tt.contiguity", "tt.constancy"};
for (llvm::StringRef name : names) {
  if (auto attr = op->getDiscardableAttr(name))
    attrs.push_back(rewriter.getNamedAttr(name, attr));
}

auto newOp = rewriter.replaceOpWithNewOp<triton::AddPtrOp>(
    op, op.getType(), add.getPtr(), sum.getResult());
// 从这一行起，不再访问 op 或它产生的旧结果。
if (!attrs.empty()) {
  rewriter.modifyOpInPlace(newOp, [&] {
    for (const auto &a : attrs)
      newOp->setDiscardableAttr(a.getName(), a.getValue());
  });
}
return success();
```

`if (auto attr = ...)` 同时完成查找和判空，不存在就跳过。显式列出允许迁移的名字叫白名单。若写成 `newOp->setAttrs(op->getAttrs())`，即使调整到旧操作仍存活的时候执行，也会把 B1 特意放进去的 `tt.disallowed` 一并搬走。

为什么不直接保存 `auto old = op;`？这只是再拷贝一个指向旧操作的包装对象。旧根擦除后再用它访问属性，是释放后使用。相比之下，保存 `Attribute` 只是复制指向上下文存储的轻量句柄。只要上下文仍在，旧操作被擦除不妨碍读取它。

| 替换前缓存的对象 | 旧根擦除后 |
| --- | --- |
| `Type`、`StringAttr`、`IntegerAttr`、`DenseElementsAttr`、按值保存的 `NamedAttribute` | 上下文仍存活时可继续使用 |
| 原根的 `Operation *`、原根的 `OpResult`、指向原操作数槽位的 `OpOperand &` | 不可继续访问 |
| `Value lhs` 指向的函数参数或另一条操作的结果 | 看它自己的定义是否仍在；不是由旧根拥有 |
| 借用原容器的迭代器或视图 | 不要用它替代拥有自己元素的缓存 |

最初想写 `SmallVector<pair<StringLiteral, Attribute>>`，问题出在遍历变量已经写成 `StringRef`。`StringLiteral` 表达编译期字面量，能作为不拥有字符存储的 `StringRef` 使用，普通视图却不能反向证明自己来自字面量。这里字符串来自静态数组，生命周期足够。若从临时 `std::string` 借视图，就不能这样推断了。

```cpp
// 三种缓存选一种；假定 name 和 attr 来自上面的循环。
llvm::SmallVector<std::pair<llvm::StringRef, Attribute>, 3> pairs;
pairs.emplace_back(name, attr);

llvm::SmallVector<NamedAttribute, 3> named;
named.push_back(rewriter.getNamedAttr(name, attr));

NamedAttrList list;
list.set(name, attr);
```

`SmallVector` 的 `3` 表示内联空间先容纳三个元素，不是容量上限。`emplace_back` 直接用两个参数构造一对；空的 `push_back()` 没有提供元素。`NamedAttrList` 还能按名 `get`、`set`、`erase`，用 `getDictionary(ctx)` 取得字典。白名单里名字不重复，用提交里的 `push_back` 就够；如果多个来源可能写同名字段，先决定冲突策略，不要让最后一次 `set` 悄悄替你决定。

### 已经能 `setAttr`，为什么还要 `modifyOpInPlace`？

`setDiscardableAttr` 负责改数据，`modifyOpInPlace` 负责把这次变化交给重写框架。`[&]` 是 C++ lambda 的按引用捕获，花括号中的修改在这个调用内执行。概念上展开如下：

```cpp
rewriter.startOpModification(newOp);
for (const auto &a : attrs)
  newOp->setDiscardableAttr(a.getName(), a.getValue());
rewriter.finalizeOpModification(newOp);
```

监听器（Listener）是接收插入、替换、修改等事件的对象。假设规则 B 只匹配带对齐信息的操作，第一次检查时信息还不存在。另一个规则追加了属性，驱动器如何知道值得再试一次？

```mermaid
sequenceDiagram
  participant P as 当前规则
  participant R as Rewriter
  participant L as Driver 或监听器
  P->>R: replaceOpWithNewOp
  R->>L: 插入新操作，替换旧根
  R-->>P: 返回 newOp
  P->>R: modifyOpInPlace
  Note over P,R: 一次写入已保存的属性
  R->>L: notifyOperationModified
  Note over L: 有机会更新工作列表
```

直接 `setAttr` 也可能打印出一样的结果。新操作在插入时通常就已进入工作列表，当前规则返回后再处理它，读到的已经是新值。可是插入通知不能替代之后的修改通知；其他监听器可能早已记录旧状态。工作列表对待处理项去重，也不等于一个操作终生只匹配一次。规则若每次都写回相同属性却返回成功，仍可能造成不收敛。

还有一层时间差：图里**替换发生时属性尚未恢复**。如果监听器必须在替换瞬间看见完整属性，可以在 `sum` 建好后改用下面这条路径，不要和上一段重复执行：

```cpp
auto fresh = rewriter.create<triton::AddPtrOp>(
    op.getLoc(), op.getType(), add.getPtr(), sum.getResult());
rewriter.modifyOpInPlace(fresh, [&] {
  for (llvm::StringRef name : names)
    if (auto a = op->getDiscardableAttr(name))
      fresh->setDiscardableAttr(name, a);
});
rewriter.replaceOp(op, fresh->getResults());
```

这里 `names` 和前面一样。旧根读完才替换，省去缓存。但如果要求**插入瞬间**就完整，还得选支持传属性的 Builder，或在 `OperationState` 里先 `addOperands`、`addTypes`、`addAttributes` 再 `rewriter.create(state)`，自行保证固有字段也齐全。

最后别混淆两套机制。修改通知让重写驱动器维护自己的状态；Pass 的 `AnalysisManager` 管理分析缓存。`modifyOpInPlace` 不会自动重算当前 Pass 早先取得的所有分析。若后续决策依赖已变动的分析事实，需要更新、重算或调整 Pass 边界，不能靠一条通知声称分析仍有效。

## 换一个 Pattern，还得手写三遍属性名吗？

先把“属性描述谁”变成可验证的问题。若某性质只依赖最终结果，例如 `P(y)` 表示 `y % 16 == 0`，证明 `new == y` 就能推出 `P(new)`。若它描述的是旧输入 `%x`，新输入却是 `%p`，这条推理就断了。

再算一个不同的例子：`p = 0x1010`，`i = j = 4`，每元素 4 字节。旧外层基址 `x = 0x1020` 是 32 字节对齐的，新基址 `p` 不是；结果仍然都是 `0x1030`。假设自定义方言有 `my.base_alignment` 和 `my.result_alignment`，即使它们都用 `IntegerAttr` 表示，也不能按同一条规则复制。

下面七类是审查重写时的提问方式，不是 MLIR 内置的七种标签。信息也可能存在类型或 Properties 里。

| 描述对象 | 改写时检查什么 | 典型处理 |
| --- | --- | --- |
| 结果性质 | 值、轴、布局是否仍对应？ | 同位置等价时保留，转置时按轴重排 |
| 输入性质 | 操作数还是原来的值吗？ | `i,j` 各在 `[0,128]`，和可到 256，重算范围 |
| 运算语义 | 输入顺序是否变了？ | `cmpi slt, a, b` 交换后改为 `sgt, b, a` |
| 数值约束和权限 | 新的中间量也满足吗？ | 重新证明整数不回绕、浮点重结合等条件 |
| 内存访问 | 访问次数、顺序、地址空间是否保持？ | 不能因地址相同而合并两次必须可观察的 volatile 读 |
| 调度与资源 | 端口、缓冲区、流水线绑定还适用吗？ | 融合后重新分配；张量数值相同不保证物理地址相同 |
| 调试和追踪 | 是源码位置还是唯一实例编号？ | 沿用来源位置，唯一编号按追踪协议处理 |

尤其别给新 `arith.addi` 随手加 `overflow<nsw>`。`nsw` 承诺没有有符号回绕，违反时会产生 poison，即后续语义不能再把它当普通整数的特殊值。令 `a = -1, b = INT32_MAX, c = 1`，`(a+b)+c` 两步都能表示，但改成 `a+(b+c)`，中间的 `b+c` 已经溢出。原表达式上的承诺没有自动转移。`nuw` 对应无符号回绕；浮点的 `reassoc`、`nnan`、`contract` 也要分别检查允许的变换。

### 回到上游 TableGen：白名单其实有四项

打开 [Combine.td（b7ddcf86c0）](https://github.com/triton-lang/triton/blob/b7ddcf86c0/lib/Dialect/Triton/Transforms/Combine.td)，把上面的 C++ 翻译回声明式规则：

```tablegen
def CombineAddPtrPattern : Pat<
    (TT_AddPtrOp:$src (TT_AddPtrOp $ptr, $idx0), $idx1),
    (TT_AddPtrOp:$dest $ptr, (Arith_AddIOp $idx0, $idx1, DefOverflow)),
    [(Constraint<CPred<"isAddPtrOffsetCombinable($0, $1)">> $idx0, $idx1)],
    [(CopyDiscardableAttrs $src, $dest)]>;
```

1. 第一行嵌套的 `TT_AddPtrOp` 就是 `getDefiningOp` 向上找到的那条。`$src` 绑定的是**外层结果**，不要跟实验版局部变量 `src = op.getPtr()` 混同。
2. 第二行 `$dest` 是新结果，`$ptr` 绕过了中间指针。`DefOverflow` 在同文件定义为 `none`，没有添加不回绕承诺。
3. 第三行 `CPred` 把两个索引交给 C++ 条件。到 [Combine.cpp](https://github.com/triton-lang/triton/blob/b7ddcf86c0/lib/Dialect/Triton/Transforms/Combine.cpp) 搜 `isAddPtrOffsetCombinable`。上游显式识别 `SplatOp` 并取 `getSrc()`，还处理均匀 `DenseElementsAttr`；实验版直接调用 `m_ConstantInt`，未折叠的 `tt.splat` 不一定能当场匹配。最终文本一样，不等于匹配时机一样。
4. 第四行是附加动作。`CopyDiscardableAttrs` 用 `NativeCodeCallVoid` 嵌入 C++，从结果经 `getOwner()` 找回操作，调用 `triton::filterDiscardableAttrs`。这个版本实际列的是 `tt.divisibility`、`tt.contiguity`、`tt.constancy` **以及 `tt.pointee_type`**。实验版只有前三个。B1 通过不等于第四个也覆盖了。

### Trait、Interface 和白名单各管哪一层？

Trait 能给类加静态性质；接口（Interface）让不同的类按共同约定提供行为。例如 `InferTypeOpInterface` 推导结果类型，`MemoryEffectOpInterface` 描述内存副作用，`InferIntRangeInterface` 提供整数范围推导。操作、类型、属性都可以扩展，但这些接口不会自动回答“本次变换应复制什么”。

| 场景 | 合适的抽象 | 必须提供的知识 |
| --- | --- | --- |
| 多条规则都保持相同的地址结果 | 公共名字数组和过滤函数，或 TableGen 附加动作 | 哪些名字描述该结果、适用哪些目标操作 |
| 自定义 `#demo.alignment<16>` 与 `#demo.pipeline<3>` 有独立属性类 | 自定义属性 Trait | 该类是否描述结果、调度等静态分类 |
| 同一属性随变换需要不同算法 | 属性接口或操作接口 | 轴置换、结果映射、来源操作和证明条件 |
| 保持现有 `名字 = IntegerAttr` 写法，跨方言集中处理 | 自定义方言接口 | 名字所属方言、值、源和目标、变换种类 |

例如 `arith.addi` 上附加 `tt.divisibility = 16 : i32`，操作属于 Arith，属性名的前缀是 `tt`，整数属性值属于 Builtin。按名字分派策略时要找 `tt` 的规则，而不是直接问操作或整数值属于哪个方言。给 `IntegerAttr` 加标签也区分不了图中两个同值的字段。

下面是设计草图，**不是现成的 MLIR 接口**。让调用方传入变换上下文，比单独问 `shouldCopy(attr)` 多解决一个问题：同一属性在不同重写中的含义。

```cpp
enum class RewriteKind { EquivalentResult, Transpose, Broadcast, Fusion };
enum class Action { Preserve, Transform, Recompute, Drop, Reject };
// 伪代码：map 描述旧结果和新结果，以及新轴对应哪条旧轴。
Action decide(NamedAttribute field, Operation *src, Operation *dst,
              RewriteKind kind, ResultAndAxisMap map);
```

假设逐轴连续性是 `[1,8]`。等价合并时原样保留；转置交换两轴时可按映射变成 `[8,1]`；广播把长度 1 扩成 8，新增的重复关系要重新推导。未知且明确可丢弃的信息可以放弃，必须保留的语义若无法表达，则在写入 IR **之前**拒绝变换。对当前 B1，集中维护名单已足够；出现第二种轴变换时再考虑引入行为接口。

## 第四版：让测试真的能抓住第二版

第一版加入 `test/combine/b1.mlir` 到 `b5.mlir`，共 40 个函数。B1 的 12 个函数测地址，B2 的 9 个测选择与带掩码的读取，B3 的 8 个测点积累加，B4 的 7 个测广播、乘法和归约，B5 的 4 个测形状和描述符。这里的归约是沿某个轴把多个元素合成较少的值。**放入五组输入，并不等于实现了五类优化。**

原来的 CTest（CMake 的测试运行器）对每组只做冒烟测试，即检查工具能否跑完并产出合法 IR：

```bash
build/ttir-opt --verify-each --lab-combine test/combine/b1.mlir
```

输入文件开头虽然有 `// RUN: triton-opt ... | FileCheck %s`，但这是给另一套测试运行器读取的指令。直接运行 `ttir-opt` 时它和 `// CHECK:` 都只是注释。`--verify-each` 检查各 Pass 边界上的 IR，不是每次 `create` 后立即检查，更不会替你证明前后地址等价。

第四版在 `CMakeLists.txt` 提取 `add_filecheck_test`，将 B1 接到 LLVM 的文本匹配工具 **FileCheck**。B2～B5 仍为冒烟测试。另一个改动把移动过的测试路径修到 `test/reorder-broadcast/splat-add.mlir`。在 Bash 里把 B1 展开就是：

```bash
set -o pipefail
f=test/combine/b1.mlir
build/ttir-opt --verify-each --lab-combine "$f" | "$SDK/bin/FileCheck" "$f"
ctest --test-dir build -R '^combine-b1$' --output-on-failure
```

管道左边读文件中的程序，右边从同一个文件读取期望，从标准输入读取实际 IR。`pipefail` 使左边出错时不会被右边的成功掩盖。CMake 里 `bash -c '...' bash ...` 多出来的 `bash` 占 `$0`，于是 `$1` 到 `$4` 才分别是工具、Pass 参数、输入、FileCheck。旧构建目录若只有 `combine-b1-smoke`，先重新配置，别把 `No tests were found` 当成通过。

### 逐行读第四版的断言

```mlir
// CHECK-LABEL: @offset64(
// CHECK-NOT: tt.addptr
// CHECK: %[[SUM:.*]] = arith.addi %arg1, %arg2 : i64
// CHECK-NEXT: %[[P:.*]] = tt.addptr %arg0, %[[SUM]]
// CHECK-NEXT: tt.return %[[P]]
```

- `CHECK-LABEL` 用函数名分隔匹配区域。`CHECK-NOT` 禁止在这个标签与下一次正匹配之间出现 `tt.addptr`，不是检查整份文件。
- `CHECK` 可跳过若干行。`[[SUM:.*]]` 给正则匹配到的文本命名，前面的 `%` 是字面量。后面 `%[[SUM]]` 必须引用同一结果，而不是另一个恰好同型的值。
- `CHECK-NEXT` 要求恰好下一行。两次相邻约束还确认返回的是新指针。旧版仅用普通 `CHECK`，即使前面留下一条死指针，也能一路跳过去。
- `CHECK-SAME` 要求在同一行后面继续匹配，适合属性。`CHECK-DAG` 允许一组独立匹配不按书写顺序出现，适合两个常量定义。它不会自动证明常量被正确使用。

### 三个历史版本放在同一个验证器下

我把三份 `lib/Transforms/Combine.cpp` 原样取出，分别编译，固定使用 `8fd10ab` 的 B1 输入和断言。第四次提交没改规则，不必再编译第四份。结果如下：

| 规则版本 | `--verify-each` | 第四版 FileCheck | `@overflow32` |
| --- | --- | --- | --- |
| `d1b26d3` | 通过 | 失败，第一处是 `CHECK-NOT: excluded string found in input` | 保留两次偏移 |
| `1626127` | 通过 | 失败，第一处是 `CHECK: expected string not found in input` | 折成一次负偏移 |
| `79f8b8f` | 通过 | 通过 | 保留两次偏移 |

实验边界：这里没有仓库指定的 `b010a18d` SDK。我用 Clang 23、C++20、LLVM 24 开发版 `18f9e623`，复用本机上游 Triton 构建的方言目标文件和生成头文件，入口移除无关的 ReorderBroadcast 注册并显式包含方言头文件。这是**隔离对照规则**，不是三个历史工程的原样 CMake 构建。另用已有的上游 `triton-opt --triton-combine` 跑同一输入，FileCheck 通过，输出与第三版逐字相同。用于阅读 `.td` 的固定提交与现有二进制的构建版本不要混为一谈。

第一版 `@offset64` 的实际函数体：

```mlir
%0 = tt.addptr %arg0, %arg1 : !tt.ptr<f32>, i64
%1 = arith.addi %arg1, %arg2 : i64
%2 = tt.addptr %arg0, %1 : !tt.ptr<f32>, i64
tt.return %2 : !tt.ptr<f32>
```

第一行就是第四版 `CHECK-NOT` 抓到的东西。第二版更值得停下来：下面这三行是它在 `@overflow32` 中打印出来的，验证器正常退出。

```mlir
%c-2147483648_i32 = arith.constant -2147483648 : i32
%0 = tt.addptr %arg0, %c-2147483648_i32 : !tt.ptr<f32>, i32
tt.return %0 : !tt.ptr<f32>
```

第三版同一函数恢复为：

```mlir
%c2147483647_i32 = arith.constant 2147483647 : i32
%c1_i32 = arith.constant 1 : i32
%0 = tt.addptr %arg0, %c2147483647_i32 : !tt.ptr<f32>, i32
%1 = tt.addptr %0, %c1_i32 : !tt.ptr<f32>, i32
tt.return %1 : !tt.ptr<f32>
```

如果有匹配的 SDK，可以在实验仓库用下面的 Bash 脚本对**完整历史源码**做同样的比较。每版独立目录，不覆盖正在写的文件。先保存输出再跑断言，这样第一条失败不会遮住其他函数。

```bash
set -eu -o pipefail
root=$(mktemp -d)
git show 8fd10ab:test/combine/b1.mlir > "$root/b1.mlir"
for rev in d1b26d3 1626127 79f8b8f; do
  dir="$root/$rev"
  mkdir "$dir"
  git archive "$rev" | tar -x -C "$dir"
  cmake -S "$dir" -B "$dir/build" -G Ninja -DSDK="$SDK" -DCMAKE_BUILD_TYPE=Debug
  cmake --build "$dir/build" --target ttir-opt -j4
  "$dir/build/ttir-opt" --verify-each --lab-combine "$root/b1.mlir" > "$dir/out.mlir"
  if "$SDK/bin/FileCheck" "$root/b1.mlir" < "$dir/out.mlir"; then
    printf '%s: PASS\n' "$rev"
  else
    printf '%s: FAIL，查看 %s/out.mlir\n' "$rev" "$dir"
  fi
done
```

### 再写一组不会被常量顺序蒙混过去的反例

B1 末尾的张量溢出例只用 `CHECK-DAG` 找 `127` 和 `1`。若这两个常量因其他使用者还在，单看它们存在不能证明指针链仍在。把下面内容保存成 `extra.mlir`。第一个用例同时检查属性来源和过滤，第二个覆盖负向溢出，第三个防止把所有负数一概拒绝。

```mlir
// CHECK-LABEL: @keep_outer(
// CHECK-NOT: tt.addptr
// CHECK: %[[S:.*]] = arith.addi %arg1, %arg2 : i64
// CHECK-NEXT: %[[R:.*]] = tt.addptr %arg0, %[[S]] {tt.divisibility = 4 : i32} : !tt.ptr<f32>, i64
// CHECK-NEXT: tt.return %[[R]]
tt.func @keep_outer(%p: !tt.ptr<f32>, %i: i64, %j: i64) -> !tt.ptr<f32> {
  %x = tt.addptr %p, %i {tt.divisibility = 16 : i32} : !tt.ptr<f32>, i64
  %y = tt.addptr %x, %j {tt.divisibility = 4 : i32, tt.disallowed = 42 : i32} : !tt.ptr<f32>, i64
  tt.return %y : !tt.ptr<f32>
}

// CHECK-LABEL: @underflow32(
// CHECK-DAG: %[[MIN:.*]] = arith.constant -2147483648 : i32
// CHECK-DAG: %[[NEG:.*]] = arith.constant -1 : i32
// CHECK: %[[X:.*]] = tt.addptr %arg0, %[[MIN]]
// CHECK-NEXT: %[[Y:.*]] = tt.addptr %[[X]], %[[NEG]]
// CHECK-NEXT: tt.return %[[Y]]
tt.func @underflow32(%p: !tt.ptr<f32>) -> !tt.ptr<f32> {
  %a = arith.constant -2147483648 : i32
  %b = arith.constant -1 : i32
  %x = tt.addptr %p, %a : !tt.ptr<f32>, i32
  %y = tt.addptr %x, %b : !tt.ptr<f32>, i32
  tt.return %y : !tt.ptr<f32>
}

// CHECK-LABEL: @safe_negative(
// CHECK: %[[FIVE:.*]] = arith.constant 5 : i32
// CHECK-NEXT: %[[P:.*]] = tt.addptr %arg0, %[[FIVE]]
// CHECK-NEXT: tt.return %[[P]]
tt.func @safe_negative(%p: !tt.ptr<f32>) -> !tt.ptr<f32> {
  %a = arith.constant -10 : i32
  %b = arith.constant 15 : i32
  %x = tt.addptr %p, %a : !tt.ptr<f32>, i32
  %y = tt.addptr %x, %b : !tt.ptr<f32>, i32
  tt.return %y : !tt.ptr<f32>
}
```

```bash
set -o pipefail
build/ttir-opt --verify-each --lab-combine extra.mlir | "$SDK/bin/FileCheck" extra.mlir
```

第一条断言刻意写全花括号，因而 `16`、漏属性、多出 `tt.disallowed` 都会失败。还可以删掉外层整个字典，保留内层的 `16`，把期望改成 `%[[S]] : !tt.ptr<f32>, i64`，专门抓“外层没有就退回内层”的错误实现。

## 下一步：没有常量，也能证明不溢出吗？

```mlir
%a = arith.extsi %x : i16 to i32
%b = arith.extsi %y : i16 to i32
%p1 = tt.addptr %p, %a : !tt.ptr<f32>, i32
%p2 = tt.addptr %p1, %b : !tt.ptr<f32>, i32
```

把 `%x`、`%y` 看成独立的 `i16` 参数。当前规则会拒绝：不是 `i64`，也取不到两个常量。但符号扩展保留原值，两者都落在 `[-32768,32767]`，和落在 `[-65536,65534]`，完全装得进 `i32`。**不能确定一个值是多少，仍然可以确定它不可能有多大。**

这就是整数范围分析能补上的证明。沿着 `InferIntRangeInterface` 看每条操作怎样从输入范围推导输出范围，再看 `ConstantIntRanges` 如何表示边界、`IntegerRangeAnalysis` 如何传播这些事实、`DataFlowSolver` 如何调度依赖它们的计算。扩展这条规则时，先把上面的例子做成新正例，再保留 `@offset32` 作为没有范围证明的反例。两者最后两条指令完全相同，区别只在偏移从哪里来。

回到开头三个问题：在本文的地址模型下，动态 `i64` 可以合并；任意动态 `i32` 不能一概合并；已知 `i32` 常量 `10` 和 `15` 可以。读下一条重写时，先找它改变了哪一步计算，再找源码中证明这一步安全的那行条件。最后故意把条件取反一次，看看哪条测试先响。

### 源码与文档入口

- [MLIR Builtin 类型和属性](https://mlir.llvm.org/docs/Dialects/Builtin/) · [ODS 操作定义与 Builder](https://mlir.llvm.org/docs/DefiningDialects/Operations/)
- [Arith 的整数加法及溢出标志](https://mlir.llvm.org/docs/Dialects/Arith/#arithaddi-arithaddiop) · [LLVM APInt](https://llvm.org/doxygen/classllvm_1_1APInt.html)
- [Pattern Rewriter 的修改契约和驱动器](https://mlir.llvm.org/docs/PatternRewriter/) · [MLIR Interfaces](https://mlir.llvm.org/docs/Interfaces/)
- [FileCheck 指令及匹配区间](https://llvm.org/docs/CommandGuide/FileCheck.html) · [上游 Combine 测试](https://github.com/triton-lang/triton/blob/b7ddcf86c0/test/Triton/combine.mlir)
