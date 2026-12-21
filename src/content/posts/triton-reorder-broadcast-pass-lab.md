---
author: hqu-little-boy
pubDatetime: 2026-12-21T14:00:00Z
title: 复现 Triton ReorderBroadcast：从一条常量报错到可验证的 MLIR 重写
featured: false
draft: false
tags:
  - Triton
  - MLIR
  - LLVM
  - C++
  - AI编译器
description: 沿四次提交排查标量与张量的类型错配、减法反向和匹配失败后残留的 IR。用同一个 Pattern 处理 Splat、Broadcast、混合类型和多结果，追踪 TableGen 注册、贪婪重写与 19 个测试函数。
---

写 `ReorderBroadcast` 时，我给新建的加法加了一道检查：`verify(addOp)`。加法没报错，编译器却指着原文件里一条完全合法的常量说：

```text
error: 'arith.constant' op failed to verify that all of {value, result} have same type
  %c = arith.constant dense<2.0> : tensor<4x8xf32>
       ^
note: see current operation: %0 = "arith.constant"() <{value = 2.000000e+00 : f32}> : () -> tensor<4x1xf32>
```

先别改输入文件。第一行源码写的是 `4x8`，最后一行却是 `4x1`。**诊断指向旧位置，出错的是重写刚造出来的新操作。** 修好这一处，换成减法，还有一种更麻烦的错误：所有类型都合法，答案却从 `-3` 变成了 `3`。

[上一篇上游源码精读](/posts/triton-reorder-broadcast/)从坐标映射解释了为什么能先算再广播。这次从自己写的失败版本出发，直到能独立回答三个问题：要构造什么类型？可以改动哪些值？怎样发现最后打印出来的程序掩盖了中途的错误？

实验使用 Triton 的中间表示（IR，编译器读写的程序形式），简称 TTIR。它建立在 MLIR 之上。MLIR 把一组相关的类型和操作组织成**方言**（Dialect）：`tt` 提供 Triton 的张量操作，`arith` 提供算术，`math` 提供数学函数。一次分析或变换程序的编译步骤叫 **Pass**。本文的 Pass 叫 `--lab-reorder-broadcast`，不要和上游的 `--triton-reorder-broadcast` 混用。

| 实验仓库提交 | 打开 `lib/Transforms/ReorderBroadcast.cpp` 时要找的变化 |
| --- | --- |
| `0d34cbba` | `ConstraintBasedSplatCombine` 开始认识均匀常量。为什么这里提取标量完全正确？ |
| `801b17bd` | 新增 `BroadcastAfterElementwisePattern` 和五个测试。移植到这里，为什么必须保留整个常量属性？ |
| `f84c01a4` | 把广播分支拆成先检查、后构造。还剩哪个分支会在失败时写入 IR？ |
| `1d1c3ee0` | 合并为 `ReorderElementwise`。一个结果变成两个结果时，哪两列必须一一配对？ |

开头的报错来自开发中的尝试，第二次提交已用 `resizeSplat` 修正了常量属性。后面还会区分哪些是历史调试输出，哪些是为了读懂代码手推的中间步骤。文末附完整 C++ 源文件和实验命令。

## 先用一列数确定目标程序

把下面的函数保存成 `row.mlir`。`tt.func` 定义函数，`@` 后是函数名，箭头后是返回类型。`%` 开头的名字代表 **SSA 值**：静态单赋值形式里，每个名字只定义一次，可以被多处读取。`tensor<4x1xf32>` 是四行一列的张量，每个元素是 32 位浮点数；单独的 `f32` 是一个标量。

```mlir
tt.func @broadcast_uniform_add(%a: tensor<4x1xf32>) -> tensor<4x8xf32> {
  %x = tt.broadcast %a : tensor<4x1xf32> -> tensor<4x8xf32>
  %c = arith.constant dense<2.0> : tensor<4x8xf32>
  %r = arith.addf %x, %c : tensor<4x8xf32>
  tt.return %r : tensor<4x8xf32>
}
```

读 `%r` 这一行：`arith.addf` 是操作（Operation，简称 Op），`%x` 和 `%c` 是它读取的两个操作数（Operand），`%r` 是结果（Result）。`addf` 做逐元素（Elementwise）加法：结果的第 `(i,j)` 项只读取两个输入的同一位置。这里没有把整行相加。

`tt.broadcast` 把长度为 1 的轴扩展，其他轴保持不变。对这一列，输出的 `(i,j)` 总是读输入的 `(i,0)`。`dense<2.0>` 描述每个位置都是 2 的常量。把 `%a` 取成 `[1, 2, 3, 4]` 这一列，追踪从 0 开始编号的第 2 行：

```text
原始：a[2,0] = 3 → 3 3 3 3 3 3 3 3 → 5 5 5 5 5 5 5 5
目标：a[2,0] = 3 → 3 + 2 = 5       → 5 5 5 5 5 5 5 5
```

目标程序的函数体如下。注意两条 `4x1`，缺一不可：`arith.addf` 不会像某些数组库一样隐式广播。

```mlir
%c = arith.constant dense<2.0> : tensor<4x1xf32>
%v = arith.addf %a, %c : tensor<4x1xf32>
%r = tt.broadcast %v : tensor<4x1xf32> -> tensor<4x8xf32>
tt.return %r : tensor<4x8xf32>
```

```graphviz
digraph G {
  node [shape=box,style=rounded,margin="0.26,0.12"];
  subgraph cluster_old {
    label="原始：先复制";
    a [label="a · 4×1"]; b [label="broadcast · 4×8"]; c [label="2 · 4×8"]; d [label="addf · 4×8"];
    a -> b -> d; c -> d;
  }
  subgraph cluster_new {
    label="目标：先计算";
    e [label="a · 4×1"]; f [label="2 · 4×1"]; g [label="addf · 4×1"]; h [label="broadcast · 4×8"];
    e -> g; f -> g -> h;
  }
}
```

两边都只有一条 `addf`，不同的是这一条指令在 IR 中描述了 32 次还是 4 次元素加法。逻辑加法减少 87.5%，输出仍有 32 个元素。真实 GPU 时间还取决于后续如何分配线程、复用寄存器和实现广播，不能据此报告八倍加速。

### 把数值例子变成一个可检查的条件

记 `p(i,j)=(i,0)`，它把输出坐标映射回源坐标。如果所有输入都能写成 `Xk[i,j] = xk[p(i,j)]`，那么对任一只依赖这些输入值、可安全减少重复求值次数的逐元素函数 `f`：

```text
R[i,j] = f(X0[i,j], X1[i,j], ...)
       = f(x0[p(i,j)], x1[p(i,j)], ...)
       = smallResult[p(i,j)]
```

最后一行恰好是一次广播。均匀值在任何坐标上都一样，所以能配合任意公共映射。如果所有输入都均匀，连行号也用不到，直接在标量上求值，再用 `tt.splat` 把一个标量铺满目标张量。不同输入不必彼此相等，例如一个铺满 2，另一个铺满 5。

反例是 `4×1` 和 `1×8` 各自广播到 `4×8`。前者取 `(i,0)`，后者取 `(0,j)`。若第一列是 `1,2,3,4`，第二个输入是行向量 `10,20,…,80`，结果左上角是 `11,21; 12,22`。行、列都在变，拿任意一边的小形状都无法表达它。**广播后的形状一致，只说明大加法能做，不说明小加法能做。** 本文要求源形状完全一致，足够实现这条规则；它不搜索更一般的公共中间形状。

## 第一次提交：从一个值找到它的来源

先看实验里叫 A2 的标量化路径。A3 则指刚才的小张量路径，这只是测试分组名。

```mlir
%a = tt.splat %x : f32 -> tensor<4xf32>
%c = arith.constant dense<[2.0, 2.0, 2.0, 2.0]> : tensor<4xf32>
%v = arith.mulf %a, %c : tensor<4xf32>
```

`%a` 在运行时才知道具体值，却能从 `tt.splat` 得知所有位置相同。`%c` 在编译时已经知道值，却根本没有 `tt.splat`。如果只按操作名匹配，会漏掉后一种证据。先沿第一条边往回走：

```cpp
Value operand = op->getOperand(0);              // %a
if (auto s = operand.getDefiningOp<triton::SplatOp>()) {
  Value src = s.getSrc();                       // %x
  Type srcType = src.getType();                 // f32
  bool isTensor = isa<TensorType>(srcType);      // false
}
```

