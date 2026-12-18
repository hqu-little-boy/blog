---
author: hqu-little-boy
pubDatetime: 2026-12-18T02:25:00Z
title: 从 SplatCombine 写起：MLIR 重写规则、死代码清理与分析缓存实战
featured: false
draft: false
tags:
  - Triton
  - MLIR
  - AI编译器
  - C++
  - 教程
description: 用 Triton 和可编译的 MLIR 23 小工具复现一条广播重排规则，从 getResult 越界追到 Trait、接口与贪婪重写，再用计数实验观察旧 splat 的去留和 Analysis 失效时机。
---

把一条只优化浮点加法的规则推广到所有合适的算子，原来能跑的测试突然崩了。

```text
Assertion 'resultNumber < getNumResults() &&
           "Result number is out of range for operation"' failed.
```

修好越界，再给优化前后各加一行统计。输出里已经找不到张量加法了，统计却说还有一个。更奇怪的是，代码里一次也没写删除旧广播，其中一个广播却消失了，另一个还在。

这三个现象可以用同一段程序复现或解释。读完后，你可以自己编译一个 `lab-opt`，对照输出回答三个问题——谁把操作送进规则，谁负责删除旧操作，谁负责更新统计。

[上一篇源码精读](/posts/triton-reorder-broadcast/)从坐标映射讲了两种广播。这里从编写编译器的角度动手，聚焦把一个标量铺满张量的 `splat`。只需要能读基本的 C++ 类、模板和匿名函数。

### 怎么使用这篇教程

