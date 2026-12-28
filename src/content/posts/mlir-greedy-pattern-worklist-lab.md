---
author: hqu-little-boy
pubDatetime: 2026-12-27T23:00:00Z
title: 从贪心的 18 分到全局的 38 分：动手追踪 MLIR Pattern 的选择、重试与收敛
featured: false
draft: false
tags:
  - MLIR
  - Triton
  - 编译器
  - 算法
description: 用决策树和布局选择推导贪心的适用边界，再用可编译的 MLIR 23 实验追踪 PatternBenefit、Worklist 与 Rewriter，解释为什么匹配会重试，决策却不会回退。
---

假如第一次选择 9 而不是 8，第二次选择 6 而不是 5，第三次选择 3 而不是 2，哪一步选错了？

只看每次摆在面前的两个数字，没一步算错。可如果目标是三次相加的总分最高，**第一步就已经输了，后两步即使交给一个知道所有答案的人，也救不回来。**

这个区别能帮我们读懂 MLIR（多层次中间表示框架）里一段容易误读的代码：`applyPatternsGreedily`。它会反复尝试局部改写，甚至会重新访问刚刚失败的位置。既然它肯重试，为什么还会错过更好的结果？

## 先画出选了 9 之后再也看不到的部分

贪心算法按某条局部准则做出选择，通常不回头修改先前的决定。这里把准则定死：每次只能沿一条箭头往下走，选箭头上加分最多的那一条。走满三步，比较总分。

图里前两层的方框记累计分，最后一层把同一父节点的两个终点写进一个框里，便于逐个核对。粗线是贪心路径，虚线是最高分路径。

```graphviz
digraph choices {
  graph [bgcolor="transparent", nodesep=0.18, ranksep=0.38]
  node [shape=box, style=rounded, fontsize=13]
  edge [fontsize=12]
  s [label="起点 0"]
  a [label="9"]; b [label="8"]
  c [label="15"]; d [label="14"]; e [label="18"]; f [label="12"]
  g [label="+3 → 18 贪心\n+2 → 17"]
  h [label="+4 → 18\n+1 → 15"]
  i [label="+20 → 38 最优\n+1 → 19"]
  j [label="+2 → 14\n+1 → 13"]
  s -> a [label="+9", penwidth=2]; s -> b [label="+8", style=dashed]
  a -> c [label="+6", penwidth=2]; a -> d [label="+5"]
  b -> e [label="+10", style=dashed]; b -> f [label="+4"]
  c -> g [penwidth=2]; d -> h; e -> i [style=dashed]; f -> j
}
```

从上往下读，贪心得到 `9 + 6 + 3 = 18`。现在换个方向，从最后一步倒着算。走到累计 15 的位置，还能拿 3；走到累计 14 的位置，还能拿 4。于是第一步拿 9 以后，剩下两步最多拿 `max(6 + 3, 5 + 4) = 9`。两条路竟然打平了。

| 第一步 | 第二、三步合起来最多再拿 | 整条路径的上限，而且能达到 |
| --- | --- | ---: |
| +9 | max(6 + 3, 5 + 4) = 9 | 18 |
| +8 | max(10 + 20, 4 + 2) = 30 | 38 |

第一步多拿了 1 分，却把后续最好的机会从 30 分换成了 9 分。净损失是 `21 − 1 = 20`。这里甚至不需要先接受负收益，所有箭头都是正数。

常见的双峰爬山图解释的是另一件事：已经有一个完整方案，只允许一步走到相邻方案，附近都更低，于是停在矮峰。这叫相对于这个**邻域**（一步允许到达的方案集合）的局部最优。决策树里，我们还在拼一个未完成的方案。两种算法都可能错过最高分，但一个卡在邻域里，另一个提前砍掉了整棵子树。

### 把“以后还能拿多少”写进公式

用状态 `s` 表示当前所在的位置，动作 `a` 表示一条可走的边，`R(s,a)` 是边上的分数，`T(s,a)` 是走完到达的状态。`V(s)` 只算**从现在起**最多还能得多少，终点的 `V` 为 0。对这棵有限树：

```text
贪心选的动作 = argmax_a R(s,a)
最优选的动作 = argmax_a [R(s,a) + V(T(s,a))]
V(s)         =    max_a [R(s,a) + V(T(s,a))]
```

`max` 返回最大的数，`argmax` 返回取得这个数的动作。比如起点的 `max` 是 38，取得它的动作是走向 8。三行里的 `a` 都只能在当前合法的动作里选。若改成最小化耗时，就把最大换成最小。

为什么第二行可以只看下一站的一个数？固定第一步后，如果后半条路还能换成更好的，整条路也会更好。这叫**最优子结构**。这棵树具备它，却照样让贪心失败。还缺一个证明：按给定准则选出的第一步，至少与某个最优解相容；在剩余问题上还能重复这个论证。这才是**贪心选择性质**。若允许任意打破平局，证明也要覆盖那些选择。