`op` 是 `Operation *`，用 `->`；`s` 是包装具体操作的轻量句柄，用 `.`。`getDefiningOp<T>()` 问“定义这个值的是不是 T？”匹配失败返回空句柄。函数参数属于入口基本块的参数（BlockArgument，基本块是一段按顺序排列的操作），没有定义它的 Op。若拿到的是可能为空的裸指针，可用 `dyn_cast_or_null<T>(defOp)`。

容易写错的是 `if (s.getOperand()) return failure();`。这里测试的是 `Value` 句柄是否存在，既不是读 `%x` 的运行时数值，也不是问它是否为张量。即使 `%x` 的值为零，一个合法的输入句柄也非空。

### 能从 `tt.splat` 这个名字断定输入一定是标量吗？

要分开查两份源码。ODS（Operation Definition Specification）是 MLIR 描述操作的声明格式，TableGen 是读取这些声明并生成 C++ 的工具。实验版本 `include/triton/Dialect/Triton/IR/TritonOps.td` 中有：

```tablegen
def TT_SplatOp : TT_Op<"splat", [Pure,
                                 SameOperandsAndResultElementType,
                                 SameOperandsAndResultEncoding]> {
    let summary = "splat";
    let arguments = (ins TT_Type:$src);
    let results = (outs TT_Tensor:$result);
    let assemblyFormat = "$src attr-dict `:` type($src) `->` type($result)";
    let hasFolder = 1;
}
```

`$src` 给输入命名，对应生成的 `getSrc()`。沿 `TritonTypes.td` 继续查，`TT_Type` 是 `TT_FloatLike`、`TT_IntLike`、`TT_PtrLike` 的并集，包含相应标量和有秩张量。结果约束 `TT_Tensor` 更窄。元素类型一致、编码一致都不等于“输入必须为标量”。而上游 Python 前端 `python/triton/language/semantic.py` 的 `splat` 明确检查：

```python
assert not value.type.is_block(), "Cannot splat a block tensor"
```

前端生成什么、单个 ODS 约束接受什么、后端能把什么转换成可执行指令，是三个问题。不能从第一个类型约束推断整个编译链支持张量输入。`1d1c3ee0` 直接使用 `s.getSrc()`，依赖标量来源约定。若要处理手写 IR，可在**第一轮匹配**的 Splat 分支加一道保护，而不是在已经创建新操作后才拒绝：

```cpp
if (auto s = operand.getDefiningOp<triton::SplatOp>()) {
  if (isa<TensorType>(s.getSrc().getType()))
    return failure();
  continue;
}
```

`tensor<f32>` 是零维张量，`tensor<1xf32>` 是一维单元素张量，两者都不是 `f32`。反过来，限定 `isa<IntegerType, FloatType>` 又会排除 `!tt.ptr<f32>` 这样的标量指针。更多生成代码的查法见 [Splat、ODS Getter 与验证调用链](/posts/mlir-dense-splat-ods/)。

### 第二条边：常量的属性不是乘法的操作数

```cpp
auto dense = dyn_cast<DenseElementsAttr>(constOp.getValue());
if (!dense || !dense.isSplat())
  return failure();
auto scalar = dense.getSplatValue<TypedAttr>();
```

`getValue()` 的名字容易误导：这里取到的是属性（Attribute，附在操作上的编译期信息），不是 `%c`。`DenseElementsAttr` 描述稠密元素数据，`isSplat()` 询问其是否为单一重复值表示。只把末项改成 `3.0`，就不能再提取一个值代表全部位置。对 `%x=5`，正确结果是 `[10,10,10,15]`，取首项会丢掉 15。

`TypedAttr` 表示自带类型的属性，不保证是张量。这个例子提取的是浮点属性 `2.0 : f32`，既不是宿主 C++ 的 `float`，也不是 SSA 值。将属性变成能接到乘法输入端的值，要**物化**：创建一个产生该值的操作。以下代码只在所有输入匹配成功后执行：

```cpp
auto c = arith::ConstantOp::create(rewriter, constOp.getLoc(), scalar);
scalarOperands.push_back(c.getResult());
```

对应的标量化结果是：

```mlir
%two = arith.constant 2.0 : f32
%product = arith.mulf %x, %two : f32
%v = tt.splat %product : f32 -> tensor<4xf32>
```

这里没有在编译期算出 `%product`，因为 `%x` 仍未知。减少重复计算和提前算出常量是两件事。

## 第二次提交：同一段代码搬到广播分支，为什么报错？

回到 `row.mlir`。处理 `%x` 得到 `%a : tensor<4x1xf32>`，所以另一个操作数也必须是 `tensor<4x1xf32>`。如果照搬 A2 的 `getSplatValue<TypedAttr>()`，再显式指定张量结果，就拼出了诊断中这条通用格式的 IR：

```mlir
%0 = "arith.constant"() <{value = 2.000000e+00 : f32}> : () -> tensor<4x1xf32>
```

引号里是操作名，空括号表示没有输入，`<{...}>` 中的 `value` 是常量内容，最后的 `() -> ...` 列出输入和结果类型。验证器（Verifier）按操作定义检查合法性。`arith.constant` 要求 `value` 的类型和结果类型相同；数值恰巧相同不够。`getLoc()` 把原操作的源码位置传给新操作，这就是报错箭头仍指向原常量的原因。

```mermaid
flowchart TD
  A["均匀属性：4×8 个 f32，值为 2"] --> B{"在哪里计算？"}
  B -->|标量| C["getSplatValue：2.0，类型 f32"]
  B -->|小张量| D["resizeSplat：4×1 个 f32，值仍为 2"]
  C --> E["constant 的结果是 f32"]
  D --> F["constant 的结果是 4×1 张量"]
```

修复有两种写法。若已有标量，可以用单元素列表重新构造均匀属性；若保留了原来的 `dense`，直接调整它的形状。下面是二选一，不要创建两份常量。

```cpp
auto smallTy = referenceTy.clone(dense.getElementType());
// 方案一：从一个元素构造均匀属性。
auto elem = dense.getSplatValue<TypedAttr>();
auto rebuilt = DenseElementsAttr::get(smallTy, ArrayRef<Attribute>{elem});
// 方案二：已知 dense.isSplat()，从原属性直接得到目标属性。
auto resized = dense.resizeSplat(smallTy);
auto c = arith::ConstantOp::create(rewriter, loc, resized);
```

为什么不是 `reshape`？`4×8 → 8×4` 可以保留原来的 32 个元素；`4×8 → 4×1` 只有 4 个位置，普通 `reshape` 不知道该丢掉哪些元素。`resizeSplat` 利用的是“无论需要多少项，都是同一个值”这个额外条件。它保留元素类型，不负责把 `f32` 转为 `i1`。

### 为什么 `verify(addOp)` 没能拦住它？

加法的两个输入**声明**为 `tensor<4x1xf32>`，结果也是这个类型。从加法看，要求已满足。验证一个操作及其嵌套内容，并不会沿每条输入边回溯验证同一基本块中排在它之前的兄弟操作。验证包含两者的整个模块才会检查到那条坏常量。可以给优化器加 `--mlir-print-op-generic` 查看上述通用形式；`--verify-each` 在各 Pass 之后验证，并不是在每次 `create` 后验证。

再想一步：即使新常量也通过了验证，下面三种错误仍需不同的办法发现。

### 错误一：分类收集把减法反了过来

`801b17bd` 先收集广播源，再追加 Splat，最后追加常量。用加法验证时很容易漏过顺序变化。把常量放在减号左边：

```mlir
%c = arith.constant dense<2.0> : tensor<4x8xf32>
%x = tt.broadcast %a : tensor<4x1xf32> -> tensor<4x8xf32>
%r = arith.subf %c, %x : tensor<4x8xf32>
```

| 时刻 | 槽位 0 | 槽位 1 | 当 `a[i,0]=5` 时 |
| --- | --- | --- | --- |
| 原始 | `%c` | `%x` | `2-5=-3` |
| 分组再拼接 | `%a` | `%smallC` | `5-2=3` |
| 按原下标重建 | `%smallC` | `%a` | `2-5=-3` |

两条减法类型完全一样。验证器不比较新旧程序是否等价。`divf` 的分子分母、`cmpf` 的左右值、`select` 的真假分支也都有位置语义。保留顺序比事后判断每个操作是否允许交换更简单。

### 错误二：想改一个使用点，却替换了整个定义

