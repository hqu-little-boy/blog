---
author: hqu-little-boy
pubDatetime: 2026-12-26T10:58:00Z
title: 从交换两个 Dot 开始评审 Triton Combine Pass：匹配根、改写边界与上游差分
featured: false
draft: false
tags:
  - Triton
  - MLIR
  - LLVM
  - C++
  - AI编译器
description: 五份基础输入输出完全一致，为什么交换 addf 的左右两边就能让融合出现？对读 ttlr-lab 与 Triton 的六条规则，从候选搜索、属性传播、整数证明追到上游删除重排规则的原因。
---

把 `arith.addf %x, %y` 改成 `arith.addf %y, %x`，其他行一个字也不动。第一次跑 Triton，输出里还有加法；第二次跑，加法消失了。两边的 `%x` 和 `%y` 都是矩阵乘加，为什么编译器只看中了其中一种写法？

这个问题比数 `Combine.cpp` 里有几个类更能说明一条优化规则应该怎么写。它还会改变我们给实验版的重构建议：如果照抄上游的匹配入口，代码里的操作数下标确实可以去掉，却可能漏掉实验版原本能找到的候选。

这篇从一个能跑的例子开始，再用同一套方法复查 `ttlr-lab` 的 B1–B5。**五组练习有六条独立改写，因为 B5 有两个目标。建议保留这六个分析单元；其中一条旧规则是否还应该启用，要另看它的语义。**

## 1. 先让两次运行只差一行

Triton 编译器在生成 GPU 指令之前，会把程序表示成 TTIR（Triton 中间表示）。它建立在 MLIR 上。MLIR 允许一组有共同语义的操作组成一个**方言**：`tt.dot` 属于 Triton 方言，`arith.addf` 属于算术方言。一次处理这份程序的编译步骤叫 **Pass**；Combine 这个 Pass 把一些相邻计算合成更直接的表达。

把下面的完整输入保存为 `pair.mlir`：

```mlir
tt.func @pair(%a: tensor<16x16xf32>, %b: tensor<16x16xf32>,
              %c: tensor<16x16xf32>) -> tensor<16x16xf32> {
  %z = arith.constant dense<0.0> : tensor<16x16xf32>
  %x = tt.dot %a, %b, %z : tensor<16x16xf32> * tensor<16x16xf32> -> tensor<16x16xf32>
  %y = tt.dot %b, %a, %c : tensor<16x16xf32> * tensor<16x16xf32> -> tensor<16x16xf32>
  %r = arith.addf %x, %y : tensor<16x16xf32>
  tt.return %r : tensor<16x16xf32>
}
```

先读懂四个符号：

- `@pair` 是函数名。`%x` 这样的名字代表 SSA 值。SSA 即静态单赋值，每个值只有一个定义，可以沿着名字追到产生它的操作或块参数。
- `tensor<16x16xf32>` 是 16 行 16 列的单精度浮点张量。`dense<0.0>` 在这里用一个数表示所有位置都是零。
- `tt.dot A, B, C` 计算矩阵乘积再加累加初值 `C`。`%x` 的初值已知为零，`%y` 的初值是参数 `%c`。**不能证明它为零，和能证明它非零，是两件事。**
- `arith.addf` 在对应位置相加。两次实验只交换这条指令的操作数，不交换矩阵乘法的输入。

以下命令使用 Bash，`UP` 指向编好的上游优化器。`--verify-each` 要求在 Pass 之间检查中间表示是否合法，`diff -u` 用减号和加号标出前后不同的行。

```bash
UP=/path/to/triton-opt
sed 's/arith.addf %x, %y/arith.addf %y, %x/' pair.mlir > swapped.mlir
"$UP" --verify-each --triton-combine pair.mlir > pair.out
"$UP" --verify-each --triton-combine swapped.mlir > swapped.out
diff -u pair.out swapped.out
```

本机 `triton/debug/bin/triton-opt` 实测，省略重复类型并把打印器分配的编号换回名字，第一份是：

```mlir
%z = arith.constant dense<0.0> : tensor<16x16xf32>
%x = tt.dot %a, %b, %z
%y = tt.dot %b, %a, %c
%r = arith.addf %x, %y
tt.return %r
```

第二份的关键行保留打印器原样：

```mlir
%0 = tt.dot %arg1, %arg0, %arg2 : tensor<16x16xf32> * tensor<16x16xf32> -> tensor<16x16xf32>
%1 = tt.dot %arg0, %arg1, %0 : tensor<16x16xf32> * tensor<16x16xf32> -> tensor<16x16xf32>
tt.return %1 : tensor<16x16xf32>
```

`%arg0`、`%arg1`、`%arg2` 按签名顺序对应 `%a`、`%b`、`%c`。第二份里先算的是原来的 `%y`，再把它送进原来 `%x` 的第三个位置。消失的还有零常量，因为已经没有操作读它。

### 版本账本：哪些结果可以放在一起比较？

