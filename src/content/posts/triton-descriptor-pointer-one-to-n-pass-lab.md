---
author: hqu-little-boy
pubDatetime: 2026-12-30T08:00:00Z
title: 从一个 Triton 描述符到六个 SSA 值：手写 MLIR 1:N 转换，为什么 Load 改写成功却还在？
featured: false
draft: false
tags:
  - Triton
  - MLIR
  - LLVM
  - C++
  - AI编译器
description: 从 3×5 矩阵右下角的两次有效访问出发，编译四版 Descriptor Lowering，复现 Builder 断言与改写回滚。用可运行的复数交换循环读懂 OneToNOpAdaptor，再追踪六个字段如何穿过 scf.for 和 scf.if，实测上游为何多传一位。
---

我在生成普通 `tt.load` 之后、替换旧指令之前插了一行打印。运行第二版程序，终端上同时出现了这两行：

```text
load success
%1 = tt.descriptor_load %0[%arg1, %arg2] : !tt.tensordesc<2x4xf32> -> tensor<2x4xf32>
```

第一行是我的打印。第二行是编译器最后交出来的程序。退出码是 0。再翻一遍源码，打印后紧跟着 `replaceOp` 和 `return success()`。刚刚创建的 `tt.load` 去哪了？

先留着这个问题。我们得分开验证三件事：**该读哪些位置，原来的描述符消失后信息存在哪里，以及谁有权决定一次改写能否保留。** 前两个问题决定代码怎么写，最后一个问题解释这两行为什么可以同时出现。

## 1. 先在纸上执行一次块读取

MLIR 是一套构建编译器的基础设施。编译器处理中间表示（IR），可以把它看作一门便于程序分析和改写的语言。一条操作叫 Operation，简称 Op。相近的操作、类型和属性组织成方言（Dialect），例如 `tt` 是 Triton，`arith` 负责算术，`scf` 表达循环和分支。本文的 TTIR 指使用 Triton 方言等表示的中间程序。Pass 是对程序进行一轮分析或变换的编译器组件。

下面是 `ttlr-lab/test/rewrite-tensor-descriptor-to-pointer/d1-load.mlir` 的输入。即使没写过 MLIR，也可以先读 `%d` 和 `%v` 两行。

```mlir
tt.func @tile(%base: !tt.ptr<f32>, %r: i32, %c: i32) -> tensor<2x4xf32> {
  %h = arith.constant 3 : i32
  %w = arith.constant 5 : i32
  %rs = arith.constant 8 : i64
  %cs = arith.constant 1 : i64
  %d = tt.make_tensor_descriptor %base, [%h, %w], [%rs, %cs] : <f32>, <2x4xf32>
  %v = tt.descriptor_load %d[%r, %c] : !tt.tensordesc<2x4xf32> -> tensor<2x4xf32>
  tt.return %v : tensor<2x4xf32>
}
```

`@tile` 是函数名，`%base` 是指向 32 位浮点数的指针。`%r`、`%c` 是从 0 开始数的行列起点。冒号后是类型，箭头后是结果类型。`i32`、`i64` 是 32、64 位整数；`tensor<2x4xf32>` 表示两行四列的浮点张量。张量可以先理解成多维数组的逻辑值，维数叫秩（rank），这里是 2。

`%d` 是张量描述符（Tensor Descriptor），把访问一块内存所需的描述信息组织到一起。`%v` 是一次读出的数据块（tile）。`%` 开头的名字遵循静态单赋值（SSA）：每个值只有一个定义，可以被多处使用。`%d` 对第一条操作是结果（Result），对下一条是输入操作数（Operand）。前者是生产者，后者是消费者。名字只是便于在文本里引用，换成 `%0` 并不会改变关系。

### 先把三个 shape 分开

| 问题 | 本例 | 去哪里读 |
|---|---|---|
| 整个矩阵有几行几列？ | `[3,5]` | 创建操作的 `[%h,%w]`，即 Global Shape |
| 描述符规定每次取多大？ | `[2,4]` | `!tt.tensordesc<2x4xf32>`，即 Block Shape |
| 这条 Load 交给下游什么？ | `[2,4]` | `-> tensor<2x4xf32>`，即 Result Shape |

最后两个在本例相等。支持降秩（省去维度）的读取还可能把 `[1,2,4]` 的块交成 `[2,4]` 的结果。本文实验版要求完全相等，不能把这个局部前提推广到所有 Triton 操作。

再读 `[%rs,%cs] = [8,1]`。步长（stride）回答的是沿某轴走一步，元素偏移量增加多少。行宽为 5，走到下一行的同一列却要跨 8 个元素。假设每行都分配了 8 个位置，下面的数字是相对于基址的**元素编号**，不是内存里存的浮点数。

```graphviz
digraph memory {
  graph [bgcolor="transparent", rankdir=TB, nodesep=0.62];
  node [shape=plain];
  m [label=<<TABLE BORDER="0" CELLBORDER="1" CELLSPACING="0" CELLPADDING="6">
    <TR><TD>行</TD><TD>0</TD><TD>1</TD><TD>2</TD><TD>3</TD><TD>4</TD><TD COLSPAN="3">行尾空隙</TD></TR>
    <TR><TD>0</TD><TD>0</TD><TD>1</TD><TD>2</TD><TD>3</TD><TD>4</TD><TD>5</TD><TD>6</TD><TD>7</TD></TR>
    <TR><TD>1</TD><TD>8</TD><TD>9</TD><TD>10</TD><TD>11</TD><TD>12</TD><TD>13</TD><TD>14</TD><TD>15</TD></TR>
    <TR><TD>2</TD><TD>16</TD><TD>17</TD><TD>18</TD><TD PORT="a"><B>19</B></TD><TD PORT="b"><B>20</B></TD><TD PORT="c">21</TD><TD>22</TD><TD>23</TD></TR>
  </TABLE>>];
  a [label="起点 (2,3)"]; b [label="最后一列"]; c [label="列 5 越界"];
  m:a:s -> a; m:b:s -> b; m:c:s -> c;
}
```

令 `r=2, c=3`。块内第 `i` 行、第 `j` 列的全局坐标为 `(2+i, 3+j)`。各维对地址的贡献相加，各维的合法条件则要**同时**成立。把这两件事写成标量伪代码：

```cpp
for (int i = 0; i < 2; ++i)
  for (int j = 0; j < 4; ++j) {
    int64_t row = int64_t(r) + i, col = int64_t(c) + j;
    int64_t off = row * 8 + col;
    bool ok = 0 <= row && row < 3 && 0 <= col && col < 5;
    result[i][j] = ok ? base[off] : 0.0f;
  }
```

```text
候选元素偏移                 mask（每个位置一个是否允许访问的布尔值）
19  20  21  22              1  1  0  0
27  28  29  30              0  0  0  0
```

`21 < 3*8`，仍然不能读。即使把上界改成最后一个有效元素的编号 20，也拦不住第一行的 5、6、7。更强的反例是 `(0,8)` 和 `(1,0)`：两者偏移都是 8，一个越界，一个合法。**一旦只剩线性偏移，已经无法恢复逐维边界。**

若 `base[19]=100, base[20]=200`，零填充读取应交付 `[[100,200,0,0],[0,0,0,0]]`。写入 `[[10,20,30,40],[50,60,70,80]]` 时只改 19 和 20。这里两个中文都叫“填充”的概念一定要分开：行尾空隙是内存布局的一部分，越界填充值 `other` 是读结果的一部分。返回零不需要往空隙里写零。

### 为什么明明有 base 还要 ToPointer？

`!tt.ptr<f32>` 表示一个基址，`tensor<2x4xi64>` 表示八个偏移，`tensor<2x4x!tt.ptr<f32>>` 才表示八个候选元素指针。把最后一种类型从外往里读：外面是张量，里面的元素是指针。它不要求在显存里真的分配一个指针数组。

把高级操作分解到更基础的表达方式称为降低（lowering）。`RewriteTensorDescriptorToPointer` 把整块访问降低到 `tt.load %ptrs, %mask, %other` 或 `tt.store %ptrs, %data, %mask`。仍然是并行张量计算，并没有生成上面的两层标量循环。

```mermaid
flowchart TD
  A[多维块访存] --> B{目标路径能完整表达布局和边界吗}
  B -->|能且值得保留| C[保留描述符供专用搬运指令使用]
  B -->|选择通用实现| D[逐维坐标和条件]
  D --> E[指针张量与掩码]
  E --> F[普通 Load 或 Store]
  C --> G[后端生成目标指令]
  F --> G
```

例如 NVIDIA Hopper 的 TMA（Tensor Memory Accelerator，张量内存加速器）提供专用搬运能力。另一类后端可能只有常规访存，或者有 DMA（直接内存访问）引擎却只能表达行数、连续长度和步长，不能表达部分越界写。设计后端时，可以先问：步长的单位是字节还是元素？右边不足一块时能否禁止写？能处理哪种读填充？光是能配置二维地址并不足以选定路线。

在 TTIR 层展开能复用普通访存路径，也能让后续优化看到重复的地址计算；过早展开又可能丢失专用搬运需要的结构，增加寄存器需求。下面只比较 IR 和语义，不根据指令行数推断 GPU 性能。

## 2. 复现四次提交：把退出码和输出分开记

实验文件为 `lib/Transforms/RewriteTensorDescriptorToPointer.cpp`，以下行号以 `ff5b8d9` 为准。父版本 `3c7b3d0` 只有待实现的 Pass 骨架。本文用 Clang/MLIR 23 编译实验版；对照组是本机另行构建的 Triton `triton-opt`（源码检出 `edc9cda7e3`）。Python 虚拟环境里的 Triton 报告 `3.9.0`，它的版本号不能替代这两套 C++ 构建的接口检查。系统 `mlir-opt-23` 也不会因为装了 Python 包就认识 `tt` 或实验 Pass。

从 `ttlr-lab` 根目录用 Bash 运行。用临时快照避免切换当前工作树。四版之间的实验方言和驱动源码相同，我复用了最后一版的构建产物，只替换转换文件重新编译链接；下面给出不依赖 Ninja 内部命令的复现方式。

```bash
set -eo pipefail
work=$(mktemp -d)
git archive ff5b8d9 | tar -x -C "$work"
b="$work/build"
cmake -S "$work" -B "$b" -G Ninja -DSDK=/usr/lib/llvm-23 \
  -DCMAKE_C_COMPILER=clang-23 -DCMAKE_CXX_COMPILER=clang++-23
src=lib/Transforms/RewriteTensorDescriptorToPointer.cpp
for rev in 2956bd7 314aa80 424e548 ff5b8d9; do
  git show "$rev:$src" > "$work/$src"
  cmake --build "$b" --target ttir-opt -j4
  cp "$b/ttir-opt" "$work/$rev"
done
opt="$work/ff5b8d9"
p=--lab-rewrite-tensor-descriptor-to-pointer
t="$work/test/rewrite-tensor-descriptor-to-pointer"
ulimit -c 0  # 第一版会触发断言，不留 core 文件
for rev in 2956bd7 314aa80 424e548 ff5b8d9; do
  for f in "$t"/d*.mlir; do
    out="$work/$rev-$(basename "$f")"
    rc=0
    "$work/$rev" --verify-each "$p" "$f" >"$out" 2>"$out.err" || rc=$?
    printf '%s %s exit=%d\n' "$rev" "${f##*/}" "$rc"
    if ((rc)); then head -1 "$out.err"; else grep -E 'tt\.(descriptor_|load|store)|scf.for' "$out" || :; fi
  done
done
```

