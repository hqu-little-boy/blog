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
description: 从坐标映射推导 Triton 的两条广播重排规则，沿 SSA 使用链追踪标量化、类型重建、共享分支与贪婪重写。结合可复现的 MLIR 实验、上游轴属性修复和 GPU、NPU 地址生成，分析优化的合法性、成本与边界。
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

### 把二维直觉推广到任意个输入

假设源形状是 `[2,1,4]`，目标形状是 `[2,8,4]`。固定最后一个下标为 3，输出 `(1,0,3)` 和 `(1,7,3)` 都取自 `(1,0,3)`。但换成 `(1,7,2)` 时，第三轴不能跟着清零，否则会读错一格。

对于合法的同秩广播，设第 $k$ 轴的源长度为 $s_k$，目标坐标为 $u$。回到源坐标只需要逐轴判断。

$$
\pi(u)_k =
\begin{cases}
0 & s_k=1,\\
u_k & s_k\ne 1.
\end{cases}
$$

这就解释了一个看似过于简单的源码选择。待改写的逐元素操作，其张量输入已经在同一目标形状上逐位置运算，`tt.broadcast` 又按对应轴扩展。在这个前提下，源形状相同就能保证上述坐标函数相同，无需逐格比较源数据。这条推论依赖 `tt.broadcast` 的轴对应规则。若换成允许任意指定轴映射的操作，同样的源形状就未必够了。

现在给定 $n$ 个输入。在每个输出位置 $u$ 先收集传给函数的完整参数，再求值。

$$
Y_u=f(X^{(1)}_{\pi(u)},\ldots,X^{(n)}_{\pi(u)}).
$$

假如 $\pi(u)=\pi(v)$，两处调用的第一个实参相同、第二个也相同，直至最后一个都相同。于是可以先在每个源坐标 $t$ 处算一次 $Z_t=f(X^{(1)}_t,\ldots,X^{(n)}_t)$，再令 $Y_u=Z_{\pi(u)}$。这个证明同时覆盖一元指数、二元减法和三元选择。

若某个输入处处等于同一个数（标量）$c$，无论取哪个 $t$，只需在小形状上也提供 $c$。若所有输入都如此，源坐标之间最后一点差别也消失了，整个表达式只需一次标量计算。这正是源码分成两条规则的数学理由。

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

### 四种操作连在一起时，哪一步引入了重复？

假设从两行的编号 `[0,1]` 出发，想让每行的四个位置都带着本行编号。在下面的图里，先沿两条分支走一遍，再试着把左边的最后一步逆过来。

```dot
digraph axes {
  node [shape=box, style=rounded]
  i [label="编号 [0,1]，共 2 个位置"]
  c [label="插入列轴 [2,1]\n第 0 行是 0，第 1 行是 1"]
  r [label="插入行轴 [1,2]\n第 0 列是 0，第 1 列是 1"]
  a [label="沿列广播到 [2,4]\n0 0 0 0\n1 1 1 1"]
  b [label="沿行广播到 [4,2]\n0 1\n0 1\n0 1\n0 1"]
  i -> c [label="axis = 1"]
  i -> r [label="axis = 0"]
  c -> a
  r -> b
}
```

两个分支都从两个数变成八个数，但固定哪些下标才能拿到相同的值，取决于插入维度的位置。若把左下角的八格按顺序重塑成 `[4,2]`，前两行都会是 `[0,0]`，不会得到右下角的表。形状和总元素数都一致，逻辑内容仍可能不同。

重排时也没有从大张量反推小张量的通用逆运算。源码能取回两行一列，是因为原广播的输入值还在图上。若只给一个 `[2,4]` 的参数，即使调试时恰好看到每行都相同，单从类型也无法恢复这项保证。

### 打开源文件，按什么顺序读？

建议先跳到文件末尾，再从具体加法往上读。重写规则（Rewrite Pattern）先找满足条件的片段，再构造等价的新片段。开始匹配的那条操作叫根操作。负责选择候选操作、调用规则并跟踪后续变化的程序称为驱动器。产生某个输入值的操作也叫它的生产者。沿着下图可以找到文件里五个主要组成部分的调用关系。

