---
author: hqu-little-boy
pubDatetime: 2026-12-14T14:24:00Z
title: MLIR 源码精读：CSE.cpp 如何证明两次计算可以共用一个结果？
featured: false
draft: false
tags:
  - MLIR
  - Triton
  - 编译原理
  - AI编译器
  - GPU
  - NPU
  - C++
  - 教程
description: 从可运行的 MLIR、C++ 和 Triton 实验跟读公共子表达式消除，手推支配树、作用域哈希表和读写冲突缓存，解释 Graph Region 的选择性替换、资源可寻址性、显式删除与单次使用检查。
---

把下面三组代码分别交给编译器。每组最后一行都重复了第一行，哪几组可以直接删掉最后一次计算？

```text
① a = x + y          ② a = load(p)        ③ a = load(p)
   store(p, 20)         store(p, 20)         store(q, 20)
   b = x + y            b = load(p)          b = load(p)
```

假设 `x` 和 `y` 已经是固定的整数，`load` 从指定位置读数，`store` 把数写进去。第一组可以复用 `a`。第二组取初始值 10 就能构造反例，正确的 `b` 是 20。第三组最容易误判，两个名字 `p`、`q` 可能指向同一个位置。即使程序员知道它们分开，编译器也需要能用得上的证据。

**公共子表达式消除**（Common Subexpression Elimination，CSE）要找到一份已经算好的结果，证明它在需要的地方可用、仍然有效，再把后续使用接过去。比如 `(x+y)*u` 和 `(x+y)*v` 只共享内部的 `x+y`，这就是名字里“子表达式”的来历。

本文从 MLIR（多层次中间表示框架）的一次真实变换开始。中间表示（IR）是编译器用来记录、分析和改写程序的数据结构。读到最后，我们还会遇到第四种结果：**编译器找到了重复计算，改掉了一部分引用，却把两次计算都留在了程序里。**

## 一、先跟踪一条使用边

```mlir
func.func @square(%x: i32, %y: i32) -> i32 {
  %a = arith.addi %x, %y : i32
  %b = arith.addi %x, %y : i32
  %r = arith.muli %a, %b : i32
  return %r : i32
}
```

`func.func` 定义函数，`@square` 是其符号名，`i32` 表示 32 位整数。`arith` 是方言（Dialect），即一组相关操作、类型和规则的命名空间。`arith.addi` 和 `arith.muli` 分别做整数加法和乘法。下文无特殊说明时，整数例子都不附加额外的溢出承诺。

每条加法都是一个操作（Operation，简称 Op）。等号右侧的输入叫操作数（Operand），左侧产生的结果叫 Result。结果和块参数都是值（Value）。在静态单赋值形式（SSA）里，每个值只有一个定义。`%a` 是打印时给值取的名字，打印器可以把它换成 `%0`。

把产生值的操作叫生产者（Producer），读取它的操作叫消费者或使用者（Consumer、User）。每一个具体输入槽里的引用叫一次使用（Use）。沿输入找定义，或从定义反查使用位置，就在走使用与定义链（Use-Def Chain）。

```dot
digraph uses {
  node [shape=box,style=rounded]
  subgraph cluster_old {
    label="替换前"
    a [label="%a = add"]; b [label="%b = add"]; m [label="mul"]
    a -> m [label="输入 0"]; b -> m [label="输入 1"]
  }
  subgraph cluster_new {
    label="替换后，删除前"
    x [label="%a = add"]; y [label="%b = add\n0 次使用",style=dashed]; z [label="mul"]
    x -> z [label="输入 0"]; x -> z [label="输入 1"]
    {rank=same; x; y}
  }
}
```

替换之后，乘法变成 `arith.muli %a, %a`。它仍有两个输入槽，`%a` 有两次使用，去重后只有一个使用者。`%b` 的使用数降到零，定义它的那条加法还在函数里。删除加法是第二个动作。

```mlir
func.func @square(%x: i32, %y: i32) -> i32 {
  %a = arith.addi %x, %y : i32
  %r = arith.muli %a, %a : i32
  return %r : i32
}
```

### 从两棵表达式树走到一张共享的图

有人第一次接触 CSE 时会从源代码开始想，是否要把所有括号内的子串列出来比较？试着把开头的例子展开。先算两个结果，再把它们一起返回，确保它们都有用途。

```mlir
func.func @two_products(%x: i32, %y: i32, %u: i32, %v: i32)
    -> (i32, i32) {
  %a = arith.addi %x, %y : i32
  %left = arith.muli %a, %u : i32
  %b = arith.addi %x, %y : i32
  %right = arith.muli %b, %v : i32
  return %left, %right : i32, i32
}
```

```dot
digraph trees {
  node [shape=box,style=rounded]
  subgraph cluster_in {
    label="独立生成的两个乘积"
    a [label="x + y"]; b [label="x + y"]
    l [label="乘 u"]; r [label="乘 v"]
    a -> l; b -> r
  }
  subgraph cluster_out {
    label="共享后"
    t [label="x + y"]
    m [label="乘 u"]; n [label="乘 v"]
    t -> m; t -> n
  }
}
```

把 `x=2、y=3、u=4、v=7` 代入，左边是 20，右边是 35。合并两条加法以后，结果仍然是 20 和 35。乘法的第二个输入还不一样，绝不能连两个乘积也合并。SSA 已经把括号中的计算拆成带有定义与用途的节点，优化器直接从节点及其输入边开始。

这也给了我们一个区分相邻优化的办法。先问规则需要读什么证据，再问它改变了图的哪部分。

| 优化 | 一次典型变化 | 规则需要的证据 |
| --- | --- | --- |
| 常量折叠（Constant Folding） | `2+3 → 5` | 已知操作数的常量值与运算语义 |
| 规范化（Canonicalization） | `x+0 → x` | 加法有零元，类型和标志允许化简 |
| CSE | 两个 `x+y` 共享同一结果 | 已有计算等价、可用且状态有效 |
| 死代码消除（DCE） | 删除没人要的普通乘法 | 所有结果均无用，执行行为也可省 |
| Triton Combine | 满足条件的乘法和归约组合成点积 | 形状、归约轴、累加方式和数值约束 |
| Triton ReorderBroadcast | 先对小张量做逐元素运算，再复制元素 | 广播前后各坐标指向相同源元素，操作允许重排 |

归约是把一组元素沿某个维度合并，例如求和。广播把同一个源元素映射到多个输出位置。即使整个程序只出现一次 `exp(broadcast(x))`，指数运算内部也可能重复计算同一输入。此时没有第二个指数操作给 CSE 匹配。反过来，两套独立构建的索引完全相同，即使都没有广播，也有 CSE 机会。

### 实验一：一趟能合并几层？

`mlir-opt` 是读取文本 IR、运行指定处理步骤并打印 IR 的命令行工具。每个这样的处理阶段叫 Pass，依次组织起来称为流水线（Pipeline）。下文命令使用 Ubuntu LLVM 23.1.8 的 `mlir-opt-23`，安装名没有版本后缀时可换成 `mlir-opt`。将以下内容保存为 `cases.mlir`。

```mlir
func.func @chain(%x: i32, %y: i32, %z: i32) -> i32 {
  %a = arith.addi %x, %y : i32
  %b = arith.addi %x, %y : i32
  %c = arith.muli %a, %z : i32
  %d = arith.muli %b, %z : i32
  %r = arith.subi %c, %d : i32
  return %r : i32
}

func.func @swap(%x: i32, %y: i32) -> (i32, i32, i32, i32) {
  %a = arith.addi %x, %y : i32
  %b = arith.addi %y, %x : i32
  %c = arith.subi %x, %y : i32
  %d = arith.subi %y, %x : i32
  return %a, %b, %c, %d : i32, i32, i32, i32
}

func.func @dead(%x: i32, %y: i32) -> i32 {
  %a = arith.addi %x, %y : i32
  %b = arith.muli %a, %x : i32
  return %x : i32
}
```

```bash
mlir-opt-23 cases.mlir --cse
mlir-opt-23 cases.mlir --cse --canonicalize
```

第一次只做 CSE。下面保留输入名字方便对照，`subi` 表示整数减法。

| 走到哪一行 | 此时实际看到的输入 | 动作 |
| --- | --- | --- |
| `%a` | `x, y` | 记录这条加法 |
| `%b` | `x, y` | 把后面的 `%d` 改成用 `%a` |
| `%c` | `a, z` | 记录这条乘法 |
| `%d` | `a, z` | 把 `%r` 的右输入改成 `%c` |
| `%r` | `c, c` | 没见过这条减法，保留 |

```mermaid
flowchart TD
  A["两条加法，两个不同结果"] -->|b 换为 a| B["两条乘法现在都读 a 和 z"]
  B -->|d 换为 c| C["CSE 输出 subi c, c"]
  C -->|整数恒等式| D["规范化后返回常量 0"]
```

实测 `@chain` 在第一条命令后还剩一加、一乘、一减。第二条命令追加规范化（Canonicalization），即用方言提供的化简规则和折叠机制把表达式改成更简单或统一的形式，最终只剩常量 0 和返回。不要把这个整数结论照搬到浮点数，无穷大减自身就可能得到非数值 NaN。

`@swap` 剩一条加法、两条减法。`@dead` 更有意思，乘法消失了，却留下没人读取的加法。先记住这两个现象，后面分别从比较规则和遍历方向解释。

## 二、沿着两个 CSE.cpp 进入算法

打开 LLVM 上游的 [Pass 入口](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/CSE.cpp) 和 [算法实现](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/Utils/CSE.cpp)。本文按 `main` 上带 `MemEffectsCache` 的实现讲解，链接会随开发更新，建议搜索函数名。发行包的实验结果与上游源码分开标注，C++ 片段为节选或教学伪代码。

先认清层次。操作可以拥有区域（Region），区域包含基本块（Block），块里按列表存放操作。普通函数中，基本块是一段从入口进入、在末尾决定下一步去向的指令序列。最后负责跳转、返回或交出结果的操作称为终结操作（Terminator）。块之间可能的跳转组成控制流图（Control Flow Graph，CFG）。

```mermaid
flowchart TD
  PM["PassManager 调度 CSE"] --> P["runOnOperation"]
  P --> U["eliminateCommonSubExpressions"]
  G["贪婪重写的可选迭代间 CSE"] --> U
  U --> S["CSEDriver.simplify"]
  S --> R["simplifyRegion 选择遍历方式"]
  R --> B["simplifyBlock 顺序访问"]
  B -->|有存活的内部区域| R
  B --> O["simplifyOperation 查找候选"]
  O -->|可复用| X["replaceUsesAndDelete"]
  X -->|使用已清空| E["eraseDeadOp"]
  B -->|已经无用| E
```

### 读源码时，先把文件顺序换成调用顺序

在算法文件里，靠前的是辅助函数和叶子逻辑。若顺着文件从头读到尾，很容易在看到 `lastScanned` 时还不知道它是每个块一份还是每次查询一份。第一次阅读建议从文件末尾的公共函数反向追进去，第二次再从替换函数往回验证。

| 追踪点 | 传入的状态 | 返回后哪些状态还活着 |
| --- | --- | --- |
| `CSE::runOnOperation` | 当前根操作、上下文、分析管理器 | Pass 统计以及声明保留的分析 |
| `eliminateCommonSubExpressions` | 改写器、支配信息、根、可选输出参数 | 结果写回调用方，局部 Driver 结束 |
| `CSEDriver::simplify` | 待处理的根或区域 | 表在本次调用结束时释放 |
| `simplifyRegion` | 表的引用与目标区域 | 退出时撤回本区域创建的作用域 |
| `simplifyBlock` | 表、块和是否要求 SSA 支配 | 块内读写缓存销毁，支配树节点的表作用域可能仍在 |
| `simplifyOperation` | 当前操作与以上两种状态 | 候选可能入表，也可能已被删除 |
| `replaceUsesAndDelete` | 旧操作、保留的代表和区域约束 | 具体用户已经改变，旧指针可能失效 |

尤其注意 `simplifyBlock` 返回时的两种寿命。入口块的扫描缓存此时已销毁，入口加法却仍能在支配树孩子中命中。这个差别直接对应后文“普通加法可以跨块，读取只在块内尝试”的策略。

```mermaid
sequenceDiagram
  participant P as 父作用域
  participant B as 父块遍历
  participant C as 子块遍历
  P->>B: 传入可见表达式表
  B->>B: 创建读写缓存并登记表达式
  B-->>P: 块处理结束，销毁本块缓存
  P->>C: 继承候选，建立子作用域
  C->>C: 另建本块缓存
  C-->>P: 撤销子作用域
  P->>P: 所有子树结束才撤销父作用域
```

### 入口负责哪些状态？

`runOnOperation()` 从 `getOperation()` 取得本轮处理的根，构造 `IRRewriter`，再用 `getAnalysis<DominanceInfo>()` 请求支配分析。分析（Analysis）从 IR 推导事实，管理器在事实仍有效时可以复用已有结果。支配描述到达某处是否必经另一处，下一节会画出具体路径。

```cpp
bool changed = false;
int64_t cseCount = 0, dceCount = 0;
eliminateCommonSubExpressions(rewriter, domInfo, getOperation(),
                              &changed, &cseCount, &dceCount);
numCSE = cseCount;
numDCE = dceCount;
```

公共函数接收普通整数指针，Pass 的统计项是 `llvm::Statistic` 对象，所以用两个临时整数接收。`DCE` 指死代码消除（Dead Code Elimination），清掉结果无人需要且允许省去的操作。入口把遍历交给 Driver（驱动算法），让 Rewriter（改写器）执行具体修改。这种分工也让其他算法能单独调用 CSE，例如贪婪重写可以通过 `enableCSEBetweenIterations` 在迭代间运行它。

### 为什么删了操作还能保留分析？

`changed` 为假时入口调用 `markAllAnalysesPreserved()`。发生变换时明确保留 `DominanceInfo` 和 `PostDominanceInfo`。后支配从出口方向理解，在从某处通往出口的所有路径上都会经过的块后支配该处。

把 `^B` 中连续两条加法删掉一条，末尾的 `cf.br ^D` 仍然跳到 D。块和边没有改变，下一轮仍能使用原来的块支配树。记录操作数量、具体值或使用关系的分析却可能已经过时。

还有一个局部例外。`eraseDeadOp` 在 `rewriter.eraseOp(op)` 之前，对该操作直接拥有的每个 Region 调用 `domInfo->invalidate(&region)`。外层的 B 和 D 仍在，被删操作内部的块会随对象一起消失。保留外层分析和清掉这些区域的缓存可以同时成立。

### 自己调用公共算法时要维护什么？

下面写出普通独立 Pass 的等价控制逻辑，省去统计转存。调用前需要包含提供 CSE、改写器和支配分析声明的头文件。

```cpp
#include "mlir/Transforms/CSE.h"
#include "mlir/IR/Dominance.h"
#include "mlir/IR/PatternMatch.h"

// 放在 Pass 的 runOnOperation 内
IRRewriter rw(&getContext());
auto &dom = getAnalysis<DominanceInfo>();
bool changed = false;
int64_t merged = 0, dead = 0;
eliminateCommonSubExpressions(rw, dom, getOperation(),
                              &changed, &merged, &dead);
if (!changed) {
  markAllAnalysesPreserved();
  return;
}
markAnalysesPreserved<DominanceInfo, PostDominanceInfo>();
```

与 `DominanceInfo dom(getOperation())` 相比，`getAnalysis` 从管理器请求当前分析，给同一作用域的后续 Pass 留下复用机会。分析可以按需要构建，调用此函数不代表立刻把所有嵌套区域的支配树都建完。

设 A 已经查询过支配，B 会再次请求它。中间执行 CSE，若默认让分析失效，B 需要重新取得有效结果；若保留了有效缓存，B 的请求便可以复用。第二种方案靠 Pass 对自身修改范围的保证成立。假如在同一个自定义 Pass 里还合并了块、修改了分支目标，不能照抄最后一行。`changed` 只反映这次 CSE 的统计，不能概括你在调用前后做的其他修改。

## 三、两次加法如何找到彼此？

`knownValues` 保存当前可见的候选。它的键和值在 C++ 里都是 `Operation *`。第一次出现时调用 `insert(op, op)`，两个参数恰好是同一个指针，却承担不同职责。

- 键提供计算结构，回答下一条操作要用什么条件查找。
- 值指向保留下来的那个实例，命中后从它取得可以接线的结果。

`SimpleOperationInfo` 为键定制了散列和相等比较。散列（Hash）把结构压成有限范围的数字，用来快速定位候选。两个不同结构可能得到相同数字，这叫哈希冲突。`isEqual` 先认出同一个对象，遇到不同对象再交给 `OperationEquivalence::isEquivalentTo` 比较。

```mermaid
flowchart TD
  A["操作名、属性、内部配置、结果类型"] --> H["computeHash"]
  B["输入 Value 身份"] --> H
  H --> Q{"找到候选？"}
  Q -->|否| I["可入表的操作成为新候选"]
  Q -->|是| E{"完整结构比较通过？"}
  E -->|否| N["继续探查其他候选"]
  N --> Q
  E -->|是| S["取得已有定义，继续检查复用条件"]
```

### 先自己实现一个单块版本

把所有候选限制为确定可复用的无副作用、无内部区域、单结果计算。暂时假设每条都有活跃用途，完整实现的死代码分支稍后再接回来。下面的伪代码已经足以演示为什么表里需要存代表操作。

```cpp
for (Operation *cur : blockInOrder) {
  if (!eligible(cur)) continue;
  Operation *leader = knownValues.lookup(cur);
  if (!leader) {
    knownValues.insert(cur, cur);
    continue;
  }
  rewriter.replaceOp(cur, leader->getResults());
}
```

对下面这段逐行操作。为了让乘法 `%b` 在真实遍历中也能留在表里，返回值特地包含它。

```mlir
func.func @trace(%x: i32, %y: i32) -> (i32, i32) {
  %a = arith.addi %x, %y : i32
  %b = arith.muli %x, %y : i32
  %c = arith.addi %x, %y : i32
  %d = arith.muli %a, %c : i32
  return %b, %d : i32, i32
}
```