一个能证明的对照是：在一间教室里安排尽可能多场互不重叠的活动，结束时刻可以接下一场，所有活动都一样算一场。选结束最早的活动 E。取任意最优日程，若第一场是 F，把 F 换成 E，后面的活动都还能照上，因为 E 不比 F 晚结束。场数没减少。删掉已用时间，对剩余活动重复即可。这叫**交换论证**。如果改成按票房求和，换掉 F 可能少赚很多钱，证明就在“场数没减少”这一步失效。

## 什么情况下值得保留第二名？

先在同一棵树上试三种办法。把已经走过、尚未走完的路径叫前缀。

| 方法 | 第一步后保留 | 第二步后保留 | 最后得到 |
| --- | --- | --- | ---: |
| 贪心 | 9 | 15 | 18 |
| 束搜索，宽度 2，按累计分排名 | 9、8 | 18、15 | 38 |
| 从终点倒推最优值 | 两个分支的未来值 9、30 | 四个分支的未来值 3、4、20、2 | 38 |

**束搜索（Beam Search）**把本轮所有保留前缀的下一步放在一起排，只留下前 K 个。这里第二轮的四个分数是 15、14、18、12。如果把累计 12 下面的 `+2` 改成 `+100`，宽度 2 仍旧会丢掉 12，最后错过 112。加宽能让更多候选存活，却没有证明被丢掉的候选一定没用。

**动态规划（DP）**也会丢方案，但依据不同。它把未来完全等价的历史归到同一个状态，只保留该状态的最佳值。刚才的树每个节点只有一个父节点，倒推虽然正确，却没有重复历史可以合并。要看清 DP 真正省在哪里，得让两条路重新相遇。

### 把算子输出的布局当成状态

算子是一次计算，比如矩阵乘法。张量是带形状的多维数据。布局（Layout）规定逻辑元素如何放到存储位置或分配给执行单元。即使形状相同，前一个算子的输出也可能需要重排，后一个算子才能直接使用。

假设 A 有两种实现，B 只接受布局 L2，且各阶段耗时串行相加。下文所有硬件耗时都是教学假设，不是测量结果。μs 表示微秒。

```mermaid
flowchart TD
  S[输入] --> A1["A 输出 L1：2 μs"]
  S --> A2["A 输出 L2：3 μs"]
  A1 --> X["重排到 L2：5 μs"]
  X -->|累计 7| M["同一个状态：轮到 B，输入 L2"]
  A2 -->|累计 3| M
  M --> B["B：2 μs"]
```

到达汇合点之前，不能因为 `2 < 3` 就删掉 L2。到达汇合点之后，反而可以放心删掉累计 7 的方案：对手只花了 3，且此后能接上完全一样的计算。总耗时从 `2 + 5 + 2 = 9` 降到 `3 + 2 = 5`。

把它扩展到一条算子链。`D[i,q]` 表示算完第 i 个算子、输出布局为 q 的最小累计耗时。假设每种实现 k 有固定的输入布局、输出布局和运行时间：

```text
D[i,q] = min over p,k with output(k) = q:
         D[i-1,p] + convert(p, input(k)) + run(i,k)
```

第 0 层只有给定输入布局的代价为 0，其余为正无穷；不允许的转换也记成正无穷。每次写入最小值时，顺手记下获胜的 `(p,k)`，就能从最后一层倒着找回具体实现。下面这段 Python 可以直接运行：

```python
layers = [
    [('A1', 'in', 'L1', 2), ('A2', 'in', 'L2', 3)],
    [('B', 'L2', 'out', 2)],
]
conversion = {('L1', 'L2'): 5}
dp = {'in': 0}
parents = []
for layer in layers:
    nxt, prev = {}, {}
    for p, cost in dp.items():
        for name, src, q, runtime in layer:
            move = 0 if p == src else conversion.get((p, src), float('inf'))
            total = cost + move + runtime
            if total < nxt.get(q, float('inf')):
                nxt[q], prev[q] = total, (p, name)
    dp = nxt
    parents.append(prev)
    print(dp)
q = 'out'
plan = []
for prev in reversed(parents):
    q, name = prev[q]
    plan.append(name)
print(plan[::-1])
```

```text
{'L1': 2, 'L2': 3}
{'out': 5}
['A2', 'B']
```

第二轮先写入 `out: 9`，再用 5 覆盖它，连同前驱一起换掉。若有 N 层、每层最多 L 个前驱布局、K 个实现，查表按常数时间算，转移最多做 `N × L × K` 次。只求分数可滚动保存两层；要还原路径，上面多存了每层的前驱。