```mermaid
flowchart TD
  P["ReorderBroadcastPass 注册规则并启动驱动器"] --> R["驱动器选出当前根操作"]
  R --> S["MoveSplatAfterElementwisePattern"]
  R --> B["MoveBroadcastAfterElementwisePattern"]
  S --> I["isSplat 检查直接生产者"]
  B --> I
  S --> X["准备标量输入和结果类型"]
  B --> Y["准备小张量输入和结果类型"]
  X --> C["cloneWithNewArgsAndResultTypes 重建计算"]
  Y --> C
  C --> U["按旧结果类型逐个扩展，接回下游"]
  U --> R
```

图中指向 `isSplat` 的线表示调用辅助判断。两条规则各自完成匹配，只有成功的路径才会构造新计算。最下面的回边表示驱动器还有工作可做时会再选根，不意味着必须交替执行两条规则。

读 [Combine.cpp](/posts/triton-combine-tablegen-ssa-guide/) 时常从 `tt.reshape` 或 `arith.select` 这样的具体名字进入，再检查周围的子图。这里可以反过来想，先问加法、指数和比较共同具备什么性质，再让声明了这种性质的操作成为候选。这样新增一种逐元素操作时可能直接复用规则，但它的输入、输出和属性是否允许这次变换，仍需逐项核对。

## 三、从根操作出发，isSplat 凭什么下结论？

回到第二节的加法，从它开始匹配，先找出产生两个输入的操作。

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

### 跟踪一次真实的双结果重写

前面说“逐个恢复”，单结果的加法看不出循环索引有多重要。换成 `arith.addui_extended`，它把两个整数按无符号数相加，同时给出低位的和与溢出的进位。把两个输入都填成四格，先试着写出 `scalarResultTys` 的内容。

下文三个补充实验都可以单独保存为 `input.mlir`，用第十三节的脚本运行。列出的输出在 Triton 3.9.0 上实际生成，去掉了源码位置和外围模块。

```mlir
module {
  tt.func @pair(%x: i32, %y: i32) -> (tensor<4xi32>, tensor<4xi1>) {
    %a = tt.splat %x : i32 -> tensor<4xi32>
    %b = tt.splat %y : i32 -> tensor<4xi32>
    %s, %carry = arith.addui_extended %a, %b : tensor<4xi32>, tensor<4xi1>
    tt.return %s, %carry : tensor<4xi32>, tensor<4xi1>
  }
}
```

取 `x = 4294967295`、`y = 1`。前者的 32 个二进制位全为 1，加一后需要第 33 位。低 32 位变为零，进位为真。四个位置都要返回这**一对**结果。

```mlir
  tt.func @pair(%arg0: i32, %arg1: i32) -> (tensor<4xi32>, tensor<4xi1>) {
    %sum, %overflow = arith.addui_extended %arg0, %arg1 : i32, i1
    %0 = tt.splat %sum : i32 -> tensor<4xi32>
    %1 = tt.splat %overflow : i1 -> tensor<4xi1>
    tt.return %0, %1 : tensor<4xi32>, tensor<4xi1>
  }
```

```dot
digraph pair {
  node [shape=box]
  add [label="标量 addui_extended"]
  s [label="结果 0：sum，i32"]
  c [label="结果 1：overflow，i1"]
  t [label="填充为 tensor<4xi32>"]
  m [label="填充为 tensor<4xi1>"]
  out [label="tt.return 的两个输入位置"]
  add -> s -> t -> out [label="0"]
  add -> c -> m -> out [label="1"]
}
```

第一次循环按顺序收集 `[i32,i1]`，创建一条返回两个标量的加法。第二次循环在 `iRes=0` 时把和接回整数张量的使用位置，在 `iRes=1` 时把进位接回布尔张量的使用位置。若每次都取 `getResult(0)`，第二次填充会试图从 32 位整数生成一位布尔张量。即使两个结果类型碰巧相同，接反索引也可能悄悄交换下游拿到的值。

还可以从使用者的角度检查。改写过程中，旧加法和新加法可以暂时同时存在。替换第一个结果后，旧加法的第二个结果仍被返回操作使用。只有最后一个使用位置也接好，旧加法才具备被清理的条件。这里的“一条操作有几个结果”和“每个结果被用几次”是两条独立的信息。

## 八、第二条规则到底支持几个 Broadcast？