| 已走到 | 表中 A = Add(x,y) | 表中 B = Mul(x,y) | 表中 C = Mul(a,a) | 尚未访问的指令发生了什么 |
| --- | --- | --- | --- | --- |
| a | a | — | — | d 仍用 a 和 c |
| b | a | b | — | 无 |
| c | a | b | — | d 的第二个输入槽已经从 c 改到 a |
| d | a | b | d | 返回两份不同的乘积 |

假如把哈希值本身当作表达式编号，一个极端的测试是让哈希函数对每条操作都返回 0。正确的哈希表仍会逐个比较键，慢归慢，B 不会被当成 A。错误的 `Map<unsigned, Operation *>` 若直接把 0 当成唯一身份，就会把乘法错换成加法。用 `x=2、y=3` 代入，6 会变成 5。这个反例能把哈希表的性能条件与正确性条件拆开。

相反，若两个逻辑上应该相等的键产生了不同哈希，即使完整比较写对了，普通查找也可能漏掉这对冗余。因此实现交换律时，既要处理 `isEqual`，也要让哈希计算与它一致。

### 对照三个参数读 computeHash

| 配置 | 改变什么会影响比较 | 反例 |
| --- | --- | --- |
| `directHashValue` 用于输入 | 换成另一个 SSA 值通常改变键 | `add(x,y)` 与 `add(x,z)` 类型相同也不够 |
| `ignoreHashValue` 用于结果 | 忽略新结果自身的身份，仍比较结果类型 | 常量 1 的 `i32` 与 `i64` 不能直接互换 |
| `IgnoreLocations` | 忽略调试位置 | 同一计算来自源码第 10 行和第 20 行仍可合并 |

如果把结果身份也纳入，两个独立的加法在创建时就注定不同。如果只看类型又会把任意两个整数输入混起来。还有一种容易漏掉的差异藏在属性（Attribute，附在操作上的数据）和属性存储（Properties，操作内部保存的配置）里。

```mlir
%lt = arith.cmpi slt, %x, %y : i32
%gt = arith.cmpi sgt, %x, %y : i32
```

两条都做整数比较。`slt` 是有符号小于，`sgt` 是有符号大于。取 `x=2, y=3`，一真一假。完整比较还检查输入、结果、区域与后继等的数量和对应关系。哈希只需满足等价对象有相同哈希，完全可以把更昂贵的细节留到比较阶段。

### 交换输入为什么能命中？

[OperationSupport.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/IR/OperationSupport.cpp) 中的哈希与操作数比较都考虑了 `OpTrait::IsCommutative`。Trait 是操作声明的静态性质。交换律允许同一操作内交换输入，比较仍需保留每个输入出现的次数。`@swap` 正好说明了为什么 `addi` 能合并、`subi` 不能。若只改相等比较，两个顺序可能落到不同的哈希桶，根本遇不到彼此。

结合律涉及改变树形结构。`(a+b)+c` 的根输入含有 `a+b`，`a+(b+c)` 的根输入含有 `b+c`，交换两个输入也对不上。证明 `a+a` 等于 `2*a` 还要跨操作名推理。这些都超出这里的结构比较。

### 内部变量全换了名字，两个区域还等价吗？

设一个自定义操作把两个外部输入传给内部块，最后交出一个结果。下面是两份区域的示意，`yield` 表示向外层交回值。

```text
左侧                        右侧
^bb(%a, %b)                 ^bb(%u, %v)
  %s = sub %a, %b             %t = sub %u, %v
  yield %s                    yield %t
```

直接比较内部指针会失败，因为左右块各自定义参数。区域比较先配对块、对应位置的参数和操作结果，登记 `a↔u、b↔v、s↔t`；再核对输入边、后继和内部区域。这样即使边指向后面出现的结果，也已经有对应表。若右侧偷偷改为 `sub %v, %u`，按映射检查第一条输入边就会失败。外部捕获的值仍须满足外部的等价条件。

比较函数具备这种能力，还要看调用方愿意接受什么结构。`simplifyOperation` 会拒绝整体合并直接拥有多块区域的操作，源码提到还需要更多测试。内部区域仍有机会先被单独优化。

### 加练：真的把两个内部区域一起消掉

`scf.if` 是带有两个可选分支区域的结构化条件操作。此例每个分支通过 `scf.yield` 把一个值送回外层，整个条件操作也有一个整数结果。保存成 `regions.mlir`。

```mlir
func.func @pair(%cond: i1, %x: i32, %y: i32) -> (i32, i32) {
  %a = scf.if %cond -> (i32) {
    %s = arith.addi %x, %y : i32
    scf.yield %s : i32
  } else {
    scf.yield %x : i32
  }
  %b = scf.if %cond -> (i32) {
    %t = arith.addi %x, %y : i32
    scf.yield %t : i32
  } else {
    scf.yield %x : i32
  }
  return %a, %b : i32, i32
}
```

运行 `mlir-opt-23 regions.mlir --cse`，实测只剩第一条 `scf.if`，末尾打印 `return %0, %0 : i32, i32`。注意这两个步骤的区别。

1. 退出第一个 then 区域时，`%s` 的作用域就结束了。不能把第二个 then 里的 `%t` 直接换成 `%s`，否则在兄弟区域产生了越界引用。
2. 第一条完整的条件操作留在函数块的表中。比较第二条完整操作时，`%s` 与 `%t` 被配成对应结果，两个 `yield` 的输入也因此对应，最终可以把外层 `%b` 换成 `%a`。

试把第二条 else 改为 `scf.yield %y : i32`。取条件为假且 x、y 不同，两条外层结果就不同了。即使外部条件、结果类型、then 区域都一样，仅比较外壳也会出错。这个例子也解释了“可以有多个区域”与“每个直接区域至多一个块”的区别。

## 四、画两张图，找出全局哈希表会犯的错

把实验二保存为 `diamond.mlir`，执行 `mlir-opt-23 diamond.mlir --cse`。`i1` 是这里用作条件的一位整数。`cf.cond_br` 按条件选择一条边，`cf.br` 无条件跳转。`^D(%v: i32)` 声明块参数，哪条边进来就接收哪条边传的实参。这相当于其他 SSA 表示在汇合处用 φ 节点选择来源。

```mlir
func.func @diamond(%x: i32, %y: i32, %cond: i1) -> i32 {
  %a = arith.addi %x, %y : i32
  cf.cond_br %cond, ^B, ^C
^B:
  %b = arith.muli %x, %y : i32
  cf.br ^D(%b : i32)
^C:
  %c = arith.muli %x, %y : i32
  cf.br ^D(%c : i32)
^D(%v: i32):
  %d = arith.addi %x, %y : i32
  %s = arith.addi %a, %d : i32
  %r = arith.subi %s, %v : i32
  return %r : i32
}
```

```dot
digraph diamond {
  node [shape=box,style=rounded]
  subgraph cluster_cfg {
    label="控制流图：可能走哪条路"
    e [label="入口  %a = add"]
    b [label="B  %b = mul"]; c [label="C  %c = mul"]; d [label="D  %d = add"]
    e -> b [label="真"]; e -> c [label="假"]
    b -> d [label="%b"]; c -> d [label="%c"]
  }
  subgraph cluster_dom {
    label="支配树：必须经过谁"
    r [label="入口"]; p [label="B"]; q [label="C"]; s [label="D"]
    r -> {p q s}
  }
}
```

从入口到 D 有两条路。沿左路能绕开 C，沿右路能绕开 B。一个块支配另一个块，要求所有从入口到后者的路径都经过前者。离目标最近的严格支配者叫直接支配者，把直接支配者连到子节点就得到支配树。D 的两个控制流前驱都是它的支配树兄弟。

想象按 B、C、D 的顺序处理，所有记录永远留在一张表里。B 登记了 `mul(x,y) → %b`，到 C 查表命中。若把 C 的跳转改成 `cf.br ^D(%b : i32)`，条件为假时就要传一个根本没定义的值。遍历过 B 只说明编译器读过那段文字。

实测两条乘法都留下，D 的 `%d` 消失，`%s` 变成 `addi %a, %a`。入口定义的 `%a` 支配 D，同块中还得保证定义在使用之前。例子特意让 `%s` 一开始就使用 `%a`，否则先执行的死代码检查可能在入口把它删掉。

### 让表中可见的候选自然满足支配关系

深度优先搜索（DFS）进入一个节点后先完成整棵子树，再访问兄弟。每进入一个支配树节点就建立一个作用域（Scope），记录这一层新增的绑定，离开时撤销。下面是对应的递归伪代码。

```cpp
void visit(Node *node) {
  Scope scope(knownValues);
  simplifyBlock(node->block);
  for (Node *child : node->children())
    visit(child);
} // 本层 scope 生命周期到此结束
```

只追踪 `add(x,y)` 和 `mul(x,y)` 两个键，兄弟次序任选。

| 动作 | 仍然打开的作用域 | 加法候选 | 乘法候选 |
| --- | --- | --- | --- |
| 处理入口 | 入口 | a | 空 |
| 处理 B | 入口、B | a | b |
| 离开 B | 入口 | a | 空 |
| 处理 C | 入口、C | a | c |
| 离开 C | 入口 | a | 空 |
| 处理 D | 入口、D | a，命中 | 空 |
| 退出 D 和入口 | 空 | 空 | 空 |

这里维持了一个不变量，即每一步都要成立的条件。**在普通 SSA 控制流区域中，表里同一区域的候选来自当前块已处理的前缀，或者来自支配树祖先。** 进入孩子时父作用域还在，退出孩子时恰好撤掉这条路径独有的定义。于是普通纯计算命中后无需再逐个查询支配关系。内存读取还有额外条件。

实际的 `CFGStackNode` 把递归调用的现场放进显式栈。`node` 指向支配树节点，`scope` 管理表的可见性，`processed` 防止从孩子返回时再次处理父块，`childIterator` 记住下一个孩子。父节点在压入孩子前先推进迭代器。所有孩子处理完才 `pop_back()`，随之析构作用域。源码选用 `std::deque<std::unique_ptr<CFGStackNode>>`，注释给出的是大容器特定访问方式下的历史性能经验。

### 为什么不把乘法放到入口？

对本例的普通整数乘法可以考虑计算提升（Hoisting），即把计算移到更早的公共位置。但这要找到新位置，检查所有输入在那里是否可用、提前执行是否安全。更一般的分支中甚至可能出现原先不执行、移动后开始执行的路径。这里的 CSE 只查找已有定义。

再改一下题目，B 算过 `x*y`，C 没算，D 必须算。只有从 B 进入时才冗余。部分冗余消除（PRE）可以考虑在 C 补算，B、C 分别传值给 D，D 直接用块参数。沿 B 的路径少算一次，沿 C 的路径仍算一次。这样就看到了几种方法的能力边界。

| 方法 | 为这个问题保存什么信息 |
| --- | --- |
| 局部值编号 LVN | 在块内给等价值相同编号，用输入编号组成表达式键 |
| 本文的 CSE | 直接保留支配位置上的代表操作，通过替换统一后续输入 |
| 全局值编号 GVN | 跨块推导值的等价类，可结合汇合点信息，具体能力取决于算法 |
| PRE | 区分哪些路径已有结果，研究怎样插入或移动计算再合并 |

值编号解决等价问题。即使两个定义拿到相同编号，也还得找到一个能合法使用的代表，或显式建立汇合值。

## 五、拆开 ScopedHashTable 看撤销成本

