---
author: hqu-little-boy
pubDatetime: 2026-12-24T04:04:00Z
title: 从两次提交复现 Triton CombineSelectAndLoad：条件明明相同，为什么改错了第二个返回值？
featured: false
draft: false
tags:
  - Triton
  - MLIR
  - LLVM
  - C++
  - AI编译器
description: 从 tt.splat、tt.broadcast 和 arith.select 的条件比较入手，沿 SSA 定义链证明逐元素等价，再用两版真实输出复现一次通过 verifier 的错误优化。读懂 hasOneUse、严格支配、可选操作数和 FileCheck 的检查边界。
---

我想删掉一条 `arith.select`。第一版做到了，连 `--verify-each` 都没报错。直到把同一份输出送给 FileCheck，才注意到函数末尾从返回两个不同的值，变成了返回两遍同一个值：

```diff
- tt.return %2, %1 : tensor<8xf32>, tensor<8xf32>
+ tt.return %1, %1 : tensor<8xf32>, tensor<8xf32>
```

最容易怀疑的是条件判断。毕竟一个条件是标量，另一个是八个布尔值，怎么知道它们一样？但在这个失败用例里，**条件判断完全正确。改错的是第二个返回值，而它根本没有经过 select。**

[上一篇 CombineAddPtr](/posts/triton-combine-addptr-pass-lab/)研究了把两次地址偏移合成一次时，整数在哪一步溢出。这次读 `ttlr-lab` 的 B2 练习，先追一条值从哪里来，再反过来查它还去了哪里。两次提交只改了 `lib/Transforms/Combine.cpp`：

| 版本 | 可以在源码里找什么 |
| --- | --- |
| `13eb558` | 从 select 找到 load，向上追溯条件，原地改写 load。另将 B1 创建整数加法的语法换成 `arith::AddIOp::create` |
| `f05c65d` | 要求 load 结果恰好用一次，改用严格支配，去掉重复的 `getMask()` |

## 先读懂这五行程序

MLIR 是一套表示和变换程序的编译器基础设施。我们读的是它的中间表示（IR），也就是编译器在生成机器码之前操作的程序。`tt` 和 `arith` 是两套方言的名字：前者定义 Triton 的加载、广播等操作，后者提供通用算术和选择操作。一次操作叫 Operation，后文简称 Op。

从 `test/combine/b2.mlir` 的 `@choose` 开始。先拿掉缓存配置，保存为 `choose.mlir`：

```mlir
tt.func @choose(%p: tensor<8x!tt.ptr<f32>>, %cond: i1,
                %fallback: tensor<8xf32>) -> tensor<8xf32> {
  %m = tt.splat %cond : i1 -> tensor<8xi1>
  %x = tt.load %p, %m : tensor<8x!tt.ptr<f32>>
  %y = arith.select %cond, %x, %fallback : tensor<8xf32>
  tt.return %y : tensor<8xf32>
}
```

从右边的类型读起。`f32` 是 32 位浮点数，`i1` 是一位整数，在这里用作布尔条件。`tensor<8xf32>` 是装有 8 个浮点数的一维张量。`tensor<8x!tt.ptr<f32>>` 里装的却是 8 个指针，每个指向一个 `f32`，并不保证这些指针连续。`tt.load` 冒号后写的是指针一侧的类型；真正读出的 `%x` 是 `tensor<8xf32>`。

`%` 开头的名字表示值。等号左边是这条操作定义的结果，右边传进去的值叫操作数（operand）。`%cond` 没有等号，因为它是函数参数。

1. `tt.splat` 把一个标量复制到每个位置。若 `%cond` 为假，`%m` 就是八个假。
2. `tt.load` 的第二个操作数是掩码（mask），决定每个位置是否读取内存。假位置不读；可以提供第三个操作数 `other` 指定这些位置返回什么。这里没给，不能假设它们为零。
3. `arith.select` 在两个已有值之间选择。这里条件为标量，真就选整个 `%x`，假就选整个 `%fallback`。它不会让写在前面的 load 自动变成条件执行。
4. `tt.return` 把选中的张量交给调用者。

对应到 Triton Python，可以把这段逻辑想成下面两行。这里只对照语义，不要求前端恰好生成同样的 IR。

```python
x = tl.load(p, mask=cond)
y = tl.where(cond, x, fallback)
```

既然 `tl.load` 自己就能指定 `other`，能否写成 `tl.load(p, mask=cond, other=fallback)`？先允许旧 load 也有一个 `old`，逐位置推一遍。用 `m` 表示这个位置的加载条件，`c` 表示选择条件，`P` 表示读出的数，`F` 表示该位置的 fallback。

| m | c | 原 load | 原 select | 仅把 load 的 other 改成 F，再删掉 select |
| --- | --- | --- | --- | --- |
| 真 | 真 | P | P | P |
| 假 | 假 | old | F | F |
| 真 | 假 | P | F | P，可能错 |
| 假 | 真 | old | old | F，可能错 |

要让最后两行不出现，只需证明对每个位置都有 `m == c`。在 `@choose` 中，`m[i]` 就是 `%cond`。假位置即使原来没有 `other`，也不会被原 select 选中。于是对这个返回值而言，可以写成：

```mlir
%m = tt.splat %cond : i1 -> tensor<8xi1>
%x = tt.load %p, %m, %fallback : tensor<8x!tt.ptr<f32>>
tt.return %x : tensor<8xf32>
```

注意表头：我们比较的是**原 select 的结果**与**新 load 的结果**。第二行已经告诉我们，原 load 自己的结果可能从 `old` 变成 `F`。先记住这个差异。