`MoveBroadcastAfterElementwisePattern` 处理的源通常仍有多个不同的值。比如 `[[1],[2]]` 广播后求指数，两行分别需要 `exp(1)` 与 `exp(2)`。缩到一个标量会丢掉行间差异，缩回两行一列则刚好。

### 从单输入到混合输入，逐步还原变换

从只带一个输入的 `math.exp` 开始。它没有第二个输入要对齐，直接取出广播源即可。

```mlir
// 原始片段
%big = tt.broadcast %a : tensor<128x1xf32> -> tensor<128x128xf32>
%r = math.exp %big : tensor<128x128xf32>

// 等价片段
%small = math.exp %a : tensor<128x1xf32>
%out = tt.broadcast %small : tensor<128x1xf32> -> tensor<128x128xf32>
```

输入和输出各有一条广播。把计算从 16384 个位置缩到 128 个位置，即使操作总条数不变也能明确表达复用关系。

现在给加法添上第二个输入。假如 `%a` 只有两行 `[[1],[2]]`，另一个标量参数 `%x` 恰好等于 10，原加法的第一行四次使用 `(1,10)`，第二行四次使用 `(2,10)`。计算只需保留两对输入。

```mlir
%big = tt.broadcast %a : tensor<2x1xf32> -> tensor<2x4xf32>
%fill = tt.splat %x : f32 -> tensor<2x4xf32>
%r = arith.addf %big, %fill : tensor<2x4xf32>
```

如果只把 `%big` 换成 `%a`，加法左侧剩两格，右侧还有八格。`arith.addf` 不会帮我们隐式广播。若把右侧直接换成标量 `%x`，依旧对不上。于是需要单独重建一个小填充。

```mlir
%two = tt.splat %x : f32 -> tensor<2x1xf32>
%sum = arith.addf %a, %two : tensor<2x1xf32>
%out = tt.broadcast %sum : tensor<2x1xf32> -> tensor<2x4xf32>
```

这里的 `%two` 填了两次 10，`%sum` 是 `[[11],[12]]`，最后两行各自重复四次。换成 `dense<10.0>` 也一样，只是需要从常量属性重新生成两格的稠密常量。再把第二个输入改成另一列不同的值，原先那条“处处都等于 10”的理由就不能用了。接下来必须判断两列按什么方式扩展。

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
llvm::SmallVector<Value, 4> newOperands;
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

### 实验：在同一个函数里观察两条规则和一条不能缩小的分支

下面这个函数会同时返回两张表。读完输入后先停一下，试着预测最终会留下几条 `tt.broadcast`。

```mlir
module {
  tt.func @share(%a: tensor<4x1xf32>, %x: f32, %z: tensor<4x8xf32>)
      -> (tensor<4x8xf32>, tensor<4x8xf32>) {
    %u = tt.broadcast %a : tensor<4x1xf32> -> tensor<4x8xf32>
    %v = tt.splat %x : f32 -> tensor<4x8xf32>
    %k = arith.constant dense<3.0> : tensor<4x8xf32>
    %w = arith.addf %v, %k : tensor<4x8xf32>
    %r = arith.mulf %u, %w : tensor<4x8xf32>
    %e = math.exp %r : tensor<4x8xf32>
    %other = arith.addf %u, %z : tensor<4x8xf32>
    tt.return %e, %other : tensor<4x8xf32>, tensor<4x8xf32>
  }
}
```

```dot
digraph branch {
  node [shape=box, style=rounded]
  v [label="splat(x)"]; k [label="dense<3.0>"]
  a [label="A  [4,1]"]; u [label="广播 U  [4,8]"]
  z [label="参数 Z  [4,8]"]
  w [label="W = x + 3"]; r [label="R = U × W"]
  e [label="第一张表 exp(R)"]; q [label="第二张表 U + Z"]
  v -> w; k -> w; a -> u; u -> r; w -> r; r -> e; u -> q; z -> q
}
```

沿第一条路径做一次手工推演，下面只列关键表达式，暂时省略清理旧操作的时机。

1. `%w` 的两个输入分别来自显式填充和稠密重复常量。取出 `%x`、物化标量 3，得到 `t = x + 3`。原来的 `%w` 现在可由 `splat(t)` 表示。
2. `%r` 原先直接看到的生产者是广播和加法。第一步后它看到广播和填充，能在 `[4,1]` 上计算 `A × splat(t)`，把广播放到乘法后。
3. `%e` 的直接输入随之成为广播。指数函数也能在 `[4,1]` 上算，广播继续移到指数函数后。
4. 另一条路径中的 `%z` 是普通张量参数。即使第一条路径全部缩小，也没有证据说明 `%z` 的每行恒定。原广播 `%u` 必须继续供给这条加法。