`--verify-each` 在各轮 Pass 后检查 IR 是否满足操作定义的约束。此处先不做任何后续清理。D1 是读，D2 是写，D3 是循环内先读后写。

| 版本 | D1 | D2 | D3 |
|---|---|---|---|
| `2956bd7` 搭框架 | 134，Range 断言 | 0，旧 Store 仍在 | 134，同一断言 |
| `314aa80` 重写 Load | 0，旧 Load 仍在 | 0，旧 Store 仍在 | 0，循环还传描述符 |
| `424e548` 启用合法性规则 | 0，生成 `tt.load` | 1，Store 非法 | 1，Store 非法 |
| `ff5b8d9` 共用地址逻辑并实现 Store | 0，普通读 | 0，普通写 | 0，普通读写，循环传六个值 |

134 是这里的进程因断言中止时 Bash 报出的状态，不是 MLIR 定义的错误编号。关闭断言的构建不要依赖同一报错。这里也不能拿一个空的输出文件，靠“搜不到描述符”宣布通过。

## 3. 不要先写 Load：从 TableGen 推导要保留的信息

如果只看 D1，很容易从消费者倒找创建者：

```cpp
auto descTy = cast<triton::TensorDescType>(op.getDesc().getType());
auto block = descTy.getShape();
auto result = cast<RankedTensorType>(op.getResult().getType()).getShape();
if (auto make = op.getDesc().getDefiningOp<triton::MakeTensorDescOp>()) {
  auto global = make.getShape();  // 一组 SSA 值，不是 int64_t 数组
  auto strides = make.getStrides();
}
```

`cast` 假设类型已知，可能不匹配时用 `dyn_cast` 再判空。上面两个 `getShape()` 同名，但接收者不同：`descTy` 是类型，`make` 是操作。只用 `descTy` 无法分辨一个 `3×5` 和一个 `100×150` 的矩阵，它们都可以按 `2×4` 取块。

再给 `%d` 增加两个用户（使用这个值的操作），就不能在第一个 Load 处理完时把生产者随手删了：

```graphviz
digraph uses {
  graph [bgcolor="transparent"];
  node [shape=box, style=rounded, margin="0.24,0.10"];
  d [label="make → %d"]; a [label="load (r0,c0)"]; b [label="load (r1,c1)"];
  add [label="arith.addf"]; s [label="store (r2,c2)"];
  d -> a; d -> b; a -> add; b -> add; add -> s [label="数据"]; d -> s [label="描述符"];
}
```

更难的是循环。Region 是操作内部的一段程序，里面由基本块（Block）组成。块的输入叫 BlockArgument，它的值由进入这段程序的路径传入。`scf.for` 循环体的 `%desc` 就是这种参数，没有定义它的 Op，`getDefiningOp()` 返回空。分支汇合时反过来，可能找到两个候选创建者，却不知道运行时会选谁。需要改变的是整条数据流上的表示，不只是匹配一对相邻操作。

### 第一步：TypeDef 只告诉你哪些信息已经静态可用

TableGen 是 LLVM 用于描述并生成代码的工具。MLIR 用它编写 ODS（Operation Definition Specification，操作定义规范）。先在 `include/triton/Dialect/Triton/IR/TritonTypes.td` 查 `TT_TensorDescType`：

```tablegen
let parameters = (ins
  ArrayRefParameter<"int64_t">:$shape,
  "Type":$elementType,
  OptionalParameter<"Attribute">:$sharedLayout
);
```

`$` 后是字段名。`getShape()` 返回只读的维度序列，`.size()` 给出秩；`getElementType()` 给出元素类型；`getSharedLayout()` 是可选的共享内存布局信息。`description` 特别说的是 **block dimensions**。创建类型的 Builder（构造接口）还可能调整整数符号。仅靠这三项既取不到基址，也没理由机械地输出三个值。

### 第二步：查生产者，再从消费者倒推

在同目录的 `TritonOps.td` 找 `TT_MakeTensorDescOp`、`TT_DescriptorLoadOp` 和 `TT_DescriptorStoreOp`。读 `arguments` 时区分 Operand 和 Attribute（附在操作上的静态属性）；`Variadic` 表示该组操作数个数可变。创建者的 `shape` 是一组 `i32`，`strides` 是一组 `i64`，`padding` 是带默认值的属性。Load 自己带 `indices` 和可选缓存策略，Store 自己带 `src` 和 `indices`。

问每个字段一个反事实问题：拿掉它，能不能构造两份剩余信息完全一样、结果却不同的输入？

| 拿掉什么 | 反例或替代来源 | 本实验怎么处理 |
|---|---|---|
| Base | 两个同形矩阵内容不同 | 传一个全局指针 |
| Global Shape | 列 5 对宽 5 无效，对宽 6 有效 | 每轴一个 `i64` |
| Strides | `(2,3)` 在行距 5、8 时偏移是 13、19 | 每轴一个 `i64` |
| Padding | 同一越界位置可能要零，也可能要 NaN（非数） | 传一位 `i1` |
| Block Shape | 原来的描述符类型仍可在匹配时读到 | 用来生成静态范围 |
| Element Type | 指针和结果类型已经表达 | 不单独传值 |
| 起点 | 同一描述符的多次访问各有一组 | 留在消费者输入 |
| 特殊布局 | 这套普通张量构造不能保证布局语义 | 拒绝该路径，不能静默丢弃 |

所以秩为 R 时，实验版约定 `1 + R + R + 1 = 2R + 2` 个值。**这是为目标消费者设计的表示，不是 Triton 描述符的硬件内存格式。** 假如另一种缓冲区的访问由调用者保证不越界，也没有查询尺寸的用户，可能只需基址和步长；一旦新增 `dim` 查询，就得重新考虑尺寸的来源。TypeDef 不变，答案也会变。

### 第三步：把设计翻译成 TypeConverter

```cpp
class TensorDescriptorTypeConverter : public TypeConverter {
public:
  TensorDescriptorTypeConverter() {

    addConversion([](Type type) { return type; });

    addConversion([](triton::TensorDescType type,
                     SmallVectorImpl<Type> &results) -> LogicalResult {
      auto rank = type.getShape().size();
      auto elementType = type.getElementType();

      MLIRContext *ctx = type.getContext();

      auto i64Type = IntegerType::get(ctx, 64);
      auto i1Type = IntegerType::get(ctx, 1);

      auto ptrType =
          triton::PointerType::get(elementType, triton::PtrAddrSpace::Global);
      results.push_back(ptrType);    // Base
      results.append(rank, i64Type); // Global Shape
      results.append(rank, i64Type); // Strides
      results.push_back(i1Type);     // Padding
      return success();
    });
  }
};
```

`addConversion` 注册回调。`[](...) { ... }` 是不捕获外部变量的 C++ 匿名函数；`-> LogicalResult` 指定返回的是成功或失败。这里的类型规则按注册逆序尝试，所以先注册通用的恒等规则，后注册描述符专用规则。若通用规则抢先返回原类型，专用规则就没机会展开。这个顺序与改写规则的优先级是两件事。

`SmallVectorImpl<Type> &results` 是调用者提供的可追加容器接口，`append(rank, i64Type)` 相当于循环 `push_back` 共 rank 次。连续写两次是给尺寸和步长分别留位置。`MLIRContext` 管理类型等对象，`PointerType::get` 在这里创建的是**类型**，既不分配矩阵，也不产生指针值。地址空间用本版本的 `PtrAddrSpace::Global`，不能从那三个类型参数推导出一个任意地址空间。

普通 `OpConversionPattern` 可以不带转换器构造；此处要让控制流也遵循同一套展开规则，就把转换器传给各 Pattern。可以直接在 `TypeConverter tc;` 上注册，也可以像这里封装成子类。小练习：在已加载 Triton 方言的上下文里写 `SmallVector<Type> out;`，检查 `succeeded(tc.convertType(descTy, out))` 后逐项打印 `out`。二维应是 `ptr, i64, i64, i64, i64, i1`，三维应有八项。即使六项完全正确，也还没有一个实际的 `%h64`。

## 4. 暂时拿掉访存：用能运行的复数交换实验读懂 Adaptor

复数 `a + bi` 用两个浮点数就能表示。把 `complex<f32>` 拆成两个 `f32`，就是最小的一对多（1:N）类型转换。下面故意让实部和虚部每轮交换，避免把入口的值永远当作当前值。保存为 `swap.mlir`：

```mlir
func.func @swap(%a: f32, %b: f32, %n: index) -> f32 {
  %c0 = arith.constant 0 : index
  %c1 = arith.constant 1 : index
  %z = complex.create %a, %b : complex<f32>
  %out = scf.for %i = %c0 to %n step %c1
      iter_args(%arg = %z) -> (complex<f32>) {
    %x = complex.re %arg : complex<f32>
    %y = complex.im %arg : complex<f32>
    %next = complex.create %y, %x : complex<f32>
    scf.yield %next : complex<f32>
  }
  %v = complex.re %out : complex<f32>
  return %v : f32
}
```

`index` 是 MLIR 的索引类型。`scf.for` 从 0 开始，每轮加 1，不含上界 `%n`。`iter_args(%arg = %z)` 表示第一轮取 `%z`，此后取上一轮 `scf.yield` 交出的值；零轮时直接返回初值。手算 `a=10,b=20`，执行 0、1、2、3 轮应分别返回 10、20、10、20。始终回溯到 `%a` 会在奇数轮答错。

### 为什么同样写 adaptor，一处有 getReal，另一处没有？

在 `/usr/lib/llvm-23/include/mlir/Dialect/Complex/IR/ComplexOps.td` 搜索 `$real`。把两条定义的输入 `ins` 和输出 `outs` 并排写出来（`ReOp` 从 `ComplexUnaryOp` 继承输入，这里略去 fastmath 属性）：

```tablegen
// complex.create
let arguments = (ins AnyFloat:$real, AnyFloat:$imaginary);
let results = (outs Complex<AnyFloat>:$complex);
// complex.re
let arguments = (ins Complex<AnyFloat>:$complex);
let results = (outs AnyFloat:$real);
```

```graphviz
digraph names {
  graph [bgcolor="transparent"];
  node [shape=box, margin="0.43,0.10"];
  x [label="%a：输入 real"]; y [label="%b：输入 imaginary"];
  create [label="complex.create"]; z [label="%z：输出与输入 complex"];
  re [label="complex.re"]; v [label="%x：输出 real"];
  x -> create; y -> create; create -> z; z -> re; re -> v;
}
```