## 为什么直接比较 SSA 会得到 false？

SSA 是静态单赋值形式（Static Single Assignment）：每个值恰好有一个定义，可以被使用任意多次。下面实线从定义指向使用点，读源码时反着走，就能从 `select` 一直找到 `%cond`。为了看清两条条件路径，省略指针输入。

```graphviz
digraph Sources {
  graph [ranksep=0.52,nodesep=0.45];
  node [shape=box,style=rounded,margin="0.22,0.12"];
  c [label="%cond : i1"];
  m [label="tt.splat\n%m : tensor<8xi1>"];
  x [label="tt.load\n%x : tensor<8xf32>"];
  f [label="%fallback"];
  y [label="arith.select\n%y : tensor<8xf32>"];
  c -> m; m -> x [label="mask"]; x -> y [label="true"];
  c -> y [label="condition"]; f -> y [label="false"];
  {rank=same; x; f;}
}
```

在 C++ 里，`mlir::Value` 是指向一个 SSA 值的轻量句柄。复制句柄不会复制计算。假设 `op` 是 `arith::SelectOp`：

```cpp
auto trueVal = op.getTrueValue();
auto load = trueVal.getDefiningOp<triton::LoadOp>();
if (!load)
  return failure();
Value mask = load.getMask();
Value cond = op.getCondition();
if (!mask)
  return failure();
```

`auto` 让编译器从右侧推断类型。`getDefiningOp<T>()` 的尖括号里写的是期待的操作类型：先取产生这个值的操作，再看它是否为 `T`。如果值没有定义操作，或操作类型不符，得到空句柄。`if (!load)` 正是在检查这一点。它不会在整段函数里搜索一条看起来合适的 load。

| C++ 表达式 | 在 `@choose` 中得到什么 | 定义方式 |
| --- | --- | --- |
| `trueVal` | `%x` | `tt.load` 的结果（OpResult） |
| `mask` | `%m` | `tt.splat` 的结果 |
| `cond` | `%cond` | 入口基本块的参数（BlockArgument） |
| `mask.getDefiningOp<triton::SplatOp>().getSrc()` | `%cond` | 取回 splat 的输入，仅在已知匹配时这样连写 |

基本块是一段按顺序执行、从入口进入的指令序列。函数参数在 MLIR 里就是入口块的参数，没有生产它的 Op。所以 `cond.getDefiningOp()` 为空，但 `cond` 本身并不为空。

`mask == cond` 比较的是**同一个定义**，不是文本名、运行时数值或数学等价性。这里一个是 `%m`，另一个是 `%cond`，必然为假。反过来，如果 load 和 select 本来就拿着同一个张量条件，直接比较就够了，连一步都不用追：

```mlir
%x = tt.load %p, %m : tensor<8x!tt.ptr<f32>>
%y = arith.select %m, %x, %fallback : tensor<8xi1>, tensor<8xf32>
```

注意第二行冒号后多了条件类型。现在 `%m` 可以是 `[真, 假, 真, 假, …]`，选择按位置分别进行。

### 能比较属性吗？

属性（Attribute）是编译时附在操作等对象上的信息。`Value` 没有通用的 `getAttr()`；对结果可以检查定义它的 Op，函数参数属性则要找拥有参数的函数。即便能读到属性，问题也没有解决。

例如 `[真, 真, 真, 真]` 和 `[假, 假, 假, 假]` 的类型、形状和连续相同元素的长度都一样。就算有 `tt.constancy` 告诉你一组元素内部恒定，它也没说两组恒定成了同一个值。更简单的反例是 `splat(%a)` 和 `splat(%b)`：操作名和所有属性都能一样，区别恰好在**操作数**里。

因此第一步只需沿使用到定义的关系（use-def chain）走一跳：

```cpp
if (mask != cond) {
  auto splat = mask.getDefiningOp<triton::SplatOp>();
  if (!splat || splat.getSrc() != cond)
    return failure();
}
```

`||` 从左到右短路：`splat` 为空时，不会在空句柄上执行 `getSrc()`。匹配一个直接定义是常数时间操作，没必要为了省下这一步把来源写成属性。

## 加一个 Broadcast 匹配器就够了吗？

MLIR 还提供了 Matcher，也就是把一小段期望的操作结构写成 C++ 表达式的匹配器。下面与上面的单跳判断等价，假设已检查 `mask` 非空，并在 `mlir` 命名空间下使用：

```cpp
#include "mlir/IR/Matchers.h"
using mlir::matchers::m_Val;

// 写在 matchAndRewrite 中
if (mask != cond &&
    !matchPattern(mask, m_Op<triton::SplatOp>(m_Val(cond))))
  return failure();
```

注意本机 `Matchers.h` 中 `m_Op` 在 `mlir` 下，`m_Val` 却在 `mlir::matchers` 下。只写 `using namespace mlir;` 仍会报 `use of undeclared identifier 'm_Val'`。上面的 `using` 也适用于后面的嵌套示例。

从内往外读：`m_Val(cond)` 要求指定的 SSA 身份；`m_Op<triton::SplatOp>(...)` 要求外层是 splat，唯一输入满足里面的条件；`matchPattern(mask, ...)` 从 `%m` 开始检查。它替我们写了访问定义的代码，并没有绕过定义关系。

很自然会想到再并列加一个 `m_Op<triton::BroadcastOp>(m_Val(cond))`。但 `tt.splat` 从**标量**出发，`tt.broadcast` 从**张量**出发，扩大维度为 1 的轴。先试着造一个能命中的输入：