[配套实验目录](https://github.com/hqu-little-boy/blog/tree/main/examples/splat-combine)里放了完整的源文件和测试。第一次接触 MLIR，可以只用纸笔沿着第一节的三条路径算一遍，再看第四节的断言。准备写 Pass 时，从第五节开始在本地逐次替换实现。排查实际工程里“结果对了，缓存怎么还不对”时，对照第七、九节读同一份事件日志。

| 想亲手观察的现象 | 实验文件 | 所需环境 |
|---|---|---|
| Triton 自带规则如何处理分支 | `run.py`、`input.mlir` | Python 与 Triton |
| 手动遍历只改一条加法 | `walk.cpp` | MLIR 23 开发包 |
| 特征筛选与贪婪重写 | `lab.cpp` | MLIR 23 开发包 |
| 插入、删除、分析依赖和缓存命中 | `trace.cpp` | MLIR 23 开发包 |
| 自定义操作实现同一接口 | `iface/` | MLIR 23 与 TableGen |
| 自己写的 TTIR 规则支持多结果和常量 | `advanced/` | Triton 源码构建及其配套 LLVM |

以下所有对比都以函数返回值为观察点。只写一段没人使用的加法就开始测试，可能连进入自己规则的机会都没有。第七节会看到原因。

## 一、先跑一张有分支的计算图

编译器把程序表示成便于分析和修改的**中间表示**（IR）。MLIR 是一套支持多个抽象层次的 IR 基础设施。每条操作（Operation，简称 Op）有名字，点号前面是组织相关操作和类型的**方言**（Dialect）。例如 `arith.addf` 是算术方言的浮点加法，`tt.splat` 属于 Triton 方言。这里的 Triton IR 也常简写成 TTIR。

`f32` 是一个 32 位浮点数的类型。`tensor<4xf32>` 是含四个这种数的张量。给 `tt.splat` 一个标量 2，四个位置就都是 2。它描述值的构成，不要求分配四格内存再写四次。

先保存 `input.mlir`。函数的三个返回值让三条路径都能影响外部，避免无用计算提前被删掉。

```mlir
module {
  tt.func @chain(%a: f32, %b: f32, %x: tensor<4xf32>)
      -> (tensor<4xf32>, tensor<4xi1>, tensor<4xf32>) {
    %A = tt.splat %a : f32 -> tensor<4xf32>
    %B = tt.splat %b : f32 -> tensor<4xf32>
    %s = arith.addf %A, %B fastmath<contract> : tensor<4xf32>
    %e = math.exp %s : tensor<4xf32>
    %m = arith.cmpf ogt, %s, %B : tensor<4xf32>
    %p = arith.mulf %A, %x : tensor<4xf32>
    tt.return %e, %m, %p : tensor<4xf32>, tensor<4xi1>, tensor<4xf32>
  }
}
```

每个 `%名字` 指一个**静态单赋值**（SSA）值，在这段代码里都有唯一的定义。等号右边读取的值叫操作数（Operand），左边产生的值叫结果（Result）。函数入口的 `%a` 等是入口基本块的参数。基本块是按顺序排列的一段操作。块参数没有定义它的那条操作。

沿实线读数据。先猜一下，若 `%a = 2`、`%b = 3`、`%x = [1,3,5,7]`，哪条路径必须保留张量计算？

```graphviz
digraph chain {
  node [shape=box,style=rounded]
  a [label="%a = 2"]; b [label="%b = 3"]; x [label="%x = [1,3,5,7]"]
  A [label="%A = splat"]; B [label="%B = splat"]
  s [label="%s = addf"]; e [label="%e = exp"]; m [label="%m = cmpf ogt"]; p [label="%p = mulf"]
  a -> A; b -> B; A -> s; B -> s; s -> e; s -> m; B -> m; A -> p; x -> p
  {rank=same; e; m; p}
}
```

`%s` 四处都是 5，所以 `%e` 四处都是自然指数函数的值 exp(5)。`ogt` 是有序大于，要求两边都不是 NaN（非数）且左边更大。这里 5 大于 3，`%m` 四处都是真。`%p` 却是 `[2,6,10,14]`，一次标量乘法再铺满无法表达这个答案。

保存 `run.py`，使用安装了 Triton 3.9.0 的 Python 运行。本实验只解析和变换 IR，无需启动 GPU。这里调用的是包内部接口。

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

```bash
~/.venvs/triton/bin/python run.py
```

下面是实际输出的函数体，省略了源码位置标记。打印器重新编号很正常，按定义和引用对应即可。

```mlir
%0 = tt.splat %arg0 : f32 -> tensor<4xf32>
%1 = arith.addf %arg0, %arg1 fastmath<contract> : f32
%2 = math.exp %1 : f32
%3 = tt.splat %2 : f32 -> tensor<4xf32>
%4 = arith.cmpf ogt, %1, %arg1 : f32
%5 = tt.splat %4 : i1 -> tensor<4xi1>
%6 = arith.mulf %0, %arg2 : tensor<4xf32>
tt.return %3, %5, %6 : tensor<4xf32>, tensor<4xi1>, tensor<4xf32>
```

请记住两个数。**张量加法从 1 变成 0，广播总数却从 2 变成 3。** 加法两个下游各需要返回张量，乘法还要用原来的 `%A`。把广播条数当作优化成败的唯一标准，会误判这个例子。

把变换前后的数据流放在一起看，可以更清楚地看到两件事：一方面，整条 `addf → exp → cmpf` 计算链都退回到了标量域；另一方面，从逻辑计算次数看，4 元素张量的 `addf` 从 4 次逻辑浮点加法降到了 1 次标量加法加一次结果扩展（实际 GPU 上一个 CTA 有 128 个线程时，标量操作还可能由各线程各自求值再复用寄存器，或通过布局与广播通信完成，因此 IR 里的逻辑次数减少与最终硬件指令数之间还需要结合后端 lowering 看待）。

```graphviz
digraph before_after_chain {
  rankdir=TB
  node [shape=box,style="rounded,filled",fillcolor="#f8fafc"]
  subgraph cluster_before {
    label="优化前：4 处位置各自执行 addf / exp / cmpf"
    color="#94a3b8"
    ba [label="%a : f32"]
    bb [label="%b : f32"]
    bx [label="%x : tensor<4xf32>"]
    bA [label="%A = tt.splat %a\n[2, 2, 2, 2]",fillcolor="#dbeafe"]
    bB [label="%B = tt.splat %b\n[3, 3, 3, 3]",fillcolor="#dbeafe"]
    bs [label="%s = arith.addf\n4 次逻辑加法 → [5,5,5,5]",fillcolor="#fee2e2"]
    be [label="%e = math.exp\n4 次指数",fillcolor="#fee2e2"]
    bm [label="%m = arith.cmpf ogt\n4 次比较",fillcolor="#fee2e2"]
    bp [label="%p = arith.mulf\n[2, 6, 10, 14]",fillcolor="#fef3c7"]
    ba -> bA; bb -> bB
    bA -> bs; bB -> bs
    bs -> be; bs -> bm; bB -> bm
    bA -> bp; bx -> bp
  }
  subgraph cluster_after {
    label="优化后：纯标量链 + 下游叶节点重新铺满"
    color="#16a34a"
    aa [label="%arg0 : f32"]
    ab [label="%arg1 : f32"]
    ax [label="%arg2 : tensor<4xf32>"]
    aA [label="%0 = tt.splat %arg0\n因 mulf 仍引用而保留",fillcolor="#dbeafe"]
    aB_dead [label="原 %B = tt.splat %arg1\n已无使用点，被 DCE 删除",style="rounded,dashed",fillcolor="#f1f5f9"]
    as [label="%1 = arith.addf (标量 f32)\n1 次逻辑加法 → 5.0",fillcolor="#dcfce7"]
    ae [label="%2 = math.exp (标量 f32)",fillcolor="#dcfce7"]
    am [label="%4 = arith.cmpf ogt (标量 → i1)",fillcolor="#dcfce7"]
    as1 [label="%3 = tt.splat %2\n→ tensor<4xf32>",fillcolor="#dbeafe"]
    as2 [label="%5 = tt.splat %4\n→ tensor<4xi1>",fillcolor="#dbeafe"]
    ap [label="%6 = arith.mulf\n张量乘法保留",fillcolor="#fef3c7"]
    aa -> aA; ab -> aB_dead [style=dashed]
    aa -> as; ab -> as
    as -> ae; as -> am; ab -> am
    ae -> as1; am -> as2
    aA -> ap; ax -> ap
  }
}
```

## 二、从一个位置证明推广条件

把铺满同一形状的动作记成 S。在任意合法坐标 i 上，S(a)[i] 都等于 a。假设张量操作 F 在每个位置都按相同的标量规则 f 计算，参数顺序和计算选项保持一致，就能逐行代入。

```text
F(S(a), S(b))[i]
= f(S(a)[i], S(b)[i])    逐元素定义
= f(a, b)                铺满的定义
= S(f(a, b))[i]          恢复原形状
```

证明没有使用加法的交换律，所以减法也可以，但不能调换左右输入。换成一个参数就能解释 `math.exp`，三个参数就能解释融合乘加 `math.fma`。融合乘加在一次最终舍入中计算乘积与加数之和，重建时还要保留这个操作，随手拆成乘法和加法可能改变舍入结果。

把张量计算改写成标量计算称为**标量化**。沿着数据流把广播挪到消费它的计算之后，称为广播下沉（sinking）。先用反例划清它的边界。

| 假设放宽的条件 | 拿四个相同输入做实验 | 哪一步失去依据 |
|---|---|---|
| 允许跨位置读取 | 归约求和把四个 2 合成 8，前缀和得到 2、4、6、8 | 无法单独看位置 i |
| 允许隐式读取执行位置 | 假设四个执行通道分别算 10 加自己的编号 | 同样的显式参数会得到 10、11、12、13 |
| 允许每算一个元素就更新外部计数器 | 返回值一样，计数器可能增加 4 或 1 | 只证明了结果值相等 |
| 只要求一侧铺满 | 第一节的乘法 | 另一侧不能代入固定标量 |
| 允许空张量且标量操作可能出错 | 原来没有位置需要计算，现在可能执行一次整数除零 | 逐点证明没有覆盖新增执行 |

GPU 的 lane 指一组协同执行线程中的一个通道。上表为了直观假设一个位置对应一个通道，实际映射由布局决定。Triton 的 program 是一次程序实例，实例编号可以在不同实例之间变化。若编号已经作为显式标量传给 `tt.splat`，同一实例内依旧可以利用铺满性质。无需证明所有实例拿到相同的值。

把上表中“带副作用的计数器”和“隐式读取通道编号”两个反例画出来，能更直觉地看出为什么“输入全部相同”依然不足以保证可以标量化：

```graphviz
digraph side_effect_and_lane {
  rankdir=TB
  node [shape=box,style="rounded,filled",fillcolor="#f8fafc"]
  subgraph cluster_lane {
    label="反例 A：隐式依赖通道编号 y[i] = x[i] + laneId()"
    color="#d97706"
    l_in [label="均匀输入\n[10, 10, 10, 10]",fillcolor="#dbeafe"]
    l_before [label="逐元素直接计算\n[10+0, 10+1, 10+2, 10+3]\n= [10, 11, 12, 13]",fillcolor="#dcfce7"]
    l_after [label="错误标量化后 splat\n[10+0, 10+0, 10+0, 10+0]\n= [10, 10, 10, 10]",fillcolor="#fee2e2"]
    l_in -> l_before [label="原语义"]
    l_in -> l_after [label="标量化失真",style=dashed]
  }
  subgraph cluster_effect {
    label="反例 B：外部可观察副作用 F(x) { global_counter += 1; return x + 1; }"
    color="#dc2626"
    e_in [label="均匀输入\n[2, 2, 2, 2]",fillcolor="#dbeafe"]
    e_before [label="执行 4 次 F\n输出 [3, 3, 3, 3]\nglobal_counter += 4",fillcolor="#dcfce7"]
    e_after [label="标量执行 1 次 F + splat\n输出 [3, 3, 3, 3]\nglobal_counter += 1",fillcolor="#fee2e2"]
    e_in -> e_before [label="原程序状态"]
    e_in -> e_after [label="状态不等价",style=dashed]
  }
}
```

### 把语义问题交给谁回答

MLIR 提供几种不同的信息来源。混用它们往往会漏掉条件。

| 信息 | 查询示例 | 能回答的问题 |
|---|---|---|
| 属性 Attribute | `add.getFastmath()` | 这一次浮点计算允许哪些放宽 |
| 特征 Trait | `op->hasTrait<OpTrait::Elementwise>()` | 这类操作是否声明逐元素性质 |
| 接口 Interface | `dyn_cast<MemoryEffectOpInterface>(op)` | 能否通过统一方法查询资源读写等效果 |
| 具体数据流 | `v.getDefiningOp<triton::SplatOp>()` | 这个输入在此处是否直接由铺满操作产生 |

`Elementwise` 给出逐元素关系，`Scalarizable` 进一步承诺可以用同一操作的标量形式表达单个元素的计算。反方向构造张量或向量则涉及 `Tensorizable`、`Vectorizable`。在 MLIR 23 中可以直接打开 `include/mlir/IR/OpDefinition.h` 阅读这些声明旁的例子。

在副作用这一层，MLIR 把**内存效果**和**可推测执行性**拆开建模，对应三个常用查询：

- `isMemoryEffectFree(op)`：向 `MemoryEffectOpInterface` 询问是否不产生 `Read`、`Write`、`Allocate`、`Free` 四类资源效果；若操作未实现该接口且没有声明 `NoMemoryEffect`，MLIR 会保守地认为它可能有副作用，绝不会因为“不认识这个算子”就放行。
- `isSpeculatable(op)`：向 `ConditionallySpeculatable` 接口询问能否在原本未必执行的路径上提前求值而不触发未定义行为（例如 `arith.divsi` 没有内存读写，但除数为零会触发未定义行为，因此默认不是无条件 `AlwaysSpeculatable`）。
- `isPure(op)`：同时要求 `isMemoryEffectFree(op) && isSpeculatable(op)`。这里选它作为保守筛选，会主动放弃一些“留在原基本块内、在非空张量上原本安全”的算子，但换来更干净的等价性边界。即便满足 `isPure`，依然不能省掉 `Elementwise` 和 `Scalarizable`。

另一个工程上很容易踩坑的习惯，是“**方言白名单 + 操作名字符串黑名单**”：例如先检查 `dialectName != "arith" && dialectName != "math"`，再判断 `opName.contains("thread") || opName.contains("lane") || opName.contains("warp") || opName.contains("program_id") || opName.contains("reduce") || opName.contains("scan") || opName.contains("shuffle") || opName.contains("broadcast")`。这种写法有两个根本问题：第一，在已经限定只有 `arith` 和 `math` 之后，`thread`/`warp`/`shuffle` 等检查几乎是冗余的；第二，**操作名不能证明操作语义**——一旦将来接入自定义的 `npu.calculate`，只要它内部隐式读取硬件核号却没把 `lane` 写进名字，字符串黑名单就会漏放；反之名字里带 `broadcast` 的算子也未必一定不能在某种结构下重写。因此，“按方言和名字猜测”只能当作接入未知方言前的临时防线，真正可扩充的依据是下面要讲的 `Trait` 与 `Interface`。

顺带一提，为什么还要拒绝 `op->getNumRegions() > 0`？因为像 `scf.if` 这类带区域的操作内部还嵌套着基本块（Block）、隐式捕获的外部 SSA 值、块参数与终结操作（如 `scf.yield`）。仅靠收集外层输入和结果类型重建外层操作，根本无法改写区域内部张量计算和分支控制流：

```graphviz
digraph region_vs_flat {
  rankdir=TB
  node [shape=box,style="rounded,filled",fillcolor="#f8fafc"]
  subgraph cluster_flat {
    label="扁平计算操作：0 个 Region"
    color="#16a34a"
    flat [label="arith.addf %a, %b : tensor<4xf32>\n只有 Operands / Results / Attrs / Properties",fillcolor="#dcfce7"]
  }
  subgraph cluster_nested {
    label="控制流操作：2 个 Region（scf.if）"
    color="#2563eb"
    if_op [label="scf.if %cond -> (tensor<4xf32>)",fillcolor="#dbeafe"]
    subgraph cluster_then {
      label="Then Region (Block)"
      color="#64748b"
      t1 [label="%1 = arith.addf %x, %y\n(捕获外部 SSA 值)"]
      t2 [label="scf.yield %1"]
      t1 -> t2
    }
    subgraph cluster_else {
      label="Else Region (Block)"
      color="#64748b"
      e1 [label="%2 = arith.mulf %x, %y"]
      e2 [label="scf.yield %2"]
      e1 -> e2
    }
    if_op -> t1 [lhead=cluster_then]
    if_op -> e1 [lhead=cluster_else]
  }
}
```

### 一个常见误区，纯计算能推出逐元素吗

考虑两个只接收一个输入的操作。第一个输出每个元素的平方，第二个把整个张量反转。二者都可以没有内存副作用。给它们输入 `[2,2,2,2]`，它们甚至都会给出均匀的输出。如果只靠这种测试，就可能把反转也纳入规则。

换一组输入 `[1,2,3,4]`。第一个位置的平方只读 1，反转后的第一个位置却要读 4。反转保持均匀性这一事实可以单独证明，但“同名标量反转”未必存在。这里区分了三步推理。

1. 对某个操作，是否对所有输入都能写出逐位置的定义？
2. 即便不能，对均匀输入是否仍有单独的恒等式？
3. 即便数学等式成立，方言是否提供合法的目标操作来表示右边？

`Elementwise` 和 `Scalarizable` 让第一条路线可复用。第二条路线常常值得写专门模式。例如转置均匀张量时，直接按转置后的形状重新铺满就行，根本不必造一条标量转置。

```graphviz
digraph point {
  rankdir=TB
  node [shape=box]
  subgraph cluster_a {
    label="逐位置平方"
    a [label="1"]; b [label="2"]; c [label="3"]
    d [label="1"]; e [label="4"]; f [label="9"]
    a -> d; b -> e; c -> f
  }
  subgraph cluster_b {
    label="反转"
    x [label="1"]; y [label="2"]; z [label="3"]
    u [label="3"]; v [label="2"]; w [label="1"]
    {rank=same; x -> y -> z [style=invis,weight=100]}
    {rank=same; u -> v -> w [style=invis,weight=100]}
    x -> w; y -> v; z -> u
  }
}
```

### 如何读一条操作声明

在已有 MLIR 23 开发包的机器上可以直接读定义。`.td` 文件使用 TableGen 描述操作，生成器据此产生 C++ 的方法、特征和部分验证代码。

```bash
inc=$(llvm-config-23 --includedir)
grep -nE 'Arith_AddFOp|Arith_CmpFOp|Arith_AdduiExtendedOp|Elementwise' \
  "$inc/mlir/Dialect/Arith/IR/ArithOps.td"
grep -nE 'Elementwise|Scalarizable' "$inc/mlir/IR/OpDefinition.h"
grep -nE 'isMemoryEffectFree|isSpeculatable|isPure' \
  "$inc/mlir/Interfaces/SideEffectInterfaces.h"
```

从具体操作沿基类向上读，特征常在基类或一组特征里统一声明。`NoMemoryEffect` 说明内存效果，`Pure` 还包含无条件可推测执行的承诺。运行时查询 `isPure(op)` 也能利用依赖当前操作数的可推测执行判断。下面的几个问题可以分别向接口提问。

```cpp
void inspect(Operation *op) {
  llvm::errs() << op->getName()
               << " elementwise=" << op->hasTrait<OpTrait::Elementwise>()
               << " scalarizable=" << op->hasTrait<OpTrait::Scalarizable>()
               << " memoryFree=" << isMemoryEffectFree(op)
               << " speculatable=" << isSpeculatable(op)
               << " pure=" << isPure(op) << "\n";
  if (auto iface = dyn_cast<MemoryEffectOpInterface>(op)) {
    SmallVector<MemoryEffects::EffectInstance> effects;
    iface.getEffects(effects);
    llvm::errs() << "direct effects=" << effects.size() << "\n";
  }
}
```

`getEffects` 返回操作报告的效果实例，可能包括读取、写入、分配、释放。接口查询失败时不能把它等同于拿到了一个空列表。带嵌套区域的操作还可能递归汇总内部效果。若只关心“有没有内存效果”，优先使用已有的工具函数，避免漏掉递归语义。

再考虑整数除法。若一个分支保证除数非零，把除法搬到分支外可能在原本不执行它的路径上触发未定义行为。我们的改写在原根之前插入标量操作，保留它所在的基本块。对非空张量，这与跨分支外提有不同的证明条件。工程上若想放开 `isPure`，应针对具体操作说明哪些输入上行为有定义，空张量如何处理，属性与异常行为能否保留。光凭一个性能测试跑通无法回答这些问题。

## 三、从加法专用规则走到按特征分发

一条**重写模式**（Pattern）描述从哪个操作出发、什么条件下可以改写、改成什么。出发点称为根操作。这里选择加法为根，从两个输入向上找定义。这样一次就能看到两条边。

```cpp
struct SplatCombine : OpRewritePattern<arith::AddFOp> {
  using OpRewritePattern::OpRewritePattern;

  LogicalResult matchAndRewrite(arith::AddFOp op,
                                PatternRewriter &rw) const override {
    auto a = op.getLhs().getDefiningOp<triton::SplatOp>();
    auto b = op.getRhs().getDefiningOp<triton::SplatOp>();
    if (!a || !b)
      return failure();
    auto sum = arith::AddFOp::create(rw, op.getLoc(), a.getSrc(),
                                     b.getSrc(), op.getFastmath());
    rw.replaceOpWithNewOp<triton::SplatOp>(op, op.getType(), sum.getResult());
    return success();
  }
};
```

这是原始 TTIR 规则的核心片段，适用于示例中普通加法。`PatternRewriter` 是驱动器交给规则的编辑工具，能把插入、替换、删除事件告知驱动器。`getLoc()` 保留诊断用的来源位置。`fastmath<contract>` 允许符合条件的浮点运算收缩成融合运算，不能在重建时随意打开或丢掉。若版本还支持额外的舍入属性，需一并处理。

`arith::AddFOp` 是底层 `Operation *` 的类型化包装。`op.getOperation()` 能取回指针。从通用指针出发，`dyn_cast<arith::AddFOp>(raw)` 会检查并在不匹配时给出空包装；`cast` 则要求调用方已经证明类型正确。实际上，MLIR 里所有具体操作类都只是对同一个通用 `Operation *` 指针的轻量值包装（大小只有一个指针），真正的数据统一存放在底层的 `Operation` 对象模型里：

```graphviz
digraph op_object_model {
  rankdir=TB
  node [shape=box,style="rounded,filled",fillcolor="#f8fafc"]
  w1 [label="arith::AddFOp\n(强类型包装)",fillcolor="#dbeafe"]
  w2 [label="math::ExpOp\n(强类型包装)",fillcolor="#dbeafe"]
  w3 [label="triton::SplatOp\n(强类型包装)",fillcolor="#dbeafe"]
  op [label="通用 Operation 对象\n• OperationName (方言 + 名字)\n• Operands (OperandStorage)\n• Results (OpResult / Type)\n• DictionaryAttr + Properties\n• Regions[] / Block* / Location",fillcolor="#dcfce7"]
  w1 -> op [label="仅持有一个 Operation*"]
  w2 -> op [label="TableGen 生成便捷访问器"]
  w3 -> op [label="op.getOperation() 取回"]
}
```

对加法，`getLhs()` 对应 `getOperand(0)`，`getRhs()` 对应 `getOperand(1)`，`op.getType()` 对应 `op->getResult(0).getType()`。一旦从 `OpRewritePattern<arith::AddFOp>` 改成继承 `RewritePattern` 的通用约束版本（例如用 `MatchAnyOpTypeTag()` 匹配任意根，再由 `isPureAndSideEffectFree`、`isIndependentOfThreadOrLane`、`inferScalarResultType` 逐层过滤），`matchAndRewrite` 的参数就从强类型的 `arith::AddFOp` 退化为 `Operation *`，连有没有第 0 个结果、有没有第 2 个操作数都得先动态确认。

### 为什么换了基类就要写构造函数

`using OpRewritePattern::OpRewritePattern` 是 C++11 的**继承构造函数**（Inheriting Constructors）语法。模板参数已经告诉基类用哪个操作名筛选，基类还负责把通用指针转成强类型再调用你的函数。注册时 `patterns.add<SplatCombine>(ctx)` 把参数转交给构造函数。`ctx` 是管理方言、类型等共享对象的 `MLIRContext`。

直接继承 `RewritePattern` 时需要自己显式写出公开构造函数，把你选定的根范围和可选配置封装起来：

```cpp
// 写在对应派生类内部
OnlyAdd(MLIRContext *ctx)
    : RewritePattern(arith::AddFOp::getOperationName(), 1, ctx) {}

ConstraintBasedSplatCombine(MLIRContext *ctx, PatternBenefit benefit = 1)
    : RewritePattern(MatchAnyOpTypeTag(), benefit, ctx) {}
```

`MatchAnyOpTypeTag` 本身是一个空结构体标记，用来选中“匹配任意根操作”的重载（基类对应构造入口常是受保护的，派生类写出公开构造函数封装它，注册端只需传 `&getContext()`）。`PatternBenefit` 则是多条规则竞争同一个根时的相对优先级：在默认匹配策略下，驱动器内的 `PatternApplicator` 会把候选规则按 `PatternBenefit` 从高到低排序依次尝试。它**既不是 GPU 性能代价模型**（`benefit = 3` 不代表算子提速 3 倍），也**无法保证全局先做完规则 A 再做规则 B**。

更重要的是编译期索引开销的差异：`PatternApplicator` 在构建调度表时，会把绑定具体操作名的 `OpRewritePattern<AddFOp>` 放进按 `OperationName` 建索引的桶里，遇到其他操作可以 $O(1)$ 跳过；而 `MatchAnyOpTypeTag()` 会进入全匹配列表，导致工作列表里的每一条 `tt.splat`、`tt.return`、`tt.store` 都要踏入 `matchAndRewrite` 走一遍条件判断。这也是为什么在已知共同语义是“逐元素”时，优先考虑 `OpTraitRewritePattern<OpTrait::Elementwise>` 甚至 `OpInterfaceRewritePattern`，把粗筛工作交给框架。

```mermaid
flowchart TD
  R["待处理的 Operation"] --> N["按名字筛选"]
  R --> T["按 Trait 筛选"]
  R --> I["按 Interface 筛选"]
  R --> U["任意根"]
  N --> A["OpRewritePattern 或指定名字的 RewritePattern"]
  T --> B["OpTraitRewritePattern"]
  I --> C["OpInterfaceRewritePattern"]
  U --> D["RewritePattern 加 MatchAnyOpTypeTag"]
  A --> M["检查本次输入与类型"]
  B --> M
  C --> M
  D --> M
```

固定几种操作时还可以用模板批量注册。假设把通用匹配主体提取成 `combineImpl(Operation *, PatternRewriter &)`，就能保留按名字筛选的优点。

```cpp
template <typename Op>
struct Typed : OpRewritePattern<Op> {
  using OpRewritePattern<Op>::OpRewritePattern;
  LogicalResult matchAndRewrite(Op op, PatternRewriter &rw) const override {
    return combineImpl(op.getOperation(), rw);
  }
};
// 在 runOnOperation 中
patterns.add<Typed<arith::AddFOp>, Typed<arith::MulFOp>>(ctx);
```

当范围本来就由逐元素性质决定时，可以直接用 `OpTraitRewritePattern<OpTrait::Elementwise>`。下一节先看看为什么这样缩小候选仍不能省掉结构检查。

### 对照实现，保持根不变，只更换 C++ 包装

一次改掉根的范围、构造方式和类型推导，很难定位是哪一项引入了错误。先把原规则的主体提取成 `rewriteAdd`，两个版本共用它，实验时只注册其中一个。

```cpp
static LogicalResult rewriteAdd(arith::AddFOp add, PatternRewriter &rw) {
  auto lhs = add.getLhs().getDefiningOp<triton::SplatOp>();
  auto rhs = add.getRhs().getDefiningOp<triton::SplatOp>();
  if (!lhs || !rhs)
    return rw.notifyMatchFailure(add, "expected two splats");
  auto sum = arith::AddFOp::create(rw, add.getLoc(), lhs.getSrc(),
                                   rhs.getSrc(), add.getFastmath());
  rw.replaceOpWithNewOp<triton::SplatOp>(add, add.getType(), sum.getResult());
  return success();
}

struct ByClass : OpRewritePattern<arith::AddFOp> {
  using OpRewritePattern::OpRewritePattern;
  LogicalResult matchAndRewrite(arith::AddFOp op,
                                PatternRewriter &rw) const override {
    return rewriteAdd(op, rw);
  }
};

struct ByName : RewritePattern {
  explicit ByName(MLIRContext *ctx)
      : RewritePattern(arith::AddFOp::getOperationName(), 1, ctx) {}
  LogicalResult matchAndRewrite(Operation *op,
                                PatternRewriter &rw) const override {
    return rewriteAdd(cast<arith::AddFOp>(op), rw);
  }
};
```

两者都能假定根是浮点加法。若把 `ByName` 的构造函数改成任意根，原来的 `cast` 就失去前提，必须先 `dyn_cast` 或改用操作通用接口。只有在这一步扩大候选，`tt.return` 才开始威胁原本安全的索引操作。

读 [PatternMatch.h](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/PatternMatch.h) 时，可以把模板继承和一次实际调用分开画。

```mermaid
classDiagram
  Pattern <|-- RewritePattern
  RewritePattern <|-- OpOrInterfaceRewritePatternBase
  OpOrInterfaceRewritePatternBase <|-- OpRewritePattern
  OpOrInterfaceRewritePatternBase <|-- OpInterfaceRewritePattern
  RewritePattern <|-- OpTraitRewritePattern
  OpRewritePattern <|-- ByClass
  RewritePattern <|-- ByName
```

```mermaid
sequenceDiagram
  participant P as Pass
  participant S as RewritePatternSet
  participant A as 模式选择器
  participant T as 类型化包装层
  participant R as ByClass
  P->>S: add ByClass 并传入 ctx
  S->>T: 构造时记录 arith.addf 和优先级
  P->>A: 交给驱动器调度
  A->>T: 给出名字已匹配的 Operation 指针
  T->>R: 转成 AddFOp 后调用重载
  R-->>A: 返回这次改写的结果
```

按 Trait 分发仍给你 `Operation *`，因为一个性质可以由完全不同的操作共享。按接口分发则能给你一个可以调用公共方法的接口对象。二者都能缩小候选，但进入回调后手里有什么能力并不一样。

### 规则变多以后怎么注册

假设团队只审过六种操作，希望每种操作仍有独立的根索引，又不想维护六份函数体。可以在上面的 `Typed` 基础上做参数包展开。

```cpp
template <typename... Ops>
void populateReviewed(RewritePatternSet &patterns) {
  (patterns.add<Typed<Ops>>(patterns.getContext()), ...);
}

// 在 Pass 内
populateReviewed<arith::AddFOp, arith::SubFOp, arith::MulFOp,
                 arith::CmpFOp, math::ExpOp, math::SqrtOp>(patterns);
```

`typename... Ops` 代表一串类型，括号内的逗号折叠表达式将一次注册展开成多次调用。若把取输入的逻辑也放进模板体，`v` 的类型依赖模板参数时，编译器可能需要 `v.template getDefiningOp<...>()` 消除语法歧义。让公共主体接收普通 `Operation *` 可以减少这类模板细节。

| 方案 | 新增操作需要改哪里 | 开发者承担的证明 |
|---|---|---|
| 加法专用 | 新写规则 | 逐个核对构造器和字段 |
| 批量模板注册 | 扩充审核列表 | 新操作满足公共主体假设 |
| 任意根加动态约束 | 可能无需改注册 | 从零结果、区域到类型逐层防御 |
| 按 Trait 或接口 | 方言声明公共能力 | 验证本次输入和实例属性，信任声明的语义 |

一个实际的选择方法是先问“已知的操作有什么共同点”。若唯一共同点是当前产品只允许这些名字，显式清单最容易审查。若共同点是逐元素语义，而且规则希望覆盖后来新增的操作，按特征匹配更自然。

## 四、断言为什么发生在 dyn_cast 那一行

在任意根版本中，下面一行看起来已经做了动态检查。

```cpp
auto ty = dyn_cast<RankedTensorType>(op->getResult(0).getType());
```

从最里面读。C++ 必须先求出 `getResult(0)`，再取类型，最后才能调用 `dyn_cast`。第一节的 `tt.return` 用了三个操作数，却产生零个 SSA 结果。它向函数调用者返回值，在当前块里没有产生可供下一条指令读取的新值。碰到这种候选，第一步就越界了。仅凭断言不能确定当时是哪条操作，可在取结果前打印 `op->getName()` 和 `op->getNumResults()`。

```cpp
if (op->getNumResults() != 1 || op->getNumOperands() == 0)
  return failure();
auto ty = dyn_cast<RankedTensorType>(op->getResult(0).getType());
if (!ty)
  return failure();
```

排除零输入还能防止一个逻辑漏洞。对 `arith.constant` 遍历所有输入，循环执行零次，“没发现非 splat 输入”照样成立。常量需要单独提取值。多结果也可以有合法优化，例如 `arith.addui_extended` 同时返回和与进位。若要支持它，先为每个结果分别取元素类型，创建一次多结果标量操作，再按原顺序为和与进位各建一个 splat，最后一次 `replaceOp` 传入两项。只替换第一项会丢掉进位的使用者。

### 已经知道类型，为什么还要检查形状

合法 IR 中每个现存 SSA 值都有类型。**秩**（rank）是轴的数量，**形状**（shape）记录各轴长度。知道类型、知道秩、知道每个长度是三件事。

| 类型 | 秩 | 形状 | 解释 |
|---|---:|---|---|
| `f32` | 不适用 | 不适用 | 标量 |
| `tensor<f32>` | 0 | `[]` | 零维张量，有一个元素 |
| `tensor<0xf32>` | 1 | `[0]` | 一维空张量 |
| `tensor<4x8xf32>` | 2 | `[4,8]` | 静态形状 |
| `tensor<?x8xf32>` | 2 | `[?,8]` | 第一个长度运行时确定 |
| `tensor<*xf32>` | 未知 | 未知 | 只知道元素为浮点数 |

前四种张量都是 `RankedTensorType`，最后一种是 `UnrankedTensorType`。对动态二维类型，`getRank()` 是 2，`getDimSize(0)` 是 `ShapedType::kDynamic`。先用 `hasStaticShape()` 再数元素。更宽的 `ShapedType` 也覆盖向量和内存引用，直接拿它当 splat 目标会放得太宽。表中是 MLIR 类型系统能表达的情形，各方言操作另有自己的限制。

创建新操作时，能否**推导**结果类型又是另一个问题。`InferTypeOpInterface` 允许操作根据输入、属性等信息计算结果类型。只给 `f16`，无法猜出 `arith.extf` 想扩到 `f32` 还是 `f64`。只给一个 `f32`，同样推不出 splat 该铺成四格还是八格。这里可以直接利用旧结果。

| 操作 | 拆出标量后的输入 | 从原结果取出的元素类型 |
|---|---|---|
| `arith.addf` | `f32, f32` | `f32` |
| `arith.cmpf` | `f32, f32` | `i1`，一位真假值 |
| `arith.extf` | `f16` | 原目标若为 `tensor<4xf32>`，就取 `f32` |
| `arith.select` | `i1, f32, f32` | `f32`，条件决定选哪个数据值 |

比较语法末尾标注的是被比较的输入类型。若从第一个输入抄结果类型，比较会错成浮点数，选择会错成布尔值。这也解释了为什么初版通用规则会专门写一个 `inferScalarResultType(op)` 去读取 `op->getResult(0).getType()` 再调 `ShapedType::getElementType()`——严格来说它做的是**结果类型标量化**（Result Type Scalarization），一旦前面已经门控了 `RankedTensorType`，直接取 `tensorResTy.getElementType()` 即可，无需保留单独的辅助函数。这张表只说明类型关系，能否进入某条规则还取决于具体版本的特征和输入形式。

把“沿着操作数逆向追 `tt.splat` 找标量源”和“从结果类型顺向取元素类型”画在两张图里，就能把 `SmallVector<Value>` 收集输入与 `cmpf` 标量结果类型推导串成一条线：

```graphviz
digraph usedef_and_type {
  rankdir=TB
  node [shape=box,style="rounded,filled",fillcolor="#f8fafc"]
  subgraph cluster_fma {
    label="SSA Use-Def 逆向收集：getDefiningOp<triton::SplatOp>()"
    color="#16a34a"
    a [label="%a : f32"]
    b [label="%b : f32"]
    c [label="%c : f32"]
    s0 [label="tt.splat → %0",fillcolor="#dbeafe"]
    s1 [label="tt.splat → %1",fillcolor="#dbeafe"]
    s2 [label="tt.splat → %2",fillcolor="#dbeafe"]
    fma [label="math.fma %0, %1, %2\n→ %3 : tensor<4xf32>",fillcolor="#fef3c7"]
    a -> s0; b -> s1; c -> s2
    s0 -> fma; s1 -> fma; s2 -> fma
    fma -> s0 [label="getDefiningOp",style=dashed,color="#16a34a"]
    fma -> s1 [label="getDefiningOp",style=dashed,color="#16a34a"]
    fma -> s2 [label="getDefiningOp",style=dashed,color="#16a34a"]
  }
  subgraph cluster_cmp {
    label="为什么标量结果类型必须看 Result 而不是 Operand"
    color="#2563eb"
    in0 [label="Operand 0\ntensor<4xf32>",fillcolor="#dbeafe"]
    in1 [label="Operand 1\ntensor<4xf32>",fillcolor="#dbeafe"]
    cmp [label="arith.cmpf ogt",fillcolor="#fef3c7"]
    res [label="Result 0\ntensor<4xi1>",fillcolor="#dcfce7"]
    elem [label="tensorResTy.getElementType()\n→ i1 (不是 f32!)",fillcolor="#dcfce7"]
    in0 -> cmp; in1 -> cmp; cmp -> res
    res -> elem [label="提取标量结果类型",style=dashed,color="#2563eb"]
  }
}
```

### 类型检查与数据流检查分开写

```mermaid
flowchart TD
  V["一个已存在的 Value"] --> T["getType"]
  T --> S["标量，例如 i1 或 f32"]
  T --> H["有形状的类型 ShapedType"]
  H --> R["TensorType"]
  H --> O["VectorType 或 MemRefType"]
  R --> K["RankedTensorType"]
  R --> U["UnrankedTensorType"]
  K --> D["维数已知，部分长度运行时给出"]
  K --> F["维数和各轴长度都已知"]
```

把图当作可查询的类型类别，不能由图推断完整的 C++ 继承布局。下面的检查可以用于任意 SSA 值，包括块参数。

```cpp
void describe(Value v) {
  Type t = v.getType();
  if (auto ranked = dyn_cast<RankedTensorType>(t)) {
    llvm::errs() << "rank=" << ranked.getRank()
                 << " element=" << ranked.getElementType() << "\n";
    for (int64_t i = 0; i < ranked.getRank(); ++i) {
      if (ranked.isDynamicDim(i))
        llvm::errs() << "?\n";
      else
        llvm::errs() << ranked.getDimSize(i) << "\n";
    }
  } else if (auto unranked = dyn_cast<UnrankedTensorType>(t)) {
    llvm::errs() << "unknown rank, element="
                 << unranked.getElementType() << "\n";
  }
  if (auto *def = v.getDefiningOp())
    llvm::errs() << "defined by " << def->getName() << "\n";
  else
    llvm::errs() << "block argument\n";
}
```

把第一节的 `%A` 和 `%x` 分别传进去。两者的秩、形状和元素类型完全一样，最后一行一个打印 `tt.splat`，一个打印 `block argument`。这正是只检查类型仍然会误改乘法的原因。

### 动态形状扩展还缺哪条边

系统 Tensor 方言的动态版本可以这样写。`index` 是 MLIR 用于索引和大小的整数类型，`%n` 是运行时传入的长度。

```mlir
func.func @dynamic(%a: f32, %b: f32, %n: index) -> tensor<?xf32> {
  %x = tensor.splat %a[%n] : tensor<?xf32>
  %y = tensor.splat %b[%n] : tensor<?xf32>
  %z = arith.addf %x, %y : tensor<?xf32>
  return %z : tensor<?xf32>
}
```

若已保证执行标量加法安全，可将加法改成 `%s = arith.addf %a, %b : f32`，再用 `tensor.splat %s[%n] : tensor<?xf32>`。原结果类型只告诉我们有一个问号，重建时还要找到 `%n`。如果右边使用另一个参数 `%m`，两个静态类型相同也不能单凭类型推出运行时长度相等。第一版扩展可以只接受动态尺寸列表逐个引用同一 SSA 值的情况。不同值可能相等，那要靠更强的形状分析证明。若长度可能为零，重新检查前面讨论的额外执行问题。

## 五、编译自己的 lab-opt

下面用系统 MLIR 23 的 `tensor.splat` 做独立实验。它对静态形状也能表达铺满，动态维度还可以显式传长度。系统版 `mlir-opt-23` 没有注册这里用的 Triton 方言。Python 包里的 Triton 与本机 LLVM 也可能使用不同的二进制接口，两个实验各自使用自己的工具链。

在 `input.mlir` 所在目录生成输入，保留相同的数据依赖。下面的文本替换只针对本例固定的语法。

```bash
sed -e 's/tt.func/func.func/' -e 's/tt.return/func.return/' \
    -e 's/tt.splat/tensor.splat/' -e 's/f32 -> tensor/tensor/' \
    input.mlir > test.mlir
mlir-opt-23 test.mlir
```

把下面完整代码保存为 `lab.cpp`。**Pass** 是由编译器调度的处理阶段。这里把局部规则 `Combine`、统计张量加法的分析 `TensorAdds`、组织两者的 Pass `Lab` 和命令行入口放在一个文件中，便于下断点。第一次读可以先跳过统计部分。

```cpp
#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/Math/IR/Math.h"
#include "mlir/Dialect/Tensor/IR/Tensor.h"
#include "mlir/IR/PatternMatch.h"
#include "mlir/Interfaces/SideEffectInterfaces.h"
#include "mlir/Pass/Pass.h"
#include "mlir/Tools/mlir-opt/MlirOptMain.h"
#include "mlir/Transforms/GreedyPatternRewriteDriver.h"

using namespace mlir;
namespace {
struct Combine : OpTraitRewritePattern<OpTrait::Elementwise> {
  using OpTraitRewritePattern::OpTraitRewritePattern;

  LogicalResult matchAndRewrite(Operation *op,
                                PatternRewriter &rw) const override {
    if (op->getNumResults() != 1 || !op->getNumOperands() ||
        op->getNumRegions() || op->getNumSuccessors())
      return failure();
    auto ty = dyn_cast<RankedTensorType>(op->getResult(0).getType());
    if (!ty || !ty.hasStaticShape() || ty.getNumElements() == 0 ||
        ty.getEncoding() || !isa<IntegerType, FloatType>(ty.getElementType()))
      return failure();
    auto ns = op->getName().getDialectNamespace();
    if ((ns != "arith" && ns != "math") ||
        !op->hasTrait<OpTrait::Scalarizable>() || !isPure(op) ||
        !op->getDiscardableAttrDictionary().empty())
      return failure();

    SmallVector<Value> args;
    for (Value v : op->getOperands()) {
      auto s = v.getDefiningOp<tensor::SplatOp>();
      if (!s)
        return rw.notifyMatchFailure(op, "expected a direct splat");
      if (s.getType() != ty.clone(s.getInput().getType()))
        return failure();
      args.push_back(s.getInput());
    }

    Operation *inner = mlir::clone(rw, op, TypeRange{ty.getElementType()}, args);
    rw.replaceOpWithNewOp<tensor::SplatOp>(op, ty, inner->getResult(0));
    return success();
  }
};

struct TensorAdds {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(TensorAdds)
  unsigned count = 0;
  explicit TensorAdds(Operation *root) {
    root->walk([&](arith::AddFOp a) {
      if (isa<RankedTensorType>(a.getType()))
        ++count;
    });
    llvm::errs() << "construct " << count << "\n";
  }
};

struct Lab : PassWrapper<Lab, OperationPass<ModuleOp>> {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(Lab)
  StringRef getArgument() const override { return "lab-reorder-broadcast"; }
  StringRef getDescription() const override { return "Sink splats and trace analysis"; }

  void runOnOperation() override {
    unsigned before = getAnalysis<TensorAdds>().count;
    RewritePatternSet patterns(&getContext());
    patterns.add<Combine>(&getContext());
    if (failed(applyPatternsGreedily(getOperation(), std::move(patterns)))) {
      signalPassFailure();
      return;
    }
    unsigned cached = getAnalysis<TensorAdds>().count;
    getAnalysisManager().clear();
    unsigned fresh = getAnalysis<TensorAdds>().count;
    llvm::errs() << "before=" << before << " cached=" << cached
                 << " fresh=" << fresh << "\n";
  }
};
} // namespace

int main(int argc, char **argv) {
  DialectRegistry registry;
  registry.insert<func::FuncDialect, arith::ArithDialect,
                  math::MathDialect, tensor::TensorDialect>();
  PassRegistration<Lab>();
  return failed(MlirOptMain(argc, argv, "Splat lab\n", registry));
}
```

以下命令使用 Linux 上的 LLVM 和 MLIR 23 开发包及共享库。`llvm-config-23` 给出安装路径，`-I` 用于找头文件，`-L` 用于链接，`rpath` 让运行时也能找到对应的库。

```bash
p=$(llvm-config-23 --prefix)
clang++-23 -std=c++17 -I"$p/include" lab.cpp -L"$p/lib" \
  -Wl,-rpath,"$p/lib" -lMLIR -lLLVM -o lab-opt
./lab-opt --lab-reorder-broadcast --verify-each test.mlir > out.mlir
cat out.mlir
```

标准错误流会打印三行。重定向后 `out.mlir` 里只有 IR，可以继续输入其他工具。

```text
construct 1
construct 0
before=1 cached=1 fresh=0
```

### 按实际执行顺序读代码

1. `DialectRegistry` 告诉解析器认识哪些方言。`PassRegistration<Lab>()` 注册命令行参数，`MlirOptMain` 提供解析、执行和打印。注册规则和注册 Pass 发生在不同位置。
2. `PassWrapper` 给自定义类补齐 Pass 框架需要的基础行为。`OperationPass<ModuleOp>` 指定当前处理单位是模块。宏为本文件内部定义的类提供类型标识。
3. `runOnOperation()` 取得当前模块的统计，建立 `RewritePatternSet`。`std::move` 把规则集交给贪婪驱动器，后者不断尝试局部变换。
4. `Combine` 的根已按逐元素特征筛过。它仍排除带区域（Region，容纳基本块的嵌套结构）和后继块（Successor，控制流可以跳往的块）的操作。以 `scf.if` 为例，两个分支里还有自己的指令和返回路径，简单换输入输出无法处理这些结构。
5. `SmallVector<Value>` 用内联空间存放少量值句柄。循环沿**使用到定义**的方向反查每个生产者，只接受直接铺满。`ty.clone(...)` 在这里构造换了元素类型的张量类型，用它核对输入形状，同时允许比较的输入和结果有不同的元素类型。
6. `mlir::clone` 是另一个层次的复制，按原操作创建带新结果类型和新输入的操作。最后用原始完整结果类型铺回去，替换根。这时才返回成功。

```mermaid
flowchart TD
  A["逐元素候选"] --> B{"单结果、有输入、无嵌套和后继？"}
  B -->|是| C{"静态非空、支持的结果类型？"}
  C -->|是| D{"允许的方言、可标量化、纯计算、属性可处理？"}
  D -->|是| E{"每条边都能取到同形状的 splat 来源？"}
  E -->|是| F["克隆标量操作"]
  F --> G["铺回原类型并替换根"]
  B -->|否| H["保持 IR 原样"]
  C -->|否| H
  D -->|否| H
  E -->|否| H
```

### 把核心规则接回 TTIR

在已有的 `ttir-opt` 工程中，保留对应版本的 Triton 头文件、方言注册和原来的 `registerReorderBroadcastPass()`。将 `Combine` 里的 `tensor::SplatOp` 两处换成 `triton::SplatOp`，两处 `s.getInput()` 换成 `s.getSrc()`。若所用版本没有相同的 `getType()` 便捷方法，可以用 `s->getResult(0).getType()`。在原 Pass 的 `runOnOperation` 注册 `patterns.add<Combine>(&getContext())`，保留驱动器失败处理，描述改为 `Move tt.splat after scalarizable elementwise operations`。实验用统计和第二个 `main` 无需搬入。

本节后半部分会用 Triton 自己的构建产物把这个版本继续扩展到多结果和常量，并用独立的 `ttir-opt` 运行。

### 为什么不直接复制所有属性

可以把 `OperationState` 看成建造操作前填写的参数表。对一个已确认能通过属性完整重建的简单操作，下面展示等价的构建思路：

```cpp
OperationState state(op->getLoc(), op->getName());
state.addOperands(args);
state.addTypes(ty.getElementType());
state.addAttributes(op->getAttrs());
Operation *inner = rw.create(state);
```

```graphviz
digraph op_state {
  rankdir=LR
  node [shape=box,style="rounded,filled",fillcolor="#f8fafc"]
  st [label="OperationState (临时构造描述)\n• Location: op->getLoc()\n• Name: op->getName()\n• Operands: scalar args\n• ResultTypes: {i1}\n• Attrs: predicate = ogt",fillcolor="#dbeafe"]
  cr [label="rw.create(state)\n分配内存并插入当前 Block",fillcolor="#fef3c7"]
  op [label="已插入 IR 的标量 Operation\n%r = arith.cmpf ogt, %a, %b : f32",fillcolor="#dcfce7"]
  st -> cr -> op
}
```

`state` 本身还没插入 IR，`create` 才执行插入。只保留操作名会丢失 `cmpf` 的比较谓词（`ogt` 与 `olt` 分别表示有序大于和有序小于）或 `addf` 的 `fastmath` 标记。但更深一层的问题在于：**现代 MLIR 把操作固有字段放进了 Properties，而不是全部存成 `DictionaryAttr`**。`Properties` 直接以紧凑的 C++ 结构体尾随存储在 `Operation` 内部实现 $O(1)$ 字段读取；`op->getAttrs()` 只会汇总属性字典视图（并按需合成部分兼容属性），未必覆盖所有需要原样保留或随结果类型调整的固有字段。`mlir::clone(rw, op, types, args)` 会按操作的底层克隆协议把固有 Properties 与属性一并处理，避免为每个操作手写重建逻辑。

克隆仍有语义边界。张量类型的 encoding 可以描述布局，discardable attributes（可丢弃属性）是附加在操作上的外部标注。描述张量各轴的提示移到标量上就失去了轴。实验遇到带编码的结果或根上有附加属性时保守退出。[Triton 这份源码](https://github.com/triton-lang/triton/blob/edc9cda7e34c5d7c78fe8185a6b981942ba130fa/lib/Dialect/Triton/Transforms/ReorderBroadcast.cpp)里的 `expandElementwiseResults` 则专门把 `tt.contiguity`、`tt.divisibility` 和 `tt.constancy` 从内部操作移到扩展结果上。该源码还识别元素完全相同的稠密常量，并处理多结果。固定提交与本机 Python 包应分开看待。

例如 `arith.constant dense<2.0> : tensor<4xf32>` 没有 `tt.splat` 生产者。要支持它，可以先用 `matchPattern(v, m_Constant(&attr))` 提取 `DenseElementsAttr`，检查 `attr.isSplat()`，记下标量常量属性。等所有输入检查完，再创建相应标量常量。若想继续穿过任意计算链证明每个元素相同，就进入了**一致性分析**的范围，需要规定哪些操作保持一致性、分支合流如何处理以及何时放弃判断。

### 真正编译一份使用 tt.splat 的通用规则

先确定两项要突破的限制。`arith.subf dense<2.0>, splat(x)` 里常量也是均匀的，必须把它放在标量减法的左侧。`arith.addui_extended` 计算无符号加法，分别产生截断后的和与表示进位的布尔值，两个结果都需要接回原来的使用者。

下面的输入保存在 `advanced/cases.mlir`。第三个函数刻意让左边先匹配常量，右边才失败，检查是否在失败前就插入了新操作。

```mlir
module {
  tt.func @carry(%a: i32, %b: i32) -> (tensor<4xi32>, tensor<4xi1>) {
    %x = tt.splat %a : i32 -> tensor<4xi32>
    %y = tt.splat %b : i32 -> tensor<4xi32>
    %s, %c = arith.addui_extended %x, %y : tensor<4xi32>, tensor<4xi1>
    tt.return %s, %c : tensor<4xi32>, tensor<4xi1>
  }
  tt.func @constant(%a: f32) -> tensor<4xf32> {
    %x = tt.splat %a : f32 -> tensor<4xf32>
    %k = arith.constant dense<2.0> : tensor<4xf32>
    %r = arith.subf %k, %x : tensor<4xf32>
    tt.return %r : tensor<4xf32>
  }
  tt.func @vary(%x: tensor<4xf32>) -> tensor<4xf32> {
    %k = arith.constant dense<2.0> : tensor<4xf32>
    %r = arith.subf %k, %x : tensor<4xf32>
    tt.return %r : tensor<4xf32>
  }
}
```

对第一个函数，取容易手算的 8 位版本来理解进位。250 加 10 等于 260，低八位是 4，进位是 1。若两个输入都是四份重复的数，结果分别是四个 4 和四个真。输入文件使用 32 位，原理相同。先做一次标量扩展加法，再把它的两个结果各自扩展，能保持结果之间的对应关系。

```graphviz
digraph carry {
  node [shape=box,style=rounded]
  a [label="%a : i32"]; b [label="%b : i32"]
  add [label="arith.addui_extended"]
  sum [label="结果 0 · i32"]; flag [label="结果 1 · i1"]
  s [label="splat → tensor<4xi32>"]; c [label="splat → tensor<4xi1>"]
  ret [label="tt.return"]
  a -> add; b -> add; add -> sum; add -> flag; sum -> s; flag -> c
  s -> ret [label="第 0 项"]; c -> ret [label="第 1 项"]
}
```

下面是 [tt.cpp](https://github.com/hqu-little-boy/blog/blob/main/examples/splat-combine/advanced/tt.cpp) 中完整的匹配与改写主体。先读到 `constants.emplace_back` 停下来，确认这一段没有任何 IR 写入。

```cpp
struct Combine : OpTraitRewritePattern<OpTrait::Elementwise> {
  using OpTraitRewritePattern::OpTraitRewritePattern;
  LogicalResult matchAndRewrite(Operation *op,
                                PatternRewriter &rw) const override {
    if (!op->getNumResults() || !op->getNumOperands() ||
        op->getNumRegions() || op->getNumSuccessors())
      return failure();
    auto ns = op->getName().getDialectNamespace();
    if ((ns != "arith" && ns != "math") ||
        !op->hasTrait<OpTrait::Scalarizable>() || !isPure(op) ||
        !op->getDiscardableAttrDictionary().empty())
      return failure();

    auto first = dyn_cast<RankedTensorType>(op->getResult(0).getType());
    if (!first || !first.hasStaticShape() || first.getNumElements() == 0)
      return failure();
    auto accepts = [&](Type type) {
      auto t = dyn_cast<RankedTensorType>(type);
      return t && !t.getEncoding() && t.getShape() == first.getShape() &&
             isa<IntegerType, FloatType>(t.getElementType());
    };
    SmallVector<Type> types;
    for (Type t : op->getResultTypes()) {
      if (!accepts(t))
        return failure();
      types.push_back(cast<RankedTensorType>(t).getElementType());
    }

    SmallVector<Value> args(op->getNumOperands());
    SmallVector<std::pair<unsigned, TypedAttr>> constants;
    for (auto [i, v] : llvm::enumerate(op->getOperands())) {
      if (!accepts(v.getType()))
        return failure();
      if (auto s = v.getDefiningOp<triton::SplatOp>()) {
        args[i] = s.getSrc();
        continue;
      }
      DenseElementsAttr dense;
      if (!matchPattern(v, m_Constant(&dense)) || !dense.isSplat())
        return rw.notifyMatchFailure(op, "expected uniform input");
      auto attr = dyn_cast<TypedAttr>(dense.getSplatValue<Attribute>());
      if (!attr || !arith::ConstantOp::isBuildableWith(attr, attr.getType()))
        return failure();
      constants.emplace_back(i, attr);
    }

    for (auto [i, attr] : constants)
      args[i] = arith::ConstantOp::create(rw, op->getLoc(), attr).getResult();
    Operation *inner = mlir::clone(rw, op, types, args);
    SmallVector<Value> replacements;
    for (auto [type, value] :
         llvm::zip_equal(op->getResultTypes(), inner->getResults())) {
      auto s = triton::SplatOp::create(rw, op->getLoc(), type, value);
      replacements.push_back(s.getResult());
    }
    rw.replaceOp(op, replacements);
    return success();
  }
};
```

**第一遍，收集结果规格。** 要求至少一个结果，因此能安全取第一个结果的形状。随后每个输入和结果独立核对形状、编码、元素类型。这里仅接收整数与浮点数，结果用 `types` 按原序保存。比较与进位测试依赖“形状必须一致、元素类型允许不同”这一点。

**第二遍，给每个操作数留位。** `SmallVector<Value> args(n)` 立即产生 n 个空句柄，`reserve(n)` 只扩容量、长度保持不变。若把前者换成后者再写 `args[i]`，就又引进一个越界。另一个容易混淆的写法 `SmallVector<Value, 4>` 中 4 只是内联存储容量，既不预填四项也不限制最多四项。

`llvm::enumerate` 把序号和值一起交给循环。直接 splat 占据自己的槽。`m_Constant` 是匹配常量的工具，`DenseElementsAttr` 描述稠密元素集合，`isSplat()` 体现这里需要的每个元素都相同。`getSplatValue` 取出那个重复的值，`TypedAttr` 让我们还能取得它的标量类型。`isBuildableWith` 在改写前检查它能否用算术常量表示。

| 遍历进度 | `args[0]` | `args[1]` | 待创建常量 | 已改动 IR 吗 |
|---|---|---|---|---|
| 开始处理 `@constant` | 空 | 空 | 无 | 否 |
| 发现左侧常量 | 空 | 空 | 第 0 项为 2.0 | 否 |
| 发现右侧 splat | 空 | `%a` | 第 0 项为 2.0 | 否 |
| 所有检查通过 | 新标量常量 | `%a` | 已处理 | 是 |

若先把所有 splat 来源压入数组，最后再追加常量，`2 - a` 就会变成 `a - 2`。取 `a=5`，结果从负三变成正三，即使验证器通过也能发现错误。`@vary` 的第二个输入是块参数，执行到第三行之前就返回失败，临时容器离开作用域，没有需要撤销的 IR。

**第三遍，统一创建与替换。** `zip_equal` 让原始结果类型和标量结果按相同下标配对，要求两段序列长度相等。`replaceOpWithNewOp` 适合一个新操作接管原根的全部结果。这里两个新 splat 各提供一项，所以先收集，再用 `replaceOp(op, replacements)` 同时接回。若只需要和、不用进位，未被使用的那条 splat 可由后续清理移除，标量加法本身仍可能需要保留。

### 构建与版本排错

配套脚本针对本机 ARM64、已完成的 Triton 源码构建和同套 LLVM 静态库。先在实验目录执行以下命令。其他机器请按实际位置设置三个路径。没有这些源码产物时，仍可先完成系统 MLIR 23 实验。

```bash
cd advanced
export TRITON_SRC="$HOME/git/triton"
export TRITON_BUILD="$TRITON_SRC/debug"
export LLVM_ROOT="$HOME/.triton/llvm/llvm-ubuntu-arm64"
"$LLVM_ROOT/bin/llvm-config" --version
bash build.sh
./ttir-opt --lab-reorder-broadcast --verify-each cases.mlir > out.mlir
FileCheck-23 check.txt < out.mlir
./ttir-opt --lab-reorder-broadcast ../input.mlir
```

这里实际用到的链接命令如下。`TritonIR.dir` 提供方言对象文件，`debug/include` 提供构建阶段生成的头文件。链接组允许链接器反复查找静态库间的依赖。为了让实验容易复现，脚本列入了配套的 MLIR 与 LLVM 库，正式工程应通过自己的构建目标管理依赖。

```bash
#!/usr/bin/env bash
set -eu
T=${TRITON_SRC:-$HOME/git/triton}
B=${TRITON_BUILD:-$T/debug}
L=${LLVM_ROOT:-$HOME/.triton/llvm/llvm-ubuntu-arm64}
"$L/bin/clang++" -std=c++20 -fno-rtti -fno-exceptions \
  -I"$T/include" -I"$B/include" -isystem "$L/include" tt.cpp \
  "$B"/lib/Dialect/Triton/IR/CMakeFiles/TritonIR.dir/*.o \
  -Wl,--start-group "$L"/lib/libMLIR*.a "$L"/lib/libLLVM*.a -Wl,--end-group \
  -lpthread -ldl -lz -lzstd -lm -o ttir-opt
```

这次实际构建遇到两个很有教学价值的报错。

- `no member named 'clone' in namespace 'mlir'`。这里用的自由函数需要显式包含 `mlir/Dialect/Utils/StructuredOpsUtils.h`。不能依赖另一套头文件恰好间接包含它。另一个 `rw.clone(*op)` 是成员函数，不能原样接收这里的新类型和新操作数列表。
- `Using TypeID on a class with an anonymous namespace`。匿名命名空间允许两个编译单元各自定义同名类，只按打印出的类型名区分可能冲突。给 `TensorAdds` 等内部分析类加入 `MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(TensorAdds)`，让类型有明确身份。某套构建没报出这个问题，不能说明另一套开启检查的构建也会接受。

本机实际输出如下。留意第二个函数的减法顺序和第三个函数留下的张量常量。

```mlir
module {
  tt.func @carry(%arg0: i32, %arg1: i32) -> (tensor<4xi32>, tensor<4xi1>) {
    %sum, %overflow = arith.addui_extended %arg0, %arg1 : i32, i1
    %0 = tt.splat %sum : i32 -> tensor<4xi32>
    %1 = tt.splat %overflow : i1 -> tensor<4xi1>
    tt.return %0, %1 : tensor<4xi32>, tensor<4xi1>
  }
  tt.func @constant(%arg0: f32) -> tensor<4xf32> {
    %cst = arith.constant 2.000000e+00 : f32
    %0 = arith.subf %cst, %arg0 : f32
    %1 = tt.splat %0 : f32 -> tensor<4xf32>
    tt.return %1 : tensor<4xf32>
  }
  tt.func @vary(%arg0: tensor<4xf32>) -> tensor<4xf32> {
    %cst = arith.constant dense<2.000000e+00> : tensor<4xf32>
    %0 = arith.subf %cst, %arg0 : tensor<4xf32>
    tt.return %0 : tensor<4xf32>
  }
}
```

### 还能不能支持一部分输入本来就是标量

先看一个合法的混合输入。`arith.select` 可以用一个标量条件选择整个张量。若两路都是铺满，条件可直接复用。

```mlir
// 输入
%t = tensor.splat %a : tensor<4xf32>
%f = tensor.splat %b : tensor<4xf32>
%v = arith.select %cond, %t, %f : tensor<4xf32>

// 候选结果
%s = arith.select %cond, %a, %b : f32
%r = tensor.splat %s : tensor<4xf32>
```

这里 `%cond` 是一个 `i1`，决定整条数据路径。若变成每个位置各有一位的 `tensor<4xi1>`，就要证明它也均匀。一个变化的条件可以让两个均匀分支交替出现。处理这种扩展时要按操作的参数位置检查，比如只放行选择操作的第 0 项，要求标量条件为 `i1`。当前两个通用实现都保守拒绝标量条件。不能把“遇到非张量就直接塞进参数列表”推广到所有方言，尺寸、轴、地址和掩码有各自的规则。

最后再看广播的另一种形式。若 `A` 的形状是 `[4,1]`，沿第二轴扩成 `[4,8]`，每一行内部相同，行与行仍可能不同。平方可以回到 `[4,1]` 做，不能回到一个标量。若第二个输入来自 `[1,8]`，它沿另一个方向变化，两个输入没有共同的小形状可以直接逐位置相加。要扩展到 `tt.broadcast`，下一步要证明的是输入坐标映射能否共用。

## 六、验证器、返回值和改写边界

`verify` 无法解析时，先包含 `mlir/IR/Verifier.h` 并使用 `mlir::verify(op)`。若编译通过而链接报未定义符号，检查是否链接了 `MLIRIR` 或包含它的共享库。

理解验证器在编译器优化中的位置，最稳妥的方法是把**编译器变换的正确性拆成三道完全不同的防线**：

```mermaid
flowchart LR
  L1["第一层：IR 结构合法性<br/>mlir::verify<br/>类型、操作数数量、Trait、必须属性"]
  L2["第二层：语义等价性<br/>Elementwise + Scalarizable + isPure<br/>保序、保 FastMath、无新 UB"]
  L3["第三层：优化收益性<br/>Cost Model<br/>标量化 vs SIMT 向量化、寄存器寿命"]
  L1 --> L2 --> L3
```

验证器只守第一层。把合法的 `ogt` 换成合法的 `olt`、`addf` 换成 `mulf`，`mlir::verify` 照样返回成功，2 和 3 的比较结果却完全反过来了。

不要在普通 Pattern 中把下面的代码当作“试探 + 回滚”机制：

```cpp
// 反例
Operation *tmp = rw.create(state);
if (failed(mlir::verify(tmp))) {
  rw.eraseOp(tmp);
  return failure();
}
```

插入和删除已经向驱动器发出了修改通知，普通的 `PatternRewriter` 并不提供事务式回滚，验证失败还可能产生错误诊断；在开启 `MLIR_ENABLE_EXPENSIVE_PATTERN_API_CHECKS` 的调试构建里，这种“返回 `failure()` 却改动过 IR”的行为会直接触发断言失败。[重写契约](https://mlir.llvm.org/docs/PatternRewriter/)要求**Match 阶段只读检查、Rewrite 阶段确定修改并返回 `success()`**。把所有可能拒绝候选的条件放到创建之前，成功时必须实际更新、替换或删除根。调试期让 `--verify-each` 检查阶段输出，再用语义测试检查值。

```mermaid
flowchart TD
  subgraph Anti["反例：试探创建再回滚"]
    A1["rw.create(state)<br/>发出插入通知"] --> A2{"verify(tmp)"}
    A2 -->|失败| A3["rw.eraseOp(tmp)<br/>发出删除通知"]
    A3 --> A4["return failure()<br/>违反契约：已污染 Listener/Worklist"]
  end
  subgraph Clean["正例：两阶段重写契约"]
    C1["Match 阶段（只读）<br/>检查形状、Trait、Pure、Use-Def"] --> C2{"全部满足？"}
    C2 -->|否| C3["return failure() / notifyMatchFailure<br/>IR 与通知零污染"]
    C2 -->|是| C4["Rewrite 阶段<br/>clone + replaceOp + return success()"]
  end
```

| 场合 | 该怎么返回 | 谁解释它 |
|---|---|---|
| 普通条件检查 | `success(ok)` 等价于 `failure(!ok)` | 调用方用 `succeeded` 或 `failed` 判断 |
| 合法 IR 没匹配上 | `failure()` 或 `rw.notifyMatchFailure(op, "expected splat")` | 驱动器可继续试别的规则 |
| 改写完成 | `success()` | 驱动器调度受影响操作 |
| 验证器发现真正错误 | `return emitOpError("...")` | 产生正式诊断并返回失败 |
| 要返回数据且可能失败 | `FailureOr<Type>` | 先判断 `failed(t)`，再取 `*t` |
| 查询可选信息 | `std::optional<T>` 与 `std::nullopt` | 允许正常缺省 |
| 数据流分析更新状态 | `ChangeResult::Change` 或 `NoChange` | 求解器判断是否需要传播变化 |
| 整个阶段无法完成 | `signalPassFailure(); return;` | Pass 管理器收到失败，函数本身返回 `void` |

```mermaid
flowchart TD
  Q["当前函数处于哪个上下文？"] --> P["Pattern::matchAndRewrite"]
  Q --> W["Operation::walk"]
  Q --> F["辅助分析/提取函数"]
  Q --> S["Pass::runOnOperation"]

  P --> P1["已修改 IR：return success()"]
  P --> P2["条件不满足：return failure()"]
  P --> P3["需记录调试原因：notifyMatchFailure()"]

  W --> W1["继续：WalkResult::advance()"]
  W --> W2["跳过子树：WalkResult::skip()"]
  W --> W3["停止遍历：WalkResult::interrupt()"]

  F --> F1["成功/失败语义 + 值：FailureOr&lt;T&gt;"]
  F --> F2["值可能缺省：std::optional&lt;T&gt;"]
  F --> F3["纯条件判断：LogicalResult"]

  S --> S1["正常完成：return"]
  S --> S2["阶段失败：signalPassFailure()"]
```

例如把第一道检查单独抽出来，函数成功时还要交回一个类型，就可以这样写。

```cpp
FailureOr<Type> scalarResult(Operation *op) {
  if (op->getNumResults() != 1)
    return failure();
  auto t = dyn_cast<RankedTensorType>(op->getResult(0).getType());
  if (!t)
    return failure();
  return t.getElementType();
}
```

匹配失败是常态。完全没有可优化的操作，驱动器照样可以成功结束。反过来，规则一直成功也可能让整个阶段失败，例如两条相反的规则不停把铺满前移再后移。支持 LLVM 调试日志的构建可加 `-debug-only=greedy-rewriter` 观察失败原因，普通发行构建可能不接受这个选项。

### 从调用者的角度选择返回类型

假设我们要写一个辅助函数，收集所有 splat 的来源，同时希望调试时知道第几个参数不支持。下面把三种返回语义放在一条调用链里。第一层只查询值来自哪里，第二层决定能否收集整组输入，第三层才向驱动器报告匹配结果。

```cpp
static std::optional<Value> findSource(Value v) {
  if (auto s = v.getDefiningOp<tensor::SplatOp>())
    return s.getInput();
  return std::nullopt;
}

static FailureOr<SmallVector<Value>> collectSources(Operation *op,
                                                     unsigned &badIndex) {
  SmallVector<Value> args;
  args.reserve(op->getNumOperands());
  for (auto [i, v] : llvm::enumerate(op->getOperands())) {
    auto src = findSource(v);
    if (!src) {
      badIndex = i;
      return failure();
    }
    args.push_back(*src);
  }
  return args;
}
```

在已经排除零输入、检查类型和副作用的匹配函数中，可以这样接上。示例只替换收集逻辑，后面仍要真正完成改写。

```cpp
unsigned badIndex = 0;
auto inputs = collectSources(op, badIndex);
if (failed(inputs))
  return rw.notifyMatchFailure(op, [&](Diagnostic &diag) {
    diag << "operand " << badIndex << " is not a direct splat";
  });
auto &args = *inputs;
```

`optional` 表示一种来源可能不存在。`FailureOr` 让调用方通过 `failed` 判断整个收集过程是否完成。`args` 引用了 `inputs` 里的容器，不可在它离开作用域后继续使用。若需要完全保留第五节的限制，还要逐个确认输入形状和编码。

还有一个常见误用，辅助函数里 `return success(hasOneResult);` 很合理，把它作为 `matchAndRewrite` 的最后一行通常就错了。“条件满足”和“已经改了 IR”是两个不同的后置条件。

```mermaid
flowchart TD
  A["同一个根"] --> B{"专用模式能完成改写吗"}
  B -->|否，failure| C{"通用模式能完成改写吗"}
  B -->|是，success| D["本次尝试结束，更新工作列表"]
  C -->|是| D
  C -->|否| E["本轮保留，继续处理其他根"]
  D --> F{"整个驱动过程是否完成"}
  E --> F
  F -->|达到不动点| G["驱动器成功，即使没有一条模式命中"]
  F -->|达到限制仍未完成| H["驱动器失败，Pass 决定如何报告"]
```

### 错误诊断应该出现在哪里

用一对真实的失败输入区分。`arith.mulf %A, %x` 使用了普通张量，符合操作规范，只是这里不优化。给它 `emitError` 会把正常程序误报成编译错误。另一方面，假设自定义方言规定两路张量元素类型必须完全一样，这条规则应当由操作自身验证。ODS 中设置 `let hasVerifier = 1;` 后，在生成类对应的实现文件定义方法。

```cpp
// 假定 ODS 已将 lhs 和 rhs 约束为有秩张量
LogicalResult ScoreOp::verify() {
  auto a = cast<RankedTensorType>(getLhs().getType());
  auto b = cast<RankedTensorType>(getRhs().getType());
  if (a.getElementType() != b.getElementType())
    return emitOpError("requires matching input element types");
  return success();
}
```

若只是某一代设备额外要求输入为半精度，别把它写成整个方言的永久限制。可以由设备检查 Pass 在找到不支持的类型后调用 `emitError`，通过 `WalkResult::interrupt()` 停止查找，最后 `signalPassFailure()`。三步分别面向读诊断的人、遍历器和 Pass 管理器。

## 七、究竟是谁删掉了旧 splat

先把第一节的变化定格在只改完加法的一刻。虚线是刚刚消失的使用关系。此刻 `%A` 还有乘法使用，`%B` 还有比较使用，两个都不能删。

```graphviz
digraph uses {
  node [shape=box,style=rounded]
  A [label="%A"]; B [label="%B"]; old [label="旧张量加法（已移除）",style=dashed]
  add [label="标量加法"]; S [label="新 splat"]; M [label="张量比较"]; P [label="张量乘法"]; E [label="张量 exp"]
  a -> A; b -> B; a -> add; b -> add
  A -> old [style=dashed]; B -> old [style=dashed]
  add -> S; S -> E; S -> M; B -> M; A -> P; x -> P
}
```

`replaceOpWithNewOp` 创建新的 splat，把旧加法的所有使用点接到它的结果上，移除旧加法。旧加法的两个输入各失去一次使用。等比较也标量化，`%B` 才失去最后一个使用点。等指数和比较都标量化，中间的加法结果也无需再铺满。

**死代码消除**（DCE）会清理结果无人使用且可安全移除的操作。贪婪驱动器维护一个待处理列表（worklist），通过监听器（listener）接收编辑通知。[驱动器源码](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/Utils/GreedyPatternRewriteDriver.cpp)可以沿着 `notifyOperationErased`、`addOperandsToWorklist`、`isOpTriviallyDead` 搜索。不同版本会调整筛选和死代码检查的实现。下面只画出与本例相关的路径。

```mermaid
flowchart TD
  A["替换旧比较"] --> B["删除事件让输入定义者有机会重新入队"]
  B --> C["取出旧 splat"]
  C --> D{"仍有使用点？"}
  D -->|有| E["保留，仍可尝试别的规则"]
  D -->|无| F{"这条操作可安全移除？"}
  F -->|是| G["驱动器调用 eraseOp"]
  F -->|否| E
```

驱动器还可以做折叠（folding，例如把已知常量的计算直接化简）和区域简化。操作自己提供的 fold 钩子与另行注册的规范化模式是两条路径。传入一个自建规则集不会自动收齐所有方言的规范化规则。

### 用监听器记录一次真实替换

只看最后的 IR，难以知道某个 splat 是根本没有创建，还是创建后又被清掉。把下面的监听器放到第五节 `Lab` 定义之前。它和驱动器内部的工作列表各有自己的职责，监听器只记录事件。

```cpp
struct Trace : RewriterBase::Listener {
  void notifyOperationInserted(Operation *op,
                               OpBuilder::InsertPoint previous) override {
    llvm::errs() << (previous.isSet() ? "move " : "insert ")
                 << op->getName() << " " << op->getResultTypes() << "\n";
  }
  void notifyOperationErased(Operation *op) override {
    llvm::errs() << "erase " << op->getName() << "\n";
  }
  void notifyOperationModified(Operation *op) override {
    llvm::errs() << "modify " << op->getName() << "\n";
  }
};
```

在调用驱动器前构造 `Trace trace;` 和 `GreedyRewriteConfig cfg;`，执行 `cfg.setListener(&trace);`，然后把 `cfg` 作为第三个参数传入 `applyPatternsGreedily`。监听器对象要活到调用结束。配套 `trace.cpp` 已经接好，同时包含第九节分析实验。

```bash
bash trace.sh
./trace-opt --lab-reorder-broadcast test.mlir > traced.mlir 2> events.log
cat events.log
```

```text
construct 1
insert arith.addf f32
insert tensor.splat tensor<4xf32>
modify arith.cmpf
modify math.exp
erase arith.addf
insert math.exp f32
insert tensor.splat tensor<4xf32>
modify func.return
erase math.exp
insert arith.cmpf i1
insert tensor.splat tensor<4xi1>
modify func.return
erase arith.cmpf
erase tensor.splat
erase tensor.splat
construct 0
work=4 stale=4 hit=0 after=0
```

先遮住第一行和最后两行。剩余事件可以拆成四段。

| 事件 | 用 SSA 关系解释 |
|---|---|
| 插入标量加法和一个张量 splat，修改比较与指数，删除旧加法 | 原张量和有两个使用者，两者的操作数都要改 |
| 插入标量指数和另一个 splat，修改返回操作，删除旧指数 | 返回值第 0 项接到新结果 |
| 插入标量比较和布尔 splat，再次修改返回操作，删除旧比较 | 返回值第 1 项接到新结果 |
| 连续删除两条 splat | 中间和的广播与原 `%B` 广播都不再需要 |

相同类型的两个 `erase tensor.splat` 仅凭日志无法判断彼此的先后身份，需要结合最终使用关系推导。若确实要跟踪单个节点，可在首次见到时给它分配本次运行的序号，在删除通知里先打印序号再移除映射。不能保留指针等全部结束后再解引用。驱动器改变遍历顺序时，指数和比较也可能互换先后，测试应优先检查最终依赖。

### 把“谁通知谁”落到源码

在 [GreedyPatternRewriteDriver.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/Utils/GreedyPatternRewriteDriver.cpp) 查找删除通知时，先问它为什么必须在操作还可以检查的时候收到消息。删除根会移除操作数的使用边，若完全销毁后才尝试枚举，就失去了定位上游生产者的入口。下面用伪代码说明分工，省略范围、入队去重、使用次数筛选与版本差异。

```text
收到根即将移除的通知
    对每条旧输入边
        找到定义者，块参数则跳过
        若使用关系的变化值得复查，就将定义者加入工作列表
    移除列表中指向旧根的待处理项

工作列表取出一个仍有效的操作
    若它已经可以安全删除
        通过 rewriter 删除，触发新的通知
    否则尝试折叠和模式
```

第一段只安排复查，第二段才决定是否删除。一个生产者从两个使用点减少到一个使用点，也可能触发某条只接受单次使用的融合规则。因而回访的价值还包括发现新的优化机会。

### 哪些删除必须自己完成

| 意图 | 在普通重写器中使用 | 原操作的命运 |
|---|---|---|
| 改某个字段 | `modifyOpInPlace` | 保留并发出修改通知 |
| 只换某个值的全部使用点 | `replaceAllUsesWith` | 仍存在 |
| 用现成值替换根 | `replaceOp` | 移除 |
| 新建操作并替换根 | `replaceOpWithNewOp` | 移除 |
| 直接移除，无结果需要接回 | `eraseOp` | 必须先证明无人使用且语义允许 |
| 附带产生无用的纯计算 | 交给贪婪驱动器的 DCE | 有其他使用点就保留 |

`replaceOp` 后再次 `eraseOp(op)` 会访问已经释放的对象。`use_empty()` 只说明结果没被用，写内存的 `tt.store` 本来就没结果，删除它会改变程序行为。若要消掉被覆盖的硬件配置写入，还须证明两次写之间无人读取、第一条不触发动作、没有其他可观察效果。这类证明属于专门的优化。

再看一个容易漏测的输入。

```mlir
%u = tensor.splat %a : tensor<4xf32>
%v = arith.addf %u, %u : tensor<4xf32>
```

```graphviz
digraph same_operand {
  rankdir=TB
  node [shape=box,style="rounded,filled",fillcolor="#f8fafc"]
  a [label="%a : f32"]
  u [label="%u = tensor.splat %a\n2 个 Use，但只有 1 个 User",fillcolor="#fee2e2"]
  v [label="%v = arith.addf %u, %u",fillcolor="#dbeafe"]
  a -> u
  u -> v [label="Operand 0 (lhs)"]
  u -> v [label="Operand 1 (rhs)"]
}
```

这里有两个使用点（use），却只有一个不同的使用者（user）。若手动先删左输入的生产者，再问右输入是否无人使用，右边已经是悬空指针。必须手动清理时，对这类独立叶子先用 `llvm::SmallPtrSet<Operation *, 4>` 去重，替换完根后再逐个检查 `isOpTriviallyDead`。本例让驱动器清理更简单。

### 五种编辑操作，逐个看修改后还剩谁

先从一个整型恒等式入手。`m_Zero()` 匹配零值，使用它需要 `mlir/IR/Matchers.h`。

```cpp
struct RemoveRightZero : OpRewritePattern<arith::AddIOp> {
  using OpRewritePattern::OpRewritePattern;
  LogicalResult matchAndRewrite(arith::AddIOp op,
                                PatternRewriter &rw) const override {
    if (!matchPattern(op.getRhs(), m_Zero()))
      return failure();
    rw.replaceOp(op, op.getLhs());
    return success();
  }
};
```

`%r = arith.addi %x, %zero` 的每个使用点都改用 `%x`。因为现有值就能接管结果，无需造新操作。实际开启折叠时，内建化简可能先做了这件事，不能从最终 IR 推断这条自定义规则一定执行过。也别直接照搬到浮点加零，遇到带符号的零时要额外考虑浮点语义。

如果想把“替换值”和“删除定义者”拆开看，在普通 `IRRewriter` 中可以写成下面的顺序。假定已证明整数加零成立并且该值能在全部使用点访问。

```cpp
rw.replaceAllUsesWith(add.getResult(), add.getLhs());
// 此刻 add 仍存在，原结果已经无人读取
rw.eraseOp(add);
// 此后不能再访问 add
```

只想改变操作某个字段，使用 `rw.modifyOpInPlace(op, [&] { ... });`。例如分析阶段已经决定把一个自定义调度提示改为 8，就在回调里设置属性。若值已经为 8，匹配阶段直接拒绝，避免一遍遍写回相同内容。附加提示的名字和合法类型需要由目标方言规定。

若发布模式明确允许移除一个只负责调试输出、没有结果的 `DebugPrintOp`，专用模式可以执行 `rw.eraseOp(op); return success();`。这一策略会改变可观察输出，需要明确的模式开关。另一个极端是用新硬件执行指令取代旧指令。只创建新的有副作用操作，期待 DCE 帮忙删旧的，可能导致设备执行两次。替换动作本身必须完整。

最后，确实需要在同一回调中清理前面两个直接 splat 时，可按下面的顺序做。这里只处理彼此独立、没有嵌套的两个生产者。`lhs`、`rhs` 在替换前已经匹配成功。

```cpp
llvm::SmallPtrSet<Operation *, 4> old;
old.insert(lhs.getOperation());
old.insert(rhs.getOperation());
rw.replaceOpWithNewOp<triton::SplatOp>(op, op.getType(), sum.getResult());
for (Operation *producer : old)
  if (isOpTriviallyDead(producer))
    rw.eraseOp(producer);
```

`SmallPtrSet` 解决同一对象被重复计入的问题。它不能解决父子操作都被收集、删除父节点顺带销毁子节点的问题。若目标存在嵌套关系，需要先选择删除最外层的根，或者按依赖顺序处理，并在每次删除前保证句柄有效。

### 怎么证明规则会停

看一条没有分支的链，S 表示铺满，大写表示张量计算，小写表示标量计算。只需一条通用规则，Greedy Driver 就能沿着工作列表把铺满一步步推穿整条逐元素链路：

```graphviz
digraph cascade {
  rankdir=LR
  node [shape=box,style="rounded,filled",fillcolor="#f8fafc"]
  subgraph cluster_0 {
    label="初始：M(IR) = 3"
    color="#94a3b8"
    s0 [label="S(a), S(b)",fillcolor="#dbeafe"]
    a0 [label="ADD",fillcolor="#fee2e2"]
    e0 [label="EXP",fillcolor="#fee2e2"]
    q0 [label="SQRT",fillcolor="#fee2e2"]
    s0 -> a0 -> e0 -> q0
  }
  subgraph cluster_1 {
    label="第 1 步：M(IR) = 2"
    color="#64748b"
    a1 [label="add(a,b)",fillcolor="#dcfce7"]
    s1 [label="S",fillcolor="#dbeafe"]
    e1 [label="EXP",fillcolor="#fee2e2"]
    q1 [label="SQRT",fillcolor="#fee2e2"]
    a1 -> s1 -> e1 -> q1
  }
  subgraph cluster_2 {
    label="第 2 步：M(IR) = 1"
    color="#64748b"
    a2 [label="add(a,b)",fillcolor="#dcfce7"]
    e2 [label="exp",fillcolor="#dcfce7"]
    s2 [label="S",fillcolor="#dbeafe"]
    q2 [label="SQRT",fillcolor="#fee2e2"]
    a2 -> e2 -> s2 -> q2
  }
  subgraph cluster_3 {
    label="不动点：M(IR) = 0"
    color="#16a34a"
    a3 [label="add(a,b)",fillcolor="#dcfce7"]
    e3 [label="exp",fillcolor="#dcfce7"]
    q3 [label="sqrt",fillcolor="#dcfce7"]
    s3 [label="S",fillcolor="#dbeafe"]
    a3 -> e3 -> q3 -> s3
  }
}
```

要数范围内**所有**产生张量的算术和数学计算，包括此刻还匹配不上的那些（即构造良基势函数 $M(\text{IR}) \in \mathbb{N}$）。只数当前能匹配的根，第一次改写会让加法退出、指数进入，数量可能不变。只看本规则，每次删一个张量计算，增加的标量计算与 `splat` 均不再满足“张量结果 + 白名单逐元素操作”条件，因此每次改写都有 $M(\text{IR}_{\text{new}}) = M(\text{IR}_{\text{old}}) - 1$，且 $M(\text{IR}) \ge 0$，必然在有限步内停机。加入逆向规则后要重新证明。驱动器的迭代上限也不能代替证明，内层工作列表若不断产生工作，未必能走到下一轮。

## 八、runOnOperation、walk 和 Pattern 怎样配合

PassManager 按流水线调度 Pass。模块级 Pass 在当前模块上执行一次。若把函数级 Pass 嵌套调度到两个 `func.func`，则各执行一次，甚至可以并行。`tt.func` 对应 `triton::FuncOp`。函数级 Pass 要尊重作用域，不能顺手修改兄弟函数。`runOnOperation` 只提供入口，进入后要做什么由你决定。

把两种调度范围和两类编辑工具的继承关系放在一起看，更容易分清 `IRRewriter` 与 `PatternRewriter` 的职责边界：

```mermaid
flowchart TD
  subgraph Scope["Pass 调度作用域对比"]
    direction LR
    M1["ModuleOp Pass<br/>runOnOperation 执行 1 次"] --> F1["func.func @foo"]
    M1 --> F2["func.func @bar"]
    PM2["Nested FuncOp Pass"] --> R1["runOnOperation 线程 1"] --> F3["func.func @foo"]
    PM2 --> R2["runOnOperation 线程 2"] --> F4["func.func @bar"]
  end
  subgraph Rewriter["Rewriter 继承体系"]
    direction TB
    OB["OpBuilder<br/>只负责插入与设置插入点"] --> RB["RewriterBase<br/>增加 replaceOp / eraseOp / Listener"]
    RB --> IR["IRRewriter<br/>用于 walk 或手写 Pass"]
    RB --> PR["PatternRewriter<br/>由 Greedy/DialectConversion 驱动器托管"]
  end
```

```mermaid
flowchart TD
  P["PassManager"] --> R["runOnOperation"]
  R --> Q["只读 walk 或 getAnalysis"]
  R --> W["一次性修改用 IRRewriter"]
  R --> S["构造 RewritePatternSet"]
  Q -.->|提取稳定配置| S
  S --> G["applyPatternsGreedily"]
  G --> M["匹配局部规则"]
  M --> E["用驱动器给的 PatternRewriter 修改"]
  E -->|受影响节点| G
  G -->|达到不动点| Z["返回 Pass"]
```

### walk 走的是包含关系

`module.walk` 从模块进入函数，再进入块中的指令。`getDefiningOp` 沿数据依赖逆向走，`getUsers()` 沿数据依赖正向走。一个加法的两个生产者通常与它处于同一个块，遍历加法内部找不到它们。

只想统计广播时，可以写 `module.walk([&](tensor::SplatOp) { ++count; });`。回调的参数类型会筛选操作。需要跳过条件分支、找到第一个浮点加法就停时，可以这样写，涉及 `scf::IfOp` 时包含 `mlir/Dialect/SCF/IR/SCF.h`。

```cpp
Operation *found = nullptr;
WalkResult result = module.walk<WalkOrder::PreOrder>(
    [&](Operation *op) -> WalkResult {
      if (isa<scf::IfOp>(op))
        return WalkResult::skip();
      if (isa<arith::AddFOp>(op)) {
        found = op;
        return WalkResult::interrupt();
      }
      return WalkResult::advance();
    });
```

`advance()` 正常继续。`skip()` 剪掉当前节点的子树，后续兄弟仍会访问。`interrupt()` 结束整次遍历，本例的 `result.wasInterrupted()` 恰好表示找到了目标。若回调返回 `void`，普通 `return;` 只结束这一次回调。普通遍历默认后序，先子后父，要剪枝就显式选择先父后子的 `PreOrder`。

在 Pattern 外自己编辑 IR，用 `IRRewriter`，需要创建操作时先 `rw.setInsertionPoint(op)`。下面只演示前序遍历删除当前节点的安全写法，范围限制在模块内部的无用 splat。

```cpp
IRRewriter rw(module.getContext());
module.walk<WalkOrder::PreOrder>([&](Operation *op) -> WalkResult {
  if (isa<tensor::SplatOp>(op) && isOpTriviallyDead(op)) {
    rw.eraseOp(op);
    return WalkResult::skip();
  }
  return WalkResult::advance();
});
```

前序删除后必须阻止继续访问已销毁的内部结构。后序访问当前节点时子树已走完，可以直接删除当前节点。两种遍历都不保证自动回访此前看过的生产者。若涉及复杂的跨节点依赖或嵌套删除，实践中常采用“**两阶段收集 + 统一修改**”（只读 `walk` 收集待删节点到 `SmallVector`，退出 `walk` 后再由 `IRRewriter` 按依赖顺序删除），但仍要确保删除父节点不会让列表里的子节点指针失效，并先解决使用者依赖。

```mermaid
flowchart LR
  P["遍历并删除 Operation 的三种策略"] --> A["前序 PreOrder<br/>先删当前节点 + 返回 WalkResult::skip()<br/>避免踩进已销毁的 Region"]
  P --> B["后序 PostOrder<br/>子树已访问完再删当前节点<br/>注意：不自动回访上游生产者"]
  P --> C["两阶段：只读 walk 收集 → IRRewriter 统一删除<br/>避免遍历期结构变动；仍须注意父子销毁与 Use 顺序"]
```

### 对照实验，完全不用 Pattern 会怎样

运行 `bash walk.sh`，再用 `./walk-opt --lab-reorder-broadcast test.mlir`。这个程序与 `lab-opt` 使用同一个命令行参数，实际执行的 `runOnOperation` 如下。

```cpp
void runOnOperation() override {
    ModuleOp module = getOperation();
    IRRewriter rw(&getContext());
    module.walk<WalkOrder::PostOrder>([&](arith::AddFOp add) {
      auto a = add.getLhs().getDefiningOp<tensor::SplatOp>();
      auto b = add.getRhs().getDefiningOp<tensor::SplatOp>();
      if (!a || !b)
        return;
      auto t = cast<RankedTensorType>(add.getType());
      if (!t.hasStaticShape() || t.getNumElements() == 0 ||
          t.getEncoding() || !add->getDiscardableAttrDictionary().empty())
        return;
      rw.setInsertionPoint(add);
      auto *sum = mlir::clone(rw, add.getOperation(),
                              TypeRange{t.getElementType()},
                              ValueRange{a.getInput(), b.getInput()});
      rw.replaceOpWithNewOp<tensor::SplatOp>(add, t, sum->getResult(0));
    });
  }
```

`setInsertionPoint(add)` 让后续创建发生在原加法之前。在普通 SSA 控制流区域，一个定义要能在使用点看到。若一个块的每条入口路径都要经过另一个块，就说后者支配它。同一块里还要检查先后顺序。由于旧 splat 的输入在原本使用时已经可用，我们在原根前重建标量操作，可以让新的结果支配原来的使用点。

```mlir
module {
  func.func @chain(%arg0: f32, %arg1: f32, %arg2: tensor<4xf32>) -> (tensor<4xf32>, tensor<4xi1>, tensor<4xf32>) {
    %splat = tensor.splat %arg0 : tensor<4xf32>
    %splat_0 = tensor.splat %arg1 : tensor<4xf32>
    %0 = arith.addf %arg0, %arg1 fastmath<contract> : f32
    %splat_1 = tensor.splat %0 : tensor<4xf32>
    %1 = math.exp %splat_1 : tensor<4xf32>
    %2 = arith.cmpf ogt, %splat_1, %splat_0 : tensor<4xf32>
    %3 = arith.mulf %splat, %arg2 : tensor<4xf32>
    return %1, %2, %3 : tensor<4xf32>, tensor<4xi1>, tensor<4xf32>
  }
}
```

这里有两个因素同时变化，必须分别观察。第一，手写回调只处理加法，指数与比较都不会被改写。第二，普通 walk 没有清理副产物。当前分支例子恰好每个 splat 都有人用，不能用它单独证明第二点。把下面的单路径例子保存为 `one.mlir`。

```mlir
module {
  func.func @one(%a: f32, %b: f32) -> tensor<4xf32> {
    %x = tensor.splat %a : tensor<4xf32>
    %y = tensor.splat %b : tensor<4xf32>
    %z = arith.addf %x, %y : tensor<4xf32>
    return %z : tensor<4xf32>
  }
}
```

```bash
for tool in walk-opt lab-opt; do
  echo "$tool"
  "./$tool" --lab-reorder-broadcast one.mlir | grep -c tensor.splat
done
```

同样只存在一次加法机会，手动遍历留下三条 splat，默认贪婪驱动器留下最后一条。这里才隔离出清理行为的差异。也可以给手动版本接一个单独的 `mlir-opt-23 --canonicalize`，再观察哪些多余生产者消失。

### 亲自走一遍前序和后序

```mermaid
flowchart TD
  M["module"] --> F["func.func foo"]
  M --> G["func.func bar"]
  F --> A["常量 a"]
  F --> I["scf.if"]
  I --> B["常量 b"]
  I --> C["加法 c"]
  F --> R["foo 的 return"]
  G --> D["常量 d"]
  G --> T["bar 的 return"]
```

暂时忽略分支终结操作，按块中顺序从左往右读。`scf.if` 包含分支区域，`return` 是函数块里的终结操作，规定控制如何离开块。

| 回调策略 | 依次进入回调的节点 |
|---|---|
| 前序，始终 advance | module、foo、a、if、b、c、foo 返回、bar、d、bar 返回 |
| 前序，在 if 返回 skip | module、foo、a、if、foo 返回、bar、d、bar 返回 |
| 前序，在 c 返回 interrupt | module、foo、a、if、b、c |
| 后序，始终继续 | a、b、c、if、foo 返回、foo、d、bar 返回、bar、module |

`skip` 控制当前节点下面的遍历，无法使已经访问过的节点“撤销访问”。如果在 `if` 处只写普通 `return;`，这次回调不处理 `if`，但是 b 和 c 依旧进入回调。也不要把后序理解成沿 SSA 从使用者到生产者排序。a 和 c 都是块内操作或嵌套操作，数据依赖和包含关系有各自的顺序。

### 什么时候分阶段

- 只想打印、查找、做一次检查，用 `walk`。始终必须成立的约束适合写进操作验证器。只在特定硬件阶段才成立的限制适合单独检查，遇到错误时发诊断、打断遍历，再由 Pass 调用 `signalPassFailure()`。
- 局部规则会相互创造机会时，用同一个规则集。`applyPatternsGreedily(module, ...)` 处理模块内部区域，不要在每个操作的 `walk` 回调里重新构造整套规则。要从指定操作集合启动，可研究 `applyOpPatternsGreedily`。
- 必须先完成 splat 下沉，再规划布局时，分两次调用驱动器或拆两个 Pass。第二阶段创造的第一阶段机会不会自动重跑。可把注册逻辑提取为 `populateSplatPatterns(RewritePatternSet &patterns)`，让不同阶段复用。
- 需要全局决策时，先分析再把选定的配置按值传给规则，例如 `patterns.add<MyPattern>(ctx, minElements)`。自定义构造函数初始化基类和成员。阈值要靠目标机器的测量确定。
- 若要求低层化（lowering，即把高层操作翻译成更接近硬件的表示）结束后某种操作必须消失，使用 [Dialect Conversion](https://mlir.llvm.org/docs/DialectConversion/)。通过 `ConversionTarget` 标出非法操作，用 `OpConversionPattern` 和必要的 `TypeConverter` 完成转换。`applyPartialConversion` 要求明确非法的操作得到合法化，普通贪婪驱动器允许未匹配的操作留下。

### 从一个小文件走到可维护的 Pass

初学时最常见的写法是每遇到一个操作就在 `walk` 里建一组规则，再调用一次模块级驱动器。外层已经在走嵌套树，内层又走同一段结构，可能重复访问甚至使外层保存的节点失效。先决定调度单位，再决定规则如何取得信息。

| 当前要解决的问题 | 调度单位 | 建议入口 |
|---|---|---|
| 全模块符号或跨函数资源分配 | `ModuleOp` | 模块级分析与规划 |
| 每个普通函数单独做代数化简 | `func::FuncOp` | 在模块流水线嵌套函数 Pass |
| 每个 Triton 函数单独处理 | `triton::FuncOp` | 在 `tt.func` 上调度相应 Pass |
| 指定几个根作为初始集合 | 操作列表 | `applyOpPatternsGreedily` |
| 本阶段必须消除所有某类非法操作 | 转换目标定义的作用域 | `applyPartialConversion` 或 `applyFullConversion` |

将配置与匹配分离的一个做法是把下列成员加入第五节 `Combine`，替换原先的继承构造声明。这里让小张量也能参加默认实验，阈值只演示参数传递。

```cpp
struct Options {
  int64_t minElements = 1;
  bool enabled = true;
};

// 以下两项放在 Combine 类内
Options options;
Combine(MLIRContext *ctx, Options opts)
    : OpTraitRewritePattern(ctx), options(opts) {}
// 确认静态形状后再检查
// if (ty.getNumElements() < options.minElements) return failure();
```

把集合构造提取出来后，入口只需要安排策略和错误处理。`Options` 按值拷贝进规则，驱动器运行时不依赖局部配置对象的生命周期。

```cpp
static void populateSplatPatterns(RewritePatternSet &patterns, Options opts) {
  if (opts.enabled)
    patterns.add<Combine>(patterns.getContext(), opts);
}

// Lab 的成员函数
void runOnOperation() override {
  Options opts;
  if (!opts.enabled) {
    markAllAnalysesPreserved();
    return;
  }
  RewritePatternSet patterns(&getContext());
  populateSplatPatterns(patterns, opts);
  if (failed(applyPatternsGreedily(getOperation(), std::move(patterns)))) {
    signalPassFailure();
    return;
  }
}
```

为什么开关关闭后直接返回？即便规则集为空，驱动器仍可能执行折叠、无用操作清理和区域简化。若选项承诺完全跳过这个阶段，就不应启动驱动器。若选项只关闭某一条规则，其他规则仍可照常注册。

实际需要根据模块特征制定策略时，可以先执行一次只读遍历。假设要了解最大的候选张量有多大，统计时排除标量和动态形状。

```cpp
int64_t largest = 0;
module.walk([&](arith::AddFOp op) {
  auto t = dyn_cast<RankedTensorType>(op.getType());
  if (t && t.hasStaticShape())
    largest = std::max<int64_t>(largest, t.getNumElements());
});
```

把 `largest` 作为改写前的样本传给代价模型，可以得到本轮固定阈值。如果策略却要求“每次都选择当前最大的未改写节点”，这个快照就不够了。需要随修改维护候选集合，或每轮重新扫描。这正好引出下一节分析的有效期。

### 注册顺序、阶段顺序和驱动器配置

```mermaid
flowchart TD
  subgraph Together["同一个集合"]
    W["待处理操作"] --> A["规则 A"]
    W --> B["规则 B"]
    A --> U["更新候选"]
    B --> U
    U --> W
  end
  subgraph Staged["分两阶段"]
    X["A 执行到不动点"] --> Y["B 执行到不动点"]
    Y --> Z["返回"]
  end
```

若 A 能让 B 匹配，B 也能让 A 匹配，并且二者共同趋向同一种表示，同集合能利用双向产生的机会。若 B 需要 A 已经处理完整个模块，分别执行。下面的辅助函数可以接收不同的填充函数，避免把驱动器失败吞掉。

```cpp
template <typename Populate>
static LogicalResult runStage(ModuleOp root, Populate populate) {
  RewritePatternSet patterns(root.getContext());
  populate(patterns);
  return applyPatternsGreedily(root, std::move(patterns));
}

// 在 runOnOperation 内，假定已实现 populateLayoutPatterns
if (failed(runStage(module, [&](RewritePatternSet &p) {
      populateSplatPatterns(p, opts);
    })) || failed(runStage(module, populateLayoutPatterns))) {
  signalPassFailure();
  return;
}
```

`||` 短路求值保证第一阶段失败时不会进入第二阶段。若第二阶段需要重新获取依赖 IR 的分析，必须处理两次调用之间的缓存。分两个驱动器调用依旧处于一个 Pass 内。

排查意外循环时，可以在 MLIR 23 的 `GreedyRewriteConfig` 中分别设置 `setMaxIterations(8)` 和 `setMaxNumRewrites(1000)`。前者限制区域模式应用与区域简化之间的迭代，后者限制每轮重写次数。数字仅用于调试。若指定少量起始操作，`setStrictness` 还能限制哪些操作允许进入列表。

| 模式 | 可以加入列表的对象，仍需满足作用域约束 |
|---|---|
| `AnyOp` | 不额外按对象来源排除 |
| `ExistingAndNewOps` | 初始列表中的对象和本次新建的对象 |
| `ExistingOps` | 只允许最初在列表里的对象 |

“原来就存在”在这里要对照初始工作列表理解。如果仅把加法放进初始集合，原来就存在的指数操作未必在这个集合里。调试时应同时检查入口、作用域和严格程度。

## 九、亲眼观察 Analysis 什么时候失效

回到实验中的 `before=1 cached=1 fresh=0`。先注意 `TensorAdds` 特意只数返回有秩张量的加法。若只写 `isa<arith::AddFOp>`，一个张量加法换成一个标量加法，重算仍是 1，实验就测不出差别了。

**分析**（Analysis）是根据某一时刻的 IR 计算出的信息。比如支配关系描述到达某个位置是否必经另一个位置，活跃性描述某个值在哪些位置之后还可能被使用。为了避免反复计算，AnalysisManager 按操作作用域和分析类型标识（TypeID）缓存对象。两个函数各自的分析可以分开存放。`getAnalysis<T>()` 返回引用，初次请求才构造。

```mermaid
sequenceDiagram
  participant P as Lab Pass
  participant A as AnalysisManager
  participant G as Greedy Driver
  P->>A: 请求 TensorAdds
  A-->>P: 构造并返回 1
  P->>G: 执行规则
  G-->>P: 张量加法已变为标量
  P->>A: 再请求 TensorAdds
  A-->>P: 缓存命中 1
  P->>A: clear
  P->>A: 再请求 TensorAdds
  A-->>P: 重新扫描得到 0
```

这里有两个独立的时间点。替换完成时，旧统计在逻辑上已经过期。调用 `clear()` 时，缓存对象才被清掉。第一次读取把 `unsigned` 拷贝出来，所以清理后仍可打印。若保存 `auto &before`，清理后再访问它就可能发生释放后使用。

更危险的是分析保存 `DenseMap<Operation *, TileConfig>`，用操作地址索引分块配置。旧加法删除后，分析对象即便还活着，里面的键也可能已悬空。分配器还可能把同一地址给新操作，让查表意外命中旧配置。连仍然存活的 `math.exp` 也换了输入，依赖输入来源的结论需要重审。

### 把实验改成两次 Pass

在 `lab.cpp` 中暂时用下面内容替换 `runOnOperation`，仍用同一条编译命令构建，再用同一进程连续执行两次。

```cpp
void runOnOperation() override {
  unsigned n = getAnalysis<TensorAdds>().count;
  llvm::errs() << "read " << n << "\n";
  markAllAnalysesPreserved();
}
```

```bash
./lab-opt --pass-pipeline='builtin.module(lab-reorder-broadcast,lab-reorder-broadcast)' \
  test.mlir > /dev/null
```

实测保留声明时出现一次 `construct 1`、两次 `read 1`。删除保留声明再编译，默认规则下两次读取前各构造一次。两次单独启动进程不能观察这个差别，因为它们不共享缓存。

从 [Pass.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Pass/Pass.cpp) 搜索 `am.invalidate`，再到 [AnalysisManager.h](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/Pass/AnalysisManager.h) 看 `AnalysisMap`、`NestedAnalysisMap` 和 `isInvalidated`。常规 Pass 执行结束时，框架依据保留声明处理缓存，之后按需重建。保留声明是开发者的保证，框架不会逐条推导改写影响。

| 动作 | 生效时间与范围 |
|---|---|
| 不声明保留 | Pass 边界按默认规则淘汰未保留的分析 |
| `markAllAnalysesPreserved()` | 声明全部仍有效，适合只读 Pass |
| `markAnalysesPreserved<T>()` | 声明指定分析仍有效，需自己保证 |
| `getAnalysisManager().invalidate(pa)` | 立即依据保留集合及失效规则判断 |
| `getAnalysisManager().clear()` | 立即清掉当前及子级缓存，旧引用不可再用 |

例如只想保留支配信息，可以在**已证明相关控制流和区域结构保持有效**时用下面的代码。不要仅看自己的模式只改了加法就做此保证，驱动器自身也可能简化区域。

```cpp
AnalysisManager::PreservedAnalyses pa;
pa.preserve<DominanceInfo>();
getAnalysisManager().invalidate(pa);
```

### 一个分析依赖另一个分析

假设片上存储分配依赖张量活跃区间。只有旧分配方案和活跃区间均被保留时，才允许复用该方案。在分析类里显式表达依赖，以下 `LiveRanges` 和 `plan` 由工程实现。

```cpp
struct Allocation {
  Allocation(Operation *root, AnalysisManager &am) {
    plan(root, am.getAnalysis<LiveRanges>());
  }
  bool isInvalidated(const AnalysisManager::PreservedAnalyses &pa) {
    return !pa.isPreserved<Allocation>() ||
           !pa.isPreserved<LiveRanges>();
  }
};
```

`isInvalidated` 返回真表示丢弃。仅在构造函数里查询另一项分析，还没有写出这条失效规则。若随后直接内存访问（DMA）的搬运调度依赖分配结果，同样要追踪依赖。

**还有一种情况，等驱动器返回再清缓存已经太晚。** 在第一次替换加法之后，下一次匹配指数就可能读到旧数据，两次匹配之间没有回到 `runOnOperation`。一般按以下顺序考虑做法。

1. 能从当前根重新查到的信息，例如使用次数，匹配时现查。硬件容量、编译选项等稳定配置可以按值传入。
2. 全局信息只在下一阶段需要时，拆 Pass，或在阶段之间显式清理再请求。
3. 每次改写都要全局信息时，考虑增量维护。通过 `RewriterBase::Listener` 接收插入、替换、删除和原地修改通知，覆盖折叠、死代码清理、嵌套区域变化等路径。开发时定期全量重算，与增量结果比较。若覆盖不全，宁可重新分析。

### 追踪三层缓存依赖，为什么保留 Plan 仍然会丢掉它

前面的片上存储例子说明了动机。现在用可运行的 `trace.cpp` 观察失效传播。为了让每个数字都能心算，规定测试中的每条张量加法贡献 4 个逻辑位置，实际产品应逐条读取形状。`Plan` 只保存这个估算值，模拟下一阶段读取代价的过程。

```cpp
struct Estimate {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(Estimate)
  unsigned work;
  Estimate(Operation *, AnalysisManager &am)
      : work(am.getAnalysis<TensorAdds>().count * 4) {}
  bool isInvalidated(const AnalysisManager::PreservedAnalyses &pa) {
    return !pa.isPreserved<Estimate>() || !pa.isPreserved<TensorAdds>();
  }
};
struct Plan {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(Plan)
  unsigned work;
  Plan(Operation *, AnalysisManager &am)
      : work(am.getAnalysis<Estimate>().work) {}
  bool isInvalidated(const AnalysisManager::PreservedAnalyses &pa) {
    return !pa.isPreserved<Plan>() || !pa.isPreserved<Estimate>();
  }
};
```

```graphviz
digraph dep {
  node [shape=box,style=rounded]
  p [label="Plan\n保存规划输入 4"]
  e [label="Estimate\n估算 1 × 4"]
  a [label="TensorAdds\n计数 1"]
  p -> e [label="构造时请求"]
  e -> a [label="构造时请求"]
  a -> e [label="先失效",style=dashed]
  e -> p [label="再失效",style=dashed]
}
```

下面是配套 Pass 的入口。`getAnalysisManager()` 取得管理当前作用域的句柄。注意 `getCachedAnalysis` 只查缓存，缺失时不会重新构造，适合观察清理与重建之间的窗口。

```cpp
void runOnOperation() override {
    auto am = getAnalysisManager();
    unsigned before = am.getAnalysis<Plan>().work;
    Trace trace;
    GreedyRewriteConfig cfg;
    cfg.setListener(&trace);
    RewritePatternSet patterns(&getContext());
    patterns.add<Combine>(&getContext());
    if (failed(applyPatternsGreedily(getOperation(), std::move(patterns), cfg))) {
      signalPassFailure();
      return;
    }
    unsigned stale = am.getAnalysis<Plan>().work;
    AnalysisManager::PreservedAnalyses pa;
    pa.preserve<Estimate, Plan>();
    am.invalidate(pa);
    bool hit = am.getCachedAnalysis<Plan>().has_value();
    unsigned after = am.getAnalysis<Plan>().work;
    llvm::errs() << "work=" << before << " stale=" << stale
                 << " hit=" << hit << " after=" << after << "\n";
  }
```

已运行的结果是 `work=4 stale=4 hit=0 after=0`。如果你发现保留集合里明明写了 `Plan`，为什么命中值仍是零，可以在本机头文件依次搜索 `constructAnalysis`、`paCopy` 和 `unpreserve`。

1. 请求 `Plan` 时构造函数先请求 `Estimate`，后者又先请求 `TensorAdds`。于是先构造完成并插入缓存的是最底层的计数。
2. 贪婪改写结束后，`Plan` 的对象仍然存在。再次请求直接读回 4，没有重新扫描。
3. `pa.preserve<Estimate, Plan>()` 提出部分保留。MLIR 23 的 `AnalysisMap` 按插入顺序处理这些缓存条目，内部使用可修改的保留集合副本。`TensorAdds` 没有被保留，默认失效。
4. `Estimate::isInvalidated` 发现没有保留计数，返回真。保存它的 `AnalysisModel` 从副本中撤掉 `Estimate` 的保留标记。
5. `Plan::isInvalidated` 此时看到的集合已不含 `Estimate`，也返回真。因此只查缓存得到空，再请求才重算出零。

| 正在判断的对象 | 判断前集合中显式保留的类型 | 结果 |
|---|---|---|
| TensorAdds | Estimate、Plan | 未保留，移除缓存 |
| Estimate | Estimate、Plan | 缺少 TensorAdds，移除并撤销自己的保留标记 |
| Plan | Plan | 缺少 Estimate，移除并撤销自己的保留标记 |

这个实验特意使用**部分保留**路径来触发依赖检查。全部保留可以直接跳过失效过程，不能指望自定义判断去挽救一个错误的 `markAllAnalysesPreserved()`。框架也不会从任意 C++ 字段自动推断依赖。把 `Plan::isInvalidated` 删除，默认逻辑仅看它自己是否被标记，便可能让这个已过期的 4 留下来。

### 作用域与缓存键

```mermaid
flowchart TD
  M["模块的分析缓存"] --> F["函数 foo 的缓存"]
  M --> G["函数 bar 的缓存"]
  F --> FA["TensorAdds 对象 A"]
  F --> FB["活跃性对象 B"]
  G --> GA["TensorAdds 对象 C"]
```

可以把查询键粗略理解为当前操作的身份与分析类型的组合。`foo` 和 `bar` 里各有一个同名 SSA 值，分析也不会彼此覆盖。模块上的 `TensorAdds` 若用递归 walk，计算的是全模块结果。函数上的同一种分析只看那个函数。清理当前作用域及子级缓存，和在另一个函数里请求同名分析，是不同的动作。

想确认“只读 Pass 会不会使用已有缓存”，可以在 `runOnOperation` 开头打印 `getAnalysisManager().getCachedAnalysis<TensorAdds>().has_value()`。如果先调用 `getAnalysis` 再检查，无论原来是否命中，此刻都已经存在。这与检查一个文件是否存在时先打开并创建它是同一类实验误差。

### 增量维护能省下多少工作

假设一万个操作，每次局部重写后完整扫描一次，做一万次重写可能产生约一亿次节点访问。若只维护张量加法数量，插入一条张量加法加一，移除一条减一即可。但如果插入通知的 `previous.isSet()` 为真，操作可能只是移动位置。跨出统计范围和在范围内部移动产生的计数不同。

再看原地修改。若统计依赖属性，收到修改完成的通知时旧属性可能已经不在，需要事先保存旧贡献。删除一个带区域的父操作，还要核对通知是否覆盖所有子操作，避免漏减或重复减。真正维护前先列一张表。

| 变化 | 张量加法计数 | 依赖输入来源的分析 | 缓冲区生命周期 |
|---|---|---|---|
| 仅改 `cmpf` 的谓词 | 通常不变 | 若跟踪值语义可能改变 | 需看是否改变后续控制流 |
| 将同一加法的两个输入重接 | 不变 | 需要更新 | 最后使用点可能改变 |
| 把张量加法换成标量加法 | 减一 | 定义者已经替换 | 原张量可能无需存储 |
| 移动一条指令到别的块 | 同一统计范围内可不变 | 需检查可见性 | 生存区间可能显著改变 |

第七节的 `Trace` 是事件观察工具，没有实现任意分析的增量算法。开发增量版本时可在每轮结束用一次全量扫描做校验。若维护逻辑复杂到无法明确列出所有变化来源，先拆分阶段更容易保证正确性。

## 十、给自己的方言定义一个操作接口

逐元素性质已有 Trait。当不同操作需要按各自逻辑回答“这次计算有多少次逻辑算术运算”时，可以定义一个带方法的接口。先看最小的生成实验。ODS 是 MLIR 的操作定义规范，TableGen 是读取这类声明并生成代码的工具。保存 `LabInterfaces.td`。

```tablegen
include "mlir/IR/OpBase.td"
def ComputeCostOpInterface : OpInterface<"ComputeCostOpInterface"> {
  let cppNamespace = "::mlir::lab";
  let methods = [
    InterfaceMethod<"Count logical arithmetic operations.",
                    "int64_t", "getComputeCost", (ins)>
  ];
}
```

`InterfaceMethod` 的四项依次给出说明、C++ 返回类型、方法名和参数列表。`(ins)` 表示无额外参数。运行以下命令生成声明和定义。

```bash
for kind in decls defs; do
  mlir-tblgen-23 -I "$(llvm-config-23 --includedir)" \
    -gen-op-interface-$kind LabInterfaces.td -o $kind.inc
done
grep getComputeCost decls.inc
```

生成文件里可以找到 `int64_t getComputeCost();` 和向具体操作转发的 `Model<ConcreteOp>`。这种把不同 C++ 类型隐藏在统一调用入口之后的做法称为类型擦除。实际工程可把生成步骤交给 CMake。

```cmake
set(LLVM_TARGET_DEFINITIONS LabInterfaces.td)
mlir_tablegen(LabInterfaces.h.inc -gen-op-interface-decls)
mlir_tablegen(LabInterfaces.cpp.inc -gen-op-interface-defs)
add_public_tablegen_target(LabInterfacesIncGen)
```

让方言库依赖 `LabInterfacesIncGen`，在公共头文件包含 `mlir/IR/OpDefinition.h`、`<cstdint>` 和生成的 `LabInterfaces.h.inc`，在一个实现文件包含公共头和 `LabInterfaces.cpp.inc`。接下来是假设已有 `Lab_Op` 基类且 C++ 命名空间为 `mlir::lab` 的接入片段，独立实验无需添加这些行。

```tablegen
include "LabInterfaces.td"
def Lab_AddOp : Lab_Op<"add",
    [DeclareOpInterfaceMethods<ComputeCostOpInterface>]> {
  let arguments = (ins F32:$lhs, F32:$rhs);
  let results = (outs F32:$result);
}
```

`DeclareOpInterfaceMethods` 让生成的操作类声明方法。给它补上实现，调用方就能从任意操作查询。

```cpp
int64_t mlir::lab::AddOp::getComputeCost() { return 1; }

void printCosts(ModuleOp module) {
  module.walk([](Operation *op) {
    if (auto cost = dyn_cast<mlir::lab::ComputeCostOpInterface>(op))
      llvm::errs() << op->getName() << " " << cost.getComputeCost() << "\n";
  });
}
```

同样的接口可以让矩阵乘法按每次乘加计两次浮点运算的约定返回 `2*M*N*K`。若维度动态或乘积会溢出，需要设计“未知”的返回方式。若规则只处理实现该能力的操作，可以派生 `OpInterfaceRewritePattern<mlir::lab::ComputeCostOpInterface>`。运算量只能辅助收益判断，不能代替第二节的等价条件。已有内存效果、类型推导等需求优先复用 [MLIR 公共接口](https://mlir.llvm.org/docs/Interfaces/)。

### 从空目录做一个能运行的微型方言

前面展示了已有方言如何接入。现在把省略的基类、方言注册、生成顺序和输入都补上。[iface 目录](https://github.com/hqu-little-boy/blog/tree/main/examples/splat-combine/iface)与前面的 CMake 接入二选一。这里直接调用工具，方便打开每个中间文件。使用相同的 `LabInterfaces.td`。

先定义方言和两个操作，保存为 `Ops.td`。`Lab_Op` 只是一个减少重复的 TableGen 基类，把所有派生操作放入同一个方言。`(ins ...)` 声明输入约束，`(outs ...)` 声明结果约束。`$lhs` 等名字用于生成访问器。

```tablegen
include "LabInterfaces.td"
def Lab_Dialect : Dialect {
  let name = "lab";
  let cppNamespace = "::mlir::lab";
}
class Lab_Op<string name, list<Trait> traits = []>
    : Op<Lab_Dialect, name, traits>;
def Lab_AddOp : Lab_Op<"add",
    [DeclareOpInterfaceMethods<ComputeCostOpInterface>]> {
  let arguments = (ins F32:$lhs, F32:$rhs);
  let results = (outs F32:$result);
}
def Lab_FmaOp : Lab_Op<"fma",
    [DeclareOpInterfaceMethods<ComputeCostOpInterface>]> {
  let arguments = (ins F32:$a, F32:$b, F32:$c);
  let results = (outs F32:$result);
}
```

下面的 `build.sh` 一次产生三组声明和定义。第一组接口让调用者知道公共方法，第二组方言负责命名空间与注册入口，第三组操作类才有具体的方法声明。

```bash
#!/usr/bin/env bash
set -eu
p=$(llvm-config-23 --prefix)
for kind in decls defs; do
  mlir-tblgen-23 -I "$p/include" -gen-op-interface-$kind LabInterfaces.td -o iface-$kind.inc
  mlir-tblgen-23 -I "$p/include" -gen-dialect-$kind Ops.td -o dialect-$kind.inc
  mlir-tblgen-23 -I "$p/include" -gen-op-$kind Ops.td -o ops-$kind.inc
done
clang++-23 -std=c++17 -I"$p/include" main.cpp -L"$p/lib" \
  -Wl,-rpath,"$p/lib" -lMLIR -lLLVM -o cost
```

在 `main.cpp` 中，`GET_OP_CLASSES` 选择包含生成文件中的类定义相关部分。生成的方言类通过 `initialize` 注册具体操作。可把这个程序看成最小观察工具，它只解析、遍历、查询，没有运行任何优化。

```cpp
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/IR/Builders.h"
#include "mlir/IR/OpImplementation.h"
#include "mlir/Parser/Parser.h"
#include "iface-decls.inc"
#include "dialect-decls.inc"
#define GET_OP_CLASSES
#include "ops-decls.inc"
#include "iface-defs.inc"
#include "dialect-defs.inc"
#define GET_OP_CLASSES
#include "ops-defs.inc"

using namespace mlir;
void lab::LabDialect::initialize() {
  addOperations<lab::AddOp, lab::FmaOp>();
}
int64_t lab::AddOp::getComputeCost() { return 1; }
int64_t lab::FmaOp::getComputeCost() { return 2; }

int main() {
  MLIRContext ctx;
  ctx.getOrLoadDialect<func::FuncDialect>();
  ctx.getOrLoadDialect<lab::LabDialect>();
  auto mod = parseSourceFile<ModuleOp>("cost.mlir", &ctx);
  if (!mod)
    return 1;
  int64_t total = 0;
  mod->walk([&](Operation *op) {
    if (auto c = dyn_cast<lab::ComputeCostOpInterface>(op)) {
      auto n = c.getComputeCost();
      llvm::outs() << op->getName() << " " << n << "\n";
      total += n;
    }
  });
  llvm::outs() << "total " << total << "\n";
}
```

最后保存 `cost.mlir`。双引号里的名字采用 MLIR 通用语法，括号列输入，箭头前后分别写输入和结果类型。这样不必先实现每种操作自己的简写解析器。

```mlir
module {
  func.func @cost(%a: f32, %b: f32) -> f32 {
    %x = "lab.add"(%a, %b) : (f32, f32) -> f32
    %y = "lab.fma"(%a, %b, %x) : (f32, f32, f32) -> f32
    return %y : f32
  }
}
```

运行 `bash build.sh && ./cost`，本机得到以下输出。

```text
lab.add 1
lab.fma 2
total 3
```

这里把一个标量加法算一次，融合乘加按一次乘法加一次加法计两次。尽管 `lab.fma` 是一条 IR 操作，它可以贡献两个逻辑浮点运算。返回操作和函数本身不实现接口，查询返回空，计数不增加。

```mermaid
sequenceDiagram
  participant P as 遍历回调
  participant I as ComputeCostOpInterface
  participant A as AddOp
  participant F as FmaOp
  P->>I: 查询第一条操作
  I->>A: 转发 getComputeCost
  A-->>P: 1
  P->>I: 查询第二条操作
  I->>F: 转发 getComputeCost
  F-->>P: 2
```

在生成的 `iface-decls.inc` 中搜索 `Concept` 和 `Model`。前者描述公共方法的调用入口，后者针对具体操作类型转发。把 `lab::FmaOp::getComputeCost` 的定义暂时注释掉，生成的声明仍然存在，链接时却缺了实际实现。如果从 `addOperations` 漏掉这个类型，解析器加载了方言也不等于认识所有操作。这样就能分别理解代码生成、链接和运行时注册解决的问题。

这里最值得吃透的设计是：**MLIR 的 `Operation` 基类自身并没有虚函数表指针**，那 `dyn_cast<ComputeCostOpInterface>(op)` 是怎么在不知道具体算子 C++ 类型的前提下实现运行时多态的？答案正是 `OperationName` 里的 `InterfaceMap` 与基于 `TypeID` 的 `Concept / Model` 类型擦除：

```graphviz
digraph interface_erasure {
  rankdir=LR
  node [shape=box,style="rounded,filled",fillcolor="#f8fafc"]
  op [label="Operation 实例\n• OperationName*\n• 无 vptr 内存开销",fillcolor="#dbeafe"]
  reg [label="RegisteredOperationName\n(全局注册于 MLIRContext)\nInterfaceMap: TypeID → Concept*",fillcolor="#fef3c7"]
  con [label="ComputeCostOpInterface::Concept\n函数指针/虚表接口：\nint64_t (*getComputeCost)(Concept*, Operation*)",fillcolor="#ede9fe"]
  m1 [label="Model<AddOp>\n转发到 AddOp::getComputeCost()",fillcolor="#dcfce7"]
  m2 [label="Model<FmaOp>\n转发到 FmaOp::getComputeCost()",fillcolor="#dcfce7"]
  hdl [label="接口句柄 ComputeCostOpInterface\n仅打包 { Operation*, Concept* }",fillcolor="#dbeafe"]

  op -> reg [label="op->getName()"]
  reg -> con [label="TypeID 查表"]
  con -> m1 [dir=back,label="静态单例实现"]
  con -> m2 [dir=back,label="静态单例实现"]
  op -> hdl [style=dashed,label="dyn_cast 成功时构造"]
  con -> hdl [style=dashed]
}
```

把这种解耦能力放到真实的 NPU 编译器架构里（例如需要同时调度标量核、张量核、矢量核、DMA 与片上存储 SMEM），`SchedulePass` 不再需要用一长串 `if (dyn_cast<ScoreAddOp>) ... else if (dyn_cast<TcoreMatmulOp>) ...` 硬编码枚举每一种算子，而是让每个算子通过接口自报能力：

```mermaid
flowchart TD
  P["NpuSchedulePass<br/>仅依赖抽象接口，不耦合具体硬件 Op"]
  I1["EngineOpInterface<br/>getSupportedEngines()"]
  I2["TilingOpInterface<br/>getTiledImplementation()"]
  I3["MemoryEffectOpInterface<br/>getEffects()"]
  I4["ComputeCostOpInterface<br/>getComputeCost()"]
  I5["DmaOpInterface<br/>getTransferSize()"]

  P --> I1
  P --> I2
  P --> I3
  P --> I4
  P --> I5
  I1 --> O1["ScoreOp / RvvOp"]
  I2 --> O1
  I4 --> O1
  I1 --> O2["TcoreMatmulOp"]
  I2 --> O2
  I3 --> O2
  I4 --> O2
  I3 --> O3["DmaCopyOp"]
  I5 --> O3
```

### 在 Pattern 里使用接口

假设以后要为一批有代价接口的操作选择低成本实现，可以把 `dyn_cast` 的筛选交给 `OpInterfaceRewritePattern`。以下模板把真正的等价变换作为参数传入，避免只做查询却谎报改写成功。

```cpp
using Cost = mlir::lab::ComputeCostOpInterface;

template <typename Transform>
struct ByCost : OpInterfaceRewritePattern<Cost> {
  ByCost(MLIRContext *ctx, int64_t threshold, Transform transform)
      : OpInterfaceRewritePattern<Cost>(ctx),
        threshold(threshold), transform(std::move(transform)) {}

  LogicalResult matchAndRewrite(Cost op, PatternRewriter &rw) const override {
    if (op.getComputeCost() < threshold)
      return rw.notifyMatchFailure(op.getOperation(), "below threshold");
    return transform(op.getOperation(), rw);
  }
  int64_t threshold;
  Transform transform;
};
```

`transform` 需要是可在 const 上调用的函数对象，它仍须检查变换合法性并负责返回正确的 `LogicalResult`。若需求只是输出代价，上一段只读 walk 已经足够。

有时接口的实现依赖硬件并行度。可以额外定义一个方法，最后一项写成 `(ins "int64_t":$parallelism)`，生成的 C++ 方法就多一个参数。此前的 `getComputeCost()` 保持逻辑运算数的含义，另起方法估算周期更容易避免混淆。令并行度为零时如何处理、是否计入访存和启动延迟，都要写进接口约定。


## 十一、把结论写成回归测试

恢复第五节的程序。FileCheck 按顺序在输出中匹配文本，`[[S:...]]` 捕获名字，`[[S]]` 要求后面使用同一个名字。这样既能容忍打印器重新编号，也能检查指数和比较是否共享同一条标量加法。保存 `check.txt`。

```text
CHECK-LABEL: func.func @chain(
CHECK-NOT: tensor.splat %arg1
CHECK: %[[A:[a-zA-Z0-9_]+]] = tensor.splat %arg0 : tensor<4xf32>
CHECK-NOT: tensor.splat %arg1
CHECK: %[[S:[a-zA-Z0-9_]+]] = arith.addf %arg0, %arg1 fastmath<contract> : f32
CHECK: %[[E:[a-zA-Z0-9_]+]] = math.exp %[[S]] : f32
CHECK: tensor.splat %[[E]] : tensor<4xf32>
CHECK: %[[M:[a-zA-Z0-9_]+]] = arith.cmpf ogt, %[[S]], %arg1 : f32
CHECK: tensor.splat %[[M]] : tensor<4xi1>
CHECK: arith.mulf %[[A]], %arg2 : tensor<4xf32>
```

```bash
./lab-opt --lab-reorder-broadcast --verify-each test.mlir > out.mlir
FileCheck-23 check.txt < out.mlir
./lab-opt --lab-reorder-broadcast out.mlir > twice.mlir
diff -u out.mlir twice.mlir
```

本机 MLIR 23 上检查通过，第二次运行得到 `before=0 cached=0 fresh=0`，两份 IR 无差异。`CHECK-NOT` 只约束相邻匹配之间的区间。若要在整份本例输出里排除旧的第二个广播，可以加 `FileCheck-23 --implicit-check-not='tensor.splat %arg1' check.txt < out.mlir`。这个测试依赖当前打印器的参数名和顺序，跨版本调整时要核对数据依赖。

再试几种改动，先预测哪项检查会失败。

| 改动 | 期望观察 |
|---|---|
| 让加法两边都用 `%A` | 同一生产者提供两次输入，没有重复释放 |
| 让加法右边改用 `%x` | 张量加法留下，连带阻断下游标量化 |
| 把 `ogt` 改成 `olt` | 标量比较也要变成 `olt`，原检查应失败 |
| 让一个输入来自均匀的稠密常量 | 独立规则只认直接 splat，留意驱动器折叠及上游规则的差异 |
| 增加一个无返回值的空函数体，只含 `func.return` | 任意根版本须在访问结果前拒绝零结果操作 |

### 把配套测试一次跑完

在仓库根目录执行下面的命令，`test.sh` 在临时目录里保存测试输出。它会重新编译三个独立的 MLIR 23 工具和接口示例。Triton 源码构建依赖单独检查，避免只有系统工具链的读者被卡住。

```bash
cd examples/splat-combine
bash test.sh
~/.venvs/triton/bin/python run.py
(
  cd advanced
  bash build.sh
  ./ttir-opt --lab-reorder-broadcast --verify-each cases.mlir > /tmp/splat-cases.mlir
  FileCheck-23 check.txt < /tmp/splat-cases.mlir
)
```

`test.sh` 还会对比启用监听器前后的 IR。监听器只观察时，两份输出应当完全一致。检查删除事件数量时，刻意没有固定指数、比较哪一个先执行。自定义 TTIR 测试通过捕获结果编号确认和与进位分别回到了返回值对应位置。

### 如何把正确性测试再向前推一步

验证器保证操作结构，FileCheck 检查预期的变换形状，还需要考虑数值和语义。下面这个纯 Python 小实验穷举无符号八位数的全部输入组合，独立对照“先逐元素计算”和“先计算再分别铺满”两种实现。左边通过取模与比较定义结果，右边用位运算提取低位和进位，减少两边重复同一个错误的可能。

```python
def reference(a, b, n):
    left, right = [a] * n, [b] * n
    pairs = [((x + y) % 256, x + y >= 256) for x, y in zip(left, right)]
    return [s for s, _ in pairs], [c for _, c in pairs]

def scalarized(a, b, n):
    total = a + b
    return [total & 255] * n, [bool(total >> 8)] * n

for a in range(256):
    for b in range(256):
        assert reference(a, b, 4) == scalarized(a, b, 4)
print("65536 pairs passed")
```

这是八位数学模型的交叉检查，没有执行编译后的 32 位 TTIR。若要验证真实目标，还要运行前后两个内核并比较返回值。浮点测试建议分开准备普通数、正负零、无穷和 NaN。对 `ogt`，任何一侧为 NaN 都应得到假，前提是没有声明排除 NaN 的假设。比较浮点结果时先明确要逐位相同、允许多少误差、是否区分零的符号，不能拿固定容差覆盖所有语义。

## 十二、从教学规则到设备编译器的决策

### 为什么少做加法，广播却可能更多

将第一节的图按逻辑位置数一遍。假设每个位置独立求值，忽略广播和访存的成本。

| 操作 | 原表达式的逻辑位置数 | 标量化后的逻辑位置数 | 限制 |
|---|---:|---:|---|
| 加法 | 4 | 1 | 两边都均匀 |
| 指数 | 4 | 1 | 共享标量和 |
| 比较 | 4 | 1 | 保留谓词和布尔结果 |
| 乘法 | 4 | 4 | 另一输入变化 |
| 总计 | 16 | 7 | 每个位置暂按一项计 |

这只是对计算位置计数，指数与乘法的成本没有理由相同。若给四种运算分别赋权 `Cadd`、`Cexp`、`Ccmp`、`Cmul`，这个例子在逻辑模型中省掉 `3 × (Cadd + Cexp + Ccmp)`。还要减掉额外广播、布局变换和可能增加的寄存器成本。

例如只有一个均匀值却被很多变化的张量消费，早期广播可能复用得很好。把每条支路末端都变成新广播，会延长共享标量的存活时间，也可能使后端更容易复用它。两种趋势都存在，应先查看目标代码。对 1024 个逻辑元素、128 个线程，一个可能的原始映射是每线程 8 个位置。改写后每个线程各算一次再复用时，仍有 128 份线程级求值。若后端原本就消除了重复运算，实际差距还会更小。

### 哪些事情适合放到 NPU 的 Pass 里

神经网络处理器（NPU）常有专门的计算引擎、片上存储和数据搬运单元。把一个大张量切成较小块分批执行称为分块（tiling）。下面是假设的处理次序，展示什么时候需要全局信息。

```mermaid
flowchart TD
  I["高层张量计算"] --> V["验证操作与目标约束"]
  V --> S["逐元素重写与局部融合"]
  S --> A["分析使用关系和活跃区间"]
  A --> T["选择分块与片上存储方案"]
  T --> D["安排 DMA 搬运与计算"]
  D --> Q{"容量、依赖和周期目标都满足吗"}
  Q -->|需要换方案| T
  Q -->|满足| R["生成硬件配置与执行操作"]
  R --> L["转换到目标指令并检查合法性"]
```

取一个简化的容量例子。假设片上可用 64 KiB，每个 KiB 为 1024 字节。两个输入块和一个输出块各 16 KiB，同时存活就占 48 KiB。若预取下一组的两个输入以重叠搬运与计算，还要多 32 KiB，合计 80 KiB，超过容量。若所有块减半，双缓冲方案只占 40 KiB，但块数和启动次数可能上升。这里还没算对齐、临时工作区与存储分组冲突。

这解释了为什么只拿当前根的形状无法选出全局最优分块。一个局部重写若消掉了某条长期存活的中间结果，后续规划的可行方案也可能改变。先决定任务需要的信息，再决定适合的机制。

| 问题 | 可以复用的机制 | 需要自己定义的内容 |
|---|---|---|
| 这条计算能否逐元素重排 | Trait、效果接口、Pattern | 本次输入、类型、属性和硬件限制 |
| 某条操作支持哪些执行引擎 | 自定义操作接口 | 目标指令、数据类型与布局约束 |
| 值何时最后一次使用 | 活跃性、支配关系、数据流分析 | 异步设备上真正完成使用的时刻 |
| 多个张量如何共用片上地址 | 分析加全局分配算法 | 容量、对齐、冲突和复用策略 |
| 何时搬运下一块 | 依赖图和调度算法 | DMA 带宽、屏障和并行资源 |
| 是否还残留高层操作 | ConversionTarget | 目标允许出现的操作集合 |

例如要强制去掉高层 `NpuAddOp`，可以在已经定义好目标操作和转换模式的工程里这样组织。`applyPartialConversion` 仍可以留下未标为非法的某些未知操作，若需所有操作都合法则应使用完整转换并完整声明目标。

```cpp
ConversionTarget target(getContext());
target.addIllegalOp<NpuAddOp>();
target.addLegalOp<ScoreConfigOp, SmemConfigOp, ScoreExecuteOp>();
RewritePatternSet patterns(&getContext());
patterns.add<LowerNpuAddPattern>(&getContext());
if (failed(applyPartialConversion(getOperation(), target,
                                  std::move(patterns)))) {
  signalPassFailure();
  return;
}
```

若同时改变数据类型，转换模式里的适配器可以提供已经被映射的输入。此时盲目重用旧 `op->getOperands()` 可能把旧类型又接回新操作。普通贪婪重写和方言转换有不同的驱动器及改写语义，本文关于立即删除根的示例针对前者。

### 从一条等式到更多等式

`S(f(a,b))` 这条等式没有规定所有优化都该朝同一个方向做。若后端对某种向量函数有专门指令，保留向量形式可能更便宜。若另一个优化希望识别连续的张量融合结构，提前标量化也可能改变它能看到的模式。

回望整篇实验的代码演进，其实正对应了编译器优化规则设计的四个抽象层次：

```mermaid
flowchart TD
  L1["第一层：Hard-coded Pattern<br/>OpRewritePattern&lt;arith::AddFOp&gt;<br/>精确直观，但每加一个算子都要重写"]
  L2["第二层：Constraint-Based Pattern<br/>RewritePattern(MatchAnyOpTypeTag)<br/>用白名单/黑名单/类型与结果检查覆盖一类算子"]
  L3["第三层：Trait / Interface 驱动<br/>OpTraitRewritePattern + Pure + mlir::clone<br/>由方言声明语义契约，通用 Pass 消费契约"]
  L4["第四层：代数性质与代价驱动选择<br/>结合律/交换律/广播等价 + 硬件 Cost Model<br/>不再假定固定方向，而是在等价空间中选择更优表示"]

  L1 --> L2 --> L3 --> L4
```

这四层里，第三层是日常编写通用 MLIR Pass 的工程基线；要把一条优化真正做扎实，则需要把三件事拆清边界：首先由方言声明可供查询的性质，其次由规则作者证明某条等式及其适用条件，最后由优化器在等价候选之间依据硬件代价选择更合适的表示。结合律、交换律、分配律等性质都可以贡献候选，但每条规则还要核对数据类型和属性。例如浮点加法因舍入通常不能随意重新结合。即使 `Elementwise` 成立，也没有获得重排括号的许可。

### 按执行顺序阅读四处源码

1. [PatternMatch.h](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/PatternMatch.h) 看根的选择、类型化转发和编辑接口。
2. [PatternApplicator.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Rewrite/PatternApplicator.cpp) 看同一个根上的模式如何竞争，什么时候停止尝试。
3. [GreedyPatternRewriteDriver.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/lib/Transforms/Utils/GreedyPatternRewriteDriver.cpp) 对照事件日志找工作列表、折叠和删除。
4. [Pass 的管理与分析](https://mlir.llvm.org/docs/PassManagement/) 对照第九节的 `hit=0` 检查保留约定。

这些链接指向持续演进的上游。遇到参数、默认值或方法位置不同，先核对正在编译的那套头文件。本文系统实验使用 MLIR 23，Triton 源码实验使用配套的 LLVM 24.0.0git。

最后再单独测性能。先固定输入形状、布局、目标设备和编译选项，对比打开和关闭规则后的低层指令、寄存器使用和预热后的执行时间。一个 `tensor<32x64xf32>` 有 2048 个逻辑位置，标量 IR 里只写一条加法，后端仍可能让多个线程各执行一次。没有设备测量，就只能报告 IR 的变化。

回到最初的三个现象。越界来自把任意候选当作单结果操作。两个旧广播去留不同，取决于各自最后一个使用点何时消失。统计读到旧值，则因为驱动器已经改完 IR，分析缓存还保留着先前的结论。下一次遇到类似问题，可以分别在**取结果之前、替换根之后、重新请求分析时**停下来检查，三个位置各看一件事。