产生一个值的操作叫生产者（Producer），读取它的操作叫使用者（User）。一个操作数槽位对这个值的一次引用叫 Use。比如 `mulf %c, %c` 是一个使用者、两个使用点。沿定义找所有使用点叫 Def-Use，沿操作数反查定义叫 Use-Def。

假设 `%c` 同时给上面的减法和另一条大张量乘法使用，乘法的另一边 `%b` 是普通张量参数，不能缩小。图中箭头从定义指向使用者。

```graphviz
digraph Uses {
  node [shape=box,style=rounded,margin="0.26,0.12"];
  subgraph cluster_before {
    label="重写前：共享一个定义";
    c [label="常量 4×8"]; x [label="广播 4×8"]; b [label="b 4×8"];
    s [label="subf 4×8"]; m [label="mulf 4×8"];
    c -> s [label="左"]; x -> s [label="右"]; c -> m; b -> m;
  }
  subgraph cluster_after {
    label="重写后：只为减法新建小常量";
    nc [label="新常量 4×1"]; a [label="a 4×1"]; ns [label="subf 4×1"]; out [label="广播 4×8"];
    oc [label="原常量 4×8"]; ob [label="b 4×8"]; om [label="mulf 4×8"];
    nc -> ns [label="左"]; a -> ns [label="右"]; ns -> out; oc -> om; ob -> om;
  }
}
```

`replaceOpWithNewOp<...>(oldOp, ...)` 可以近似理解为先创建，再用新结果替换旧结果的全部使用并删除旧操作。传入 `constOp` 就会动到乘法，跨类型替换还可能触发断言。即使只有一个使用者，直接替换也可能暂时破坏类型关系。正确做法是用 `create` 为当前计算新建小常量或小 Splat，最后只对本次匹配的**根操作**（这里是 `subf`）调用 `replaceOp`，交出去的结果仍是 `4×8`。旧生产者若没有剩余使用且可安全删除，再由死代码消除（DCE）清理。

### 错误三：把 C++ 的 cast 当作一次数据转换

另一个调试现场是 `SIGABRT`（进程主动中止）。取出 `broadcast` 和 `splat` 的源之后，同一个 `SmallVector<Value>` 里依次装着 `%arg0 : tensor<4x1xf32>` 和 `%arg1 : f32`。容器只保证两者都是 `Value`，不保证它们的 MLIR 类型相同。

```cpp
for (Value v : tensorOperands) {
  auto ty = cast<RankedTensorType>(v.getType()); // 第二次迭代违背前提
}
```

`isa<T>(t)` 只问是不是；`dyn_cast<T>(t)` 在不匹配时返回空句柄；`cast<T>(t)` 表示调用者已经证明它是 T。启用断言时，最后一种遇到 `f32` 就会中止。关闭断言也不会让错误的转换合法。这三个操作都不产生新 IR。

```cpp
// 先取得目标类型，再创建真正产生新值的操作。
auto ty = RankedTensorType::get({4, 1}, scalar.getType());
Value small = triton::SplatOp::create(rewriter, loc, ty, scalar);
```

```mlir
%small = tt.splat %arg1 : f32 -> tensor<4x1xf32>
%v = arith.addf %arg0, %small : tensor<4x1xf32>
%r = tt.broadcast %v : tensor<4x1xf32> -> tensor<4x8xf32>
```

即使能造出 `tensor<1xf32>`，它也不是左边要求的 `tensor<4x1xf32>`。如果用 `for (Value &v : values)` 改写临时向量，引用让赋值落回槽位；`for (Value v : values)` 只改副本。两者都不会自动更新原 IR 里的使用点。最终实现直接按序向新向量追加，避开了这个歧义。

## 第三次提交：把匹配和构造之间的界线画出来

MLIR 把一次局部变换封装成重写模式（RewritePattern）。驱动器挑一个候选根操作，调用 `matchAndRewrite`，让模式通过 `PatternRewriter` 这个编辑器通知框架有哪些插入、替换和删除。返回的 `LogicalResult` 只有成功与失败两种含义。**`failure()` 是“这条规则不适用，IR 没变”，不是请求框架撤销修改。**

`f84c01a4` 的广播路径先遍历全部操作数，记录 `referenceTy`，遇到不满足约束的输入就退出。第二轮才按原顺序创建操作。这样不仅保序，还解决了“常量在前、广播在后，看到常量时并不知道目标形状”的问题。

```mermaid
flowchart TD
  A["候选逐元素操作"] --> B{"输入来源都可解释？"}
  B -->|否| X["failure：未写入 IR"]
  B -->|是| C{"存在广播？"}
  C -->|有| D{"源形状一致且适合缩小？"}
  D -->|否| X
  D -->|是| E["目标：共同的小张量"]
  C -->|无| F["目标：标量"]
  E --> G{"所有原输入和结果兼容？"}
  F --> G
  G -->|否| X
  G -->|是| H["从这里开始写 IR：按原顺序构造输入"]
  H --> I["创建计算，逐个恢复结果，再替换根操作"]
```

图中无广播的分支是第四次提交才合并进来的。第三版单独的广播模式在 `!referenceTy` 时必须退出。早先用 `tensorOperands.front()`，若遇到全是均匀值的输入，广播源向量为空；不能指望另一条规则一定先抢走这个候选。还有一种常见笔误：把 `return failure()` 放在 `if (broadcast) { ... }` 后面但仍在循环体内，漏掉 `continue`，匹配成功也会在第一轮退出。

### 现场复盘：最后的 IR 没有多余常量，能证明匹配干净吗？

用普通张量参数挡住第二个输入。保存为 `miss.mlir`：

```mlir
tt.func @constant_block_argument(%b: tensor<4xf32>) -> tensor<4xf32> {
  %c = arith.constant dense<2.0> : tensor<4xf32>
  %r = arith.subf %c, %b : tensor<4xf32>
  tt.return %r : tensor<4xf32>
}
```

旧标量化模式先从 `%c` 提取 2，立即创建常量，然后才看到 `%b`。`%b` 可能是 `[1,2,3,4]`，无法还原为单个数。使用支持 LLVM 调试日志的构建运行：

```bash
build/ttir-opt --lab-reorder-broadcast --debug-only=greedy-rewriter miss.mlir 2>&1
```

下面摘自修复前的调试记录，略去地址和日志前缀。要读的是同一对花括号内发生的事件：

```text
* Pattern {anonymous}::ConstraintBasedSplatCombine : 'arith.subf -> ()' {
    ** Insert : 'arith.constant'
} -> failure : pattern failed to match
```

修复后：

```text
* Pattern {anonymous}::ReorderElementwise : 'arith.subf -> ()' {
} -> failure : pattern failed to match
```

两次都是失败，**第二次失败才是正确行为**。第一次插入的无用常量可能稍后被 DCE 清掉。仅看最终文本会错过这条证据。先 `create(state)`、再 `verify`、出错时 `eraseOp` 也不构成事务：它只删掉最后那个操作，先前插入的常量和替换的使用点都不会一起恢复，验证器还可能已经发出错误诊断。

## 第四次提交：读懂统一模式的每一道检查

### 谁会进入 `matchAndRewrite`？

```cpp
struct ReorderElementwise : OpTraitRewritePattern<OpTrait::Elementwise> {
  explicit ReorderElementwise(MLIRContext *ctx) : OpTraitRewritePattern(ctx) {}
  // ...
};
```

Trait 是操作声明自己具有的公共性质。这里把“逐元素”写进基类模板参数，不再从 `MatchAnyOpTypeTag()` 开始逐个手查。`explicit` 避免从上下文指针隐式构造模式；冒号后调用基类构造函数。`MLIRContext` 是管理已注册方言、类型和属性等对象的上下文。

| 想按什么选根操作 | 合适的入口 |
| --- | --- |
| 指定一个名字，如浮点加法 | `OpRewritePattern<arith::AddFOp>` |
| 声明了某种性质 | `OpTraitRewritePattern<OpTrait::Elementwise>` |
| 提供某组可调用的方法，即接口 | `OpInterfaceRewritePattern<某接口>` |
| 任意操作，再自行过滤 | `RewritePattern(MatchAnyOpTypeTag(), ...)` |

接下来还有独立检查：

```cpp
if (!op->getNumOperands() || !op->getNumResults() || op->getNumRegions() ||
    !isMemoryEffectFree(op))
  return failure();
```

没有输入就没有来源可缩小；没有结果就不能取 `getResult(0)`。Region 是操作内部包含基本块的区域，例如循环体。这里重建操作时不会复制内部程序，故拒绝带区域的根。`isMemoryEffectFree` 要求能确认没有内存效果。`tt.extern_elementwise` 可以表示逐元素调用外部函数，`pure = false` 的测试要求保留大张量调用。每项的返回值相同也不意味着能减少带副作用的调用次数。

