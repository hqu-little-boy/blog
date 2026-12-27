---
author: hqu-little-boy
pubDatetime: 2026-12-27T10:36:00Z
title: Triton TTIR 循环展开实战：从 scf.yield 追到手写 MLIR Pass 与自定义方言
draft: false
featured: false
tags:
  - Triton
  - MLIR
  - 编译器
description: 对照静态和动态上界的真实展开结果，用双累加器和写入检查 SSA 依赖，编译一个 MLIR 23 优化器，再用 LICM 判断自定义 Op 能复用哪些变换。
---

把 `sum += i` 展开两次，为什么输出里多了乘法，却只有一条 `scf.yield`？同样还剩一个数要加，为什么有时只多一行加法，有时却多出整个循环？

先看一个容易写错的版本。让 `s = 10`，从 `i = 2` 开始连续加两次：

```cpp
int a = s + i;         // 12
int b = s + (i + 1);   // 13，丢掉了 a
```

两次加法都有，索引也对，但第二行应当读 `a`，结果才是 15。**展开的是连续几次迭代的工作，连同它们之间传递的状态。** 原先得等循环转一圈才能读到的值，现在可以直接从上一行拿到。这条连线是本文检查所有输出的起点。

## 先把八次迭代画在纸上

Triton 把 Python 写的核函数（在设备上运行的程序）翻译为中间表示，简称 IR。TTIR 是其中使用 Triton 操作的高层表示，建立在 MLIR 之上。MLIR 把一组相关的操作、类型等组织成**方言**（Dialect）。同一段 TTIR 里，`tt.load` 负责加载，`arith.addi` 负责整数加法，`scf.for` 属于结构化控制流方言 SCF，负责循环。每一个这样的指令或结构都叫 Operation，简称 Op。

一次编译处理步骤叫 Pass。本文单独运行 `--triton-loop-unroll`，避免把后面简化算术、调度指令的效果也算给它。Python 入口可在 `python/triton/compiler/code_generator.py` 搜 `loop_unroll_factor`：`tl.range(0, 8, loop_unroll_factor=2)` 的这个参数会写成循环上的属性 `tt.loop_unroll_factor = 2 : i32`。属性是附在操作上的编译期信息，这里用 32 位整数表示。它和直接在 Python 层静态枚举的 `tl.static_range` 不是同一条路径。

```cpp
// 原来
int s = 0;
for (int i = 0; i < 8; ++i) s += i;

// 展开因子 F = 2，重新从 0 算
s = 0;
for (int i = 0; i < 8; i += 2) {
  s += i;
  s += i + 1;
}
```

| 组首 i | 进组 | 加 i 后 | 再加 i+1 后 |
|---:|---:|---:|---:|
| 0 | 0 | 0 | 1 |
| 2 | 1 | 3 | 6 |
| 4 | 6 | 10 | 15 |
| 6 | 15 | 21 | 28 |

因子是**一组总共几份**，不是再追加几份。因子 4 时分 `(0,1,2,3)`、`(4,5,6,7)` 两组，仍有循环，叫部分展开。因子 8 时只剩一组，若能证明只执行一次，就能去掉循环外壳，留下八份顺排的计算，叫完全展开。这里没有把八次加法分给八个线程，也没把顺序累加改成树形求和。

## 实验环境：分开看 Triton 策略和 MLIR 算法