```mlir
  tt.func @share(%arg0: tensor<4x1xf32>, %arg1: f32, %arg2: tensor<4x8xf32>) -> (tensor<4x8xf32>, tensor<4x8xf32>) {
    %cst = arith.constant 3.000000e+00 : f32
    %0 = tt.broadcast %arg0 : tensor<4x1xf32> -> tensor<4x8xf32>
    %1 = arith.addf %arg1, %cst : f32
    %2 = tt.splat %1 : f32 -> tensor<4x1xf32>
    %3 = arith.mulf %arg0, %2 : tensor<4x1xf32>
    %4 = math.exp %3 : tensor<4x1xf32>
    %5 = tt.broadcast %4 : tensor<4x1xf32> -> tensor<4x8xf32>
    %6 = arith.addf %0, %arg2 : tensor<4x8xf32>
    tt.return %5, %6 : tensor<4x8xf32>, tensor<4x8xf32>
  }
```

输出里的 `%0` 和 `%5` 就是答案。前者扩展原输入，后者扩展指数结果。单看广播条数，它从 1 变成 2。再看算术位置，第一条路径从 `32 + 32 + 32` 变成 `1 + 4 + 4`，第二条路径仍为 32。把两条路径一起算，合计从 128 个逻辑算术位置变成 41 个。这里每种操作都按一个位置计，不能据此认定一次指数和一次加法耗时相同。

这个实验也提供了一个排查方法。如果发现某条广播没有消失，先沿它的所有使用位置查一遍。看见旧广播仍在，不能直接推出前面的匹配失败。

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

### 实验：移动一次指数函数，为什么少了一条广播？

```mlir
module {
  tt.func @nested(%a: tensor<4x1x1xf32>) -> tensor<4x8x2xf32> {
    %u = tt.broadcast %a : tensor<4x1x1xf32> -> tensor<4x8x1xf32>
    %r = math.exp %u : tensor<4x8x1xf32>
    %out = tt.broadcast %r : tensor<4x8x1xf32> -> tensor<4x8x2xf32>
    tt.return %out : tensor<4x8x2xf32>
  }
}
```

第一步只向右移动内部广播。`exp` 从 `[4,8,1]` 回到 `[4,1,1]`，计算位置从 32 降到 4。为了接回原来的使用者，规则先恢复 `[4,8,1]`。这时沿数据流读到两个相邻扩展。

```mermaid
flowchart TD
  A["原图：第一次广播 → exp → 第二次广播"] --> B["重排：exp → 第一次广播 → 第二次广播"]
  B --> C["中间形状依次为 4×1×1、4×8×1、4×8×2"]
  C --> D["合并：exp → 直接广播到 4×8×2"]
```

为什么两步能合成一步？从最终坐标 `(i,j,k)` 逆着走，第二次广播把它送到 `(i,j,0)`，第一次再送到 `(i,0,0)`。直接广播也落在 `(i,0,0)`。两次坐标映射的复合与一次映射相同。

```mlir
  tt.func @nested(%arg0: tensor<4x1x1xf32>) -> tensor<4x8x2xf32> {
    %0 = math.exp %arg0 : tensor<4x1x1xf32>
    %1 = tt.broadcast %0 : tensor<4x1x1xf32> -> tensor<4x8x2xf32>
    tt.return %1 : tensor<4x8x2xf32>
  }
```

这份输出验证了整轮 Pass 的最终效果。单凭最终 IR 还无法确定具体是哪个折叠钩子或哪条规范化规则完成了最后一步。若要辨认执行顺序，需要观察驱动器处理各个操作的过程。

同样可以推演 `splat(x)` 后插一个长度为 1 的轴，所有位置依旧读 `x`，因此在类型允许时能直接生成目标形状的填充。连续两次保序重塑则可以追踪线性编号，只要中途没有改变顺序，最终编号与起点一一对应。遇到带额外重排许可或布局约束的变体，需要重新检查这些前提。