现在让 A 的结果还被更远处的 C 读取。两条路交给 B 的都是 L2，可其中一条路还留着 C 要的 L1 副本。此时只记 B 的输入布局就不够了。检验状态设计的好办法是问：**能不能给两个同状态的前缀接上同一段后续操作，保证都合法，且新增耗时相同？** 如果不能，先找漏掉的信息，再谈剪枝。

### 共享资源会让“选最大的”和“选最划算的”分家

SMEM 是片上共享存储。假设容量 100 KB，下面三个张量的使用时间重叠，每个只能整个留下或整个不留，节省的时间可以相加。

| 张量 | 占用 KB | 节省 μs | 每 KB 节省 μs |
| --- | ---: | ---: | ---: |
| A | 60 | 90 | 1.5 |
| B | 50 | 80 | 1.6 |
| C | 50 | 80 | 1.6 |

优先拿 90 只剩 40 KB；选 B 和 C 能省 160。这里按单位容量收益选恰好正确，但把 A 的收益改成 100，它的密度最高，选它仍输给 160。不能切下一部分来填缝，正是 **0-1 背包**中 0 和 1 的含义。

令 `best[c]` 是已处理物品在容量 c 内最多节省的时间。处理一个物品时，比较“不拿”和“拿一次，再用之前的物品填剩余空间”：

```python
best = [0] * 101
for size, gain in [(60, 90), (50, 80), (50, 80)]:
    for c in range(100, size - 1, -1):
        best[c] = max(best[c], best[c - size] + gain)
    print(best[100])  # 依次为 90、90、160
```

为什么倒序？处理 B 时，若正序先把 `best[50]` 更新为 80，再算 `best[100]` 就会读到刚写入的 80，相当于把 B 拿了两次。删掉 C 再跑就能抓到这个错误。容量按字节细分会让表变大；如果各张量只在部分时间存活，还要考虑哪些时段能复用同一地址。

再看分块（Tile）：一次只处理大张量的一块。块越大，有时同一份数据越能重复利用，却可能挤掉第二套缓冲区。双缓冲指计算当前块时，另一块由 DMA（直接内存访问引擎）搬入，下一轮两块交换角色。

```mermaid
flowchart TD
  T[增大分块] --> R[重复读取可能减少]
  T --> M[每块占用增加]
  M --> Q{还能同时放两块吗？}
  Q -->|可以| P[尝试让搬运和计算重叠]
  Q -->|不行| S[单缓冲可能需要串行等待]
  R --> E[比较整批完成时间]
  P --> E
  S --> E
```

假设每块搬运 4 μs、计算 6 μs，三块串行要 30 μs。若引擎独立且没有额外冲突，双缓冲可在 `0–4、4–8、10–14` 搬入三块，在 `4–10、10–16、16–22` 计算，合计 22 μs。注意第三块要等到第一个缓冲区被释放。此时“此前花了几微秒”之外，还可能要记引擎何时空闲、缓冲区何时可写。单独最大化复用率无法回答这些问题。

## 换算法之前，先决定要不要最优性证明

```mermaid
flowchart TD
  A{能证明每步选择安全且可递推吗？} -->|能| G[使用已证明的贪心规则]
  A -->|暂时不能| B{必须证明最优吗？}
  B -->|必须| C{能把等价历史合并成可控数量的状态吗？}
  C -->|能| D[动态规划]
  C -->|不能| E[约束求解或完整搜索]
  B -->|允许近似| F{预算够保留多个前缀吗？}
  F -->|够| H[束搜索并与小规模精确解比较]
  F -->|不够| I[启发式贪心生成可行解]
```

不能证明不代表已找到反例。实际工程中，可以先把小规模输入穷举一遍，找出贪心与最优解第一次分叉的地方。它能推翻错误的普遍结论，不能代替对所有输入的证明。

| 方法 | 做什么、代价在哪里 | 适合试在哪儿 |
| --- | --- | --- |
| 回溯、分支限界 | 回溯逐个试完再撤销；分支限界用乐观界提前排除不可能胜出的分支，最坏仍可能指数增长 | 小图基准、候选不多的融合分组 |
| 整数线性规划（ILP） | 把选择写成整数变量，把目标和约束写成线性式 | 多引擎分工、张量驻留 |
| CP-SAT | 用整数和逻辑约束缩小候选取值范围，再搜索 | 缓冲区地址不重叠、搬运与计算排程 |
| 局部搜索、模拟退火 | 从完整方案改一小步；退火还会按逐渐降低的温度概率接受变差 | 调整已有分块、布局组合 |
| 遗传算法 | 保留一批方案，选择、交叉、变异，反复评估 | 单次评估负担得起的联合调参 |
| 贝叶斯优化 | 从已有测量拟合预测模型，用预测值和不确定性选择下一次测量 | 每次都要编译、上机的内核自动调优 |