对照 [LoopUnroll.cpp](https://github.com/triton-lang/triton/blob/b7ddcf86c0/lib/Dialect/Triton/Transforms/LoopUnroll.cpp) 和 [loop-unroll.mlir](https://github.com/triton-lang/triton/blob/b7ddcf86c0/test/Triton/loop-unroll.mlir)。本地 Triton 源码为 `edc9cda7e3`，与链接版本的这个 `.cpp` 无差异。本文 TTIR 输出取自本地 `triton-opt`（报告 LLVM 24.0.0git）；后半篇独立编译的工具链接系统 MLIR 23。相同的 Triton 策略不保证不同 LLVM 版本打印出相同 IR。

```bash
TRITON=$HOME/git/triton
OPT=$TRITON/debug/bin/triton-opt
"$OPT" --version
T=$TRITON/test/Triton/loop-unroll.mlir
"$OPT" --split-input-file "$T" --triton-loop-unroll | FileCheck-23 "$T"
```

`--split-input-file` 按测试文件的分隔行拆开样例；FileCheck 按文件里的 `CHECK` 注释匹配输出，成功时通常不打印东西。Python 虚拟环境能导入 Triton 不代表自带这个可执行文件。普通 `mlir-opt-23` 也不自动认识 `tt.func` 和 Triton 的 Pass。

## C1：上界是 7，沿着一条值的传递路径读输出

把下面的输入保存为 `seven.mlir`：

```mlir
tt.func @seven(%init: i32) -> i32 {
  %lo = arith.constant 0 : i32
  %hi = arith.constant 7 : i32
  %step = arith.constant 1 : i32
  %r = scf.for %i = %lo to %hi step %step
      iter_args(%s = %init) -> (i32) : i32 {
    %next = arith.addi %s, %i : i32
    scf.yield %next : i32
  } {tt.loop_unroll_factor = 2 : i32}
  tt.return %r : i32
}
```

### 花括号、等号和冒号分别在说什么

`@seven` 是函数符号。`%init` 等百分号名字表示值。SSA（静态单赋值）要求每个名字在其作用域内只有一个定义，并不禁止同一段代码运行很多次。一个 Op 消费的值叫操作数（operand），产出的叫结果（result）。`arith.constant` 把常量变成能被别的操作引用的值。

`scf.for` 有一个区域（Region），区域是容纳基本块（Block）的容器。这个循环体只有一个块，块内按顺序放操作。紧跟循环体的第二对花括号是属性字典，不是另一段代码。

| 写法 | 读法 |
|---|---|
| `%i = %lo to %hi step %step` | 归纳变量 IV，即当前索引，从下界开始，严格小于上界，每轮加步长 |
| `iter_args(%s = %init)` | `%s` 是循环体的块参数，第一轮接外面的 `%init`，以后接上一轮交出的值 |
| `-> (i32) : i32` | 括号里列循环结果类型，末尾是这里索引和边界的类型；两者碰巧相同 |
| `scf.yield %next : i32` | 结束这一轮，把 `%next` 交给循环控制结构 |
| `%r = scf.for ...` | `%r` 在循环外可用，取最后一次交出的值；零轮则取 `%init` |
| `tt.return %r` | 从函数返回，与结束循环体的 `yield` 分工不同 |

```mermaid
flowchart TD
  I["初值 %init"] --> Q{"有第一轮吗？"}
  Q -->|没有| R["循环结果 %r"]
  Q -->|有| S["块参数 %s"]
  S --> A["%next = %s + %i"]
  V["当前索引 %i"] --> A
  A --> Y["scf.yield %next"]
  Y -->|还有下一轮| S
  Y -->|最后一轮| R
```

这条从 `yield` 回到块参数的关系叫**循环携带依赖**。图里的回边表示运行时的交接，不是在文本里把 `%s` 重新定义一次。初值为 10 时，七次交出的值依次为 `10, 11, 13, 16, 20, 25, 31`。

### 原样打印，先别简化乘法

```bash
"$OPT" seven.mlir --triton-loop-unroll > once.mlir
"$OPT" once.mlir --triton-loop-unroll | diff -u once.mlir -
```

第一次输出如下。第二条命令检查再执行一次是否改变结果。

```mlir
module {
  tt.func @seven(%arg0: i32) -> i32 {
    %c0_i32 = arith.constant 0 : i32
    %c7_i32 = arith.constant 7 : i32
    %c1_i32 = arith.constant 1 : i32
    %c6_i32 = arith.constant 6 : i32
    %c2_i32 = arith.constant 2 : i32
    %0 = scf.for %arg1 = %c0_i32 to %c6_i32 step %c2_i32 iter_args(%arg2 = %arg0) -> (i32)  : i32 {
      %2 = arith.addi %arg2, %arg1 : i32
      %c1_i32_0 = arith.constant 1 : i32
      %3 = arith.muli %c1_i32, %c1_i32_0 : i32
      %4 = arith.addi %arg1, %3 : i32
      %5 = arith.addi %2, %4 : i32
      scf.yield %5 : i32
    }
    %1 = arith.addi %0, %c6_i32 : i32
    tt.return %1 : i32
  }
}
```

打印器给值重编了号。先从 `tt.return` 逆着找：`%1` 由 `%0 + 6` 得到，`%0` 是主循环结果。主循环的组首 `%arg1` 只取 0、2、4，`%arg2` 是每组的起始累加值。

```graphviz
digraph group {
  node [shape=box];
  s [label="%arg2  进组状态"]; i [label="%arg1  组首索引"];
  a [label="%2 = 状态 + 组首"]; off [label="%3 = 原步长 × 1"];
  j [label="%4 = 组首 + 偏移"]; b [label="%5 = %2 + %4"];
  s -> a; i -> a; i -> j; off -> j;
  a -> b [label="第一次的结果"]; j -> b;
  b -> "scf.yield %5";
}
```

- `%2` 是第一份原始计算。`%c1_i32` 和 `%c1_i32_0` 的值都是 1，角色却不同：前者是旧步长，后者是从 0 数起的副本编号。
- `%3` 算偏移，`%4` 算第二份索引。通式是 `组首 + 副本编号 × 原步长`。把常量表达式提前算出叫常量折叠；单跑展开时看到 `1 × 1`，不代表设备最终要做一次乘法。
- `%5` 的左操作数是 `%2`，不是 `%arg2`。原来的跨轮交接变成同一个块里从定义到使用的直接连线。组与组之间仍然依靠 `yield`。
- `scf.yield` 是终结操作（terminator），必须在块末尾。第一份结果直接送给第二份，不在中途结束块。若复制的是一整个内层循环，内层自己的终结操作仍属于内层，不能一并删去。

| 组首 | 进组 | `%2` | `%4` | `%5` |
|---:|---:|---:|---:|---:|
| 0 | 10 | 10 | 1 | 11 |
| 2 | 11 | 13 | 3 | 16 |
| 4 | 16 | 20 | 5 | 25 |

剩余工作叫尾部（epilogue）。概念上从 6 到 7、步长 1 的尾循环只执行一次。单次迭代提升（promotion）把循环体拿到外面，索引直接换成 6，块参数换成 `%0`，于是只剩 `%1 = 25 + 6`。**看不到尾循环，不等于没有尾部计算。**

## C2：上界改为参数，两个循环在哪儿交接？

保存为 `dyn.mlir`，执行 `"$OPT" dyn.mlir --triton-loop-unroll`：

```mlir
tt.func @dyn(%init: i32, %hi: i32) -> i32 {
  %lo = arith.constant 0 : i32
  %step = arith.constant 1 : i32
  %r = scf.for %i = %lo to %hi step %step
      iter_args(%s = %init) -> (i32) : i32 {
    %next = arith.addi %s, %i : i32
    scf.yield %next : i32
  } {tt.loop_unroll_factor = 2 : i32}
  tt.return %r : i32
}
```

```mlir
module {
  tt.func @dyn(%arg0: i32, %arg1: i32) -> i32 {
    %c0_i32 = arith.constant 0 : i32
    %c1_i32 = arith.constant 1 : i32
    %0 = arith.subi %arg1, %c0_i32 : i32
    %c1_i32_0 = arith.constant 1 : i32
    %1 = arith.subi %c1_i32, %c1_i32_0 : i32
    %2 = arith.addi %0, %1 : i32
    %3 = arith.divui %2, %c1_i32 : i32
    %c2_i32 = arith.constant 2 : i32
    %4 = arith.remsi %3, %c2_i32 : i32
    %5 = arith.subi %3, %4 : i32
    %6 = arith.muli %5, %c1_i32 : i32
    %7 = arith.addi %c0_i32, %6 : i32
    %8 = arith.muli %c1_i32, %c2_i32 : i32
    %9 = scf.for %arg2 = %c0_i32 to %7 step %8 iter_args(%arg3 = %arg0) -> (i32)  : i32 {
      %11 = arith.addi %arg3, %arg2 : i32
      %c1_i32_1 = arith.constant 1 : i32
      %12 = arith.muli %c1_i32, %c1_i32_1 : i32
      %13 = arith.addi %arg2, %12 : i32
      %14 = arith.addi %11, %13 : i32
      scf.yield %14 : i32
    }
    %10 = scf.for %arg2 = %7 to %arg1 step %c1_i32 iter_args(%arg3 = %9) -> (i32)  : i32 {
      %11 = arith.addi %arg3, %arg2 : i32
      scf.yield %11 : i32
    } {tt.num_stages = 1 : i32}
    tt.return %10 : i32
  }
}
```

### 先按迭代序号分组，再换回索引

设下界为 `L`，上界为 `U`，正步长为 `S`，因子为 `F > 1`。在数学整数上，迭代次数（trip count）与边界的关系如下：

```text
T = max(0, ceil((U - L) / S))    原始次数，ceil 表示向上取整
R = T mod F                      剩余次数
M = T - R                        完整组覆盖的原始次数
G = M / F                        主循环实际执行的组数
B = L + M × S                    分界索引
D = F × S                        新步长
```

为什么不重不漏？原始第 `n` 次（从 0 数）访问 `L + n×S`。只要 `n < M`，就能唯一写成 `n = g×F + k`，其中 `0 ≤ k < F`。代回得 `(L + g×D) + k×S`，括号内恰是组首。依次走完每组的 `k`，再从 `B` 走旧步长，顺序就和原循环一致。若 `F` 整除 `T`，`B` 可能超过未对齐的 `U`，但不会多出有效索引；实现也可以直接沿用等价的旧上界。

### 把 `%0` 到 `%10` 翻译成算术

下面按 `U ≥ L`、正步长、中间结果在相应整数范围内可表示来读。`divui` 按无符号整数除，`remsi` 按有符号整数取余。输出没有显式的 `max(0, …)`，不能把上面的数学公式当成对任意负区间、溢出或极端 `i32` 输入的实现保证。

| 值 | 计算 | `init=10, hi=7` |
|---|---|---:|
| `%0` | `U - L` | 7 |
| `%1` | `S - 1` | 0 |
| `%2` | 两者相加，为向上取整作准备 | 7 |
| `%3` | `%2 / S`，非负整数除法舍去小数 | 7 |
| `%4` | `%3 % F`，尾部次数 | 1 |
| `%5` | `%3 - %4`，不是组数 | 6 |
| `%6` | `%5 × S`，从次数换回距离 | 6 |
| `%7` | `L + %6`，分界索引 | 6 |
| `%8` | `S × F`，组首的步长 | 2 |
| `%9` | 主循环的结果 | 25 |
| `%10` | 尾循环的结果 | 31 |

例如距离 11、步长 2 时，直接做整数除法得到 5，但第六个位置离起点只有 10，仍然有效。先加 `2 - 1` 再除就得到 6。这里步长恰好为 1，整个前缀可以在纸上化为 `B = hi - hi % 2`。

```mermaid
flowchart TD
  H["%hi"] --> B["%7 分界索引"]
  B -->|上界| M["%9 主循环，步长 %8"]
  I["%init"] -->|初值| M
  B -->|下界| E["%10 尾循环，步长 1"]
  H -->|上界| E
  M -->|iter_args 初值| E
  E --> R["tt.return %10"]
```

两条线要分开检查：边界用同一个 `%7` 保证索引连续，尾循环 `iter_args(%arg3 = %9)` 保证状态连续。两个块里都打印了 `%arg3`，它们是各自的块参数，并不靠同名传值。

```cpp
int s = init;
int B = hi - hi % 2;
for (int i = 0; i < B; i += 2) {
  s += i;
  s += i + 1;
}
for (int i = B; i < hi; ++i) s += i;
return s;
```

| hi | B | 主体组数 | 尾部访问 | 返回值（初值 10） |
|---:|---:|---:|---|---:|
| 0 | 0 | 0 | 无 | 10 |
| 1 | 0 | 0 | 0 | 10 |
| 2 | 2 | 1 | 无 | 11 |
| 5 | 4 | 2 | 4 | 20 |
| 6 | 6 | 3 | 无 | 25 |
| 7 | 6 | 3 | 6 | 31 |

`hi=6` 时 `%10` 直接等于 `%9`，不需要另加 `scf.if`。`hi=1` 和 `hi=0` 返回值相同，前者却多执行了一次。这就是为什么只检查和会漏掉错误。

## 边界实验：输出只剩一个循环，它一定是主循环吗？

用 `seven.mlir` 改三个常量和因子。下面记录单跑 Triton 展开后的实际结构，索引区间用左闭右开记法。最后一行另在原循环属性里加了 `tt.num_stages = 3 : i32`。

| L, U, S | F | 展开后看到的结构 |
|---|---:|---|
| 0, 8, 1 | 2 | 一个步长 2 的主循环，没有尾部 |
| 0, 0, 1 | 4 | 没有循环，直接返回函数初值 |
| 0, 3, 1 | 4 | 没有完整组，仅保留 `[0,3)` 的单阶段尾循环 |
| 0, 4, 1 | 4 | 四份顺排计算，两个循环都没有 |
| 3, 14, 2 | 4 | 四份顺排计算，后接 `[11,14)` 步长 2 的单阶段尾循环 |
| 0, 10, 1 | 4 | `[0,8)` 步长 4 保留三阶段，`[8,10)` 步长 1 改成单阶段 |

第五行最容易误判。`T=6, R=2, M=4, G=1, B=11, D=8`。主循环只进一次，提升后输出如下：

```mlir
module {
  tt.func @odd(%arg0: i32) -> i32 {
    %c3_i32 = arith.constant 3 : i32
    %c14_i32 = arith.constant 14 : i32
    %c2_i32 = arith.constant 2 : i32
    %c11_i32 = arith.constant 11 : i32
    %c8_i32 = arith.constant 8 : i32
    %0 = arith.addi %arg0, %c3_i32 : i32
    %c1_i32 = arith.constant 1 : i32
    %1 = arith.muli %c2_i32, %c1_i32 : i32
    %2 = arith.addi %c3_i32, %1 : i32
    %3 = arith.addi %0, %2 : i32
    %c2_i32_0 = arith.constant 2 : i32
    %4 = arith.muli %c2_i32, %c2_i32_0 : i32
    %5 = arith.addi %c3_i32, %4 : i32
    %6 = arith.addi %3, %5 : i32
    %c3_i32_1 = arith.constant 3 : i32
    %7 = arith.muli %c2_i32, %c3_i32_1 : i32
    %8 = arith.addi %c3_i32, %7 : i32
    %9 = arith.addi %6, %8 : i32
    %10 = scf.for %arg1 = %c11_i32 to %c14_i32 step %c2_i32 iter_args(%arg2 = %9) -> (i32)  : i32 {
      %11 = arith.addi %arg2, %arg1 : i32
      scf.yield %11 : i32
    } {tt.num_stages = 1 : i32}
    tt.return %10 : i32
  }
}
```

从乘法读出副本偏移 `2,4,6`，加上组首 3，得到 `5,7,9`。连同第一份 3，四次完成后 `%9` 等于 `init + 24`，再加 11、13，最后是 `init + 48`。若误把新步长 8 用在副本内部，第二份就跑到了 11，与尾部撞车。

## 双状态加一次写入：让错误留下痕迹

副作用是结果值以外可观察的行为，例如把数据写到内存。下面 `!tt.ptr<i32>` 是指向 `i32` 元素的指针类型，`tt.addptr` 按元素偏移，`tt.store` 向地址写值。假设单个程序实例独占至少五个有效元素。保存成 `pair.mlir`：

```mlir
tt.func @trace(%out: !tt.ptr<i32>, %x: i32, %y: i32) -> (i32, i32) {
  %lo = arith.constant 0 : i32
  %hi = arith.constant 5 : i32
  %step = arith.constant 1 : i32
  %r:2 = scf.for %i = %lo to %hi step %step
      iter_args(%a = %x, %b = %y) -> (i32, i32) : i32 {
    %na = arith.addi %a, %i : i32
    %nb = arith.addi %b, %na : i32
    %p = tt.addptr %out, %i : !tt.ptr<i32>, i32
    tt.store %p, %nb : !tt.ptr<i32>
    scf.yield %na, %nb : i32, i32
  } {tt.loop_unroll_factor = 2 : i32}
  tt.return %r#0, %r#1 : i32, i32
}
```

`%r:2` 一次给两个结果命名，`%r#0` 和 `%r#1` 按位置取值。注意第二条加法用的是**本轮刚算出的** `%na`。运行 `"$OPT" pair.mlir --triton-loop-unroll`：

```mlir
module {
  tt.func @trace(%arg0: !tt.ptr<i32>, %arg1: i32, %arg2: i32) -> (i32, i32) {
    %c0_i32 = arith.constant 0 : i32
    %c5_i32 = arith.constant 5 : i32
    %c1_i32 = arith.constant 1 : i32
    %c4_i32 = arith.constant 4 : i32
    %c2_i32 = arith.constant 2 : i32
    %0:2 = scf.for %arg3 = %c0_i32 to %c4_i32 step %c2_i32 iter_args(%arg4 = %arg1, %arg5 = %arg2) -> (i32, i32)  : i32 {
      %4 = arith.addi %arg4, %arg3 : i32
      %5 = arith.addi %arg5, %4 : i32
      %6 = tt.addptr %arg0, %arg3 : !tt.ptr<i32>, i32
      tt.store %6, %5 : !tt.ptr<i32>
      %c1_i32_0 = arith.constant 1 : i32
      %7 = arith.muli %c1_i32, %c1_i32_0 : i32
      %8 = arith.addi %arg3, %7 : i32
      %9 = arith.addi %4, %8 : i32
      %10 = arith.addi %5, %9 : i32
      %11 = tt.addptr %arg0, %8 : !tt.ptr<i32>, i32
      tt.store %11, %10 : !tt.ptr<i32>
      scf.yield %9, %10 : i32, i32
    }
    %1 = arith.addi %0#0, %c4_i32 : i32
    %2 = arith.addi %0#1, %1 : i32
    %3 = tt.addptr %arg0, %c4_i32 : !tt.ptr<i32>, i32
    tt.store %3, %2 : !tt.ptr<i32>
    tt.return %1, %2 : i32, i32
  }
}
```

拿笔连四条线：`%4 → %9` 传第一路，`%5 → %10` 传第二路，`%9 → %10` 是第二份内部的依赖，`%8 → %11` 让第二次写入使用新索引。尾部先读 `%0#0` 更新第一路，再把它加到 `%0#1`。`tt.store` 不产生供 `yield` 使用的结果，仍然必须保留。

取 `x=1, y=10`，手算的验收记录为：

| i | 新 a | 新 b | 写入事件（偏移，值） |
|---:|---:|---:|---|
| 0 | 1 | 11 | (0, 11) |
| 1 | 2 | 13 | (1, 13) |
| 2 | 4 | 17 | (2, 17) |
| 3 | 7 | 24 | (3, 24) |
| 4 | 11 | 35 | (4, 35) |

函数应返回 `(11,35)`。文本里有三处 store，运行时是 `2 组 × 2 + 1 = 5` 次。若误把 `%11` 的偏移换回 `%arg3`，返回值仍对，偏移 0、2 却会被覆盖。若重复写完全相同的值，连最终数组也可能看不出来，需要记录事件或用计数插桩。这里检查的是 IR，表是运行时预期，不是 GPU 实测。

可以把下面几行保存为 `pair.check`，让 FileCheck 绑定第一次捕获的名字，再要求后面使用同一个名字。`CHECK-NEXT` 还要求紧接上一行；这是针对当前打印形式的回归测试，并非通用等价性证明。

```text
CHECK: [[A:%[0-9]+]] = arith.addi
CHECK-NEXT: [[B:%[0-9]+]] = arith.addi {{.*}}, [[A]] : i32
CHECK: tt.store
CHECK: [[J:%[0-9]+]] = arith.addi
CHECK-NEXT: [[C:%[0-9]+]] = arith.addi [[A]], [[J]] : i32
CHECK-NEXT: [[D:%[0-9]+]] = arith.addi [[B]], [[C]] : i32
CHECK-NEXT: [[P:%[0-9]+]] = tt.addptr {{.*}}, [[J]] :
CHECK-NEXT: tt.store [[P]], [[D]] :
CHECK-NEXT: scf.yield [[C]], [[D]] :
```

```bash
"$OPT" pair.mlir --triton-loop-unroll | FileCheck-23 pair.check
```

## 写自己的优化器：只决定展开谁，把复制交给 SCF

复用 MLIR 有三个不同入口。先问自己想控制到哪一层：

| 需要控制什么 | 入口 | 例子 |
|---|---|---|
| 完整步骤的顺序 | PassManager，按顺序执行 Pass 的管理器 | 先规范化，再消除公共子表达式 |
| 哪些局部规则反复匹配 | RewritePatternSet，容纳改写规则的集合 | 把已有 `populate…Patterns` 填入的规则与自己的规则组合 |
| 对哪一个对象、以什么参数做一次变换 | Transformation Utility，直接调用的变换函数 | `loopUnrollByFactor(loop, factor)` |

第一种用法大致如下，假设已有上下文 `ctx` 和模块 `module`：

```cpp
// mlir/Pass/PassManager.h 和 mlir/Transforms/Passes.h
PassManager pm(&ctx);
pm.addPass(createCanonicalizerPass());
pm.addPass(createCSEPass());
if (failed(pm.run(module))) return failure();
```

规范化（canonicalization）尽量把等价写法化成常见的简洁形式。CSE 会在安全时复用已经算过的相同表达式。第二种常见于 `addptr(addptr(...))` 这类局部匹配：用 `patterns.add<MyPattern>(&getContext())` 加规则，再由 `applyPatternsGreedily` 反复尝试，直到没有变化或达到限制。若规则属于方言转换，还要按转换目标、类型转换器等要求交给转换驱动器，不能看到 `populate` 就一律塞给贪心驱动器。

这里用第三种。`loopUnrollByFactor` 不是可直接 `pm.addPass` 的 Pass。我们写一个模块 Pass 管策略，再把它注册到一个命令行工具里。

### 完整的 lab.cpp

下面是独立的 MLIR 23 程序，输入约定与前面一样，因子使用小的 `i32`。不链接 Triton，也不假装能解析 `tt.load`。用标准函数包住原来的 SCF 循环即可验证展开算法。

```cpp
#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/SCF/IR/SCF.h"
#include "mlir/Dialect/SCF/Utils/Utils.h"
#include "mlir/IR/Builders.h"
#include "mlir/IR/BuiltinOps.h"
#include "mlir/IR/DialectRegistry.h"
#include "mlir/Pass/Pass.h"
#include "mlir/Tools/mlir-opt/MlirOptMain.h"

using namespace mlir;
namespace {
constexpr llvm::StringLiteral key = "tt.loop_unroll_factor";
struct LoopUnrollPass : PassWrapper<LoopUnrollPass, OperationPass<ModuleOp>> {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(LoopUnrollPass)
  StringRef getArgument() const override { return "lab-loop-unroll"; }
  StringRef getDescription() const override { return "Unroll annotated SCF loops"; }
  void getDependentDialects(DialectRegistry &r) const override {
    r.insert<arith::ArithDialect, scf::SCFDialect>();
  }
  void runOnOperation() override {
    ModuleOp module = getOperation();
    SmallVector<scf::ForOp, 4> loops;
    module.walk<WalkOrder::PostOrder>([&](scf::ForOp loop) {
      auto attr = loop->getAttrOfType<IntegerAttr>(key);
      if (attr && attr.getInt() > 1)
        loops.push_back(loop);
    });
    Builder builder(&getContext());
    for (auto loop : loops) {
      auto factor = cast<IntegerAttr>(loop->removeAttr(key)).getInt();
      FailureOr<UnrolledLoopInfo> result = loopUnrollByFactor(loop, factor);
      if (failed(result)) continue;
      if (!result->epilogueLoopOp) continue;
      scf::ForOp tail = *result->epilogueLoopOp;
      tail->setAttr("tt.num_stages", builder.getI32IntegerAttr(1));
    }
  }
};
} // namespace

int main(int argc, char **argv) {
  DialectRegistry registry;
  registry.insert<arith::ArithDialect, scf::SCFDialect, func::FuncDialect>();
  PassRegistration<LoopUnrollPass>();
  return asMainReturnCode(MlirOptMain(argc, argv, "Loop lab\n", registry));
}
```

在提供 `libMLIR.so`、`libLLVM` 和开发头文件的 Linux 环境下：

```bash
L=/usr/lib/llvm-23
g++ -std=c++17 -I"$L/include" lab.cpp -L"$L/lib" \
    -Wl,-rpath,"$L/lib" -lMLIR -lLLVM -o lab-opt
./lab-opt --help | grep lab-loop-unroll
sed -e 's/tt\.func /func.func /g' -e 's/tt\.return /func.return /g' \
    seven.mlir > std.mlir
./lab-opt std.mlir --pass-pipeline='builtin.module(lab-loop-unroll)'
```

`-I` 找头文件，`-L` 找链接库，`rpath` 让程序启动时也能找到动态库。替换只适用于这类纯 SCF、Arith 函数；`tt.loop_unroll_factor` 和 `tt.num_stages` 是命名属性，仍保留。不要照此替换 `pair.mlir`，它真的需要 Triton 方言。

我把 `seven`、`dyn` 和边界表六个函数合在一起分别跑两个工具。把 Triton 输出的 `tt.func`、`tt.return` 对齐到标准打印器的 `func.func`、`return` 后，八例文本相同。对 Triton 输出再跑一次展开也没有差异。下面是单例的对照命令：

```bash
"$OPT" seven.mlir --triton-loop-unroll | \
  sed -e 's/tt\.func /func.func /g' -e 's/tt\.return /return /g' > expected.mlir
./lab-opt std.mlir --lab-loop-unroll | diff -u expected.mlir -
```

### 从 main 走到 getOperation()

```mermaid
sequenceDiagram
  participant C as 命令行工具
  participant R as Pass 注册表
  participant P as PassManager
  participant L as LoopUnrollPass
  C->>R: 注册 lab-loop-unroll 的构造方式
  C->>P: 解析流水线并运行模块
  P->>L: 建立当前运行状态，调用 runOnOperation()
  L->>L: getOperation() 取 ModuleOp
  L->>L: 后序收集，再逐个展开
  L-->>P: 本次处理结束
```

`DialectRegistry` 告诉工具能解析哪些方言。`getDependentDialects` 声明变换本身可能创建哪些方言的操作，两者不是一回事。`PassRegistration` 用 `getArgument()` 提供的名字注册构造方法，`getDescription()` 提供帮助文本。若直接在 C++ 中 `pm.addPass(std::make_unique<LoopUnrollPass>())`，不必先注册命令行名字。

`OperationPass<ModuleOp>` 指定运行锚点，也就是每次调用交给 Pass 的根操作。管理器在调用无参 `runOnOperation()` 前已经设置好了当前操作和分析管理器。因此 `ModuleOp module = getOperation()` 取的是这次的模块，不是刚访问到的循环，更不是全局搜索模块。

```cpp
ModuleOp module = getOperation();           // Pass 的当前对象
Operation *raw = module.getOperation();    // 解开具体 Op 句柄
module.walk([&](scf::ForOp loop) {
  Operation *p = loop.getOperation();
  // p->getAttr(key) 与 loop->getAttr(key) 访问同一个底层对象
});
```

`ModuleOp`、`scf::ForOp` 都是包装 `Operation *` 的轻量句柄，`operator->()` 允许直接调用底层方法。若使用无具体类型的 `OperationPass<>`，当前对象是 `Operation *`。若改为 `OperationPass<func::FuncOp>`，通常通过 `pm.addNestedPass<func::FuncOp>(...)` 调度到各个标准函数；它不匹配 `tt.func`。Pass 管理器要求可独立调度的锚点满足 `IsolatedFromAbove` 等条件，即内部不能随便捕获外层 SSA 值。普通 `scf.for` 能直接读循环外的 `%out`，所以这里在模块内寻找它。

### 为什么类名写了两遍，宏里又写一遍？

`PassWrapper<LoopUnrollPass, OperationPass<ModuleOp>>` 把派生类自身传给基类模板，这种 C++ 写法叫 CRTP。模板因此知道具体类，可以提供按具体类型复制 Pass、取得类型名和判断类型的公共实现。这里复制的是 Pass 实例，与复制循环体没有关系。

`Pass *` 抹去了具体类的静态类型。要判断它是否属于本类，可以比较 `pass->getTypeID() == TypeID::get<LoopUnrollPass>()`。TypeID 标识 C++ 类型，不是命令行名字，不是 `i32` 这种 IR 类型，也不是每个实例单独领一个编号。

打开 `mlir/Support/TypeID.h`，内部宏的核心就是：

```cpp
static ::mlir::TypeID resolveTypeID() {
  static ::mlir::SelfOwningTypeID id;
  return id;
}
```

函数内的静态对象只初始化一次。可把它理解为用这个对象的地址表示身份，同类反复查询得到同一身份。两个 `.cpp` 都在匿名命名空间写 `struct LoopUnrollPass`，拼写相同却属于不同类型，不能安全依赖名字回退。`EXPLICIT` 表示显式提供解析方式，`INTERNAL` 针对内部链接类型，`INLINE` 表示在类内定义。宏还做可访问性检查，写在 `class` 里注意放到 `public:`。

- 匿名命名空间内手写 `PassWrapper`，就用示例里的宏。普通不参与 TypeID 查询的辅助类不用加。
- Triton 源码继承 `impl::TritonLoopUnrollBase`，来自 TableGen（根据声明生成 C++ 的工具）。先查生成的 `.inc` 是否已提供类型识别，不要重复定义。
- 需要跨库统一身份的公开类型，考虑头文件 `MLIR_DECLARE_EXPLICIT_TYPE_ID(my::PassT)`，在一个实现文件 `MLIR_DEFINE_EXPLICIT_TYPE_ID(my::PassT)`，并确保共享定义可见。

## walk 在走哪张图？为什么先处理内层？

```graphviz
digraph tree {
  node [shape=box];
  m [label="builtin.module"]; f [label="函数"];
  a [label="外层 scf.for A"]; b [label="内层 scf.for B"];
  m -> f [label="区域中的块"];
  f -> a; f -> "return";
  a -> b; a -> "外层 yield";
  b -> "arith.addi"; b -> "内层 yield";
}
```

`walk` 沿包含关系走，不会沿一个操作数追到生产它的操作。对图中结构，`module.getOps<scf::ForOp>()` 只看直接子操作，一个循环都看不到；`module.walk` 则能找到两个。

| 起点或 API | 会看什么 |
|---|---|
| `op->walk`、`module.walk`、`loop.walk` | 递归访问结构，操作起点本身也参与匹配；叶子加法也能调用 |
| `region.walk`、`block.walk` | 从区域或块向下看嵌套内容 |
| `block.getOps<T>()`、`region.getOps<T>()` | 当前块或该区域各块直接包含的 T，不钻进子区域 |
| `v.getUsers()`、`v.getDefiningOp()` | 沿 SSA 使用、定义关系走；块参数没有定义它的 Op |

回调参数写 `Operation *` 就接所有操作，写 `scf::ForOp` 就只接该类。`[&]` 允许回调按引用访问外面的 `loops`。想看筛选前的次序，在收集前插入：

```cpp
module.walk([](Operation *op) { llvm::errs() << op->getName() << "\n"; });
```

普通单参数回调默认后序，即先子后父。图中只看循环得到 B、A；显式改成 `WalkOrder::PreOrder` 就是 A、B。收集用的 `SmallVector<scf::ForOp, 4>` 在内部预留四个句柄，超过四个会扩容；`push_back` 没有深拷贝循环。

**先收集**固定本轮要处理的对象，**后序**决定这些对象以什么顺序改写。两者解决不同问题。若名单是 A、B，先展开 A 会产生 B 的副本 B′，名单中却没有 B′；有些结构变换还可能让旧句柄失效。先处理 B，再展开 A，复制的就是处理完的 B。

做个嵌套练习：外层 `i=0..7`、内层 `j=0..3` 都用因子 2，内层更新 `s = s + 10*i + j`，内层返回值作为外层的 `yield`。预期结构用伪代码写成：

```cpp
for (int i = 0; i < 8; i += 2) {
  for (int j = 0; j < 4; j += 2) {
    s += 10*i + j;
    s += 10*i + j + 1;
  }
  for (int j = 0; j < 4; j += 2) {
    s += 10*(i+1) + j;
    s += 10*(i+1) + j + 1;
  }
}
```

检查两个内层步长都是 2，第二个内层循环以第一个的结果为初值，并且读取 `i+1`。第一组贡献 `6 + 46 = 52`，全部贡献 `4×10×28 + 8×6 = 1168`。注意这不是把两个内层循环合成一个；那是另一种叫 unroll-and-jam 的变换，需要额外检查依赖。

## 展开前删一个属性，展开后又写一个属性

`getAttrOfType<IntegerAttr>` 同时查名字和类型。缺失或类型不符得到空句柄。`attr && ...` 会短路，空句柄不会执行 `getInt()`。缺省效果等于因子 1；显式 0、1 或负数同样跳过，已有属性留在原处。下面这行只对已筛中的循环执行：

```cpp
auto factor = cast<IntegerAttr>(loop->removeAttr(key)).getInt();
```

`removeAttr` 解除操作与属性的关联，同时返回旧属性。属性存储由 MLIR 上下文管理，仍能读它。`cast` 假设类型已知正确；若不确定，应先查询或用可失败的转换。这里依赖收集和使用之间没有其他代码改掉候选属性。

为什么要在调用前删？一是防止下一轮 Pass 把同一请求从两份再变成四份；二是生成尾循环可能克隆原循环，事后只删主体就晚了。代价是即使工具返回失败，也已经消费了提示。示例与 Triton 一样继续处理其他候选；强制要求展开时，应发出诊断、`signalPassFailure()` 并返回，而不是把失败当作成功，也不能假定失败自动回滚。

### 把 result 的每一层类型写出来

以本机 `mlir/Dialect/SCF/Utils/Utils.h` 为准：

```cpp
struct UnrolledLoopInfo {
  std::optional<scf::ForOp> mainLoopOp = std::nullopt;
  std::optional<scf::ForOp> epilogueLoopOp = std::nullopt;
};
FailureOr<UnrolledLoopInfo> loopUnrollByFactor(
    scf::ForOp forOp, uint64_t unrollFactor,
    function_ref<void(unsigned, Operation *, OpBuilder)> annotateFn = nullptr);
```

第三个参数是可选的副本标注回调，能接收编号、操作和构建器。这里的 23 版声明没有某些新版文档里的第四个 `shouldPromoteIfSingleIteration` 参数。移植时先看编译器实际包含的头文件。

`LogicalResult` 只报告成败，`FailureOr<T>` 在成功时还带一个 T。里面的 `optional` 再回答对应循环是否有句柄。**变换失败、成功但尾部只剩直线代码、成功且有尾循环，是三种不同情况。** Triton 的紧凑写法：

```cpp
if (succeeded(result) && result->epilogueLoopOp)
  (*result->epilogueLoopOp)->setAttr("tt.num_stages",
                                     builder.getI32IntegerAttr(1));
```

逐层拆开，对照 `lab.cpp` 的两个 `continue`：

```cpp
if (failed(result)) continue;
UnrolledLoopInfo &info = *result;
std::optional<scf::ForOp> &maybeTail = info.epilogueLoopOp;
if (!maybeTail.has_value()) continue;
scf::ForOp tail = *maybeTail;
Operation *rawTail = tail.getOperation();
IntegerAttr one = builder.getI32IntegerAttr(1);
rawTail->setAttr("tt.num_stages", one);
```

第一个箭头穿过 `FailureOr`，星号取出 `optional` 内的句柄，最后一个箭头借助 Op 包装类访问底层操作。完全展开后可能一个循环都不剩，所以调用后不要再对原 `loop` 无条件 `dump()`。要观察仍存在的循环，先检查返回的对应成员。

### 为什么尾循环要显式设成 1？

软件流水线让不同迭代的工作处在不同阶段，例如计算第 0 块时加载第 1 块。启动时还没东西可算，最后一次加载后还要排空剩余计算。尾部最多 `F-1` 次，往往不值得为它增加准备、同步和缓冲。Triton 源码明确要求不对尾循环做多级流水化。删除 `tt.num_stages` 可能退回默认配置，显式写 1 才传达单阶段策略。**1 不是尾循环的次数**：上面的 10 次、因子 4 就有两次尾部迭代。

| 提示或参数 | 10 次、因子 4、原阶段数 3 的结果 |
|---|---|
| `tt.loop_unroll_factor` | 已消费，两边均没有 |
| `step` | 主体 4，尾部 1，控制索引递增 |
| `tt.num_stages` | 主体 3，尾部 1，指导后续流水线 |

这里 `Builder` 只构造 `1 : i32` 这个属性，不需要插入点。若要在块中插一条 `%one = arith.constant 1 : i32`，才需要能创建操作、知道插在哪里的 `OpBuilder`。普通独立 Pass 可以直接 `setAttr`；处于 `matchAndRewrite` 时要用 `rewriter.modifyOpInPlace(op, [&] { ... });` 通知驱动器，否则它维护的待处理列表可能与实际 IR 不一致。独立变换若也要通知监听器，可用 `IRRewriter`。

## 进入 SCF 工具内部：复制为什么不会读错旧值？

沿 [SCF Utils.cpp](https://mlir.llvm.org/doxygen/Dialect_2SCF_2Utils_2Utils_8cpp_source.html) 搜 `loopUnrollByFactor`、`promoteIfSingleIteration` 和 `generateUnrolledLoop`。在线源码随版本移动，重点辨认三类动作：计算分界和创建尾部、复制原始块中的操作、改接最后的终结操作。可把核心过程写成下面的伪代码，省略插入点、空循环和提升分支：

```cpp
originalOps = snapshot(body.without_terminator());
originalYield = snapshot(yield.getOperands());
last = originalYield;                    // 第 0 份已在块中
for (unsigned k = 1; k < F; ++k) {
  IRMapping map;
  for (auto [arg, value] : llvm::zip(iterArgs, last))
    map.map(arg, value);
  if (!iv.use_empty()) map.map(iv, makeIndex(iv, k, oldStep));
  for (Operation &op : originalOps)
    builder.clone(op, map);
  last = mapEachWithLookupOrDefault(originalYield, map);
}
yield.setOperands(last);
```

`snapshot` 在这里表示固定原范围，不能边追加边把新副本也当模板。`llvm::zip` 像拉链一样按位置配对；循环签名保证参数与交出值个数一致。`IRMapping` 是旧对象到新对象的映射表，可记录值、块和操作。`clone` 根据已有映射选择输入，再把新产生的结果补进映射。未改动的外部常量可以沿用，直接交出的块参数则必须查表。

用三步计算试着手工维护第二份的表，`%two` 定义在外面：

```mlir
%a = arith.addi %s, %i : i32
%b = arith.muli %a, %two : i32
%c = arith.subi %b, %i : i32
scf.yield %c : i32
```

| 时刻 | 新映射 | 第二份实际计算 |
|---|---|---|
| 开始 | `%s → %c`，`%i → %i1` | 输入是第一份最终值和新索引 |
| 复制加法 | `%a → %a1` | `%a1 = %c + %i1` |
| 复制乘法 | `%b → %b1` | `%b1 = %a1 × %two` |
| 复制减法 | `%c → %c1` | `%c1 = %b1 - %i1` |
| 读回原 yield 的操作数 | 查 `%c` 得 `%c1` | 最终 `scf.yield %c1` |

表里 `%s → %c` 和 `%c → %c1` 并不矛盾。复制第一条加法时已经连接到了原 `%c`；后来记下新结果，不会回头把这条边改成自我依赖。再做第三份时，要把 `%s` 映到 `%c1`。双状态例子只是把第一行的状态映射从一对变为两对。

## 真正的矩阵乘法：一组做两次 dot，张量变宽了吗？

计算 `A[128,256] × B[256,128]`，共享的维度 K 长 256。每次沿 K 取 32 个元素宽的小块（tile），正好八轮。以下是核函数片段，假设地址张量已按步幅建好，大小正好整除：

```python
acc = tl.zeros((128, 128), dtype=tl.float32)
for k in tl.range(0, 8, loop_unroll_factor=2, num_stages=3):
    a = tl.load(pa)
    b = tl.load(pb)
    acc = tl.dot(a, b, acc)
    pa += 32 * stride_ak
    pb += 32 * stride_bk
```

`tl.dot` 在这里做块矩阵乘加。`stride_ak` 是 A 沿 K 前进一步跨过的元素数，B 同理。若循环传递的是累加器与两组地址，展开后依赖可简写为以下 TTIR 示意（省略类型，不能直接解析）：

```mlir
scf.for %k = %zero to %eight step %two
    iter_args(%acc = %init, %pa = %p, %pb = %q) {
  %a0 = tt.load %pa
  %b0 = tt.load %pb
  %acc0 = tt.dot %a0, %b0, %acc
  %pa1 = tt.addptr %pa, %da
  %pb1 = tt.addptr %pb, %db
  %a1 = tt.load %pa1
  %b1 = tt.load %pb1
  %acc1 = tt.dot %a1, %b1, %acc0
  %pa2 = tt.addptr %pa1, %da
  %pb2 = tt.addptr %pb1, %db
  scf.yield %acc1, %pa2, %pb2
}
```

这里没有直接使用 `%k`，第二份靠更新后的地址选中下一块，不必为了形式完整硬造 `%k+1`。单看循环体，加载从 2 变 4，乘加从 1 变 2，地址更新从 2 变 4，终结操作仍是 1。循环从八轮变四轮，总计仍是十六次块加载、八次块乘加。

若输入用半精度，两个 dot 各自仍吃 `tensor<128x32xf16>` 和 `tensor<32x128xf16>`，传下去的累加器仍是 `tensor<128x128xf32>`。一次主迭代覆盖 K 的 64 个位置，不代表生成了一个 K 为 64 的 dot。

```graphviz
digraph tiles {
  node [shape=box];
  p [label="初始 A、B 地址"]; a [label="加载 A0、B0"];
  q [label="地址前进一块"]; b [label="加载 A1、B1"];
  d [label="dot 0"]; e [label="dot 1"];
  p -> a -> d; p -> q -> b -> e;
  "初始 acc" -> d; d -> e [label="acc0"]; e -> "下一组 acc";
}
```

沿箭头看，第二个 dot 必须等第一个的累加结果，第二组加载却没有这条数据依赖。若地址已就绪且没有冲突的内存访问，调度器就有机会提早发出加载。这叫指令级并行（ILP）：在同一条执行流里让相互独立的工作重叠。图只画了数据依赖，并没有证明硬件已经重叠执行。

展开还让 `addptr(addptr(p, da), da)` 在同一块内可见。若类型与溢出规则允许，后续规则可把第二个地址写成 `addptr(p, da + da)`；第一个地址还供加载使用，不能顺手删掉。能否触发取决于展开之后是否再运行相应规则。控制跳转可能减少，代价则是代码增大、更多值同时存活、寄存器压力升高。要判断因子 2 还是 4 快，应固定输入形状和流水线配置，对照最终代码、寄存器用量与耗时，不能只数 TTIR 行数。

## 自定义方言能复用这套算法吗？先找谁是被变换的对象

假设给神经网络处理器（NPU）设计一组 `caisa.*` 操作。下面是两种不同的设计，均为示意：

```mlir
scf.for %i = %lo to %hi step %step {
  caisa.dma_load %i
  caisa.compute %i
  caisa.dma_store %i
  scf.yield
} {tt.loop_unroll_factor = 2 : i32}
```

```mlir
caisa.for %i = %lo to %hi step %step {
  caisa.compute %i
  caisa.yield
} {tt.loop_unroll_factor = 2 : i32}
```

第一个循环的外壳就是 `scf::ForOp`。内部复制走的是 `builder.clone(Operation &, IRMapping &)` 这类通用机制，不要求每条自定义操作实现专门的展开接口。名字、属性、位置、结果类型及嵌套区域等随操作复制，输入按映射重接。`pair.mlir` 已经给出一个跨方言的实际例子：SCF 工具同样复制了 Triton 的指针运算和写入。

第二个循环会遇到两道门槛：`walk` 的回调只匹配 `scf::ForOp`；即使放宽筛选，工具的第一个参数仍是 `scf::ForOp`。`caisa::ForOp` 即便提供同名 `getStep()`，并实现 `LoopLikeOpInterface`，也不会变成 `scf::ForOp`。强制 `cast` 只会检查类型，不能翻译语义。可以先把等价的自定义循环转换到 SCF，或为新的控制语义另写变换。

```mermaid
flowchart TD
  U["想复用变换"] --> Q{"入口要求什么？"}
  Q -->|具体类型| S["scf::ForOp：外壳须匹配"]
  S --> C["内部按 Operation 克隆，检查复制是否合法"]
  Q -->|接口| I["提供算法实际调用的方法"]
  Q -->|通用操作| O["继续找内部类型判断和副作用检查"]
  Q -->|区域与回调| F["调用者提供判断与移动策略"]
  C --> V["检查产物、控制流与资源约束"]
  I --> V
  O --> V
  F --> V
```

### 用 LICM 对照：这次接口真的有用

循环不变量外提（LICM）把每轮都相同且可以安全提前执行的操作移到循环外。例如 `out[i] = a*b + i` 中，若 `a,b` 是外部整数值，普通不带额外限制的乘法可提到循环前；`+ i` 不能。和展开不同，外提会把多次执行变成一次，甚至可能让零次循环中的操作执行一次。

在 `mlir/Transforms/LoopInvariantCodeMotionUtils.h` 中能看到两种入口：

```cpp
size_t moveLoopInvariantCode(LoopLikeOpInterface loopLike);
size_t moveLoopInvariantCode(
    ArrayRef<Region *> regions,
    function_ref<bool(Value, Region *)> isDefinedOutsideRegion,
    function_ref<bool(Operation *, Region *)> shouldMoveOutOfRegion,
    function_ref<void(Operation *, Region *)> moveOutOfRegion);
```

第一种用接口。接口（Interface）是一组可通过共同名字调用的行为约定，各方言提供各自的实现。下面的 Pass 片段不需要枚举方言名：

```cpp
// 还需 mlir/Interfaces/LoopLikeInterface.h
getOperation().walk([](LoopLikeOpInterface loop) {
  size_t moved = moveLoopInvariantCode(loop);
  llvm::errs() << "moved: " << moved << "\n";
});
```

设计自定义循环时，可从 TableGen 的 `DeclareOpInterfaceMethods<LoopLikeOpInterface>` 入手。声明会生成相关方法声明，不会替你发明硬件语义。打开 `mlir/Interfaces/LoopLikeInterface.td` 查默认实现，再对照目标工具调用点：

| 接口方法 | 实现要回答的问题 |
|---|---|
| `getLoopRegions()` | 哪些区域是重复执行的部分？准备区算不算？ |
| `isDefinedOutsideOfLoop(v)` | `v` 在进入循环前就可用吗？块参数不能只看 `getDefiningOp()` |
| `moveOutOfLoop(op)` | 移到哪儿才仍然保证定义先于所有使用？ |
| `getLoopInductionVars()`、`getLoopLowerBounds()`、`getLoopUpperBounds()`、`getLoopSteps()` | 能否描述迭代空间？不是每个工具都需要全部信息 |

第二个重载接收区域指针的只读视图 `ArrayRef` 和三个回调。`function_ref` 是借用的可调用对象引用。对一个尚未实现循环接口的特殊区域，可以在调用期间分别提供“值在外面吗”“该操作可以移出去吗”“具体怎么移”。第二个判断绝不能只写 `return true`：例如除数可能为零，而循环原本可能一次都不进，贸然提前执行就改变了行为。

### Trait 不是优化开关，副作用也不只指普通内存

Trait 是附在操作类上的共同性质、约束或实现，可用 `op->hasTrait<OpTrait::Elementwise>()` 查询逐元素性质；Interface 常用 `dyn_cast<LoopLikeOpInterface>(op)` 查询，成功后才能按接口调用方法。Trait 也能提供方法和验证逻辑。两者都要依据真实语义声明。

| 自定义操作 | 值得建模的内容 | 可以帮助哪些判断 |
|---|---|---|
| 普通逐元素加法 | 语义确实满足时用 `Pure`、`Elementwise`，需要时加类型推导接口 | 是否能安全提前、删除或复用相同计算 |
| 矩阵乘法 | `TilingInterface`、适用时的 `DestinationStyleOpInterface` | 怎样切块，哪一个输入充当输出初值 |
| 张量结果 | `InferShapedTypeOpInterface`、`ReifyRankedShapedTypeOpInterface` | 推断形状，或把运行时维度变成 SSA 值 |
| 张量转实际存储 | `BufferizableOpInterface` | 哪些缓冲区能复用、哪些读写可能冲突 |
| 循环与分支 | `LoopLikeOpInterface`、`RegionBranchOpInterface` | 哪些区域执行、值如何在区域间传递 |
| 搬运、启动引擎、写寄存器 | `MemoryEffectOpInterface`、资源及异步完成依赖 | 哪些操作不能删、不能交换或提前 |

`Pure` 组合了无内存效果和可安全推测执行的承诺。后者指即使在原本不执行的路径上提前做也安全，可结合 `ConditionallySpeculatable` 理解。`Elementwise` 只说逐元素，不自动给出这些保证。

假设 `caisa.write_reg` 每次写相同数值都会触发一次设备动作。即使地址、数值都在循环外定义，也不能把八次写压成一次。错误标成纯操作，还可能让死代码消除（DCE）把无结果的写删掉。相反，两个相同的纯 `caisa.add` 若操作等价且前一定义支配后一个位置（所有到达后者的路径都经过前者），通用 CSE 就有机会复用前者。查 `isOpTriviallyDead`、`isMemoryEffectFree`、`isSpeculatable`，能看到删除、内存效果和提前执行分别在问什么。

### 能复制一条 DMA，不等于能安排它提前执行

DMA 是不由计算单元逐个搬数据的传输机制。假设计算引擎与搬运引擎独立，片上暂存空间可放两组数据，才有机会让两个缓冲区交替使用：

```text
提交搬运 k 到缓冲 0；等搬运完成
启动异步计算 k，读取缓冲 0
提交搬运 k+1 到缓冲 1
等计算 k 完成，拿到新累加值；等缓冲 1 就绪
启动计算 k+1，读取缓冲 1 和新累加值
在复用缓冲 1 或读取最终结果前等待相应完成事件
```

如果完成事件用 SSA 值表示，克隆时可以沿映射重接；若事件槽号只是写死在属性里的 `0`，通用克隆不会替第二份自动分配 `1`。必须另外检查槽位冲突、缓冲容量、读写顺序和等待条件。展开还可能增大控制指令体积，破坏硬件短循环的映射条件。

因此，当上下界、步长和携带值已足以表达语义时，可以保留 `scf.for`，把自定义计算放进循环体，复用展开、剥离特殊迭代和规范化等工具，再根据资源和调度结果降到硬件循环或普通分支。若地址生成器隐式步进、特殊同步或多引擎执行规则无法这样表达，就要优先保住这些语义。

## 下一次拿到陌生的变换函数，怎样读源码？

先用本机头文件定位入口，再进同版本实现。下面的命令也能检查网上的示例是否适合手头的开发包：

```bash
H=/usr/lib/llvm-23/include/mlir
rg -n 'UnrolledLoopInfo|loopUnroll(ByFactor|Full|JamByFactor)' "$H/Dialect/SCF/Utils/Utils.h"
rg -n 'moveLoopInvariantCode|function_ref' "$H/Transforms/LoopInvariantCodeMotionUtils.h"
rg -n 'class PassWrapper|class OperationPass|getOperation\(' "$H/Pass/Pass.h"
rg -n 'INTERNAL_INLINE_TYPE_ID|SelfOwningTypeID' "$H/Support/TypeID.h"
rg -n 'getLoopRegions|moveOutOfLoop|isDefinedOutsideOfLoop' "$H/Interfaces/LoopLikeInterface.td"
```

1. **看入口。** 参数是具体操作、接口、普通 `Operation *`，还是区域加回调？先区分循环外壳和循环体。
2. **看内部判断。** 搜 `isa`、`dyn_cast`、`hasTrait`、效果检查和提前返回。通用指针并不保证内部没有写死类型。
3. **看创建与删除。** 搜 `clone`、`create`、`erase`、`promote`。确认输出方言在当前编译阶段是否合法、旧句柄是否还能用。例如分块入口接收接口，结果仍可能固定创建 `scf.for` 或 `scf.forall`。
4. **用反例检查语义。** 改成非单位步长检查索引，给第二路状态引入对第一路新值的依赖，再加一次可观察写入。最后把 Pass 跑两次，检查提示是否只消费了一次。

回到最初那两行加法：把第二行的 `s` 改成 `a`，才真正完成两轮工作。读标量循环找这条边，读矩阵乘法找前一个 dot 的累加器和更新后的地址，读自定义硬件循环还要找完成事件。每次都可以问同一个具体问题：**下一份工作开始时，拿到的是上一份刚交出的状态吗？**
