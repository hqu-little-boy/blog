---
author: hqu-little-boy
pubDatetime: 2026-12-13T11:42:00Z
title: Triton 源码精读：ReorderBroadcast.cpp 为什么能先计算再广播？
featured: false
draft: false
tags:
  - Triton
  - MLIR
  - AI编译器
  - 编译原理
  - GPU
  - NPU
  - C++
  - 教程
description: 从 16 次平方缩到 4 次，逐步推导 Triton 的两条广播重排规则。用整数除法、混合类型 select 和 SmallVector 实验解释匹配、合法性与类型重建，并对照上游轴属性修复。
---

把一列数字 `[1, 2, 3, 4]` 横向重复四次，再把每个位置的数平方。请先想一下，如果手里只有纸和笔，你会写几次乘法？

```text
输入       横向重复                每个位置求平方
 1        1  1  1  1             1   1   1   1
 2        2  2  2  2             4   4   4   4
 3        3  3  3  3             9   9   9   9
 4        4  4  4  4            16  16  16  16
```

算完第三行第一格的 `3 × 3`，你已经知道剩下三格填什么。编译器还得回答一个人做题时容易忽略的问题：**下一次运行输入完全不同，凭什么保证第三行的四格依然可以共用一次乘法？**

答案藏在输入的构造方式里。Triton 是用来编写和编译并行计算程序的工具。它把程序表示成便于分析、修改的中间表示（IR）。其中 `tt.broadcast` 这条操作明确规定，四格都取自同一个源位置。这条约束对每次运行都成立。