```mlir
// 故意写错：%a 是 tensor<1xi1>，并非标量 i1
%a = tt.splat %cond : i1 -> tensor<1xi1>
%b = tt.broadcast %a : tensor<1xi1> -> tensor<8xi1>
%x = tt.load %p, %b : tensor<8x!tt.ptr<f32>>
%y = arith.select %a, %x, %fallback : tensor<1xi1>, tensor<8xf32>
```

把这段换进 `@choose`，验证器（verifier，检查 IR 结构和类型约束的程序）在进入优化前就报错。实测诊断：

```text
error: 'arith.select' op failed to verify that condition is signless i1 or has matching shape
```

`signless i1` 就是这里的 `i1`。长度为 1 的张量并不是标量，`arith.select` 不会替它隐式扩成长度 8。若广播真的扩大了形状，直接拿广播前的小张量当 select 的条件，这个想法在这里走不通。

改用标量 `%cond` 作选择条件，才得到值得匹配的 `broadcast(splat(cond))`：

```cpp
auto same = m_Val(cond);
auto splat = m_Op<triton::SplatOp>(same);
auto broadcast = m_Op<triton::BroadcastOp>(splat);
bool matched = mask == cond || matchPattern(mask, splat) ||
               matchPattern(mask, broadcast);
```

再多一层 broadcast 呢？或者两边分别有一条 splat 呢？固定嵌套只认识列出来的结构。第一版提交选择写一个循环。

## 沿两条链走到哪里停？

`lib/Transforms/Combine.cpp:115` 的实现如下。调用者已经检查可选的 mask，合法的 select 一定有条件，所以入口要求 `value` 非空。

```cpp
static Value getConditionSource(Value value) {
  while (true) {
    if (auto splat = value.getDefiningOp<triton::SplatOp>()) {
      if (!splat.getSrc().getType().isInteger(1))
        return value;

      value = splat.getSrc();
      continue;
    }

    if (auto broadcast = value.getDefiningOp<triton::BroadcastOp>()) {
      value = broadcast.getSrc();
      continue;
    }

    return value;
  }
}
```

`if (auto splat = ...)` 在条件里声明变量并测试句柄。`getSrc()` 拿到输入值，`getType()` 拿到类型，`isInteger(1)` 检查是否为一位整数，避免把一般数值 splat 当作标量条件拆开。`value = ...` 只改局部句柄，**不会把 IR 中的广播删除**。`continue` 回到循环开头，在新的值上重新尝试两类操作。遇到块参数或不认识的操作，保留当前值作为比较的终点。

拿一条二维链手工跑一遍：

```mlir
%m0 = tt.splat %cond : i1 -> tensor<1x1xi1>
%m1 = tt.broadcast %m0 : tensor<1x1xi1> -> tensor<4x1xi1>
%m2 = tt.broadcast %m1 : tensor<4x1xi1> -> tensor<4x8xi1>
```

| 进入循环时 | 定义 | 读取哪个源位置 | 下一步 |
| --- | --- | --- | --- |
| `%m2[i,j]` | broadcast | `%m1[i,0]` | 追到 `%m1` |
| `%m1[i,0]` | broadcast | `%m0[0,0]` | 追到 `%m0` |
| `%m0[0,0]` | splat | 标量 `%cond` | 追到 `%cond` |
| `%cond` | 块参数 | 没有定义 Op | 返回 `%cond` |

表里的下标是我们证明语义时加的，C++ 并没有逐个遍历 32 个元素。链深为 D 时只走 O(D) 步，额外空间 O(1)。

### 为什么两边都要走？

```mlir
%m1 = tt.splat %cond : i1 -> tensor<8xi1>
%m2 = tt.splat %cond : i1 -> tensor<8xi1>
%x = tt.load %p, %m1 : tensor<8x!tt.ptr<f32>>
%y = arith.select %m2, %x, %fallback : tensor<8xi1>, tensor<8xf32>
```

```mermaid
flowchart TD
  C["%cond : i1"] --> A["第一次 splat → %m1"]
  C --> B["第二次 splat → %m2"]
  A -->|mask| L["tt.load → %x"]
  B -->|condition| S["arith.select"]
  L -->|trueValue| S
```

只剥左边，比较的是 `%cond` 和 `%m2`，仍然失败。两边都剥，才是 `%cond == %cond`。这样不要求之前一定跑过 CSE（公共子表达式消除，即把能安全共享的重复计算合为一份）。

```cpp
if (getConditionSource(loadMask) != getConditionSource(selectMask))
  return failure();
```

若大量规则反复问同一条长链，可以用 `llvm::DenseMap<Value, Value>` 这样的哈希表缓存根，平均常数时间查询。但要区分未命中与空值，不能把两个缺失项当成同源。更难的是，改了中间操作数后，下游旧缓存也可能失效。这里的局部遍历不需要维护这份额外状态。

### 为什么同源在这里够用，换个操作就不够？

对合法的同秩 `tt.broadcast`，从输出下标反查输入时，每条轴只有两种可能：原尺寸为 1 就取 0，否则保持输出下标。连续做几次，最终取哪个下标只取决于源形状和目标形状。两侧的目标都是同一份结果的形状，若源也是同一个张量，取到的源元素就一致。若走到标量 splat，所有下标都取同一个标量；标量 select 也恰好对所有位置作同一选择。

这就是这段代码没比较每层形状仍能工作的原因。它依赖已经验证过的 load、select 和广播，不能作为任意两个张量的通用相等判断。

试着把 `[真, 假]` 看作 `1×2`，先广播成 `2×2`，再交换行列：

```text
广播结果 A        转置结果 B
真  假            真  真
真  假            假  假
```