### 单次匹配要扫完整张表吗？

设有 $p$ 个输入、$q$ 个结果、秩为 $r$，把常量匹配和类型查询视为有界开销。标量路径扫描输入和结果的结构成本约为 $O(p+q)$。广播路径还要逐维比较或构造形状，正秩时可粗估为 $O((p+q)r)$。替换使用位置还要计入受影响的使用次数，工作列表也可能多次访问同一操作。这些估计不能直接当作整轮运行时间。

对 `[1024,1024]` 的广播，形状比较只涉及两个维度。编译器没有逐格验证一百多万个数是否相等。

### 把一次改写的成本和整个驱动器的成本分开算

用 `@share` 的乘法做例子。它有两个输入、一个结果、两个轴。匹配时检查两个直接生产者，记下一个形状；重建时复用一个列张量，再造一个小填充，创建小乘法，最后恢复一张大表。现在把列数从 8 改成 1024。乘法需要处理的逻辑位置比例变了，匹配器看到的输入数、结果数和轴数却没有变。

反过来，保留 `[4,8]` 形状，让乘法的结果被一百条不同的后续操作读取。匹配器看到的两条输入边没有变，替换时却要更新一百个使用位置，驱动器还可能重新检查这些操作。令 $u$ 为旧结果的总使用次数，只看一次成功改写，在前述成本假设下，还要把 $O(u)$ 加到扫描与构造成本上。若进一步计入属性复制、类型查找以及规范化触发的新候选，就不能只靠张量大小估计整个 Pass 的时间。

### 如何判断贪婪重写会不会一直改下去？

可以给核心规则选一个候选下降量。只统计目标算术计算，记每条计算处理的位置数为 $n(o)$，并约定标量为 1。

$$
M=\sum_{o\in\text{目标算术操作}}n(o).
$$

在 `@share` 的手工顺序中，每一步都按旧根已清理后计数。

| 阶段 | 加常量 | 乘法 | 指数 | 另一支加法 | 总和 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 开始 | 32 | 32 | 32 | 32 | 128 |
| 第一次重排 | 1 | 32 | 32 | 32 | 97 |
| 第二次重排 | 1 | 4 | 32 | 32 | 69 |
| 第三次重排 | 1 | 4 | 4 | 32 | 41 |

在这条有限链上，每一步都让非负整数严格变小。要把推导推广到整个规则集，就得证明**每一条可触发规则**都严格下降，或另外给出处理相等情况的度量。同形状广播不会缩小位置数，旧操作在使用位置被替换后也可能暂时存在。上个实验里的相邻广播合并只少了一条形状操作，指数计算的位置数完全不变。这里已经有一个具体例子说明为什么不能直接拿这张表当作通用终止证明。

还可以做个反向设计练习。若再注册一条总把广播推回计算前的规则，`exp(broadcast(A))` 与 `broadcast(exp(A))` 就可能来回变换。即使两条规则各自都能证明等价，放在一起也未必收敛。设计规范化规则时要先约定希望留下哪种形式。驱动器的迭代限制能防止无休止运行，却不会替我们证明方向选得合理。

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

### 沿一条真实地址表达式追踪到指针

设一个块有 4 行 8 列，矩阵在内存中一行占 16 个元素，列步长为 1。块宽只有 8，为什么行步长却是 16？块描述这次取多少数据，步长描述原存储里相邻两行的起点相隔多远。把两者混用，第二行就会读到上一行尚未取出的后半段。

取块起点为基址，行列都从零编号。下面是逐步展开的伪代码。`splat` 的第二个参数写目标形状，`addptr` 按所指元素的大小解释偏移。

```text
rows = [[0], [1], [2], [3]]       # [4,1]
cols = [[0,1,2,3,4,5,6,7]]         # [1,8]

rowTerm = rows * splat(16, [4,1])   # [[0],[16],[32],[48]]
colTerm = cols * splat(1,  [1,8])   # [[0,1,2,3,4,5,6,7]]
offsets = broadcast(rowTerm, [4,8]) + broadcast(colTerm, [4,8])
ptrs = addptr(splat(base, [4,8]), offsets)
```