| 证据 | 版本与范围 |
| --- | --- |
| 实验版源码 | `ttlr-lab` 的 `f96b605`，重点读 `lib/Transforms/Combine.cpp` 和 `docs/ttir-pass-design.md` |
| 设计文档指定的上游 | Triton `b7ddcf86c0` 的 [Combine.cpp](https://github.com/triton-lang/triton/blob/b7ddcf86c0/lib/Dialect/Triton/Transforms/Combine.cpp)、[Combine.td](https://github.com/triton-lang/triton/blob/b7ddcf86c0/lib/Dialect/Triton/Transforms/Combine.td) 和 [combine.mlir](https://github.com/triton-lang/triton/blob/b7ddcf86c0/test/Triton/combine.mlir) |
| 原配套环境的双端记录 | 10 项 Combine 测试通过；`b1.mlir` 至 `b5.mlir` 两端逐行相同；额外的原序 `pair` 在实验版发生融合，上游没有 |
| 本次补做 | 本机上游工具运行原序、交换序和后文四级指针链，并把各自输出送回同一个 Pass。当前源码检出为 `edc9cda7e3`，与基线相比 B3 代码未变，B5 已变。没有用本机工具冒充旧版双端复跑 |

本机没有配套的 `ttir-opt`。要重复旧实验，先按项目 README 准备 `llvm-24-b010a18d` SDK（含头文件、库和工具），并让 `UP` 指向基线版本构建的可执行文件。只切换源码分支不会替换已编好的程序。

## 2. 沿着源码找到那个没有执行的分支

**Pattern** 是一条局部改写规则。驱动器挑一个操作交给它尝试，这个入口叫 **Root**，即匹配根。根不一定是最后被删除的操作。产生某个值的是生产者，读取它的是消费者；顺着数据流读叫找用户，逆着数据流读叫找定义。

上游以加法为根。把模板里真正决定候选的几行取出来：

```cpp
auto dotOp = addOp.getRhs().template getDefiningOp<DotOpType>();
bool isDotLHS = false;
if (!dotOp) {
  dotOp = addOp.getLhs().template getDefiningOp<DotOpType>();
  if (!dotOp)
    return failure();
  isDotLHS = true;
}
if (!dotOp->hasOneUse())
  return failure();
if (!isZero(dotOp.getC()))
  return failure();
```

`Rhs` 和 `Lhs` 分别是右边和左边。`getDefiningOp<T>()` 问的是“这个值是否由类型为 `T` 的操作直接产生”，不是在整张图里递归搜索。参数值没有这样的定义操作。这里的 `.template` 是 C++ 的消歧语法：前面的表达式依赖模板参数，告诉编译器后面的 `<` 引出模板实参。它不改变运行时的搜索方向。

注意右花括号的位置。**只有没找到指定类型的右侧 Dot，才会尝试左侧。找到了但资格检查失败，控制流已经走出了 `if`。** `failure()` 只表示本次匹配失败，不会让 C++ 自动回到上一个选择点。

```mermaid
flowchart TD
  A[从 addf 出发] --> B{右值由目标 Dot 定义吗？}
  B -->|是| C[选右侧]
  B -->|否| D{左值由目标 Dot 定义吗？}
  D -->|是| E[选左侧]
  D -->|否| F[本次失败]
  C --> G{单次使用且初值为零？}
  E --> G
  G -->|否，不再换边| F
  G -->|是| H[继续检查精度条件]
```

| 输入 | 右侧命中 | 检查 `C` | 下一步 |
| --- | --- | --- | --- |
| `%x + %y` | `%y` | `%c` 不是已知零 | 返回失败，没有试 `%x` |
| `%y + %x` | `%x` | `%z` 是已知零 | 本例其余条件也通过，把 `%y` 写入 `C` |

实验版 `Combine.cpp:174` 从另一端开始：

```cpp
struct CombineDotAndAdd : OpInterfaceRewritePattern<triton::DotOpInterface> {
  // ...
};
```

接口（Interface）把不同操作共有的行为放在一个入口下。`tt.dot` 与带分块缩放的 `tt.dot_scaled` 都可以进入这个匹配器。每个 Dot 都有机会单独被访问。下面是函数体中从结果找到加法、再挑出另一个操作数的关键行，中间省略了操作类型检查：

```cpp
if (!result.hasOneUse())
  return failure();
Operation *add = *result.getUsers().begin();
// ... 已确认是允许的加法 ...
Value bias = add->getOperand(add->getOperand(0) == result ? 1 : 0);
```

`begin()` 指向第一个使用者，前面的 `*` 取出这个操作指针。三元表达式的意思是：如果位置 0 用了当前 Dot，就取位置 1 当偏置，否则取位置 0。即便从 `%y` 开始的匹配失败，从 `%x` 开始仍然可以拿到 `%y`。这解释了实验版原序的输出。

### 能不能既用加法作根，又不漏候选？

可以。根决定从哪里进入，**候选枚举策略**决定一次进入后看几条边。下面是设计草图，`eligible` 和 `fuse` 是待实现的辅助函数，不是 MLIR API：

```cpp
for (unsigned side : {1u, 0u}) {
  auto dot = add->getOperand(side).getDefiningOp<DotOpType>();
  Value bias = add->getOperand(1 - side);
  if (!dot || !eligible(dot, add, bias))
    continue;
  return fuse(dot, add, bias, rewriter);
}
return failure();
```

把检查放进循环，右侧不合格就 `continue`。检查阶段不要修改 IR；否则第二轮看到的是第一轮留下的半成品。若两边都合格，这段仍然右侧优先。要比较成本，就先收集所有合格候选，再选一个改写。

还要区分三件事：**匹配**问形状像不像；**合法性**问改写是否满足语义约束；**收益**问为省掉一次加法付出了什么。

```graphviz
digraph dots {
  rankdir=TB;
  node [shape=box];
  subgraph cluster_before {
    label="融合前：两项可以独立计算";
    x [label="X = dot(A, B, 0)"];
    y [label="Y = dot(B, A, C)"];
    add [label="X + Y"];
    x -> add; y -> add;
  }
  subgraph cluster_after {
    label="融合后：Y 成为输入";
    y2 [label="Y = dot(B, A, C)"];
    r [label="dot(A, B, Y)"];
    y2 -> r [label="累加初值"];
  }
}
```

图中箭头表示必须等数据就绪。原来两个 Dot 之间没有这条依赖，现在第二个要等第一个的结果。关键路径是决定完成时间的最长依赖链；它可能变长。硬件能否重叠执行原来的两个 Dot、融合后寄存器占用如何，都要看目标 GPU。仅凭两行代替三行不能给性能下结论。

另一个值得写入测试的输入是循环外定义 `%d = dot(A,B,0)`，循环内唯一一处 `addf %d, %bias_i`。**静态代码只有一处使用，运行时却可能执行一千次。** 如果把 Dot 移到加法前且后续没有移回去，省下的是每轮一次加法，增加的可能是 999 次矩阵乘法。先检查改写后的循环体，再谈计时。

## 3. 六条规则怎么拆：看每条规则能独立承诺什么

回到 `Combine.cpp:393–408`。`CombinePass` 对模块运行，把规则放进 `RewritePatternSet`，交给 `applyPatternsGreedily` 反复尝试。按显式注册的 Combine 规则数，基线上游有八个入口，实验版有六个。差额全部来自 B3：一个模板分别实例化为普通 Dot 加整数、普通 Dot 加浮点、缩放 Dot 加浮点。并没有三份独立算法。

| 规则与实验版起始行 | 从哪里看 | 成功时改变什么 | 共享值怎么办 |
| --- | --- | --- | --- |
| B1 `CombineAddPtr:47` | 外层指针加法找内层 | 建新地址替换外层 | 别处需要内层就留着 |
| B2 `CombineSelectAndLoad:134` | 选择找加载 | 改加载的未命中值，删选择 | 加载结果只能用一次 |
| B3 `CombineDotAndAdd:174` | Dot 找加法 | 移动 Dot，改初值，删加法 | Dot 结果只能用一次 |
| B4 `CombineBroadcastMulReduce:267` | 归约找乘法和广播 | 建 Dot 替换归约 | 其他用户仍能读旧乘积 |
| B5 `CombineDescriptorLoadAndReshape:343` | 变形找加载 | 改加载结果类型，删变形 | 加载结果只能用一次 |
| B5 `CombineReshapeAndUser:374` | 变形找所有消费者 | 变形保留，放宽顺序约束 | 要证明每个使用位置都允许 |

`Use` 是一条使用边，`User` 是边另一端的操作。`%r = arith.addf %d, %d` 只有一个不同的用户，却占两个操作数位置。如果只检查用户去重后有一个，B3 会拿 `%d` 自己当偏置，试图让 Dot 用自己的结果作初值。`hasOneUse()` 拦下的是第二条边。

反过来，B1 不必强加单次使用。假设内层地址 `%x` 还被另一条加载读取，只替换外层地址，旧 `%x` 的意义没变。B4 同理，但旧乘积若不能删，新 Dot 可能导致重复计算。这又是合法性和收益的分界。

### 接口用到一半，为什么又回到了下标？

实验版 B3 从接口拿 `getA()`、`getB()`，累加器却读 `op->getOperand(2)`，写 `op->setOperand(2, bias)`。翻开 `include/triton/Dialect/Triton/IR/TritonOps.td`，两种 Dot 当前都是 `a, b, c` 开头，缩放操作随后才是可选 scale。下标在这个版本正确，但不能据此推断任意实现这个接口的新操作也遵循该排列。

MLIR 用 ODS（操作定义规范）描述操作数、结果和属性，再生成 C++ 访问器。拿到具体类型后，`dot.getC()` 明确读的是累加器，`dot.getCMutable().assign(bias)` 修改的是对应槽位。若布局改变，命名访问器可以随定义重新生成。反观 `getOperand(2)`，即使读错对象也可能照常编译。

可以保留 Dot 根，先把支持的具体类型分派到同一个模板辅助函数，用命名访问器读写 `C`；也可以选加法根并采用上一节的双候选循环。**不要把选择根、复用代码和访问操作数当成同一个决定。** 普通浮点 Dot 还需检查 `getMaxNumImpreciseAcc() == 0`，不能把这项针对非精确累加额度的限制机械套给所有接口实现。

## 4. B1：对照 TableGen，找回消失的属性

`tt.addptr %p, %i` 按所指元素移动指针。连续两次移动看似总能先把偏移加起来，但偏移可能比地址窄。沿着 [B1 的溢出实验](/posts/triton-combine-addptr-pass-lab/)再走一步，看看上游把检查写在哪里。

上游 C++ 里只有辅助判断和 `#include "TritonCombine.inc"`，模式主体在 `Combine.td`。TableGen 是生成代码的描述语言，DRR 是 MLIR 用它描述改写规则的方式。读这个 `Pat` 的四个部分：

```tablegen
def CombineAddPtrPattern : Pat<
    (TT_AddPtrOp:$src (TT_AddPtrOp $ptr, $idx0), $idx1),
    (TT_AddPtrOp:$dest $ptr, (Arith_AddIOp $idx0, $idx1, DefOverflow)),
    [(Constraint<CPred<"isAddPtrOffsetCombinable($0, $1)">> $idx0, $idx1)],
    [(CopyDiscardableAttrs $src, $dest)]>;
```

1. 第一棵树绑定旧的**外层** `$src`，内层拆出 `$ptr` 和 `$idx0`。`$idx1` 是第二次移动量。
2. 第二棵树复用同名绑定，建整数加法，再建新地址 `$dest`。`DefOverflow` 在文件前面定义为 `none`，没有承诺永不溢出。
3. `CPred` 嵌入 C++ 条件，`$0` 和 `$1` 按后面提供的 `$idx0, $idx1` 代入。这里决定前两棵树能否互换。
4. 最后一项从旧外层向新外层传播筛选后的属性。内层地址与最终地址不同，不能拿内层的对齐信息代替外层。

想看声明最终怎样执行，在已构建的 Triton 目录里找生成物：

```bash
find "$TRITON_BUILD" -name TritonCombine.inc
rg -n 'CombineAddPtrPattern|isAddPtrOffsetCombinable|filterDiscardableAttrs' \
  /path/to/TritonCombine.inc
```

`mlir-tblgen -gen-rewriters` 负责从规则生成 C++。先找到条件调用，再向上找两个偏移的绑定，向下找新操作与属性复制。这样就能与手写的 `matchAndRewrite()` 一段段对照。固定树结构很适合这种写法；遇到移动操作、分析控制流、检查归约体时，手写 C++ 更容易看清先后关系。

### 第一处检查：为什么不能把两个动态 i32 直接相加？

假设按有符号偏移扩到 64 位再寻址。取 `i = 2147483647`、`j = 1`。分别扩宽后相加得到 `2147483648`；先做 32 位回绕加法，位模式是 `0x80000000`，再按符号扩展得到 `-2147483648`。两条路径相差 `2^32` 个元素。

实验版 `canCombineOffsets` 先要求类型完全一样，再用 `getElementTypeOrSelf` 统一取标量自身或张量元素类型。对这里采用的 64 位地址模型，同类型 i64 走快速路径；窄偏移要求能匹配出两个常量：

```cpp
llvm::APInt lhsVal, rhsVal;
if (!matchPattern(lhs, m_ConstantInt(&lhsVal)) ||
    !matchPattern(rhs, m_ConstantInt(&rhsVal)))
  return false;
bool overflow = false;
(void)lhsVal.sadd_ov(rhsVal, overflow);
return !overflow;
```

`APInt` 按指定比特宽度计算；`sadd_ov` 的 `s` 表示按有符号解释检测溢出。`(void)` 丢掉和，只读传引用写回的标志。无需让宿主 C++ 的有符号整数真的溢出。调用处重复的类型比较可以交给这个函数统一负责。

上游还显式剥一层 `tt.splat`（把标量复制到每个位置），识别 `DenseElementsAttr` 中所有元素相同的常量。实验版主要交给 `m_ConstantInt`。应分别送入标量经 `splat`、`dense<3>` 和包含不同元素的张量；最后一类不能挑第一项当全体的溢出证明。最终输出相同也可能是驱动先折叠了 `splat`，并不证明两个匹配器独立能力相同。

### 第二处检查：新地址对了，提示还在吗？

```mlir
tt.func @offset64(%p: !tt.ptr<f32>, %i: i64, %j: i64) -> !tt.ptr<f32> {
  %x = tt.addptr %p, %i : !tt.ptr<f32>, i64
  %y = tt.addptr %x, %j {tt.pointee_type = f32} : !tt.ptr<f32>, i64
  tt.return %y : !tt.ptr<f32>
}
```

原实验两端都生成 `%0 = arith.addi %arg1, %arg2 : i64`。下一行才有区别，减号是基线上游，加号是实验版：

```diff
-%1 = tt.addptr %arg0, %0 {tt.pointee_type = f32} : !tt.ptr<f32>, i64
+%1 = tt.addptr %arg0, %0 : !tt.ptr<f32>, i64
```

`!tt.ptr<f32>` 仍然存在，丢的是花括号里的附加属性。实验版第 87 行的名单只有 `tt.divisibility`、`tt.contiguity`、`tt.constancy`，上游还复制 `tt.pointee_type`。两边都能通过 verifier（结构与约束检查器）。这证明了属性传播不一致，没有证明这个例子读错了地址。

重建操作时要区分操作定义固有的字段和可丢弃属性。前者可能由操作自身的 Properties 存储，构造器还可能填入 ODS 默认值；后者允许不理解它的工具丢弃，却可能被后续优化读取。`replaceOpWithNewOp` 不会替作者推导传播策略。逐项决定：仍然成立的保留，依赖形状的重算，新 Dot 的精度显式指定，失效的提示丢弃。

修复时可以先补白名单与下面的断言。若改用 `DiscardableAttributes.h` 声明的 `filterDiscardableAttrs`，还要确认实现编入链接目标，能包含头文件不等于链接器能找到函数。

```mlir
// CHECK-LABEL: @offset64(
// CHECK: %[[S:.*]] = arith.addi %arg1, %arg2 : i64
// CHECK-NEXT: %[[P:.*]] = tt.addptr %arg0, %[[S]] {tt.pointee_type = f32}
// CHECK-NEXT: tt.return %[[P]]
```

`FileCheck` 是 LLVM 的文本断言工具。`CHECK-LABEL` 划分函数，`[[S:.*]]` 捕获名字，`[[S]]` 要求后面用同一个值，`NEXT` 要求紧邻下一行。把这个独立用例交给未修复的实验版，预期正是第二条 `NEXT` 之前那条地址断言失败，而不是优化器报非法 IR。

## 5. B2 和 B3：新操作数晚到了，应该移动谁？

[加载与选择](/posts/triton-combine-select-load-pass-lab/)和[点积与加法](/posts/triton-combine-dot-add-pass-lab/)都会把消费者的一项输入写回生产者，但两者不能用同一种移动策略。

```mlir
tt.func @choose(%p: tensor<8x!tt.ptr<f32>>, %m: tensor<8xi1>,
                %f: tensor<8xf32>) -> tensor<8xf32> {
  %x = tt.load %p, %m : tensor<8x!tt.ptr<f32>>
  %y = arith.select %m, %x, %f : tensor<8xi1>, tensor<8xf32>
  tt.return %y : tensor<8xf32>
}
```

`i1` 是一位布尔值。掩码 `%m` 的每一位控制一个位置是否读取内存。`select` 在真时选 `%x`，假时选 `%f`。加载的可选 `other` 正是掩码为假时返回的值。原实验基线上游保留两条，实验版只剩：

```mlir
%0 = tt.load %arg0, %arg1, %arg2 : tensor<8x!tt.ptr<f32>>
tt.return %0 : tensor<8xf32>
```

逐位置验证：真时两边读同一地址，假时都不读该地址，最终都返回 `%f[i]`。旧加载即使有其他默认值，也只在原选择的假分支被遮住；若另一个用户直接读 `%x`，它就可能观察到变化。这解释了单次使用检查。

基线上游要求加载掩码由 `tt.splat` 产生，其标量来源就是选择条件。实验版 `getConditionSource` 在循环里剥掉布尔标量的 `splat` 和 `tt.broadcast`（把长度为一的轴扩展到目标长度），直到不能再剥，然后比较 SSA 值。上例两边直接是 `%m`，零次剥离就相同。这个推理依赖这些操作怎样复制位置；不能把任意转置、重排也当成透明操作。应另测两条同源广播链和不同来源但类型相同的掩码。

再让假分支晚一点出现，下面只画出依赖：

```mlir
%x = tt.load %p, %mask
%fallback = arith.addf %a, %b
%y = arith.select %cond, %x, %fallback
```

如果原地写回，第一行就读了第二行才定义的 `%fallback`。**支配**指所有能到达使用点的执行路径都已经经过定义；同一普通顺序块里先看前后顺序，跨分支时不能只看文本行号。实验版 B2 的处理是：

```cpp
DominanceInfo dom;
if (!dom.properlyDominates(falseVal, load.getOperation()))
  return failure();
rewriter.modifyOpInPlace(load, [&] {
  load.getOtherMutable().assign(falseVal);
});
```

这里 `rewriter` 是通知改写框架 IR 发生变化的对象，`[&]` 让匿名函数按引用使用外面的局部变量。只改 `other`，不重建加载，原指针、掩码、缓存策略、驱逐策略和 `volatile` 标记都留在原处。不能随手把加载下移：中间可能有写同一地址的操作。若 `%fallback` 本身依赖 `%x`，写回甚至会形成环。

B3 则可以在满足当前纯计算和作用域条件时移动 Dot：

```cpp
rewriter.moveOpBefore(op.getOperation(), add);
rewriter.modifyOpInPlace(op, [&] { op->setOperand(2, bias); });
rewriter.replaceOp(add, result);
```

原来是 `dot → 定义 bias → add`，现在是 `定义 bias → dot`。原加法位置本来就能使用偏置，Dot 又没有其他使用需要照顾。这解决了值是否可用的问题；是否移进了更热的循环仍需单独检查。

## 6. B4：把复杂的检查拆成函数，把改写留在一起

归约（reduce）沿某条轴把多个元素合成一个值。这里要识别的是矩阵乘法的定义 `D[m,n] = Σₖ A[m,k] × B[k,n]`。先别看函数名，沿着下图任选一个输出位置，例如 `m=2,n=3`，问改变 `k` 时每一边读取哪个数。

```graphviz
digraph contraction {
  node [shape=box];
  a [label="A: M × K × 1"];
  b [label="B: 1 × K × N"];
  l [label="轴 2 广播：A[m,k,0]"];
  r [label="轴 0 广播：B[0,k,n]"];
  p [label="逐元素乘：M × K × N"];
  s [label="沿轴 1 求和：M × N"];
  a -> l -> p; b -> r -> p; p -> s;
}
```

左边与 `n` 无关，右边与 `m` 无关，只有中间的 `k` 同时变化。轴从 0 开始计数，因此要求三维、归约轴 1、左边只扩轴 2、右边只扩轴 0。去掉原输入的末尾和开头单例维（长度为 1 的维度），恰好得到 `M×K` 与 `K×N`。只看乘积形状不足以反推这件事。

实验版 `getBroadcastAxes` 为每边收集一个 `SmallVector`（少量元素可内嵌存储的动态数组），调用者只问“是否恰好改变指定轴”。可以把问题直接写成上游式谓词：

```cpp
static bool isBroadcastAlongAxis(triton::BroadcastOp op, unsigned axis) {
  auto src = op.getSrc().getType().getShape();
  auto dst = op.getType().getShape();
  for (unsigned i = 0; i < src.size(); ++i) {
    if ((src[i] != dst[i]) != (i == axis))
      return false;
  }
  return true;
}
```

外层 `!=` 比较两个布尔值：“这一轴变了”和“这一轴应该变”必须相同。`[4,8,1] → [4,8,4]` 的变化向量是 `[假,假,真]`，恰好匹配轴 2；`[1,8,1] → [4,8,4]` 在第 0 轴就失败。这个版本依赖已验证的广播和调用者已知的三维、合法轴号；抽成通用工具时应补齐这些前提。

### `getSingleCombiner()` 到底保证了什么？

`tt.reduce` 内嵌一段计算，称为 Region（区域）。其中的 Block（基本块）有两个入口参数代表本次要合并的值，最后由终结操作交回结果。这个合并函数叫 combiner。只搜 `addf` 会误收下面的区域片段：

```mlir
^bb0(%a: f32, %b: f32):
  %s = arith.addf %a, %a : f32
  tt.reduce.return %s : f32
```

试 `a=2,b=5`，它返回 4 而不是 7。打开实验版 `lib/Dialect/Triton/IR/Ops.cpp`，搜索 `ReduceOp::getSingleCombiner`。它先要求归约单输入单结果，从终结操作返回的值逆向找到定义，要求该操作二输入一结果，再检查下面的对应关系：

```cpp
bool reversedMapping = (lhs == arg1 && rhs == arg0) &&
                       reduceOp->hasTrait<OpTrait::IsCommutative>();
if (!(lhs == arg0 && rhs == arg1) && !reversedMapping)
  return nullptr;
```

Trait 是操作声明的静态性质。这里的 `IsCommutative` 表示交换两个输入不改变操作的语义。`a+a` 不符合任何一种映射，`b+a` 则可凭交换性通过。这个辅助函数没要求整个块除终结操作外只有一条指令，也没要求那条指令一定是加法。实验版更严格的结构检查值得保留。可以这样组合（重构建议）：

```cpp
static bool isAddReduction(triton::ReduceOp op) {
  auto *combiner = op.getSingleCombiner();
  if (!combiner)
    return false;
  auto &block = op.getCombineOp().front();
  if (!llvm::hasSingleElement(block.without_terminator()))
    return false;
  if (isa<arith::AddFOp>(combiner))
    return true;
  if (auto add = dyn_cast<arith::AddIOp>(combiner))
    return add.getOverflowFlags() == arith::IntegerOverflowFlags::none;
  return false;
}
```

先复用操作自身的语义查询，再补这条规则独有的限制。乘法类型与溢出检查也可以提成私有静态函数。等这些检查全部通过，才一次构造两个 reshape、零初值、Dot 以及必要的截断。没有单独的等价替代物时，不要把“找到广播”“找到乘法”分别注册成会改 IR 的 Pattern。

### 数学推导要写到哪一步？

| 检查 | 基线上游 | 实验版 |
| --- | --- | --- |
| 广播与归约轴 | 左 2、右 0、归约 1 | 相同 |
| 输出尺寸 | `M,N` 各至少 16 | 没有这道门槛 |
| 浮点入口 | `addf` 标量位宽不超过 32，乘法为 `mulf` | 明列 f16、f32 |
| 整数 | 不匹配 | i8 乘加，改用 i32 累加再截断 |
| Dot 构造 | 显式传 `InputPrecision::IEEE, 0` | 使用构造器默认参数 |

不要把匹配入口的宽度当成端到端类型支持清单。比如 bf16 能过上游这一项，但还要看零初值的类型、构造和验证结果。尺寸也一样：`4×8` 乘 `8×4` 在数学上成立，不能由此推断目标 GPU 一定有合适的矩阵指令。要追溯 `16` 的动机，可用 `git blame` 找引入判断的提交，再看相关讨论和后续 lowering（把高层操作逐步变成目标指令的过程）。

**B3 的证明发生在同一个宽度内。** 实验版额外接受 i8 输入、i32 初值的普通整数 Dot，要求非零初值 `C` 和偏置 `X` 都能提取为均匀常量，外层 `addi` 没有溢出标志。设 `P` 是乘积和，假设非饱和、按低 32 位回绕：

```text
((P + C) mod 2^32 + X) mod 2^32
= (P + ((C + X) mod 2^32)) mod 2^32
```

`APInt` 在编译时算出 `C+X`，`DenseElementsAttr::get(type, c + x)` 把它填到整个初值张量。要求常量还避免了为了消去运行时加法又造出一次运行时加法。饱和运算到边界就停，不满足这套推导。

**B4 的证明跨越两个宽度。** 实验版先把结果类型的元素换成 i32，再用 `arith.trunci` 只保留结果低 8 位。由于 `2^32` 是 `2^8` 的倍数，扔掉任何整数倍的 `2^32` 都不会改变低 8 位。加法和乘法对模 256 同余都封闭，所以每步取低位与最后才取低位相同：

```text
例：100 × 3 + 100 × 3
窄路径：300 mod 256 = 44；44 + 44 = 88
宽路径：600 mod 256 = 88
```

`nsw`、`nuw` 分别承诺无有符号、无无符号溢出。违背承诺可能产生 poison（会随计算传播的无效值），不再只是普通回绕。上例若乘法带 `nsw`，第一步就不能按普通 44 来论证。因此 B4 连乘法和区域里的加法都要检查。更多边界见[广播乘法归约实验](/posts/triton-combine-broadcast-mul-reduce-pass-lab/)。

**浮点不能套用前两份证明。** f32 中 `(1e20 + -1e20) + 1` 得 1，`1e20 + (-1e20 + 1)` 中的 1 却会在舍入中消失。矩阵指令还可能用融合乘加（FMA，乘加整体一次舍入），与先乘再加的两次舍入不同。显式传 IEEE 输入精度和零非精确累加额度能固定构造意图，不会自动固定求和树。要声称逐位相同，需要额外的语义依据；要声称更快，需要实际目标上的测量。

## 7. B5：两个相同的根，为什么应该分开？

```mermaid
flowchart TD
  R[以 reshape 为根] --> P[向上找来源]
  P --> L{单次使用的 descriptor_load？}
  L -->|是| S[检查前导单例维与完整后缀]
  S --> A[通过后改加载类型，删除 reshape]
  R --> U[向下看每个使用位置]
  U --> Q{位置对应关系能否放宽？}
  Q -->|有证明才可以| B[保留 reshape，允许重排]
  Q -->|不能证明| C[保持原顺序]
```

这是两项独立的评审任务，右侧画的是应当证明的条件。旧版实际只检查用户种类，下面会看到差距。

### 向上看：删掉的到底是哪几维？

`descriptor_load` 根据描述符中记录的张量访问信息加载一个块。想让它直接返回低维结果，首先要求只有这一次使用，且结果的秩（维数）严格下降。然后看实验版的切片：

```cpp
for (int64_t dim : loadShape.drop_back(reshapeShape.size()))
  if (dim != 1)
    return failure();
if (loadShape.take_back(reshapeShape.size()) != reshapeShape)
  return failure();
```

`ArrayRef` 是对一段数组的只读视图。目标有两维时，`drop_back(2)` 给出删掉末两项之后的前缀，`take_back(2)` 给出末两项。把这两段填进表里，就能亲手执行判断：

| 加载形状 → 目标 | 前缀 | 后缀 | 结果 |
| --- | --- | --- | --- |
| `[1,1,128,64] → [128,64]` | `[1,1]` | `[128,64]` | 通过 |
| `[128,1,64] → [128,64]` | `[128]` | `[1,64]` | 中间的 1 不能这样删 |
| `[2,64,64] → [128,64]` | `[2]` | `[64,64]` | 元素总数相同仍不够 |
| `[1,128,64] → [64,128]` | `[1]` | `[128,64]` | 后缀顺序不符 |

通过后原地 `setType` 再替换 reshape，描述符与索引不变。还有第二个消费者时，改类型会连它一起改坏。完整输入见[描述符加载降秩实验](/posts/triton-combine-descriptor-load-reshape-pass-lab/)。

### 向下看：统计不关心顺序，为什么掩码关心？

基线与实验版都对尚未允许重排的一维 reshape 遍历用户。只要全是归约或直方图，就设置 `allow_reorder`。这个标记允许后续改变元素次序，不代表当前这一步已经移动了数据。直方图按值分桶计数，带掩码时只统计对应位置为真的元素。

```mlir
tt.func @hist(%a: tensor<2x4xi32>, %m: tensor<8xi1>) -> tensor<16xi32> {
  %x = tt.reshape %a : tensor<2x4xi32> -> tensor<8xi32>
  %y = tt.histogram %x, %m : tensor<8xi32> -> tensor<16xi32>
  tt.return %y : tensor<16xi32>
}
```

原实验两端都打印 `tt.reshape %arg0 allow_reorder`。把这个例子缩成四项做手算：

| 情况 | 数据 | 掩码 | 被计数的值 |
| --- | --- | --- | --- |
| 原顺序 | `1 2 3 4` | `1 0 0 0` | 1 |
| 只反转数据 | `4 3 2 1` | `1 0 0 0` | 4 |
| 两者一起反转 | `4 3 2 1` | `0 0 0 1` | 1 |

不变量是 `(数据, 掩码)` 这组配对，不是数据自己包含哪些数。反过来，只重排来自 reshape 的掩码也有同样问题。多输入归约若同时携带值和原始下标，独立打乱下标会让最大值仍然正确、返回的位置却错了。单输入也应检查合并函数是否允许改变顺序。

这个反例能否在某块 GPU 上触发，与规则有没有给出过宽的许可，是两个不同问题。原实验只观察到许可；后续上游的处理可以直接核对：[提交 b1c34b00c7](https://github.com/triton-lang/triton/commit/b1c34b00c7) 明确指出配对问题，**删除了整个 `CombineReshapeReducePatterns` 和注册项**，并更新测试检查保序。它并没有删除描述符加载降秩。更多后续布局测试见[从配对反例追到保序布局](/posts/triton-combine-reshape-and-user-pass-lab/)。

这正是两个 Pattern 不应揉成一个 `if/else` 的理由：一条证明被推翻时，可以单独撤销它。若目标是历史复现，应记录旧输出；若目标是跟随后续修复，应让这个输入保持顺序。不能把两种预期写进同一个无条件断言。

## 8. 最终 IR 中哪些行根本不是 Pattern 写的？

贪心驱动器（Greedy Driver）维护待处理操作集合，也叫工作列表。改写后，受影响的操作可能重新进入列表。它还会尝试折叠（用已有值或常量替代可简化的计算）和死代码消除（删除无人使用且可安全删除的操作）。下图是职责关系，不表示每轮固定按图中顺序执行。

```mermaid
flowchart LR
  W[工作列表] --> O[取出操作]
  O --> P[尝试局部规则]
  O --> F[折叠或删除死操作]
  P -->|改写通知| N[重新考虑受影响的操作]
  F -->|发生变化| N
  N --> W
  W -->|没有待处理项且迭代稳定| E[收敛]
```

例如 B1 把两次偏移 2 和 3 改成 `arith.addi 2, 3` 加一次 `tt.addptr`。常量 5 可以由整数加法折叠产生，旧内层地址无其他使用时可以被清理。若偏移和是零，再查 `lib/Dialect/Triton/IR/Ops.cpp` 的 `AddPtrOp::fold`，它会直接返回原指针。不能因为输出里没有 `addi` 就判定 B1 没有触发。

为了排除常量折叠，换成四个动态 i64，保存为 `chain.mlir`：

```mlir
tt.func @chain(%p: !tt.ptr<f32>, %i: i64, %j: i64, %k: i64, %l: i64) -> !tt.ptr<f32> {
  %p1 = tt.addptr %p, %i : !tt.ptr<f32>, i64
  %p2 = tt.addptr %p1, %j : !tt.ptr<f32>, i64
  %p3 = tt.addptr %p2, %k : !tt.ptr<f32>, i64
  %p4 = tt.addptr %p3, %l : !tt.ptr<f32>, i64
  tt.return %p4 : !tt.ptr<f32>
}
```

本机上游工具的输出主体：

```mlir
%0 = arith.addi %arg3, %arg4 : i64
%1 = arith.addi %arg2, %0 : i64
%2 = arith.addi %arg1, %1 : i64
%3 = tt.addptr %arg0, %2 : !tt.ptr<f32>, i64
tt.return %3 : !tt.ptr<f32>
```

从下向上代入，`%2 = i + (j + (k + l))`。一条只认识两层地址的规则，经过反复应用，处理完了四层。最终树形与先合并外侧相符；要确认真实访问次序，还得看日志，不能把这一棵树写成所有驱动配置的保证。

```bash
for f in pair swapped chain; do
  "$UP" --verify-each --triton-combine "$f.mlir" > "$f.once"
  "$UP" --verify-each --triton-combine "$f.once" > "$f.twice"
  diff -u "$f.once" "$f.twice"
done
```

这三个输入第二次运行均无文本差异。这叫在这些样例上观察到**幂等性**。第一个输入格外有用：第二次仍然没融合，说明重复运行并不会自动补齐遗漏的候选。

继续实验时，一次只改一个变量：改变初始遍历方向，比较加法树；换成单次遍历的 Walk 驱动，检查新建操作是否再被访问；限制最大迭代次数，记录是否收敛。一次迭代可能处理许多工作项，不能把迭代上限理解为只允许改写一次。

还有三处容易影响实验解释的工程细节：

- 实验版第 404 行还调用 `AddPtrOp::getCanonicalizationPatterns`，向规则集请求规范化规则。基线上游没显式做这件事。请求规则与调用操作自己的 `fold` 不同；也不能只凭这一行认定当前一定加入了额外规则。严格差分时应固定注册集合。
- 基线 B2 的 benefit 为 3，实验版用默认值。benefit 是驱动选择同一根上竞争规则的优先级依据，不是 GPU 加速倍数，也不能让右侧失败的 C++ 分支自动回溯。
- 直接包含 `GreedyPatternRewriteDriver.h`、`Dominance.h`、`Matchers.h` 和实际使用的方言头，避免靠其他头文件顺带包含。删去旧打印和废弃替换代码。匹配失败可以用下面的方式留下原因，而不是向标准输出混入调试文本。

```cpp
if (op.getAxis() != 1)
  return rewriter.notifyMatchFailure(op, "expected reduction along axis 1");
```

```bash
build/ttir-opt test/combine/b4.mlir --lab-combine \
  --mlir-disable-threading --debug-only=greedy-rewriter 2> rewrite.log
```

这要求构建支持 LLVM 调试输出。先确认日志里有没有访问目标根，再找是轴、合并函数还是广播方向失败。匹配返回 `failure()` 是正常拒绝；驱动整体未能成功完成时，Pass 才走 `signalPassFailure()`。

## 9. 把评审结果写成下一次能失败的测试

在 `ttlr-lab` 根目录运行，先建立配套环境，再对五份基础文件逐个比。把两端输出分别保存，避免某个优化器失败时把空输出误当成一致。

```bash
set -euo pipefail
export SDK=/path/to/llvm-24-b010a18d
UP=/path/to/baseline/triton-opt
cmake -S . -B build -G Ninja -DSDK="$SDK"
cmake --build build --target ttir-opt -j2
ctest --test-dir build -R combine --output-on-failure

out=$(mktemp -d)
for b in b1 b2 b3 b4 b5; do
  f="test/combine/$b.mlir"
  "$UP" --verify-each --triton-combine "$f" > "$out/$b.up"
  build/ttir-opt --verify-each --lab-combine "$f" > "$out/$b.lab"
  diff -u "$out/$b.up" "$out/$b.lab"
done
```

这里 `set -e` 让脚本在第一处差异停下。基础文件对齐后，再单独跑扩展输入。原实验的十项通过并不意味着十项都检查了输出：打开 `CMakeLists.txt:32–43`，B1、B3、B4、B5 有 FileCheck 注册，B2 只有 smoke test（冒烟测试，检查命令能否成功跑完）。即使整条 B2 不再融合，原 IR 仍可能合法。

`b2.mlir` 已经写了检查注释。原记录中手工运行下面的管道通过，缺的是自动执行这一步：

```bash
build/ttir-opt --verify-each --lab-combine test/combine/b2.mlir \
  | "$SDK/bin/FileCheck" test/combine/b2.mlir
```

```cmake
add_filecheck_test(combine-b2 --lab-combine combine/b2.mlir)
```

注册现有断言和增加新边界是两件事。建议把本篇的输入分成三类，分别给出失败标准：

| 目标 | 最小输入变化 | 测试应该抓住什么 |
| --- | --- | --- |
| 基线兼容 | 外层地址加 `tt.pointee_type` | 新地址少了该属性就失败 |
| 基线兼容 | 窄偏移换成非均匀常量、可能溢出的值 | 不能用单个元素证明全体安全 |
| 实验扩展 | 同一张量掩码、同源广播、不同来源 | 正例加载带 fallback 且选择消失，反例仍有选择 |
| 实验扩展 | 两个 Dot 交换左右，只有一个零初值 | 两种顺序都验证实际累加器的数据来源 |
| 实验扩展 | i8 乘法或归约加法分别加溢出标志 | 两个拒绝分支都要走到；无标志正例检查 i32 和截断 |
| 保序回归 | 带掩码直方图、双输入归约 | 采用后续修复时不允许独立放宽 reshape 顺序 |
| 成本观察 | Dot 在循环外，加法在循环内；小矩阵与 bf16 | 分别记录位置、能否验证、后端能否生成代码与耗时 |

最后一个习惯是给测试做一次反向验证：如果暂时禁用这条规则，哪一个正例会变红？如果去掉某个保护条件，哪个反例会变红？如果答不出来，先补能区分两种实现的输入。

回头看开头交换的那一行，它把四个问题分开了：从哪一端进入、失败后还看不看另一边、找到候选后可不可以改、改完是否值得。以后读新的 Pass，也可以先画出值的使用边，挑一条判断写出让它刚好失败的输入，再检查输出里具体是哪条边、哪个属性或哪项执行成本发生了变化。