`A[0,1]` 为假，`B[0,1]` 为真。即使最后形状相同、来源相同，剥掉 `tt.trans` 也会把真值表的危险行放进来。`arith.xori` 与全真异或会把条件取反；`tt.expand_dims` 插入轴，`tt.reshape` 改变下标解释，也不能不加证明就跳过。遇到这些操作，函数停在它们的**结果**上。若两边确实共享同一个转置结果，仍可匹配；不会把转置前后当成同一个值。

## 把第一版放到有两个返回值的函数里

现在看 `test/combine/b2.mlir:56–65`。为方便阅读，缩短了参数名。`isVolatile = true` 标记一次不能随意消除或复制的内存访问。这个例子不依赖 volatile 才会出错，去掉它仍有同样的值依赖。

```mlir
tt.func @shared(%p: tensor<8x!tt.ptr<f32>>, %c: i1,
                %old: tensor<8xf32>, %f: tensor<8xf32>)
    -> (tensor<8xf32>, tensor<8xf32>) {
  %m = tt.splat %c : i1 -> tensor<8xi1>
  %x = tt.load %p, %m, %old {isVolatile = true} : tensor<8x!tt.ptr<f32>>
  %y = arith.select %c, %x, %f : tensor<8xf32>
  tt.return %y, %x : tensor<8xf32>, tensor<8xf32>
}
```

```graphviz
digraph Shared {
  graph [ranksep=0.55,nodesep=0.5];
  node [shape=box,style=rounded,margin="0.25,0.12"];
  o [label="%old = 1"]; l [label="tt.load → %x"];
  f [label="%f = 2"]; s [label="arith.select → %y"];
  a [label="return 0\n期望 2"]; b [label="return 1\n期望 1"];
  o -> l [label="other"]; l -> s [label="use 1"];
  f -> s [label="false"]; s -> a;
  l -> b [label="use 2",style=dashed];
  {rank=same; a; b;}
}
```

图里取 `%c = false`，只写每个张量中一个位置的数。沿实线走，select 返回 2。沿虚线走，第二个返回位置直接读 `%x`，应该得到 1。第一版认为旧 `other` 不会被 select 选中，于是把它换成 2。再沿虚线走一次：第二个位置也变成了 2。

下面是两版运行原测试后，截取同一函数的实际输出差异。打印器按参数顺序把 `%old`、`%f` 分别命名成 `%arg2`、`%arg3`。减号是第一版，加号是第二版。

```diff
  %0 = tt.splat %arg1 : i1 -> tensor<8xi1>
- %1 = tt.load %arg0, %0, %arg3 {isVolatile = true} : tensor<8x!tt.ptr<f32>>
- tt.return %1, %1 : tensor<8xf32>, tensor<8xf32>
+ %1 = tt.load %arg0, %0, %arg2 {isVolatile = true} : tensor<8x!tt.ptr<f32>>
+ %2 = arith.select %arg1, %1, %arg3 : tensor<8xf32>
+ tt.return %2, %1 : tensor<8xf32>, tensor<8xf32>
```

两个结果类型一致，定义顺序合法，返回两遍 `%1` 也完全符合函数签名。验证器不知道调用者原本应该看到 `(2, 1)`。这里的 `(2, 1)` 是代入输入手算的语义反例，不是运行 GPU 内核得到的数值。

### 一个 User 可以有两个 Use

第二次提交在找到 load 后立刻检查：

```cpp
if (!load.getResult().hasOneUse())
  return failure();
```

从使用回到定义靠 `getDefiningOp()`；从定义找所有使用点则看 `getUses()`。一个具体的操作数槽位叫 `OpOperand`，它引用某个值便构成一次 Use，拥有这个槽位的 Op 叫 User。可以临时在检查前插入：

```cpp
for (OpOperand &use : load.getResult().getUses()) {
  llvm::errs() << use.getOwner()->getName() << " operand "
               << use.getOperandNumber() << '\n';
}
```

按从零开始的编号，`@shared` 应看到 `arith.select operand 1` 和 `tt.return operand 1`，不依赖打印顺序。前者的第 0 个操作数是条件，后者的第 0 个操作数是 `%y`。若只想看操作可以遍历 `getUsers()`，但不要假定它会替你去重。

```mlir
%z = arith.addf %x, %x : tensor<8xf32>
```

这里仅有一个不同的加法操作，却占了两个槽位，`hasOneUse()` 返回假。`use_empty()` 则问一次都没用过没有。我们的模式已经知道 select 的真分支占了一个槽位，所以只要恰好一次，就能排除所有旁路。要查的是 **load 的结果**，不是 select 的结果；后者有十个读者也可以一起替换。

单次使用是保守的充分条件。若 `%old` 本来就与 `%f` 是同一个值，保留 load 直接替换 select 也许就够了。两次提交中的最终规则没有单独放宽这种情况。

## 只有一个使用点，为什么仍不能合并？

把第二个返回值去掉，却把 `%f` 改成在 load 后面计算。`arith.negf` 对浮点数取负，不依赖 `%x`：

```mlir
%x = tt.load %p, %m, %old : tensor<8x!tt.ptr<f32>>
%f = arith.negf %old : tensor<8xf32>
%y = arith.select %c, %x, %f : tensor<8xf32>
```

假如直接替换，第一行会变成 `tt.load %p, %m, %f`。`%f` 的定义没有动，但**它的使用点从第三行提前到了第一行**。

```mermaid
flowchart TD
  L["① load：新使用点"] --> N["② negf：定义 %f"]
  N --> S["③ select：原使用点"]
  N -.->|不能把 %f 送回定义之前| L
```