```dot
digraph offsets {
  node [shape=box, style=rounded]
  i [label="行号 i，4 个位置"]; j [label="列号 j，8 个位置"]
  ri [label="行项 i × 16"]; cj [label="列项 j × 1"]
  a [label="沿列广播"]; b [label="沿行广播"]
  o [label="偏移 i × 16 + j，共 32 个位置"]
  base [label="基址填充"]; ptr [label="逐位置得到指针"]
  i -> ri -> a -> o
  j -> cj -> b -> o
  o -> ptr; base -> ptr
}
```

沿图追踪 `(2,5)`。行项读 `(2,0)` 得 32，列项读 `(0,5)` 得 5，合起来是第 37 个元素偏移。若每个元素是四字节浮点数，字节地址就是基址加 148。行项由同一行的八个位置共享，列项由同一列的四个位置共享。最终偏移却要同时知道两个坐标。

再换成边界判断。假设有效数据只有 3 行 6 列，行条件 `i < 3` 可以先算成 `[真,真,真,假]` 这一列，列条件 `j < 6` 可以先算成六真两假的一行。把它们广播后按位与，`(2,5)` 有效，`(2,6)` 和 `(3,5)` 都无效。比较可沿各自的小形状完成，最终的有效性掩码却仍然需要两条轴。掩码就是每个位置是否允许访问的真假标记。

对照描述符转换中的构造顺序，下面两行体现了同样的分工。`offsets[i]` 表示第 `i` 个维度已经插入单位轴的坐标张量，`splatStride` 已与它对齐。

```cpp
Value offsetWithStride = arith::MulIOp::create(
    builder, loc, offsets[i], splatStride);
Value broadcasted = triton::BroadcastOp::create(
    builder, loc, indexTensorType, offsetWithStride);
```

生成阶段已经把乘法放在小形状上，后面的重排规则在这条乘法上找不到待移动的输入广播，恰好是预期行为。评估优化时要同时看进入 Pass 之前的 IR，否则容易把“没有新改写”误读为“地址生成仍有大量冗余”。

### 怎样检验寄存器、指令和运行时间的变化？

可以做一组对照实验。保存同一份输入 IR，分别启用和跳过该 Pass，后续编译选项、目标设备和输入数据保持一致。先核对结果，再逐层解释差异。

1. **高层 IR**。记录 `exp`、乘法及广播前后的形状和使用者。若输入本来已经是小乘法，就不应期待本轮继续缩小。
2. **线程布局**。找出同一行的几个副本分别属于哪个线程。落在同一线程时，记录该线程真正需要的不同输入数。跨线程时，观察后端选择冗余计算还是通信。
3. **生成代码**。分别查看算术指令、数据交换和访存指令。即使后端已自行合并重复计算，两份高层 IR 仍可能长得不同。还要对照每线程寄存器数，以及寄存器不足时临时数据是否被写到其他存储中。
4. **实际内核**。内核是提交给 GPU 执行的函数。预热后对相同工作量多次计时，确保测到设备实际完成的时间。若大部分时间都花在读取和写回，减少几次加法对总耗时的贡献可能很小。

例如一种假设的运行分布，原耗时 100 微秒，其中 10 微秒属于可消除重复的计算，其余 90 微秒不变。即使那部分真缩短到原来的 $1/128$，新耗时仍约为 $90+10/128=90.078$ 微秒，整体加速比约为 1.11。这个算例假定两部分时间相加且互不重叠，用于说明上限直觉，不能当作 GPU 实测结果。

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

### 同一份 NPU 输入，改一处条件会怎样？

沿用 `A:[64,1]`。先看 `broadcast(A) + B`，再把 `B` 换成来自列向量 `D:[64,1]` 的广播。对硬件映射来说，这一步改变了能做的事情。

| 输入来源 | 加法需要的位置数 | 可研究的硬件方案 |
| --- | ---: | --- |
| `B` 的每列都可能不同 | 8192 | 让 AG 重复读取 A 或由硬件分发 A，保留逐列加法 |
| `B = broadcast(D)` | 64 | 先算 `A + D`，让后续消费者按列复用结果 |
| 两侧都是标量填充 | 1 | 先求标量和，再检查消费者能否直接接受标量 |

假设下游必须把完整的 `[64,128]` 表写回内存。第二行即使只需要 64 次加法，也仍须向外提供 8192 个结果位置。若消费者本身能接受列向量加零步长，才有机会继续推迟扩展。判断物理流水线的边界时，要同时查看生产者和消费者的接口。