反向例子是把整列求和：即使没有内存效果，改变重复项数量也会改变总和。逐元素性和内存效果检查不能互相替代。`Elementwise` 也不自动承诺同名操作接受标量；移植到新方言时要看 `Scalarizable`（是否可换成标量形式）、`Tensorizable`（反方向构造张量形式）以及具体操作的类型和属性限制。`isMemoryEffectFree` 不是任意上下文都可提前执行的证明。本实验没有为所有方言证明通用合法性。

### 第一轮：记住原始位置，不创建新操作

```cpp
RankedTensorType srcTy;
SmallVector<DenseElementsAttr> constants(op->getNumOperands());
for (auto [i, operand] : llvm::enumerate(op->getOperands())) {
  if (!isa<RankedTensorType>(operand.getType()))
    return failure();
  if (auto b = operand.getDefiningOp<triton::BroadcastOp>()) {
    auto ty = b.getSrc().getType();
    if (!ty.hasStaticShape() || ty.getEncoding() ||
        (srcTy && srcTy.getShape() != ty.getShape()))
      return failure();
    srcTy = ty;
  } else if (!operand.getDefiningOp<triton::SplatOp>() &&
             (!matchPattern(operand, m_Constant(&constants[i])) ||
              !constants[i].isSplat())) {
    return failure();
  }
}
```

`RankedTensorType srcTy;` 默认是空句柄，不是零维张量。循环结束仍为空，说明没有广播，所有输入都得能还原成标量。每次遇到合法广播都会执行 `srcTy = ty`，所以保存的是**最后一个**广播源的类型。为什么不是第一个也没关系？之前已经逐一确认形状相同，后续又会单独替换元素类型。

`SmallVector` 是 LLVM 的小向量，少量元素可存放在对象内部。这里传入 `N` 构造出 N 个默认空属性槽；`reserve(N)` 只留容量，长度仍是 0，不能写 `constants[i]`。`llvm::enumerate` 给出下标和值，`auto [i, operand]` 是 C++ 结构化绑定。常量若在槽 0、广播在槽 1，缓存就是 `[dense, 空]`，不会把常量移到末尾。

`m_Constant(&constants[i])` 构造匹配器，传入地址是为了把匹配出的属性写回这个槽位。槽位类型要求结果能作为 `DenseElementsAttr` 取出。把紧凑的 `else if` 展开，在已经排除广播之后相当于：

```cpp
if (operand.getDefiningOp<triton::SplatOp>())
  continue;
if (!matchPattern(operand, m_Constant(&constants[i])))
  return failure();
if (!constants[i].isSplat())
  return failure();
```

`&&` 左边为假就不求右边，`||` 左边为真也不求右边。这种短路求值既绕过了 Splat，又保证匹配失败后不会访问空属性。比直接识别 `arith::ConstantOp` 更抽象，但不是对任意表达式求值的解释器。

### `getShape()` 比较什么？为什么还要 `hasStaticShape()`？

秩（Rank）是维度个数，形状（Shape）是各维长度的有序列表。`tensor<2x1x128xf32>` 的 `getRank()` 是 3，`getDimSize(1)` 是 1，`getNumElements()` 是 256。`getShape()` 返回 `ArrayRef<int64_t>`，即不拥有底层数组的只读视图，类似 `std::span<const int64_t>`。`==` 比较长度和各个维度，不是比较两个指针。这里存储由类型持有，不能把这个习惯照搬到已销毁的局部向量上。

| MLIR 类型 | 秩 | `hasStaticShape()` | 说明 |
| --- | --- | --- | --- |
| `tensor<4x8xf32>` | 2 | true | 所有维度编译期已知 |
| `tensor<?x8xf32>` | 2 | false | 第一维到运行时才知道 |
| `tensor<*xf32>` | 未知 | 不能当作 `RankedTensorType` 调用 | 连维度个数都没确定 |
| `tensor<f32>` | 0 | true | 维度列表为空，仍是张量 |

`[2,4]` 和 `[4,2]` 秩相同、总数相同，形状不同。反过来，两份 `[?,1]` 的类型视图可能逐项相等，因为 `?` 都用 `ShapedType::kDynamic` 标记。这不能单独证明两个运行时长度相同。并且 `DenseElementsAttr` 需要静态形状，即使物理上只需存一份 2，也不能把它制成 `dense<2.0> : tensor<?x1xf32>`。这些是通用 MLIR 类型例子，不表示本版 TTIR 接受所有这些输入。**`clone` 本身不要求静态形状**，是这条变换选择了静态范围。

如果已经收集好一组确认为有秩张量的广播源，也可以这样检查：

```cpp
if (sources.empty())
  return failure();
auto shapes = llvm::map_range(sources, [](Value v) {
  return cast<RankedTensorType>(v.getType()).getShape();
});
if (!llvm::all_equal(shapes))
  return failure();
```

`map_range` 在迭代时才投影出形状，不需要中间向量。空范围没有反例，却也没有可供后面取用的参考类型，所以仍需检查非空。更多例子见 [LLVM STLExtras 与 C++ Ranges](/posts/llvm-stlextras-cpp-ranges-mlir/)。

### `referenceTy.clone(operandTy.getElementType())` 到底改了谁？

**两个原类型都没改。** 对这里的有秩张量，可以把它展开为：

```cpp
auto newTy = RankedTensorType::get(referenceTy.getShape(),
                                   operandTy.getElementType(),
                                   referenceTy.getEncoding());
```

```graphviz
digraph Clone {
  node [shape=box,style=rounded,margin="0.26,0.12"];
  a [label="referenceTy\n4×1 · f32"]; b [label="operandTy\n4×8 · i1"];
  c [label="newTy\n4×1 · i1"];
  a -> c [label="  形状、编码  "]; b -> c [label="  元素类型  "];
}
```

`clone` 的接收者提供模板，参数替换元素类型。它没有给旧值改类型、创建计算或分配 GPU 内存。如果参数仍是 `f32`，在同一上下文里相同的张量类型会复用底层存储（类型唯一化），所以普通加法里看起来什么都没变。反过来从 `operandTy` 出发只替换形状，保留的是 `operandTy` 的编码，两种写法在有编码时未必等价。

**编码（Encoding）** 是张量类型的可选属性，具体意义由方言定义。进入 TritonGPU 的中间表示 TTGIR 后，它可以描述逻辑坐标与线程、寄存器的对应关系。举一个 GPU 分块布局的示意，`#blocked` 是给属性起的别名，不是实验工具需要解析的输入：

```mlir
#blocked = #ttg.blocked<{
  sizePerThread = [1, 1], threadsPerWarp = [4, 8],
  warpsPerCTA = [1, 1], order = [1, 0]
}>
```

一个 Warp 是协同执行的一组线程，这里取 32 个；CTA 是一个线程块。此例每线程基础块为 `1×1`，线程排列 `4×8`，每块一个 Warp，第 1 维先变化。若线程号为 `t`，按列号先变的示意是 `(t/8, t%8)`，按行号先变则是 `(t%4, t/4)`，除法取整数商。线程 5 分别负责 `(0,5)` 和 `(1,1)`。仅看 `4×8` 根本推不出这一点。

再把每线程块改为 `[1,4]`，每 Warp 仍 `[4,8]`，每 CTA 为 `[2,1]`，逐维相乘得到 Warp 基础块 `4×32`、CTA 基础块 `8×32`。这是基础覆盖范围，不等于任意实际张量都恰好这么大。实验版 `TT_BroadcastOp` 的说明还要求结果布局投影回源形状后满足兼容关系，不能靠广播偷偷在线程间搬数据。复制一个编码并不能证明新组合合法，因此这里对广播路径保守跳过带编码类型。

### 已经比较过源形状，为什么又有 `compatible`？

```cpp
auto outTy = dyn_cast<RankedTensorType>(op->getResult(0).getType());
if (!outTy || (srcTy && (!outTy.hasStaticShape() ||
                         outTy.getShape() == srcTy.getShape())))
  return failure();
auto compatible = [&](Type type) {
  auto ty = dyn_cast<RankedTensorType>(type);
  return ty && ty.getShape() == outTy.getShape() &&
         (!srcTy || !ty.getEncoding());
};
if (!llvm::all_of(op->getOperandTypes(), compatible) ||
    !llvm::all_of(op->getResultTypes(), compatible))
  return failure();
```