图中实线表示同一基本块里的执行顺序，虚线表示想新增的依赖。即使取负可以另行研究能否前移，这个 Pattern 并没有移动它。把 load 挪到 select 处也不是通用修复：中间若有对同一地址的写入，读到的数就可能不同。

### 支配的是新使用点，不是旧使用点

在通常的 SSA 控制流中，若从入口走到 B 的每条路径都要先经过 A，就说 A 支配（dominate）B。同一块里可以看先后顺序，跨块要考虑所有路径：

```mermaid
flowchart TD
  E["入口：定义 %base"] --> A["左支：定义 %left"]
  E --> B["右支：没有 %left"]
  A --> J["汇合：执行 load"]
  B --> J
```

`%base` 在汇合处可用；右支绕开了 `%left`，所以不能直接给 load 传 `%left`。即使左支在源码文本中写得更靠前也不行。需要两条路径各传一个值时，可以用汇合块的块参数接收。这里直接让 MLIR 的 `DominanceInfo` 判断。

```cpp
// 第一版
if (!dom.dominates(falseVal, load.getOperation()))
  return failure();
// 第二版用下面这条替换上面那条
if (!dom.properlyDominates(falseVal, load.getOperation()))
  return failure();
```

具体差在哪？打开 LLVM 的 `mlir/include/mlir/IR/Dominance.h`，找参数是 `Value, Operation *` 的重载，而不是两个基本块的版本。本次使用的头文件第 171 行：

```cpp
bool dominates(Value a, Operation *b) const {
  return (Operation *)a.getDefiningOp() == b || properlyDominates(a, b);
}
```

普通版本多接受了 `a` 就是 `b` 自身结果的情形。若把这个结果再塞给同一条 load 当输入，就会构造出 `%x = tt.load %p, %m, %x`。严格支配准确表达了“执行到 load **之前**就能拿到这个值”。

| fallback 的来源 | `dominates` | `properlyDominates` |
| --- | --- | --- |
| 本函数入口参数 | 真 | 真 |
| 同一普通 SSA 块内更早的操作 | 真 | 真 |
| 这条 load 自己 | 真 | 假 |
| 同一块内更晚的 `negf` | 假 | 假 |

不要把两次修改的效果混在一起。`false_after` 这类晚定义用例，第一版已经会拒绝。若输入是 `select %c, %x, %x`，最终版的单次使用检查也会因为两个槽位而先拒绝，甚至可能提前被别的折叠消掉。因此本次实测的共享结果修复归功于 `hasOneUse()`，不能用它宣称测出了两种支配 API 的差异。

同理，`%f = arith.negf %x` 同时引入第二个使用点和晚定义，适合测试最终行为，却不能单独验证支配检查。要隔离变量，就用前面那条 `negf %old`。

## 把检查和修改装进同一个 Pattern

Pass 是编译器调度的一次处理，Pattern 是其中一条局部重写规则。这里让 `arith.select` 做根节点，因为在它身上可以一次拿到条件、真值和假值。若从 load 出发，则要从使用列表中寻找 select，还要检查它占的是哪个槽位。

下面是 `f05c65d` 的主体，配合前面的 `getConditionSource` 阅读。省略原编号注释，显式列出支配分析的头文件。

```cpp
#include "mlir/IR/Dominance.h"

struct CombineSelectAndLoad : OpRewritePattern<arith::SelectOp> {
  using OpRewritePattern::OpRewritePattern;

  LogicalResult matchAndRewrite(arith::SelectOp op,
                                PatternRewriter &rewriter) const override {
    auto trueVal = op.getTrueValue();
    auto load = trueVal.getDefiningOp<triton::LoadOp>();
    if (!load)
      return failure();
    if (!load.getResult().hasOneUse())
      return failure();

    auto loadMask = load.getMask();
    if (!loadMask)
      return failure();
    auto selectMask = op.getCondition();
    if (getConditionSource(loadMask) != getConditionSource(selectMask))
      return failure();

    auto falseVal = op.getFalseValue();
    DominanceInfo dom;
    if (!dom.properlyDominates(falseVal, load.getOperation()))
      return failure();

    rewriter.modifyOpInPlace(load, [&] {
      load.getOtherMutable().assign(falseVal);
    });
    rewriter.replaceOp(op, load.getResult());
    return success();
  }
};
```

`OpRewritePattern<arith::SelectOp>` 把根类型交给基类处理，回调收到的已经是 select。`using` 继承构造函数；`override` 让 C++ 检查确实覆写了基类虚函数。末尾 `const` 限制的是规则对象自身，IR 仍可通过引用传入的 `PatternRewriter` 修改。`LogicalResult` 传递匹配成功或失败，不承载新 SSA 值。

前三个容易漏掉的反例是：load 在假分支，需要另外证明互补条件；真分支是 `negf(load)`，直接生产者不再是 load；无 mask 的 load 本来无条件读取，擅自加上掩码会改变访存。三种情况都在修改前退出。

注册在同文件的 `runOnOperation()` 中：

```cpp
RewritePatternSet patterns(ctx);
triton::AddPtrOp::getCanonicalizationPatterns(patterns, ctx);
patterns.add<CombineAddPtr, CombineSelectAndLoad>(ctx);
if (failed(applyPatternsGreedily(getOperation(), std::move(patterns))))
  signalPassFailure();
```

第一条注册调用收集 AddPtr 自带的规范化规则，第二条加入 B1、B2。贪心驱动 `applyPatternsGreedily` 会反复尝试局部简化，直到没有变化或遇到停止条件。某个 select 不匹配而返回 `failure()` 很正常，不等于整个 Pass 的驱动失败。也不能把最终输出里每一次名字或指令变化都归给 B2。