先用手遮住等号左边。在 `complex.create %a, %b` 上还有 `real`、`imaginary` 两个输入。在 `complex.re %arg` 上只剩 `complex` 一个输入。Adaptor 是让你按原操作的输入名称访问重映射后操作数的适配器。它还可以提供属性等接口，但**没有给当前操作的 SSA 结果生成对应的输入 getter**。`complex.re` 的 `op.getReal()` 是旧输出，`adaptor.getComplex()[0]` 才是我们选来替换它的新值。把 `%x` 改名为 `%banana` 也不会生成 `getBanana()`。

在 `mlir/Transforms/DialectConversion.h` 找带 `SourceOp` 模板参数的 `OpConversionPattern`。这里的关键别名是：

```cpp
using OneToNOpAdaptor =
    typename SourceOp::template GenericAdaptor<ArrayRef<ValueRange>>;
```

`SourceOp` 换成 `complex::CreateOp` 和 `complex::ReOp`，得到的是两个不同的类。`typename` 告诉编译器后面是依赖模板参数的类型，`template` 说明 `GenericAdaptor` 是成员模板。再翻生成的 `ComplexOps.h.inc`，搜索 `CreateOpGenericAdaptor`、`ReOpGenericAdaptor` 和 `ValueT getReal()`，看 getter 属于哪个类。方法名由 ODS 生成，容器模板决定一次取出的元素是什么，转换器不负责生成 C++ 方法。

`Value` 是 SSA 值的句柄；`ValueRange` 是一组句柄的只读视图；`ArrayRef<ValueRange>` 再包一层，按**原来的输入编号**分组。把一个 getter 简化成 `return operands[0];`，底层若是一列 Value，取到一个 Value；若是一列 ValueRange，就取到一组。`create` 的输入是 `[[a],[b]]`，结果映射是 `[[a,b]]`；`re` 的输入是 `[[a,b]]`，结果映射是 `[[a]]`。输入、输出组数彼此独立。

### 完整驱动：不需要 Triton，也不用注册命令行 Pass

把下面保存为 `pair.cpp`。`Split` 改写生产者；`Pick<Op,I>` 共用一份代码，编译时用下标 0 取实部、1 取虚部。`using Base::Base` 继承基类构造函数，因此 `ps.add` 能把同一个转换器和上下文传给三个规则。`parseSourceFile` 读入模块，最后显式 `verify` 再打印。

```cpp
#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/Complex/IR/Complex.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/SCF/IR/SCF.h"
#include "mlir/Dialect/SCF/Transforms/Patterns.h"
#include "mlir/IR/BuiltinOps.h"
#include "mlir/IR/Verifier.h"
#include "mlir/Parser/Parser.h"
#include "mlir/Transforms/DialectConversion.h"
using namespace mlir;

struct Split : OpConversionPattern<complex::CreateOp> {
  using OpConversionPattern::OpConversionPattern;
  LogicalResult matchAndRewrite(complex::CreateOp op, OneToNOpAdaptor a,
      ConversionPatternRewriter &rw) const override {
    ValueRange x = a.getReal(), y = a.getImaginary();
    if (x.size() != 1 || y.size() != 1) return failure();
    SmallVector<Value> pair{x.front(), y.front()};
    rw.replaceOpWithMultiple(op, {pair});
    return success();
  }
};

template<class Op, unsigned I>
struct Pick : OpConversionPattern<Op> {
  using Base = OpConversionPattern<Op>;
  using Base::Base;
  LogicalResult matchAndRewrite(Op op, typename Base::OneToNOpAdaptor a,
      ConversionPatternRewriter &rw) const override {
    ValueRange pair = a.getComplex();
    if (pair.size() != 2) return failure();
    llvm::errs() << op->getName() << " block="
                 << isa<BlockArgument>(op.getComplex())
                 << " count=" << pair.size() << " pick=" << I << "\n";
    rw.replaceOp(op, pair[I]);
    return success();
  }
};

int main(int argc, char **argv) {
  if (argc != 2) return 1;
  DialectRegistry registry;
  registry.insert<arith::ArithDialect, complex::ComplexDialect,
                  func::FuncDialect, scf::SCFDialect>();
  MLIRContext ctx(registry);
  auto m = parseSourceFile<ModuleOp>(argv[1], &ctx);
  if (!m) return 1;
  TypeConverter tc;
  tc.addConversion([](Type t) { return t; });
  tc.addConversion([](ComplexType t, SmallVectorImpl<Type> &out) {
    out.append(2, t.getElementType());
    return success();
  });
  ConversionTarget target(ctx);
  target.addIllegalOp<complex::CreateOp, complex::ReOp, complex::ImOp>();
  RewritePatternSet ps(&ctx);
  ps.add<Split, Pick<complex::ReOp, 0>, Pick<complex::ImOp, 1>>(tc, &ctx);
  scf::populateSCFStructuralTypeConversionsAndLegality(tc, ps, target);
  if (failed(applyPartialConversion(*m, target, std::move(ps))) ||
      failed(verify(*m))) return 1;
  m->print(llvm::outs());
}
```

使用配套的 MLIR 23 开发头文件和动态库：

```bash
L=/usr/lib/llvm-23
clang++-23 -std=c++20 pair.cpp -I"$L/include" -L"$L/lib" \
  -Wl,-rpath,"$L/lib" -lMLIR -lLLVM -o pair
./pair swap.mlir > after.mlir
mlir-opt-23 after.mlir -o /dev/null
```

标准错误中的三次访问：

```text
complex.re block=1 count=2 pick=0
complex.im block=1 count=2 pick=1
complex.re block=0 count=2 pick=0
```

`block=1` 是对旧输入做 `isa<BlockArgument>`，不是说“迭代了一次”。打印发生在**编译时**，与运行时 `%n` 的大小无关。前两次输入来自块参数，最后一次来自循环结果，三次重映射都拿到两个值。实际标准输出：

```mlir
module {
  func.func @swap(%arg0: f32, %arg1: f32, %arg2: index) -> f32 {
    %c0 = arith.constant 0 : index
    %c1 = arith.constant 1 : index
    %0:2 = scf.for %arg3 = %c0 to %arg2 step %c1 iter_args(%arg4 = %arg0, %arg5 = %arg1) -> (f32, f32) {
      scf.yield %arg5, %arg4 : f32, f32
    }
    return %0#0 : f32
  }
}
```

`%0:2` 表示该操作产生两个结果，`%0#0` 取第一个。证明交换保留下来的关键是 `scf.yield %arg5, %arg4` 的顺序，不能只搜 `complex` 消失了没有。若把 `pair` 初始化为 `{y.front(),x.front()}`，类型检查仍然看见两个 `f32`。这就是后面不能只数六个槽位的原因。

`rw.replaceOpWithMultiple(op, {pair})` 中外层花括号按旧 Result 分组，只有一个 `%z`，内层才是两个替代值。若另有第二个未拆分结果，就需要第二组单元素值。消费者 `rw.replaceOp(op, pair[I])` 的输出仍是一个标量，用普通替换即可。这份驱动只要求消除列出的三种复数操作并处理相应 SCF 结构，没有实现任意复数函数签名转换。

## 5. 回到 Triton：让一个旧结果带着六个新值去找用户

复数例子里只需把已有的 `%a,%b` 排好。描述符多了两件工作：把全局尺寸从 `i32` 做符号扩展到 `i64`，再把填充属性变成一个能沿数据流传下去的布尔值。下面是实验版第 39–72 行（略去未使用的局部变量）。

```cpp
struct RewriteMakeTensorDesc
    : public OpConversionPattern<triton::MakeTensorDescOp> {
  using OpConversionPattern::OpConversionPattern; // 继承构造函数

  LogicalResult
  matchAndRewrite(triton::MakeTensorDescOp op, OneToNOpAdaptor adaptor,
                  ConversionPatternRewriter &rewriter) const override {


    SmallVector<Value> values;

    auto base = adaptor.getBase().front();
    values.push_back(base);
    for (auto dim : adaptor.getShape()) {
      auto value = dim.front();
      auto newValue = arith::ExtSIOp::create(rewriter, op.getLoc(),
                                             rewriter.getI64Type(), value);
      values.push_back(newValue);
    }
    for (ValueRange stride : adaptor.getStrides()) {
      values.push_back(stride.front());
    }

    const auto isNaN = op.getPadding() == triton::PaddingOption::PAD_NAN;
    auto padding =
        arith::ConstantOp::create(rewriter, op.getLoc(), rewriter.getI1Type(),
                                  rewriter.getBoolAttr(isNaN));
    values.push_back(padding);

    rewriter.replaceOpWithMultiple(op, {values});
    return success();
  }
};
```

这里 `op` 用于查询原操作的语义、类型、属性和源码位置；`adaptor` 给出按当前转换规则准备的输入；`rewriter` 负责创建和替换，并通知框架。`op.getLoc()` 是源码位置，方便诊断，不是坐标。`using OpConversionPattern::OpConversionPattern` 与复数例子里的构造函数继承作用相同。

```text
make 的五个原输入分组：[[base], [h], [w], [rs], [cs]]
getBase()       → [base]
getShape()      → [[h], [w]]
getStrides()    → [[rs], [cs]]

make 的一个原结果分组：[[base, h64, w64, rs, cs, pad]]

load 的三个原输入分组：[[base, h64, w64, rs, cs, pad], [r], [c]]
getDesc()       → [base, h64, w64, rs, cs, pad]
getIndices()    → [[r], [c]]
```

`.front()` 从非空组取第一个值。Make 这里依赖普通标量和指针按原样转换的前提。`Variadic` 与 1:N 是两个独立的维度：`getIndices()` 有两组，因为原来有两个坐标；`getDesc()` 一组里有六项，因为原来一个描述符被拆成六项。`adaptor.getIndices()[0]` 因而仍是 `ValueRange`。Load 的 ODS 没有名为 `base` 的输入，拆完也不会凭空长出 `adaptor.getBase()`。

`replaceOpWithMultiple` 建立映射，不会在 IR 中真的生成一个六元组。框架随后重映射（remap）消费者的操作数。可以把它想成一张从旧值到新值序列的表，但不要依赖框架内部真用某种字典，也不要断言新值必由某个特定的 Op 直接产生。比如循环内的新值就可能是新的块参数。

### 如何看见这六个值

在 `RewriteDescriptorLoad::matchAndRewrite` 入口临时插入以下代码，重新编译，先用 D1 再用 D3。诊断写到标准错误，不要混入输出 IR。

```cpp
llvm::errs() << "old: " << op.getDesc().getType() << "\n";
for (auto [i, v] : llvm::enumerate(adaptor.getDesc()))
  llvm::errs() << i << ": " << v.getType() << "  " << v << "\n";
```