`outTy` 是**原操作第一个结果**的类型。非空 `srcTy` 表示小张量路径，这时原结果必须静态，而且与源形状不同，否则没有缩小。`[&]` 是按引用捕获外部变量的 Lambda（匿名函数），这里读取 `srcTy` 和 `outTy`。把 `compatible` 当作对单个类型回答是或否的谓词，`all_of` 遇到第一个否就停止。两个范围用的是“任一范围没有全部通过，就失败”。

| 检查地点 | `broadcast_select` 中实际读取的对象 | 需要证明的事实 |
| --- | --- | --- |
| `b.getSrc().getType()` | 小掩码和小数据 | 两个源都用 `[4,1]`，可以共用坐标映射 |
| `getOperandTypes()` | 大掩码、大数据、大 Splat | 三个原输入都是 `[4,8]` 的有秩张量 |
| `getResultTypes()` | 原始选择结果 | 输出也在 `[4,8]` 上；多结果时每一个都检查 |

`!srcTy || !ty.getEncoding()` 等价于“有广播且有编码时拒绝”。纯标量化路径没有借此禁止编码，也没有同样的静态形状门槛。这句话只说明该条件放行，不保证其他约束放行。输入的有秩检查与前一轮有重复；常见合法逐元素操作本来就保证许多形状关系。显式检查便于看清后续 `cast` 的前提。相比之下，**原始操作合法无法替你证明多个广播的源形状相同**。

## 跟着一次 select 和一次双结果加法走完第二轮

`arith.select` 是逐项条件选择：掩码为真取第二个输入，否则取第三个。`i1` 是一位整数，常用作布尔值。用这个例子比纯 `f32` 加法更容易发现类型错误。

```mlir
%m = tt.broadcast %mask : tensor<4x1xi1> -> tensor<4x8xi1>
%x = tt.broadcast %a : tensor<4x1xf32> -> tensor<4x8xf32>
%y = tt.splat %b : f32 -> tensor<4x8xf32>
%r = arith.select %m, %x, %y : tensor<4x8xi1>, tensor<4x8xf32>
```

第一轮结束时 `srcTy` 是 `%a` 的 `tensor<4x1xf32>`。第二轮用同一个类型函数处理所有输入和结果：

```cpp
auto reducedType = [&](RankedTensorType ty) -> Type {
  if (srcTy)
    return srcTy.clone(ty.getElementType());
  return ty.getElementType();
};
```

`-> Type` 指定公共返回类型，既能表示张量也能表示标量。逐槽演算：

| 槽位 | 目标类型 | 真正追加到新操作的值 |
| --- | --- | --- |
| 0 掩码 | `tensor<4x1xi1>` | 直接取 `%mask`，不用创建操作 |
| 1 真值 | `tensor<4x1xf32>` | 直接取 `%a` |
| 2 假值 | `tensor<4x1xf32>` | 从 `%b` 新建小 Splat |
| 结果 0 | `tensor<4x1xf32>` | 新 `select` 的结果，随后广播 |

```mlir
%small = tt.splat %b : f32 -> tensor<4x1xf32>
%v = arith.select %mask, %a, %small : tensor<4x1xi1>, tensor<4x1xf32>
%r = tt.broadcast %v : tensor<4x1xf32> -> tensor<4x8xf32>
```

如果假值换成均匀常量，第二轮读取 `constants[2]`。最终源码先提取标量属性，再在 `srcTy` 非空时用 `resizeSplat` 的结果覆盖它。后者读取的是原始 `constants[i]`，不是刚提取的标量。纯标量路径则直接保留那个标量属性。

### 不知道具体操作类，如何保留比较谓词？

`arith.cmpf ogt` 比较浮点数，`ogt` 表示两个值有序（均非 NaN）且左边大于右边。输入是 `f32`，结果是 `i1`。把两个 Splat 拆掉后应得到：

```mlir
%ok = arith.cmpf ogt, %x, %limit : f32
%mask = tt.splat %ok : i1 -> tensor<8xi1>
```

不能写死 `AddFOp::create`，也不能拿第一个输入类型作结果类型。先把所有结果类型逐一映射，再填入通用的操作构造描述 `OperationState`：

```cpp
SmallVector<Type> types;
for (Type type : op->getResultTypes())
  types.push_back(reducedType(cast<RankedTensorType>(type)));
OperationState state(op->getLoc(), op->getName(), operands, types,
                     op->getAttrs());
Operation *reduced = rewriter.create(state);
```

位置用于诊断，名称决定仍是 `arith.cmpf`，新操作数和结果类型决定计算大小，原属性保留 `ogt` 等语义。上游辅助函数 `cloneWithNewArgsAndResultTypes` 用 `addOperands`、`addTypes`、`addAttributes` 分步做同类工作。这里不是完整深拷贝；若新方言有依赖维度的属性、自定义属性存储或特殊结构，就要另行审核，不能因为同名就盲目重建。

### 为什么不能只取 `getResult(0)`？

`arith.addui_extended` 做无符号加法，同时报告是否进位。例如用 32 位表示 `4294967295 + 1`，低 32 位是 0，进位是 1。若调用方只要进位，返回第一个结果就错了。

```mlir
%x = tt.splat %a : i32 -> tensor<4xi32>
%y = tt.splat %b : i32 -> tensor<4xi32>
%s, %c = arith.addui_extended %x, %y : tensor<4xi32>, tensor<4xi1>
tt.return %s, %c : tensor<4xi32>, tensor<4xi1>
```

```mlir
%sum, %carry = arith.addui_extended %a, %b : i32, i1
%s = tt.splat %sum : i32 -> tensor<4xi32>
%c = tt.splat %carry : i1 -> tensor<4xi1>
tt.return %s, %c : tensor<4xi32>, tensor<4xi1>
```

`llvm::zip(reduced->getResults(), op->getResultTypes())` 把第 0 个新值与第 0 个旧类型配对，再处理第 1 对。前面每读一个旧结果就生成一个新类型，因此两列必须等长。普通 `zip` 只走公共前缀，若希望在调试构建里强调这个前提，可改用 `zip_equal`。最后 `rewriter.replaceOp(op, results)` 按位置替换全部旧结果并删除旧根。上游版本按结果调用 `replaceAllUsesWith`，替换使用本身不等于删除原操作。

`broadcast_extended` 刻意只返回进位。模式仍为每个结果构造恢复操作，但无使用者的和对应的广播可被清理。最后输出里只有一个广播，不能倒推原始加法只有一个结果。

## 三次 getCanonicalizationPatterns 到底添加了几个模式？

到这里，手写的规则只认三种直接来源：广播、Splat 和均匀常量。先预测下面的加法能不能匹配。`tt.expand_dims` 在从 0 开始编号的 `axis` 处插入一个长度为 1 的维度，不增加元素数。

```mlir
tt.func @hidden(%a: f32, %b: f32) -> tensor<4x1xf32> {
  %s = tt.splat %a : f32 -> tensor<4xf32>
  %e = tt.expand_dims %s {axis = 1 : i32} : tensor<4xf32> -> tensor<4x1xf32>
  %t = tt.splat %b : f32 -> tensor<4x1xf32>
  %r = arith.addf %e, %t : tensor<4x1xf32>
  tt.return %r : tensor<4x1xf32>
}
```

在这份原始 IR 上，`%e.getDefiningOp()` 所代表的直接定义是 `tt.expand_dims`。人眼能再向上看一层，当前模式不会。解决办法是复用方言的**规范化**（Canonicalization）规则，把等价写法整理成更容易识别的形式。

```cpp
RewritePatternSet patterns(ctx);
triton::BroadcastOp::getCanonicalizationPatterns(patterns, ctx);
triton::ExpandDimsOp::getCanonicalizationPatterns(patterns, ctx);
triton::ReshapeOp::getCanonicalizationPatterns(patterns, ctx);
patterns.add<ReorderElementwise>(ctx);
```

三次调用通过 `RewritePatternSet &` 引用向**同一集合**追加规则，此时没有遍历或修改任何一条 IR。规范化是可选能力，优点是了解操作语义的方言维护规则，Pass 选择需要的部分，不必把每一种视图操作都塞进 `ReorderElementwise`。

### 两条源码路径：手写注册，还是手写回调？

在实验仓库的 `TritonOps.td` 搜索 `hasCanonical`。`TT_BroadcastOp` 设 `hasCanonicalizer = 1`，生成类声明注册入口，开发者在 `lib/Dialect/Triton/IR/Ops.cpp` 实现它：