## 为什么不补全 `replaceOpWithNewOp<LoadOp>` 的参数？

刚开始写时，很容易留下这样的草稿：

```cpp
// 未完成的草稿，不要直接运行
// auto newLoad = rewriter.replaceOpWithNewOp<triton::LoadOp>(load, ...);
rewriter.eraseOp(op);
return failure();
```

先看我们到底想改什么。`tt.load` 的指针、mask、结果类型和访存位置都不变，只有 `other` 这一组操作数要变。重建 load 要自己保证插入位置和所有属性正确，还得处理旧结果的全部使用点。改一组输入有更小的接口。

### 从 TableGen 一直读到生成的 C++

TableGen 是 LLVM 用来从声明生成代码的工具。MLIR 用它描述操作的约束和访问器，这套描述叫 ODS（Operation Definition Specification）。在 Triton 的 `include/triton/Dialect/Triton/IR/TritonOps.td` 搜 `TT_LoadOp`，抽出操作数部分：

```tablegen
TT_PtrLike:$ptr,
Optional<TT_BoolLike>:$mask,
Optional<TT_Type>:$other,
```

`$other` 给这组操作数命名，`Optional` 表示它占零个或一个槽位。底层操作数放在连续列表里，`AttrSizedOperandSegments` 让各组的长度也被记录。不能假设总有一个可直接写入的第 3 个槽位。

到构建目录的 `include/triton/Dialect/Triton/IR/Ops.cpp.inc` 搜 `LoadOp::getOtherMutable()`。本机生成代码的关键几行如下，长表达式只改了换行：

```cpp
::mlir::MutableOperandRange LoadOp::getOtherMutable() {
  auto range = getODSOperandIndexAndLength(2);
  auto mutableRange = ::mlir::MutableOperandRange(
      getOperation(), range.first, range.second,
      ::mlir::MutableOperandRange::OperandSegment(
          2u, {getOperandSegmentSizesAttrName(),
               ::mlir::DenseI32ArrayAttr::get(
                   getContext(), getProperties().operandSegmentSizes)}));
  return mutableRange;
}
```

这里的 `2` 是从零开始的**组号**。`range.first` 给出起点，`range.second` 给出当前长度。返回的可变范围还带着对应分段信息，因此 `assign(falseVal)` 既能替换一个旧值，也能给空范围插入一个值。`getOther()` 只读，`getOtherMutable().clear()` 则清空这一组。

用通用打印格式把自定义语法隐藏的细节显示出来：

```bash
build/ttir-opt --mlir-print-op-generic choose.mlir | grep '"tt.load"'
build/ttir-opt --mlir-print-op-generic --lab-combine choose.mlir | grep '"tt.load"'
```

下面是我在后文 `@same` 用例上看到的片段，省略了末尾类型：

```mlir
%0 = "tt.load"(%arg0, %arg1) <{isVolatile = false, operandSegmentSizes = array<i32: 1, 1, 0>}>
%0 = "tt.load"(%arg0, %arg1, %arg2) <{isVolatile = false, operandSegmentSizes = array<i32: 1, 1, 1>}>
```

最后一位从 0 变 1；如果本来已有 `other`，那一位就一直是 1，要对比的是第三个操作数引用了哪个值。

### 为什么还要套一层 lambda？

```cpp
rewriter.modifyOpInPlace(load, [&] {
  load.getOtherMutable().assign(falseVal);
});
rewriter.replaceOp(op, load.getResult());
return success();
```

`[&]` 表示匿名函数按引用捕获所需的外部变量。`modifyOpInPlace` 在调用它前后完成修改开始与结束的通知，相当于把 `startOpModification` 和 `finalizeOpModification` 配对。这样驱动和监听器才能得知已有 Op 发生了变化。它不是在匹配失败时自动回滚任意修改的事务。

原地修改保留了同一个 load、同一个结果和同一个访存位置。既没有复制或删除 volatile 访问，也没有改变哪些位置实际读取。原 `@choose` 的缓存策略也还在，实测输出如下：

```mlir
%0 = tt.splat %arg1 : i1 -> tensor<8xi1>
%1 = tt.load %arg0, %0, %arg2 {cachePolicy = #tt.cache_policy<cache_modifier = cg, eviction_policy = evict_last>} : tensor<8x!tt.ptr<f32>>
tt.return %1 : tensor<8xf32>
```

此时还剩两个草稿错误。若 `tt.return %y` 仍在，直接 `eraseOp` 就会删除一个仍有使用点的定义。`replaceOp(op, load.getResult())` 先让所有 `%y` 的使用者改读 `%x`，再删掉 select。并且，完成修改必须返回 `success()`；`failure()` 表示这条规则没改 IR。把所有可能失败的检查放在第一次修改之前，正是为了守住这个约定。

## 用同一份 FileCheck 检查两个版本

`test/combine/b2.mlir` 开头有 `// RUN: triton-opt ... --triton-combine ...`。它是给测试运行器的指令，直接执行程序时只是注释。实验仓库的工具叫 `ttir-opt`，参数是 `--lab-combine`；上游的工具叫 `triton-opt`，参数是 `--triton-combine`。先分清自己测的是谁。

这两次提交中的 `CMakeLists.txt:32–35` 只给 B1 接了 FileCheck。B2 的 `combine-b2-smoke` 是冒烟测试，只运行带 `--verify-each` 的工具。后者在 Pass 边界验证 IR，不检查这次变换是否保留了原始函数的返回值。FileCheck 则把实际文本与我们写下的期望进行比较。