读打印时各查一次类型和来源：第 1、2 项是扩展后的尺寸还是步长？第 3、4 项是不是反过来了？如果用 LLDB（源码调试器），`2956bd7` 还改了 `llvm24-debug/mlir_lldbDataFormatters.py`：先取 canonical、unqualified 类型，注册时启用 cascade，让 `ArrayRef<T>::value_type` 一类别名也能匹配格式化器。调试器显示问题和转换逻辑分开排查；为另一版 LLVM 编写的格式化器未必适配本机对象布局。

### 为什么解包返回 ValueRange 而不是 SmallVector？

```cpp
struct DescriptorInfo {
  Value base;
  ValueRange shape;
  ValueRange strides;
  Value padding;
};

DescriptorInfo unpackDescriptor(ValueRange values, unsigned rank) {
  assert(values.size() == 2 * rank + 2);
  return DescriptorInfo{values[0], values.slice(1, rank),
                        values.slice(1 + rank, rank), values[1 + 2 * rank]};
}
```

`slice(start,count)` 的第二个参数是数量。R=2 时 `slice(1,2)` 访问槽 1、2，`slice(3,2)` 访问槽 3、4，`1+2*rank` 是末尾的 5。`DescriptorInfo` 是编译器里的 C++ 辅助对象，不会在设备上分配结构体。

| 接口 | 谁管序列存储 | 在这里的用途 |
|---|---|---|
| `SmallVector<Value>` | 自己，少量元素可放在内部空间 | 生产者逐项追加，或收集坐标 |
| `SmallVectorImpl<Value> &` | 调用者 | 辅助函数向外写入结果，不限定内联容量 |
| `ArrayRef<Value>` | 借用连续的句柄数组 | 给地址生成函数只读访问已解包坐标 |
| `ValueRange` | 借用不同形式的底层存储 | 接收已有值序列并切片 |

为什么有 `ArrayRef` 还要 `ValueRange`？打开 `mlir/IR/ValueRange.h`，它还能从 `OperandRange` 和 `ResultRange` 构造。操作数在底层可能是记录使用关系的 `OpOperand`，不一定是连续的 `Value[]`。统一视图让 `void printTypes(ValueRange xs)` 同时接受 `op->getOperands()`、`op->getResults()` 和本地向量。按值传视图、切片都不必逐项复制。即便选择复制向量，复制的也只是句柄，不是张量内容。

```cpp
// 错：函数返回时 local 销毁，视图指向失效的存储。
ValueRange bad(Value a, Value b) {
  SmallVector<Value> local{a, b};
  return ValueRange(local);
}
// 对：调用者获得句柄序列的存储。
SmallVector<Value> own(Value a, Value b) { return {a, b}; }
```

`unpackDescriptor` 的参数本身就是视图，返回子视图借用的仍是调用者那侧的存储。这里在当前回调内立即消费；不要把它缓存到下一轮。向量扩容可能使旧视图失效，拥有句柄的向量也不会延长被删除的 SSA 定义的寿命。

## 6. 初版为什么编译过了，却在第一条 Range 中止？

`2956bd7` 第 113 行的关键调用是：

```cpp
auto index = indices[i];
auto loc = triton::MakeRangeOp::create(rewriter, op.getLoc(), index, shape[i]);
```

直觉上像是在说“从 index 生成到 shape”。实际第一个参数 `index` 是一组重映射值，第二个 `shape[i]` 是一个全局尺寸值。先看 D1 的断言，省略路径：

```text
MakeRangeOp::build(..., ::mlir::TypeRange, ::mlir::ValueRange,
                   ::llvm::ArrayRef< ::mlir::NamedAttribute>)
Assertion `operands.size() == 0u && "mismatched number of parameters"' failed.
```

注意它进入的是哪一个重载。`tt.make_range` 的 `start`、`end` 是静态整数属性，**它没有 SSA 输入**。这次调用能通过 C++ 编译，最终却进入按结果类型序列、操作数序列和属性列表构造的通用 `build`。传进去的操作数数量不是零。不能把“没有匹配的 C++ 函数”和“选中一个能调用但意图错误的函数”混为一谈。

复现后直接翻本次构建生成的文件。`.td` 告诉你作者声明了什么；`.h.inc` 告诉你调用点实际可以选哪些重载；`.cpp.inc` 或手写 `Ops.cpp` 告诉你它们做了什么。

```bash
inc="$b/include/triton/Dialect/Triton/IR"
grep 'static MakeRangeOp create' "$inc/Ops.h.inc"
grep -A5 'void MakeRangeOp::build' "$inc/Ops.cpp.inc"
grep 'static ReshapeOp create' "$inc/Ops.h.inc"
grep -A14 'void ReshapeOp::build' "$work/lib/Dialect/Triton/IR/Ops.cpp"
```

这套头文件中有接受 `Type result, uint32_t start, uint32_t end` 的 Range 重载。`tt.make_range` 生成一维 `i32` 张量，范围左闭右开，结果长度必须匹配 `end-start`。`auto rangeOp = ...::create(...)` 得到的是操作包装对象；`rangeOp.getResult()` 才是 SSA 值，`.getType()` 又是类型。源码中把单结果操作直接赋给 `Value` 利用了便捷转换，不能据此认为这三者相同。

即使设计一个接受动态起止位置的 Range，原来的计算也不对。对 `[100,150]` 从 `[64,128]` 读 `[32,64]`，到边界为止还有 36 行、22 列，既不是 32 行也不是 64 列。正确做法是生成 32、64 个局部坐标，再加起点，越界的列也有结果位置。

### 另一个容易误判的调用：Reshape 可以直接传 SmallVector 吗？

可以，在本实验版本中 `TritonOps.td:570` 就有自定义 Builder，生成声明为：

```cpp
static ReshapeOp create(::mlir::OpBuilder &builder, ::mlir::Location location,
                        ArrayRef<int64_t> shape, Value src, bool allowReorder = false);
```

`SmallVector<int64_t>` 可以隐式借给 `ArrayRef<int64_t>`。`Ops.cpp:1028–1042` 从源张量取元素类型；若有编码，还通过布局接口推导目标编码。下面两种写法在本文的无编码输入上都能表达 `1×N×1`：

```cpp
SmallVector<int64_t> shape{1, N, 1};
Value a = triton::ReshapeOp::create(builder, loc, shape, src);
auto elem = cast<RankedTensorType>(src.getType()).getElementType();
auto ty = RankedTensorType::get(shape, elem);
Value b = triton::ReshapeOp::create(builder, loc, ty, src, false);
```

要 `1×1×N` 就把 N 移到末尾。也可以先在轴 0 插入单例维得到 `[1,N]`，再在轴 2 或 1 插入一个 1；已知目标形状时一次 reshape 更直接。这里 `allowReorder=false` 不许可随意重排逻辑元素。不要靠复制来的布尔注释辨认版本，尤其不要把允许重排和 `efficient_layout` 布局提示当作同一开关。

## 7. 从 tt.load 的三个输入倒推整条计算

先画出最终访问依赖的值。箭头表示“提供输入”，不是 C++ 函数调用次序。

```mermaid
flowchart TD
  R[块内 Range] --> C[全局坐标]
  I[本次起点] --> C
  C --> O[逐轴乘步长]
  C --> M[逐轴检查上下界]
  H[全局尺寸] --> M
  O --> X[对齐轴并广播后相加]
  M --> Y[对齐轴并广播后取与]
  X --> P[tt.addptr]
  B[基址 splat] --> P
  P --> L[tt.load]
  Y --> L
  T[填充位选择零或 NaN] --> U[other 张量]
  U --> L
```

### 先验证输入，再创建新操作

第 87–140 行的 `unpackAccess` 接收旧描述符类型、读结果或写入数据的张量类型、重映射后的描述符及坐标组。`FailureOr<DescriptorInfo>` 表示失败或返回一个 `DescriptorInfo`，`failed(info)` 判断前者，成功后 `*info` 取对象。这里把检查完整保留下来，因为其中几条直接决定后面哪些下标能安全访问。

```cpp
static FailureOr<DescriptorInfo> unpackAccess(Type type,
                                              RankedTensorType tensorType,
                                              ValueRange desc,
                                              ArrayRef<ValueRange> indexRanges,
                                              SmallVectorImpl<Value> &indices) {
  auto descType = dyn_cast<triton::TensorDescType>(type);
  if (!descType || !tensorType)
    return failure();
  auto blockShape = descType.getShape();
  auto rank = blockShape.size();

  if (rank == 0 || indexRanges.size() != rank || !tensorType.hasStaticShape() ||
      tensorType.getShape() != blockShape)
    return failure();

  // 当前只处理普通 TTIR
  if (tensorType.getEncoding() || descType.getSharedLayout())
    return failure();

  auto elementType = tensorType.getElementType();

  if (!isa<IntegerType, FloatType>(elementType))
    return failure();
  if (desc.size() != 2 * rank + 2)
    return failure();

  DescriptorInfo info = unpackDescriptor(desc, rank);

  auto baseType = dyn_cast<triton::PointerType>(info.base.getType());

  if (!baseType || baseType.getPointeeType() != elementType)
    return failure();

  for (size_t i = 0; i < rank; ++i) {

    if (indexRanges[i].size() != 1)
      return failure();

    Type indexType = indexRanges[i].front().getType();

    if (!indexType.isInteger(32) && !indexType.isInteger(64))
      return failure();

    if (!info.shape[i].getType().isInteger(64) ||
        !info.strides[i].getType().isInteger(64))
      return failure();

    if (blockShape[i] <= 0 ||
        blockShape[i] > std::numeric_limits<int32_t>::max())
      return failure();
    indices.push_back(indexRanges[i].front());
  }
  return info;
}
```

先用类型的 rank 校验索引组数，再按 `2*rank+2` 校验解包长度，而不是反过来用可能错误的坐标组数切片。`assert` 只检查内部约定，发布构建可能关掉，不能替代之前的 `failure()`。`indices` 是调用者新建的空向量；途中失败，调用者直接放弃这次尝试。`getEncoding()` 是张量的布局编码，这里和共享布局一样都被挡在门外。

注意最后循环允许 `i32`、`i64` 两种索引，可是本实验 `TritonOps.td` 的读写 `indices` 声明为 `Variadic<I32>`。辅助函数能处理 `i64`，不代表可把输入文本里的 `%r` 直接改成 `i64` 通过方言验证。同样，正数且能放进 `int32_t` 是这段构造的检查，不能代替所有 Triton 张量约束。

### 预先写出每个中间值的类型

| 操作 | 行轴 | 列轴 |
|---|---|---|
| `make_range` | `tensor<2xi32>` | `tensor<4xi32>` |
| `extsi` 后的 Range、起点 splat、坐标 | `tensor<2xi64>` | `tensor<4xi64>` |
| `cmpi` 和 `andi` | `tensor<2xi1>` | `tensor<4xi1>` |
| 乘步长 | `tensor<2xi64>` | `tensor<4xi64>` |
| 偏移 reshape | `tensor<2x1xi64>` | `tensor<1x4xi64>` |
| 掩码 reshape | `tensor<2x1xi1>` | `tensor<1x4xi1>` |
| 偏移 broadcast | `tensor<2x4xi64>` | `tensor<2x4xi64>` |
| 掩码 broadcast | `tensor<2x4xi1>` | `tensor<2x4xi1>` |

下面把同一个函数分成三段读，按顺序拼起来就是第 142–228 行。`OpBuilder &` 只要求创建操作的能力；传入的仍是当前 rewriter，沿用它的插入位置及通知机制。坐标已经是平坦的 `ArrayRef<Value>`，公共函数不必知道是哪个 Adaptor 拆出来的。

```cpp
struct PointerAndMask {
  Value pointers;
  Value mask;
};