```cpp
void BroadcastOp::getCanonicalizationPatterns(RewritePatternSet &results,
                                              MLIRContext *context) {
  results.add<BroadcastSplatPattern, BroadcastBroadcastPattern>(context);
}
```

再搜两个类名，会在同目录 `Canonicalize.td` 里找到定义。这里手写的是**注册函数**，两个模式本身来自声明式规则生成，不必再找两个手写的 C++ 类。`Pat` 左侧是待匹配的树，右侧是替换树，`$x` 在两边指向同一个捕获值：

```tablegen
def BroadcastSplatPattern :
    Pat<(TT_BroadcastOp (TT_SplatOp $x)),
        (TT_SplatOp $x)>;

def BroadcastBroadcastPattern :
    Pat<(TT_BroadcastOp (TT_BroadcastOp $x)),
        (TT_BroadcastOp $x)>;
```

`TT_ExpandDimsOp` 和 `TT_ReshapeOp` 则设 `hasCanonicalizeMethod = 1`。开发者实现接收具体操作与编辑器的静态回调，返回这一次是否改写成功。下面摘出一个分支：

```cpp
// ExpandDimsOp::canonicalize(ExpandDimsOp op, PatternRewriter &rewriter)
if (auto splat = dyn_cast<SplatOp>(definingOp)) {
  rewriter.replaceOpWithNewOp<SplatOp>(op, op.getType(), splat.getSrc());
  return success();
}
```

注意被替换的是 `op`，即外层 `expand_dims`，不是内层 `splat`。目标类型来自外层，输入来自内层。TableGen 生成的注册入口将 `canonicalize` 作为一个模式交给集合。可以在构建目录查证，不用猜生成函数的具体拼写：

```bash
rg -n 'hasCanonicalizer|hasCanonicalizeMethod' include/triton/Dialect/Triton/IR/TritonOps.td
rg -n 'BroadcastSplatPattern|BroadcastBroadcastPattern|::canonicalize' lib/Dialect/Triton/IR
rg --no-ignore -n -A5 '(ExpandDimsOp|ReshapeOp)::getCanonicalizationPatterns' build -g '*.cpp.inc'
```

```mermaid
flowchart TD
  B["Broadcast：手写注册入口"] --> P["① BroadcastSplatPattern"]
  B --> Q["② BroadcastBroadcastPattern"]
  E["ExpandDims：生成注册入口"] --> R["③ canonicalize，两个分支"]
  S["Reshape：生成注册入口"] --> T["④ canonicalize，三个分支"]
  L["Pass 自己注册"] --> U["⑤ ReorderElementwise，两条路径"]
  P --> V["同一个 RewritePatternSet"]
  Q --> V
  R --> V
  T --> V
  U --> V
```

所以本版本三次调用加入 `2+1+1=4` 个模式，加上实验模式共 **5 个**。对照的上游 `lib/Dialect/Triton/Transforms/ReorderBroadcast.cpp` 将最后一个拆成 `MoveSplatAfterElementwisePattern` 与 `MoveBroadcastAfterElementwisePattern`，共 **6 个**。上游注释提到未处理多个广播，但应继续看 `seenBroadcast` 后的实际比较：它拒绝的是源形状不一致，多个同源形状输入可以通过。

独立模式可以在构造函数支持时分别指定 `PatternBenefit`（驱动器选择候选规则时使用的收益优先级），设置调试名称、携带配置，或在可见范围内单独复用。一个 `canonicalize()` 内部的多个 `if` 共享调度入口，先检查哪条由函数体决定。别把回调内部的分支数当成驱动器能单独调度的对象数。

### 四个规范化模式，七种主要变换

用 `B` 表示广播，`S` 表示 Splat，`E` 表示插入单位维，`R` 表示 `reshape`（重新组织形状）。从括号最里面向外读。简写省略了目标类型，最外层结果仍需保持原类型。

| 原来 | 改写后 | 具体理由或限制 |
| --- | --- | --- |
| `B(S(x))` | `S(x)` | 标量可以直接铺满最终形状 |
| `B(B(x))` | `B(x)` | `1×1 → 4×1 → 4×8` 可跳过中间形状 |
| `E(S(x))` | `S(x)` | 可以直接铺成插入单位维后的形状 |
| `E(B(x))` | `B(E(x))` | 在源形状同一轴插入 1；若带布局，必须成功推导新编码 |
| `R(E(x))` | `x` | 不允许重排且最终类型和原输入类型完全相同 |
| `R(R(x))` | `R(x)` | 合并时 `allowReorder` 取内外两者的逻辑或 |
| `R(S(x))` | `S(x)` | 均匀值直接铺到最终形状 |

本版 `ReshapeOp::canonicalize` 在外层设置 `efficient_layout` 时提前退出，表中后三行都受此限制。`ExpandDimsOp::canonicalize` 则会在有源编码时调用布局推导接口的 `inferExpandDimsOpEncoding`，失败就跳过。这也说明“实验模式不碰带编码的广播”不等于“整个 Pass 不会改任何带编码操作”。

回到 `@hidden`，先应用第三行，再应用自己的模式。以下是逻辑步骤，不是对驱动器访问次序的要求：

```mlir
// 第一步后，两个直接定义都是 Splat。
%u = tt.splat %a : f32 -> tensor<4x1xf32>
%t = tt.splat %b : f32 -> tensor<4x1xf32>
%r = arith.addf %u, %t : tensor<4x1xf32>
```

```mlir
// 第二步后，四个位置共用一次标量加法。
%v = arith.addf %a, %b : f32
%r = tt.splat %v : f32 -> tensor<4x1xf32>
tt.return %r : tensor<4x1xf32>
```

再看第四行，交换两个操作的位置没有减少操作数量，为什么值得做？取输入 `4×1`，先广播成 `4×8`，在轴 2 插入单位维，再广播到 `4×8×2`：

```text
原来：4×1 → B → 4×8 → E → 4×8×1 → B → 4×8×2
交换：4×1 → E → 4×1×1 → B → 4×8×1 → B → 4×8×2
合并：4×1 → E → 4×1×1 ────────────→ B → 4×8×2
```

交换让两个广播相邻，另一条规则才有机会把它们合并。单独评价第一条规则减少了几条操作，会漏掉这部分作用。

### `fold` 算不算第六个模式？

不算。折叠（Fold）是操作自己的局部简化入口。以 `BroadcastOp::fold` 为例，输入和结果类型一样时直接返回已有源值；源是均匀常量时可以返回调整后的属性。`ExpandDimsOp` 和 `ReshapeOp` 的视图常量折叠会区分 `resizeSplat` 和保元素数的 `reshape`。折叠钩子不自由创建一串新操作；返回属性时可由框架负责物化。要生成新的 `expand_dims` 再生成新的 `broadcast`，则适合用模式。

`applyPatternsGreedily` 默认会尝试折叠，还会处理可删除的死操作。上面四个规范化模式需要显式收集，折叠钩子却不用往 `patterns` 里再加一次。做对照实验时，去掉三行注册代码后，恒等广播仍可能消失；要观察注册的影响，选 `@hidden` 这样的运行时标量，别让常量折叠替你做了实验。

### 一条局部规则怎么穿过一整条计算链？

贪婪驱动器维护工作列表（Worklist，待处理操作的集合）。重写改变了某个值的定义，相关操作就有机会再次进入列表。下面是 `broadcast_chain` 的一种推演，`absf` 取浮点绝对值，`extf` 把半精度 `f16` 扩展到 `f32`。

```mlir
// 输入
%x = tt.broadcast %a : tensor<4x1xf16> -> tensor<4x8xf16>
%v = math.absf %x : tensor<4x8xf16>
%r = arith.extf %v : tensor<4x8xf16> to tensor<4x8xf32>
```

```mlir
// absf 改写后，extf 的直接输入才变成广播。
%v = math.absf %a : tensor<4x1xf16>
%x = tt.broadcast %v : tensor<4x1xf16> -> tensor<4x8xf16>
%r = arith.extf %x : tensor<4x8xf16> to tensor<4x8xf32>
```

```mlir
// extf 改写后，广播的元素类型也随结果变成 f32。
%v = math.absf %a : tensor<4x1xf16>
%e = arith.extf %v : tensor<4x1xf16> to tensor<4x1xf32>
%r = tt.broadcast %e : tensor<4x1xf32> -> tensor<4x8xf32>
```