### 在实验仓库复现

以下 Bash 命令在 `ttlr-lab` 根目录执行。`SDK` 指向与项目匹配、含 LLVM、MLIR 和 FileCheck 的 SDK，仓库默认是相邻的 `llvm-24-b010a18d`。用 `git archive` 提取历史快照，不需要来回切换当前工作区。两版都读第二版的测试，避免同时改动规则和判据。

```bash
set -euo pipefail
SDK=${SDK:-"$(cd ../llvm-24-b010a18d && pwd)"}
root=$(mktemp -d)
git show f05c65d:test/combine/b2.mlir > "$root/b2.mlir"
for rev in 13eb558 f05c65d; do
  dir="$root/$rev"
  mkdir "$dir"
  git archive "$rev" | tar -x -C "$dir"
  cmake -S "$dir" -B "$dir/build" -G Ninja -DSDK="$SDK" -DCMAKE_BUILD_TYPE=Debug
  cmake --build "$dir/build" --target ttir-opt -j4
  "$dir/build/ttir-opt" --verify-each --lab-combine "$root/b2.mlir" > "$dir/out.mlir"
  if "$SDK/bin/FileCheck" "$root/b2.mlir" < "$dir/out.mlir"; then
    printf '%s: PASS\n' "$rev"
  else
    printf '%s: FAIL\n' "$rev"
  fi
done
diff -u "$root/13eb558/out.mlir" "$root/f05c65d/out.mlir" || test "$?" = 1
```

把 FileCheck 放在 `if` 里是因为第一版预期失败，仍需继续跑第二版。`diff` 的退出码 1 表示有差异，其他非零值才是工具错误。输出都留在 `$root` 下可继续检查。

**本次实测环境与上述标准构建的区别**：本机没有项目指定的 `b010a18d` SDK。我用 Clang 23、C++20、LLVM 24 开发版 `18f9e623`，分别编译两份历史 `Combine.cpp`，复用本机 Triton 的生成头文件和方言目标文件。入口去掉无关的 ReorderBroadcast 注册，显式引入方言头文件。直接编译在这套头文件下报 `unknown type name 'DominanceInfo'`，所以给两版都加了 `-include mlir/IR/Dominance.h`，没有改匹配和重写逻辑。若在源码里遇到同样问题，应直接包含这个头文件。这是隔离规则的对照，不是历史工程全量构建。

| 实测对象 | `--verify-each` | 同一份 B2 FileCheck | 共享 load 的返回值 |
| --- | --- | --- | --- |
| `13eb558` | 通过 | 第 59 行失败 | `%1, %1` |
| `f05c65d` | 通过 | 通过 | `%2, %1` |
| 本机上游 `triton-opt --triton-combine` | 通过 | 通过 | `%2, %1` |

第二版与上游在这份文件上的输出逐字相同。第一版与上游的差异只有前面展示的共享 load 那一处。实际失败信息开头是：

```text
b2.mlir:59:17: error: CHECK-NEXT: expected string not found in input
 // CHECK-NEXT: %[[SELECT:.*]] = arith.select %{{.*}}, %[[LOAD]], %{{.*}} : tensor<8xf32>
```

### 怎么读这条看起来很乱的检查？

拿原测试的三行一起看：

```mlir
// CHECK: %[[LOAD:.*]] = tt.load %{{.*}}, %{{.*}}, %{{.*}} {isVolatile = true} : tensor<8x!tt.ptr<f32>>
// CHECK-NEXT: %[[SELECT:.*]] = arith.select %{{.*}}, %[[LOAD]], %{{.*}} : tensor<8xf32>
// CHECK-NEXT: tt.return %[[SELECT]], %[[LOAD]] : tensor<8xf32>, tensor<8xf32>
```

- `CHECK-LABEL` 在前面定位函数，防止跑到下一个用例找答案。`CHECK` 向后找匹配行，`CHECK-NEXT` 要求紧邻上一条匹配的下一行。
- `%` 是字面字符。`[[LOAD:.*]]` 把匹配到的名字存为 `LOAD`，`[[LOAD]]` 要求后面出现同一串字符。`{{.*}}` 只用正则匹配，不保存结果。
- 第二行要求 select 真分支引用刚才的 load。第三行进一步要求先返回 select，再返回原 load。即使打印器换掉 `%1`、`%2` 也没关系。
- 第一版在 load 后面直接打印了 return，所以最先失败的是第二行。反过来，在应该消掉 select 的正例中，可以用 `CHECK-NOT: arith.select` 限定前后两次正向匹配之间不能出现它。

这三行还有一个盲点：第一行的第三个操作数写成 `%{{.*}}`。如果有人错误地换掉 `other` 却保留 select，它仍可能通过。针对这个固定签名，可以把该处收紧为 `%arg2`，或者先从函数签名捕获旧值的名字，再回引用。FileCheck 只能保证写进断言的性质。

B2 一共九个函数。重新设计回归测试时，建议按下面的目的读，而不是只数通过了几个：

| 函数名（长名称省略公共部分） | 应该观察什么 |
| --- | --- |
| `choose` | 原来没有 other，补入 `%arg2`，保留缓存策略 |
| `different_condition` | 两个独立条件，保留 select |
| `test_combine_select_masked_load_pattern` | 两条各自单用的 load，已有相同回退值，直接返回两份 load 结果 |
| `volatile_masked_load_single_use` | 替换旧 other，保留 volatile，只剩一次加载 |
| `volatile_masked_load_multi_use` | 两个返回位置不能合成一个结果 |
| `volatile_masked_load_false_after` | 回退值定义过晚，保留 select |
| `masked_load_false_after` | 去掉 volatile 仍然不能提前使用回退值 |
| `masked_load_false_depends_on_load` | 回退计算本身读取 load，不能引入环 |
| `masked_load_fail_pattern` | 真值不是 load、mask 来源无法对应、两个标量条件不同 |