static PointerAndMask generatePointerAndMask(OpBuilder &builder, Location loc,
                                             const DescriptorInfo &info,
                                             ArrayRef<Value> indices,
                                             RankedTensorType tensorType) {
  auto blockShape = tensorType.getShape();
  auto rank = blockShape.size();
  auto i1Type = builder.getI1Type();
  auto i32Type = builder.getI32Type();
  auto i64Type = builder.getI64Type();
  auto offsetTensorType = tensorType.clone(i64Type);
  auto maskTensorType = tensorType.clone(i1Type);
  auto pointerTensorType = tensorType.clone(info.base.getType());
  // 标量零，用于坐标下界比较
  Value zero = arith::ConstantOp::create(builder, loc, i64Type,
                                         builder.getI64IntegerAttr(0));
  // 最终累加结果
  Value offsetTensor;
  Value maskTensor;
  for (size_t i = 0; i < rank; ++i) {
    Value index = indices[i];
    Value extent = info.shape[i];
    Value stride = info.strides[i];
    int64_t blockSize = blockShape[i];
    auto rangeI32Type = RankedTensorType::get({blockSize}, i32Type);
    auto rangeI64Type = RankedTensorType::get({blockSize}, i64Type);
    Value range = triton::MakeRangeOp::create(builder, loc, rangeI32Type, 0,
                                              static_cast<int32_t>(blockSize));
    Value range64 = arith::ExtSIOp::create(builder, loc, rangeI64Type, range);
    if (index.getType().isInteger(32)) {
      index = arith::ExtSIOp::create(builder, loc, i64Type, index);
    }
    Value indexTensor =
        triton::SplatOp::create(builder, loc, rangeI64Type, index);
    // coordinate = index + range
    Value coordinate =
        arith::AddIOp::create(builder, loc, indexTensor, range64);
```

`tensorType.clone(i64Type)` 保留形状而换元素类型。另两份分别是布尔张量和指针张量。`Value offsetTensor;` 是空句柄，不是全零张量。C++ 的 `for` 在**编译时**运行 R 次，每轮创建一条轴的张量计算，不是为每个元素创建一套 Op。

`extsi` 是有符号扩展，把 `i32` 的 `-1` 扩到 `i64` 还是 `-1`；零扩展会得到 4294967295。`splat` 把一个标量复制成相同值的张量。行轴得到 `[2,2]+[0,1]=[2,3]`，列轴得到 `[3,3,3,3]+[0,1,2,3]=[3,4,5,6]`。起点先加到坐标上，不能只在最后加到地址上，否则比较的还是局部坐标。

```cpp
    Value zeroTensor =
        triton::SplatOp::create(builder, loc, rangeI64Type, zero);
    Value extentTensor =
        triton::SplatOp::create(builder, loc, rangeI64Type, extent);
    // coordinate >= 0
    Value lowerBound = arith::CmpIOp::create(
        builder, loc, arith::CmpIPredicate::sge, coordinate, zeroTensor);
    // coordinate < extent
    Value upperBound = arith::CmpIOp::create(
        builder, loc, arith::CmpIPredicate::slt, coordinate, extentTensor);
    // valid = lowerBound && upperBound
    Value valid = arith::AndIOp::create(builder, loc, lowerBound, upperBound);
    Value strideTensor =
        triton::SplatOp::create(builder, loc, rangeI64Type, stride);
    // offset = coordinate * stride
    Value offset =
        arith::MulIOp::create(builder, loc, coordinate, strideTensor);
```

普通 Builder 下 `CmpIOp::create(builder, loc, predicate, lhs, rhs)` 的第二个参数是位置，第三个才是比较谓词（比较方式）。`sge` 表示按有符号解释的大于等于，`slt` 表示有符号小于。`arith.cmpi` 不会把 `i64` 自动扩成 `tensor<4xi64>`；`arith.muli` 也不会。所以零、尺寸、步长各自都要做 splat。比较保留形状，把元素换成 `i1`。

```text
行：coordinate = [2,3]       >=0 = [1,1]       <3 = [1,0]
    valid      = [1,0]       ×8  → offset = [16,24]
列：coordinate = [3,4,5,6]   >=0 = [1,1,1,1]   <5 = [1,1,0,0]
    valid      = [1,1,0,0]   ×1  → offset = [3,4,5,6]
```

改成 `r=-1`，行坐标 `[-1,0]` 都小于 3。缺了下界，第一行就会被误放行。再改成 `r=3`，即使所有位置都无效，结果也仍须保留两行四列。

```cpp
    SmallVector<int64_t> axisShape(rank, 1);
    axisShape[i] = blockSize;
    auto axisOffsetType = RankedTensorType::get(axisShape, i64Type);
    auto axisMaskType = RankedTensorType::get(axisShape, i1Type);
    Value axisOffset =
        triton::ReshapeOp::create(builder, loc, axisOffsetType, offset,
                                  /*allowReorder=*/false);
    Value axisMask =
        triton::ReshapeOp::create(builder, loc, axisMaskType, valid,
                                  /*allowReorder=*/false);
    Value broadcastOffset =
        triton::BroadcastOp::create(builder, loc, offsetTensorType, axisOffset);
    Value broadcastMask =
        triton::BroadcastOp::create(builder, loc, maskTensorType, axisMask);
    if (i == 0) {
      offsetTensor = broadcastOffset;
      maskTensor = broadcastMask;
      continue;
    }
    offsetTensor =
        arith::AddIOp::create(builder, loc, offsetTensor, broadcastOffset);
    maskTensor = arith::AndIOp::create(builder, loc, maskTensor, broadcastMask);
  }
  Value baseTensor =
      triton::SplatOp::create(builder, loc, pointerTensorType, info.base);
  Value pointers = triton::AddPtrOp::create(builder, loc, pointerTensorType,
                                            baseTensor, offsetTensor);
  return {pointers, maskTensor};
}
```

`SmallVector<int64_t> axisShape(rank,1)` 用圆括号表示创建 rank 个 1；写成 `{rank,1}` 是初始化列表，含义不同。给第 i 轴放回真实长度，其他轴保持 1。三维 `[2,4,8]` 分别得到 `[2,1,1]`、`[1,4,1]`、`[1,1,8]`。`reshape` 保持元素总数，`broadcast` 才沿长度 1 的轴重复值；它不把 `i1` 或 `i64` 顺便变成 `f32`。

```text
行偏移 [2,1] 扩至 [2,4]      列偏移 [1,4] 扩至 [2,4]        相加
16 16 16 16                  3 4 5 6                      19 20 21 22
24 24 24 24                  3 4 5 6                      27 28 29 30

行条件                        列条件                        取与
1 1 1 1                      1 1 0 0                      1 1 0 0
0 0 0 0                      1 1 0 0                      0 0 0 0
```

在 Triton Python 里熟悉的 `rows[:, None] * rs + cols[None, :] * cs` 正在这里展开。用任意块内坐标 `u` 检查它：轴 i 广播后，该位置只从一维序列中取第 `u[i]` 项。所以处理完前 k 轴，累加器恰好是这 k 个 `coordinate[i]*stride[i]` 的和，掩码是这 k 个合法条件的与。首轴直接赋值，后续每轮各合入一项，循环结束即得到所有轴的答案。这也解释了为什么必须排除零秩。

最后 `arith.addi` 得到的只是元素偏移。用 `tt.splat` 复制 `info.base`，再用 `tt.addptr` 应用偏移。对于 `f32`，偏移 19 对应 76 字节，但给 `addptr` 的仍是 19。初版从头到尾没有把 `info.base` 接到最终地址上；把整数变量起名叫 `pointerTensor` 不能解决这个问题。

### 如果真要构造全零 i64 或全真 i1 呢？

初稿选择从加法单位元 0 和逻辑与单位元 true 开始。静态、无编码张量可以直接构造密集常量属性，或先构造标量再 splat：

```cpp
auto offsTy = resType.clone(builder.getI64Type());
auto maskTy = resType.clone(builder.getI1Type());
Value zeros = arith::ConstantOp::create(builder, loc, offsTy,
    DenseElementsAttr::get(offsTy, builder.getI64IntegerAttr(0)));
Value ones = arith::ConstantOp::create(builder, loc, maskTy,
    DenseElementsAttr::get(maskTy, builder.getBoolAttr(true)));
// 同一目标的另一种构造方式；标量也可来自运行时计算。
Value z = arith::ConstantOp::create(builder, loc, builder.getI64Type(),
                                    builder.getI64IntegerAttr(0));
Value t = arith::ConstantOp::create(builder, loc, builder.getI1Type(),
                                    builder.getBoolAttr(true));
Value zeros2 = triton::SplatOp::create(builder, loc, offsTy, z);
Value ones2 = triton::SplatOp::create(builder, loc, maskTy, t);
```

`DenseElementsAttr` 描述常量内容，`arith.constant` 才产生可被引用的 SSA 值。`getBoolArrayAttr` 生成属性数组，不是这里需要的单个布尔元素。最终版直接拿首轴初始化，免掉两份初始张量和首次无意义的加、与，也不必先收集 R 个偏移和 R 个掩码再遍历。减少的是这两组临时句柄和构造出的操作，不能据此推断 GPU 寄存器数量。

## 8. 读写共享地址，但不共享越界行为

先看只有读取才需要的 `generateOther`。浮点 NaN 按目标浮点格式生成；整数走零值。`arith.select` 根据一个布尔条件选第二或第三个输入，之后再把标量复制到整块。

```cpp
static Value generateOther(OpBuilder &builder, Location loc, Value padding,
                           RankedTensorType resType) {
  auto elementType = resType.getElementType();
  Value paddingValue = arith::ConstantOp::create(
      builder, loc, elementType, builder.getZeroAttr(elementType));

  if (auto floatType = dyn_cast<FloatType>(elementType)) {

    auto nan = llvm::APFloat::getNaN(floatType.getFloatSemantics());

    Value nanValue = arith::ConstantOp::create(
        builder, loc, elementType, builder.getFloatAttr(floatType, nan));

    // padding == true  -> NaN
    // padding == false -> Zero
    paddingValue =
        arith::SelectOp::create(builder, loc, padding, nanValue, paddingValue);
  }

  return triton::SplatOp::create(builder, loc, resType, paddingValue);
}
```

为什么不用 `if (padding)`？`padding` 是编译器里的 `mlir::Value`，它转成 C++ 布尔值测试的是句柄是否非空。即便它代表 `arith.constant false`，句柄也存在。而 `if (auto floatType = dyn_cast<FloatType>(elementType))` 判断静态类型，确实可以在编译时分支。下一节用两路不同的 Padding 验证这个区别。

```cpp
struct RewriteDescriptorLoad
    : public OpConversionPattern<triton::DescriptorLoadOp> {

  using OpConversionPattern::OpConversionPattern;

  LogicalResult
  matchAndRewrite(triton::DescriptorLoadOp op, OneToNOpAdaptor adaptor,
                  ConversionPatternRewriter &rewriter) const override {

    Location loc = op.getLoc();
    auto resType = dyn_cast<RankedTensorType>(op.getResult().getType());
    SmallVector<Value> indices;
    auto info = unpackAccess(op.getDesc().getType(), resType, adaptor.getDesc(),
                             adaptor.getIndices(), indices);
    if (failed(info) || !info->padding.getType().isInteger(1))
      return failure();

    auto [pointers, mask] =
        generatePointerAndMask(rewriter, loc, *info, indices, resType);
    Value other = generateOther(rewriter, loc, info->padding, resType);
    rewriter.replaceOpWithNewOp<triton::LoadOp>(op, pointers, mask, other,
                                                op.getCachePolicyAttr(),
                                                /*isVolatile=*/false);
    return success();
  }
};

