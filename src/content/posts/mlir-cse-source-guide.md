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
description: 从可运行的 MLIR 和 Triton 实验跟读公共子表达式消除，手推支配树、作用域哈希表和读写冲突缓存，解释 Graph Region 的选择性替换、资源可寻址性、显式删除与单次使用检查。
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

## 十、Graph Region 长什么样？直接跑一次部分替换

[MLIR 语言参考](https://mlir.llvm.org/docs/LangRef/#regions) 给出两种区域语义。两者都使用 `Region → Block → Operation` 的容器结构。区别在于拥有区域的操作如何解释其中的顺序和依赖。

| 特征 | SSACFG 控制流区域 | Graph 图区域 |
| --- | --- | --- |
| 非空时的块数 | 一个或多个 | 当前限单块 |
| 同块定义和使用 | 定义在使用之前 | 允许前向引用，仍然单一定义 |
| 文本顺序 | 表达程序顺序 | 本身不规定节点执行顺序 |
| 典型例子 | `func.func` 的函数体 | `builtin.module` 的主体 |

`RegionKindInterface` 用区域编号回答 `getRegionKind` 和 `hasSSADominance`。`HasOnlyGraphRegion` 表示所拥有的区域都采用图语义。一个模块可以把两个函数装在图区域里，而每个函数内部又是普通控制流。两个函数的排列不规定先调用谁。可对照 [Builtin ModuleOp](https://mlir.llvm.org/docs/Dialects/Builtin/#moduleop) 和 [区域接口](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/RegionKindInterface.h)。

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

把 A、B 放入 `RewritePatternSet` 只得到规则集合。下面从同一个输入分别运行两种驱动方式，每次重新构建集合。为隔离调度差异，推演忽略折叠和其他规则。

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

### 例二：结果没错，计算量却增加了

把 `A*B + A*C` 改为 `A*(B+C)`，仍限定普通整数运算。若旧乘积有别的用途，就要保留它们。

| 仍被其他地方使用的旧乘积 | 改写前 | 改写后 | 净变化 |
| --- | ---: | ---: | ---: |
| 无 | 3 | 2 | 少 1 条 |
| 一个 | 3 | 3 | 持平 |
| 两个 | 3 | 4 | 多 1 条 |

同理，`(x+3)+5 → x+8` 若中间结果仍被使用，加法总数不变，但关键依赖链可能变短。把 32 位加法截断成 16 位的工作提前到两个输入，若仍需完整 32 位和，就会同时保留宽加法、窄加法和两个转换。张量布局转换还可能涉及线程间搬运，复制成本要由目标硬件衡量。

矩阵乘法的例子更明显。`T=MatMul(A,B)` 同时供给两个激活函数 ReLU 和 Sigmoid。只把前者与矩阵乘融合，后者仍要 T，可能算两次矩阵乘。若后端支持多输出融合，一次产生 `(T, ReLU(T))` 或两个激活结果，就有机会保留共享。单次使用是低成本的筛选方法。

### 例三：只移动位置也可能破坏支配

原顺序为 `定义 a → mul(a) → sub(a)`。为了贴近减法把定义下移到乘法之后，乘法就提前读了 a。检查所有使用处的支配关系可以支持多个消费者。即便唯一消费者是减法，也还得检查移动后输入是否可用，有没有越过写入或改变执行路径。

回头看 CSE，保留下来的加法对原来的所有用户都产生等价值，普通 SSA 情况下可以全部替换。常量折叠、`x*1 → x` 也是同理。单次使用只表示一个输入槽引用这个值，不能证明指针独占、内存无别名、操作只执行一次，也不能替代对多结果操作其他结果的检查。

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

想深入时可以继续对照 [上游 CSE 回归测试](https://github.com/llvm/llvm-project/blob/main/mlir/test/Transforms/cse.mlir)、[支配分析实现](https://github.com/llvm/llvm-project/blob/main/mlir/lib/IR/Dominance.cpp) 和 [改写器实现](https://github.com/llvm/llvm-project/blob/main/mlir/lib/IR/PatternMatch.cpp)。先改一项条件再重跑，比如在两条 Load 之间放一个有条件写入的区域，或让两个分支的乘法在入口就有一个活跃的代表。

最后回到开头三组代码。看见重复表达式，依次问 **计算结构能否对上、已有定义能否到达使用处、依赖的状态是否仍然有效**。三项都成立后，再看修改本身会碰到哪些已经入表的对象。平方函数能替换全部使用，图区域实验只改了一条边，内存扫描又必须留下稳定的前驱。这三处选择都能从同一个调试动作看清楚：画出即将改动的边，再圈出下一步算法仍要访问的对象。