本文精读的 Pass（编译器对程序执行的一轮处理）就在 [`lib/Dialect/Triton/Transforms/ReorderBroadcast.cpp`](https://github.com/triton-lang/triton/blob/819b798cbdeb8761dae21624b71caf9592577d06/lib/Dialect/Triton/Transforms/ReorderBroadcast.cpp)。主线固定在 `819b798`，方便逐行跟读。后文再对照 [`dee8e92` 的修改](https://github.com/triton-lang/triton/commit/dee8e92648d6896896f194a62986782e089c218d)，解释为什么新版里找不到旧的创建函数。代码片段会省略无关细节。

## 一、先看坐标，为什么十六次乘法能变成四次？

张量（Tensor）可以先理解为按多个下标访问的数据。形状（Shape）列出各维长度，秩（Rank）是维度个数。上面的输入形状是 `[4,1]`，秩为 2，共 4 个元素。输出形状是 `[4,4]`，秩仍为 2，共 16 个元素。

```dot
digraph square {
  node [shape=box, style=rounded]
  a [label="A  [4,1]"]
  b [label="广播到 [4,4]"]
  c [label="逐位置平方  16 次"]
  d [label="逐位置平方  4 次"]
  e [label="广播到 [4,4]"]
  z [label="同一个 [4,4] 结果"]
  a -> b -> c -> z
  a -> d -> e -> z
}
```

从零开始编号，输出的 `(2,0)` 和 `(2,3)` 都读取输入的 `(2,0)`。把“给定输出坐标，回到哪里读输入”写成函数 $\pi(i,j)=(i,0)$。广播 $B$ 满足

$$
B(A)_{ij}=A_{\pi(i,j)}=A_{i0}.
$$

逐元素（Elementwise）表示每个位置使用对应位置的输入独立求值。假设每个位置使用同一个确定的函数 $f$，逐个坐标代入就有

$$
f(B(A))_{ij}=f(A_{i0})=B(f(A))_{ij}.
$$

等号左边先取大张量的第 $(i,j)$ 格再计算，右边先算小张量的第 $(i,0)$ 格再取用。每一个输出位置都相等，整个张量自然相等。

多个输入时要检查**一整组参数**。若两个输入共享映射 $\pi$，那么

$$
f(B(A),B(D))_{ij}=f(A_{i0},D_{i0})=B(f(A,D))_{ij}.
$$

令 $f(x,y)=x-y$，从头到尾都由第一个数减去第二个数。这个证明没有交换两个参数，也没有改变浮点加法的括号。换成除法还要检查哪些输入允许求值，第四节会专门讨论。

### 为什么看起来像把计算移出循环？

把广播写成循环，重复的来源就很明显。`exp` 是指数函数。

```cpp
for (int i = 0; i < M; ++i)
  for (int j = 0; j < N; ++j)
    C[i][j] = exp(A[i]);

// 假设 N > 0，且这里的 exp 可以安全复用
for (int i = 0; i < M; ++i) {
  float t = exp(A[i]);
  for (int j = 0; j < N; ++j)
    C[i][j] = t;
}
```

第二段利用了 `exp(A[i])` 与 `j` 无关。把循环内不变的计算移出去叫循环不变量外提（LICM）。这里读到的 Pass 无需寻找循环，广播的源形状已经暴露了哪个下标无关。

公共子表达式消除（CSE）常用来合并两条等价操作。这里整张表的平方可能只写成**一条**张量乘法，根本没有第二条乘法可供合并。常量折叠会在编译期间算出已知表达式的结果，这里输入可以一直未知。算子融合着眼于让几个操作共享实现，这里要改变的是乘法处理的形状。

## 二、读懂一行 Triton IR

Triton 使用 MLIR，一个允许不同层次操作共存的编译器框架。按用途组织的一组操作、类型和属性称为方言（Dialect）。`tt` 属于 Triton，`arith` 提供算术操作。保留 Triton 高层张量语义的中间表示常简称 TTIR。

```mlir
%s = tt.splat %x : f32 -> tensor<2x4xf32>
%b = tt.broadcast %a : tensor<2x1xf32> -> tensor<2x4xf32>
%r = arith.addf %s, %b : tensor<2x4xf32>
```

`f32` 是 32 位浮点数。`tensor<2x4xf32>` 从左到右读作两行、四列、每格一个 `f32`。`%x` 是标量（Scalar），只有一个数。`%s` 是一个张量值，虽有八个元素，在加法里只占一个输入位置。

MLIR 采用静态单赋值（SSA）形式，一个值只有一个定义。第三行的加法是操作（Operation），`%s` 和 `%b` 是它的操作数（Operand），`%r` 是它产生的结果（Result）。某条操作读取一个值，这个读取位置叫一次使用（Use），这条操作叫使用者（User）。

```dot
digraph values {
  node [shape=box]
  x [label="%x 标量"]; a [label="%a 两行一列"]
  s [label="tt.splat"]; b [label="tt.broadcast"]
  r [label="arith.addf"]; u [label="下游使用者"]
  x -> s; a -> b
  s -> r [label="%s"]; b -> r [label="%b"]
  r -> u [label="%r"]
}
```

顺箭头看谁用结果，逆箭头看输入由谁产生。后者就是沿使用到定义的关系（Use-Def）回溯。`operand.getDefiningOp()` 只走一步。

### 四种形状操作到底改变了什么？

```text
tt.splat       3            → [[3,3,3,3], [3,3,3,3]]
tt.broadcast   [[1],[2]]    → [[1,1,1,1], [2,2,2,2]]
tt.expand_dims [1,2]        → [[1],[2]]
tt.reshape     [[1,2,3,4],    [[1,2],[3,4],
                [5,6,7,8]]  →  [5,6],[7,8]]
```

- `splat` 把同一标量填到所有位置。只要知道这个标量，就能重建任意目标形状的填充值。
- `broadcast` 把长度为 1 的维度扩展到目标长度，其他维度保留各自坐标。例子中两行可以不同。
- `expand_dims` 插入长度为 1 的维度，增加秩，元素数不变。要把一维向量变成一列再向右广播，先用它明确列轴的位置。
- `reshape` 保持元素总数。上例按普通保序语义重新分组，不涉及额外重排许可。八格变两格不能靠它完成。

张量描述的是逻辑上的值。八个位置都取 3，尚未决定内存里是否真的存八份 3。

## 三、从根操作出发，isSplat 凭什么下结论？

重写规则（Rewrite Pattern）先找满足条件的片段，再构造等价的新片段。开始匹配的那条操作叫根操作。上例从加法开始，先看它的两个直接生产者。

两条规则都用 `OpTraitRewritePattern<OpTrait::Elementwise>`。Trait 是操作声明给框架的一项性质。这样同一段匹配代码可以服务加法、比较、类型转换等实际声明了该性质的操作。求和归约会把多个位置合成一个值，矩阵乘法的一个输出要累加多对乘积，转置改变坐标对应关系，都不能直接套用第一节的同位置证明。

```mermaid
flowchart TD
  R["具有 Elementwise 特征的根操作"] --> M{"能确认无内存效果？"}
  M -->|否| X["本次不改写"]
  M -->|是| D{"输入非空且都有直接定义操作？"}
  D -->|否| X
  D -->|是| S{"全部能识别为 Splat？"}
  S -->|是| A["标量计算后 Splat"]
  S -->|否| B{"至少一个广播，源形状一致，其余均为 Splat？"}
  B -->|是| T["小张量计算后广播"]
  B -->|否| X
```

图把两条独立规则的匹配范围画到了一起。先看两边共用的判断。

```cpp
bool isSplat(Operation *op) {
  if (auto splatOp = llvm::dyn_cast<SplatOp>(op))
    return true;
  DenseElementsAttr constAttr;
  return matchPattern(op, m_Constant(&constAttr)) && constAttr.isSplat();
}
```

`dyn_cast` 尝试把传入的操作当作指定类型看待，失败时条件为假。第一条成功路径只认显式 `tt.splat`。第二条让常量匹配器提取稠密元素属性（`DenseElementsAttr`，编译期描述整组元素的数据），再看该属性是否以单值重复形式表示。

```mlir
%a = tt.splat %x : i32 -> tensor<4xi32>
%b = arith.constant dense<5> : tensor<4xi32>
%c = arith.constant dense<[1, 2, 3, 4]> : tensor<4xi32>
```

`i32` 表示 32 位整数。`%a` 的值可以每次调用都变，四格仍然一定相同。`%b` 连数值都已知，常量属性可以紧凑地只存一个 5。`%c` 也能匹配常量，却过不了最后一步。若只认操作名 `tt.splat`，一旦其他规则把常量填充折叠成 `%b`，同一条优化机会就会消失。

### “因此它只能局部识别”，这个“因此”从哪里来？

只举两个成功例子还不够。要得出能力边界，先穷尽函数返回真的路径，再找一个性质成立却无法通过任何路径的值。

```mlir
%z = arith.subi %v, %v : tensor<4xi32>
```

取任意四个定义良好的整数。即使 `%v` 等于 `[7, -3, 12, 8]`，逐项自减也得到 `[0,0,0,0]`。这次把**尚未折叠**的 `arith.subi` 传给函数。

1. 它的操作类型是整数减法，第一条路径失败。
2. 这条减法本身不能匹配为常量操作，第二条路径失败。`&&` 的左侧为假，右侧也不会求值。
3. 函数到此结束。没有代码比较减法的两个操作数是否引用同一个 SSA 值，也没有递归检查它们各自由谁产生。

外层规则确实调用了一次 `getDefiningOp()`，把减法交给辅助函数。辅助函数没有继续向上走。**返回 false 只说明没有拿到这两种证据。** 若别的规则先把减法折叠成 `dense<0>`，再次调用时，它面对的生产者已经变了。

这里也不能随手把整数减法替换为浮点减法。浮点输入可能有无穷大，正无穷减正无穷会得到非数值 NaN，不能无条件推出整张表为零。

### 如果让性质沿计算链传播，会多知道什么？

```mlir
%a = tt.splat %x : i32 -> tensor<4xi32>
%b = tt.splat %y : i32 -> tensor<4xi32>
%c = arith.addi %a, %b : tensor<4xi32>
%d = arith.muli %c, %a : tensor<4xi32>
```

```dot
digraph inference {
  node [shape=box, style=rounded]
  a [label="%a = splat(x)\n局部识别成功"]
  b [label="%b = splat(y)\n局部识别成功"]
  c [label="%c = addi\n直接检查失败\n每格都是 x+y"]
  d [label="%d = muli\n直接检查失败\n每格都是 (x+y)×x"]
  a -> c; b -> c; c -> d; a -> d
}
```

数据流分析会给每个值记录已知性质，再按照操作语义从输入推导输出。这样的推导规则叫传递函数。可以用一小段伪代码体会两种额外能力。

```text
proveUniform(v):
    p = v 的定义操作
    若没有 p，返回 未知
    若 isSplat(p)，返回 已证实
    若 p 是整数自减，且左右引用同一个值，返回 已证实
    若 p 是整数加法或乘法：
        若两个输入递归检查都已证实，返回 已证实
    返回 未知
```

自减需要识别输入之间的关系，即使两边的元素都不恒定也能推出零。加法和乘法则传播已经知道的恒定性。仅有第二种能力，仍可能漏掉自减。两者都不必知道 `x` 和 `y` 具体是多少。

这段推导只考虑定义良好的无环整数计算。实际分析要缓存共享节点的结论，在分支汇合处只保留各条路径共同保证的性质，并在循环中反复更新到结论不再变化，称为到达不动点。用有限的性质概括许多可能的具体值，是抽象解释的基本思路。

可靠性要求每个“已证实”都成立，完备性要求所有成立的都能证出。漏掉 `%z` 会少做一次优化。把 `[1,2,3,4]` 错判为全相同，却可能让程序算错。更进一步，即使 `proveUniform(%c)` 成功，重写器仍需找到或生成标量 `x+y`。**证明存在一个共同值和拿到可直接使用的标量，是两项工作。**

## 四、没有内存效果，为什么还不能随便移动除法？

两条规则进入 `matchAndRewrite` 后，最先遇到相同的检查。

```cpp
if (!isMemoryEffectFree(op))
  return failure();
```

假设某个自定义操作每处理一个数就给外部计数器加一，然后返回输入的两倍。对八个相同输入做八次和只做一次，输出张量可以相同，计数器却相差七。逐元素的数值公式没有描述这个差别。

### 只读为什么也算 Effect？

MLIR 的 [内存效果接口](https://mlir.llvm.org/docs/Rationale/SideEffectsAndSpeculation/) 描述读取、写入、分配和释放资源的行为。读取不修改数据，却依赖执行当时的资源状态。

```mlir
%a = memref.load %buf[%i] : memref<128xi32>
memref.store %v, %buf[%i] : memref<128xi32>
%b = memref.load %buf[%i] : memref<128xi32>
```

`memref` 表示对存储区的引用。假设原来第 `i` 格是 7，中间写入 9。上下两条读取的输入名字完全一样，结果却依次为 7 和 9。只看是否写内存就合并两次读取，会丢掉这次变化。

`isMemoryEffectFree` 依赖方言通过接口等机制提供的信息。无法确认没有内存效果时，规则也会退出。自定义硬件操作若漏报计数器写入，框架无法凭操作名补出这项约束。

### Pure 比无内存效果多问了什么？

在 MLIR 用来声明操作的 TableGen 描述中，[`Pure` 的定义](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/Interfaces/SideEffectInterfaces.td)组合了两项保证。

```text
Pure = NoMemoryEffect + AlwaysSpeculatable
```

推测执行（Speculation）在这里指编译器让一条操作在原本可能不执行的路径上也执行。`AlwaysSpeculatable` 保证操作本身无需额外输入条件就允许推测执行。真正移动时还要保证输入已经可用，例如定义必须支配使用，即到达使用点的每条相关路径都经过定义。

`isPure(op)` 则查询具体实例，要求 `isMemoryEffectFree(op)` 与 `isSpeculatable(op)` 都成立。有些操作只在特定条件下可推测执行。若接口能从当前输入证明条件成立，这个实例也可能通过查询。

看下面两条路径，固定被除数为 12，除法采用 MLIR 有符号整数除法 `arith.divsi` 的语义。

```mermaid
flowchart TD
  subgraph L["原程序"]
    A{"b 非零？"} -->|是| B["返回 12 / b"]
    A -->|否| C["返回 0"]
  end
  subgraph R["试图外提"]
    D["先算 t = 12 / b"] --> E{"b 非零？"}
    E -->|是| F["返回 t"]
    E -->|否| G["返回 0"]
  end
```

`b = 3` 时都得到 4，`b = -2` 时都得到 -6。现在把手指放在右图的第一格，令 `b = 0`。还没走到判断，除法已经执行。左图却能正常返回 0。只需要这一个反例，就能否定这种无条件外提。

### Trap 和 UB 到底差在哪里？

[`arith.divsi` 的规定](https://mlir.llvm.org/docs/Dialects/ArithOps/#arithdivsi-arithdivsiop)里，除零和最小有符号整数除以 `-1` 都会导致未定义行为（Undefined Behavior，UB）。以 32 位为例，$-2^{31}$ 取反得到 $2^{31}$，超过最大可表示值 $2^{31}-1$。所以一般情形下仅检查除数非零还不够。

UB 表示该层语义不再保证这次执行的行为。陷阱（Trap）则是规定的控制转移，例如遇到断点后转入异常处理代码。UB 不承诺一定触发陷阱。硬件甚至可以明确给出一个商，例如 [RISC-V 的 DIV](https://docs.riscv.org/reference/isa/unpriv/m-st-ext.html) 在除零时返回全 1 的位模式。不能据此把 MLIR 中的除零当成返回 `-1` 的正常计算。

还有一类风险完全不需要内存。假设一个操作在某些输入上永远不返回，把它提前到原本跳过它的路径上，程序可能从正常结束变为永久等待。这也是推测执行需要单独判断的原因。

### 既然如此，这里为什么没有直接要求 isPure？

把外提和这份源码的变换摆在一起。假设张量非空，所有位置都有效，下面两段处在相同的控制流条件下。

```mlir
// 原来
%a = tt.splat %x : i32 -> tensor<4xi32>
%b = tt.splat %y : i32 -> tensor<4xi32>
%q = arith.divsi %a, %b : tensor<4xi32>

// 重排后
%t = arith.divsi %x, %y : i32
%out = tt.splat %t : i32 -> tensor<4xi32>
```

| 输入 | 原来 | 重排后 |
| --- | --- | --- |
| `8, 2` | 四格都为 4 | 算出 4 再填四格 |
| `8, 0` | 已有 UB | 仍有 UB |
| `INT_MIN, -1` | 已有 UB | 仍有 UB |
| 所在分支未进入 | 没有除法 | 没有除法 |

最后一行是关键。外提改变了在哪些路径执行，重排只把相同输入对的重复求值缩成一次。对原来定义良好的输入，新除法的参数在原程序里已经出现过。表中的 UB 也绝不能当成一个可以填满四格的数。

强制要求任何时候都能推测执行，可能错过这种合法重排。这个例子解释了两类变换所需证明的差别，无法替源码作者断言设计动机。

**试着删掉“非空”这个假设。** 假设另一种方言允许空张量，并规定空张量逐元素除法不求任何商。原来求值零次，标量化后求值一次，`y = 0` 就会引入新的 UB。这个假设反例用于审查规则迁移的边界，不代表 Triton 接受这种输入。

最后还要检查 [MLIR 的操作特征](https://mlir.llvm.org/docs/Traits/)。`Elementwise` 描述对应位置的计算，`Scalarizable` 描述能否系统地改写为对应标量形式，`Vectorizable` 和 `Tensorizable` 涉及推广到向量和张量。源码只显式按第一项匹配。若自定义操作的验证器只接受张量，即使数值上逐格独立，创建同名标量操作也可能直接验证失败。

## 五、第一条规则怎样从张量里拿到标量？

`MoveSplatAfterElementwisePattern` 的目标可以写成

$$
f(\operatorname{Splat}(x),\operatorname{Splat}(y))
=\operatorname{Splat}(f(x,y)).
$$

从下面的加法开始跟踪。左侧输入来自运行时参数，右侧输入来自常量。

```mlir
%a = tt.splat %x : f32 -> tensor<128xf32>
%b = arith.constant dense<3.0> : tensor<128xf32>
%r = arith.addf %a, %b : tensor<128xf32>
```

### 为什么先看完所有输入，再走第二遍？

```cpp
for (auto operand : op->getOperands()) {
  auto definingOp = operand.getDefiningOp();
  if (!definingOp)
    return failure();

  if (!isSplat(definingOp)) {
    return failure();
  }
}

if (op->getNumOperands() <= 0)
  return failure();
```

如果只有一个输入恒定，`[3,3,3,3] + [1,2,3,4]` 会得到 `[4,5,6,7]`。所以一个输入匹配就停下来还远远不够。

函数参数属于块参数（Block Argument），由进入这段代码的边界提供，没有产生它的操作。直接把张量参数传给加法，`getDefiningOp()` 为空。这里 `%x` 虽然也是参数，加法实际读取的是 `%a`，其生产者明确是 `tt.splat`，所以可以通过。要看清**在哪个值上**调用了查询。

零输入时循环一次也不执行，没有机会失败。逻辑上“每个输入都符合”可以空泛成立，实际却没有一个填充源能提取，所以还要排除零输入。

假如一边检查一边生成常量，直到第三个输入才失败，前两个常量已经写进 IR。[MLIR 重写规则](https://mlir.llvm.org/docs/PatternRewriter/)要求匹配成功后才开始修改。两遍扫描让第一遍负责确认，第二遍放心构造。

### 为什么一个输入能直接取，另一个却要 materialize？

```cpp
for (unsigned iOp = 0; iOp < operands.size(); ++iOp) {
  auto definingOp = operands[iOp].getDefiningOp();

  DenseElementsAttr constAttr;
  if (auto splatOp = llvm::dyn_cast<SplatOp>(definingOp)) {
    scalarOperands[iOp] = splatOp.getSrc();
  } else if (matchPattern(definingOp, m_Constant(&constAttr)) &&
             constAttr.isSplat()) {
    auto value = constAttr.getSplatValue<Attribute>();
    scalarOperands[iOp] = arith::ConstantOp::materialize(
        rewriter, value, constAttr.getElementType(), loc);
  } else {
    llvm_unreachable("Expected a splat");
  }
}
```

`%a` 的源 `%x` 已经是一个可用的 SSA 值。`%b` 的 `3.0` 藏在属性（Attribute，附在操作上的编译期信息）里。加法的输入槽要接 SSA 值，无法直接接一个属性。物化（materialize）就是在这里把属性变成一条常量操作产生的值。

```dot
digraph sources {
  node [shape=box]
  a [label="%a = tt.splat %x"]; b [label="%b = dense<3.0>"]
  x [label="%x 已存在"]; k [label="浮点属性 3.0"]
  v [label="%c3 = arith.constant 3.0"]
  r [label="标量 addf"]; s [label="tt.splat 恢复 128 格"]
  a -> x [label="getSrc"]; b -> k [label="getSplatValue"]
  k -> v [label="materialize"]; x -> r; v -> r; r -> s
}
```

`llvm_unreachable` 表达了两遍扫描间的约定。若以后让 `isSplat` 额外接受自减，却忘记在这里生成零常量，第一遍通过后第二遍就会走到原本认为不可能到达的位置。这是扩展匹配器时很容易漏掉的另一半工作。

### 为什么结果类型要单独循环？

```cpp
auto resultTypes = op->getResultTypes();
llvm::SmallVector<Type, 4> scalarResultTys;
for (auto resultTy : resultTypes) {
  auto elemTy = dyn_cast<TensorType>(resultTy).getElementType();
  scalarResultTys.push_back(elemTy);
}
```

看 `arith.cmpf olt`。`olt` 表示有序小于，即两个浮点数都不是 NaN 且左侧小于右侧。比较得到一位真假值 `i1`。

```mlir
// 冒号后写的是被比较的输入类型
%mask = arith.cmpf olt, %a, %b : tensor<128xf32>

// 缩小后
%bit = arith.cmpf olt, %x, %y : f32
%out = tt.splat %bit : i1 -> tensor<128xi1>
```

若从第一个输入取结果类型，就会让比较返回 `f32`。换成整数扩宽，输入可能是 `i32`、输出是 `i64`。整数转指针的输出甚至可能是 `!tt.ptr<f32>`，即指向浮点数的指针。正确依据始终是**原来每一个结果自己的元素类型**。

多结果操作还可能同时返回和与进位。设两个结果分别是整数张量和布尔张量，循环就生成 `[i32, i1]`，后面分别恢复两个张量。这里直接在类型转换结果上调用 `getElementType()`，隐含所有相关结果都是张量的前提。迁移到允许混合标量结果的方言时需要先验证。

## 六、SmallVector 型参里的 4 是谁定的？

```cpp
llvm::SmallVector<Type, 4> scalarResultTys;
```

先猜一个数。对 `tensor<128x128xf32>` 做一次返回单个张量的加法，上面的循环结束时，容器里有多少个元素？

只有一个，内容是 `f32`。16384 描述张量有几格，2 是秩，1 是结果个数。剩下的 4 描述 C++ 容器对象内部预留了几个 `Type` 的空间。`Type` 是引用编译器类型信息的轻量句柄。

普通 `std::vector` 通常另外分配一段连续存储。`SmallVector` 把短序列直接放在对象内部，这叫小缓冲区优化。局部变量的内联空间通常随对象在栈上，若对象本身在堆上，内联空间也跟着在堆上。

```dot
digraph storage {
  node [shape=record]
  a [label="{插入第 4 个后|size = 4|{T1|T2|T3|T4}}"]
  b [label="{插入第 5 个后|size = 5|原内联空间不再承载序列}"]
  c [label="{新分配的连续空间|{T1|T2|T3|T4|T5|…}}"]
  a -> b [label="扩容并迁移"]; b -> c [label="data()"]
}
```

为什么连前四个都要搬？调用者可以用 `data()[i]` 访问第 `i` 项。若前四个留在原处、第五个单独放到另一块内存，这种连续访问就失效了。扩容后也要重新取得指针，不能继续解引用旧地址。

### 用 LLVM 21 观察第五次插入

把下面的程序保存为 `sv.cpp`。用整数做实验能排除创建 MLIR 类型的干扰。

```cpp
#include "llvm/ADT/SmallVector.h"
#include <iostream>
int main(){
  llvm::SmallVector<int,4> v;
  for(int i=0;i<6;++i){
    v.push_back(i);
    std::cout<<v.size()<<" "<<v.capacity()<<" "<<(void*)v.data()<<"\n";
  }
}
```

```bash
g++ sv.cpp $(llvm-config-21 --cxxflags --ldflags --libs support) -o sv
./sv
```

这里是一次实测，地址用 A、B 代替。

```text
size  capacity  data
1     4         A
2     4         A
3     4         A
4     4         A
5     9         B
6     9         B
```

`size()` 数已经放入的元素，`capacity()` 数当前空间最多容纳的元素。第 5 行容量变成 9 是这个版本的增长策略，代码不应依赖这个具体数字。

### 为什么写死，不能用 op->getNumResults() 吗？

这里有两个时间点。编译 Triton 本身时，C++ 编译器就要决定对象占多少字节。内联缓冲区可以想象为对象里的一块 `N × sizeof(Type)` 字节的空间，模板参数 `N` 必须在这个时间点确定。等 Triton 运行起来，读到用户写的某条加法，才能查询这条操作有几个结果。

运行时知道数量依然有用。

```cpp
llvm::SmallVector<Type, 4> types;
types.reserve(op->getNumResults());  // 容量至少够用，size 仍为 0
for (Type t : op->getResultTypes())
  types.push_back(cast<TensorType>(t).getElementType());
```

对比源码里的 `scalarOperands(operands.size())`，带长度构造会先创建对应数量的槽位，随后可以按下标赋值。只调用 `reserve` 后直接写 `types[0]` 仍然越界。

为什么不预留 128 个？假设句柄 8 字节、管理字段 16 字节，忽略额外对齐，预留 4 个约占 48 字节，预留 128 个约占 1040 字节。哪怕最终只放一个结果，预留空间也随对象存在。常见加法、比较、选择都只有一个结果，4 能覆盖这些情况和少量多结果操作。源码没有给出 4 最优的测量依据。

[LLVM 编程手册](https://llvm.org/docs/ProgrammersManual.html#llvm-adt-smallvector-h)建议没有明确理由时可写 `SmallVector<Type>`，由默认策略按元素大小选择内联容量，目标对象大小约 64 字节。这里省下的是运行编译器的主机 CPU 上的分配开销，生成的 GPU 程序不因此少算一次乘法。

## 七、标量已经算出来了，为什么还要再建一条 Splat？

把第五节的输入和结果类型交给旧版的辅助函数。`PatternRewriter` 是负责修改 IR 并通知重写框架的对象，`ValueRange` 和 `TypeRange` 分别提供一组值和类型的访问视图。

```cpp
Operation *cloneWithNewArgsAndResultTypes(PatternRewriter &rewriter,
                                          Operation *op, ValueRange newOperands,
                                          TypeRange newTypes) {
  OperationState newElementwiseState(op->getLoc(), op->getName());
  newElementwiseState.addOperands(newOperands);
  newElementwiseState.addTypes(newTypes);
  newElementwiseState.addAttributes(op->getAttrs());
  return rewriter.create(newElementwiseState);
}
```

`OperationState` 是创建操作前的描述。以加法为例，保留原操作名 `arith.addf` 和源码位置，换入 `%x, %c3` 和结果类型 `f32`。如果写死创建 `arith::AddFOp`，同样的逻辑遇到乘法、比较、指数函数都要再写一遍。

属性也有实际含义。比较时 `olt` 决定比较关系，浮点快速数学标志决定允许哪些浮点简化。只复制操作名无法恢复这些信息。另一方面，这个函数没有复制内部代码区域（Region）或控制流后继（Successor），不能拿它重建任意带分支或循环体的操作。新建的结果也有独立的 SSA 身份。

```cpp
auto newOp = cloneWithNewArgsAndResultTypes(rewriter, op, scalarOperands,
                                            scalarResultTys);

for (unsigned iRes = 0; iRes < resultTypes.size(); ++iRes) {
  auto newResult = SplatOp::create(rewriter, loc, resultTypes[iRes],
                                   newOp->getResult(iRes));
  rewriter.replaceAllUsesWith(op->getResult(iRes), newResult);
}
return success();
```

代入刚才的值，新片段如下。

```mlir
%c3 = arith.constant 3.0 : f32
%t = arith.addf %x, %c3 : f32
%out = tt.splat %t : f32 -> tensor<128xf32>
```

假设下游是 `tt.return %r : tensor<128xf32>`。若直接把 `%r` 换成 `%t`，函数承诺返回一整行，却只交出一个标量。把它换成 `%out` 就能保留函数签名。多结果时，循环按第几个结果一一对应，分别补回各自的外层类型。这解释了为什么无需引入统一改写函数签名和调用方的类型转换器（TypeConverter）。

旧版 `replaceAllUsesWith` 改的是每个使用位置，调用本身没有删除原加法。没有使用者、删除又安全的操作可由后续死代码消除（DCE）清理。稍后会看到新版在这里换用了另一个接口。

## 八、第二条规则到底支持几个 Broadcast？

`MoveBroadcastAfterElementwisePattern` 处理的源通常仍有多个不同的值。比如 `[[1],[2]]` 广播后求指数，两行分别需要 `exp(1)` 与 `exp(2)`。缩到一个标量会丢掉行间差异，缩回两行一列则刚好。

旧版注释写着 `Not handled: multiple broadcasted arguments`。如果只读这行，就会错过下面的分支。

```cpp
auto operands = op->getOperands();
bool seenBroadcast = false;
ArrayRef<int64_t> srcShape;
for (auto operand : operands) {
  auto definingOp = operand.getDefiningOp();
  if (!definingOp) {
    return failure();
  }
  auto getSrcShape = [](BroadcastOp b) {
    return b.getSrc().getType().getShape();
  };
  if (auto broadcastOp = llvm::dyn_cast<BroadcastOp>(definingOp)) {
    if (!seenBroadcast) {
      seenBroadcast = true;
      srcShape = getSrcShape(broadcastOp);
    } else if (srcShape != getSrcShape(broadcastOp)) {
      // If the broadcast have different types we cannot re-order.
      return failure();
    }
  } else if (!isSplat(definingOp)) {
    // Not splat or broadcast
    return failure();
  }
}
if (!seenBroadcast)
  return failure();

```

`ArrayRef` 是借用现有连续数据的只读视图，这里记下第一条广播的源形状。逐个代入会看得更清楚。

| 正在检查的输入 | `seenBroadcast` | `srcShape` | 接下来 |
| --- | --- | --- | --- |
| `splat(x)` | false | 未确定 | 继续 |
| 第一条广播来自 `[2,1]` | true | `[2,1]` | 保存形状 |
| 第二条广播来自 `[2,1]` | true | `[2,1]` | 相等，继续 |
| 若再来一条来自 `[1,4]` | true | `[2,1]` | 不等，失败 |

所以实际限制是所有广播源形状相同。没有广播时，即使所有填充都通过，循环后也要拒绝。此时没有参考形状，第一条规则已经能直接处理。

### 同样都广播到两行四列，为什么有的加法不能缩小？

```text
A = [[1],[2]]      D = [[10],[20]]       E = [[10,20,30,40]]

广播 A + 广播 D                   广播 A + 广播 E
11  11  11  11                   11  21  31  41
22  22  22  22                   12  22  32  42
```

左边固定行号后，任意列都拿到同一对数。右边从 `(0,0)` 走到 `(0,1)`，第一项仍为 1，第二项从 10 变成 20。只算第一列再复制，会把正确的 21 错填成 11。只算第一行也会丢掉第二行的变化。

```dot
digraph maps {
  node [shape=box]
  p [label="输出 (i,j)"]
  a [label="A 取 (i,0)"]; d [label="D 取 (i,0)"]; e [label="E 取 (0,j)"]
  l [label="A + D 只依赖 i"]; r [label="A + E 依赖 i 和 j"]
  p -> a; p -> d; p -> e
  a -> l; d -> l; a -> r; e -> r
}
```

回看 [Combine.cpp 的矩阵乘法识别](/posts/triton-combine-tablegen-ssa-guide/)。`[M,K,1]` 和 `[1,K,N]` 广播后相乘得到 $T_{mkn}=A_{mk}B_{kn}$，两侧分别贡献行和列。此处不能把乘法退回其中一边的形状。若接下来沿 `K` 求和，整个子图才具有矩阵乘法结构，满足其他条件时可由 Combine 识别成点积操作。

### 源形状不同，数学上就一定没有优化空间吗？

把例子升到三维。`[8,1,1]` 和 `[1,16,1]` 都广播到 `[8,16,32]`。第一项依赖第一轴，第二项依赖第二轴，谁也不依赖第三轴。

```mermaid
flowchart TD
  A["A 形状 8×1×1"] --> C["局部广播到 8×16×1"]
  B["B 形状 1×16×1"] --> D["局部广播到 8×16×1"]
  C --> E["128 次加法"]
  D --> E
  E --> F["最后沿第三轴扩展到 8×16×32"]
```

逐轴找出所有输入必须保留的长度。某轴全是 1 就保留 1，有非 1 的长度则要求这些非 1 长度相容。这样可以找到共同的 `[8,16,1]`，把 4096 次加法缩成 128 次。旧规则直接比较形状，会在第二个输入处退出。这是可研究的扩展，还要评估新引入的两次局部广播的代价。

## 九、为什么偏偏是 `tensor<2x1xi1>`？

先把每个类型还给它所属的操作数。`arith.select` 对应 `flag ? a : b`，条件为真选 `a`，否则选 `b`。本例使用逐元素布尔条件张量。

```mlir
%cond = tt.splat %flag : i1 -> tensor<2x4xi1>
%a = tt.broadcast %src : tensor<2x1xf32> -> tensor<2x4xf32>
%b = arith.constant dense<100.0> : tensor<2x4xf32>
%r = arith.select %cond, %a, %b : tensor<2x4xi1>, tensor<2x4xf32>
```

取 `%src = [[10],[20]]`。先不要看 C++，把第一行的四次选择写出来。

```text
第 0 行  flag ? 10 : 100   flag ? 10 : 100   flag ? 10 : 100   flag ? 10 : 100
第 1 行  flag ? 20 : 100   flag ? 20 : 100   flag ? 20 : 100   flag ? 20 : 100
```

每行保留一次就够。两行的真值候选不同，不能合并掉行。于是小选择有两个位置 `(0,0)` 和 `(1,0)`，每个位置需要一个真假条件、两个浮点候选。现在可以分开回答类型里的三个数字。

- `2` 来自两行不同的候选数据。
- `1` 来自每行只需保留一列。
- `i1` 来自选择条件的职责。每个位置回答真或假。

```dot
digraph types {
  node [shape=box, style=rounded]
  a [label="广播源 %src\ntensor<2x1xf32>"]
  b [label="原条件 %cond\ntensor<2x4xi1>"]
  s [label="取形状 [2,1]"]; t [label="取元素类型 i1"]
  n [label="新条件类型\ntensor<2x1xi1>"]
  a -> s -> n; b -> t -> n
}
```

### 对照源码走一遍三个输入

```cpp
BroadcastOp broadcastOp;
for (auto operand : operands) {
  broadcastOp = operand.getDefiningOp<BroadcastOp>();
  if (broadcastOp) {
    break;
  }
}

auto srcTy = broadcastOp.getSrc().getType();
auto bcSrcShape = srcTy.getShape();

// Reshape operands to match srcShape
```

第一个输入 `%cond` 的生产者是填充，跳过。第二个输入 `%a` 找到了广播，取它的源得到 `srcTy = tensor<2x1xf32>`，从中抽出 `bcSrcShape = [2,1]`。前一轮已经证明所有广播源形状相同，所以取第一条就够。

```cpp
for (auto operand : operands) {
  auto definingOp = operand.getDefiningOp();
  if (auto broadcastSrcOp = llvm::dyn_cast<BroadcastOp>(definingOp)) {
    newOperands.push_back(broadcastSrcOp.getSrc());
    continue;
  }
  auto elemTy =
      dyn_cast<RankedTensorType>(operand.getType()).getElementType();
  auto newTy = srcTy.clone(bcSrcShape, elemTy);
  if (auto splatOp = llvm::dyn_cast<SplatOp>(definingOp)) {
    auto newSplat = SplatOp::create(rewriter, loc, newTy, splatOp.getSrc());
    newOperands.push_back(newSplat);
    continue;
  }
  DenseElementsAttr constAttr;
  if (matchPattern(definingOp, m_Constant(&constAttr)) &&
      constAttr.isSplat()) {
    auto scalarValue = constAttr.getSplatValue<Attribute>();
    auto splatValue = SplatElementsAttr::get(newTy, scalarValue);
    auto newConstant =
        arith::ConstantOp::create(rewriter, loc, newTy, splatValue);
    newOperands.push_back(newConstant);
    continue;
  }
  llvm_unreachable("Expected broadcast or splat");
}
```

1. **轮到条件**。从 `%cond` 的旧类型取 `elemTy = i1`。`srcTy.clone(bcSrcShape, elemTy)` 得到 `tensor<2x1xi1>`。这个调用只构造类型，不会修改源张量。接着才用 `%flag` 创建更小的填充。
2. **轮到真值**。`%a` 来自广播，直接把已有的 `%src` 放入新操作数序列。`continue` 使它跳过后面的类型重建。
3. **轮到假值**。取出浮点属性 100，使用新类型构造重复常量属性，再创建两行一列的张量常量。第一条规则需要一个标量常量，这里需要的是小张量常量。

若偷懒写 `auto newTy = srcTy`，重建条件时就会要求下面这条非法操作。

```mlir
// 故意写错
%bad = tt.splat %flag : i1 -> tensor<2x1xf32>
```

填充只能重复原值，不能顺便把布尔值转换成浮点数。即便另加转换凑出浮点张量，`select` 的条件位置也不接受它。反过来，若第一个广播源恰好是布尔条件，照搬它又会把浮点候选变成布尔值。

`arith.select` 还允许用一个标量条件选择整个张量。这里讨论的是这条通用规则如何保留原有的逐元素条件形式。它没有专门为 `select` 切换到另一种形式。

### 为什么不直接调用 RankedTensorType::get？

有确定维度个数的张量类型叫 `RankedTensorType`。除了形状和元素类型，它还可以携带编码（Encoding），例如描述张量元素怎样分配给硬件线程的布局信息。只给 `get` 传形状和元素类型可能漏掉编码。`clone` 以已有类型为模板，按类型接口规则保留相关信息。

这也留下审查问题。源码比较的是形状，直接复用的广播源可能各有编码。若把这段逻辑移到已经分配复杂布局的阶段，还要检查编码之间是否兼容，以及改变元素类型后编码是否仍合法。

```cpp
llvm::SmallVector<Type, 4> newResultTypes;
auto resultTypes = op->getResultTypes();
for (auto resultTy : resultTypes) {
  auto elemTy = dyn_cast<RankedTensorType>(resultTy).getElementType();
  newResultTypes.push_back(srcTy.clone(bcSrcShape, elemTy));
}

// Create new op and broadcast results
auto newOp = cloneWithNewArgsAndResultTypes(rewriter, op, newOperands,
                                            newResultTypes);
for (unsigned iRes = 0; iRes < newResultTypes.size(); ++iRes) {
  auto newResult = BroadcastOp::create(rewriter, loc, resultTypes[iRes],
                                       newOp->getResult(iRes));
  rewriter.replaceAllUsesWith(op->getResult(iRes), newResult);
}
```

结果循环也从每个旧结果取元素类型。换成浮点比较时，输入为浮点，缩小后的输出仍须为布尔。最后按照旧结果的完整类型广播回来。

下面是文末 `@choose` 的实测核心输出，省略位置标记，保留编译器分配的值名。

```mlir
%cst = arith.constant dense<1.000000e+02> : tensor<2x1xf32>
%0 = tt.splat %arg0 : i1 -> tensor<2x1xi1>
%1 = arith.select %0, %arg1, %cst : tensor<2x1xi1>, tensor<2x1xf32>
%2 = tt.broadcast %1 : tensor<2x1xf32> -> tensor<2x4xf32>
```

手算两条路径检查一下。`flag=true` 时小结果为 `[[10],[20]]`，广播后第一行全 10，第二行全 20。`flag=false` 时小结果为 `[[100],[100]]`，广播后八格全 100。两种情况下都只做两次逻辑选择，原函数依旧收到八格浮点数。

## 十、共享的广播怎么办，规则又是怎样连起来的？

### 为什么不用 hasOneUse？

`hasOneUse()` 检查一个值是否只被使用一次。假设广播结果还要送给另一条无法重排的乘法。

```dot
digraph shared {
  node [shape=box]
  subgraph cluster_before {
    label="改写前"
    a [label="A"]; b [label="广播"]; e [label="大 exp"]; m [label="乘法"]
    a -> b; b -> e; b -> m
  }
  subgraph cluster_after {
    label="改写后"
    c [label="A"]; d [label="原广播"]; f [label="小 exp"]; n [label="乘法"]; g [label="新广播"]
    c -> d -> n; c -> f -> g
  }
}
```

若原地改掉旧广播，乘法也会看到变化。现在新指数函数直接连到 `A`，改的是旧指数函数结果的使用位置，乘法仍从原广播取值。相比之下，[Combine 中的加载与选择合并](/posts/triton-combine-tablegen-ssa-guide/)若改变了共享加载在掩码为假时提供的值，就可能波及另一位使用者。

这里多一个使用者不会破坏上述等价关系，却可能让旧广播无法删除。图中广播从一条变成两条。合法性和收益需要分开判断。

### isSplat 看不穿加法，为什么最终连平方根也能标量化？

```mermaid
flowchart TD
  A["两个 Splat → 张量加法 → 张量 exp → 张量 sqrt"]
  B["标量加法 → Splat → 张量 exp → 张量 sqrt"]
  C["标量加法 → 标量 exp → Splat → 张量 sqrt"]
  D["标量加法 → 标量 exp → 标量 sqrt → Splat"]
  A -->|"改写加法"| B
  B -->|"exp 的直接输入变了"| C
  C -->|"sqrt 的直接输入变了"| D
```

贪婪重写驱动器（Greedy Rewrite Driver）维护待检查操作的工作列表（Worklist）。重写器通知驱动器哪些使用者换了输入，这些操作就有机会重新匹配。上图表示一种可能的改写顺序。第一步后 `exp` 的生产者已经从加法变为填充，`isSplat` 每次仍然只看眼前的操作。

两条规则也能相互配合。把上图标量加法后的填充与另一条 `[4,1] → [4,8]` 广播相乘，第一条规则使加法的结果显式成为填充，第二条规则接着能把乘法缩回 `[4,1]`。

### 为什么额外注册三组规范化规则？

```cpp
void runOnOperation() override {
  MLIRContext *context = &getContext();
  RewritePatternSet patterns(context);
  ModuleOp m = getOperation();

  BroadcastOp::getCanonicalizationPatterns(patterns, context);
  ExpandDimsOp::getCanonicalizationPatterns(patterns, context);
  ReshapeOp::getCanonicalizationPatterns(patterns, context);
  // elementwise(broadcast(a)) => broadcast(elementwise(a))
  patterns.add<MoveBroadcastAfterElementwisePattern>(context);
  // elementwise(splat(a), splat(b), ...) => splat(elementwise(a, b, ...))
  patterns.add<MoveSplatAfterElementwisePattern>(context);

  if (applyPatternsGreedily(m, std::move(patterns)).failed())
    signalPassFailure();
}
```

规范化（Canonicalization）会把等价但冗余的表示化简。重排后可能出现连续广播、填充后插入维度、连续重塑等组合。把相应规则放在同一个工作列表里，形状化简可以暴露新的重排机会，反过来也一样。具体哪种组合能消掉取决于各操作注册的规则。

通用 Canonicalizer 收集的规则范围更广。这里显式取三组，再加两条专用规则，驱动器仍可以做折叠和简单死代码清理。此处没有另设迭代上限，驱动器报告失败时直接调用 `signalPassFailure()`。对照带 `testConvergence` 开关的 Canonicalizer，是否把未收敛当作失败由外层 Pass 决定。

### 单次匹配要扫完整张表吗？会不会一直改下去？

设有 $p$ 个输入、$q$ 个结果、秩为 $r$，把常量匹配和类型查询视为有界开销。标量路径扫描输入和结果的结构成本约为 $O(p+q)$。广播路径还要逐维比较或构造形状，正秩时可粗估为 $O((p+q)r)$。替换使用位置还要计入受影响的使用次数，工作列表也可能多次访问同一操作。这些估计不能直接当作整轮运行时间。

对 `[1024,1024]` 的广播，形状比较只涉及两个维度。编译器没有逐格验证一百多万个数是否相等。

若每次改写都严格缩小计算形状且旧计算已清理，把各逐元素计算的逻辑元素数加起来，标量按 1 计，总和就会下降。这个直觉有边界。同形状广播可能没有严格下降，旧操作可能暂时存在，其他规范化规则也会改图。单靠这个总和无法证明整个规则集合必然收敛。

## 十一、一次上游修复，为什么原样复制属性也会出错？

回到旧函数的 `addAttributes(op->getAttrs())`。想象一条二维整数加法带着 `tt.divisibility = dense<[16, 8]> : tensor<2xi32>`。这个提示按轴给出整除信息。加法变成标量后，它还应该带着原来两条轴的信息吗？

这里有两个必须分开的问题。计算用什么比较谓词、允许哪些浮点行为，决定计算本身。沿某轴有多少连续位置、多少位置保持恒定，则描述特定形状上的结果。即使秩保持为 2，把一行从 128 格缩成 1 格，原先描述一整行的提示也需要重新审视。

[上游问题 #13209](https://github.com/triton-lang/triton/issues/13209) 记录了轴提示与新结果不匹配的风险。2026 年 12 月 11 日合入的 [修改 #13212](https://github.com/triton-lang/triton/pull/13212) 给出了具体处理办法。对照[新版辅助函数](https://github.com/triton-lang/triton/blob/dee8e92648d6896896f194a62986782e089c218d/lib/Dialect/Triton/Transforms/ReorderBroadcast.cpp#L23-L41)读下面这张图。

```dot
digraph hints {
  node [shape=box, style=rounded]
  old [label="旧大张量计算"]
  inner [label="mlir::clone 创建内部小计算\n移除三类轴提示"]
  hints [label="tt.contiguity\ntt.divisibility\ntt.constancy"]
  outer [label="外层 Splat 或 Broadcast\n恢复原结果类型并附上提示"]
  users [label="replaceOp 替换旧根操作"]
  old -> inner -> outer -> users
  old -> hints -> outer [style=dashed]
}
```

新版共用 `expandElementwiseResults`。它筛出三类可丢弃属性，分别涉及连续性、整除性和恒定性，从内部计算移除，再附到恢复原形状的扩展操作上。最后收集所有新结果，调用 `replaceOp` 替换并移除旧根操作。旧输入生产者是否还需保留，仍取决于其他使用者。

为什么能把提示放回外层？证明等价时承诺的正是原输出每个位置的值不变，原来的坐标系也恢复了。这个理由对内部小结果并不成立。阅读旧代码时发现的风险在这里已经有了对应修复，不能据旧版推断所有版本都会出错。

## 十二、逻辑计算缩小 128 倍，为什么 GPU 未必快 128 倍？

设广播前各轴长度为 $s_i$，广播后为 $d_i$，形状非空。对于一次逐元素计算，前后要处理的位置数分别为

$$
N_{\mathrm{before}}=\prod_i d_i,\qquad
N_{\mathrm{after}}=\prod_i s_i,\qquad
R=\frac{N_{\mathrm{before}}}{N_{\mathrm{after}}}.
$$

对全填充输入，缩小后的标量按一个位置计。固定输出 `[128,128]`，比较三种来源。

| 计算所需的最小范围（本例） | 原位置数 | 新位置数 | 原规模除以新规模 |
| --- | ---: | ---: | ---: |
| 每行一个值 `[128,1]` | 16384 | 128 | 128 |
| 每列一个值 `[1,128]` | 16384 | 128 | 128 |
| 整张表一个标量 | 16384 | 1 | 16384 |

第一行减少了 $1-128/16384=99.21875\%$ 的逻辑位置。这里没有计入广播、读写、同步，也没有数机器指令。

### 相同的四个值，究竟落在哪些线程？

降低抽象层次、把高层操作变成更接近硬件的操作称为 Lowering。这个过程中，布局（Layout）决定逻辑位置如何分给线程。以 NVIDIA GPU 为例，一个线程块（CTA）中有若干线程束（Warp），每个 Warp 中的线程位置称为 Lane。单指令多线程（SIMT）允许一条指令同时驱动多个活跃 Lane。

```dot
digraph lanes {
  node [shape=box]
  subgraph cluster_one {
    label="四个位置都在同一线程内"
    x [label="Lane 0 算一次 exp(x)"]
    y [label="四个位置复用结果"]
    x -> y
  }
  subgraph cluster_many {
    label="四个位置分散到四个线程"
    w [label="一次 Warp 指令发射示意"]
    l [label="Lane 0"]; m [label="Lane 1"]; n [label="Lane 2"]; o [label="Lane 3"]
    w -> {l m n o}
  }
}
```

左边若后端原本重复生成计算，现在可能直接复用线程内的临时结果。右边即使四个线程各算一份，也可能同时执行同一条指令。若只让一个线程算，再用 Warp Shuffle（线程束内交换数据的指令）把结果送给其他线程，就多了一次通信。对便宜的加法，通信可能更贵。图示说明数据分布，不意味着指数函数只需一条指令。

寄存器压力指同一时刻需要保留多少活跃的临时数据。小张量可能减少这些数据，也可能因为原广播仍有其他用户而保留两套值。源码没有查询硬件，也没有代价模型来比较这些策略。评估实际收益需要固定输入、布局和编译选项，检查生成的指令、寄存器使用及实际内核运行时间。文末实验只观察 IR。

### 地址生成时，乘步长应该放在哪一边？

[张量描述符转指针教程](/posts/triton-rewrite-tensor-descriptor-to-pointer-complete-tutorial/)中，描述符记录形状、步长等访问信息。步长表示某个下标增加 1 时，地址偏移多少。统一使用元素为单位时，二维偏移为 $iS_0+jS_1$。

```mermaid
flowchart TD
  I["行索引 128×1"] --> A["广播到 128×128"]
  A --> B["乘行步长 16384 个位置"]
  I --> C["乘行步长 128 个位置"]
  C --> D["广播到 128×128"]
  B --> E["相同的行偏移"]
  D --> E
```

行步长在整块上固定，可以从原标量重新填成 `[128,1]`。行索引乘它后再广播，正是 `RewriteTensorDescriptorToPointer.cpp` 里先构造 `offsetWithStride` 再构造 `broadcasted` 的思路。生成 IR 时就能选这种顺序，通用重排规则还可以处理从其他路径进来的写法。

把行偏移和列偏移相加时要停下来。前者来自 `[128,1]`，后者来自 `[1,128]`。这恰好是第八节的交叉广播。行乘法可以缩小，并不意味着最终地址也只需要一列。

### 放到数据流 NPU 上，广播一定要占满片上存储吗？

考虑神经网络处理器（NPU）上的 `C = broadcast(A) + B`，其中 `A` 是 `[64,1]` 的连续浮点列，`B` 是任意的 `[64,128]` 张量。先做两个独立判断。

第一，能否只做 64 次加法？一般不能。`B[i,j]` 仍随列变化，整组输入没有重复保证。

第二，是否要把 `A` 展开成 8192 个浮点数放到片上存储（SMEM）？如果地址生成器（AG）支持按列零步长读取，按字节计可以使用

$$
\operatorname{Addr}_A(i,j)=\operatorname{Base}_A+4i+0j.
$$

例如 `(3,0)` 和 `(3,127)` 都读基址加 12 字节。每行前进 4 字节，列方向不前进。这样有机会只存 64 个数。是否减少实际读取次数，还要看硬件能否把一次读取分发给多个通道、每个传输节拍（Beat）覆盖多少数据，以及地址对齐约束。

```mermaid
flowchart TD
  A["高层张量 IR 保留各轴与填充信息"] --> B["按输入坐标判断能否减少计算"]
  B --> C["映射到 SCORE、TCORE 等计算单元"]
  C --> D["选择 AG 步长和 SMEM 存储方式"]
  D --> E["确定物理流水线执行边界"]
```

这里把 SCORE、TCORE 当作示例架构中的计算单元名。若物理流水线已经约定一段对应一次 SCORE 执行，禁止拆分和融合，改变计算形状就可能牵动资源配置。适合先在高层完成数学重排，再处理物理广播。这个例子也说明，无法减少加法次数时依然可能节约存储。

## 十三、动手实验，五个函数只跑这一轮 Pass

先看[上游测试文件](https://github.com/triton-lang/triton/blob/dee8e92648d6896896f194a62986782e089c218d/test/Triton/reorder-broadcast.mlir)。其中 `CHECK` 注释供 FileCheck 工具核对输出结构。下面把正例、反例、连锁重写和混合类型放进同一份 `input.mlir`。每个函数都返回待观察的结果，避免它因为无人使用而被清理。

```mlir
module {
  tt.func @splat(%x: f32, %y: f32) -> tensor<128xf32> {
    %a = tt.splat %x : f32 -> tensor<128xf32>
    %b = tt.splat %y : f32 -> tensor<128xf32>
    %r = arith.addf %a, %b : tensor<128xf32>
    tt.return %r : tensor<128xf32>
  }
  tt.func @mixed(%a: tensor<4x1xf32>, %b: f32) -> tensor<4x8xf32> {
    %u = tt.broadcast %a : tensor<4x1xf32> -> tensor<4x8xf32>
    %v = tt.splat %b : f32 -> tensor<4x8xf32>
    %r = arith.addf %u, %v : tensor<4x8xf32>
    tt.return %r : tensor<4x8xf32>
  }
  tt.func @cross(%a: tensor<4x1xf32>, %b: tensor<1x8xf32>) -> tensor<4x8xf32> {
    %u = tt.broadcast %a : tensor<4x1xf32> -> tensor<4x8xf32>
    %v = tt.broadcast %b : tensor<1x8xf32> -> tensor<4x8xf32>
    %r = arith.addf %u, %v : tensor<4x8xf32>
    tt.return %r : tensor<4x8xf32>
  }
  tt.func @chain(%x: f32, %y: f32) -> tensor<128xf32> {
    %a = tt.splat %x : f32 -> tensor<128xf32>
    %b = tt.splat %y : f32 -> tensor<128xf32>
    %r = arith.addf %a, %b : tensor<128xf32>
    %e = math.exp %r : tensor<128xf32>
    %s = math.sqrt %e : tensor<128xf32>
    tt.return %s : tensor<128xf32>
  }
  tt.func @choose(%flag: i1, %src: tensor<2x1xf32>) -> tensor<2x4xf32> {
    %cond = tt.splat %flag : i1 -> tensor<2x4xi1>
    %a = tt.broadcast %src : tensor<2x1xf32> -> tensor<2x4xf32>
    %b = arith.constant dense<100.0> : tensor<2x4xf32>
    %r = arith.select %cond, %a, %b : tensor<2x4xi1>, tensor<2x4xf32>
    tt.return %r : tensor<2x4xf32>
  }
}
```

有 Triton 源码构建工具时可用以下命令。`triton-opt` 能单独运行指定的优化，两个打印选项方便对照前后 IR。

```bash
triton-opt input.mlir --triton-reorder-broadcast \
  --mlir-print-ir-before-all --mlir-print-ir-after-all
```

本文实际使用 Triton 3.9.0 Python 包中的编译器接口，在同一目录保存 `run.py`，执行 `python run.py`。这是包内部接口，版本改变时以对应源码为准。所用发行包和前面固定的 Git 提交不能视为同一份构建。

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

`ctx` 管理 IR 所需的类型和方言，`mod` 是读入的整个模块，`pm` 是按顺序运行 Pass 的管理器。这里只添加一轮重排。实测结果如下，观察重点放在计算操作冒号后面的类型。

| 函数 | 实际观察 | 对应的判断 |
| --- | --- | --- |
| `@splat` | `addf : f32` 后接一次填充 | 两个标量源都可取得 |
| `@mixed` | 小填充、小加法均为 `tensor<4x1xf32>`，再广播 | 32 个加法位置缩到 4 个 |
| `@cross` | 两个广播保留，加法仍为 `tensor<4x8xf32>` | 第二个源形状不同 |
| `@chain` | 加法、指数、平方根全部变成 `f32` | 前一次重写改变下游的直接输入 |
| `@choose` | 条件为 `tensor<2x1xi1>`，候选为 `tensor<2x1xf32>` | 形状统一，各自元素类型保留 |

`@chain` 的输出尤其值得和第十节的中间步骤对照。省略源位置后可以直接读出最后一次填充的位置。

```mlir
%0 = arith.addf %arg0, %arg1 : f32
%1 = math.exp %0 : f32
%2 = math.sqrt %1 : f32
%3 = tt.splat %2 : f32 -> tensor<128xf32>
tt.return %3 : tensor<128xf32>
```

**再做一道预测题。** 在 `@cross` 中，把参数 `%b` 和第二条广播的源类型同时从 `tensor<1x8xf32>` 改为 `tensor<4x1xf32>`。目标形状保持不变。现在第二条广播能通过形状比较，追加实验也验证了这一点，编译器先在 `[4,1]` 上相加，再广播到 `[4,8]`。这能直接检验旧注释里关于多个广播的说法。

## 十四、跟源码调试，在哪一步看什么？

使用带调试信息的构建，先在 `ReorderBroadcastPass::runOnOperation` 停下，确认只对目标模块运行这组规则。接着按实验选择断点。下表的行号对应开头固定的旧版文件。

| 顺序 | 断点 | 停下后要回答的问题 |
| --- | --- | --- |
| 1 | 两个 `matchAndRewrite` 入口 | 当前根是加法、指数还是选择？ |
| 2 | 第 48、115 行的 `isMemoryEffectFree` | 是效果检查失败，还是后面的输入不匹配？ |
| 3 | `isSplat` | 当前生产者是显式填充还是常量？ |
| 4 | 第 69 行的标量输入循环 | 哪个值可以复用，哪个需要物化？ |
| 5 | 第 87 行的结果循环 | 比较结果是 `i1` 还是 `f32`？ |
| 6 | 第 122 行开始的广播扫描 | `seenBroadcast` 第一次在哪个输入变真？ |
| 7 | `srcShape != getSrcShape(broadcastOp)` | `@cross` 两次看到的源形状各是什么？ |
| 8 | 第 170 行的 `srcTy.clone` | `@choose` 当前操作数的元素类型来自哪里？ |
| 9 | `cloneWithNewArgsAndResultTypes` | 新操作名、属性、输入及输出类型是否匹配？ |
| 10 | 第 98、203 行的 `replaceAllUsesWith` | 旧结果的使用者换成了哪个新值？ |
| 11 | 贪婪驱动器的 `processWorklist` | 谁因为输入变化再次进入工作列表？ |

新版把第 9、10 步换到 `expandElementwiseResults` 和 `replaceOp`。在相应变量可见、容器已有元素的断点，可分别执行以下调试表达式。

```cpp
op->dump();
operand.dump();
operand.getType().dump();
newOperands[0].dump();
newResultTypes[0].dump();
newOp->dump();
```

最后拿 `@choose` 做一次口头复盘。原条件是两行四列的布尔张量，广播源提供两行一列的形状，条件自己提供布尔元素类型，选择产生两行一列浮点结果，最后扩回两行四列。能逐步说清每个类型从哪里来，就能独立审查类似的重写。

## 下一步，离开显式广播还能证明什么？

回到开头的第三行。即使输入从 3 变成 37，四个位置仍由同一个坐标取值，所以可以只算一次平方。把这个结论用到别的操作前，先写出**整个输入元组**随哪些坐标变化，再检查少算几次是否会改变可观察行为，最后核对恢复后的类型和属性。

如果 IR 里已经看不到 `tt.splat` 或 `tt.broadcast`，还想知道沿哪一轴能复用数据，可以继续读 [`lib/Analysis/AxisInfo.cpp`](https://github.com/triton-lang/triton/blob/dee8e92648d6896896f194a62986782e089c218d/lib/Analysis/AxisInfo.cpp)。带着地址公式 $iS_0+jS_1$ 去追踪三个问题：沿列走多少格值保持相同，多少格地址连续，起始地址保证能被多大的数整除？这些信息会影响后端能否把相邻访问合成一次更宽的访存。第三节里“数值未知，性质仍可证明”的思路，到这里就有了具体用途。