对严格规定数值行为的硬件，还要核对标量单元与张量单元的舍入、溢出及异常处理。比如某单元逐次使用低精度舍入，另一单元保留更高精度到写回，直接换单元就可能改变中间值。广播重排的数学推导固定了同一个函数 `f`，并没有授权把它换成另一种近似实现。与合并乘法和加法可能改变舍入次数的变换相比，这里可以保留原有的计算顺序，前提是实际映射也遵守它。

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

### 用一张图把源码的判断串回去

假设接手一个新的逐元素操作，准备让这两条规则处理它。下面的图把源码已有的判断与移植时还要核对的条件分开。沿左边走到成功只说明源码会尝试改写，右边才是审查新操作时应补齐的依据。

```mermaid
flowchart TD
  subgraph P["从源码判断能否匹配"]
    A["根操作声明逐元素性质"] --> B["效果接口确认无内存效果"]
    B --> C["直接定义者提供可提取的源"]
    C --> D["全是填充，或存在共同广播源形状"]
  end
  subgraph Q["扩展方言时检查语义"]
    E["相同实参能复用同一结果"] --> F["减少求值不会改变可观察行为"]
    F --> G["小形状或标量形式能通过操作验证"]
    G --> H["各结果的类型、布局和提示仍有依据"]
  end
  D --> J["核对新旧子图的每个外部使用位置"]
  H --> J
  J --> K["最后用目标硬件评估收益"]
```

比如双结果加法检验的是“每个结果是否接对”，交叉广播检验的是“完整实参是否重复”，共享分支检验的是“另一位使用者是否仍能拿到原值”。这些例子分别承担不同的证明任务。单独跑通一条加法的正例，无法替代其中任何一项。

## 下一步，离开显式广播还能证明什么？

回到开头的第三行。即使输入从 3 变成 37，四个位置仍由同一个坐标取值，所以可以只算一次平方。把这个结论用到别的操作前，先写出**整个输入元组**随哪些坐标变化，再检查少算几次是否会改变可观察行为，最后核对恢复后的类型和属性。

如果 IR 里已经看不到 `tt.splat` 或 `tt.broadcast`，还想知道沿哪一轴能复用数据，可以继续读 [`lib/Analysis/AxisInfo.cpp`](https://github.com/triton-lang/triton/blob/dee8e92648d6896896f194a62986782e089c218d/lib/Analysis/AxisInfo.cpp)。带着地址公式 $iS_0+jS_1$ 去追踪三个问题：沿列走多少格值保持相同，多少格地址连续，起始地址保证能被多大的数整除？这些信息会影响后端能否把相邻访问合成一次更宽的访存。第三节里“数值未知，性质仍可证明”的思路，到这里就有了具体用途。

### 带着两个地址序列读 AxisInfo

把前面的行偏移和最终偏移各取一行，暂以元素为单位，假设起点为零。

```text
列号          0   1   2   3   4   5   6   7
行偏移       32  32  32  32  32  32  32  32
最终偏移     32  33  34  35  36  37  38  39
```

行偏移沿列保持相同，适合问恒定性（Constancy）。最终偏移沿列每次加一，适合问连续性（Contiguity）。再看每组起点能保证被多大的整数整除，这是整除性（Divisibility）。起点 32 可以被 16 整除，下一格 33 却不行。因而谈整除性时需要明确描述的是哪一组的起点、采用什么单位、基址本身有什么保证。不能从一行示例直接断言整个张量的对齐。

现在把列起点移到 1。最终偏移变成 33 到 40，连续访问的性质仍在，起点的整除保证却变了。若向量访存要求一次读多个连续元素且起点满足特定对齐，仅凭连续性就无法确定可用宽度。还要结合实际指针基址、元素字节数、有效性掩码和线程布局。

回到第三节的加乘链。重排规则把加法改成显式填充，让下一条操作重新匹配。数据流分析则可以保留原图，在每个值旁记录已知的轴性质，用传递函数推导下一步哪些保证仍然成立。读 `AxisInfo.cpp` 时可以先跟踪行号乘步长，再跟踪行列偏移相加，分别记下哪一轴的恒定性消失了、哪一轴开始连续。这样就能把此前的描述符转换、指针加法组合和这次广播重排放回同一条地址计算链上。