所以注册顺序不是执行时间表。一次 `matchAndRewrite` 失败只代表当前候选不适用；整个驱动器未能在限制内收敛才可能触发这里的 `signalPassFailure()`。别同时注册一条无条件反向搬运规则，否则两条规则可能来回改写。

## 实验：从旧版失败到三层验证

在实验仓库根目录执行。使用与仓库匹配的 LLVM/MLIR SDK（含头文件、库和工具的开发包，实验为 LLVM 24 开发版），`TRITON` 指向对照用的上游源码。`tools/ttir-opt.cpp` 既要注册 `tt`、`arith`、`math` 等方言，又要调用 `registerReorderBroadcastPass()`；认识输入语法和认识命令行选项是两回事。

```bash
export SDK=/path/to/llvm-24-b010a18d
export TRITON=/path/to/triton
cmake -S . -B build -G Ninja -DSDK="$SDK" -DCMAKE_BUILD_TYPE=Debug
cmake --build build --target ttir-opt -j2
build/ttir-opt --help | grep lab-reorder-broadcast
build/ttir-opt --verify-each --lab-reorder-broadcast row.mlir
```

注意 SDK 的具体提交。用另一个同为 LLVM 24 的 `18f9e623` 构建这份实验源码时，`mlir-tblgen` 在生成 `Ops.cpp.inc` 和 `Ops.h.inc` 时报告 `strict properties in assembly format requires prop-dict ... missing attribute 'arg_attrs'`。这时连操作类都还没有生成，修改重写规则没有用。先对齐实验使用的 `b010a18d`，换一个空构建目录重新配置，避免沿用旧的 CMake 缓存。

如果提示 `Unknown command line argument '--lab-reorder-broadcast'`，先查自己执行的是不是另一个构建目录的旧二进制。历史实验里 `build/ttir-opt` 只认识 `--lab-splat-add`，实际编译的程序却在 `cmake-build-debug/`。调试日志开关还取决于 LLVM 本身的构建配置，单把实验工程设为 Debug 不一定够。

### 第一层：对准真正的 Pass，再看输出结构

FileCheck 是 LLVM 提供的文本检查工具。测试文件的 `RUN:` 是给测试驱动读的指令，`%s` 由驱动替换为当前文件路径，直接把文件交给优化器时这些行只是注释。早期两份文件的 `RUN` 指向上游工具，最后才改成：

```mlir
// RUN: ttir-opt --verify-each --lab-reorder-broadcast %s | FileCheck %s
```

下面用 Bash 显式执行。`pipefail` 避免前一个进程的失败被管道末尾的退出码遮住。

```bash
set -eo pipefail
f=test/reorder-broadcast-a3.mlir
build/ttir-opt --verify-each --lab-reorder-broadcast "$f" | "$SDK/bin/FileCheck" "$f"
```

打开 `broadcast_uniform_add` 上面的检查，试着不依赖 `%0`、`%1` 这种打印器临时编号，证明**返回的正是小加法广播后的值**：

```mlir
// CHECK-LABEL: @broadcast_uniform_add(
// CHECK-SAME: %[[A:.*]]: tensor<4x1xf32>)
// CHECK: %[[CST:.*]] = arith.constant dense<2.000000e+00> : tensor<4x1xf32>
// CHECK-NEXT: %[[ADD:.*]] = arith.addf %[[A]], %[[CST]] : tensor<4x1xf32>
// CHECK-NEXT: %[[OUT:.*]] = tt.broadcast %[[ADD]] : tensor<4x1xf32> -> tensor<4x8xf32>
// CHECK-NEXT: tt.return %[[OUT]] : tensor<4x8xf32>
```

`LABEL` 划定函数边界；`SAME` 在同一行继续；`[[A:.*]]` 用正则捕获名字，后面的 `[[A]]` 必须复用该文本。`CHECK` 允许跳行，`NEXT` 必须紧邻上一行。无依赖的定义可以用 `CHECK-DAG` 放宽先后，但不应放宽减法左右操作数的顺序。

旧版手动跑本地两份文件没有暴露一元问题。把同一个实验二进制的输入换成上游 `test/Triton/reorder-broadcast.mlir` 后，历史记录里第一次失败的关键信息是：

```text
CHECK-NEXT: expected string not found in input
  math.absf %arg0 : tensor<128x1xf32>
possible intended match here
  %1 = math.absf %0 : tensor<128x128xf32>
```

看到大形状还在，回查 `getNumOperands() < 2`：`absf` 只有一个输入，甚至没走到形状检查。类似地，`getNumResults() != 1` 会把带进位的加法挡在门外。最后一版把两个限制改为“至少一个”，并补齐了逐结果处理，不能只删判断。

### 第二层：核对中途行为和共享使用者

对 `miss.mlir` 看前面的调试日志，检查失败的那次尝试内部没有 `Insert`。对共享使用者，原有 `broadcast_shared_user` 有两条乘法：`%x` 与 `%y` 的源都是 `4×1`，可以前移；同一个 `%x` 与 `%z` 的源分别是 `4×1`、`1×8`，必须留下大乘法。原 `%x` 依然要给第二条乘法使用。

下面是额外的练习，不计入已有测试数量。保存为 `shared-sub.mlir`，将上面 Bash 的 `f` 改成这个文件再运行。它同时捕获原始顺序和共享**常量**的问题：

```mlir
// CHECK-LABEL: @shared_sub(
// CHECK-SAME: %[[A:.*]]: tensor<4x1xf32>, %[[B:.*]]: tensor<4x8xf32>
// CHECK-DAG: %[[BIG:.*]] = arith.constant dense<2.000000e+00> : tensor<4x8xf32>
// CHECK-DAG: %[[SMALL:.*]] = arith.constant dense<2.000000e+00> : tensor<4x1xf32>
// CHECK: %[[D:.*]] = arith.subf %[[SMALL]], %[[A]] : tensor<4x1xf32>
// CHECK: %[[R:.*]] = tt.broadcast %[[D]] : tensor<4x1xf32> -> tensor<4x8xf32>
// CHECK: %[[M:.*]] = arith.mulf %[[B]], %[[BIG]] : tensor<4x8xf32>
// CHECK: tt.return %[[R]], %[[M]]
tt.func @shared_sub(%a: tensor<4x1xf32>, %b: tensor<4x8xf32>) -> (tensor<4x8xf32>, tensor<4x8xf32>) {
  %c = arith.constant dense<2.0> : tensor<4x8xf32>
  %x = tt.broadcast %a : tensor<4x1xf32> -> tensor<4x8xf32>
  %r = arith.subf %c, %x : tensor<4x8xf32>
  %m = arith.mulf %b, %c : tensor<4x8xf32>
  tt.return %r, %m : tensor<4x8xf32>, tensor<4x8xf32>
}
```

### 第三层：再跑一次，检查输出是否稳定

幂等性指变换一次和再变换一次得到相同结果。下面比较打印文本的字节；`check_output` 和 `check=True` 让任一命令失败都立即停止。上游文件也用**实验工具**处理，只借它的输入和期望。

```bash
python3 - <<'PY'
import os
import subprocess as sp
from pathlib import Path

cmd = ['build/ttir-opt', '--verify-each', '--lab-reorder-broadcast']
check = Path(os.environ['SDK']) / 'bin/FileCheck'
files = [Path('test/reorder-broadcast.mlir'),
         Path('test/reorder-broadcast-a3.mlir'),
         Path(os.environ['TRITON']) / 'test/Triton/reorder-broadcast.mlir']
for f in files:
    first = sp.check_output([*cmd, f])
    sp.run([check, f], input=first, check=True)
    second = sp.check_output(cmd, input=first)
    if first != second:
        raise RuntimeError(f'{f}: second pass changed the output')
    print(f, 'PASS', first.count(b'tt.func'))
PY
```

四次提交对应的原始实验记录如下，路径简写。数字统计输出里的函数，不是模式命中次数；如果上游版本变化，测试数量和打印格式也可能变化。

```text
test/reorder-broadcast.mlir          PASS 6
test/reorder-broadcast-a3.mlir       PASS 9
triton/test/Triton/reorder-broadcast.mlir PASS 4
```