若每层建一个独立的字典，查询入口处的定义最坏要沿深度为 h 的作用域栈找 h 次。复制父字典又会反复复制共同前缀。[LLVM 的 ScopedHashTable](https://github.com/llvm/llvm-project/blob/main/llvm/include/llvm/ADT/ScopedHashTable.h) 用一张 `TopLevelMap` 和两种链同时解决查询与退出。

假设外层有 `A → a₁`，内层先插 `B → b` 再插 `A → a₂`。新绑定遮住旧绑定，称为遮蔽（Shadowing）。

```dot
digraph table {
  node [shape=box,style=rounded]
  topA [label="TopLevelMap[A]"]; topB [label="TopLevelMap[B]"]
  head [label="内层最后插入项"]
  a2 [label="A → a₂"]; a1 [label="A → a₁（外层）"]; b [label="B → b"]
  topA -> a2; topB -> b; head -> a2 [style=dashed]
  a2 -> a1 [label="NextForKey"]
  a2 -> b [label="NextInScope",style=dashed]
}
```

1. 查询 A 时，顶层表直接指向 a₂。沿 `NextForKey` 能找到相同键之前的绑定 a₁。
2. 退出内层，从最后插入项开始，恢复 A 的旧表头。顺着 `NextInScope` 走到 B，它没有旧绑定，于是从顶层表移除 B。
3. 外层再次查询 A 得到 a₁。退出时撤销的是查找记录，已经改好的 IR 不会变回去。

同键链也允许在同一层连续插入。考虑 `读 A → 写 A → 读 A → 读 A`。第二条读取必须保留，插入后遮住第一条，第三条就能使用最近的结果。若发现已有键便拒绝更新，后面每次都可能被早先那条写挡住。

在哈希分布正常、单次键处理成本有界时，查找平均 O(1)，插入平均摊销 O(1)，建立作用域 O(1)，撤销 k 项花 O(k)。每条插入记录退出时只拆一次。真正的操作还可能含很长的输入列表和嵌套区域，稍后再算总成本。

### 用伪代码理解插入和撤销

如果想把上述过程实现出来，先给每个作用域一个指向上次插入记录的 `last`，再给每个键一个最新条目 `top[key]`。只演示当前作用域插入与整层退出，省略单独移除、父作用域指针以及内存分配。

```cpp
void insert(Key key, Value val) {
  Entry *e = makeEntry(key, val);
  e->nextForKey = top.lookup(key);
  e->nextInScope = scope.last;
  scope.last = e;
  top[key] = e;
}

void popScope() {
  while (Entry *e = scope.last) {
    assert(top.lookup(e->key) == e);
    scope.last = e->nextInScope;
    if (e->nextForKey)
      top[e->key] = e->nextForKey;
    else
      top.erase(e->key);
    recycle(e);
  }
}
```

为什么退出必须按插入的逆序？假设一层内先后登记 `A₁、B₁、A₂`。撤销 A₂ 才能把表头退回 A₁。若先删除 A₁，A₂ 的同键链接还会指向一条已经释放的记录。按逆序走同层链恰好满足同键链的恢复顺序。

再看 `CSEDriver` 的两个类型别名。`ScopedMapTy` 选择结构比较器 `SimpleOperationInfo`。分配器 `AllocatorTy` 把 `RecyclingAllocator` 与 `BumpPtrAllocator` 组合起来。后者从大块空间中移动分配位置来提供小对象，前者让释放的定长条目能供后面使用。深度优先遍历反复进入兄弟子树，刚退出的记录空间就有了复用机会。这里回收的是哈希表条目，退出作用域不会销毁条目里指针指向的 IR 操作。

### 带着循环再看一次 DFS

```dot
digraph loopDom {
  node [shape=box,style=rounded]
  subgraph cluster_cfg {
    label="控制流"
    e [label="入口"]; h [label="循环头"]; b [label="循环体"]; x [label="退出"]
    e -> h; h -> b; b -> h [label="回边"]; h -> x
  }
  subgraph cluster_tree {
    label="直接支配"
    E [label="入口"]; H [label="循环头"]; B [label="循环体"]; X [label="退出"]
    E -> H; H -> {B X}
  }
}
```

在左图中，循环可能执行零次。循环体里的值不能直接给出口使用。右图循环体和出口是兄弟，回边也没有让支配树形成环。假定先访问循环体，下面把 `processed` 和子迭代器一起写出来。

| 栈顶 | 第一次处理本块？ | 下一动作 |
| --- | --- | --- |
| 入口 | 是 | 入口迭代器移到末尾，压循环头 |
| 循环头 | 是 | 迭代器指向出口，压循环体 |
| 循环体 | 是 | 无孩子，退出并撤销体内定义 |
| 循环头 | 否 | 迭代器移到末尾，压出口 |
| 出口 | 是 | 无孩子，退出 |
| 循环头 | 否 | 已无孩子，退出 |
| 入口 | 否 | 退出，栈空 |

同一个静态操作在运行时可以执行很多次，编译期访问却只需一次。若循环头的计算使用每轮变化的块参数，在同一轮内它仍能支配体内的使用。这没有把该计算提升到循环外，也没有证明它是循环不变量。

## 六、把区域、块和单条操作的判断拼起来

`simplifyRegion` 遇到空区域直接返回。只有一个块时，创建一个作用域，直接调用 `simplifyBlock`，同时把 `hasSSADominance` 传下去。该布尔值描述区域是否要求传统 SSA 支配。多块时，有这种要求才走支配树，否则当前实现跳过。**单块快速路径在跳过多块的判断之前**，这给后面的图区域实验留下了入口。

```mermaid
flowchart TD
  A["取块中下一条操作"] --> D{"已可直接删除？"}
  D -->|是| X["删除并计入 DCE"]
  D -->|否| R["先递归简化内部区域"]
  R --> T{"终结操作或直接含多块区域？"}
  T -->|是| K["保留，不作为候选"]
  T -->|否| F{"无内存效果？"}
  F -->|是| H{"查到等价候选？"}
  F -->|否| L{"符合单一 Read 检查？"}
  L -->|否| K
  L -->|是| M{"有同块候选且中间无冲突？"}
  H -->|否| I["登记当前操作"]
  M -->|否| I
  M -->|是| Y["尝试替换并检查能否删除"]
  H -->|是| Y
```

按这张图读代码，有四个顺序细节。

**先做死代码检查。** `llvm::make_early_inc_range` 让遍历器提前取得下一位置，允许循环体删除当前操作。若一个无用的纯操作包着很大的区域，直接删掉可以省下整棵子树的工作。

**再决定内部看得见什么。** 捕获指内层直接引用外层已有值。假设下面外层常量还用于返回，内层允许捕获，`scf.for` 表示结构化循环，`scf.yield` 等终结细节由语法省略。

```mlir
%one = arith.constant 1 : i32
scf.for %i = %lb to %ub step %step {
  %inner = arith.constant 1 : i32
  memref.store %inner, %buf[%i] : memref<128xi32>
}
return %one : i32
```

内部可继承外层表，把存储的数换成 `%one`。循环退出后，内部新增记录消失。若拥有区域的操作可能具备 `IsolatedFromAbove`（禁止隐式捕获外部 SSA 值），`mightHaveTrait<OpTrait::IsIsolatedFromAbove>()` 会让 Driver 使用全新的空表。给旧表再压一层仍能查到外层，无法实现隔离。独立函数就是典型例子。函数之间需要合法参数或符号联系，兄弟函数自身的作用域也彼此分开。

**最后才看操作整体。** 两个块即便都以 `cf.br ^exit` 收尾，也不能删掉其中一条跳转。`func.return` 和 `scf.yield` 同样承担结构职责。先优化内部，再判断能否整体消除，还可能使原本不同的两个单块区域变得一致。

**局部失败很常见。** `simplifyOperation` 第一次看到加法时先插表，再返回 `failure()`，表示这条没有被消掉。Pass 依然正常完成。`signalPassFailure()` 才是向管理器报告整个阶段失败的另一层机制。

### 把四个入口还原为一份可以手推的伪代码

前面的图适合判断一条操作走哪个分支。下面把三层可变状态也写出来，读者可以用它重做菱形控制流和循环两个例子。`visitTree` 是前面解释的递归版本；`table` 始终按引用传入，只有隔离边界才换表。

```cpp
void regionWalk(Region &r, Table &table) {
  if (r.empty()) return;
  bool ssa = dom.hasSSADominance(&r);
  if (r.hasOneBlock()) {
    Scope local(table);
    blockWalk(r.front(), table, ssa);
    return;
  }
  if (!ssa) return;
  visitTree(dom.getRootNode(&r), table);
}

void blockWalk(Block &bb, Table &table, bool ssa) {
  MemEffectsCache cache;
  for (auto &op : earlyIncrement(bb)) {
    if (isOpTriviallyDead(&op)) {
      eraseDeadOp(&op);
      ++numDCE;
      continue;
    }
    if (mayBeIsolated(op)) {
      Table inner;
      for (Region &r : op.getRegions()) regionWalk(r, inner);
    } else {
      for (Region &r : op.getRegions()) regionWalk(r, table);
    }
    simplifyOne(&op, table, ssa, cache);
  }
}

bool simplifyOne(Operation *op, Table &table, bool ssa,
                 MemEffectsCache &cache) {
  if (terminator(op) || ownsMultiBlockRegion(op)) return false;
  bool free = isMemoryEffectFree(op);
  if (!free) {
    if (!hasSingleEffect<MemoryEffects::Read>(op)) return false;
    if (!cache.lastScanned) cache.lastScanned = op;
  }
  if (Operation *old = table.lookup(op)) {
    if (free || (sameBlock(old, op) && !conflict(old, op, cache))) {
      replaceUsesAndDelete(table, op, old, ssa);
      return true;
    }
  }
  table.insert(op, op);
  return false;
}
```

尝试回答三个容易出错的问题。

- 若把 `Scope local` 移到 `blockWalk` 里面，函数返回就撤销了本块候选，之后的支配树孩子再也找不到入口的加法。会丢优化机会。
- 若把 `MemEffectsCache` 放进整个 Driver 并且不按块区分，下一次 `getNextNode()` 会在旧块的链表中找新块的终点。连操作顺序的比较前提都破坏了。
- 若让 `mayBeIsolated` 进入的内部区域复用外表，原本没有捕获外部值的函数可能被改出隐式捕获。即使结果数值相同，IR 结构也可能已经非法。

## 七、为什么 Load 还要检查一个看不见的输入？

`memref<128xi32>` 表示可访问 128 个 32 位整数的内存引用，`index` 是用于下标等用途的索引类型。实验三把四条读取都作为返回值，防止死代码清理干扰观察。保存为 `reads.mlir`。

```mlir
func.func @reads(%p: memref<128xi32>, %i: index, %v: i32)
    -> (i32, i32, i32, i32) {
  %a = memref.load %p[%i] : memref<128xi32>
  %b = memref.load %p[%i] : memref<128xi32>
  memref.store %v, %p[%i] : memref<128xi32>
  %c = memref.load %p[%i] : memref<128xi32>
  %d = memref.load %p[%i] : memref<128xi32>
  return %a, %b, %c, %d : i32, i32, i32, i32
}
```

运行 `mlir-opt-23 reads.mlir --cse`，实际输出的核心部分如下。

```mlir
%0 = memref.load %arg0[%arg1] : memref<128xi32>
memref.store %arg2, %arg0[%arg1] : memref<128xi32>
%1 = memref.load %arg0[%arg1] : memref<128xi32>
return %0, %0, %1, %1 : i32, i32, i32, i32
```

`%p` 和 `%i` 的定义没有变，变的是存储内容。把读取临时写成 `load(p, i, memoryState)` 就好理解了。第三项是推理时补上的状态，真实的 `memref.load` 没有这个显式操作数。

```dot
digraph state {
  node [shape=box,style=rounded]
  x [label="旧状态 p[i] = 10"]; y [label="新状态 p[i] = 20"]
  x -> y [label="store 20"]
  x -> a; x -> b; y -> c; y -> d
  a [label="a = 10"]; b [label="b → a"]; c [label="c = 20"]; d [label="d → c"]
}
```

把写挪到某个分支，入口先读，汇合后再读。入口支配汇合点，但左右路径携带的内存状态可能不同。此实现要求 `existing->getBlock() == op->getBlock()`。即使跨块只有一条直路且没有写，它也不在这里尝试复用。更精细的做法可以参考 [MemorySSA](https://llvm.org/docs/MemorySSA.html)，它给可能影响内存的定义、使用与汇合建立专门关系。

### 加练：剥掉所有写，单独测试跨块限制

写入分支的例子解释了为什么跨块需要额外证明，却没有证明当前实现到底在哪一层停下来。下面把所有写和条件都去掉，只留一条无条件跳转，另放一对整数加法作为对照。保存为 `cross.mlir`。

```mlir
func.func @cross(%p: memref<8xi32>, %i: index, %x: i32)
    -> (i32, i32, i32, i32) {
  %a = memref.load %p[%i] : memref<8xi32>
  %u = arith.addi %x, %x : i32
  cf.br ^next
^next:
  %b = memref.load %p[%i] : memref<8xi32>
  %v = arith.addi %x, %x : i32
  return %a, %b, %u, %v : i32, i32, i32, i32
}
```

```bash
mlir-opt-23 cross.mlir --cse
```

实测返回 `%0, %2, %1, %1`。两个不同编号的读都留下，`%u` 和 `%v` 已经合并。如果原因是退出入口块时清空了所有候选，那么第二组加法也不可能成功。这个对照实验把问题定位到读操作的同块限制。

再把无条件跳转换成下面的图，设入口读取为 10。

```dot
digraph loadpaths {
  node [shape=box,style=rounded]
  entry [label="读 a = 10"]
  left [label="写 p[i] = 20"]; right [label="不写"]
  dst [label="再读 b"]
  entry -> left [label="真"]; entry -> right [label="假"]
  left -> dst [label="b = 20"]; right -> dst [label="b = 10"]
}
```

沿两条边走到汇合点时，a 一定有定义，b 却有两种可能值。支配分析对“a 在这里能不能用”给出肯定答案。要用 a 代替 b，还欠“沿所有路径内存状态是否一致”的证明。

### 副作用接口告诉 CSE 什么？

副作用是操作对返回值之外的状态或可观察行为的影响。MLIR 用 `MemoryEffectOpInterface` 描述资源访问，连依赖现有状态的读取也纳入这个模型。常见类别有 `Read` 读、`Write` 写、`Allocate` 分配和 `Free` 释放。已知效果集合为空与拿不到效果信息是两种情况。

- `isMemoryEffectFree` 通过，走普通结构查找。能在原位置复用，不能据此推断可以无条件提前执行，例如还可能遇到非法输入。参见 [MLIR 副作用与推测执行](https://mlir.llvm.org/docs/Rationale/SideEffectsAndSpeculation/)。
- 否则必须通过 `hasSingleEffect<MemoryEffects::Read>`。存储、既读又写的原子更新和两个需要独立身份的内存分配，都不能按这条规则合并。
- 两条读取在同块且结构等价时，才问 `hasOtherSideEffectingOpInBetween`。它返回真意味着存在潜在冲突，调用处有一个逻辑取反。

相邻的两条读取直接返回无中间冲突。若中间是 `scf.if`，条件成立时内部可能执行写入，不能只看外壳。`getEffectsRecursively` 按接口与递归效果声明收集信息。取不到完整信息时按冲突处理；拿到集合时，此函数具体筛选 `Write`，逐一与读取效果比较。不能把这个局部筛选推广成任意资源释放或同步都可以跨越的通用规则。

可以在实验三的 `%a` 和 `%b` 之间插入下面这段，再运行同一条命令。

```mlir
%test = arith.cmpi eq, %a, %v : i32
scf.if %test {
  memref.store %v, %p[%i] : memref<128xi32>
}
```

实测四条读取保留了三条。这里故意用了相等比较 `eq`。在普通单线程内存的假设下，进入分支意味着准备写回的恰好是刚才读到的数。人可以据此推导内容没变，当前冲突检测只知道嵌套区域可能写这个资源，所以保留了 `%b`。最后两条相邻读取仍能合并。

## 八、Addressable Resource 到底能不能被指针碰到？

先把一次访问拆成三个问题。Effect 表示动作，Resource 表示动作涉及的状态类别，Effect Instance 是某次具体效果的描述，其中可以再带一个 Value 来限定对象。

| 操作 | `getEffect()` | `getResource()` | `getValue()` |
| --- | --- | --- | --- |
| `%r = memref.load %A[%i]` | Read | DefaultResource | `%A` |
| `memref.store %data, %A[%i]` | Write | DefaultResource | `%A` |
| 假想的 `runtime.set_device %id` | Write | DeviceState | 空 |
| 假想的 `%id = runtime.get_device` | Read | DeviceState | 空 |

第一行的 `%r` 是读出来的数据，第二行的 `%data` 是准备写入的数据。两行的效果对象都是 `%A`。`%i` 参与操作的结构比较，但拿到 `%A` 本身还没有算出元素地址。同理，设置设备的 `%id` 是准备写进去的编号，不能因为它是操作数就把它当成状态的存放位置。

### 两个指针不相等，为什么还会冲突？

```cpp
int buffer[4] = {10, 20, 30, 40};
int *p = buffer;
int *q = buffer + 1;
int a = p[1];
q[0] = 99;
int b = p[1];
```

`a=20`，`b=99`。两个不同表达式访问重叠的存储位置，叫别名（Alias）。判断两个具体访问会不会重叠是别名分析（Alias Analysis）的任务。这里的 CSE 没有对任意两个指针做这种证明，两个不同的 SSA 名字也不会替你证明地址互斥。

[Resource 接口](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/Interfaces/SideEffectInterfaces.h) 的 `isAddressable()` 默认返回真，表示资源上的效果**可能和基于指针的内存访问发生别名**。即使一个写没有提供具体 Value，所涉及的资源仍然可以是可寻址的。返回假则是一项很强的保证，任何这种基于 Value 的内存访问都碰不到它。该接口还禁止给不可寻址资源的效果绑定具体 Value。

假设运行时用一个内部变量保存当前设备编号。这个变量在最终机器上有地址，但在当前 IR 层，若程序绝无可能拿普通指针读写它，便可以把它建模成不可寻址的抽象状态。若运行时把地址交给用户代码，这项保证就要重新审查。上游的真实例子是 [OpenACC 的 CurrentDeviceIdResource](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/Dialect/OpenACC/OpenACC.h)，它覆盖了 `isAddressable()` 并返回假。

### 对着资源树读三条排除规则

```dot
digraph resources {
  node [shape=box,style=rounded]
  d [label="DefaultResource\n可寻址，覆盖下属资源"]
  a [label="示意：存储 A\n可寻址"]; b [label="示意：存储 B\n可寻址"]
  s [label="示意：DeviceState\n不可寻址"]
  d -> {a b s}
}
```

资源的父子关系由 `getParent()` 给出。相等或一方是另一方祖先时可能重叠。两者互不为祖先且不相等时，`isDisjointFrom` 判定不相交。将 A、B 设计成兄弟资源，本身就在对编译器承诺它们互斥，必须先从方言语义上证明这件事。图中的 A、B 并非两块随手命名的 MemRef。

对一个读效果 r 与一个写效果 w，把源码改写成下面的判断。返回假只排除这一对。

```cpp
bool mayConflict(Effect r, Effect w) {
  auto *R = r.getResource();
  auto *W = w.getResource();
  if (W->isDisjointFrom(R)) return false;
  if (r.getValue() && !W->isAddressable()) return false;
  if (w.getValue() && !R->isAddressable()) return false;
  return true;
}
```

| 前后两次读取 | 中间写入 | 可以排除这一对吗 |
| --- | --- | --- |
| 资源 A | 资源 B | 可以，第一条，兄弟资源 |
| Default，关联 `%A` | DeviceState | 可以，第二条，指针读碰不到设备状态 |
| DeviceState | Default，关联 `%B` | 可以，第三条，指针写碰不到设备状态 |
| DeviceState | Default，未关联 Value | 不能，根资源范围可能覆盖设备状态 |
| DeviceState | DeviceState | 不能，设备编号可能变了 |
| Default，关联 `%A` | Default，关联 `%B` | 不能，尚未排除别名 |

把第三行和第四行并排看就明白为什么必须检查 `getValue()`。两行的可寻址标志完全相同。第三行把写限定到了具体的内存对象，第四行只知道根资源上有写，范围宽到可能包含设备切换。若只比较两个布尔值是否不同，会把第四行也放过去。

还有两个前提。首先，假想的切换设备操作只修改设备编号，不能顺便改变 `%A` 的解释方式或内容。其次，操作可能有多项效果，只要还有一对冲突就要停。完全无法取得效果集合的操作，比“已知写 Default 但没有 Value”还少一层信息，进入逐对比较前就会被拦下。

### 加练：做一组只改一个声明的资源实验

上游回归测试提供了一个专用方言 `test`。下面使用它的 `test.side_effect_op` 来声明假想设备状态的访问。这样可以直接改变效果描述，不必先实现一套运行时。以下两份输入在本地 `mlir-opt-23` 上都能运行。自己的构建若没有注册测试方言，需要使用带测试支持的工具。单纯允许未注册方言无法安装它的副作用接口。

先保存 `resources.mlir`，测试具体内存读能否跨过抽象状态写。

```mlir
func.func @probe(%p: memref<8xi32>, %i: index) -> (i32, i32) {
  %a = memref.load %p[%i] : memref<8xi32>
  %t = "test.side_effect_op"() {effects = [
    {effect = "write", test_nonaddressable_resource}
  ]} : () -> i32
  %b = memref.load %p[%i] : memref<8xi32>
  return %a, %b : i32, i32
}
```

```bash
mlir-opt-23 resources.mlir --cse
sed 's/, test_nonaddressable_resource//' resources.mlir | mlir-opt-23 --cse
```

第一条命令保留一条读和中间的写，返回 `%0, %0`。第二条只改写入的资源声明，让它退回未指定具体 Value 的默认资源写，输出有两条读，返回 `%0, %2`。这里的 `%t` 自己没有用途，写操作仍然留下，也验证了零使用不能直接触发删除。

反过来，让两次读取针对设备状态，中间写普通内存。保存 `state.mlir`。

```mlir
func.func @state(%p: memref<8xi32>, %i: index, %v: i32) -> (i32, i32) {
  %a = "test.side_effect_op"() {effects = [
    {effect = "read", test_nonaddressable_resource}
  ]} : () -> i32
  memref.store %v, %p[%i] : memref<8xi32>
  %b = "test.side_effect_op"() {effects = [
    {effect = "read", test_nonaddressable_resource}
  ]} : () -> i32
  return %a, %b : i32, i32
}
```

运行 `mlir-opt-23 state.mlir --cse`，实测两次读设备状态合成一次。读操作虽然产生了 SSA 结果 `%a`，它的效果却没有关联具体地址 Value。中间的 `memref.store` 明确绑定 `%p`，所以能使用第三条排除规则。

把中间一行替换为下面这条，再运行同一命令。

```mlir
%t = "test.side_effect_op"() {effects = [{effect = "write"}]} : () -> i32
```

这次返回 `%0, %2`。下面按源码把最后两次运行的判断逐项展开，真表示这一条足以排除冲突。

| 比较项 | 中间是 memref.store | 中间是不带对象的默认写 |
| --- | --- | --- |
| 资源互不为祖先 | 假 | 假 |
| 读有效果对象且写资源不可寻址 | 假 | 假 |
| 写有效果对象且读资源不可寻址 | 真 | 假 |
| 该写仍可能冲突 | 假 | 真 |

若把 `getValue()` 理解成“操作有没有输入或输出”，最后这两次运行就没法解释。`%t` 是写操作的结果，提供一个返回值不会自动缩小写的作用范围。

### 把设备实例和资源类别分开建模

假设当前设备号保存在运行时内部，两个操作分别读取和设置它。资源定义的核心可以简写为下面这样，省略命名空间和注册过程。

```cpp
struct DeviceState : SideEffects::Resource::Base<DeviceState> {
  llvm::StringRef getName() const override { return "DeviceState"; }
  bool isAddressable() const override { return false; }
};
```

`get_device` 可以产生一个整数，`set_device` 可以读入一个整数，但各自报告的效果都是针对整个 DeviceState。输入数据是 1 还是 2 不能让它们自动变成两个互不相交的资源，因为两次设置覆盖的是同一个“当前设备号”。

再考虑每个设备有自己的显存。切换设备号本身与显存写可能互不影响，但如果某个读操作用“当前设备号 + 相对地址”解释输入，切换设备就会改变它读到的位置。此时只给它标记对地址的读取会遗漏隐式依赖。可以把设备选择变为显式输入，或另外声明读取设备状态的效果，并重新检查通用优化的适用范围。

```mermaid
flowchart TD
  X["两个访问能否指向同一状态？"] --> R{"资源层级能证明互斥？"}
  R -->|能| Z["这一对不冲突"]
  R -->|不能| V{"一侧有具体效果对象，另一侧不可寻址？"}
  V -->|是| Z
  V -->|否| C["本文的 CSE 保留潜在冲突"]
  C -.更强的专用优化可继续.-> A["分析具体对象、偏移与访问范围"]
```

这三层问题要用不同的证据。资源树表达稳定的状态分类，可寻址性说明某一类访问是否根本触及不到它，地址分析才讨论区间交集。把每个运行时数组的每一小段地址都做成独立资源，既难以表达动态下标，也很难保证重叠视图仍然遵守资源树的互斥承诺。

## 九、手算 MemEffectsCache 的两种进度

若每次看到新的读取都从第一条读重新扫，间隔越来越长时，前面的指令会被反复访问。尤其是重复读取一直成功合并，代表操作就一直留在原处。`simplifyBlock` 为每个块建一个只在本次遍历有效的缓存。

```cpp
struct MemEffectsCache {
  SmallVector<Operation *> writes;
  DenseMap<Operation *, unsigned> nextWrite;
  Operation *lastScanned = nullptr;
};
```

`writes` 是按块内顺序记录可能写入或效果未知的操作指针数组。`nextWrite` 为每个起始读记录下一次要检查的数组下标。`lastScanned` 指向已经为共享数组扫描到的操作。前两者的“下一个”按数组下标计，最后一个沿块内操作链表走。里面没有缓存任何程序运行时读到的数。

### 先处理已有索引，再扩展它

把之前保留的读取叫 `fromOp`，正在尝试消掉的读取叫 `toOp`。需要判断开区间 `(fromOp, toOp)` 中是否有冲突。源码按下列顺序进行。

1. 相邻时直接返回无冲突。否则取起始读的效果。
2. 对已有 `writes` 用 `upper_bound` 二分查找第一条严格位于 `fromOp` 之后的候选，比较顺序用 `isBeforeInBlock`。与 `nextWrite[fromOp]` 取较大值。前者跳过早于起始读的写，后者跳过本次起始读已经检查过的写。
3. 从这个下标向后检查缓存中的操作。发现冲突立刻返回真。索引只存指针，检查时仍可能再次递归获取效果。
4. 若已有部分全部通过，从 `lastScanned` 的后继扩展共享索引。已知没有写的操作只推进扫描位置。遇到写或未知效果就追加记录，仅当它位于起始读之后才拿来判断本次冲突。无冲突时把本次游标推进到数组末尾。

为什么第四步还有一次先后判断？共享扫描位置可能落在本次 `fromOp` **之前**。中间那些较早的写对这次查询无关，却可能是另一个更早起始读所需要的记录。

### 两次重叠查询不能共享一个布尔结论

假设 A、B 是已经证明不相交的资源，每个读都有用途。`A₁` 和 `A₂` 表示同一读取表达式的两次出现。

```text
A₁  B₁  写B  A₂  B₂  写C  A₃
```

C 也与 A 不相交。下表跟踪源码的提前返回，数组从 0 编号。

| 当前查询 | 扫描和比较 | 查询结束时的缓存与结果 |
| --- | --- | --- |
| 首次遇到 A₁ | 初始化 `lastScanned=A₁` | `writes=[]` |
| A₁ → A₂ | 扫过 B₁、写B。写B 对 A 安全 | `writes=[写B]`，A₁ 游标为 1，扫描停在写B，删 A₂ |
| B₁ → B₂ | 从索引 0 检查写B，立即冲突 | 扫描位置未动，B₂ 留下并遮住 B₁ |
| A₁ → A₃ | 游标 1 跳过写B，从写B 的后继 B₂ 扫到写C | `writes=[写B,写C]`，A₁ 游标为 2，删 A₃ |

换一组 `A₁ 写B C₁ 写D A₂ C₂`。假设 A 的查询已建立 `[写B,写D]`。C₁ 的游标刚创建，初值 0，但 `upper_bound` 给出 1。于是只看写D。把写B换成写C，仍然不能让 C₁ **之前**的写阻止 C₁ 与 C₂ 合并。

### 手推源码中的两个循环和三个提前返回点

下面把 `canConflict` 看作上一节的资源比较，加上“效果未知就冲突”的分支。`effectsOf` 代表递归查询，`containsWrite` 只检查是否至少有一项写。伪代码里的 `cursor` 是引用，改变它会改到缓存本体。

```cpp
if (from->getNextNode() == to) return false;
auto first = indexOfFirstWriteAfter(from);
unsigned &cursor = cache.nextWrite[from];
cursor = std::max(cursor, first);

// 这里只访问已经建立的稀疏索引
while (cursor < cache.writes.size()) {
  Operation *candidate = cache.writes[cursor];
  if (canConflict(effectsOf(candidate))) return true;
  ++cursor;
}

// 这里才沿块的原始操作链前进
for (auto *it = cache.lastScanned->getNextNode();
     it != to; it = it->getNextNode()) {
  cache.lastScanned = it;
  auto effects = effectsOf(it);
  if (effects && !containsWrite(*effects)) continue;
  cache.writes.push_back(it);
  if (from->isBeforeInBlock(it) && canConflict(effects))
    return true;
  cursor = cache.writes.size();
}
return false;
```

相邻时不需要创建这个起始读的游标。命中已有冲突时，`cursor` 也没有递增。新发现冲突时，指针已经追加，`lastScanned` 已经移动，最后更新游标的语句却还没执行。若把三种返回都概括为“已扫描到终点”，下一次手推就会对不上。

下面用一个初始状态比前例更刁钻的序列。A 与 C 是互不相交的抽象资源，每条读都存活。`Wc` 表示写 C，`Wa` 表示写 A。

```text
位置     1    2    3    4    5    6    7
操作     A₁   Wc   C₁   Wa   C₂   A₂   A₃
```

| 步骤 | 本轮检查 | 共享位置 | 索引与结论 |
| --- | --- | --- | --- |
| 到 C₂ | 首个读 A₁ 初始化过扫描位置，C₁ 的查询先遇到 Wc | Wc | Wc 位于 C₁ 之前，存入数组但不阻断 |
| 继续 | 扫到 C₁，它没有写 | C₁ | 数组仍为 `[Wc]` |
| 继续 | 遇到 Wa，在 C₁ 之后但与 C 不相交 | Wa | `[Wc,Wa]`，C₁ 游标为 2，C₂ 可删 |
| 到 A₂ | 在已有数组中，Wc 不冲突，Wa 冲突 | Wa | A₁ 游标停在 1，保留 A₂，表中同键代表更新 |
| 到 A₃ | A₂ 和 A₃ 相邻 | Wa | 立即复用 A₂，扫描位置不动 |

仔细看最后一行，`lastScanned` 甚至还在新代表 A₂ **之前**。如果 A₂ 和 A₃ 中间再插入一条有用的整数加法，查询就不再相邻。`upper_bound` 跳过旧数组的两项，后半段沿 Wa 后继走过已经保留下来的 A₂ 和加法。这就是为什么共享扫描指针不能当成每个读自己的起点。

### 为什么共享 writes 仍可能花很多时间？

设有 100 个不同起始读，随后是 100 条已建模为与所有读互斥的写，最后再次按原顺序读取这 100 项。假设它们都能通过结构比较。第一条查询会建立共享写索引，另外 99 条无需重新从原始指令流中筛选写，但仍要根据自己的读资源验证这些写。只算读写配对就可能有 10,000 次检查。

若中间区域很大，递归收集效果本身也可能昂贵。`writes` 保存的是操作指针，取得指针与取得完整效果集合之间还隔着一次查询。这也是源码提到可以进一步缓存递归效果的原因。若要真的缓存效果集合，还得解释内部操作被改写后怎样使旧结果失效。

### 为什么不把 toOp 记到 lastScanned？

下面故意去掉所有写，只看对象何时还活着。设加、乘、减的结果各有其他用途，操作顺序是 `读1、Add、Mul、读2、Sub、读3`。第一次查询扩展索引的循环骨架如下。

```cpp
for (Operation *op = cache.lastScanned->getNextNode();
     op != toOp; op = op->getNextNode()) {
  cache.lastScanned = op;
  // 获取效果，必要时登记并检查冲突
}
```

```dot
digraph scan {
  rankdir=TB
  node [shape=box,style=rounded]
  subgraph cluster_before {
    label="检查读 2 时"
    {rank=same; a [label="Mul"]; b [label="读 2",style=dashed]; c [label="Sub"]; a -> b -> c}
    p [label="lastScanned"]; p -> a
  }
  subgraph cluster_after {
    label="读 2 被删除后"
    {rank=same; x [label="Mul"]; z [label="Sub"]; x -> z [label="下一次从这里继续"]}
    q [label="lastScanned"]; q -> x
  }
  b -> q [style=invis]
}
```

| 时刻 | 循环变量 | `lastScanned` | 下一步 |
| --- | --- | --- | --- |
| 登记首个合格读 | 尚未进入 | 读1 | 等待查询 |
| 检查读2 | Add | Add | 向后走 |
| 继续 | Mul | Mul | 取得读2 |
| 判断循环条件 | 读2 | Mul | 条件为假，不进入循环体 |
| 替换读2并删除 | 已退出 | Mul | 链表把 Mul 接到 Sub |
| 检查读3 | Sub | Sub | 到读3 停止 |

假如退出时额外写一句 `cache.lastScanned = toOp`，读2 随后被销毁。普通 C++ 裸指针不会自动转向 Sub，也不会自动清零。下一次调用 `lastScanned->getNextNode()` 就会访问已释放对象，称为释放后使用（Use-After-Free），行为未定义。

为什么敢保留 Mul？这一趟块遍历只向前走，Mul 已经完成简化，本轮不回头删除它。即使后续 Pass 删除 Mul，块内缓存也早已销毁。若改成随时回头清理生产者的算法，就需要给缓存补上删除通知或其他失效机制。

因此“持久”只指跨本块的多次查询。当前读能作为临时终点，若它幸存，未来也能进入已处理的前缀。遇到相邻读或冲突提前返回时，扫描位置还可能落得更靠前。真正要维持的条件是**共享扫描进度不越过已完成简化的边界**。

### 如果要给缓存增加“回头删除”，要改哪里？

现在假设把 CSE 和递归死代码清理拼在一起。删除读2 后立即回溯，假如顺带删掉了先前充当扫描位置的某条计算，原来的寿命证明就不再适用。至少要审查三类指针。

| 保存点 | 改动可能造成的问题 | 一种处理方向 |
| --- | --- | --- |
| `lastScanned` | 下一次找后继时对象已销毁 | 删除前改指向仍在链中的前驱，或重置扫描状态 |
| `writes` | 候选已失效，或新插入的写没被收录 | 使受影响区间失效，重建顺序索引 |
| `nextWrite` | 起始读已删除，或数组移位后下标不再对应 | 移除该起点，必要时重置受影响的游标 |

仅把指针赋成空值还不够。若共享数组删了第 0 项而游标仍为 1，原来的第 1 项移到 0，就可能被漏掉。最简单的正确方案往往是丢掉整份块缓存，从仍然有效的读重新建立。当前算法靠单向遍历把这笔维护工作省掉了。

## 十、Graph Region 长什么样？直接跑一次部分替换

[MLIR 语言参考](https://mlir.llvm.org/docs/LangRef/#regions) 给出两种区域语义。两者都使用 `Region → Block → Operation` 的容器结构。区别在于拥有区域的操作如何解释其中的顺序和依赖。

| 特征 | SSACFG 控制流区域 | Graph 图区域 |
| --- | --- | --- |
| 非空时的块数 | 一个或多个 | 当前限单块 |
| 同块定义和使用 | 定义在使用之前 | 允许前向引用，仍然单一定义 |
| 文本顺序 | 表达程序顺序 | 本身不规定节点执行顺序 |
| 典型例子 | `func.func` 的函数体 | `builtin.module` 的主体 |

`RegionKindInterface` 用区域编号回答 `getRegionKind` 和 `hasSSADominance`。`HasOnlyGraphRegion` 表示所拥有的区域都采用图语义。一个模块可以把两个函数装在图区域里，而每个函数内部又是普通控制流。两个函数的排列不规定先调用谁。可对照 [Builtin ModuleOp](https://mlir.llvm.org/docs/Dialects/Builtin/#moduleop) 和 [区域接口](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/RegionKindInterface.h)。

### 先让验证器拒绝一次前向引用

保存下面的 `reverse.mlir`，直接执行 `mlir-opt-23 reverse.mlir`，甚至不需要加 CSE。验证器（Verifier）负责检查 IR 有没有违反结构和操作约束。

```mlir
func.func @reverse(%x: i32, %y: i32) -> i32 {
  %r = arith.muli %s, %x : i32
  %s = arith.addi %x, %y : i32
  return %r : i32
}
```

本地诊断的第一行是 `reverse.mlir:2:8: error: operand #0 does not dominate this use`。编号 0 指乘法的第一个输入槽。把加法移到乘法之前，定义先于使用，程序就能正常通过。打印编号能换，数据依赖不能靠改名修复。

若换成下面这个假想的数据流容器，拥有区域的 `my.graph` 声明其语义是图。输入节点用不同端口区分。

```text
my.graph {
  %x = input port 0
  %y = input port 1
  %r = mul %s, %x
  %s = add %x, %y
  output %r
}
```

```dot
digraph circuit {
  node [shape=box,style=rounded]
  x [label="端口 0 = 3"]; y [label="端口 1 = 5"]
  s [label="加法：8"]; r [label="乘法：24"]; o [label="输出：24"]
  x -> s; y -> s; x -> r; s -> r; r -> o
}
```

试把图中每条边写成一对“来源、目的输入槽”，再交换两条文本定义。边集合完全没变。上图是无环图，可以排出每个来源都在使用前面的拓扑顺序，但区域没有要求文本必须已经按这个顺序存放。一个普通函数也能承载按拓扑序排好的神经网络。是否需要 Graph，要看顺序、捕获和环的语义。

真实的硬件例子可参考基于 MLIR 的 [CIRCT HW 方言](https://circt.llvm.org/docs/Dialects/HW/) 和 [Comb 方言](https://circt.llvm.org/docs/Dialects/Comb/)。下面是组合电路的写法示意，未用 `circt-opt` 实测。

```mlir
hw.module @compute(in %a: i32, in %b: i32, out result: i32) {
  %sum = comb.add %a, %b : i32
  %product = comb.mul %sum, %a : i32
  hw.output %product : i32
}
```

在硬件描述语言 Verilog 里可以把同样的连线写成连续赋值。这里先写输出，再写中间连线。

```verilog
module compute(input [31:0] a, b, output [31:0] result);
  wire [31:0] sum;
  assign result = sum * a;
  assign sum = a + b;
endmodule
```

信号变化沿连线传播，文本次序并没有指定要让一个处理器先跑乘法指令。组合电路能否满足时序、是否需要在中间插入寄存器，是后续实现问题。

### 实验四：把乘法写在输入定义之前

保存为 `graph.mlir`。这里借用真实的 `module`，只把输出端 `demo.output` 写成未注册的操作，用它保留需要观察的值。特别注意输出含有 `%a`，否则它可能先被 DCE 删除。

```mlir
module {
  %x = arith.constant 3 : i32
  %y = arith.constant 5 : i32
  %a = arith.addi %x, %y : i32
  %c = arith.muli %b, %x : i32
  %b = arith.addi %x, %y : i32
  %d = arith.subi %b, %y : i32
  "demo.output"(%a, %c, %d) : (i32, i32, i32) -> ()
}
```

```bash
mlir-opt-23 graph.mlir --allow-unregistered-dialect --cse
```

允许未注册方言是为了接受 `demo.output`。允许前向引用来自 `module` 的区域语义。把算术移入普通函数体并以合法返回收尾，`%c` 提前读 `%b` 就会违反支配约束。

```dot
digraph graphcase {
  node [shape=box,style=rounded]
  a [label="① a = x + y"]; c [label="② c = b × x"]; b [label="③ b = x + y"]; d [label="④ d = b − y"]
  out [label="输出 a、c、d"]
  b -> c [label="保留"]; b -> d [label="替换前",style=dashed]
  a -> d [label="替换后",penwidth=2]
  a -> out; c -> out; d -> out
}
```

图上数字是文本访问次序，箭头是数据边。取 `x=3, y=5`，两个加法都得到 8，乘法得到 24，减法得到 3。实测输出如下。

```mlir
module {
  %c3_i32 = arith.constant 3 : i32
  %c5_i32 = arith.constant 5 : i32
  %0 = arith.addi %c3_i32, %c5_i32 : i32
  %1 = arith.muli %2, %c3_i32 : i32
  %2 = arith.addi %c3_i32, %c5_i32 : i32
  %3 = arith.subi %0, %c5_i32 : i32
  "demo.output"(%0, %1, %3) : (i32, i32, i32) -> ()
}
```

`%0` 对应 a，`%2` 对应 b。乘法仍读 `%2`，减法却已读 `%0`。沿源码走一次。

1. a 以 `Add(x,y)` 入表。
2. c 以 `Mul(b,x)` 入表。即使 b 的定义写在后面，输入边已经连好。
3. b 命中 a。若此时把 c 也改掉，表中同一个 `Operation *` 所代表的键变成 `Mul(a,x)`。它可能仍在旧的哈希桶里，后续查找和退出作用域都可能出问题。
4. d 尚未入表，可以改。b 仍被 c 使用，所以保留。

`replaceUsesAndDelete` 对无 SSA 支配的区域调用 `replaceUsesWithIf`。传入的谓词虽然取名 `wasVisited`，实际表达式是 `!knownValues.count(operand.getOwner())`。`getOwner()` 取拥有这个输入槽的消费者，取反后才允许替换。表按结构查找，等价的另一个对象也可能命中，不能把它当作精确的已访问指针集合。

只有 `op->use_empty()` 才会执行删除。`numCSE` 在选择分支之前就递增，`changed` 又来自两个计数的逻辑或，所以计数不能一律解释成物理删除条数。若要更激进地替换，就得处理移除旧键、修改用户、重新索引等额外工作。

### 用两列哈希桶追踪为什么不能直接改 c

假设 `Mul(b,x)` 被分配进桶 3，`Mul(a,x)` 对应桶 7。桶是哈希表按键查找时定位的存储位置，这两个数字只是示意。

```dot
digraph mutable {
  node [shape=box,style=rounded]
  subgraph cluster_before {
    label="入表时"
    old [label="桶 3"]; u [label="c = Mul(b,x)"]
    old -> u [label="查找与存储一致"]
  }
  subgraph cluster_after {
    label="假设绕过保护直接重接"
    three [label="桶 3"]; seven [label="桶 7"]
    v [label="同一 c = Mul(a,x)"]
    three -> v [label="实际记录"]
    seven -> v [style=dashed,label="重新算键时的查找方向"]
  }
}
```

`OpOperand` 的拥有者是消费者，所以对 b 的两个 Use，`operand.getOwner()` 分别给出乘法和减法。下面按真实条件的正反方向填写。

| b 的使用槽 | `knownValues.count(owner)` | 取反后允许替换 | 最后输入 |
| --- | --- | --- | --- |
| c 的第 0 项 | 非零 | 否 | b |
| d 的第 0 项 | 零 | 是 | a |

如果把 `%c` 移到 `%b` 后面，处理 b 时乘法和减法都尚未入表，两个槽就都可以改。反过来，如果输出中不再保留 a，a 可能在最开始被死代码检查移除，b 到达时根本没有代表。这两种改法改变的是不同环节，一个影响用户是否已登记，另一个影响候选能否活到查找时。

对于多结果操作，还要把旧结果和保留操作的结果按位置逐对处理。只要有一个旧结果还有一个未改动的输入槽，整个旧操作就没有达到 `use_empty()`。能选择性地替换第一个结果，并不等于可以连带销毁第二个结果。

### 图上的环和程序里的循环

```dot
digraph feedback {
  node [shape=box,style=rounded]
  subgraph cluster_loop {
    label="控制流回边"
    e [label="入口"]; l [label="循环块参数 i"]; t [label="退出"]
    e -> l [label="0"]; l -> l [label="传入 next"]; l -> t
  }
  subgraph cluster_reg {
    label="硬件反馈"
    r [label="寄存器，初值 0"]; a [label="加 1"]
    r -> a [label="本拍 Q"]; a -> r [label="下拍输入"]
  }
}
```

普通循环可以用 `cf.br ^loop(%zero : i32)` 进入 `^loop(%i: i32)`，计算 `%next` 后再通过回边传入它。每轮块参数有明确来源。图区域可以直接把两个节点的结果连成环。以下是假想硬件方言。

```text
my.graph {
  %next = add %q, 1
  %q = register %next, %clock {init = 0}
}
```

寄存器在时钟边沿才更新。第 0 拍 Q 为 0，加法器输出 1；第 1 拍 Q 为 1，输出 2。去掉这个延迟就失去了上述解释。能写出环并不保证有初始值、能执行或不会死锁。沿 `getDefiningOp()` 递归遍历时要记录已访问节点，块参数还可能没有定义操作。

一个没有外部使用、没有必须保留行为的纯计算环也说明了零使用清理的局限。A 用 B，B 用 A，双方使用数都是 1。要判断整个环是否可删，可以从必须保留的输出与行为出发反向标记活跃定义，再按方言规则处理未标记的部分。

### 用能跑的循环对照硬件反馈

保存 `loop.mlir`，运行 `mlir-opt-23 loop.mlir --cse`。这个例子用控制流表达从 0 一直数到 n 的过程。

```mlir
func.func @count(%n: i32) -> i32 {
  %zero = arith.constant 0 : i32
  %one = arith.constant 1 : i32
  cf.br ^head(%zero : i32)
^head(%i: i32):
  %more = arith.cmpi slt, %i, %n : i32
  cf.cond_br %more, ^body, ^exit(%i : i32)
^body:
  %next = arith.addi %i, %one : i32
  cf.br ^head(%next : i32)
^exit(%answer: i32):
  return %answer : i32
}
```

取 n 为 3，逐轮观察块参数的来源。这里计算的是运行时经过不同边时的取值，静态文本始终只有一条 `%next` 定义。

| 进入 head 的边 | i | i 小于 n | 去向 |
| --- | ---: | --- | --- |
| 入口 | 0 | 真 | body 算出 1 |
| 第一次回边 | 1 | 真 | body 算出 2 |
| 第二次回边 | 2 | 真 | body 算出 3 |
| 第三次回边 | 3 | 假 | exit 收到 3 |

取 n 为 0，第一次判断就退出，`%next` 根本没有执行。于是不能在出口直接返回 `%next`。寄存器反馈例子则由时钟和初始状态解释每一拍的数值。它没有天然的退出边，什么时候停止观察要由外部条件给出。

### 怎么沿着图找所有上游定义？

对区域本身做 `for (Block &bb : region)` 再遍历 `Operation &op`，得到的是存储次序。若想从输出反查相关节点，要沿输入找定义。下面是一个只跟踪同一区域内直接 SSA 边的工作列表版本。

```cpp
llvm::SmallVector<Operation *> todo{output};
llvm::DenseSet<Operation *> seen;
while (!todo.empty()) {
  Operation *op = todo.pop_back_val();
  if (!seen.insert(op).second) continue;
  for (Value v : op->getOperands()) {
    Operation *def = v.getDefiningOp();
    if (def && def->getParentRegion() == output->getParentRegion())
      todo.push_back(def);
  }
}
```

`seen.insert` 返回的布尔量表示这次是否首次插入。第一次看到寄存器，把加法压栈；第一次看到加法，又把寄存器压栈；再次取出寄存器时就停。没有这个集合就可能无限展开。要顺向找消费者，可以遍历 `v.getUsers()`。若想保留同一消费者不同输入槽的差别，则遍历 `v.getUses()`。

这段代码没有跨块参数跟踪分支传值，没有追踪通过符号引用的调用，也没有自动处理状态效果。把它直接当作完整活跃性分析，会漏掉没有显式数据输出但必须执行的写入和同步。

## 十一、使用数归零，为什么还要显式 eraseOp？

回到第一节的平方函数。在有 SSA 支配的分支中，`replaceUsesAndDelete` 的核心动作可以按下面三行读。

```cpp
rewriter.replaceAllOpUsesWith(op, existing->getResults());
// 此时所有结果都已按位置重接，旧操作还在块中
eraseDeadOp(op);
```

还有一条调试信息处理规则。若保留下来的操作位置是 `UnknownLoc`，准备删除的操作却有明确位置，例如 `loc("kernel.py":20:5)`，就把这个位置给前者。比较时忽略位置，删除时仍能保留有用的来源。读源码遇到注释提及稍后删除时，跟到 `eraseDeadOp` 的实际调用就能确认这里的时机。

### 使用链和对象所有权是两组关系

```dot
digraph owner {
  node [shape=box,style=rounded]
  f [label="函数操作"]; r [label="Region"]; b [label="Block"]
  a [label="Add"]; m [label="Mul"]; t [label="Return"]
  f -> r -> b; b -> {a m t}
  {rank=same; a; m; t}
  a -> m [style=dashed,label="结果被用"]; m -> t [style=dashed,label="结果被用"]
}
```

实线表示结构所有权。插入块中的操作由块内列表管理。虚线表示值的用途。MLIR 给值维护使用链表（Use List），每一项指向具体的 `OpOperand` 输入槽。`getUses()` 能找到这些槽，`getUsers()` 可以找到拥有它们的操作，同一操作可能重复出现。`value.hasOneUse()` 只问链上是否恰好一项。`op->use_empty()` 则要求所有结果均无使用。

复制 `Value saved = op->getResult(0)` 不会给 IR 增加一个操作数，也不会像复制 `std::shared_ptr` 那样增加共享所有权。由此产生三个问题。

**零使用可能是正常的构造状态。** 先创建加法，下一句才创建乘法，中间加法没有使用。即使只监听从 1 降到 0 的瞬间，下面也会出错。

```cpp
Value saved = producer->getResult(0);
rewriter.eraseOp(oldConsumer); // 假设它是唯一消费者且已可删除
buildNewConsumer(rewriter, saved); // 教学辅助函数
```

若第二行触发底层递归销毁生产者，第三行持有的句柄就悬空了。哈希表、迭代器、分析缓存与待处理列表里的裸指针同样危险。

**没有结果的操作也可能必须执行。** `memref.store` 修改内存，`memref.dealloc` 释放资源，`gpu.barrier` 同步线程，`return` 结束控制流。它们可以天然满足 `use_empty()`。函数还可能通过 `@name` 符号被引用，这种引用也不在普通 SSA 结果使用链中。

**零使用无法启动环的清理。** 上一节中的两个节点互相引用，即使所有外部连接都断开，仍然没有哪个节点率先归零。

### 逐个检查 Use API 到底在数什么

对第一节平方函数的乘法结果做一次反向追踪。`%r` 的定义者是乘法，`%r` 的唯一使用者是返回操作；`%a` 经过重接后在乘法的第 0 和第 1 两个槽中出现。可以把下面的诊断片段放到自定义 Pass 中观察。

```cpp
for (Value v : op->getResults()) {
  llvm::errs() << "empty=" << v.use_empty()
               << " one=" << v.hasOneUse()
               << " two=" << v.hasNUses(2) << "\n";
  for (OpOperand &slot : v.getUses()) {
    llvm::errs() << slot.getOwner()->getName()
                 << " input " << slot.getOperandNumber() << "\n";
  }
}
```

使用链并不承诺按文本顺序给出槽位，所以调试时要读槽号。对于一个有两个结果的操作，若第 0 个结果无人用，第 1 个结果用了一次，`op->getResult(0).use_empty()` 为真而 `op->use_empty()` 为假。若操作根本没有结果，外层循环一次也不执行，这时还得回到效果判断。

| 行为 | `std::shared_ptr` | MLIR 的 `Value` 与 Use |
| --- | --- | --- |
| 在 C++ 局部变量中复制句柄 | 增加共享所有者 | 不创建 IR 输入槽 |
| 在 IR 中把同一个值填入两个槽 | 与共享所有者数量没有直接对应 | 增加两条使用记录 |
| 最后一条使用断开 | 最后一个共享所有者离开时释放所管对象 | 只说明没有输入槽引用这个结果 |
| 记录中可找到什么 | 管理的对象和共享所有权状态 | 具体消费者与具体槽号 |

另一个容易误判的地方是，`op->use_empty()` 检查的是该操作**产生的结果**，而删除操作会使它**读取的输入**失去一条使用记录。死代码沿链逆向扩散，就发生在这两个方向之间。

### 让重写中间态停留一行

取 `%b` 有两个用户的例子，假设 `%a` 另有用途且两个加法确实可互换。

```mlir
%a = arith.addi %x, %y : i32
%b = arith.addi %x, %y : i32
%c = arith.muli %b, %z : i32
%d = arith.subi %b, %w : i32
return %a, %c, %d : i32, i32, i32
```

只执行 `replaceAllOpUsesWith`，把调试器停在 `eraseDeadOp` 之前，逻辑上的 IR 如下。

```mlir
%a = arith.addi %x, %y : i32
%b = arith.addi %x, %y : i32
%c = arith.muli %a, %z : i32
%d = arith.subi %a, %w : i32
return %a, %c, %d : i32, i32, i32
```

| 阶段 | a 的使用数 | b 的使用数 | x 被这两条加法引用几次 |
| --- | ---: | --- | ---: |
| 初始 | 1 | 2 | 2 |
| 只重接 | 3 | 0 | 2 |
| 删除 b 的定义 | 3 | 对象已销毁，不能再查询 | 1 |

最后一列显示了只做替换的实际代价。旧加法还在读取输入，即使结果已经没人要，后续分析仍能观察到它。若其他规则此时依赖 x 的单次使用，判断也可能不同。

### 谁证明，谁删除？

[SideEffectInterfaces.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Interfaces/SideEffectInterfaces.cpp) 里的直接死代码判断可以写成下列逻辑。

```cpp
return op->use_empty() && wouldOpBeTriviallyDead(op);
```

后半项询问假设结果没人要，能否直接省掉操作。它会考虑终结操作、符号、内部操作和效果，有些普通读以及只影响自身新分配对象的效果也能通过。`eraseOp` 本身承担执行删除的职责，普通改写器要求旧结果没有剩余使用，却不会替调用者证明所有行为都可省略。

例如连续两次完整覆盖同一位置，证明第一次写在被覆盖前无法被观察、没有额外行为、第二次必然发生后，专门的死存储消除（DSE）可以显式删除第一条写。普通 DCE 看见写入就不能仅凭零使用把它扔掉。把例子换成两次写硬件启动寄存器，第一次可能已经发出了任务，覆盖同一地址也无法撤销。

| 眼前的工作 | 合适的做法 |
| --- | --- |
| 已证明旧结果都可由现成值替代 | 普通 `rewriter.replaceOp(old, values)` 一次完成接线和删除 |
| 只希望重接部分输入 | `replaceUsesWithIf`，剩余使用清空且允许删除后再删 |
| 已证明某条操作可直接消失 | `rewriter.eraseOp(op)`，先保证无剩余结果使用 |
| 本轮顺带使上游常量或纯计算失去用途 | 有覆盖该范围的清理机制时交给它 |
| 只是暂时断线或无法证明行为可省 | 保留 |
| 自己遍历且后续没有清理阶段 | 需要干净输出时安排规范化或自行维护候选 |

### 把 erase、replace 和死代码判定放在同一条决策路径上

```mermaid
flowchart TD
  A["需要消失的操作"] --> B{"已证明变换保持语义？"}
  B -->|没有| K["保留，继续分析"]
  B -->|是| C{"本次必须完成的根替换？"}
  C -->|是| R["用 replaceOp 完成重接和删除"]
  C -->|否| D{"所有结果已无人使用？"}
  D -->|否| K
  D -->|是| E{"只有本次专用分析能证明删除？"}
  E -->|是| X["显式 eraseOp"]
  E -->|否| F{"是通用检查可删的间接死代码？"}
  F -->|否| K
  F -->|是| G{"当前或后续 Driver 会覆盖这里？"}
  G -->|会| H["交给受控清理"]
  G -->|不会| I["显式清理或安排 DCE"]
```

这里默认讨论整条删除。若根操作继续存在，只改它自己的属性或操作数，应按模式约定用 `modifyOpInPlace` 等接口通知修改。若有些结果仍需保留，就得先安排这些结果的新来源，不能对着一张流程图强行整条删除。

普通 [RewriterBase 实现](https://github.com/llvm/llvm-project/blob/main/mlir/lib/IR/PatternMatch.cpp) 的删除入口有无剩余使用的断言。断言是帮助开发者检查前置条件的机制，发布构建可能关闭它。即使没有报错也不能把它当作删除合法性分析。

再看死存储消除的两个版本。左边是连续覆盖，右边在覆盖前取出了旧值。

```text
store a, p[i]                  store a, p[i]
                               t = load q[j]
store b, p[i]                  store b, p[i]
return load p[i]               return t
```

在普通内存、无并发观察、非易失、访问合法、第二次写必定完整覆盖第一次的前提下，左边第一条可删。右边若 `q[j]` 与 `p[i]` 有别名，返回值就可能依赖第一次写。必须排除该读以及其他观察路径后才能删除。同样是 `use_empty() == true`，结论来自专用证明。

### 重跑实验一里的 dead

```bash
mlir-opt-23 cases.mlir --cse --cse
```

第一次访问 `%a` 时 `%b` 还用着它。访问 `%b` 时乘法没有用途，删除乘法才让加法归零。第二次 CSE 再走到加法就可以删除，实测 `@dead` 只剩 `return %arg0`。第一节的连锁合并向下游传播，恰好追得上遍历；这里的死亡信息向上游传播，落在遍历器身后。

```mermaid
flowchart LR
  A["加法"] -->|数据向后| M["乘法"]
  M -->|数据向后| S["无人使用的减法"]
  S -.删除后重新检查.-> M
  M -.删除后重新检查.-> A
```

若希望自动清理，可以在使用减少时登记候选，等一次重写完成再弹出、重新检查 `isOpTriviallyDead`，删除时通知其他数据结构并让受影响的生产者重新排队。还得处理重复入队、候选在等待时已经被删除、超出当前改写范围等问题。这些正是重写驱动算法需要管理的状态。

### 加练：把死链延长到三层

保存 `basic.mlir`。这里返回函数参数，刻意让整条算术链与最终输出无关。

```mlir
func.func @cascade(%x: i32, %y: i32) -> i32 {
  %a = arith.addi %x, %y : i32
  %b = arith.muli %a, %x : i32
  %c = arith.subi %b, %y : i32
  return %x : i32
}
```

```bash
mlir-opt-23 basic.mlir --cse
mlir-opt-23 basic.mlir --cse --cse
mlir-opt-23 basic.mlir --cse --cse --cse
mlir-opt-23 basic.mlir --trivial-dce
mlir-opt-23 basic.mlir --canonicalize
```

| 本地运行 | 剩余算术 | 最后一项为什么还在 |
| --- | --- | --- |
| 一轮 CSE | a、b | 扫过 b 时 c 仍然使用它 |
| 两轮 CSE | a | 第二轮扫过 a 时 b 仍在 |
| 三轮 CSE | 无 | 第三轮终于在访问 a 时看到零使用 |
| 单轮 trivial-dce | 无 | 专门清理已覆盖这条链 |
| 单轮 canonicalize | 无 | 贪婪清理也能处理这条链 |

若自己实现“使用归零自动清理”，可以把触发动作拆成登记和提交两个时刻。下面假设队列会根据删除通知移除失效对象，且只覆盖当前允许改写的范围。

```cpp
void onUseRemoved(Operation *def) {
  if (def && inScope(def) && def->use_empty())
    candidates.insert(def);
}

void finishRewrite() {
  while (!candidates.empty()) {
    Operation *op = candidates.pop();
    if (!isOpTriviallyDead(op)) continue;
    auto inputs = collectDistinctOperandDefinitions(op);
    rewriter.eraseOp(op);
    for (Operation *def : inputs)
      onUseRemoved(def);
  }
}
```

入队时只做便宜的判断，出队时重复检查是必要的。刚才暂存的 `saved` 可能已经接到了新消费者上。实际实现还要处理父操作删除连带销毁内部区域、其他监听器可能改变候选、被擦除节点仍在队列等问题。单独保存若干裸指针然后对着它们调用 `isOpTriviallyDead` 不能检查指针本身是否有效。

三种工程方案的主要区别在清理时机。立即自动删除让中间态难以控制；改写结束时清理能尽早暴露新机会，但要维护增量队列；独立清理阶段能简化各个规则，代价是中间 IR 暂时较大。若要自己选择，可以先检查下游是否马上依赖这些使用数。

## 十二、同样的规则交给两个 Driver，结果为何不同？

一条重写模式（Rewrite Pattern）定义匹配条件和变换内容。根操作（Root）是本次尝试匹配的对象。按 [PatternRewriter 约定](https://mlir.llvm.org/docs/PatternRewriter/) 成功的规则要原地更新、替换或删除根操作，修改通过传入的改写器完成。只改根操作的用户，然后返回成功等待别人删除根，会违反这个约定。

以 `%r = arith.muli %x, %one` 为例。已确认右侧是常量 1 时，用 `rewriter.replaceOp(op, op.getLhs())` 处理乘法本身。上游 `%one` 是否还有其他用途，可以交给之后的通用清理。这就是显式处理根与自动清理上游的分工。

### 把规则和修改接口分开看

现有两条教学规则，限制为没有额外溢出标志的标量 `i32`。A 把 `x*2` 变成 `x+x`，B 把 `x+x` 变成 `x<<1`。它们在模 2 的 32 次方的整数运算下给出相同位模式。这里只比较调度，不假设移位在目标机器上更快。

```cpp
// 已由调用方检查类型和标志。下面是两条 matchAndRewrite 的主体示意。
// A 的根是 arith::MulIOp
llvm::APInt rhs;
if (!matchPattern(op.getRhs(), m_ConstantInt(&rhs)) || rhs != 2)
  return failure();
rewriter.replaceOpWithNewOp<arith::AddIOp>(op, op.getLhs(), op.getLhs());
return success();
```

```cpp
// B 的根是 arith::AddIOp
if (op.getLhs() != op.getRhs())
  return failure();
auto one = arith::ConstantIntOp::create(rewriter, op.getLoc(), 1, 32);
rewriter.replaceOpWithNewOp<arith::ShLIOp>(op, op.getLhs(), one.getResult());
return success();
```

`APInt` 是能保留任意整数位宽的数值类型，匹配器把取到的常量写入它。这里的 `if` 在作匹配决定，`replaceOpWithNewOp` 负责构建新操作并替换旧操作。若调用方已经找到合格乘法，也能直接构造 `IRRewriter`，用 `setInsertionPoint(op)` 设置新操作插入位置，再执行相同的修改。它不会自动搜索下一条加法。

把 A、B 放入 `RewritePatternSet` 只得到规则集合。下面从同一个输入分别运行两种驱动方式，两轮使用相同的规则集合。为隔离调度差异，推演忽略折叠和其他规则。

```mlir
%c2 = arith.constant 2 : i32
%r = arith.muli %x, %c2 : i32
return %r : i32
```

| 步骤 | `walkAndApplyPatterns` | `applyPatternsGreedily` |
| --- | --- | --- |
| 访问乘法 | A 生成加法 | A 生成加法 |
| 新加法 | 后序走访不重新处理替换产生的操作 | 默认可把新加法放入待处理列表 |
| 再次尝试规则 | 本轮结束 | B 生成常量 1 和左移 |
| 旧常量 2 | 可能仍留在块里 | 可被死代码检查删除 |
| 这个例子的返回值 | `add(x,x)` | `shl(x,1)` |

后序走访先处理内部再处理外层。贪婪驱动（Greedy Driver）则维护工作列表（Worklist），即仍需尝试处理的操作集合。它反复局部选择规则，通常按 `PatternBenefit` 给出的优先级尝试。高优先级只决定先试谁，没有证明整体成本最低。若再加一条把左移变回乘二的反向规则，就要警惕循环。

```mermaid
sequenceDiagram
  participant D as Greedy Driver
  participant P as Pattern A
  participant R as PatternRewriter
  D->>P: 尝试匹配乘法
  P->>R: 创建加法并替换乘法
  R-->>D: 插入新操作
  R-->>D: 替换与修改通知
  R-->>D: 删除旧操作
  P-->>D: 成功
  D->>D: 从更新后的工作列表继续
```

监听器（Listener）接收修改事件。通过 `notifyOperationInserted`、`notifyOperationModified`、`notifyOperationReplaced`、`notifyOperationErased` 一类回调，Driver 能让新操作或受影响的用户重新排队，并移除失效指针。若在 Pattern 里绕过它直接调用 `op->erase()`，等待队列中可能还留着已经销毁的对象。

读 [GreedyPatternRewriteDriver.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/Utils/GreedyPatternRewriteDriver.cpp) 时，可以先把主循环还原成下面的伪代码。

```cpp
while (!worklist.empty()) {
  Operation *op = worklist.pop();
  if (isOpTriviallyDead(op)) {
    rewriter.eraseOp(op);
    continue;
  }
  if (tryFold(op)) continue;
  tryPatternsByBenefit(op, rewriter);
}
```

折叠（Fold）尝试由操作自己的规则直接化简，例如把常量 `2+3` 算成 5。外层还可以反复迭代，直到没有进一步变化，即到达不动点，或触及限制。作用域、允许重入队的对象范围和迭代预算都会影响结果。`applyOpPatternsGreedily` 从指定操作集合开始，不能指望它清空整个模块里的死代码。

### 加练：编译同一套规则，分别交给两个 Driver

下面提供可以独立运行的 `drivers.cpp`。前文只写规则主体，这次补全类型、溢出标志、方言注册、解析和驱动调用。为排除干扰，贪婪版本关闭折叠和常量 CSE，不注册方言里的其他规范化规则。`FrozenRewritePatternSet` 是准备好供驱动器使用的固定规则集合。两轮重新解析原始文本，保证第二轮不继承第一轮改过的程序。

```cpp
#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/IR/Matchers.h"
#include "mlir/Parser/Parser.h"
#include "mlir/Transforms/GreedyPatternRewriteDriver.h"
#include "mlir/Transforms/WalkPatternRewriteDriver.h"
#include "llvm/Support/raw_ostream.h"
using namespace mlir;

struct Twice : OpRewritePattern<arith::MulIOp> {
  using OpRewritePattern::OpRewritePattern;
  LogicalResult matchAndRewrite(arith::MulIOp op,
                                PatternRewriter &rw) const override {
    llvm::APInt k;
    if (!op.getType().isSignlessInteger(32) ||
        op.getOverflowFlags() != arith::IntegerOverflowFlags::none ||
        !matchPattern(op.getRhs(), m_ConstantInt(&k)) || k != 2)
      return failure();
    rw.replaceOpWithNewOp<arith::AddIOp>(op, op.getLhs(), op.getLhs());
    return success();
  }
};

struct Shift : OpRewritePattern<arith::AddIOp> {
  using OpRewritePattern::OpRewritePattern;
  LogicalResult matchAndRewrite(arith::AddIOp op,
                                PatternRewriter &rw) const override {
    if (!op.getType().isSignlessInteger(32) ||
        op.getOverflowFlags() != arith::IntegerOverflowFlags::none ||
        op.getLhs() != op.getRhs())
      return failure();
    auto one = arith::ConstantIntOp::create(rw, op.getLoc(), 1, 32);
    rw.replaceOpWithNewOp<arith::ShLIOp>(op, op.getLhs(), one.getResult());
    return success();
  }
};

int main() {
  MLIRContext ctx;
  ctx.loadDialect<arith::ArithDialect, func::FuncDialect>();
  RewritePatternSet rules(&ctx);
  rules.add<Twice, Shift>(&ctx);
  FrozenRewritePatternSet frozen(std::move(rules));
  for (bool greedy : {false, true}) {
    auto mod = parseSourceString<ModuleOp>(R"mlir(
      module {
        func.func @twice(%x: i32) -> i32 {
          %k = arith.constant 2 : i32
          %r = arith.muli %x, %k : i32
          return %r : i32
        }
      })mlir", &ctx);
    if (!mod) return 1;
    if (greedy) {
      GreedyRewriteConfig cfg;
      cfg.enableFolding(false).enableConstantCSE(false);
      if (failed(applyPatternsGreedily(mod.get(), frozen, cfg))) return 2;
    } else {
      walkAndApplyPatterns(mod.get(), frozen);
    }
    mod->print(llvm::outs());
    llvm::outs() << "\n";
  }
}
```

本地使用 LLVM 和 MLIR 23 的开发头文件、共享库和 Clang。仅安装命令行工具的环境可能缺少开发包。编译参数由 `llvm-config-23` 给出，`rpath` 让可执行文件在运行时也能找到库。库名称因发行版而异。

```bash
lib=$(llvm-config-23 --libdir)
clang++-23 drivers.cpp $(llvm-config-23 --cxxflags) -std=c++17 \
  -L"$lib" -Wl,-rpath,"$lib" -lMLIR -lLLVM-23 -o drivers
./drivers
```

下面是两轮运行的实际打印结果，第一份由 Walk 产生，第二份由 Greedy 产生。

```mlir
module {
  func.func @twice(%arg0: i32) -> i32 {
    %c2_i32 = arith.constant 2 : i32
    %0 = arith.addi %arg0, %arg0 : i32
    return %0 : i32
  }
}

module {
  func.func @twice(%arg0: i32) -> i32 {
    %c1_i32 = arith.constant 1 : i32
    %0 = arith.shli %arg0, %c1_i32 : i32
    return %0 : i32
  }
}
```

Walk 那一份里，乘法已经被规则 A 替换，常量 2 却还在。Greedy 那一份里，规则 B 创建的常量 1 被保留，原来的常量 2 消失。这里没有一条用户规则专门匹配 `arith.constant`。从原始常量的去留，可以看见 Driver 自带的死代码清理。

再把输入常量从 2 改成 3，重新编译。规则 A 直接返回失败，B 从未看到新加法。这一项负例能检查有没有漏掉匹配条件。还可单独去掉规则 B，观察“仍然是加法”与“死常量已经清理”可以同时出现。

### 若只想改一条已确认的乘法

想象已经有另一个算法选出了满足全部条件的 `mul`。下面就不再注册规则。

```cpp
void rewriteKnownTwice(arith::MulIOp mul) {
  IRRewriter rw(mul.getContext());
  rw.setInsertionPoint(mul);
  Value x = mul.getLhs();
  rw.replaceOpWithNewOp<arith::AddIOp>(mul, x, x);
}
```

若把这段函数错误地用于乘三，改写器照样会创建加法。调用者负责前提。它也不会自己查找下一条乘法、查看新加法能否移位，或检查原常量的最后一个 Use 是否刚刚消失。这几个问题恰好分别属于匹配、调度和死代码清理。

### Driver 如何挑选规则并获知 IR 已经改变？

先把最简的一次走访分成四步。下面的 `lookup` 等名称表示教学动作，真实实现由模式应用器组织候选。

```cpp
for (Operation *op : postOrderOfNestedOperations(root)) {
  for (Pattern &p : lookupCandidates(op)) {
    rw.setInsertionPoint(op);
    if (succeeded(p.matchAndRewrite(op, rw)))
      break;
  }
}
```

第一层循环回答现在轮到谁，第二层回答哪些规则值得尝试。`matchAndRewrite` 负责具体条件。第一次成功后跳出，因为原来的 `op` 可能已经销毁。若当前操作同时适用三条规则，默认按收益优先考虑，假设优先级分别是 1、5、3，先试 5，匹配失败再试 3。5 代表局部顺序，并没有把后续所有可能变换的总成本计算出来。

贪婪版本的关键是下一次循环从可变的队列里取操作。假设采用下面的教学顺序，忽略重复入队和无关的返回操作。真实队列顺序可以不同。

| 刚完成的动作 | 仍需要考虑的对象 | 当前返回值来源 |
| --- | --- | --- |
| 放入初始操作 | Mul、常量 2 | Mul |
| A 替换 Mul | Add、常量 2 | Add |
| B 替换 Add | Shift、常量 1、常量 2 | Shift |
| 检查旧常量 | Shift、常量 1 | Shift |
| 没有匹配 | 空 | Shift |

要实现这个过程，监听器至少要能记录插入和修改，删除时移走失效条目。下面展示通知接口与教学队列之间的关系，`Worklist` 是自定义类型。

```cpp
struct QueueListener : RewriterBase::Listener {
  Worklist &work;
  explicit QueueListener(Worklist &work) : work(work) {}

  void notifyOperationInserted(Operation *op,
                               OpBuilder::InsertPoint previous) override {
    work.enqueueIfEligible(op);
  }
  void notifyOperationModified(Operation *op) override {
    work.enqueueIfEligible(op);
  }
  void notifyOperationErased(Operation *op) override {
    work.remove(op);
  }
};
```

完整策略还要考虑替换时受影响的用户、删除操作的输入定义者、去重、作用域和严格度（Strictness，即哪些来源的操作允许加入处理集合）。例如只准处理初始集合时，A 新建的加法即使被通知，也可能不会进入下一轮匹配。收到事件与采用事件是两件事。

```mermaid
flowchart TD
  Q["队列中还有 A、B、C"] --> P{"规则要删除 B"}
  P -->|直接调用底层 erase| L["B 已销毁，队列可能仍指向 B"]
  P -->|使用传入的 Rewriter| N["发出删除通知"]
  N --> R["监听器移走队列中的 B"]
  L --> U["下次访问 B 有释放后使用风险"]
  R --> V["后续调度继续处理有效项"]
```

创建一个新的局部 `IRRewriter` 去替代 Pattern 收到的 `PatternRewriter`，也可能绕过原有监听器。开发 MLIR 时可以在构建阶段启用 `-DMLIR_ENABLE_EXPENSIVE_PATTERN_API_CHECKS=ON`，帮助发现部分不遵守修改协议的规则。它不能证明规则数学正确。

### 选择哪套工具？

`OpBuilder` 管理构建和插入，`RewriterBase` 在此基础上提供重接、删除、移动和 `modifyOpInPlace` 等接口。`IRRewriter` 适合模式框架外的算法，`PatternRewriter` 由模式驱动器传入。两种 Driver 可以共用同一套 Pattern 接口。

| 任务 | 算法的停止条件 | 清理责任 |
| --- | --- | --- |
| 自写 `walk` 配合 `IRRewriter` | 自定遍历结束 | 自行安排 |
| [Walk Driver](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/Transforms/WalkPatternRewriteDriver.h) | 走访结束 | 没有通用 DCE 保证 |
| Canonicalizer 或贪婪重写 | 局部稳定或达到预算 | 驱动器在处理范围内做简单 DCE |
| [Dialect Conversion](https://mlir.llvm.org/docs/DialectConversion/) 方言转换 | 满足目标合法性要求或转换失败 | 不能依赖其完成通用 DCE |
| CSEDriver | 完成各区域的指定遍历 | 主动消除冗余并顺带检查当前死操作 |

转换驱动器可以规定高层操作非法，中间操作仍非法，最终低层操作合法。`applyFullConversion` 要完成目标范围的合法化，`applyPartialConversion` 允许部分未被明确判为非法的操作保留。专用的 `ConversionPatternRewriter` 在启用回滚时可以推迟真正的删除，让失败的转换路径有机会撤销。普通 CSE 中观察到的立即删除时序不能直接套过去。

### 从“匹配成功”换到“目标合法”会改变什么？

```dot
digraph rewriteClasses {
  node [shape=box,style=rounded]
  OpBuilder -> RewriterBase
  RewriterBase -> IRRewriter
  RewriterBase -> PatternRewriter
  PatternRewriter -> ConversionPatternRewriter
}
```

图中从基类指向派生类。Walk、Greedy 和 Conversion 没有出现在这里，因为它们代表驱动方式。拿以下教学任务比较，假设高层 `tensor_compute` 必须最终变成设备能执行的指令，中间的 `score_tile` 也禁止出现在最终输出里。

```mermaid
flowchart TD
  H["tensor_compute 目标非法"] -->|规则 A 分块| I["score_tile 仍非法"]
  I -->|规则 B 成功| L["设备配置与执行指令，合法"]
  I -->|形状不支持| F["这条路径不能完成合法化"]
  F -.允许回滚且有替代规则.-> J["规则 C 采用其他合法实现"]
```

用一次 Walk 跑完 A，可能只留下 `score_tile`。用 Greedy 重复尝试，可能因为 B 的前提不成立而稳定在同一个非法结果。“当前没有规则可匹配”和“所有操作符合目标”是两个不同的停止条件。转换驱动器把第二件事列为必须检查的目标。

下面是自定义方言的调用骨架，类名为示意。转换目标（ConversionTarget）描述哪些操作可以出现在输出里。这里也要允许外围模块、函数和实际生成的辅助操作。

```cpp
ConversionTarget target(getContext());
target.addLegalOp<ModuleOp>();
target.addLegalDialect<func::FuncDialect, arith::ArithDialect,
                       DeviceDialect>();
target.addIllegalOp<TensorComputeOp, ScoreTileOp>();
RewritePatternSet patterns(&getContext());
patterns.add<SplitTile, EmitDeviceOps>(&getContext());
if (failed(applyFullConversion(getOperation(), target,
                               std::move(patterns))))
  signalPassFailure();
```

转换模式常见的 `OpAdaptor` 提供经过重映射的操作数。假设上游张量已变成低层缓冲区描述，原操作暂时还持有旧输入，下一条规则要拿转换后的表示继续构建，就应查看适配器所给的值。在允许回滚的模式下，某些替换和删除会推迟提交，因此“此行之后原操作是否还在块里”也取决于具体改写器。

### 为什么 CSE 自己写一个 Driver？

回到 `x+y`。若把每个第二次出现的加法都写成 Pattern，匹配时仍然需要找到一个合法代表，还得知道何时离开支配子树、哪些写阻断读取、哈希表中的键什么时候失效。这些状态由遍历顺序共同维持。使用专门 Driver 可以把它们绑定在块和区域的寿命上。

| 观察点 | 贪婪规范化 | 本文 CSE |
| --- | --- | --- |
| 下一条处理对象 | 初始工作列表和修改事件 | 支配树节点与块内顺序 |
| 同一位置如何选择 | 候选规则及其优先级 | 查找可用的等价代表 |
| 是否可能增加新计算 | 规则可以创建新的节点 | 合并主要重接和删除 |
| 修改后是否再尝试 | 受作用域、严格度和预算控制 | 一般不回头处理已走过的前缀 |
| 终止需要防什么 | 两条相反规则可能循环 | 有限遍历，不反复创建相反表达式 |

在自己的 Pass 里完全可以先做整张图的分析，再调用 `IRRewriter`。例如先汇总张量生命周期，分配物理地址，最后一次性把计划写回。判断采用哪种方式，先找出决定正确性所需的状态在哪里，尤其看它是否跨越单个匹配根。

## 十三、什么时候需要 hasOneUse？

给一条优化去掉单次使用条件，试着构造第二条使用边。先问能否让程序结果出错，再问是否让旧计算无法消失。这两个问题分别对应合法性（Legality）和收益（Profitability）。

### 例一：改写带掩码的读取会改变另一条边

[Triton Combine.cpp](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Dialect/Triton/Transforms/Combine.cpp) 中的读取融合可以用以下伪 IR 理解。掩码（Mask）决定各位置是否真的读取，`other` 提供没读的位置应该返回的值。假设掩码来自同一条件的广播，即把条件复制到各个位置。

```text
u = load(ptr, mask, other=0)
y = select(cond, u, 100)
z = add(u, 5)
```

```dot
digraph mask {
  node [shape=box,style=rounded]
  u [label="load，关闭位置返回 0"]
  y [label="select，关闭位置返回 100"]
  z [label="add，关闭位置得到 5"]
  u -> y [label="本次匹配"]; u -> z [label="另一路"]
}
```

如果原地把读取的备用值改成 100，`y` 就能直接取新读取结果。设打开位置读到 10。

| 条件 | 原 y | 新 y | 原 z | 新 z |
| --- | ---: | ---: | ---: | ---: |
| 真 | 10 | 10 | 15 | 15 |
| 假 | 100 | 100 | 5 | 105 |

第二行给出了错误的具体输入。检查 `loadOp.getResult().hasOneUse()` 能排除另一路。还要检查备用值 `properlyDominates` 这条读取，即在读取处已经可用。若 100 是读取之后才算出来的值，只检查使用数仍会造出非法 IR。

类似地，把三维 `tensor<1x32x64xf32>` 的首维吸收到读取中，直接改为二维结果，另一位消费者可能仍要求三维。`RankedReduceDescriptorLoads` 的单次使用检查就要结合这种类型变化理解。若原地把 `Dot(A,B,0)` 的累加项改成 C 来吸收下游加法，另一条乘 D 的路径会从 `(AB)D` 变成 `(AB+C)D`。即便没有另一条边，浮点精度、舍入和移动位置也得单独验证。

### 跟读 Combine.cpp 的三处检查

下面把上文的反例逐一放回同一份 [Triton 源码快照](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Dialect/Triton/Transforms/Combine.cpp)。三条规则都检查单次使用，具体要保护的内容却不同。这里按固定版本讲，不能据此推断任意发行包都有相同规则。

#### 1. CombineSelectMaskedLoadPattern 先证明条件一致

```text
falseValue 已在这里定义
mask = splat(cond)
u = load(ptr, mask, oldOther)
y = select(cond, u, falseValue)
```

`splat` 把同一个标量填充到所有元素。匹配器沿 Select 的真分支回查 Load，取出掩码，要求它来自 Splat，再检查 Splat 的源与 Select 条件是同一个值。少了这一步，即使用途唯一，仍存在 `cond=true` 而某个掩码元素为假的情况，原始 Select 在那个位置选中旧备用值，融合结果却返回新备用值。

再把 `falseValue` 的定义移到 Load 与 Select 之间。原程序合法，因为 Select 在定义之后；融合后 Load 要提前引用它，支配不成立。最后给 u 加上一路使用，就得到前面 5 变成 105 的反例。三项检查分别防住三个不同错误，互相不能替代。

```cpp
// 已确认条件、掩码及定义来源
if (!loadOp.getResult().hasOneUse() ||
    !DominanceInfo().properlyDominates(falseValue, loadOp))
  return failure();
rewriter.modifyOpInPlace(loadOp, [&] {
  loadOp.getOtherMutable().assign(falseValue);
});
rewriter.replaceOp(selectOp, loadOp.getResult());
```

#### 2. RankedReduceDescriptorLoads 改的是结果类型

秩（Rank）是张量的维度个数，形状（Shape）列出各维长度。`reshape` 在保持元素数量的前提下改变形状。此处通过张量描述符加载数据，尝试让读取直接产生重塑后的结果。只检查元素总数远远不够。

| 原形状 | 目标形状 | 逐项检查 |
| --- | --- | --- |
| `1×32×64` | `32×64` | 去掉的首维为 1，尾部一致 |
| `1×1×32×64` | `32×64` | 两个前导维都为 1，尾部一致 |
| `32×1×64` | `32×64` | 要去掉的第一维为 32，拒绝 |
| `1×32×64` | `16×128` | 元素总数相等，尾部形状不同，拒绝 |
| `32×64` | `32×64` | 没有降低秩，拒绝 |

```dot
digraph reshape {
  node [shape=box,style=rounded]
  p [label="DescriptorLoad\n1 × 32 × 64"]
  r [label="Reshape\n输出 32 × 64"]
  u [label="另一个消费者\n输入必须是三维"]
  p -> r; p -> u [label="改类型会影响它"]
}
```

规则从 Reshape 源找到 DescriptorLoad，先检查唯一用途，再验证上述形状条件，最后在 `modifyOpInPlace` 中更新结果类型，用新类型的读取结果替换 Reshape。图中另一位消费者即使不关心实际元素值，也可能因为输入秩不匹配而无法通过验证。若想放宽限制，就要为所有受影响的消费者证明类型合法，或保留兼容的转换。

#### 3. CombineDotAddPattern 同时改变输入与位置

`Dot(A,B,C)` 代表点积或矩阵乘加，C 是加入结果的累加项。先从 Add 的右边找 Dot，找不到再找左边，记录另一边作为新累加项。若原累加项已经是 D，直接把它替换成 C 会丢失 D，所以原项还得是零。该版本对普通浮点 Dot 与浮点加法的组合还检查 `getMaxNumImpreciseAcc()`，非零时不应用这条规则。

```text
原顺序                     调整后
t = Dot(A,B,0)
c = compute(...)            c = compute(...)
y = Add(t,c)                y = Dot(A,B,c)
```

新输入 c 可能在旧 Dot 之后才定义。规则因此把 Dot 移到 Add 前，原地修改累加项，再重接 Add 的使用。若原来还存在 `z=t*D`，即使 z 恰好位于移动后的 Dot 之后，也会观察到错误的累加结果。若 z 位于原 Dot 与 Add 之间，移动还会让定义落在使用之后。

取标量版 `A=2、B=3、C=4、D=5`，原来 y 是 10，z 是 30。直接改共享 Dot 后 y 仍是 10，z 却成了 50。只比对模式根 y 的输出，测试完全可能通过。

这个快照的末尾用 `replaceAllUsesWith` 处理 Add，前两条规则则用 `replaceOp` 处理根。前者只重接，旧 Add 要等后续清理；不要据此把两种 API 视为同义。按前述通用模式约定编写新规则时，若目标确实是整条替换根，优先用 `replaceOp` 明确完成它。

### 例二：结果没错，计算量却增加了

把 `A*B + A*C` 改为 `A*(B+C)`，仍限定普通整数运算。若旧乘积有别的用途，就要保留它们。

| 仍被其他地方使用的旧乘积 | 改写前 | 改写后 | 净变化 |
| --- | ---: | ---: | ---: |
| 无 | 3 | 2 | 少 1 条 |
| 一个 | 3 | 3 | 持平 |
| 两个 | 3 | 4 | 多 1 条 |

同理，`(x+3)+5 → x+8` 若中间结果仍被使用，加法总数不变，但关键依赖链可能变短。把 32 位加法截断成 16 位的工作提前到两个输入，若仍需完整 32 位和，就会同时保留宽加法、窄加法和两个转换。张量布局转换还可能涉及线程间搬运，复制成本要由目标硬件衡量。

矩阵乘法的例子更明显。`T=MatMul(A,B)` 同时供给两个激活函数 ReLU 和 Sigmoid。只把前者与矩阵乘融合，后者仍要 T，可能算两次矩阵乘。若后端支持多输出融合，一次产生 `(T, ReLU(T))` 或两个激活结果，就有机会保留共享。单次使用是低成本的筛选方法。

### 具体算一算融合、位宽调整和布局转换的成本

先看矩阵乘输出 T 上的两条路径。ReLU 和 Sigmoid 是对每个元素施加不同函数的激活操作。若只给 ReLU 生成融合实现，还要为 Sigmoid 提供原始 T。

```dot
digraph fusion {
  node [shape=box,style=rounded]
  subgraph cluster_a {
    label="保留共享"
    m [label="矩阵乘一次"]; r [label="ReLU"]; s [label="Sigmoid"]
    m -> {r s}
  }
  subgraph cluster_b {
    label="只融合一支"
    mr [label="矩阵乘 + ReLU"]; mm [label="另一次矩阵乘"]; ss [label="Sigmoid"]
    mm -> ss
  }
  subgraph cluster_c {
    label="多输出"
    multi [label="矩阵乘一次 + 两个激活"]; y [label="Y"]; z [label="Z"]
    multi -> {y z}
  }
}
```

若矩阵乘代价记 M，把单独保存和重读中间张量的代价记 S，暂时忽略其他变化。只有一个消费者时，能省掉 S 而仍只付一次 M。两条路径时如果还要为 Sigmoid 保存 T，可能连 S 都省不完整，却多付一次 M。多输出方案也要考虑同时保留两个结果带来的寄存器和带宽压力。单纯统计“少一个算子启动”不足以决定哪个方案快。

位宽调整的例子可以做得更精确。`trunc16` 表示只取整数低 16 位。无额外溢出标志时，加法的低 16 位只由输入低 16 位决定。

```text
原图                           重写一支后
T = add32(A,B)                 T = add32(A,B)
Z = mul32(T,C)                 Z = mul32(T,C)
Y = trunc16(T)                 A16 = trunc16(A)
                               B16 = trunc16(B)
                               Y = add16(A16,B16)
```

原先这一小段有三条指令，重写后五条。只有 Y 用 T 时，宽加法才有机会消失；即使消失了，也要比较两条截断和一条窄加法的总成本。若上游已经有 A16、B16，结论又可能改变。`hasOneUse` 只能帮助判断哪条旧计算能消失。

布局（Layout）描述张量元素分配到线程、寄存器或内存的方式。把 `convert_layout` 分别吸收到两个下游操作，看似消掉一个转换节点，却可能把一次线程间交换复制成两次。反过来，若一个消费者原生支持旧布局，可以只改这一支，保留另一支共享到的转换。要检查真正的搬运次数和存储层级。

最后考虑提取公因子时的浮点反例。整数模运算下可按上文计数，浮点逐次舍入下 `a*b+a*c` 和 `a*(b+c)` 的中间舍入位置不同。乘加融合（FMA）也可能把两次舍入变为一次。即使两份乘积都只用一次，仍然需要原有数值语义允许这种变化，收益分析不能替代合法性判断。

### 例三：只移动位置也可能破坏支配

原顺序为 `定义 a → mul(a) → sub(a)`。为了贴近减法把定义下移到乘法之后，乘法就提前读了 a。检查所有使用处的支配关系可以支持多个消费者。即便唯一消费者是减法，也还得检查移动后输入是否可用，有没有越过写入或改变执行路径。

回头看 CSE，保留下来的加法对原来的所有用户都产生等价值，普通 SSA 情况下可以全部替换。常量折叠、`x*1 → x` 也是同理。单次使用只表示一个输入槽引用这个值，不能证明指针独占、内存无别名、操作只执行一次，也不能替代对多结果操作其他结果的检查。

### 阅读任何一个 hasOneUse 条件时的自检表

```mermaid
flowchart TD
  S["给旧值增加第二条使用边"] --> V{"另一条边看到的值或类型会变吗？"}
  V -->|会| L["验证所有使用，或限制为单次使用"]
  V -->|不会| M{"定义的位置会变吗？"}
  M -->|会| D["核对输入、全部使用、控制路径与效果"]
  M -->|不会| P{"预期收益依赖旧节点消失吗？"}
  D --> P
  P -->|是| C["估算保留、复制或多输出的成本"]
  P -->|否| E["检查是否可对所有使用做等价替换"]
```

一条规则可能同时需要多个检查，图中遇到合法性问题先停下来修正，再继续评估收益。

| 操作方式 | 通常首先查什么 | 去掉限制后可能发生什么 |
| --- | --- | --- |
| 原地更换掩码、偏移、备用值 | 所有其他使用看到的语义 | 另一条数据路径得到不同值或访问不同地址 |
| 改形状、精度、布局类型 | 用户的类型和数值要求 | 验证失败或精度损失 |
| 吸收 Add 到 Dot | 累加项、共享关系、移动位置和精度 | 值错、顺序错或额外计算 |
| 提取因子、重组整数常量 | 哪些旧节点会留下 | 成本持平甚至增加 |
| 融合逐元素运算 | 是否复制昂贵的上游操作 | 可改用多输出或按成本放行 |
| 交换普通整数加法两输入 | 对所有使用都等价，规范化方向固定 | 多个使用本身无碍 |
| 常量折叠、恒等式与普通 CSE | 替换值是否对所有用户可用 | 只允许一个 Use 会漏掉合法机会 |
| 死代码清理 | 无剩余使用且行为可省 | 一次使用仍然是活跃使用 |
| 循环展开、循环不变量外提 | 迭代结构、跨轮不变性、执行安全与成本 | 单次使用不足以证明这些事实 |

对最后一行再做一次反例。`loop.mlir` 里如果某条指令仅在循环体中使用一次，它在 n 为 100 时仍可能动态执行 100 次。静态输入边数量、动态执行次数、指针所有权三者是独立问题。

## 十四、在 Triton 里亲手合并两套索引

Triton 是面向 GPU 等加速器的并行编程语言和编译器。本地 Triton 3.9.0 的 NVIDIA 后端 `backends/nvidia/compiler.py` 在 Triton 中间表示（TTIR）阶段能看到下面这段顺序。

```python
passes.common.add_canonicalizer(pm)
passes.ttir.add_combine(pm)
passes.ttir.add_reorder_broadcast(pm)
passes.common.add_cse(pm)
```

Combine 识别局部组合，ReorderBroadcast 让合适的计算发生在数据被广播放大之前，CSE 再寻找不同操作之间的共享。将高层描述逐步翻译为低层操作称为下放（Lowering）。例如把张量描述符展开为指针和掩码时，两个辅助函数可能各自生成一份连续下标、偏移相加、形状调整。只要最终输入、类型、布局与其他配置对应，就可能逐层合并。

实验五用最小输入隔离这一现象。`tensor<128xi32>` 是含 128 个整数的张量，`tt.make_range` 在这里生成从 0 到 127 的整数序列。让两条分支都返回，避免它们提前死亡。保存为 `indices.mlir`。

```mlir
module {
  tt.func @indices(%off: tensor<128xi32>) -> (tensor<128xi32>, tensor<128xi32>) {
    %a = tt.make_range {start = 0 : i32, end = 128 : i32} : tensor<128xi32>
    %b = tt.make_range {start = 0 : i32, end = 128 : i32} : tensor<128xi32>
    %c = arith.addi %a, %off : tensor<128xi32>
    %d = arith.addi %b, %off : tensor<128xi32>
    tt.return %c, %d : tensor<128xi32>, tensor<128xi32>
  }
}
```

同目录保存 `run.py`。这里用的是包内编译接口，版本改变时可能需要调整。上下文 `ctx` 管理类型和方言，`pm` 是 Pass 管理器，只加入一次 CSE。

```python
from triton._C.libtriton import ir, passes
ctx = ir.context()
ir.load_dialects(ctx)
mod = ir.parse_mlir_module("indices.mlir", ctx)
pm = ir.pass_manager(ctx)
passes.common.add_cse(pm)
pm.run(mod, "cse")
print(mod)
```

```bash
~/.venvs/triton/bin/python run.py
```

实测摘掉位置标注后，函数体如下。这个实验只运行 IR 变换，没有发射 GPU 任务。

```mlir
%0 = tt.make_range {end = 128 : i32, start = 0 : i32} : tensor<128xi32>
%1 = arith.addi %0, %arg0 : tensor<128xi32>
tt.return %1, %1 : tensor<128xi32>, tensor<128xi32>
```

先统一范围，再统一加法。再给函数加一个同类型参数 `%other`，只把 `%d` 的偏移换成它。实测这次剩一份范围和两份加法。两个输入的类型完全一致，CSE 仍然没有理由认为它们逐元素相等。还可以让一支用 `off + 0`，另一支用 `off`，先规范化就能暴露相同输入。反方向的例子是实验一，先 CSE 才显露 `x-x`。这解释了流水线里为什么两种优化经常交替出现。

### 为什么规范化和 CSE 经常要相互配合？

下面的加零在纯 CSE 看来仍然是一条独立操作。即使它的值与 x 相同，第二个乘法读取的也是另一个 SSA 对象。

```mlir
func.func @phase(%x: i32, %y: i32) -> i32 {
  %zero = arith.constant 0 : i32
  %a = arith.addi %x, %zero : i32
  %b = arith.muli %a, %y : i32
  %c = arith.muli %x, %y : i32
  %d = arith.subi %b, %c : i32
  return %d : i32
}
```

保存为 `phase.mlir`，先分别观察每一步，再尝试规范化内部的迭代间 CSE。

```bash
mlir-opt-23 phase.mlir --cse
mlir-opt-23 phase.mlir --canonicalize --cse --canonicalize \
  --mlir-print-ir-after-all
mlir-opt-23 phase.mlir '--canonicalize=cse-between-iterations=true'
```

```mermaid
flowchart TD
  A["Mul(a,y) 与 Mul(x,y)"] -->|规范化 a = x + 0| B["直接输入一致"]
  B -->|CSE 统一结果| C["Sub(b,b)"]
  C -->|再规范化| D["常量 0"]
  D --> E["上游无人使用，清除死代码"]
```

这里画的是机会之间的依赖，具体版本的方言规则可能提前完成某些步骤。迭代间启用完整 CSE 还可能带来额外迭代，应结合最大迭代次数和收敛检查使用。对实验一的 `cases.mlir` 使用这个选项，本地也得到了 `@chain` 返回零的结果。

再回到描述符下放。生成指针的逻辑可能需要 `range + offset` 再乘步长得到地址；生成掩码的逻辑也可能需要 `range + offset` 判断是否越界。两个局部生成器共享的是下标这一段，末尾的地址与比较分支仍然各有用途。

```dot
digraph index {
  node [shape=box,style=rounded]
  r [label="make_range"]; o [label="splat(offset)"]; i [label="addi：统一下标"]
  a [label="扩展位宽、乘步长、加基址"]; m [label="与边界比较"]
  l [label="带掩码的读取"]
  r -> i; o -> i; i -> a; i -> m; a -> l [label="指针"]; m -> l [label="掩码"]
}
```

若一条路径在加法前先做符号扩展，另一条在窄位宽下加完才扩展，窄加法可能先发生回绕。就算两套代码在常见小下标上碰巧一致，也不能要求结构 CSE 把它们当成同一表达式。下放阶段依然值得生成类型一致、语义清楚的表示。

### GPU 上少一条计算一定更快吗？

假设一次便宜的地址计算在程序开头和末尾各用一次。活跃区间（Live Range）指值从定义到仍需保留它的使用位置所跨的范围。合并后，这个值要跨过中间一大段计算。

```text
位置        开头             中间大量计算             末尾
合并前      定义 a ─ 用完                            定义 b ─ 用完
合并后      定义 a ─ 使用 ─────────────────────────── 再用 a
```

若同时活跃的值增多，寄存器压力可能上升。硬件同时驻留的线程组可能减少，影响占用率（Occupancy），也可能发生溢出到内存（Spill），需要额外读写。后端有时会在使用点重新计算便宜表达式，称为重新物化（Rematerialization）。这里的 `simplifyOperation` 没有 GPU 成本模型。要评价内核性能，需同时观察最终指令、每线程寄存器、溢出和执行时间。

## 十五、给 NPU 建模，先找会破坏复用的反例

设想一台神经网络处理器（NPU），TCORE 执行矩阵运算，SCORE 执行激活等运算，DMA 是在存储之间搬运数据的直接内存访问引擎。以下是设计练习，资源名与操作名均为示意。

```mermaid
flowchart TD
  A["DMA 搬入 A"] --> M["TCORE 矩阵乘"]
  B["DMA 搬入 B"] --> M
  M --> S["SCORE 激活"]
  S --> O["DMA 搬出结果"]
```

高层若表达任务连接，图区域能直接记录这些依赖。但两次搬入是否可并行，还要看缓冲区重叠、引擎数量与完成事件。调度器需要安排片上存储（SMEM）复用，必要时交替使用两组缓冲区，让搬运与计算重叠。下放到配置、启动、等待等控制指令时，更适合采用顺序语义或显式的依赖令牌。令牌是把“某件事已完成”作为值向后传递的方式。

| 状态 | 建模前先验证 |
| --- | --- |
| 片外 DDR 与片上 SMEM | 普通指针能否访问？是否存在把同一片存储映射到两个空间的窗口？ |
| SCORE 和 TCORE 配置 | 一侧配置是否间接改变另一侧的解释或执行状态？ |
| DMA 控制、邮箱和事件 | 谁能异步修改？读取是否消费事件？启动是否还会读写数据区？ |
| 内存映射输入输出 MMIO | 专用操作与普通指针能否碰到同一寄存器？每次访问是否可观察？ |

最小反例如下。

```text
s0 = npu.read_status
s1 = npu.read_status
```

两行之间什么都没有，设备却可能自行完成了任务。某些寄存器还有读后清零行为。若把两次读取仅建模成通用 CSE 可复用的单一 Read，相邻快速路径就可能把第二次消掉。把资源标为不可寻址也救不了它，那项保证只讨论指针别名。还要表达可观察访问、状态变化和同步语义。若普通指针可直接写同一 MMIO 地址，连不可寻址的保证也不能给。

反过来，若把所有硬件操作都声明为未知效果，再无关的设备配置也可能阻断两次内存读的合并。设计方言时可以为每项声明写正反两个测试，一条应当合并，一条必须保留。全局存储分配之类的工作则可先分析生命周期、计算分配方案，再用 `IRRewriter` 落实，无须把全局决策拆成互相竞争的局部规则。

### 用同一条数据路径区分调度前后的 IR

下面沿用上图的任务。第一份假想 IR 的边代表可消费的数据就绪，若硬件实际只产生启动请求，方言还需要单独表达完成事件。

```text
npu.graph {
  %a = npu.dma_load %ddr_a
  %b = npu.dma_load %ddr_b
  %c = npu.tcore_matmul %a, %b
  %d = npu.score_relu %c
  npu.dma_store %d, %ddr_out
}
```

调度时先问两个数据源是否会覆盖相同 SMEM 区间，两个 DMA 请求是否争用同一队列，TCORE 是否能在分块到齐时开始，SCORE 消费完成前哪些数据必须保留。下面给出一条保守的顺序，寄存器设置和等待语义是示意。

```text
configure DMA(A, slot0)
start DMA(A) → eventA
configure DMA(B, slot1)
start DMA(B) → eventB
wait eventA, eventB
start TCORE(slot0, slot1, slot2) → eventC
wait eventC
start SCORE(slot2, slot3) → eventD
wait eventD
store slot3 → output
```

这段顺序还隐含一个硬件前提，第二次配置不能覆盖第一次传输尚未锁存的参数。若配置寄存器一直被运行中的 DMA 使用，就得提前等待或换一组配置。数据边说明谁需要谁，配置资源的读写才说明能否安全地把两次启动放得这么近。

```mermaid
sequenceDiagram
  participant H as 控制核
  participant D as DMA
  participant T as TCORE
  participant S as SCORE
  H->>D: 启动 A 和 B 的搬入
  D-->>H: A 完成
  D-->>H: B 完成
  H->>T: 启动矩阵乘
  T-->>H: 中间张量就绪
  H->>S: 启动激活
  S-->>H: 输出就绪
  H->>D: 搬出结果
```

若增加两组轮换缓冲区，下一轮搬入有机会与当前轮计算重叠。但缓冲区的最后一次使用可能发生在异步引擎完成时，早于此时就回收，静态 SSA 上即使显示零使用，硬件仍可能在读。要让存储分配算法看见这段时间，需要把异步完成依赖纳入生命周期分析。

### 给每个资源写一个正例和一个反例

| 概念资源 | 可以研究的合并 | 需要保留的反例 |
| --- | --- | --- |
| `SMEMResource` | 两次相同地址计算，输入不变 | 同一存储经另一个视图被 DMA 改写后重新读取 |
| `ScoreConfigResource` | 两次读稳定配置，中间只改独立的 TCORE 配置 | 两个引擎共享模式寄存器，写一侧改变另一侧 |
| `TcoreConfigResource` | 相同配置且没有触发行为，专用分析可查冗余设置 | 写配置同时锁存参数或发出启动脉冲 |
| `DMAControlResource` | 复用请求长度的纯整数计算 | 设备自主推进产生新的状态值 |
| `MailboxResource` | 复用邮箱槽位地址 | 每次读取都弹出一条消息 |
| `EventResource` | 复用事件编号的纯计算 | 等待同时消费事件，或存在跨核可见性要求 |

将这些资源放到同一张表里，不代表每一行都能用普通 CSE 实现。下面这组配置写就是专用分析的任务。

```text
cfg_reg(mode, 1)
cfg_reg(mode, 2)
score_start()
```

第一次写可以删除，需要同时证明后一次写完整覆盖、没有中间观察、第一次写不触发行为，也不改变后续写的解释。若第一次写是切换寄存器页，第二次写恰好写到了另一页，即使数字地址相同，也不能把第一次写当成死存储。

### 怎样给优化阶段分工？

| 阶段 | 示例 | 适合的机制 |
| --- | --- | --- |
| 一次修改已选中的节点 | 给指令补上已计算好的槽位 | `IRRewriter` |
| 一轮局部形状改写 | 规范确定的参数排列 | Walk |
| 反复化简、融合 | 先简化广播再暴露逐元素融合 | Greedy |
| 确保所有高层指令消失 | 高层算子到允许的设备方言 | Dialect Conversion |
| 全局调度和存储复用 | 分析多个引擎的重叠周期 | 专用分析和算法，再用改写器落地 |
| 寄存器和同步消除 | 检查覆盖、启动和观察点 | 具备硬件语义的专用规则 |

例如下列伪代码先获得一份完整计划，确认容量、对齐、生命周期互不冲突后再统一改写，避免一边遍历一边分配让后来的大张量无处安放。

```cpp
auto intervals = analyzeLifetimeIncludingEvents(getOperation());
auto plan = allocateMemory(intervals, availableSMEM);
if (!plan) return signalPassFailure();
IRRewriter rw(&getContext());
applyAllocation(*plan, rw);
```

如果随后把抽象的设备控制状态下放成普通指针可触及的 MMIO，先前高层的不可寻址保证就要重新审查。资源边界跟随当前 IR 能表达的行为。

## 十六、怎样估算编译成本，怎样下断点？

若每条操作都和此前每一条比较，N 条最多有 `N(N−1)/2` 对。下表只比较寻找候选的规模，假设每条恰好查询一次。

| 操作数 N | 朴素两两比较 | 哈希查询次数 |
| ---: | ---: | ---: |
| 100 | 4,950 | 100 |
| 1,000 | 499,500 | 1,000 |
| 10,000 | 49,995,000 | 10,000 |

在支配树已准备好、键成本有界、散列正常、没有复杂内存查询时，普通纯计算的基础查找接近线性。总成本还要加上支配分析、计算哈希、完整比较区域、沿使用链改写以及递归查询效果的时间。若 R 个不同起始读都横跨 W 条写，每条写又都要分别证明无关，资源比较仍可达到 O(RW)。共享扫描位置只避免重复寻找写，不能让所有读共用一个结论。

驱动器遇到可复用代表就直接采用，有局部贪心的特点。它没有按规则优先级反复创建相反表达式的过程。有限的支配树遍历会结束，但实验一已经说明，结束时未必达到不动点。

### 看 IR，再看统计

```bash
mlir-opt-23 cases.mlir --cse \
  --mlir-print-ir-before-all --mlir-print-ir-after-all \
  --mlir-pass-statistics
```

本地优化构建的统计报告只有表头，不能据此断言零次变换。先比较 `return` 的输入和剩余操作数。支持 LLVM 调试输出的构建还可尝试 `--debug-only=cse`。若准备单步调试，选择带调试符号、与源码匹配的工具，按实验切换断点比每条操作都停一次更容易追踪。

| 输入 | 建议顺序 | 停下时记录什么 |
| --- | --- | --- |
| `cases.mlir` | `CSE::runOnOperation → eliminateCommonSubExpressions → simplify` | 根、分析对象、计数回传 |
| `@swap` | `simplifyOperation → SimpleOperationInfo::getHashValue → isEqual → OperationEquivalence::isEquivalentTo` | 交换输入的哈希与比较，继续找 `compareOperationOperands` |
| `diamond.mlir` | `simplifyRegion → simplifyBlock → ScopedHashTable::insertIntoScope → ScopedHashTableScope` 析构 | 离开 B 后乘法记录何时消失 |
| `reads.mlir` | `hasOtherSideEffectingOpInBetween` | 相邻快速路径与跨写冲突，观察 `writes`、`nextWrite`、`lastScanned` |
| `graph.mlir` | `replaceUsesAndDelete → replaceUsesWithIf` | 哪个输入槽的拥有者已经能在表中找到 |
| `@dead` | `isOpTriviallyDead → eraseDeadOp` | 删除乘法前后加法的使用链 |

### 十三个断点怎样连成一次完整追踪？

假设已有带调试符号的构建，先关闭多线程以便在重复运行时对照同一条路径。不同编译器对匿名命名空间、模板和内联函数的符号打印方式不同，下面列出搜索片段和验证目标；匹配不到时可在对应源码行直接停下。

```bash
gdb --args mlir-opt diamond.mlir --cse --mlir-disable-threading
```

```text
(gdb) rbreak CSEDriver::simplifyRegion
(gdb) rbreak CSEDriver::simplifyOperation
(gdb) run
(gdb) bt
(gdb) info locals
(gdb) continue
```

`bt` 显示当前调用栈，`info locals` 显示局部变量。以下是调试路线，未在本地优化构建上逐个命中这些断点。

| 序号 | 断点搜索片段 | 停下后先回答 |
| ---: | --- | --- |
| 1 | `CSE::runOnOperation` | 当前 Pass 的根是哪个操作？ |
| 2 | `eliminateCommonSubExpressions` | 从 Pass 传入了哪些输出地址？ |
| 3 | `CSEDriver::simplifyRegion` | 本区域有几个块，是否使用支配树？ |
| 4 | `CSEDriver::simplifyBlock` | 缓存何时构造，前一块的缓存还在吗？ |
| 5 | `CSEDriver::simplifyOperation` | 是提前拒绝、插入还是替换？ |
| 6 | `SimpleOperationInfo::getHashValue` | 操作数和结果分别使用什么散列策略？ |
| 7 | `SimpleOperationInfo::isEqual` | 是同一指针还是两个不同实例？ |
| 8 | `OperationEquivalence::isEquivalentTo` | 对换操作数时走了哪条比较路径？ |
| 9 | `ScopedHashTable::insertIntoScope` | `NextForKey` 和 `NextInScope` 分别指向谁？ |
| 10 | `~ScopedHashTableScope` | 退出 B 时，哪条记录被撤销？ |
| 11 | `hasOtherSideEffectingOpInBetween` | 命中旧索引还是扩展扫描？终点是否可能马上销毁？ |
| 12 | `replaceUsesAndDelete` | 哪些槽能改，是否沿无支配分支选择性替换？ |
| 13 | `eraseDeadOp` | 直接区域缓存何时失效，旧指针从何时起不能再用？ |

检查交换律还可以沿 `compareOperationOperands` 查找 `ValueEquivalenceCache::checkCommutativeEquivalent`。如果在 `reads.mlir` 第一对读取处没看到索引扩展，先看是否命中了相邻返回，再继续到跨写入的下一次查询。若要观察游标跨多轮推进，在两次读之间插入前面资源实验里不会冲突的写，并保持各个结果有使用。

### 从一次查找扩展到整条编译流水线

| 往回读的组件 | 能带回 CSE 的问题 |
| --- | --- |
| Triton `compiler.py` | 哪个中间表示阶段运行 CSE？前一个阶段刚刚创造了什么重复结构？ |
| MLIR `InlinerPass.cpp` | 把被调函数体复制到调用点后，哪些常量和索引现在有共同作用域？ |
| `Canonicalizer.cpp` | 哪些恒等式先统一了操作数？哪些上下游需要重新入队？ |
| `RewriteTensorDescriptorToPointer.cpp` | 指针和掩码生成中重复了哪些范围与偏移？ |
| `Combine.cpp` | 哪些生产者因单次使用限制无法融合？ |
| `ReorderBroadcast.cpp` | 重复来自张量内部的复制还是两条独立操作？ |
| `CSE.cpp` | 合并后使用数增加，下一条规则的单次使用前提是否仍成立？ |

最后一行值得反过来思考。先把两个等价生产者合并，同一个结果可能从各用一次变成被用两次；后续依赖唯一用途的原地融合就可能不再匹配。先融合也可能让两支产生不同操作，失去共享机会。评价排列顺序要看实际计算、搬运、活跃区间和最终执行时间，不能只数各个 Pass 分别报告了多少次成功。

想深入时可以继续对照 [上游 CSE 回归测试](https://github.com/llvm/llvm-project/blob/main/mlir/test/Transforms/cse.mlir)、[支配分析实现](https://github.com/llvm/llvm-project/blob/main/mlir/lib/IR/Dominance.cpp) 和 [改写器实现](https://github.com/llvm/llvm-project/blob/main/mlir/lib/IR/PatternMatch.cpp)。先改一项条件再重跑，比如在两条 Load 之间放一个有条件写入的区域，或让两个分支的乘法在入口就有一个活跃的代表。

最后回到开头三组代码。看见重复表达式，依次问 **计算结构能否对上、已有定义能否到达使用处、依赖的状态是否仍然有效**。三项都成立后，再看修改本身会碰到哪些已经入表的对象。平方函数能替换全部使用，图区域实验只改了一条边，内存扫描又必须留下稳定的前驱。这三处选择都能从同一个调试动作看清楚：画出即将改动的边，再圈出下一步算法仍要访问的对象。