例如背包直接写成 `max 90a + 80b + 80c`，约束 `60a + 50b + 50c ≤ 100`，三个变量只取 0 或 1。求解器限时返回一个可行解，不等于证明最优。反过来，若已找到 160，而含 A 的分支最多只能拿 90，就不必展开那一支。求最大值时用于剪枝的上界宁可偏高也不能低估。即使精确求解结束，最优性也只针对给定候选、约束和代价模型。

即时编译（JIT，在运行时编译）尤其要算回本次数。假设快编译用 10 ms，慢搜索用 10 分钟，后者每次运行省 20 μs，额外花费要运行 `(600 − 0.01) / 0.000020 = 29,999,500` 次才抵平。只运行几百次的内核，先用简单规则给出可行解往往更合算。

## 回到 MLIR：谁选择位置，谁选择规则？

IR 是编译器操作的中间表示。MLIR 把计算写成 Operation（简称 Op，操作），把一组相关操作和类型组织成方言（Dialect）。例如 `tt.splat` 属于 Triton 方言，`arith.addf` 属于算术方言。`%a` 是一个值的名字；SSA（静态单赋值）让每个值只有一个定义，可以沿输入追到生产它的操作，也可以沿使用关系找到消费者。

```mlir
%x = tt.splat %a : f32 -> tensor<128xf32>
%y = tt.splat %b : f32 -> tensor<128xf32>
%p = arith.addf %x, %y : tensor<128xf32>
```

`f32` 是 32 位浮点数，`tensor<128xf32>` 是有 128 个这种元素的一维张量。`splat` 把一个标量铺到所有位置。任取位置 i，`%p[i]` 都是 `%a + %b`，于是可以先加再铺：

```mlir
%s = arith.addf %a, %b : f32
%p = tt.splat %s : f32 -> tensor<128xf32>
```

```graphviz
digraph splat {
  graph [bgcolor="transparent", rankdir=TB, nodesep=0.22]
  node [shape=box, style=rounded, fontsize=13]
  subgraph cluster_before {
    label="先铺再加"
    x [label="splat(a)"]; y [label="splat(b)"]; p [label="逐元素 addf"]
    x -> p; y -> p
  }
  subgraph cluster_after {
    label="先加再铺"
    a [label="a"]; b [label="b"]; s [label="标量 addf"]; r [label="splat"]
    a -> s; b -> s; s -> r
  }
}
```

这里比较的是每个位置的值，没改变浮点加法的括号顺序。128 个逻辑元素也不等于硬件一定发出 128 条指令。若 `%x` 还有别的消费者，改写 `%p` 后也不能顺手删掉 `%x`。

把这条局部规则叫作 `SplatCombine`。Pattern（重写模式）以一个根操作为匹配入口，向外检查结构和安全条件，然后修改 IR。这里根是 `arith.addf`，不是最先写出的 `tt.splat`。这段数据依赖可以画成有向无环图，但 MLIR 还能表示循环、控制流和嵌套区域，不能把整个框架限定为只处理无环图。

### 从 Triton 的 Pass 入口分清三件事