struct RewriteDescriptorStore
    : public OpConversionPattern<triton::DescriptorStoreOp> {
  using OpConversionPattern::OpConversionPattern; // 继承构造函数

  LogicalResult
  matchAndRewrite(triton::DescriptorStoreOp op, OneToNOpAdaptor adaptor,
                  ConversionPatternRewriter &rewriter) const override {
    ValueRange srcValues = adaptor.getSrc();
    if (srcValues.size() != 1)
      return failure();
    Value src = srcValues.front();
    auto srcType = dyn_cast<RankedTensorType>(src.getType());
    SmallVector<Value> indices;
    auto info = unpackAccess(op.getDesc().getType(), srcType, adaptor.getDesc(),
                             adaptor.getIndices(), indices);
    if (failed(info))
      return failure();

    auto [pointers, mask] =
        generatePointerAndMask(rewriter, op.getLoc(), *info, indices, srcType);
    rewriter.replaceOpWithNewOp<triton::StoreOp>(op, pointers, src, mask,
                                                 /*cachePolicy=*/Attribute{});
    return success();
  }
};
```

`auto [pointers, mask]` 是 C++ 结构化绑定，把 `PointerAndMask` 的两个成员分别命名。Load 通过原结果拿形状；Store 没有结果，通过 `adaptor.getSrc()` 拿待写数据。即使类型从头到尾都是 `tensor<2x4xf32>`，前一个 Load 的旧结果也可能已被替换。用重映射后的输入才能顺着新的数据依赖继续写。

Load 用 `op.getCachePolicyAttr()` 转交缓存策略，`isVolatile` 传 false。这版的字段名是 `cachePolicy`，不是旧示例里的 `getCache()` 与 `getEvict()`。查找顺序是先看源 `DescriptorLoadOp` 有什么，再看目标 `LoadOp::build` 接受什么。实验版 DescriptorStore 没有对应策略输入，普通 Store 用空 `Attribute{}`。两个 Store 都是零结果，`replaceOpWithNewOp` 仍可替换操作本身，写内存的副作用由新操作承担，不能只删除旧操作。

把 D2 的最后一条访存单独取出来看，`%arg3` 是数据，最后才是掩码：

```mlir
tt.store %28, %arg3, %26 : tensor<2x4x!tt.ptr<f32>>
```

若在无效位置先把数据选成零再执行无掩码写，原来位于偏移 21 的哨兵值也会被覆盖。正确做法是禁止写入。公共函数共享的是**生成算法**，每处访问仍会按自己的起点生成计算，不能直接把读取的指针和掩码原样交给另一次不同坐标的写入。

## 9. 解开开头的谜题：谁决定改写能否留下？

第二版 `314aa80` 的 Load 已经会创建正确形状的张量。为什么没用？在临时副本的 `replaceOpWithMultiple` 前打印 `values.size()`，在 `rewriter.replaceOp(op, newLoad.getResult())` 前打印 `load success`。第一次只看标准错误，第二次同时检查输出文件：

```text
make 6
load success
```

```mlir
%0 = tt.make_tensor_descriptor %arg0, [%c3_i32, %c5_i32], [%c8_i64, %c1_i64] : <f32>, <2x4xf32>
%1 = tt.descriptor_load %0[%arg1, %arg2] : !tt.tensordesc<2x4xf32> -> tensor<2x4xf32>
```

这排除了“没有注册规则”和“Load 在入口校验失败”。接下来只改一个变量：在这一版的 `ConversionTarget target(*ctx);` 后增加下列两条规则。**不要求任何旧操作非法**，只告诉驱动新生成的这些操作可以保留。

```cpp
target.addLegalDialect<arith::ArithDialect>();
target.addLegalOp<triton::SplatOp, triton::ReshapeOp,
                  triton::BroadcastOp, triton::MakeRangeOp,
                  triton::AddPtrOp, triton::LoadOp>();
```

同样两行打印，这回 D1 输出变成：

```mlir
%40 = tt.load %37, %35, %39 : tensor<2x4x!tt.ptr<f32>>
```

这就是区别所在。Dialect Conversion（方言转换）驱动不只问某个 Pattern（匹配和改写规则）是否返回成功，还要继续合法化该次尝试产生的新操作。第二版把目标规则注释了，新生成的普通操作也没有得到合法性认可。尝试无法成立时，默认允许回滚的驱动可以撤销 IR 变动，却不会撤销已经写到终端的日志。**部分转换允许原有未知操作留下，不等于允许一次改写任意引入新的未知操作。**

```mermaid
flowchart TD
  A[检查原操作] --> B{目标判定}
  B -->|合法| C[可保留]
  B -->|非法或未知| D[尝试规则并检查新操作]
  D -->|合法化成功| E[保留改写]
  D -->|不成功| F[可回滚时撤销尝试并寻找其他路径]
  F --> G{路径耗尽后原操作是否必须消除}
  G -->|是| H[整个转换失败]
  G -->|部分转换中的原有未知操作| C
```

图中省略了折叠、临时类型衔接等细节。`applyPatternsGreedily` 的典型任务是尽量做局部优化，没合并两个 `addptr` 通常可以接受；`applyPartialConversion` 要消除显式非法的操作，未标记的原操作可以尝试转换也可能留下；`applyFullConversion` 则要求所有需检查的操作最终合法。`return failure()` 只报告一条规则失败；`signalPassFailure()` 报告这一轮 Pass 失败。IR 验证器检查原方言的语法和类型约束，合法的旧 TTIR 完全可能不满足我们给后端定的新要求。

### 第三版真正改变的两件事

`424e548` 启用了下列动态合法性检查。这里给出最终 Pass 的完整接线，前面所有 C++ 片段都来自同一文件。`PassWrapper` 负责把类接入 Pass 框架，`OperationPass<ModuleOp>` 说明一次处理一个模块，`getArgument` 给出命令行选项。

```cpp
struct RewriteTensorDescriptorToPointerPass
    : PassWrapper<RewriteTensorDescriptorToPointerPass,
                  OperationPass<ModuleOp>> {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(
      RewriteTensorDescriptorToPointerPass)

  StringRef getArgument() const final {
    return "lab-rewrite-tensor-descriptor-to-pointer";
  }

  StringRef getDescription() const final {
    return "Rewrite tensor descriptor accesses to pointer accesses";
  }

  void runOnOperation() override {
    MLIRContext *ctx = &getContext();

    auto hasTensorDescriptorType = [](TypeRange types) {
      return llvm::any_of(
          types, [](Type type) { return isa<triton::TensorDescType>(type);
          });
    };

    ConversionTarget target(*ctx);
    target.addDynamicallyLegalDialect<arith::ArithDialect, scf::SCFDialect,
                                      triton::TritonDialect>(
        [&](Operation *op) {
          return !hasTensorDescriptorType(op->getOperandTypes()) &&
                 !hasTensorDescriptorType(op->getResultTypes());
        });
    target.addDynamicallyLegalOp<triton::FuncOp>([&](triton::FuncOp funcOp) {
      FunctionType funcType = funcOp.getFunctionType();
      return !hasTensorDescriptorType(funcType.getInputs()) &&
             !hasTensorDescriptorType(funcType.getResults());
    });

    TensorDescriptorTypeConverter typeConverter;
    RewritePatternSet patterns(ctx);
    scf::populateSCFStructuralTypeConversions(typeConverter, patterns);
    patterns.add<RewriteMakeTensorDesc, RewriteDescriptorLoad,
                 RewriteDescriptorStore>(typeConverter, ctx);

    ConversionConfig config;
    config.buildMaterializations = false;

    if (failed(applyPartialConversion(getOperation(), target,
                                      std::move(patterns), config)))
      signalPassFailure();
  }
};
} // namespace