| 本地测试函数 | 改坏哪条假设时应该回来看它 |
| --- | --- |
| `mul_uniform`、`mul_nonuniform` | 相同前缀不代表整个常量均匀 |
| `sub_both_orders`、`cmp_mask` | 左右位置、比较谓词与 `i1` 结果 |
| `splat_extended`、`constant_block_argument` | 两个标量结果分别恢复；普通参数阻止标量化 |
| `broadcast_uniform_add`、`broadcast_splat_add` | 编译期常量和运行时标量要用不同的构造方式 |
| `broadcast_same_src`、`broadcast_different_src` | 看广播前的源形状，不只看大形状 |
| `broadcast_shared_user` | 一条使用路径能改，不代表其他路径也能改 |
| `broadcast_chain`、`broadcast_extended` | 连续一元操作、不同结果类型、未使用结果 |
| `broadcast_select`、`broadcast_side_effect` | 混合元素类型与外部调用的副作用 |

19 个函数的结构检查和二次输出比较都通过，仍不能说明任意输入数值都正确。一个总把 `2-a` 写成 `a-2` 的错误 Pass 也可能第二次什么都不改。这就是为什么要同时保留坐标推导、非交换用例、调试日志和最终结构检查。

## 附录：把逐段推导对回完整实现

下面是实验版 `1d1c3ee0` 的 `lib/Transforms/ReorderBroadcast.cpp`，依赖实验工程已有的方言和工具入口，不是独立的 `main()`。阅读时先找到第一个创建 IR 的位置，往上检查所有失败出口，再往下检查每个旧结果如何找到新值。前文建议的额外 Splat 来源保护和 `zip_equal` 没有混入这个历史版本。

```cpp
#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/IR/Matchers.h"
#include "mlir/IR/PatternMatch.h"
#include "mlir/Interfaces/SideEffectInterfaces.h"
#include "mlir/Pass/Pass.h"
#include "mlir/Transforms/GreedyPatternRewriteDriver.h"
#include "triton/Dialect/Triton/IR/Dialect.h"

using namespace mlir;

namespace {

struct ReorderElementwise : OpTraitRewritePattern<OpTrait::Elementwise> {
  explicit ReorderElementwise(MLIRContext *ctx) : OpTraitRewritePattern(ctx) {}

  LogicalResult matchAndRewrite(Operation *op,
                                PatternRewriter &rewriter) const override {
    if (!op->getNumOperands() || !op->getNumResults() || op->getNumRegions() ||
        !isMemoryEffectFree(op))
      return failure();

    // 先完成匹配。没有 broadcast 时，所有输入都必须能还原成标量。
    RankedTensorType srcTy;
    SmallVector<DenseElementsAttr> constants(op->getNumOperands());
    for (auto [i, operand] : llvm::enumerate(op->getOperands())) {
      if (!isa<RankedTensorType>(operand.getType()))
        return failure();
      if (auto b = operand.getDefiningOp<triton::BroadcastOp>()) {
        auto ty = b.getSrc().getType();
        if (!ty.hasStaticShape() || ty.getEncoding() ||
            (srcTy && srcTy.getShape() != ty.getShape()))
          return failure();
        srcTy = ty;
      } else if (!operand.getDefiningOp<triton::SplatOp>() &&
                 (!matchPattern(operand, m_Constant(&constants[i])) ||
                  !constants[i].isSplat())) {
        return failure();
      }
    }

    // 只改变形状，分别保留各输入和结果的元素类型。
    auto reducedType = [&](RankedTensorType ty) -> Type {
      if (srcTy)
        return srcTy.clone(ty.getElementType());
      return ty.getElementType();
    };
    auto outTy = dyn_cast<RankedTensorType>(op->getResult(0).getType());
    if (!outTy || (srcTy && (!outTy.hasStaticShape() ||
                             outTy.getShape() == srcTy.getShape())))
      return failure();
    auto compatible = [&](Type type) {
      auto ty = dyn_cast<RankedTensorType>(type);
      return ty && ty.getShape() == outTy.getShape() &&
             (!srcTy || !ty.getEncoding());
    };
    if (!llvm::all_of(op->getOperandTypes(), compatible) ||
        !llvm::all_of(op->getResultTypes(), compatible))
      return failure();

    // 匹配成功后才创建 IR，保持非交换运算的输入顺序。
    SmallVector<Value> operands;
    for (auto [i, operand] : llvm::enumerate(op->getOperands())) {
      auto ty = reducedType(cast<RankedTensorType>(operand.getType()));
      if (auto b = operand.getDefiningOp<triton::BroadcastOp>()) {
        operands.push_back(b.getSrc());
      } else if (auto s = operand.getDefiningOp<triton::SplatOp>()) {
        Value value = s.getSrc();
        if (srcTy)
          value = triton::SplatOp::create(rewriter, s.getLoc(), ty, value);
        operands.push_back(value);
      } else {
        TypedAttr value = constants[i].getSplatValue<TypedAttr>();
        if (srcTy)
          value = constants[i].resizeSplat(cast<RankedTensorType>(ty));
        operands.push_back(arith::ConstantOp::create(rewriter, operand.getLoc(),
                                                    value));
      }
    }

    SmallVector<Type> types;
    for (Type type : op->getResultTypes())
      types.push_back(reducedType(cast<RankedTensorType>(type)));
    OperationState state(op->getLoc(), op->getName(), operands, types,
                         op->getAttrs());
    Operation *reduced = rewriter.create(state);

    SmallVector<Value> results;
    for (auto [value, type] : llvm::zip(reduced->getResults(), op->getResultTypes())) {
      if (srcTy)
        results.push_back(triton::BroadcastOp::create(rewriter, op->getLoc(),
                                                      type, value));
      else
        results.push_back(triton::SplatOp::create(rewriter, op->getLoc(), type,
                                                  value));
    }
    rewriter.replaceOp(op, results);
    return success();
  }
};

struct ReorderBroadcastPass
    : PassWrapper<ReorderBroadcastPass, OperationPass<ModuleOp>> {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(ReorderBroadcastPass)

  StringRef getArgument() const override { return "lab-reorder-broadcast"; }
  StringRef getDescription() const override {
    return "Move tt.splat and tt.broadcast after elementwise operations";
  }

  void runOnOperation() override {
    auto *ctx = &getContext();
    RewritePatternSet patterns(ctx);
    triton::BroadcastOp::getCanonicalizationPatterns(patterns, ctx);
    triton::ExpandDimsOp::getCanonicalizationPatterns(patterns, ctx);
    triton::ReshapeOp::getCanonicalizationPatterns(patterns, ctx);
    patterns.add<ReorderElementwise>(ctx);
    if (failed(applyPatternsGreedily(getOperation(), std::move(patterns))))
      signalPassFailure();
  }
};

} // namespace

void registerReorderBroadcastPass() {
  PassRegistration<ReorderBroadcastPass>();
}```

`PassWrapper<ReorderBroadcastPass, OperationPass<ModuleOp>>` 把当前类和运行范围交给框架，`ModuleOp` 是容纳这些函数的模块。`getArgument()` 给出命令行名称，`PassRegistration` 把它注册给工具。`std::move(patterns)` 允许驱动接管集合，真正开始改写的是 `applyPatternsGreedily`，不是前三次注册调用。

下次定位类似错误，可以先问：**是属性与声明的类型不一致，还是定义与使用的连线错了，还是规则在宣告失败前就动了 IR？** 第一种看通用打印和模块验证，第二种拿减法和共享使用者做反例，第三种看驱动日志。三种证据各自回答不同的问题。

### 对照源码与文档

- [Triton 上游 ReorderBroadcast.cpp](https://github.com/triton-lang/triton/blob/main/lib/Dialect/Triton/Transforms/ReorderBroadcast.cpp)、[上游测试](https://github.com/triton-lang/triton/blob/main/test/Triton/reorder-broadcast.mlir)：链接跟随主线，文中数量以实验时版本为准。
- [TritonOps.td](https://github.com/triton-lang/triton/blob/main/include/triton/Dialect/Triton/IR/TritonOps.td)、[Canonicalize.td](https://github.com/triton-lang/triton/blob/main/lib/Dialect/Triton/IR/Canonicalize.td)、[Ops.cpp](https://github.com/triton-lang/triton/blob/main/lib/Dialect/Triton/IR/Ops.cpp)：按声明、规则、回调的顺序查。
- [MLIR Pattern Rewriting](https://mlir.llvm.org/docs/PatternRewriter/)、[Canonicalization](https://mlir.llvm.org/docs/Canonicalization/)、[Traits](https://mlir.llvm.org/docs/Traits/)：核对重写契约、折叠限制和逐元素语义。
- [LLVM FileCheck](https://llvm.org/docs/CommandGuide/FileCheck.html)：查变量捕获、相邻行与无序匹配的边界。