Pass 是编译流水线里的一项处理任务，PassManager 负责安排这些任务。对照 [Triton Combine.cpp 的这个版本](https://github.com/triton-lang/triton/blob/edc9cda7e3/lib/Dialect/Triton/Transforms/Combine.cpp#L280-L292)，摘出几行：

```cpp
RewritePatternSet patterns(context);
// 省略其他注册项
patterns.add<CombineAddPtrPattern>(context);
patterns.add<CombineBroadcastMulReducePattern>(context);
patterns.add<RankedReduceDescriptorLoads>(context);
```

`add<T>` 用参数构造类型 T 的规则并交给集合管理。这时还没有扫描 IR。后面的 `applyPatternsGreedily(m, std::move(patterns))` 才选择贪心驱动器；`std::move` 允许把规则集合的所有权转出去。这里的 `SplatCombine` 是教学规则，不是声称该版本注册了这个名字。下面用系统 MLIR 的向量方言做等价结构实验，不需要把 Triton 插进系统工具链。

```mermaid
flowchart TD
  PM[PassManager] --> P[Pass 选择处理范围]
  P --> S[RewritePatternSet 收集规则]
  S --> F[FrozenRewritePatternSet 建立索引]
  P --> D[Greedy Driver 驱动改写]
  D --> W[Worklist 待处理操作]
  W -->|取出一个根| A[PatternApplicator 尝试候选]
  F --> A
  A --> M[matchAndRewrite 检查并改写]
  M --> R[PatternRewriter 修改 IR]
  R --> L[Listener 接收变化通知]
  L -->|更新待处理项| W
```

冻结后的集合组织候选。以原生 C++ 规则为例，`OpRewritePattern<arith::AddFOp>` 声明具体根类型；`OpInterfaceRewritePattern` 按接口（一组操作共同实现的能力）选根；`OpTraitRewritePattern` 按特征（操作声明具备的性质）选根；`MatchAnyOpTypeTag` 允许从任意操作开始，通常要尽早排除无关操作。

假设有两条加法规则、一条指针规则、一条通用规则。取到 `arith.addf` 时，要考虑加法候选和通用候选，不必在这里试只处理 `tt.addptr` 的规则。索引只回答“值得试谁”，不会替你检查两个输入是否都是广播。

**Worklist 决定下一个看哪个操作，PatternApplicator 决定在这个操作上先试哪条规则。** 即使另一位置有优先级 100 的规则，当前位置的优先级 1 也可能先执行。下面用日志把这两层拆开看。

## 实验：只注册两份相同的规则，预测会打印几行

使用 Ubuntu LLVM/MLIR 23.1.8、C++17 和对应开发库。`vector<128xf32>` 是向量类型，不是 Triton 张量；`vector.broadcast` 可以把标量广播到整个向量，也支持某些向量到向量的广播，所以要显式检查源类型。把下面完整程序保存为 `demo.cpp`。

```cpp
#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/Vector/IR/VectorOps.h"
#include "mlir/IR/BuiltinOps.h"
#include "mlir/IR/Verifier.h"
#include "mlir/Parser/Parser.h"
#include "mlir/Transforms/GreedyPatternRewriteDriver.h"
using namespace mlir;

struct Combine : OpRewritePattern<arith::AddFOp> {
  Combine(MLIRContext *ctx, unsigned rank)
      : OpRewritePattern(ctx, rank) {}
  LogicalResult matchAndRewrite(arith::AddFOp op,
                                PatternRewriter &r) const override {
    auto ty = dyn_cast<VectorType>(op.getType());
    if (!ty || !ty.getElementType().isF32()) return failure();
    auto a = op.getLhs().getDefiningOp<vector::BroadcastOp>();
    auto b = op.getRhs().getDefiningOp<vector::BroadcastOp>();
    llvm::errs() << getBenefit().getBenefit() << ": " << op << "\n";
    if (!a || !b || !a.getSource().getType().isF32() ||
        !b.getSource().getType().isF32())
      return r.notifyMatchFailure(op, "expected two scalar broadcasts");
    auto sum = arith::AddFOp::create(r, op.getLoc(), a.getSource(),
                                    b.getSource(), op.getFastmath());
    r.replaceOpWithNewOp<vector::BroadcastOp>(op, ty, sum.getResult());
    return success();
  }
};

int main() {
  MLIRContext ctx;
  ctx.loadDialect<arith::ArithDialect, func::FuncDialect, vector::VectorDialect>();
  auto m = parseSourceString<ModuleOp>(R"mlir(
    func.func @chain(%a: f32, %b: f32, %c: f32) -> vector<128xf32> {
      %x = vector.broadcast %a : f32 to vector<128xf32>
      %y = vector.broadcast %b : f32 to vector<128xf32>
      %z = vector.broadcast %c : f32 to vector<128xf32>
      %p = arith.addf %x, %y : vector<128xf32>
      %q = arith.addf %p, %z : vector<128xf32>
      return %q : vector<128xf32>
    }
  )mlir", &ctx);
  if (!m) return 1;
  RewritePatternSet rules(&ctx);
  rules.add<Combine>(&ctx, 1);
  rules.add<Combine>(&ctx, 10);
  GreedyRewriteConfig config;
  config.setUseTopDownTraversal(false).setMaxIterations(10).setMaxNumRewrites(1000);
  if (failed(applyPatternsGreedily(*m, std::move(rules), config)) ||
      failed(verify(*m))) return 2;
  m->dump();
}
```

在安装了 `g++`、`llvm-config-23`、MLIR 头文件及共享库的环境中运行：

```bash
g++ demo.cpp $(llvm-config-23 --cxxflags --ldflags) -std=c++17 \
  -Wl,-rpath,/usr/lib/llvm-23/lib -lMLIR -lLLVM-23 -o demo
./demo
```

先读 `main`。`MLIRContext` 管理方言等共享信息。`R"mlir(... )mlir"` 是 C++ 原始字符串，里面的 `%p` 和 `%q` 是内外两层加法。解析失败返回 1；驱动器报告失败或最终 IR 没通过结构验证则返回 2。验证器不负责证明数值等价。

再读 `Combine`。`using namespace mlir` 让我们省略命名空间前缀。继承模板把入口限定为浮点加法，`const override` 表示覆盖基类虚函数且不修改规则对象本身，不妨碍通过引用 `r` 改 IR。

1. `dyn_cast<VectorType>` 尝试把结果类型看成向量，失败返回空。新建的标量加法也叫 `arith.addf`，会被这道门挡在日志之前。
2. `getLhs()` 和 `getRhs()` 取得左右输入值。`getDefiningOp<T>()` 只检查直接定义者；若来自函数参数或另一种操作，就拿不到 T。`||` 从左到右短路，先检查 `!a`、`!b` 才能安全读取源类型。
3. `getBenefit()` 先拿到优先级对象，再调用同名方法取出数值。日志放在检查广播之前，因此它记录的是**尝试**，不是成功次数。
4. `create` 在重写器的插入点建立标量加法，保留源位置 `getLoc()` 和浮点运算许可 `getFastmath()`。`replaceOpWithNewOp` 创建相同结果类型的广播，用它替换旧加法的结果并移除旧加法。这里限定普通示例输入，生产规则还应审查其他属性和目标语义。

### 实际输出：为什么是 10、1、10、10？

```text
10: %4 = arith.addf %3, %2 : vector<128xf32>
1: %4 = arith.addf %3, %2 : vector<128xf32>
10: %3 = arith.addf %0, %1 : vector<128xf32>
10: %5 = arith.addf %4, %2 : vector<128xf32>
module {
  func.func @chain(%arg0: f32, %arg1: f32, %arg2: f32) -> vector<128xf32> {
    %0 = arith.addf %arg0, %arg1 : f32
    %1 = arith.addf %0, %arg2 : f32
    %2 = vector.broadcast %1 : f32 to vector<128xf32>
    return %2 : vector<128xf32>
  }
}
```

打印器会重新给 SSA 值编号。尤其注意，第一行的 `%4` 是外层加法的结果，第四行右边的 `%4` 已经是新广播。不要把这些数字当作跨改写稳定的操作 ID。下面沿用输入里的名字描述角色。

| 日志 | 当前根 | 直接输入的定义者 | 发生了什么 |
| --- | --- | --- | --- |
| 1：10 | 外层 q | 加法、广播 | 优先级高的失败，未改 IR |
| 2：1 | 外层 q | 加法、广播 | 低优先级也失败 |
| 3：10 | 内层 p | 广播、广播 | 高优先级成功，不再试 1 |
| 4：10 | 更新后的外层 q | 广播、广播 | 高优先级成功，不再试 1 |

先注册 1 再注册 10，正是为了排除“按书写顺序先试 1”的解释。这里用默认代价模型，原生规则在同一候选列表内按收益优先级稳定排序；不要把同分时的列表顺序当作跨类别、跨版本的语义保证。`PatternBenefit(10)` 没有微秒、周期或百分比单位。

第三行和第四行之间，把中间结果手写出来，省略可能尚未清理的旧广播：

```mlir
%z = vector.broadcast %c : f32 to vector<128xf32>
%s = arith.addf %a, %b : f32
%v = vector.broadcast %s : f32 to vector<128xf32>
%q = arith.addf %v, %z : vector<128xf32>
```

第一轮失败的判断没有错。变化的是 `%q` 左边那条边：原来指向 `addf`，现在指向 `broadcast`。最终算的是 `(a + b) + c`，仍然没有把它改成 `a + (b + c)`。

```mermaid
sequenceDiagram
  participant W as 工作列表
  participant D as 驱动器
  participant R as 重写器
  participant L as 监听器
  W->>D: 外层 q
  D->>D: 10 和 1 都失败
  W->>D: 内层 p
  D->>R: 用新广播替换 p
  R->>L: 插入、修改使用者、删除等通知
  L->>W: 重新考虑 q，移除失效项
  W->>D: 输入已改变的 q
  D->>R: 再做一次标量加法和广播
```

这是按职责画的事件摘要，不是逐条回调日志。实验设定了自底向上的初始遍历，记录到外层先被尝试；这不保证任意程序都按相同次序处理。把 `setUseTopDownTraversal(false)` 改为 `true` 再试：先遇到内层时，外层可能第一次就能成功。比较最终 IR 和尝试次数，比只比较打印编号更有用。

## 沿着源码找出“重试”和“回退”的分界

### 工作列表里还有折叠和死代码消除

从 [GreedyPatternRewriteDriver.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/Utils/GreedyPatternRewriteDriver.cpp) 搜索 `processWorklist`、`isOpTriviallyDead`、`matchAndRewrite`。下面只保留单次处理的关键分支，是伪代码：

```cpp
while (!worklist.empty() && withinRewriteBudget()) {
  Operation *op = worklist.pop();
  if (isOpTriviallyDead(op)) {
    rewriter.eraseOp(op);
    continue;
  }
  if (foldingEnabled && tryFold(op))
    continue;
  for (auto *p : candidatesInPriorityOrder(op)) {
    if (succeeded(p->matchAndRewrite(op, rewriter)))
      break;
  }
}
```

死代码消除（DCE）会删掉结果没人用、又能安全移除的操作。写内存即使没有返回值也可能有可观察效果，不能只数结果的使用次数。折叠（Folding）尝试用已有值、常量等简化操作。实验用函数参数而不是三个常量，并把结果返回，就是为了避免目标计算在匹配前已经消失。

真正的候选调度在 [PatternApplicator.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Rewrite/PatternApplicator.cpp)。先找 `applyCostModel` 看排序，再找 `matchAndRewrite` 看什么时候停止。伪代码里的 `break` 只结束当前根的这次尝试。它不会复制三份 IR，各跑到最后，测完速度再提交最快的那份。被成功替换的旧根甚至已经不存在了。

### 为什么不能先改一半再返回失败？

在驱动器源码里继续搜 `notifyOperationInserted`、`notifyOperationModified`、`notifyOperationErased`。默认模式下，新操作和被修改的操作可进入工作列表；删除要移走失效项，还可能使输入生产者只剩一个用途或完全没用途。作用范围和严格模式会限制哪些操作可以加入。工作列表是待检查的位置集合，不是历史版本库。

例如原地更新一个属性时，先排除没有变化的情况。下列片段假定该属性允许这样更新：

```cpp
if (op->getAttr(name) == attr)
  return failure();
rewriter.modifyOpInPlace(op, [&] {
  op->setAttr(name, attr);
});
return success();
```

`[&]` 让匿名函数按引用使用外部变量。`setAttr` 真正写属性，外层 `modifyOpInPlace` 则让框架知道修改发生了。只裸调 `setAttr`，IR 可能变了，驱动器维护的待办信息却没跟着变。

普通贪心规则的约定是：失败不留下任何修改；`notifyMatchFailure` 在返回失败的同时提供可供调试的原因，不保证默认打印；成功必须真的完成改写，根操作应被更新、替换或删除。先 `eraseOp` 再 `return failure()` 不会自动恢复原操作。实验把所有可能失败的检查放在 `create` 之前，原因就在这里。

### 一个能重试却不能挽救的反例

现在把实验中的两份同规则换成两条相互排斥的规则 A、B。假设都能改同一个根，任一成功都会破坏另一条的条件，后续也没有逆变换。以下耗时和规则均为假设，优先级与耗时是两套量。

```mermaid
flowchart TD
  S["原始 IR：100 μs"] -->|A 优先级 10| A["剩 90 μs"]
  S -->|B 优先级 8| B["剩 92 μs"]
  A -->|C 再省 5| C["贪心终点：85 μs"]
  B -->|D 再省 40| D["另一终点：52 μs"]
```

即使优先级恰好准确预测了第一步能省几微秒，A 还是会赢下第一次匹配，输掉整条路径。再把 85 μs 的 IR 扫十遍也不会自动回到 100 μs 的起点。实验里的第二次机会来自**新 IR 上出现了新的匹配**，这里需要的却是**撤销已经成功的选择**。

放大到多个 Pass，先融合还是先分块、先消除抽象还是先利用抽象做匹配，都可能改变结果。这叫优化阶段排序问题（Phase Ordering）。缩小到两条规则，就是同一个起点出现了两条改写路径。

## 停下来究竟证明了什么？

把一次完整处理记成 F。如果继续处理也没有变化，即 `F(IR) = IR`，就称达到相对于该规则、范围和配置的**不动点**。它和下面几个问题应分开检查：

| 概念 | 要检查的问题 |
| --- | --- |
| 终止性 | 是否所有允许的改写序列最终都会停？ |
| 合流性 | 从同一 IR 分叉后，两边能否继续改写到共同结果？ |
| 局部最优 | 规定的一步邻域内，有没有代价更低的可行方案？ |
| 全局最优 | 整个可行集合里，有没有代价更低的方案？ |

85 和 52 若是两个不同且再也改不动的终点，就展示了不合流。反过来，即使所有路径都终止并汇合到同一个规范形式，也没有证明它运行最快。若邻域还允许换一种分块，而规则根本没有描述分块，不动点甚至不能保证这个邻域内的局部最优。

再把实验的规则倒过来也注册进去：

```mermaid
flowchart LR
  A["add 广播后的两个向量"] -->|先加再铺| B["广播标量和"]
  B -->|拆回逐元素加法| A
```

单向规则每成功一次，向量加法数量就减少一，且不新增向量加法。这给了一个不能无限下降的非负整数。反向规则打破了这个证明。给正向规则更高优先级也无济于事，因为两条规则的根类型不同，根本不在同一次候选竞争里。

示例的 `setMaxIterations(10)` 限制外层迭代，`setMaxNumRewrites(1000)` 限制每轮的改写次数。区域（Region，操作内部容纳代码块的容器）级驱动还可能做区域简化、重新收集操作等工作。只限制外层轮数，挡不住一轮内部不断产生新匹配。预算是保护措施，不是终止性证明；驱动报告未收敛时应处理失败，在 Pass 中可调用 `signalPassFailure()`，不要把截断后的结果称作不动点。

## 哪些任务不该交给贪心驱动器？

Pattern 描述变换，Driver 决定怎样应用。换驱动器之前，先把任务的完成条件写清楚。

| 任务 | 入口 | 完成条件或边界 |
| --- | --- | --- |
| 反复做局部规范化 | `applyPatternsGreedily` | 对指定区域或容器内部迭代；传容器操作不等于把容器本身当根匹配 |
| 从一批指定操作开始 | `applyOpPatternsGreedily` | 以给定操作为种子，注意后续允许加入哪些操作 |
| 按遍历顺序尝试 | `walkAndApplyPatterns` | 不提供贪心工作列表式的反复重试，注意遍历期间的修改限制 |
| 要求目标范围全部合法 | `applyFullConversion` | 按转换目标检查合法性，不能留下未合法化的操作 |
| 只强制消除明确非法项 | `applyPartialConversion` | 未指定是否合法的操作可以保留 |
| 先分析能否合法化 | `applyAnalysisConversion` | 分析可转换性，不提交最终转换 |

例如把张量描述符（一份记录地址、形状、步长等信息的值）拆成指针和多个元数据值，一个旧 SSA 值可能对应多个新值，函数参数和使用者都要协调更新。这时更自然的问题是“目标里还允许描述符吗”，适合看方言转换（Dialect Conversion）的合法性目标、类型转换和操作数映射。转换框架在特定配置下的回滚机制不能套到普通贪心规则上，更不等于按性能回溯搜索。

若真正的问题是“整张图怎么跑得快”，可以把做决定和写回 IR 分开：

```mermaid
flowchart TD
  I[提取依赖、形状、布局和生存期] --> C[生成合法分块、融合与调度候选]
  C --> M[估算计算、搬运、同步和峰值存储]
  M --> S{问题结构}
  S -->|线性链且状态小| D[按布局做 DP]
  S -->|组合多且有时限| B[束搜索]
  S -->|硬约束多| P[整数规划或约束求解]
  D --> R[选定方案后统一写回 IR]
  B --> R
  P --> R
  R --> V[验证、规范化、消除公共子表达式]
```

```cpp
// 架构伪代码，除 IRRewriter 外的业务接口需自行实现。
auto graph = analyzeDependenciesAndLifetimes(module);
auto choices = enumerateLegalImplementations(graph);
auto plan = search(graph, choices, hardwareCostModel);
if (!plan || !checkResourcesAndDependencies(*plan))
  return signalPassFailure();
IRRewriter rewriter(&getContext());
applyPlan(*plan, rewriter);
```

`IRRewriter` 适合在 Pattern 驱动之外主动修改 IR。前面 Python 的 `parents` 就是一个小型方案记录：搜索时只写表，拿到 `['A2', 'B']` 后才真正生成算子。若先生成 A1 并删掉其他候选，再期待下游规则发现 A2，实际上已经回到了贪心。

写回后，规范化把等价写法规整到便于后续处理的形式；公共子表达式消除（CSE）在操作等价、结果可安全复用时避免重复计算。还需分别做结构验证、数值对照和目标硬件计时。它们回答的是三个不同问题：IR 合法吗、计算对吗、真的更快吗？

## 继续读源码：用实验里的四行日志定位

以下链接指向 LLVM 主线，版本间符号和配置可能变化。复现实验时优先对照本机 `/usr/lib/llvm-23/include/mlir/` 下的头文件。

1. [PatternMatch.h](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/PatternMatch.h)：从 `OpRewritePattern` 追到带类型的入口，再找 `PatternBenefit`、`modifyOpInPlace` 和 `replaceOpWithNewOp`。
2. [FrozenRewritePatternSet.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Rewrite/FrozenRewritePatternSet.cpp)：看具体根、接口、特征和任意根如何进入候选集合。试着解释为什么广播操作本身没有打印日志。
3. [PatternApplicator.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Rewrite/PatternApplicator.cpp)：解释为什么 10 先于 1，以及第三行成功后为什么没有另一条 1。
4. [GreedyPatternRewriteDriver.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/Utils/GreedyPatternRewriteDriver.cpp) 和 [配置头文件](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/Transforms/GreedyPatternRewriteDriver.h)：从修改通知追到重新入队，再区分单轮处理与区域迭代，解释第四行从哪里来。
5. [Canonicalizer.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/Canonicalizer.cpp)：看规范化 Pass 怎样收集方言和操作提供的规则，并配置驱动器。
6. [DialectConversion.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/Utils/DialectConversion.cpp)：换一个问题读，追踪合法性检查、值映射和转换失败的处理，而不是寻找运行时间排行榜。

最后回到开头的 9 和 8。评审一条新规则时，可以先写下它成功后会消失的那条边，再问：**哪条后续规则本来要靠这条边才能匹配？** 如果失去的机会比眼下的收益更重要，就该在删除这条边之前比较方案。工作列表能重新检查留下来的图，却不会替你保存那棵已经放弃的子树。