void registerRewriteTensorDescriptorToPointerPass() {
  PassRegistration<RewriteTensorDescriptorToPointerPass>();
}
```

`TypeRange` 是类型序列的视图。`llvm::any_of` 只要发现一个直接的 `TensorDescType` 就返回真；外层两个取反再做与，要求输入输出都没有它。这里的“动态”指编译期间对每个操作实例检查，不是在 GPU 上增加分支。

1. 原来的 Make 有描述符结果，读写有描述符输入，因此都必须消除。以往能默默留下的占位 Store 现在报 `failed to legalize operation 'tt.descriptor_store' that was explicitly marked illegal`。这是第三版 D2、D3 退出码变成 1 的原因。
2. 普通 `tt.load`、`tt.addptr`、`arith.addi` 不带描述符，因此是合法的。前面的对照实验只解决了这一半，不会迫使 Store 消失。

如果只写 `addIllegalOp<MakeTensorDescOp, DescriptorLoadOp, DescriptorStoreOp>()`，约束只覆盖三种名字，循环也可以继续携带旧类型。反过来，若把所有 `scf.for` 一律设为非法，转换后的 `scf.for` 依旧非法。按类型判断就能允许“名字不变、签名改变”。这套规则仍然只扫描指定方言的直接输入输出，不能保证别的方言、嵌套类型或所有块参数都没有残留。

### 为什么单独检查 tt.func？

函数定义的参数不等于定义操作自身的 Operand。签名记录在 `FunctionType`，函数体的入口参数是 BlockArgument。一个没有任何用户的参数就能测出差异：

```mlir
tt.func @f(%d: !tt.tensordesc<2x4xf32>) { tt.return }
```

保存为 `f.mlir`，运行 `"$opt" "$p" f.mlir`，实测 `failed to legalize operation 'tt.func' that was explicitly marked illegal`。具体 Op 的规则负责检查签名，但没有配套改写函数、入口块、调用和返回的 Pattern。检测到不支持和实现了支持是两件事。相同道理，遇到选择两个描述符的 `arith.select`，也不能指望 SCF 的规则自动把它变成逐字段选择。

## 10. 六个值从哪里进循环，又为什么消失了？

D3 使用 SCF（Structured Control Flow，结构化控制流）把描述符带进循环：

```mlir
tt.func @copy_rows(%base: !tt.ptr<f32>, %h: i32, %w: i32, %rs: i64, %col: i32) {
  %zero = arith.constant 0 : i32
  %step = arith.constant 2 : i32
  %cs = arith.constant 1 : i64
  %d = tt.make_tensor_descriptor %base, [%h, %w], [%rs, %cs] : <f32>, <2x4xf32>
  %result = scf.for %i = %zero to %h step %step iter_args(%desc = %d) -> (!tt.tensordesc<2x4xf32>) : i32 {
    %v = tt.descriptor_load %desc[%i, %zero] : !tt.tensordesc<2x4xf32> -> tensor<2x4xf32>
    tt.descriptor_store %desc[%i, %col], %v : !tt.tensordesc<2x4xf32>, tensor<2x4xf32>
    scf.yield %desc : !tt.tensordesc<2x4xf32>
  }
  tt.return
}
```

每次行号增加 2，从列 0 读，在列 `%col` 写。这里动态的 `%h,%w,%rs` 不能被固定为 D1 的常量。以下命令一定要分别运行，先观察单轮转换，再加规范化（canonicalize，把可简化的写法换成更简单的形式）和公共子表达式消除（CSE，复用等价计算）。

```bash
"$opt" --verify-each "$p" "$t/d3-loop.mlir" > "$work/raw.mlir"
"$opt" --verify-each "$p" --canonicalize --cse "$t/d3-loop.mlir" > "$work/clean.mlir"
grep -E 'scf.for|scf.yield|tt.load|tt.store' "$work/"{raw,clean}.mlir
```

清理前节选：

```mlir
    %2:6 = scf.for %arg5 = %c0_i32 to %arg1 step %c2_i32 iter_args(%arg6 = %arg0, %arg7 = %0, %arg8 = %1, %arg9 = %arg3, %arg10 = %c1_i64, %arg11 = %false) -> (!tt.ptr<f32>, i64, i64, i64, i64, i1)  : i32 {
      %41 = tt.load %38, %36, %40 : tensor<2x4x!tt.ptr<f32>>
      tt.store %77, %41, %75 : tensor<2x4x!tt.ptr<f32>>
      scf.yield %arg6, %arg7, %arg8, %arg9, %arg10, %arg11 : !tt.ptr<f32>, i64, i64, i64, i64, i1
```

`%arg5` 是不断增加的行号，不属于六个字段。按顺序读 `%arg6` 到 `%arg11`：基址、高、宽、行距、列距、填充位。循环结果数 `:6`、初始参数数、循环体中除行号外的块参数数、`yield` 的值数四处相符。`%41` 同时是读结果和写数据，指针 `%38`、`%77` 却不同，正对应两个不同列起点。

```mermaid
flowchart TD
  M[Make 展开六个值] --> I[六个初值]
  I --> A[当前迭代的六个块参数]
  A --> L[从第 0 列读]
  A --> S[从指定列写]
  L -->|数据| S
  A --> Y[原样 yield 六个值]
  Y -->|下一轮| A
  Y -->|最后一轮| O[六个循环结果]
  I -->|零轮| O
```

清理后同样筛选：

```mlir
    scf.for %arg5 = %c0_i32 to %arg1 step %c2_i32  : i32 {
      %31 = tt.load %30, %28, %cst : tensor<2x4x!tt.ptr<f32>>
      tt.store %44, %31, %43 : tensor<2x4x!tt.ptr<f32>>
```

`iter_args` 不见了。D3 每次原样交回六个参数，循环外也没有使用 `%result`，因而循环体可以直接引用外面的值。读写仍在。只看最后一份 IR，很容易误判 SCF 转换从未发生。再回头对照复数交换实验，那里的 `yield` 调换了顺序，不能做同样的推理。

### 传不传 target，到底改了什么？

对照 `mlir/Dialect/SCF/Transforms/Patterns.h` 的三个声明和 [StructuralTypeConversions.cpp](https://mlir.llvm.org/doxygen/SCF_2Transforms_2StructuralTypeConversions_8cpp_source.html) 的实现。下列两组是替代写法，不是让你重复注册：

```cpp
// 组合接口
scf::populateSCFStructuralTypeConversionsAndLegality(tc, ps, target);
// 拆开写
scf::populateSCFStructuralTypeConversions(tc, ps);
scf::populateSCFStructuralTypeConversionTarget(tc, target);
```

第一项工作向 `ps` 放入结构转换规则，例如重建循环、转换块签名、重接结果和 `yield`。第二项工作向 `target` 放入这些结构的合法性规则。调用注册函数不会运行转换，执行点仍是 `applyPartialConversion`。

读内置策略时可从 `ForOp` 和 `YieldOp` 对照入手。合法循环的初值、迭代参数、交回值和结果有对应的类型约束，所以可通过循环结果判断携带值是否需要变化。`scf.yield` 自身没有结果，只检查结果会永远看见空列表，必须查操作数，还要看它服务于哪种父操作。`while` 和 `condition` 等有自己的检查。具体支持集以同版本源码为准。

复数程序没有自己设 SCF 策略，所以传 `target` 用组合接口。实验 Pass 已经对整个 SCF 方言要求直接输入输出无描述符，只注册算法即可。这比只约束工具支持的若干操作覆盖面更广，也可能让一个没有对应算法的操作明确失败。在本例的恒等加专用规则下，还可以研究 `tc.isLegal(op)` 和 `tc.isSignatureLegal(funcType)`，但若以后扩展转换器，这些接口的约束也会随之改变。

### 再做一个无法回溯出唯一答案的实验

两个创建者使用同一基址和形状，只让填充策略不同。实验方言的 `TritonAttrDefs.td` 把 `PAD_NAN` 编为 2，不能把这个属性编码和展开后的一位布尔值直接等同。保存为 `choose.mlir`：

```mlir
tt.func @choose(%cond: i1, %base: !tt.ptr<f32>, %r: i32, %c: i32) -> tensor<2x4xf32> {
  %h = arith.constant 3 : i32
  %w = arith.constant 5 : i32
  %rs = arith.constant 8 : i64
  %cs = arith.constant 1 : i64
  %a = tt.make_tensor_descriptor %base, [%h, %w], [%rs, %cs] : <f32>, <2x4xf32>
  %b = tt.make_tensor_descriptor %base, [%h, %w], [%rs, %cs] {padding = 2 : i32} : <f32>, <2x4xf32>
  %d = scf.if %cond -> (!tt.tensordesc<2x4xf32>) {
    scf.yield %a : !tt.tensordesc<2x4xf32>
  } else {
    scf.yield %b : !tt.tensordesc<2x4xf32>
  }
  %v = tt.descriptor_load %d[%r, %c] : !tt.tensordesc<2x4xf32> -> tensor<2x4xf32>
  tt.return %v : tensor<2x4xf32>
}
```

`"$opt" "$p" choose.mlir` 的关键输出：

```mlir
%4:6 = scf.if %arg0 -> (!tt.ptr<f32>, i64, i64, i64, i64, i1) {
  scf.yield %arg1, %0, %1, %c8_i64, %c1_i64, %false : !tt.ptr<f32>, i64, i64, i64, i64, i1
} else {
  scf.yield %arg1, %2, %3, %c8_i64, %c1_i64, %true : !tt.ptr<f32>, i64, i64, i64, i64, i1
}
// 省略坐标、边界和常量
%41 = arith.select %4#5, %cst_0, %cst : f32
```

`%4#5` 是第六个结果。条件真，选第一个描述符，交出 `false`，越界取零；条件假，交出 `true`，越界取 NaN。每个创建点上的属性都是编译期常量，**汇合后选中哪一个却是运行时问题**。这正是把属性提升成 SSA 值的理由。若换成两个基址或两组步长，同样需要让整组字段服从同一次选择。

## 11. 对照完整输出：从最后一行沿 SSA 逆读

```bash
"$opt" --verify-each "$p" --canonicalize --cse "$t/d1-load.mlir"
```

这是实验最终版的实际输出。先找到 `%29`，只追它的三个输入，再去读各自的生产者：

```mlir
module {
  tt.func @tile(%arg0: !tt.ptr<f32>, %arg1: i32, %arg2: i32) -> tensor<2x4xf32> {
    %cst = arith.constant dense<0.000000e+00> : tensor<2x4xf32>
    %cst_0 = arith.constant dense<5> : tensor<4xi64>
    %cst_1 = arith.constant dense<0> : tensor<4xi64>
    %cst_2 = arith.constant dense<8> : tensor<2xi64>
    %cst_3 = arith.constant dense<3> : tensor<2xi64>
    %cst_4 = arith.constant dense<0> : tensor<2xi64>
    %0 = tt.make_range {end = 2 : i32, start = 0 : i32} : tensor<2xi32>
    %1 = arith.extsi %0 : tensor<2xi32> to tensor<2xi64>
    %2 = arith.extsi %arg1 : i32 to i64
    %3 = tt.splat %2 : i64 -> tensor<2xi64>
    %4 = arith.addi %3, %1 : tensor<2xi64>
    %5 = arith.cmpi sge, %4, %cst_4 : tensor<2xi64>
    %6 = arith.cmpi slt, %4, %cst_3 : tensor<2xi64>
    %7 = arith.andi %5, %6 : tensor<2xi1>
    %8 = arith.muli %4, %cst_2 : tensor<2xi64>
    %9 = tt.reshape %8 : tensor<2xi64> -> tensor<2x1xi64>
    %10 = tt.reshape %7 : tensor<2xi1> -> tensor<2x1xi1>
    %11 = tt.broadcast %9 : tensor<2x1xi64> -> tensor<2x4xi64>
    %12 = tt.broadcast %10 : tensor<2x1xi1> -> tensor<2x4xi1>
    %13 = tt.make_range {end = 4 : i32, start = 0 : i32} : tensor<4xi32>
    %14 = arith.extsi %13 : tensor<4xi32> to tensor<4xi64>
    %15 = arith.extsi %arg2 : i32 to i64
    %16 = tt.splat %15 : i64 -> tensor<4xi64>
    %17 = arith.addi %16, %14 : tensor<4xi64>
    %18 = arith.cmpi sge, %17, %cst_1 : tensor<4xi64>
    %19 = arith.cmpi slt, %17, %cst_0 : tensor<4xi64>
    %20 = arith.andi %18, %19 : tensor<4xi1>
    %21 = tt.reshape %17 : tensor<4xi64> -> tensor<1x4xi64>
    %22 = tt.reshape %20 : tensor<4xi1> -> tensor<1x4xi1>
    %23 = tt.broadcast %21 : tensor<1x4xi64> -> tensor<2x4xi64>
    %24 = tt.broadcast %22 : tensor<1x4xi1> -> tensor<2x4xi1>
    %25 = arith.addi %11, %23 : tensor<2x4xi64>
    %26 = arith.andi %12, %24 : tensor<2x4xi1>
    %27 = tt.splat %arg0 : !tt.ptr<f32> -> tensor<2x4x!tt.ptr<f32>>
    %28 = tt.addptr %27, %25 : tensor<2x4x!tt.ptr<f32>>, tensor<2x4xi64>
    %29 = tt.load %28, %26, %cst : tensor<2x4x!tt.ptr<f32>>
    tt.return %29 : tensor<2x4xf32>
  }
}
```

- **地址**：`%28` 由 `%27` 和 `%25` 得到。`%27` 来自 `%arg0`，`%25` 是 `%11 + %23`。沿 `%11` 找到 `%8` 的行距 8，沿 `%23` 回到 `%17`，没有列乘法，因为乘 1 已被简化。
- **边界**：`%26` 把 `%12` 和 `%24` 相与。行轴上界是 `%cst_3` 的 3，列轴是 `%cst_0` 的 5。`%4` 同时进入两条比较和一次乘法，说明坐标计算被复用。
- **填充**：`%cst` 是浮点零张量，不是比较中的整数零。去掉两个清理选项重跑，能看到 `%38 = arith.select %false, %cst_0, %cst : f32`。不同打印中编号局部有效，不要把两份输出的 `%cst` 当成同一个定义。

### 上游为什么两次 addptr，还比实验版多一位？

```bash
up=/path/to/triton-opt
"$up" --triton-rewrite-tensor-descriptor-to-pointer --canonicalize --cse "$t/d1-load.mlir"
"$up" --triton-rewrite-tensor-descriptor-to-pointer "$t/d3-loop.mlir" | grep scf.for
```

上游 D1 选段：

```mlir
    %6 = tt.reshape %5 : tensor<2xi64> -> tensor<2x1xi64>
    %11 = tt.reshape %10 : tensor<4xi64> -> tensor<1x4xi64>
    %13 = arith.muli %6, %cst_3 : tensor<2x1xi64>
    %14 = tt.broadcast %13 : tensor<2x1xi64> -> tensor<2x4xi64>
    %15 = tt.addptr %12, %14 : tensor<2x4x!tt.ptr<f32>>, tensor<2x4xi64>
    %16 = tt.broadcast %11 : tensor<1x4xi64> -> tensor<2x4xi64>
    %17 = tt.addptr %15, %16 : tensor<2x4x!tt.ptr<f32>>, tensor<2x4xi64>
    %27 = tt.load %17, %26, %cst_4 : tensor<2x4x!tt.ptr<f32>>
```

上游先把坐标 reshape，再在 `2×1` 和 `1×4` 上做相应运算；实验先在一维上计算。上游逐维更新指针，实验先合并整数偏移再应用一次。假设偏移无影响语义的溢出且指针运算约束一致，`(base + rowOff) + colOff` 和 `base + (rowOff + colOff)` 得到相同位置。不能因为一个有两次 `addptr` 就认定它更慢，也不能要求两份 IR 逐字相同。

D3 更值得在清理前比较：上游打印 `%2:7 = scf.for`，结果类型以 `i1, i1` 结束。打开 `lib/Dialect/Triton/Transforms/RewriteTensorDescriptorToPointer.cpp` 搜索 `roundF32ToTF32`，可见上游还传递是否将单精度值按 TF32 精度舍入的选项。实验 Make 的定义只有这里讨论的填充选项，不能把上游 `2R+3` 的下标直接抄到 `2R+2` 的解包器里。上游还使用 `getSignlessBlockType()`，不要假定 `si8`、`ui8` 和无符号性标记的 `i8` 在 MLIR 类型比较中天然相同。关于上游其他用户和舍入实现，可接着读[上游源码篇](/posts/triton-rewrite-tensor-descriptor-to-pointer-complete-tutorial/)。

### 反例：描述符消失了，为什么还不能说降秩完成？

把[前导单例维降秩](/posts/triton-combine-descriptor-load-reshape-pass-lab/)得到的形状关系带进来。保存为 `reduce.mlir`，这里为缩短参数表让前两轴共用 `%r`：

```mlir
tt.func @tile(%base: !tt.ptr<f32>, %r: i32, %c: i32) -> tensor<2x4xf32> {
  %h = arith.constant 3 : i32
  %w = arith.constant 5 : i32
  %bs = arith.constant 24 : i64
  %rs = arith.constant 8 : i64
  %cs = arith.constant 1 : i64
  %d = tt.make_tensor_descriptor %base, [%h, %h, %w], [%bs, %rs, %cs] : <f32>, <1x2x4xf32>
  %v = tt.descriptor_load %d[%r, %r, %c] : !tt.tensordesc<1x2x4xf32> -> tensor<2x4xf32>
  tt.return %v : tensor<2x4xf32>
}
```

先只用 `"$opt" reduce.mlir`，原输入通过验证。加 `"$p"` 后实测无法合法化 `tt.descriptor_load`，对应 `unpackAccess` 的形状相等检查。再换上游加 `--canonicalize --cse`，输出末尾是：

```mlir
%36 = tt.load %21, %35, %cst_7 : tensor<1x2x4x!tt.ptr<f32>>
%37 = builtin.unrealized_conversion_cast %36 : tensor<1x2x4xf32> to tensor<2x4xf32>
tt.return %37 : tensor<2x4xf32>
```

这份输出没有描述符，却留着未实现的类型转换。Materialization（类型衔接）用于处理新值的类型和用户暂时要求的类型不一致的地方。实验配置 `buildMaterializations=false` 的含义是需要衔接时不调用转换器的具体构造回调，改用 `builtin.unrealized_conversion_cast` 占位，并非禁止 Cast。上游这次输出正好展示了这种占位长什么样。它不等于已经有一条实现降秩语义的 `tt.reshape`，也不能凭这一轮输出断言完整后端永远处理不了它。

若要扩展实验版，不能只删掉形状检查。第 0 轴虽然块长为 1，却有起点 `%r`、步长 24 和上界 3。若直接按二维结果生成地址，这一轴的地址贡献和越界判断都会丢失。一个可以检验的方向是先在完整块形状上计算指针、掩码并读出，再按允许的前导单例维规则保序地恢复结果形状。

## 12. 给正确性分三层写测试

**第一层：构建与方言验证。** C++ 通过编译不证明选中了想要的 Builder；IR 验证通过也不证明描述符消失。`CMakeLists.txt` 里 D1–D3 的 smoke 测试是冒烟测试，运行工具检查能否完成，没有自动执行文件头的全部 `RUN` 管线。

**第二层：结构和数据依赖。** FileCheck 是 LLVM 按文本模式匹配输出的工具。`CHECK-LABEL` 定位函数，`CHECK-DAG` 允许一组常量乱序，`%[[MASK:.*]]` 捕获名字，`%[[MASK]]` 要求后面用同一个值。D2 的重点是行列广播的两个结果真的进入 `andi`，其结果又真的接到 `tt.store`，不是只搜一条 `andi`。下面比文件头额外禁止未实现的 Cast，三份实测均通过：

```bash
set -eo pipefail
for f in "$t"/d*.mlir; do
  "$opt" --verify-each "$p" --canonicalize --cse "$f" |
    FileCheck-23 "$f" --implicit-check-not='!tt.tensordesc' \
      --implicit-check-not='builtin.unrealized_conversion_cast'
  printf 'PASS %s\n' "${f##*/}"
done
```

```text
PASS d1-load.mlir
PASS d2-store.mlir
PASS d3-loop.mlir
```

D3 还应另测清理前的六个结果。反例则应先确认输入能解析，再要求转换非零退出并匹配具体诊断，避免把拼写错误误判为预期拒绝。

**第三层：按数值核对访存语义。** D1 的 `%r,%c` 是函数参数，FileCheck 从没有把 `(2,3)` 喂给 GPU。下面用两个方向独立枚举：实现侧从块出发算偏移和掩码；参考侧只遍历全局矩阵中确实存在的 15 个元素，反查它们属于块内哪个位置。后者不需要给越界元素构造地址。保存为 `check.py`：

```python
from itertools import product
from math import isnan, nan

def axes(r, c, stride):
    rows = [(x * stride, 0 <= x < 3) for x in (r, r+1)]
    cols = [(y, 0 <= y < 5) for y in range(c, c+4)]
    return [(a+b, u and v) for (a,u), (b,v) in product(rows, cols)]

count = 0
for r, c, stride in product(range(-2, 5), range(-4, 7), (5, 8)):
    # 从全局矩阵的合法元素出发，反查它们落在块内的哪个位置。
    ref = {}
    for x, y in product(range(3), range(5)):
        i, j = x-r, y-c
        if i in range(2) and j in range(4):
            ref[4*i+j] = x*stride+y
    lanes = axes(r, c, stride)
    assert {k:o for k,(o,ok) in enumerate(lanes) if ok} == ref
    mem = [100+i for i in range(3*stride)]
    for other in (0, nan):
        read = [mem[o] if ok else other for o,ok in lanes]
        for k,v in enumerate(read):
            if k in ref: assert v == mem[ref[k]]
            else: assert v == other or (isnan(v) and isnan(other))
    expect = mem.copy()
    for k,o in ref.items(): expect[o] = 10*(k+1)
    for k,(o,ok) in enumerate(lanes):
        if ok: mem[o] = 10*(k+1)
    assert mem == expect
    count += 1
print(count, 'cases passed')
```

运行 `python3 check.py` 得到 `154 cases passed`。7 种行起点、11 种列起点、2 种行距，覆盖负起点、内部、局部和完全越界。NaN 不等于自身，所以用 `isnan`；写完比较整个数组，行尾空隙被错误清零也会暴露。可以故意把列上界 5 改为 `stride`，观察第一处断言失败。

这是对地址算法的 CPU 参考实验，不是执行生成的 TTIR。若要测到后端，下一步是把同样的起点、哨兵输入和两种填充送到真实设备，对读结果和整段写后内存做差分。还要分开覆盖同一描述符的多次访问、每轮改变的描述符、整数符号和缓存策略；不能从这三个浮点样例外推全部支持范围。

回到开头那条没有留下的 Load。排查时我现在会按顺序问：`op` 上读到的是块尺寸还是全局尺寸？`adaptor` 给的是一个值还是一组值？用哪条 SSA 边把基址接到了最终访问？最后，**新建的操作是否被目标接受，旧操作如果留下又是否会报错？** 第二版只在回调里打印成功，第三版才把后两个问题变成了可以检验的条件。第四版补齐写入之后，这些条件才在三个样例上同时成立。

进一步查阅：[MLIR Dialect Conversion](https://mlir.llvm.org/docs/DialectConversion/)、[ODS 操作定义](https://mlir.llvm.org/docs/DefiningDialects/Operations/)、[SCF 循环语义](https://mlir.llvm.org/docs/Dialects/SCFDialect/#scffor-scfforop)、[本次对照的 Triton 上游实现](https://github.com/triton-lang/triton/blob/edc9cda7e3/lib/Dialect/Triton/Transforms/RewriteTensorDescriptorToPointer.cpp)。