## 九个函数都一样，能证明和上游完全一致吗？

打开 [Triton 固定版本的 Combine.cpp](https://github.com/triton-lang/triton/blob/b7ddcf86c0/lib/Dialect/Triton/Transforms/Combine.cpp)，搜 `CombineSelectMaskedLoadPattern`。它继承通用 `RewritePattern`，构造时指定根操作名和收益值 3，再把 `Operation *` 转成 `arith::SelectOp`。实验版用类型化基类，默认收益值为 1。收益值是驱动在候选规则间安排优先级的依据，不是预测能加速几倍。

更关键的差异在条件判断。上游这条规则要求 mask 的**直接定义**是 splat：

```cpp
auto splatOp = mask.getDefiningOp<SplatOp>();
if (!splatOp)
  return failure();
auto splatCond = splatOp.getSrc();
if (splatCond != condSelect)
  return failure();
```

单次使用、严格支配、原地修改和替换 select 的思路相同。要区分两版，得专门构造没有直接 splat 的输入。保存为 `extra.mlir`：

```mlir
tt.func @chain(%p: tensor<8x!tt.ptr<f32>>, %c: i1, %f: tensor<8xf32>) -> tensor<8xf32> {
  %a = tt.splat %c : i1 -> tensor<1xi1>
  %b = tt.broadcast %a : tensor<1xi1> -> tensor<8xi1>
  %x = tt.load %p, %b : tensor<8x!tt.ptr<f32>>
  %y = arith.select %c, %x, %f : tensor<8xf32>
  tt.return %y : tensor<8xf32>
}
tt.func @same(%p: tensor<8x!tt.ptr<f32>>, %c: tensor<8xi1>, %f: tensor<8xf32>) -> tensor<8xf32> {
  %x = tt.load %p, %c : tensor<8x!tt.ptr<f32>>
  %y = arith.select %c, %x, %f : tensor<8xi1>, tensor<8xf32>
  tt.return %y : tensor<8xf32>
}
```

```bash
build/ttir-opt --verify-each --lab-combine extra.mlir > lab.mlir
triton-opt --triton-combine extra.mlir > upstream.mlir
diff -u upstream.mlir lab.mlir
```

本机第二版 `@chain` 的函数体如下。注意 `%1` 还在，追溯来源并不等于把 mask 改成标量：

```mlir
%0 = tt.splat %arg1 : i1 -> tensor<1xi1>
%1 = tt.broadcast %0 : tensor<1xi1> -> tensor<8xi1>
%2 = tt.load %arg0, %1, %arg2 : tensor<8x!tt.ptr<f32>>
tt.return %2 : tensor<8xf32>
```

再看 `@same`，本机上游工具与第二版的实际差异如下：

```diff
- %0 = tt.load %arg0, %arg1 : tensor<8x!tt.ptr<f32>>
- %1 = arith.select %arg1, %0, %arg2 : tensor<8xi1>, tensor<8xf32>
- tt.return %1 : tensor<8xf32>
+ %0 = tt.load %arg0, %arg1, %arg2 : tensor<8x!tt.ptr<f32>>
+ tt.return %0 : tensor<8xf32>
```

本机上游工具在 `@chain` 也保留了 select。一个例子要求能跨过广播，另一个连广播都没有，恰好区分了两个独立能力。这里比较的是单独运行 Combine 的输出，不能推断完整编译流水线最后一定多一条 GPU 指令。固定链接用来阅读源码，本机已有二进制也不等于由该固定提交重新构建。

## 留一道只改一行的练习

把 `@shared` 的 `tt.return %y, %x` 改成 `tt.return %y, %y`。仍然返回两个张量，仍然只有一个 return 操作。现在应该折叠吗？

先数 `%x` 的槽位：只剩 select 真分支，一次。`%y` 则有两个使用点，但 `replaceOp` 会一起替换。条件匹配、`%f` 是参数，因而可以折叠。此时返回两遍同一个 load 结果恰恰是正确答案。开头那行 diff 单独看，并不能判断优化是否有错。

下次写原地重写，可以先在纸上标出三件事：**沿定义链证明什么值相等，沿使用链找出谁还能观察旧值，再把新操作数的使用点画到修改后的位置。** 这三个问题分别对应本次的 `getConditionSource`、`hasOneUse()` 和 `properlyDominates()`。

## 源码与延伸阅读

- [Triton 操作定义：查找 TT_LoadOp、TT_SplatOp 和 TT_BroadcastOp](https://github.com/triton-lang/triton/blob/b7ddcf86c0/include/triton/Dialect/Triton/IR/TritonOps.td) · [上游 Combine 测试](https://github.com/triton-lang/triton/blob/b7ddcf86c0/test/Triton/combine.mlir)
- [MLIR 语言参考：操作、块和区域](https://mlir.llvm.org/docs/LangRef/) · [arith.select 类型与语义](https://mlir.llvm.org/docs/Dialects/ArithOps/#arithselect-arithselectop)
- [Value.h](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/Value.h) · [Matchers.h](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/Matchers.h) · [Dominance.h](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/Dominance.h)
- [PatternRewriter 修改契约](https://mlir.llvm.org/docs/PatternRewriter/) · [FileCheck 指令与变量](https://llvm.org/docs/CommandGuide/FileCheck.html)
