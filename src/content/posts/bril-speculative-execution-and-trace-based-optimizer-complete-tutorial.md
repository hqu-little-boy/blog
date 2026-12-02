---
author: hqu-little-boy
pubDatetime: 2026-12-02T02:01:00Z
title: 基于投机执行的 Trace 优化器完全指南：从硬件 ROB/IA-64 投机、Bril Speculative Execution 扩展、解释器 NET 轨迹录制到超块 SSA 优化、CFG 缝合与 STM 事务回滚（C++17 实战）
featured: false
draft: false
tags:
  - 编译原理
  - 编译器优化
  - Bril
  - 投机执行
  - Trace优化
  - JIT
  - 计算机体系结构
  - C++
  - 教程
description: 面向初学者与系统工程师的 Trace-Based Optimizer（基于轨迹的投机优化器）全景深度教程（以 Cornell CS6120 Tracing via Speculation 为核心骨架，全面拓展微架构硬件投机、编译器导引投机、动态剖析理论、超块 SSA 优化、去优化防抖与软件事务内存）。从 AOT/PGO/Tracing JIT 演进连续谱出发，横跨乱序 CPU RAT/ROB/Pipeline Squash、Spectre 瞬态侧信道、Intel TSX 与 Itanium ld.s/chk.s 硬件投机；深入解析 Bril 工具链、speculate/guard/commit 形式化语义、环境栈隔离模型、四类投机形态及副作用/嵌套/堆内存陷阱；手把手解剖 brili.ts evalInstr 插桩、HP Dynamo NET 算法、TraceMonkey Trace Tree 与跨过程 Trace 内联；详解 Basic Block -> EBB -> Superblock -> Hyperblock 演进、零 Phi 直线 SSA 重命名、区间蕴含 Guard 消除、守卫提升安全边界、循环展开特化、Fast/Slow 缝合防死循环拓扑与熔断器，以及 Eager Undo Log 与 Lazy Write Buffer（含指针别名转发）。每个首次出现的术语均附零门槛解释，配备 14 张 Graphviz 与 Mermaid 可视化图表，提供 6 个 GCC C++17 零警告编译运行的完整实验源码与实测输出，以及 10 道高阶思考题。
---

> **导读**：在上一篇[《动态编译器（Dynamic Compilers & JIT）完全指南》](/posts/dynamic-compilers-jit-method-tracing-osr-deoptimization-complete-tutorial/)中，我们已经剖析过**追踪即时编译器（Tracing JIT）**如何在程序运行时把热点路径录制成直线机器码，配合 **Guard（守卫）** 与 **去优化（Deoptimization）** 实现跨分支、跨函数的极致加速。
>
> 然而，从零搭建一个工业级 Tracing JIT 的工程门槛极高——你必须同时维护字节码解释器、动态机器码汇编器（Codegen）、操作系统 `W^X` 可执行内存页管理、GC 安全点（Safepoint），以及极易出错的 **OSR 栈帧重构（Frame Reconstruction）**。庞大的基础设施往往会掩盖“Tracing 优化”本身的核心算法与语义本质。
>
> 有没有一种方式，能**剥离复杂的动态运行时脚手架，仅凭静态编译期（AOT）的中间表示改写，就完整掌握 Tracing 优化器的核心机制**？
>
> 这正是康奈尔大学 **Cornell CS6120 (Advanced Compilers)** 的经典设计：在教学中间表示 **Bril** 中引入仅包含三条指令的 **Speculative Execution Extension（投机执行扩展）**——`speculate`、`guard`、`commit`，并在参考解释器 `brili.ts` 中插桩录制执行轨迹（Trace），最终打造一个 **AOT Trace-Based Optimizer（提前编译模式的轨迹优化器）**！
>
> 本文将完整涵盖该课程主题，并面向初学者与编译/体系结构工程师全面拓展所有相关上下游知识：**硬件 CPU 投机微架构（ROB/RAT/TSX/IA-64 `chk.s`）与 Spectre 类比 -> Bril 语义与环境栈状态机 -> `brili.ts` 插桩、Dynamo NET 算法与跨过程 Trace 内联 -> 超块（Superblock）零 Phi SSA 优化与区间蕴含 Guard 消除 -> Trace Stitching 防死循环拓扑与熔断防抖 -> 堆内存 STM（Undo Log 与 Write Buffer 别名转发）**。全文对**每一个首次出现的专业术语**均提供零门槛通俗解释，配备 **14 张 Graphviz 与 Mermaid 可视化图表**（支持缩放、拖拽、全屏与查看源码），内嵌 **6 份独立、零依赖、在 `g++ -std=c++17 -O2 -Wall -Wextra` 下零警告编译通过的 C++17 实验源码与实机实测输出**，文末附带 **10 道高阶思考题与英汉术语对照表**。

---

## 目录（Table of contents）

---

## 零、初学者前置核心名词速查表

在正式进入底层架构与编译器算法前，先花 2 分钟浏览这张“概念地图”。**正文里每一个术语首次正式出场时，我们还会结合代码、生活类比和可视化图表再展开精讲**：

| 术语 / 缩写 | 英文全称 | 零门槛通俗解释 |
| :--- | :--- | :--- |
| **Bril** | Big Red Intermediate Language | 康奈尔大学 CS6120 课程专为编译器教学打造的极简中间表示语言（得名于康奈尔“大红熊”校色），兼具人类可读文本（`.bril`）与机器友好的 JSON AST 形态。 |
| **AOT / PGO / JIT** | Ahead-of-Time / Profile-Guided / JIT | **AOT**：运行前静态编译；**PGO**：先跑一遍收集统计信息，再指导二次 AOT 编译；**JIT**：运行中一边跑一边动态编译热点代码。 |
| **Trace（执行轨迹）** | Execution Trace | 程序实际跑起来时**真实经历的一条连续单行指令序列**——所有未走到的冷分支都被剥离，就像夜里手电筒照亮的一条单行道。 |
| **投机执行** | Speculative Execution | “先大胆按最常见的情况假设并提前算起来，同时备好后悔药；一旦假设在半路猜错，瞬间撤销一切草稿改动，退回保险路径重算”。 |
| **ROB / RAT** | Reorder Buffer / Register Alias Table | 现代乱序 CPU 硬件实现投机执行的两个核心部件：**RAT** 把架构寄存器重命名到临时物理寄存器；**ROB** 暂存未确认结果，确认无误后才按序退休提交（Retire），猜错则整段冲刷（Squash）。 |
| **`speculate` / `commit` / `guard`** | Speculation Extension Ops | Bril 投机扩展的三条核心指令：**`speculate`** 开启草稿沙盒；**`guard`** 是半路安检哨兵（真放行、假则中止回滚并跳转）；**`commit`** 把草稿正式写入真实状态。 |
| **Shadow Map（影子状态）** | Shadow State / Environment Layer | 解释器在 `speculate` 时压入栈顶的“草稿变量字典”，隔离投机修改，使回滚只需 $O(1)$ 弹出字典即可。 |
| **Side Effect（副作用）** | Irreversible Side Effect | 一旦执行就无法靠撤销局部状态收回的外部影响，如控制台打印（`print`）、网络发包或未受保护的全局堆内存写入（`store`）。 |
| **EBB / Superblock / Hyperblock** | Extended Basic Block / 超块 / 超基本块 | **基本块**：单入单出；**EBB**：单入多出树状；**Superblock（Trace）**：单入口、多出口的直线序列；**Hyperblock**：把多条短分支用谓词（Predication）合并进来的单块。 |
| **NET 算法** | Next Executing Tail | 经典动态优化系统 **HP Dynamo** 提出的热点轨迹录制策略：只统计回边和侧出口计数器，变热后立即录制“紧接着执行的下一条路径”。 |
| **Trace Inlining** | 轨迹内联 | 录制跨函数调用的 Trace 时，直接把被调函数体展平塞进同一条直线轨迹并重命名局部变量，天然消除函数调用开销。 |
| **Trace Stitching** | 轨迹缝合 | 把优化好的直线 Trace 重新接回原程序控制流图（CFG）的过程，必须妥善处理回边与恢复点，避免引发“无限回退死循环”。 |
| **STM / Undo Log / Write Buffer** | Software Transactional Memory | 为无法自动回滚的堆内存写（`store`）补全事务原子性的两种软件方案：**Undo Log** 记旧值（写前备份，失败逆序写回）；**Write Buffer** 记新值（先写缓冲，成功才落盘）。 |

全篇知识全景路线图如下：

```mermaid
flowchart TD
    Root["基于投机执行的 Bril Trace 优化器全景体系"] --> S1["一、设计哲学与硬件同源<br/>AOT/PGO/JIT 连续谱 | CPU RAT/ROB/Squash<br/>Spectre 侧信道 | TSX 与 Itanium ld.s/chk.s | C++ 实验 1"]
    S1 --> S2["二、Bril 与 Speculative 扩展<br/>Bril 工具链与 JSON IR | speculate/guard/commit 语义<br/>环境栈 | 四大投机类型 | 副作用/嵌套/堆内存陷阱 | C++ 实验 2"]
    S2 --> S3["三、解释器插桩与 Trace 录制<br/>brili.ts evalInstr 架构 | tsc --watch | stdout 避坑<br/>HP Dynamo NET | TraceMonkey 树 | 跨过程内联 | C++ 实验 3"]
    S3 --> S4["四、超块优化流水线<br/>BB vs EBB vs Superblock vs Hyperblock | 零 Phi 线性 SSA<br/>LVN/CSE | 区间蕴含 Guard 消除 | 副作用屏障 | C++ 实验 4"]
    S4 --> S5["五、Trace Stitching 与堆内存 STM<br/>Fast/Slow 拓扑 | 无限回退死循环与熔断器 | Live-Out 对齐<br/>Undo Log vs Write Buffer 别名转发 | C++ 实验 5 & 6"]
    S5 --> S6["六、工业前沿对比与高阶训练<br/>Dynamo / TraceMonkey / LuaJIT / PyPy / LLVM guard<br/>10 道深度思考题 & 术语表"]

    style Root fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style S1 fill:#fefce8,stroke:#ca8a04
    style S2 fill:#f0fdf4,stroke:#16a34a
    style S3 fill:#fef2f2,stroke:#dc2626
    style S4 fill:#f3e8ff,stroke:#9333ea
    style S5 fill:#fff7ed,stroke:#ea580c
    style S6 fill:#ecfeff,stroke:#0891b2
```

---

## 一、设计哲学与底层同源：从 AOT 困境到硬件/编译器投机演进史

### 1.1 为什么传统静态编译器（AOT）在分支面前束手束脚？

传统 **AOT（Ahead-of-Time，提前编译）编译器**（如 GCC、Clang、LLVM）信奉一条不可动摇的铁律——**绝对保守正确（Conservative Soundness）**。无论程序里某个 `if (unlikely_error)` 分支在真实世界里是否百万年才触发一次，只要编译器在静态分析阶段无法证明它“绝对不可能发生”，就必须时刻防着它：
- 一旦左右两条分支在控制流图（CFG）中重新汇合（**Control-Flow Join**），编译器就必须在这里插上 $\phi$ 节点（Phi Node，详见[《SSA 与 Phi 节点完全指南》](/posts/ssa-static-single-assignment-phi-insertion-mlir-complete-tutorial/)），将左边的常量 `x = 12` 与右边的未知输入 `x = y` 保守合并为“未知值”。
- 一旦某段热点代码跨过了函数指针、虚方法或可能发生**指针别名（Pointer Aliasing）**的堆内存读写，静态编译器就不敢做常量传播、死代码删除、公共子表达式消除，甚至不敢把变量放进寄存器！

现实软件的运行规律恰恰相反：**90% 以上的 CPU 时间都消耗在不到 10% 的热循环路径上，且绝大多数条件分支高度偏斜（Branch Bias，例如 99.9% 走同一边）**。于是编译器研究者提出了一个极具颠覆性的问题：

> **如果我们先大胆地假定“程序本次还会沿着那条 99.9% 的老路走”，把沿途所有分支删掉、把跨越多个函数的代码压成一条毫无岔路的直线来优化；只在原本的岔路口放一个低成本“哨兵（Guard）”检查假设是否依然成立——猜对了就一飞冲天，猜错了就瞬间撤销一切并退回老代码重跑，会怎么样？**

这就是 **Speculative Optimization（投机优化）** 与 **Trace-Based Optimization（基于轨迹的优化）** 的第一性原理！

### 1.2 从传统 AOT 到 Tracing JIT：为什么“AOT + 投机指令”是绝佳教学桥梁？

如果直接在工业级虚拟机上实现 Tracing JIT，你必须先解决机器码后端发射（x86/ARM64 Encoding）、动态页权限切换（`W^X`）、垃圾回收安全点（GC Safepoints）以及去优化栈帧重构（Deoptimization Frame Reconstruction）等海量系统工程问题。

Cornell CS6120 的核心洞察在于：**“Tracing 编译器的算法灵魂”与“动态运行时机器码生成”其实是正交解耦的！**
只要我们在中间表示层（Bril IR）提供三条显式的硬件级投机原语——**`speculate`、`guard`、`commit`**，我们就能用**纯静态 AOT 改写程序的方式**，原汁原味地探索 Tracing 优化的全部关键问题：
- 怎样通过解释器采集真实运行轨迹（Trace）？
- 怎样从海量的动态指令里划定合适的 Trace 边界？
- 怎样把动态分支和跨函数调用压平成无汇合点的直线超块（Superblock）？
- 怎样在 Trace 上做激进优化同时不越过副作用红线？
- 怎样把优化后的 Trace 安全缝合回原程序（Trace Stitching）并保证冷路径绝对正确？

```graphviz
digraph ParadigmSpectrum {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  AOT [label="1. 传统静态 AOT\n(GCC / Clang -O3)\n\n• 不依赖输入数据\n• 必须保守兼顾所有冷分支\n• 汇合点信息丢失严重", fillcolor="#f1f5f9", color="#475569"];
  PGO [label="2. 剖析引导静态优化 PGO\n(AutoFDO / BOLT)\n\n• 离线采集热点与分支概率\n• 改善代码布局与内联权重\n• 仍受制于全路径正确性，不可回滚", fillcolor="#fefce8", color="#ca8a04"];
  BrilTrace [label="3. AOT 投机 Trace 优化器\n(Bril Speculative Extension)\n\n• 解释器采集直线 Trace\n• AOT 改写并插入 speculate/guard/commit\n• 摆脱机器码生成与 OSR 栈帧重构\n• 完整体验 Tracing 优化精髓", fillcolor="#f0fdf4", color="#16a34a", penwidth=2];
  FullJIT [label="4. 工业级 Tracing JIT\n(LuaJIT / PyPy / TraceMonkey)\n\n• 运行时边跑边录边编机器码\n• 侧出口失败直接触发栈帧重建\n• 需维护 W^X、ICache 与 GC 安全点", fillcolor="#eff6ff", color="#2563eb"];

  AOT -> PGO [label="引入运行 Profile"];
  PGO -> BrilTrace [label="引入 Guard 语义与撤销回滚"];
  BrilTrace -> FullJIT [label="下沉至运行时 + 原生机器码后端"];
}
```

### 1.3 体系结构深水区：CPU 硬件投机、Spectre 泄漏、Intel TSX 与 Itanium `chk.s`

课程视频明确指出：**Bril 的 Speculative Execution Extension（投机执行扩展）正是受现代 CPU 硬件投机执行的直接启发**。事实上，从微架构、硬件指令集到编译器 IR，这条技术脉络已经延续了三十年。让我们一口气打通它们的底层同构关系：

#### 1) 超标量乱序 CPU 的“硬件草稿箱”：RAT + ROB
当现代 CPU（如 Intel Golden Cove、AMD Zen 4、Apple M 系列）执行到一条条件分支 `beq r1, 0, target` 时，如果 `r1` 刚从主存加载（可能需要 200~300 个时钟周期的 Cache Miss），CPU 绝不会傻坐在原地等结果，而是：
1. **分支预测器（Branch Predictor，如 TAGE）** 结合 **BTB（Branch Target Buffer）** 立刻猜测跳转方向并继续取指；
2. **寄存器重命名单元（Register Alias Table, RAT）** 将后续指令写入的架构寄存器（如 `r0`）映射到一颗空闲的**临时物理寄存器（Physical Register）**——绝不覆盖真实可见的架构寄存器状态！这在功能上**完全等价于 Bril 的 `speculate` 压入影子环境栈**；
3. 指令算出的结果暂存在 **重排序缓冲区（Reorder Buffer, ROB）** 中；
4. 几拍之后分支真实条件算出（对应 **`guard` 检验**）：
   - **猜对了**：ROB 头部的指令按程序原本顺序**退休（Retire / Commit）**，物理寄存器值正式生效为架构状态（对应 **`commit`**）；
   - **猜错了**：触发 **流水线冲刷（Pipeline Flush / Squash）**——清空 ROB 中该分支之后的一切投机指令，将 RAT 恢复至分支检查点快照，并重设 PC 跳转到正确目标（对应 **`guard` 失败回滚跳转 `.recover`**）。

#### 2) 令人警醒的同源漏洞：Spectre（幽灵）为什么会泄密？
2018 年震撼整个计算机界的 **Spectre v1（Bounds Check Bypass）** 漏洞，本质上正是**“硬件只回滚了架构寄存器，却没回滚缓存副作用”**：
- 攻击者先训练分支预测器，随后传入越界索引 `x`。CPU 投机进入 `if (x < array1_size)` 内部，读出机密字节 `secret = array1[x]`，并依据 `secret` 去读取 `array2[secret * 4096]`；
- 几拍后 CPU 发现 `x >= array1_size`（相当于 **`guard` 失败**），立刻触发 ROB Squash，把 `secret` 从寄存器抹得干干净净；
- **然而，刚才那次投机读取已经把 `array2[secret * 4096]` 对应的缓存行拉进了 L1 Data Cache！** 攻击者只需用 `RDTSC` 计时探测哪一页命中缓存，就能把机密数据一个字节一个字节还原出来！
- **惊人的类比**：这和 Bril 规范里 **`print`（控制台输出）和 `store`（堆内存）在 `guard` 失败后无法自动回滚**，在哲学上属于**同一个根本问题**——状态一旦溢出到事务检查点边界之外（硬件 Cache 或软件 I/O/Heap），事后擦除局部草稿箱已经来不及了！

#### 3) 硬件事务内存（HTM）：Intel TSX 与 ARM TME
不仅是乱序引擎内部，现代 CPU 甚至直接把 `speculate`/`commit`/`guard` 暴露成了用户态汇编指令！
- **Intel TSX（Transactional Synchronization Extensions）** 提供 `XBEGIN fail_label`、`XEND`、`XABORT` 三条指令；
- **ARMv9 TME（Transactional Memory Extension）** 提供 `TSTART`、`TCOMMIT`、`TCANCEL`。
硬件利用 L1 Cache 的缓存一致性协议（MESI）自动追踪事务期间的**读集（Read-Set）**与**写集（Write-Set）**：投机写只留在 L1 私有缓冲里不推向主存；如果中途遇到缓存驱逐、中断或别的 CPU 核心写入冲突，硬件瞬间丢弃脏缓存行并跳转到 `fail_label` 回滚——几乎就是把 Bril 的投机原语搬到了多核内存总线上！

#### 4) 编译器导引的硬件投机：Itanium（安腾）IA-64 `ld.s` 与 `chk.s`
更鲜为人知的是，早在 1990 年代末 Intel 与 HP 联合设计的 **Itanium（IA-64 / EPIC）** 架构中，为了配合静态 VLIW 编译器把内存加载指令跨过 `if` 分支提前调度，硬件专门设计了**软件控制的投机指令对**：
- **`ld.s r1 = [ptr]`（Speculative Load）**：编译器把原本在分支后的指针解引用提到分支前面。如果此时 `ptr` 是空指针（`NULL`），硬件**不会立刻崩溃抛出段错误**，而是悄悄在目标寄存器 `r1` 上贴一个 1-bit 的 **`NaT`（Not-a-Thing，非物）毒药标记位**继续往下算；
- **`chk.s r1, recover_label`（Speculation Check）**：在原本该使用 `r1` 的安全位置，编译器插入一条 `chk.s`——**这简直就是硬件版 Bril `guard` 指令的远古祖师爷！** 只要 `r1` 没带 `NaT` 标记就零开销放行；一旦发现 `NaT == 1`，立刻跳转到编译器预先生成好的恢复块 `recover_label` 重新执行补救！

```graphviz
digraph HardwareVsSoftwareSpeculation {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_hw {
    label="1. 乱序 CPU 微架构 (ROB + RAT)";
    style="rounded,dashed"; color="#2563eb"; bgcolor="#eff6ff";
    HW1 [label="分支预测 + RAT 快照\n分配临时物理寄存器", fillcolor="#ffffff", color="#2563eb"];
    HW2 [label="结果暂存 ROB\n(Cache 副作用难撤销 -> Spectre)", fillcolor="#ffffff", color="#2563eb"];
    HW3 [label="Branch Resolution\n核对预测方向", fillcolor="#fefce8", color="#ca8a04"];
    HW_OK [label="ROB 按序退休 (Retire)\n写入真实架构寄存器", fillcolor="#f0fdf4", color="#16a34a"];
    HW_FAIL [label="Pipeline Squash!\n清空 ROB 并还原 RAT", fillcolor="#fef2f2", color="#dc2626"];
    HW1 -> HW2 -> HW3;
    HW3 -> HW_OK [label="命中"];
    HW3 -> HW_FAIL [label="失误"];
  }

  subgraph cluster_ia64 {
    label="2. Itanium 编译器导引投机 (EPIC)";
    style="rounded,dashed"; color="#9333ea"; bgcolor="#f3e8ff";
    IA1 [label="ld.s r1 = [ptr]\n提前投机加载", fillcolor="#ffffff", color="#9333ea"];
    IA2 [label="若异常则静默置位\nNaT (毒药比特) 向下传播", fillcolor="#ffffff", color="#9333ea"];
    IA3 [label="chk.s r1, .recover\n校验 NaT 标记位", fillcolor="#fefce8", color="#ca8a04"];
    IA_OK [label="NaT==0: 零开销直通", fillcolor="#f0fdf4", color="#16a34a"];
    IA_FAIL [label="NaT==1: 跳至编译器\n生成的 .recover 修复块", fillcolor="#fef2f2", color="#dc2626"];
    IA1 -> IA2 -> IA3;
    IA3 -> IA_OK;
    IA3 -> IA_FAIL;
  }

  subgraph cluster_sw {
    label="3. Bril Speculative Execution 扩展";
    style="rounded,dashed"; color="#16a34a"; bgcolor="#f0fdf4";
    SW1 [label="speculate;\n环境栈压入 Shadow Map", fillcolor="#ffffff", color="#16a34a"];
    SW2 [label="变量更新写入草稿层\n(print / store 需额外防护)", fillcolor="#ffffff", color="#16a34a"];
    SW3 [label="guard cond .recover;\n检验热路径条件", fillcolor="#fefce8", color="#ca8a04"];
    SW_OK [label="commit;\n合并草稿至真实环境", fillcolor="#f0fdf4", color="#16a34a"];
    SW_FAIL [label="Abort!\nO(1) 弹出 Shadow Map\n跳转 .recover", fillcolor="#fef2f2", color="#dc2626"];
    SW1 -> SW2 -> SW3;
    SW3 -> SW_OK [label="true"];
    SW3 -> SW_FAIL [label="false"];
  }
}
```

### 1.4 动手实验 1（C++17）：周期级模拟 CPU ROB + RAT 投机与 Squash 回滚

为了把硬件投机机制看得清清楚楚，我们用 C++17 编写一个微架构模拟器（`01_hw_speculation_rob_sim.cpp`），演示 CPU 如何在分支结果尚未揭晓前利用 **RAT 重命名** 与 **ROB** 超前执行错误路径（Transient Execution），随后在发现预测失误时精准冲刷 ROB 并恢复 RAT 快照，确保最终**真实架构寄存器 `arch_regs`** 毫发无损！

```cpp
// 文件名: 01_hw_speculation_rob_sim.cpp
// 编译: g++ -std=c++17 -O2 -Wall -Wextra 01_hw_speculation_rob_sim.cpp -o 01_hw_speculation_rob_sim
// 功能: 模拟现代乱序 CPU 的硬件投机执行流水线 (RAT 寄存器重命名 + ROB 重排序缓冲区 + 分支预测与冲刷回滚)
//       直观对比其与 Bril speculate / guard / commit 的底层同构性

#include <array>
#include <iomanip>
#include <iostream>
#include <string>
#include <vector>

enum class OpKind { SET_IMM, ADD, BRANCH_EQ_ZERO, PRINT_ARCH, HALT };

struct MicroOp {
    int pc;
    OpKind kind;
    int dst_arch;       // 目标架构寄存器 r0..r3 (-1 表示无)
    int src1_arch;
    int src2_arch;
    int imm;
    int target_pc;      // 分支跳转目标
    std::string desc;
};

struct ROBEntry {
    int rob_id = 0;
    int pc = 0;
    OpKind kind = OpKind::SET_IMM;
    int dst_arch = -1;
    int old_phys = -1;
    int new_phys = -1;
    bool predicted_taken = false;
    bool actual_taken = false;
    bool mispredicted = false;
    int target_pc = 0;
    std::string desc;
};

class SpeculativeCPUSim {
public:
    static constexpr int NUM_ARCH_REGS = 4;
    static constexpr int NUM_PHYS_REGS = 32;

    std::array<int, NUM_ARCH_REGS> arch_regs{};     // 真实架构寄存器（只有 Retire/Commit 时更新）
    std::array<int, NUM_PHYS_REGS> phys_regs{};     // 物理寄存器堆（存放投机与已提交值）
    std::array<int, NUM_ARCH_REGS> rat{};           // Register Alias Table: 架构寄存器 -> 最新物理寄存器
    int next_free_phys = NUM_ARCH_REGS;
    std::vector<ROBEntry> rob;

    SpeculativeCPUSim() {
        for (int i = 0; i < NUM_ARCH_REGS; ++i) {
            arch_regs[i] = 0;
            phys_regs[i] = 0;
            rat[i] = i;
        }
    }

    int alloc_phys() {
        int p = next_free_phys++;
        if (p >= NUM_PHYS_REGS) next_free_phys = NUM_ARCH_REGS;
        return p;
    }

    void run_program(const std::vector<MicroOp>& prog, bool predictor_guess_taken) {
        std::cout << "=== 硬件投机模拟 (分支预测器猜测方向: "
                  << (predictor_guess_taken ? "Taken" : "Not-Taken") << ") ===\n";

        int pc = 0;
        int rob_seq = 1;
        bool flushed_once = false;

        std::array<int, NUM_ARCH_REGS> checkpoint_rat{};
        int checkpoint_next_phys = next_free_phys;

        while (pc < static_cast<int>(prog.size())) {
            const MicroOp& ins = prog[pc];
            ROBEntry entry;
            entry.rob_id = rob_seq++;
            entry.pc = ins.pc;
            entry.kind = ins.kind;
            entry.dst_arch = ins.dst_arch;
            entry.desc = ins.desc;

            if (ins.kind == OpKind::SET_IMM || ins.kind == OpKind::ADD) {
                int val = (ins.kind == OpKind::SET_IMM)
                              ? ins.imm
                              : (phys_regs[rat[ins.src1_arch]] + phys_regs[rat[ins.src2_arch]]);
                int p_new = alloc_phys();
                phys_regs[p_new] = val;
                entry.old_phys = rat[ins.dst_arch];
                entry.new_phys = p_new;
                rat[ins.dst_arch] = p_new; // 仅更新重命名表，绝不碰 arch_regs!
                rob.push_back(entry);
                std::cout << "  [Dispatch/Exec] ROB#" << entry.rob_id << " (" << ins.desc
                          << ") -> 写入临时物理寄存器 p" << p_new << " = " << val
                          << " (arch r" << ins.dst_arch << " 仍为 " << arch_regs[ins.dst_arch] << ")\n";
                pc++;
            } else if (ins.kind == OpKind::BRANCH_EQ_ZERO) {
                // 保存检查点快照（对应 Bril speculate）
                checkpoint_rat = rat;
                checkpoint_next_phys = next_free_phys;

                int cond_val = phys_regs[rat[ins.src1_arch]];
                bool actual = (cond_val == 0);
                bool pred = flushed_once ? actual : predictor_guess_taken;

                entry.predicted_taken = pred;
                entry.actual_taken = actual;
                entry.mispredicted = (pred != actual);
                entry.target_pc = ins.target_pc;
                rob.push_back(entry);

                std::cout << "  [Branch Pred]   ROB#" << entry.rob_id << " (" << ins.desc
                          << ") 预测=" << (pred ? "Taken" : "Not-Taken")
                          << ", 随后算出实际=" << (actual ? "Taken" : "Not-Taken") << "\n";

                pc = pred ? ins.target_pc : (pc + 1);

                // 模拟在误预测分支后超前执行了 2 条错误指令，随后硬件发现预测错误（类似 guard 失败）
                if (entry.mispredicted) {
                    flushed_once = true;
                    for (int spec_k = 0; spec_k < 2 && pc < static_cast<int>(prog.size()); ++spec_k) {
                        const MicroOp& bad = prog[pc++];
                        if (bad.kind == OpKind::SET_IMM || bad.kind == OpKind::ADD) {
                            int p_bad = alloc_phys();
                            int bval = (bad.kind == OpKind::SET_IMM)
                                           ? bad.imm
                                           : (phys_regs[rat[bad.src1_arch]] + phys_regs[rat[bad.src2_arch]]);
                            phys_regs[p_bad] = bval;
                            rat[bad.dst_arch] = p_bad;
                            ROBEntry bad_e;
                            bad_e.rob_id = rob_seq++;
                            bad_e.pc = bad.pc;
                            bad_e.kind = bad.kind;
                            bad_e.dst_arch = bad.dst_arch;
                            bad_e.new_phys = p_bad;
                            bad_e.desc = bad.desc;
                            rob.push_back(bad_e);
                            std::cout << "  [Transient Exec] 误路径超前执行 ROB#" << bad_e.rob_id
                                      << " (" << bad.desc << ") -> p" << p_bad << " = " << bval << "\n";
                        }
                    }

                    // 触发 Pipeline Flush（对应 Bril guard 失败触发环境栈弹出回滚！）
                    std::cout << "  [!! SQUASH !!]  分支预测错误! 清空分支后的 ROB 条目并恢复 RAT 快照!\n";
                    while (!rob.empty() && rob.back().rob_id > entry.rob_id) {
                        std::cout << "    -> 丢弃 ROB#" << rob.back().rob_id << " (" << rob.back().desc << ")\n";
                        rob.pop_back();
                    }
                    rat = checkpoint_rat;
                    next_free_phys = checkpoint_next_phys;
                    pc = actual ? ins.target_pc : (ins.pc + 1);
                }
            } else if (ins.kind == OpKind::PRINT_ARCH) {
                retire_all();
                std::cout << "  [Arch State]    r" << ins.src1_arch << " = " << arch_regs[ins.src1_arch] << "\n";
                pc++;
            } else if (ins.kind == OpKind::HALT) {
                break;
            }
        }
        retire_all();
    }

    void retire_all() {
        for (const auto& e : rob) {
            if (e.dst_arch >= 0) {
                arch_regs[e.dst_arch] = phys_regs[e.new_phys];
                std::cout << "  [Retire/Commit] ROB#" << e.rob_id << " (" << e.desc
                          << ") 正式提交 -> arch r" << e.dst_arch << " = " << arch_regs[e.dst_arch] << "\n";
            }
        }
        rob.clear();
    }
};

int main() {
    std::vector<MicroOp> prog = {
        {0, OpKind::SET_IMM, 0, -1, -1, 5, 0, "r0 = 5"},
        {1, OpKind::SET_IMM, 1, -1, -1, 1, 0, "r1 = 1"},
        {2, OpKind::BRANCH_EQ_ZERO, -1, 1, -1, 0, 6, "beq r1, 0 -> pc6"},
        {3, OpKind::SET_IMM, 0, -1, -1, 105, 0, "r0 = 105 (真路径)"},
        {4, OpKind::PRINT_ARCH, -1, 0, -1, 0, 0, "check r0"},
        {5, OpKind::HALT, -1, -1, -1, 0, 0, "halt"},
        {6, OpKind::SET_IMM, 0, -1, -1, 999, 0, "r0 = 999 (误路径)"},
        {7, OpKind::SET_IMM, 2, -1, -1, 888, 0, "r2 = 888 (误路径)"},
    };

    SpeculativeCPUSim sim;
    sim.run_program(prog, /*predictor_guess_taken=*/true);
    std::cout << "\n最终真实架构寄存器: r0=" << sim.arch_regs[0]
              << ", r1=" << sim.arch_regs[1] << ", r2=" << sim.arch_regs[2] << "\n";
    return 0;
}
```

实测编译与运行输出（GCC C++17，0 警告）：

```text
=== 硬件投机模拟 (分支预测器猜测方向: Taken) ===
  [Dispatch/Exec] ROB#1 (r0 = 5) -> 写入临时物理寄存器 p4 = 5 (arch r0 仍为 0)
  [Dispatch/Exec] ROB#2 (r1 = 1) -> 写入临时物理寄存器 p5 = 1 (arch r1 仍为 0)
  [Branch Pred]   ROB#3 (beq r1, 0 -> pc6) 预测=Taken, 随后算出实际=Not-Taken
  [Transient Exec] 误路径超前执行 ROB#4 (r0 = 999 (误路径)) -> p6 = 999
  [Transient Exec] 误路径超前执行 ROB#5 (r2 = 888 (误路径)) -> p7 = 888
  [!! SQUASH !!]  分支预测错误! 清空分支后的 ROB 条目并恢复 RAT 快照!
    -> 丢弃 ROB#5 (r2 = 888 (误路径))
    -> 丢弃 ROB#4 (r0 = 999 (误路径))
  [Dispatch/Exec] ROB#6 (r0 = 105 (真路径)) -> 写入临时物理寄存器 p6 = 105 (arch r0 仍为 0)
  [Retire/Commit] ROB#1 (r0 = 5) 正式提交 -> arch r0 = 5
  [Retire/Commit] ROB#2 (r1 = 1) 正式提交 -> arch r1 = 1
  [Retire/Commit] ROB#6 (r0 = 105 (真路径)) 正式提交 -> arch r0 = 105
  [Arch State]    r0 = 105

最终真实架构寄存器: r0=105, r1=1, r2=0
```

---

## 二、Bril IR 与 Speculative Execution 扩展深水区

### 2.1 Bril 工具链与双层表示（“Nobody likes parsing in 6120”）

**Bril（Big Red Intermediate Language）** 是专门为编译器 Pass 开发而设计的极简三地址码 IR。它最大的特点是把**人类可读语法**与**编译器处理的抽象语法树**解耦成两层：

1. **Text 格式（`.bril`）**：类汇编文本语法，**每条指令以分号 `;` 结尾**，函数名以 `@` 开头，标签以 `.` 开头并以 `:` 结尾。
2. **Canonical JSON 格式**：这是 Bril 的“规范事实（Source of Truth）”，由 `functions` 数组组成，每条指令是一个结构清晰的 JSON 对象（包含 `op`、`type`、`dest`、`args`、`labels`、`value` 等）。如 Adrian Sampson 所言：**“Nobody likes parsing in 6120”**——写优化器时直接解析 JSON 即可，无需纠结词法与语法分析器。

核心指令分类如下表：

| 指令大类 | 典型操作码 (`op`) | 是否有 `dest` | 作用说明 |
| :--- | :--- | :--- | :--- |
| **常量指令 (Const)** | `const` | 有 | 把字面量（整数、布尔、浮点）装载进局部变量 |
| **纯值运算 (Value Ops)** | `add`、`sub`、`mul`、`div`、`eq`、`lt`、`gt`、`and`、`or`、`not`、`id` | 有 | 无外部副作用的纯算术、逻辑、比较与寄存器复制 |
| **控制流 (Control Flow)** | `jmp`、`br`、`call`、`ret` | 仅 `call` 可有 | 无条件跳转、条件双路分支、函数调用与返回 |
| **副作用操作 (Effect Ops)** | `print`、`nop` | 无 | 控制台打印或空操作 |
| **内存扩展 (Memory Ext)** | `alloc`、`load`、`store`、`free` | `alloc`/`load` 有 | 指针与堆内存管理（`ptr<T>` 类型） |
| **投机扩展 (Speculation Ext)** | `speculate`、`guard`、`commit` | **全无** | 投机沙盒控制、条件哨兵校验与提交 |

标准 UNIX 管道工作流：

```bash
# 把文本转成 JSON，并直接喂给参考解释器 brili 运行
bril2json < test.bril | brili

# 插入你的优化器（JSON in -> JSON out），并用 -p 开关统计动态执行指令数 (total_dyn_inst)
bril2json < test.bril | python3 trace_opt.py | brili -p

# 查看优化后可读的 Bril 文本代码
bril2json < test.bril | python3 trace_opt.py | bril2txt
```

```graphviz
digraph BrilDualRepresentation {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="monospace", fontsize=10];
  edge [fontname="sans-serif", fontsize=10];

  Txt [label="Bril 文本格式 (.bril)\n\n@main {\n  x: int = const 5;\n  speculate;\n  guard b .recover;\n  commit;\n}", fillcolor="#eff6ff", color="#2563eb"];
  Json [label="Canonical JSON AST\n\n{\n  \"functions\": [{\n    \"name\": \"main\",\n    \"instrs\": [ ... ]\n  }]\n}", fillcolor="#fefce8", color="#ca8a04"];
  Opt [label="你的 Trace 优化器 Pass\n(Python / C++ / TS)\njson.load -> 改写 -> json.dump", fillcolor="#f0fdf4", color="#16a34a"];
  VM [label="brili -p 参考解释器\n输出执行结果 + total_dyn_inst", fillcolor="#f3e8ff", color="#9333ea"];

  Txt -> Json [label="bril2json"];
  Json -> Txt [label="bril2txt"];
  Json -> Opt [label="stdin"];
  Opt -> VM [label="stdout -> stdin"];
}
```

### 2.2 `speculate`、`guard`、`commit` 精确语义与 `test.bril` 实操

#### 三条指令的 JSON 规范与形式化行为

1. **`speculate;`** $\rightarrow$ `{"op": "speculate"}`
   - 在解释器状态栈顶压入一个新的**空影子环境（Shadow Map）**。
   - 后续一切局部变量赋值都写入栈顶新层，完全不触碰下层（真实世界或外层投机）。
2. **`guard cond .recover;`** $\rightarrow$ `{"op": "guard", "args": ["cond"], "labels": ["recover"]}`
   - 读取当前可见的布尔变量 `cond`（沿栈顶向下查找）。
   - **若 `cond == true`**：什么都不做（No-op），继续停留在当前投机层执行下一条指令。
   - **若 `cond == false`**：立即**中止（Abort）**当前层投机——**弹出并彻底销毁栈顶 Shadow Map**，使所有局部变量瞬间回滚到与这条 `guard` 配对的那条 `speculate` 执行前的状态，并将程序计数器 `PC` 跳转到 `.recover` 标签！
3. **`commit;`** $\rightarrow$ `{"op": "commit"}`
   - 正常结束当前层投机：弹出栈顶 Shadow Map，并将其记录的**全部变量键值覆盖合并到紧邻的上一层环境中**。若此时只有一层投机，修改便正式进入真实世界。如果在非投机状态下误调 `commit`，解释器抛出运行时异常。

#### 视频实战 `test.bril` 完整复盘

```text
@main {
  x: int = const 5;
  b: bool = const true;      # 先测试 true；随后改成 false 验证回滚

  speculate;                 # 开启沙盒：压入 Shadow Map
  x: int = const 12;         # 临时修改：Shadow.x = 12（Real.x 仍是 5）
  guard b .recover;          # 检查假设 b
  commit;                    # 若 b 为 true：合并 Shadow -> Real (Real.x 变成 12)

  print x;                   # 输出 12
  ret;

.recover:
  y: int = const 42;
  print y;                   # 输出 42（证实已跳转至恢复分支）
  print x;                   # 输出 5！（证实 x=12 已被彻底撤销，回滚成功！）
}
```

用 Mermaid 时序图透视 `b = true` 与 `b = false` 的分叉执行轨迹：

```mermaid
sequenceDiagram
    autonumber
    participant Real as 真实环境 (Base Env)
    participant Shadow as 影子草稿层 (Shadow Env)
    participant Flow as 解释器控制流 (PC & 控制台)

    Note over Real: Real = {x: 5, b: true/false}
    Flow->>Shadow: 执行 speculate (栈深 1 -> 2)
    Flow->>Shadow: x = const 12 (Shadow = {x: 12})

    alt 路径 A: b == true (投机命中)
        Flow->>Shadow: guard b .recover -> 检验为 true，继续推进
        Flow->>Real: commit -> 合并 Shadow 写入 Real ({x: 12})
        Flow->>Real: print x -> 输出 12
        Flow->>Flow: ret 正常结束
    else 路径 B: b == false (假设失效触发回滚)
        Flow->>Shadow: guard b .recover -> 检验为 false! 触发 Abort
        Note over Shadow: 栈顶 Shadow 层被整层弹出销毁!
        Flow->>Real: 跳转至 .recover:
        Flow->>Real: y = const 42; print y -> 输出 42
        Flow->>Real: print x -> 查找 Real.x，输出 5 (完美回滚!)
    end
```

### 2.3 深入虚拟机底层：`brili.ts` 的环境栈设计、查找复杂度与嵌套组合律

为什么 `brili.ts` 采用**“栈式增量 Shadow Map”**，而不是每次 `speculate` 就把整个程序的变量表深拷贝一份？
- **优势**：创建与回滚都是 **$O(1)$**（只需 `push({})` 和 `pop()`）！如果一个热循环每次迭代只改 2 个变量，但外层作用域有 500 个只读常量，增量栈无需拷贝那 500 个变量。
- **隐藏代价**：**变量读取（`lookup`）变成了 $O(D)$**，其中 $D$ 是当前投机的嵌套深度（从栈顶向下逐层找）。同时如果某一层忘记 `commit` 或无限嵌套 `speculate`，就会导致 `envStack` 内存泄漏和查找变慢。

**嵌套投机（Nested Speculation）的组合律**：
课程视频特别指出：**Bril 的投机原语天然支持可组合嵌套（Compositional Nesting）**！
- 假设外层开了 `speculate`（记为 $S_1$），内部又开了一层 `speculate`（记为 $S_2$）：
  - 如果 $S_2$ 成功执行 `commit`，它的修改**只会写入 $S_1$ 的草稿区**，**绝不会提前污染真实世界**！
  - 随后如果 $S_1$ 的 `guard` 失败，整个 $S_1$（连同刚才 $S_2$ 合并进来的所有成果）会一并被销毁，系统依然干净回到进入 $S_1$ 之前的原始真实状态！

```graphviz
digraph NestedSpeculationStack {
  rankdir=LR;
  node [shape=record, style="filled", fontname="monospace", fontsize=10];
  edge [fontname="sans-serif", fontsize=10];

  Step0 [label="{ 0. 初始态 | [0] Real: x=10 }", fillcolor="#f1f5f9", color="#475569"];
  Step1 [label="{ 1. 外层 speculate | [1] S1: x=20 | [0] Real: x=10 }", fillcolor="#eff6ff", color="#2563eb"];
  Step2 [label="{ 2. 内层 speculate | [2] S2: x=99 | [1] S1: x=20 | [0] Real: x=10 }", fillcolor="#fefce8", color="#ca8a04"];
  Step3 [label="{ 3. 内层 commit | [1] S1: x=99 | [0] Real: x=10 }", fillcolor="#f0fdf4", color="#16a34a"];
  Step4 [label="{ 4. 外层 guard false | [0] Real: x=10\n(S1 连同 S2 成果全部丢弃!) }", fillcolor="#fef2f2", color="#dc2626"];

  Step0 -> Step1 [label="speculate #1\nx=20"];
  Step1 -> Step2 [label="speculate #2\nx=99"];
  Step2 -> Step3 [label="commit #2\n(仅提交到 S1)"];
  Step3 -> Step4 [label="guard #1 失败\n整层 Abort!"];
}
```

### 2.4 扩展视野：不仅限于分支！编译原理中的“四大投机形态”

视频中重点演示了基于布尔条件 `guard` 的控制流投机，但在完整的编译器世界里，**只要能写成布尔断言，几乎任何运行时未知属性都可以放进 `speculate ... guard ... commit` 框架里做投机优化**：

1. **控制流投机（Control-Flow Speculation）**
   - 赌 `if/else` 或虚函数表分支总是走某一侧（如 `guard is_hot .recover;`），把分支图剪裁成直线。
2. **值特化投机（Value Speculation）**
   - 某个参数 `k` 虽不是编译期常量，但运行时 99% 都等于 `0` 或 `1`（例如缩放因子 `stride == 1`）。插入 `is_one: bool = eq stride c1; guard is_one .recover;` 后，整个循环体内的所有 `mul x stride` 全部瞬间坍缩为 `id x`！
3. **指针非别名投机（No-Alias / Disjoint Pointer Speculation）**
   - 在 C/C++ 中执行 `for (i=0; i<n; ++i) a[i] = b[i] + 1;`，由于静态编译期无法证明 `a` 和 `b` 内存不重叠（详见[《别名分析与指针分析指南》](/posts/alias-analysis-pointer-analysis-steensgaard-andersen-complete-tutorial/)），编译器不敢做 SIMD 向量化。插入运行时边界检查 `guard (a + n <= b || b + n <= a) .scalar_slow;` 后，快路径立刻放开手脚跑 AVX-512 / RVV 向量化！
4. **类型与布局投机（Type / Shape Speculation）**
   - 动态语言（JS/Python）里 `a + b` 绝大部分情况都是整数加法或对象符合同一 Hidden Class，插入 `guard is_int_type .deopt;` 即可去掉高昂的动态分派查表。

### 2.5 动手实验 2（C++17）：Speculative Bril 虚拟机、Trace 采集与副作用泄漏验证

下面这段完整的 C++17 代码（`02_bril_speculative_vm_and_tracer.cpp`）实现了与 `brili.ts` 等价的环境栈状态机与 `evalInstr` 顶部插桩，现场演示：
1. 视频 `test.bril`（`b = true` 提交输出 `12` 并采集 JSON Trace）；
2. 视频 `test.bril`（`b = false` 回滚，先输出 `42` 再输出回滚后的 `5`）；
3. **副作用陷阱实证**：在 `speculate` 与失败 `guard` 之间错误放置 `print x;`，即使 `x` 回滚了，控制台依然泄漏了投机值 `12`！

```cpp
// 文件名: 02_bril_speculative_vm_and_tracer.cpp
// 编译: g++ -std=c++17 -O2 -Wall -Wextra 02_bril_speculative_vm_and_tracer.cpp -o 02_bril_speculative_vm_and_tracer
// 功能: 用 C++17 实现 Bril 参考解释器 (brili) 的环境栈状态机、speculate/guard/commit 语义、
//       eval_instr 顶部轨迹录制，以及嵌套投机与不可回滚副作用 (print) 陷阱演示。

#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <variant>
#include <vector>

using BrilVal = std::variant<int64_t, bool>;

enum class Op {
    LABEL, CONST_INT, CONST_BOOL, ID,
    ADD, SUB, MUL, LT, GT, EQ, NOT,
    PRINT, JMP, BR, RET,
    SPECULATE, GUARD, COMMIT
};

struct Instr {
    Op op;
    std::string dest;
    std::vector<std::string> args;
    std::vector<std::string> labels;
    BrilVal imm = int64_t(0);

    std::string to_json_like() const {
        auto op_name = [&]() -> std::string {
            switch (op) {
                case Op::CONST_INT:
                case Op::CONST_BOOL: return "const";
                case Op::ID: return "id";
                case Op::ADD: return "add";
                case Op::SUB: return "sub";
                case Op::MUL: return "mul";
                case Op::LT: return "lt";
                case Op::GT: return "gt";
                case Op::EQ: return "eq";
                case Op::NOT: return "not";
                case Op::PRINT: return "print";
                case Op::JMP: return "jmp";
                case Op::BR: return "br";
                case Op::RET: return "ret";
                case Op::SPECULATE: return "speculate";
                case Op::GUARD: return "guard";
                case Op::COMMIT: return "commit";
                default: return "label";
            }
        };
        std::ostringstream oss;
        oss << "{\"op\": \"" << op_name() << "\"";
        if (!dest.empty()) oss << ", \"dest\": \"" << dest << "\"";
        if (!args.empty()) {
            oss << ", \"args\": [";
            for (size_t i = 0; i < args.size(); ++i) {
                oss << (i ? ", " : "") << "\"" << args[i] << "\"";
            }
            oss << "]";
        }
        if (!labels.empty()) {
            oss << ", \"labels\": [";
            for (size_t i = 0; i < labels.size(); ++i) {
                oss << (i ? ", " : "") << "\"" << labels[i] << "\"";
            }
            oss << "]";
        }
        if (op == Op::CONST_INT) oss << ", \"value\": " << std::get<int64_t>(imm);
        if (op == Op::CONST_BOOL) oss << ", \"value\": " << (std::get<bool>(imm) ? "true" : "false");
        oss << "}";
        return oss.str();
    }
};

class BrilSpecVM {
public:
    bool trace_enabled = false;
    std::vector<std::string> trace_stream;
    std::vector<std::string> stdout_lines;

    void run(const std::vector<Instr>& instrs,
             const std::unordered_map<std::string, BrilVal>& init_env = {}) {
        trace_stream.clear();
        stdout_lines.clear();

        std::unordered_map<std::string, size_t> label_pc;
        for (size_t i = 0; i < instrs.size(); ++i) {
            if (instrs[i].op == Op::LABEL) {
                label_pc[instrs[i].labels[0]] = i;
            }
        }

        // env_stack[0] 为真实架构状态；speculate 压入影子层
        std::vector<std::unordered_map<std::string, BrilVal>> env_stack;
        env_stack.push_back(init_env);

        auto lookup = [&](const std::string& name) -> BrilVal {
            for (auto it = env_stack.rbegin(); it != env_stack.rend(); ++it) {
                auto found = it->find(name);
                if (found != it->end()) return found->second;
            }
            throw std::runtime_error("Undefined variable: " + name);
        };

        auto assign = [&](const std::string& name, BrilVal val) {
            env_stack.back()[name] = val;
        };

        size_t pc = 0;
        while (pc < instrs.size()) {
            const Instr& ins = instrs[pc];
            if (ins.op == Op::LABEL) {
                pc++;
                continue;
            }

            // 对应 brili.ts evalInstr 顶部的 Trace 插桩
            if (trace_enabled) {
                trace_stream.push_back(ins.to_json_like());
            }

            switch (ins.op) {
                case Op::CONST_INT:
                case Op::CONST_BOOL:
                    assign(ins.dest, ins.imm);
                    pc++;
                    break;
                case Op::ID:
                    assign(ins.dest, lookup(ins.args[0]));
                    pc++;
                    break;
                case Op::ADD:
                    assign(ins.dest, std::get<int64_t>(lookup(ins.args[0])) + std::get<int64_t>(lookup(ins.args[1])));
                    pc++;
                    break;
                case Op::SUB:
                    assign(ins.dest, std::get<int64_t>(lookup(ins.args[0])) - std::get<int64_t>(lookup(ins.args[1])));
                    pc++;
                    break;
                case Op::MUL:
                    assign(ins.dest, std::get<int64_t>(lookup(ins.args[0])) * std::get<int64_t>(lookup(ins.args[1])));
                    pc++;
                    break;
                case Op::LT:
                    assign(ins.dest, std::get<int64_t>(lookup(ins.args[0])) < std::get<int64_t>(lookup(ins.args[1])));
                    pc++;
                    break;
                case Op::GT:
                    assign(ins.dest, std::get<int64_t>(lookup(ins.args[0])) > std::get<int64_t>(lookup(ins.args[1])));
                    pc++;
                    break;
                case Op::EQ:
                    assign(ins.dest, lookup(ins.args[0]) == lookup(ins.args[1]));
                    pc++;
                    break;
                case Op::NOT:
                    assign(ins.dest, !std::get<bool>(lookup(ins.args[0])));
                    pc++;
                    break;
                case Op::PRINT: {
                    std::ostringstream oss;
                    for (size_t i = 0; i < ins.args.size(); ++i) {
                        if (i) oss << " ";
                        BrilVal v = lookup(ins.args[i]);
                        if (std::holds_alternative<int64_t>(v)) oss << std::get<int64_t>(v);
                        else oss << (std::get<bool>(v) ? "true" : "false");
                    }
                    stdout_lines.push_back(oss.str());
                    pc++;
                    break;
                }
                case Op::JMP:
                    pc = label_pc.at(ins.labels[0]);
                    break;
                case Op::BR: {
                    bool cond = std::get<bool>(lookup(ins.args[0]));
                    pc = label_pc.at(ins.labels[cond ? 0 : 1]);
                    break;
                }
                case Op::RET:
                    return;
                case Op::SPECULATE:
                    env_stack.emplace_back();
                    pc++;
                    break;
                case Op::COMMIT: {
                    if (env_stack.size() <= 1) throw std::runtime_error("commit outside speculate");
                    auto top = std::move(env_stack.back());
                    env_stack.pop_back();
                    for (const auto& kv : top) env_stack.back()[kv.first] = kv.second;
                    pc++;
                    break;
                }
                case Op::GUARD: {
                    if (env_stack.size() <= 1) throw std::runtime_error("guard outside speculate");
                    bool ok = std::get<bool>(lookup(ins.args[0]));
                    if (ok) {
                        pc++;
                    } else {
                        env_stack.pop_back(); // O(1) 丢弃当前投机层
                        pc = label_pc.at(ins.labels[0]);
                    }
                    break;
                }
                default:
                    break;
            }
        }
    }
};

std::vector<Instr> make_lecture_test(bool b_val) {
    return {
        {Op::CONST_INT, "x", {}, {}, int64_t(5)},
        {Op::CONST_BOOL, "b", {}, {}, b_val},
        {Op::SPECULATE, "", {}, {}, {}},
        {Op::CONST_INT, "x", {}, {}, int64_t(12)},
        {Op::GUARD, "", {"b"}, {"recover"}, {}},
        {Op::COMMIT, "", {}, {}, {}},
        {Op::PRINT, "", {"x"}, {}, {}},
        {Op::RET, "", {}, {}, {}},
        {Op::LABEL, "", {}, {"recover"}, {}},
        {Op::CONST_INT, "y", {}, {}, int64_t(42)},
        {Op::PRINT, "", {"y"}, {}, {}},
        {Op::PRINT, "", {"x"}, {}, {}},
    };
}

std::vector<Instr> make_side_effect_leak_test() {
    // 演示在 speculate 与失败 guard 之间执行 print 会导致无法回滚的控制台泄漏!
    return {
        {Op::CONST_INT, "x", {}, {}, int64_t(5)},
        {Op::CONST_BOOL, "b", {}, {}, false},
        {Op::SPECULATE, "", {}, {}, {}},
        {Op::CONST_INT, "x", {}, {}, int64_t(12)},
        {Op::PRINT, "", {"x"}, {}, {}}, // 危险操作：在未确认 guard 前打印了投机值 12!
        {Op::GUARD, "", {"b"}, {"recover"}, {}},
        {Op::COMMIT, "", {}, {}, {}},
        {Op::RET, "", {}, {}, {}},
        {Op::LABEL, "", {}, {"recover"}, {}},
        {Op::PRINT, "", {"x"}, {}, {}},
    };
}

int main() {
    BrilSpecVM vm;
    vm.trace_enabled = true;

    std::cout << "=== 1. 视频 test.bril 演示 (b = true, 投机提交) ===\n";
    vm.run(make_lecture_test(true));
    std::cout << "stdout 输出: ";
    for (const auto& s : vm.stdout_lines) std::cout << s << " ";
    std::cout << "\n采集到的 JSON Trace:\n";
    for (const auto& t : vm.trace_stream) std::cout << "  " << t << "\n";

    std::cout << "\n=== 2. 视频 test.bril 演示 (b = false, Guard 失败回滚) ===\n";
    vm.run(make_lecture_test(false));
    std::cout << "stdout 输出 (先 42 后回滚为 5): ";
    for (const auto& s : vm.stdout_lines) std::cout << s << " ";
    std::cout << "\n";

    std::cout << "\n=== 3. 副作用陷阱: speculate 内过早 print 无法回滚! ===\n";
    vm.run(make_side_effect_leak_test());
    std::cout << "stdout 输出 (泄漏了 12 后才打印回滚值 5!): ";
    for (const auto& s : vm.stdout_lines) std::cout << s << " ";
    std::cout << "\n";
    return 0;
}
```

实测编译与运行输出：

```text
=== 1. 视频 test.bril 演示 (b = true, 投机提交) ===
stdout 输出: 12 
采集到的 JSON Trace:
  {"op": "const", "dest": "x", "value": 5}
  {"op": "const", "dest": "b", "value": true}
  {"op": "speculate"}
  {"op": "const", "dest": "x", "value": 12}
  {"op": "guard", "args": ["b"], "labels": ["recover"]}
  {"op": "commit"}
  {"op": "print", "args": ["x"]}
  {"op": "ret"}

=== 2. 视频 test.bril 演示 (b = false, Guard 失败回滚) ===
stdout 输出 (先 42 后回滚为 5): 42 5 

=== 3. 副作用陷阱: speculate 内过早 print 无法回滚! ===
stdout 输出 (泄漏了 12 后才打印回滚值 5!): 12 5 
```

---

## 三、解释器插桩与轨迹录制策略（从 `brili.ts` 到 Dynamo NET 与 Trace Tree）

### 3.1 `brili.ts` 内部架构与 `evalInstr` 插桩工作流

课程视频第二部分直接带你打开参考解释器 `brili.ts`。它的骨架极其精炼：
- **`evalProg(prog)`**：定位入口 `@main`，初始化内存堆与调用栈。
- **`evalFunc(func, state)`**：构建本函数的标签索引表，维护一个 `while (pc < instrs.length)` 取指循环，每次把当前指令交给 `evalInstr(instr, state)`，并根据返回的 `Action`（`next` / `jump` / `speculate` / `commit` / `abort` / `return`）移动 `pc`。
- **`evalInstr(instr, state)`**：一个巨大的 `switch (instr.op)` 分派表，涵盖所有核心运算与 `speculate`/`guard`/`commit`。

只要在 **`evalInstr` 的最第一行**注入几行代码，就能截获程序真实走过的动态指令流：

```typescript
function evalInstr(instr: bril.Operation, state: State): Action {
  // 1. 千万别用 console.log()！程序自身的 print 也走 stdout，会互相污染！
  // 2. 推荐写入 stderr 或独立的 trace.jsonl 文件
  if (process.env.BRIL_TRACE) {
    console.error(JSON.stringify(instr));
  }

  switch (instr.op) {
    case "const": /* ... */
    case "speculate": /* ... */
    case "guard": /* ... */
    case "commit": /* ... */
  }
}
```

配合视频中推荐的 TypeScript 开发流：
- 在后台开一个终端持续运行 `tsc --watch`，只要修改并保存 `brili.ts`，1 秒内自动重编生成 `dist/brili.js` 并实时标红类型错误；
- 调试时用显式路径调用刚编译出的解释器，避免误调用系统全局旧版 `brili`：
  ```bash
  BRIL_TRACE=1 bril2json < test.bril | node dist/brili.js 2> trace.jsonl
  ```

```mermaid
flowchart TD
  subgraph Pipeline ["brili.ts 插桩与 Trace 采集工程流"]
    direction LR
    Src["test.bril<br/>(文本源码)"] -->|"bril2json"| Json["JSON AST<br/>规范中间表示"]
    Ts["brili.ts<br/>(evalInstr 顶部插桩)"] -->|"tsc --watch<br/>增量自动编译"| Js["dist/brili.js<br/>定制解释器"]
    Json -->|"stdin 管道传入"| Js
    Js -->|"stdout (干净隔离)"| Out["程序正常输出<br/>(用于正确性回归比对)"]
    Js -->|"stderr (2> trace.jsonl)"| Trace["JSONL 动态轨迹流<br/>每行一条 JSON.stringify(instr)"]
  end
```

### 3.2 Trace Selection 理论拓展：HP Dynamo NET、TraceMonkey Trace Tree 与病态循环

仅把全部执行指令 dump 出来还远远不够——如果程序跑了 1 亿条指令，不可能整条拿去优化。编译器必须决定**何时开始录、何时停下来、以及多条 Trace 如何组织**。让我们超越视频，系统梳理工业界两大基石理论：

#### 1) HP Dynamo 的 **NET（Next Executing Tail，下一条执行尾部）** 算法
2000 年 HP Labs 的经典论文 *Dynamo: A Transparent Dynamic Optimization System*（PLDI 2000）面临一个严峻挑战：**在运行时如果追踪“每一条路径的执行频率”（Path Profiling），统计开销本身就会把性能吃光！**
于是 Dynamo 发明了极为聪明的 **MRET / NET 策略**：
- **只统计两个极简位置**：① **所有回边跳转目标（Backward Branch Target，即循环头）**；② **已有 Trace 的侧出口（Guard 失败处）**。
- 当某个循环头的计数器达到热阈值（如 50 次），Dynamo **不回溯过去**，而是立即打开开关：**直接把紧接着下一轮真正走出来的指令流录成 Trace**，直到再次回到原点或遇到退出条件！
- **为什么有效？** 既然某个循环头是热的，根据概率论，下一轮执行恰好踩中热路径（90%+ 概率）的可能性极大，用近乎零 Profiling 开销就能抓出热轨迹！

#### 2) 面对“双热点摇摆分支”：TraceMonkey 的 **Trace Tree（轨迹树）**
如果一个循环体里有个 `if (x % 2 == 0)`（50% 走左、50% 走右），单条直线 Trace 每一两轮就会撞上 `guard` 失败并退回慢路径，性能反而变差。
Mozilla Firefox 的 **TraceMonkey（Gal et al., PLDI 2009）** 与 **LuaJIT** 给出的解法是 **Trace Tree**：
- 当主干 Trace（Trunk Trace）上的某个 **`guard` 侧出口频繁失败**（说明另一条支路也很热），就从这个 `guard` 失败点启动第二次 NET 录制，录下新分支走完半圈回到主循环锚点（Trace Anchor）的路径；
- 把这条新录的分支轨迹（Secondary Trace）直接“嫁接”到原 `guard` 的失败出口上——从而把一棵带多条常见热分支的树状循环全部纳入高速区！

```graphviz
digraph TraceTreeEvolution {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=10];

  Anchor [label="Trace Anchor (循环头)\n例如: loop_hdr", fillcolor="#eff6ff", color="#2563eb", penwidth=2];
  Trunk1 [label="主干 Trunk Trace (A段)\nloop_cond 守卫通过", fillcolor="#f0fdf4", color="#16a34a"];
  G_hot [label="guard (is_even) .side_exit\n(侧出口失败次数达到阈值!)", fillcolor="#fefce8", color="#ca8a04"];
  Trunk2 [label="主干 Trunk Trace (B段)\n偶数路径计算 -> commit", fillcolor="#f0fdf4", color="#16a34a"];
  Sec [label="Secondary Trace (嫁接次级轨迹)\n奇数路径计算 -> commit", fillcolor="#f3e8ff", color="#9333ea"];
  Slow [label="未优化慢路径\n(冷退出/循环结束)", fillcolor="#f1f5f9", color="#475569"];

  Anchor -> Trunk1 -> G_hot;
  G_hot -> Trunk2 [label="true"];
  Trunk2 -> Anchor [label="循环回边"];
  G_hot -> Sec [label="false 变热 -> 嫁接次级 Trace!", color="#9333ea"];
  Sec -> Anchor [label="汇回同一 Anchor!", color="#9333ea"];
  Trunk1 -> Slow [label="循环结束 Guard 失败"];
}
```

#### 3) 警惕三类病态模式（Pathological Patterns）
在设计自己的 Bril Tracer 时，还要留心三个经典陷阱：
- **短行程循环（Short-Trip Loops）**：如果某个内层循环每次只转 2 圈就退出，进入 `speculate ... guard(exit) ... commit` 的框架开销反而高于循环本身；
- **代码膨胀（Tail Duplication / Code Bloat）**：如果在每个外层循环分支里都展开 Trace，代码体积会指数级爆炸，实际中需设定 `MAX_TRACE_LEN`（如 150~300 条指令）；
- **深度递归（Deep Recursion）**：如果函数 `f()` 递归调用自己，不限制调用深度的话，Trace Inliner 会把递归无限展开成一条极长轨迹。遇到**调用栈出现同函数自递归回边**时应主动截断或仅内联 1~2 层。

### 3.3 跨过程 Trace 内联（Trace Inlining）与 Branch-to-Guard 细节

在动态指令流中，函数调用 `call @helper x y` 天然被压成了一串直线指令！但直接拼在一起会导致**严重的变量命名冲突**——比如 `@main` 和 `@helper` 都叫 `tmp` 或 `x`。正确处理跨过程 Trace 内联的规则只有三条：
1. **作用域唯一前缀**：每进入一次动态 `call`，分配唯一编号（如 `__inl1_`、`__inl2_`），将被调函数体内所有局部变量 `v` 改写为 `__inl1_v`；
2. **传参显式拷贝**：把实参绑定改写为 `id` 指令（如 `__inl1_arg0: int = id x;`）；
3. **返回显式写回**：遇到 `ret val;` 时，直接插入 `caller_dest = id __inl1_val;`（同时弹出内部调用帧即可，无需保留 `call`/`ret` 本身！）。

而遇到条件分支 `br cond .then .else` 时，根据录制瞬间 `cond` 的真实值（`_taken`）：
- **`_taken == true`**：插入 `guard cond .recover;`
- **`_taken == false`**：先插入 `neg: bool = not cond;`，再插入 `guard neg .recover;`（切忌忘记取反！）

```graphviz
digraph TraceInliningAndBranchGuard {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="monospace", fontsize=10];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_orig {
    label="原跨函数控制流 (@main + @compute_step)";
    style="rounded,dashed"; color="#475569"; bgcolor="#f8fafc";
    M1 [label="@main loop_hdr:\ncond = lt i n\nbr cond .body .exit", fillcolor="#eff6ff", color="#2563eb"];
    M2 [label="@main body:\nstep = call @compute_step x mode\nacc = add acc step\ni = add i one\njmp .loop_hdr", fillcolor="#eff6ff", color="#2563eb"];
    C1 [label="@compute_step(x, mode):\nis_fast = eq mode zero\nbr is_fast .fast .slow", fillcolor="#fefce8", color="#ca8a04"];
    C2 [label=".fast: res = mul x 3\nret res", fillcolor="#f0fdf4", color="#16a34a"];
    C3 [label=".slow: res = add x 1\nret res", fillcolor="#fef2f2", color="#dc2626"];
    M1 -> M2 [label="true"];
    M2 -> C1 [label="call"];
    C1 -> C2 [label="true (热)"];
    C1 -> C3 [label="false (冷)"];
  }

  subgraph cluster_flat {
    label="NET 录制 + 内联 + Branch-to-Guard 展平直线轨迹";
    style="rounded,dashed"; color="#16a34a"; bgcolor="#f0fdf4";
    T [label="speculate;\ncond = lt i n;\nguard cond .recover;\n__inl6_x = id x;\n__inl6_mode = id mode;\n__inl6_is_fast = eq __inl6_mode __inl6_zero;\nguard __inl6_is_fast .recover;\n__inl6_res = mul __inl6_x __inl6_k;\nstep = id __inl6_res;\nacc = add acc step;\ni = add i one;\ncommit;", fillcolor="#ffffff", color="#16a34a"];
  }

  M2 -> T [style=dotted, label="跨函数展平"];
}
```

### 3.4 动手实验 3（C++17）：Dynamo NET 回边剖析器 + 跨过程 Trace 内联器

下面这段完整 C++17 程序（`03_net_profiler_and_trace_recorder.cpp`）真实模拟了：**回边热点计数器 -> 达到阈值 `HOT_THRESHOLD = 5` 时触发 NET 录制 -> 自动跨过程内联 `@compute_step`（`@main` 和 `@compute_step` 刻意同时使用同名变量 `x` 验证隔离）-> `br` 自动倒置为 `guard` -> 回到循环头闭合停止**。

```cpp
// 文件名: 03_net_profiler_and_trace_recorder.cpp
// 编译: g++ -std=c++17 -O2 -Wall -Wextra 03_net_profiler_and_trace_recorder.cpp -o 03_net_profiler_and_trace_recorder
// 功能: 实现 Dynamo NET (Next Executing Tail) 回边热点剖析器 + 跨函数 Trace Inlining + Branch-to-Guard 转换

#include <iostream>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <variant>
#include <vector>

using Val = std::variant<int64_t, bool>;

enum class Op {
    LABEL, CONST_INT, CONST_BOOL, ID, ADD, MUL, LT, EQ, NOT, JMP, BR, CALL, RET, PRINT, GUARD
};

struct Instr {
    Op op;
    std::string dest;
    std::vector<std::string> args;
    std::vector<std::string> labels; // CALL 时 labels[0] 为被调函数名
    Val imm = int64_t(0);
};

struct Function {
    std::string name;
    std::vector<std::string> params;
    std::vector<Instr> instrs;
};

static std::string fmt_instr(const Instr& ins) {
    switch (ins.op) {
        case Op::CONST_INT: return ins.dest + ": int = const " + std::to_string(std::get<int64_t>(ins.imm)) + ";";
        case Op::CONST_BOOL: return ins.dest + ": bool = const " + std::string(std::get<bool>(ins.imm) ? "true" : "false") + ";";
        case Op::ID: return ins.dest + " = id " + ins.args[0] + ";";
        case Op::ADD: return ins.dest + " = add " + ins.args[0] + " " + ins.args[1] + ";";
        case Op::MUL: return ins.dest + " = mul " + ins.args[0] + " " + ins.args[1] + ";";
        case Op::LT: return ins.dest + " = lt " + ins.args[0] + " " + ins.args[1] + ";";
        case Op::EQ: return ins.dest + " = eq " + ins.args[0] + " " + ins.args[1] + ";";
        case Op::NOT: return ins.dest + " = not " + ins.args[0] + ";";
        case Op::GUARD: return "guard " + ins.args[0] + " ." + ins.labels[0] + ";";
        default: return "<other>;";
    }
}

class NETTraceRecorder {
public:
    static constexpr int HOT_THRESHOLD = 5;

    std::vector<Instr> recorded_trace;
    std::vector<std::string> output;
    int hot_trigger_iter = -1;

    void execute_and_trace(const std::unordered_map<std::string, Function>& funcs,
                           const std::unordered_map<std::string, Val>& init_main_env) {
        struct Frame {
            const Function* fn;
            size_t pc;
            std::unordered_map<std::string, Val> env;
            std::unordered_map<std::string, size_t> lbl_pc;
            std::string ret_dest;
            std::string scope_prefix; // 跨过程内联变量隔离前缀
        };

        auto make_lbl_map = [](const Function* f) {
            std::unordered_map<std::string, size_t> m;
            for (size_t i = 0; i < f->instrs.size(); ++i) {
                if (f->instrs[i].op == Op::LABEL) m[f->instrs[i].labels[0]] = i;
            }
            return m;
        };

        std::vector<Frame> call_stack;
        const Function* main_fn = &funcs.at("main");
        call_stack.push_back({main_fn, 0, init_main_env, make_lbl_map(main_fn), "", ""});

        std::unordered_map<size_t, int> back_edge_cnt;
        bool recording = false;
        bool just_started = false;
        bool trace_finished = false;
        size_t anchor_pc = 0;
        int inline_seq = 0;
        int guard_seq = 0;
        int iter_count = 0;

        auto scope_var = [](const Frame& f, const std::string& v) {
            return f.scope_prefix.empty() ? v : (f.scope_prefix + v);
        };

        while (!call_stack.empty()) {
            Frame& cur = call_stack.back();
            if (cur.pc >= cur.fn->instrs.size()) {
                call_stack.pop_back();
                continue;
            }

            const Instr& ins = cur.fn->instrs[cur.pc];
            if (ins.op == Op::LABEL) {
                // 回到顶层循环起点 anchor_pc -> 循环闭合，结束录制！
                if (recording && !just_started && call_stack.size() == 1 && cur.pc == anchor_pc) {
                    recording = false;
                    trace_finished = true;
                }
                just_started = false;
                cur.pc++;
                continue;
            }

            auto get_v = [&](const std::string& k) -> Val { return cur.env.at(k); };

            auto record_op = [&](const Instr& raw, bool br_taken = false) {
                if (!recording) return;
                if (raw.op == Op::JMP || raw.op == Op::CALL || raw.op == Op::RET) return;

                if (raw.op == Op::BR) {
                    std::string cond_name = scope_var(cur, raw.args[0]);
                    if (br_taken) {
                        recorded_trace.push_back({Op::GUARD, "", {cond_name}, {"recover"}, {}});
                    } else {
                        std::string neg = "__neg_g" + std::to_string(guard_seq++);
                        recorded_trace.push_back({Op::NOT, neg, {cond_name}, {}, {}});
                        recorded_trace.push_back({Op::GUARD, "", {neg}, {"recover"}, {}});
                    }
                    return;
                }
                Instr mapped = raw;
                if (!mapped.dest.empty()) mapped.dest = scope_var(cur, mapped.dest);
                for (auto& a : mapped.args) a = scope_var(cur, a);
                recorded_trace.push_back(std::move(mapped));
            };

            switch (ins.op) {
                case Op::CONST_INT:
                case Op::CONST_BOOL:
                    record_op(ins);
                    cur.env[ins.dest] = ins.imm;
                    cur.pc++;
                    break;
                case Op::ID:
                    record_op(ins);
                    cur.env[ins.dest] = get_v(ins.args[0]);
                    cur.pc++;
                    break;
                case Op::ADD:
                    record_op(ins);
                    cur.env[ins.dest] = std::get<int64_t>(get_v(ins.args[0])) + std::get<int64_t>(get_v(ins.args[1]));
                    cur.pc++;
                    break;
                case Op::MUL:
                    record_op(ins);
                    cur.env[ins.dest] = std::get<int64_t>(get_v(ins.args[0])) * std::get<int64_t>(get_v(ins.args[1]));
                    cur.pc++;
                    break;
                case Op::LT:
                    record_op(ins);
                    cur.env[ins.dest] = std::get<int64_t>(get_v(ins.args[0])) < std::get<int64_t>(get_v(ins.args[1]));
                    cur.pc++;
                    break;
                case Op::EQ:
                    record_op(ins);
                    cur.env[ins.dest] = (get_v(ins.args[0]) == get_v(ins.args[1]));
                    cur.pc++;
                    break;
                case Op::NOT:
                    record_op(ins);
                    cur.env[ins.dest] = !std::get<bool>(get_v(ins.args[0]));
                    cur.pc++;
                    break;
                case Op::JMP: {
                    size_t target_pc = cur.lbl_pc.at(ins.labels[0]);
                    if (!trace_finished && call_stack.size() == 1 && target_pc < cur.pc) {
                        iter_count++;
                        if (!recording && ++back_edge_cnt[target_pc] >= HOT_THRESHOLD) {
                            recording = true;
                            just_started = true;
                            anchor_pc = target_pc;
                            hot_trigger_iter = iter_count;
                        }
                    }
                    cur.pc = target_pc;
                    break;
                }
                case Op::BR: {
                    bool cond = std::get<bool>(get_v(ins.args[0]));
                    record_op(ins, cond);
                    cur.pc = cur.lbl_pc.at(ins.labels[cond ? 0 : 1]);
                    break;
                }
                case Op::CALL: {
                    const Function* callee = &funcs.at(ins.labels[0]);
                    std::unordered_map<std::string, Val> callee_env;
                    std::string prefix = "__inl" + std::to_string(++inline_seq) + "_";
                    for (size_t i = 0; i < callee->params.size(); ++i) {
                        callee_env[callee->params[i]] = get_v(ins.args[i]);
                        if (recording) {
                            recorded_trace.push_back({
                                Op::ID, prefix + callee->params[i],
                                {scope_var(cur, ins.args[i])}, {}, {}
                            });
                        }
                    }
                    call_stack.push_back({callee, 0, std::move(callee_env),
                                          make_lbl_map(callee), ins.dest, prefix});
                    break;
                }
                case Op::RET: {
                    Val ret_v = ins.args.empty() ? Val(int64_t(0)) : get_v(ins.args[0]);
                    std::string caller_dest = cur.ret_dest;
                    std::string ret_arg_scoped = ins.args.empty() ? "" : scope_var(cur, ins.args[0]);
                    call_stack.pop_back();
                    if (!call_stack.empty() && !caller_dest.empty()) {
                        Frame& caller = call_stack.back();
                        caller.env[caller_dest] = ret_v;
                        if (recording) {
                            recorded_trace.push_back({
                                Op::ID, scope_var(caller, caller_dest),
                                {ret_arg_scoped}, {}, {}
                            });
                        }
                        caller.pc++;
                    }
                    break;
                }
                case Op::PRINT:
                    output.push_back(std::to_string(std::get<int64_t>(get_v(ins.args[0]))));
                    cur.pc++;
                    break;
                default:
                    cur.pc++;
            }
        }
    }
};

int main() {
    Function compute_step{
        "compute_step",
        {"x", "mode"},
        {
            {Op::CONST_INT, "zero", {}, {}, int64_t(0)},
            {Op::EQ, "is_fast", {"mode", "zero"}, {}, {}},
            {Op::BR, "", {"is_fast"}, {"fast_branch", "slow_branch"}, {}},
            {Op::LABEL, "", {}, {"fast_branch"}, {}},
            {Op::CONST_INT, "k", {}, {}, int64_t(3)},
            {Op::MUL, "res", {"x", "k"}, {}, {}},
            {Op::RET, "", {"res"}, {}, {}},
            {Op::LABEL, "", {}, {"slow_branch"}, {}},
            {Op::CONST_INT, "one", {}, {}, int64_t(1)},
            {Op::ADD, "res", {"x", "one"}, {}, {}},
            {Op::RET, "", {"res"}, {}, {}},
        }
    };

    Function main_fn{
        "main",
        {},
        {
            {Op::CONST_INT, "acc", {}, {}, int64_t(0)},
            {Op::CONST_INT, "x", {}, {}, int64_t(4)}, // 与 callee 参数 x 重名!
            {Op::CONST_INT, "i", {}, {}, int64_t(0)},
            {Op::CONST_INT, "one", {}, {}, int64_t(1)},
            {Op::LABEL, "", {}, {"loop_hdr"}, {}},
            {Op::LT, "cond", {"i", "n"}, {}, {}},
            {Op::BR, "", {"cond"}, {"loop_body", "loop_exit"}, {}},
            {Op::LABEL, "", {}, {"loop_body"}, {}},
            {Op::CALL, "step", {"x", "mode"}, {"compute_step"}, {}},
            {Op::ADD, "acc", {"acc", "step"}, {}, {}},
            {Op::ADD, "i", {"i", "one"}, {}, {}},
            {Op::JMP, "", {}, {"loop_hdr"}, {}},
            {Op::LABEL, "", {}, {"loop_exit"}, {}},
            {Op::PRINT, "", {"acc"}, {}, {}},
            {Op::RET, "", {}, {}, {}},
        }
    };

    std::unordered_map<std::string, Function> funcs = {
        {"compute_step", compute_step}, {"main", main_fn}
    };

    NETTraceRecorder rec;
    rec.execute_and_trace(funcs, {{"n", int64_t(20)}, {"mode", int64_t(0)}});

    std::cout << "程序结果 acc = " << rec.output[0] << "\n";
    std::cout << "回边计数达到阈值 " << NETTraceRecorder::HOT_THRESHOLD
              << " 时触发 NET 录制 (第 " << rec.hot_trigger_iter << " 轮迭代)\n";
    std::cout << "录制并内联展平后的直线 Trace (共 " << rec.recorded_trace.size() << " 条指令):\n";
    for (size_t i = 0; i < rec.recorded_trace.size(); ++i) {
        std::cout << "  [" << i << "] " << fmt_instr(rec.recorded_trace[i]) << "\n";
    }
    return 0;
}
```

实测编译与运行输出：

```text
程序结果 acc = 240
回边计数达到阈值 5 时触发 NET 录制 (第 5 轮迭代)
录制并内联展平后的直线 Trace (共 12 条指令):
  [0] cond = lt i n;
  [1] guard cond .recover;
  [2] __inl6_x = id x;
  [3] __inl6_mode = id mode;
  [4] __inl6_zero: int = const 0;
  [5] __inl6_is_fast = eq __inl6_mode __inl6_zero;
  [6] guard __inl6_is_fast .recover;
  [7] __inl6_k: int = const 3;
  [8] __inl6_res = mul __inl6_x __inl6_k;
  [9] step = id __inl6_res;
  [10] acc = add acc step;
  [11] i = add i one;
```

---

## 四、超块（Superblock）与直线 Trace 优化引擎深水区

### 4.1 编译器代码区域演进：Basic Block -> EBB -> Superblock -> Hyperblock

为了深刻理解为什么 Trace 优化能力这么强，我们需要把 Trace 放进编译器“优化作用域演进图谱”中去定位：

| 优化区域单位 | 入口数量 | 出口数量 | 包含内部合流 ($\phi$)？ | 典型优化与适用场景 |
| :--- | :---: | :---: | :---: | :--- |
| **基本块 (Basic Block)** | 1 | 1 | 无 | 最基础局部优化（LVN、DCE），通常仅 4~6 条指令，受限严重 |
| **扩展基本块 (EBB)** | 1 | 多 (树状) | 无 | 沿着无侧面入口的分叉树做局部值编号（Superlocal Value Numbering） |
| **超块 / 轨迹 (Superblock / Trace)** | **1** | **多 (`guard` 退出)** | **无** | **单入口单直线，可跨越几十个块和函数边界；无侧入边干扰** |
| **超基本块 (Hyperblock)** | 1 | 多 | 有 (谓词化合并) | VLIW/GPU 中通过 Predication（谓词执行）把短 `if/else` 两条分支合二为一 |

```graphviz
digraph RegionHierarchy {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];

  BB [label="Basic Block\n单入 · 单出\n(作用域太小)", fillcolor="#f1f5f9", color="#475569"];
  EBB [label="Extended Basic Block\n单入 · 树状多出\n(需维护多分支作用域栈)", fillcolor="#fefce8", color="#ca8a04"];
  SB [label="Trace / Superblock\n单入 · 多 Guard 退出\n(无控制流汇合, 优化火力全开!)", fillcolor="#f0fdf4", color="#16a34a", penwidth=2];
  HB [label="Hyperblock\n单入 · 多出 + 谓词合并\n(VLIW / GPU Warp 专用)", fillcolor="#eff6ff", color="#2563eb"];

  BB -> EBB -> SB -> HB;
}
```

### 4.2 零 $\phi$ 节点线性 SSA：只需 15 行代码彻底根除变量覆写 Bug

写过非 SSA（Static Single Assignment）局部优化的同学都知道一个经典大坑：**变量覆盖（Overwrite）**。如果原 Trace 写了：
```text
a = add x 1;
x = add x 1;   # x 被覆写了！
b = add x 1;   # 这里的 x 是新 x，绝不能和上面的 a 合并！
```
如果在普通 CFG 上转 SSA，需要计算支配边界和插入 $\phi$ 节点，写起来要上百行；但在**单入口、无合流的直线 Trace 上，根本不需要任何 $\phi$ 节点！** 只需维护一个 `cur_ver[var]` 映射表，每次定义变量生成新版本名 `var_s1, var_s2, ...`，十几行代码就能把它转成纯正的 SSA 形式！

唯一需要注意的收尾动作是：**在 Trace 末尾即将执行 `commit;` 之前，必须把仍对后续程序有用的活跃输出变量（Live-Out Variables，如 `acc`, `i`），通过 `id` 指令写回原变量名**（`acc = id acc_s2;`），否则 `commit` 提交后外部代码还是读不到新值！

### 4.3 直线 Trace 上的六大核心优化与 Guard 安全移动法则

转为直线 SSA Trace 后，我们可以一次性连打六套组合拳：

1. **常量传播与折叠**：`one = 1; ten = 10; step = mul one ten;` $\rightarrow$ `step = const 10;`
2. **代数恒等化简**：`x + 0` $\rightarrow$ `x`、`x * 1` $\rightarrow$ `x`、`x * 0` $\rightarrow$ `0`、`x - x` $\rightarrow$ `0`
3. **LVN / CSE 与 Load Forwarding**：同一表达式（含交换律 `a + b == b + a`）仅算一次；若内存刚写入 `*p = v`，紧接着又读 `*p`（且中间无未知别名写入），直接转发 `v`
4. **冗余与区间蕴含 Guard 消除（Implied Guard Elimination）**
   - 不仅完全相同的 `guard g1` 和 `guard g1` 可以消掉第二个；
   - **区间蕴含（Value-Range Implication）**：如果前面 `guard (x > 10)` 已经安全通过，那么后面再遇到 `guard (x > 0)` 或 `guard (x != 0)` 时，由于数学上 $x > 10 \implies x > 0$，第二道哨兵在静态上 **100% 恒真**，可以直接整条删掉！
5. **守卫提升（Guard Hoisting）与副作用安全边界（Side-Effect Barrier）**
   - 把合法的 `guard` 尽量提前，能实现 **Fail Fast**（早失败早回滚，减少浪费）；
   - **两条绝不可违反的安全移动铁律**：
     - **陷阱指令（Trapping Ops）不可跨越 Guard 上移**：比如 `z = div a b`（`b` 可能为 0 引发除零异常）如果原本在 `guard (b != 0)` 之后，**绝不能把 `div` 提前到 `guard` 之前**！
     - **不可逆副作用（`print` / `store`）绝不可提前到未决 `guard` 之前**：否则 `guard` 失败后会泄漏脏输出或脏内存！

```graphviz
digraph GuardCodeMotionRules {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="monospace", fontsize=10];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_legal {
    label="合法移动 (Legal Code Motion)";
    style="rounded,dashed"; color="#16a34a"; bgcolor="#f0fdf4";
    L1 [label="纯计算上移:\nt = add x 1  (允许越过 guard 上移)\nguard b .recover", fillcolor="#ffffff", color="#16a34a"];
    L2 [label="Guard 提前 (Hoisting):\nguard b .recover  (早死早回滚!)\nprint x; store p x", fillcolor="#ffffff", color="#16a34a"];
  }

  subgraph cluster_illegal {
    label="致命非法移动 (Forbidden!)";
    style="rounded,dashed"; color="#dc2626"; bgcolor="#fef2f2";
    I1 [label="陷阱指令越过 Guard 上移:\nz = div a b  <-- 若 b==0 直接崩溃!\nguard (b != 0) .recover", fillcolor="#fee2e2", color="#dc2626"];
    I2 [label="不可逆副作用越过 Guard 上移:\nprint x; store p x  <-- 无法撤销!\nguard b .recover", fillcolor="#fee2e2", color="#dc2626"];
  }
}
```
6. **循环展开与 Trace 特化（Loop Unrolling inside Speculation）**
   - 把单圈循环 Trace 连续复制展开 $K$ 份（如 $K = 4$），再在头尾只包**一对** `speculate ... commit`！这样一来：
     - $K$ 次边界检查 `i < n` 合并为 **1 次** `i + (K - 1) < n`；
     - 循环不变量的计算（如 `k = 3 * 4 + 5 = 17`）在展开后的 4 份里被 LVN 折叠并累加合并为 `acc += 68`；
     - `speculate` / `commit` / `jmp` 的框架开销直接被平摊缩小 $K$ 倍！

```graphviz
digraph TraceSSAOptPipeline {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="monospace", fontsize=10];
  edge [fontname="sans-serif", fontsize=10];

  Raw [label="原始 Trace (12 条)\n\nzero=0; ten=10; one=1\ng1 = gt x ten\nguard g1 .recover\nt0 = add x zero\nt1 = sub t0 x       # x - x = 0\nacc = add acc t1    # acc + 0\ng2 = gt t0 zero     # 被 g1 蕴含!\nguard g2 .recover   # 冗余守卫!\nstep = mul one ten\nacc = add acc step", fillcolor="#fef2f2", color="#dc2626"];

  OptBox [label="SSA Trace 优化引擎\n\n1. 零 Phi 线性 SSA 重命名\n2. 常量折叠 & 代数化简\n3. 区间蕴含 Guard 消除\n4. Live-Out 写回生成\n5. 反向死代码消除 (DCE)", shape=ellipse, fillcolor="#fefce8", color="#ca8a04"];

  Final [label="优化后 Trace (5 条)\n\nten_s1 = const 10;\ng1_s1  = gt x ten_s1;\nguard g1_s1 .recover;\nacc_s2 = add acc ten_s1;\nacc    = id acc_s2;\n\n(指令削减 58.3%,\n并保证 Live-Out acc 一致!)", fillcolor="#f0fdf4", color="#16a34a"];

  Raw -> OptBox -> Final;
}
```

### 4.4 动手实验 4（C++17）：零 Phi 线性 SSA + 代数化简 + 区间蕴含 Guard 消除 + DCE

运行下面这份完整的 C++17 优化器源码（`04_trace_ssa_lvn_guard_opt.cpp`），亲眼见证 12 条包含自我覆写、冗余代数运算与蕴含守卫的 Trace 如何被精准压缩为 5 条干净的指令：

```cpp
// 文件名: 04_trace_ssa_lvn_guard_opt.cpp
// 编译: g++ -std=c++17 -O2 -Wall -Wextra 04_trace_ssa_lvn_guard_opt.cpp -o 04_trace_ssa_lvn_guard_opt
// 功能: 在直线 Trace 上实现:
//   1. 零 Phi 节点线性 SSA 重命名 + Commit-Edge Live-Out 写回
//   2. 常量折叠 & 代数化简 (x+0, x*1, x*0, x-x)
//   3. LVN 公共子表达式消除 (CSE)
//   4. 冗余与蕴含守卫消除 (如 guard(x > 10) 蕴含 guard(x > 0) 为真 -> 自动消除!)
//   5. 反向死代码消除 (Backward DCE)

#include <algorithm>
#include <iostream>
#include <set>
#include <sstream>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <variant>
#include <vector>

using Val = std::variant<int64_t, bool>;

enum class Op { CONST_INT, CONST_BOOL, ID, ADD, SUB, MUL, LT, GT, EQ, NOT, GUARD, PRINT };

struct Instr {
    Op op;
    std::string dest;
    std::vector<std::string> args;
    std::string guard_label;
    Val imm = int64_t(0);

    std::string str() const {
        auto op_s = [&]() -> std::string {
            switch (op) {
                case Op::CONST_INT: return "const " + std::to_string(std::get<int64_t>(imm));
                case Op::CONST_BOOL: return std::string("const ") + (std::get<bool>(imm) ? "true" : "false");
                case Op::ID: return "id " + args[0];
                case Op::ADD: return "add " + args[0] + " " + args[1];
                case Op::SUB: return "sub " + args[0] + " " + args[1];
                case Op::MUL: return "mul " + args[0] + " " + args[1];
                case Op::LT: return "lt " + args[0] + " " + args[1];
                case Op::GT: return "gt " + args[0] + " " + args[1];
                case Op::EQ: return "eq " + args[0] + " " + args[1];
                case Op::NOT: return "not " + args[0];
                case Op::GUARD: return "guard " + args[0] + " ." + guard_label + ";";
                case Op::PRINT: return "print " + args[0] + ";";
            }
            return "";
        };
        if (op == Op::GUARD || op == Op::PRINT) return op_s();
        return dest + " = " + op_s() + ";";
    }
};

// Pass 1: 直线代码转 SSA (无需任何 Phi 节点!)
std::pair<std::vector<Instr>, std::unordered_map<std::string, std::string>>
to_trace_ssa(const std::vector<Instr>& raw, const std::vector<std::string>& live_out) {
    std::unordered_map<std::string, std::string> cur_ver;
    std::unordered_map<std::string, int> ver_cnt;
    std::vector<Instr> ssa;

    auto read_v = [&](const std::string& v) -> std::string {
        auto it = cur_ver.find(v);
        return it == cur_ver.end() ? v : it->second;
    };
    auto def_v = [&](const std::string& v) -> std::string {
        int id = ++ver_cnt[v];
        std::string nv = v + "_s" + std::to_string(id);
        cur_ver[v] = nv;
        return nv;
    };

    for (const auto& ins : raw) {
        Instr n = ins;
        for (auto& a : n.args) a = read_v(a);
        if (!n.dest.empty()) n.dest = def_v(n.dest);
        ssa.push_back(std::move(n));
    }

    std::unordered_map<std::string, std::string> out_map;
    for (const auto& lv : live_out) {
        auto it = cur_ver.find(lv);
        if (it != cur_ver.end()) out_map[lv] = it->second;
    }
    return {ssa, out_map};
}

// Pass 2: SSA 直线 Trace 上的 LVN + 常量折叠 + 区间蕴含守卫消除 + DCE
std::vector<Instr> optimize_ssa_trace(
    const std::vector<Instr>& raw_trace,
    const std::vector<std::string>& live_out) {

    auto [ssa_trace, out_map] = to_trace_ssa(raw_trace, live_out);

    std::unordered_map<std::string, int> var_vn;
    std::unordered_map<int, Val> vn_const;
    std::unordered_map<int, std::string> vn_rep;
    std::unordered_map<std::string, int> expr_vn;
    std::unordered_set<int> proven_true_vns;
    // 简易变量下界事实表: var_vn -> 已知严格大于的常数 (x_vn > bound)
    std::unordered_map<int, int64_t> strict_lower_bound;
    struct CmpInfo { int lhs_vn; int rhs_vn; Op op; };
    std::unordered_map<int, CmpInfo> cmp_facts;
    int next_vn = 1;

    auto get_vn = [&](const std::string& v) -> int {
        auto it = var_vn.find(v);
        if (it != var_vn.end()) return it->second;
        int id = next_vn++;
        var_vn[v] = id;
        vn_rep[id] = v;
        return id;
    };

    auto reg_const = [&](const std::string& dest, Val val) -> Instr {
        bool is_b = std::holds_alternative<bool>(val);
        std::string key = std::string("C:") + (is_b ? (std::get<bool>(val) ? "B1" : "B0")
                                                   : ("I" + std::to_string(std::get<int64_t>(val))));
        auto it = expr_vn.find(key);
        if (it != expr_vn.end()) {
            var_vn[dest] = it->second;
            return {Op::ID, dest, {vn_rep[it->second]}, "", int64_t(0)};
        }
        int vn = next_vn++;
        expr_vn[key] = vn;
        vn_const[vn] = val;
        vn_rep[vn] = dest;
        var_vn[dest] = vn;
        return {is_b ? Op::CONST_BOOL : Op::CONST_INT, dest, {}, "", val};
    };

    std::vector<Instr> opt1;
    for (const auto& ins : ssa_trace) {
        if (ins.op == Op::GUARD) {
            int cvn = get_vn(ins.args[0]);
            if (proven_true_vns.count(cvn) ||
                (vn_const.count(cvn) && std::holds_alternative<bool>(vn_const[cvn]) && std::get<bool>(vn_const[cvn]))) {
                continue;
            }
            // 区间蕴含 Guard 消除: 若已知 x > K1 且当前守卫检查 x > K2 (K1 >= K2)，可直接消除！
            if (cmp_facts.count(cvn)) {
                const auto& cf = cmp_facts[cvn];
                if (cf.op == Op::GT && vn_const.count(cf.rhs_vn) &&
                    std::holds_alternative<int64_t>(vn_const[cf.rhs_vn])) {
                    int64_t k2 = std::get<int64_t>(vn_const[cf.rhs_vn]);
                    if (strict_lower_bound.count(cf.lhs_vn) && strict_lower_bound[cf.lhs_vn] >= k2) {
                        continue; // 被前面更强的守卫静态蕴含，安全消除!
                    }
                    if (!strict_lower_bound.count(cf.lhs_vn) || k2 > strict_lower_bound[cf.lhs_vn]) {
                        strict_lower_bound[cf.lhs_vn] = k2;
                    }
                }
            }
            proven_true_vns.insert(cvn);
            opt1.push_back({Op::GUARD, "", {vn_rep[cvn]}, ins.guard_label, int64_t(0)});
            continue;
        }

        if (ins.op == Op::CONST_INT || ins.op == Op::CONST_BOOL) {
            opt1.push_back(reg_const(ins.dest, ins.imm));
            continue;
        }
        if (ins.op == Op::ID) {
            int svn = get_vn(ins.args[0]);
            var_vn[ins.dest] = svn;
            opt1.push_back({Op::ID, ins.dest, {vn_rep[svn]}, "", int64_t(0)});
            continue;
        }

        std::vector<int> avns;
        std::vector<std::string> cargs;
        for (const auto& a : ins.args) {
            int av = get_vn(a);
            avns.push_back(av);
            cargs.push_back(vn_rep[av]);
        }

        // 常量折叠
        if (ins.op == Op::NOT && vn_const.count(avns[0])) {
            opt1.push_back(reg_const(ins.dest, !std::get<bool>(vn_const[avns[0]])));
            continue;
        }
        if (avns.size() == 2 && vn_const.count(avns[0]) && vn_const.count(avns[1])) {
            int64_t a = std::get<int64_t>(vn_const[avns[0]]);
            int64_t b = std::get<int64_t>(vn_const[avns[1]]);
            if (ins.op == Op::ADD) { opt1.push_back(reg_const(ins.dest, a + b)); continue; }
            if (ins.op == Op::SUB) { opt1.push_back(reg_const(ins.dest, a - b)); continue; }
            if (ins.op == Op::MUL) { opt1.push_back(reg_const(ins.dest, a * b)); continue; }
            if (ins.op == Op::LT)  { opt1.push_back(reg_const(ins.dest, a < b)); continue; }
            if (ins.op == Op::GT)  { opt1.push_back(reg_const(ins.dest, a > b)); continue; }
            if (ins.op == Op::EQ)  { opt1.push_back(reg_const(ins.dest, a == b)); continue; }
        }

        // 代数化简 (x+0 -> x, x*1 -> x, x*0 -> 0, x-x -> 0)
        if (avns.size() == 2) {
            auto is_int_val = [&](int vn, int64_t target) {
                return vn_const.count(vn) && std::holds_alternative<int64_t>(vn_const[vn]) &&
                       std::get<int64_t>(vn_const[vn]) == target;
            };
            if (ins.op == Op::ADD && (is_int_val(avns[0], 0) || is_int_val(avns[1], 0))) {
                int kept = is_int_val(avns[1], 0) ? avns[0] : avns[1];
                var_vn[ins.dest] = kept;
                opt1.push_back({Op::ID, ins.dest, {vn_rep[kept]}, "", int64_t(0)});
                continue;
            }
            if (ins.op == Op::MUL && (is_int_val(avns[0], 1) || is_int_val(avns[1], 1))) {
                int kept = is_int_val(avns[1], 1) ? avns[0] : avns[1];
                var_vn[ins.dest] = kept;
                opt1.push_back({Op::ID, ins.dest, {vn_rep[kept]}, "", int64_t(0)});
                continue;
            }
            if (ins.op == Op::MUL && (is_int_val(avns[0], 0) || is_int_val(avns[1], 0))) {
                opt1.push_back(reg_const(ins.dest, int64_t(0)));
                continue;
            }
            if (ins.op == Op::SUB && avns[0] == avns[1]) {
                opt1.push_back(reg_const(ins.dest, int64_t(0)));
                continue;
            }
        }

        // LVN 规范键 (支持交换律)
        int v0 = avns[0];
        int v1 = avns.size() > 1 ? avns[1] : -1;
        if ((ins.op == Op::ADD || ins.op == Op::MUL || ins.op == Op::EQ) && v0 > v1) {
            std::swap(v0, v1);
        }
        std::string key = std::to_string(static_cast<int>(ins.op)) + ":" + std::to_string(v0) + ":" + std::to_string(v1);
        auto it = expr_vn.find(key);
        if (it != expr_vn.end()) {
            var_vn[ins.dest] = it->second;
            opt1.push_back({Op::ID, ins.dest, {vn_rep[it->second]}, "", int64_t(0)});
        } else {
            int vn = next_vn++;
            expr_vn[key] = vn;
            vn_rep[vn] = ins.dest;
            var_vn[ins.dest] = vn;
            if (ins.op == Op::GT) cmp_facts[vn] = {avns[0], avns[1], Op::GT};
            opt1.push_back({ins.op, ins.dest, cargs, "", ins.imm});
        }
    }

    // 在 commit 边缘插入 Live-Out 变量写回 (SSA 名 -> 原程序名)
    std::unordered_set<std::string> needed;
    for (const auto& lv : live_out) {
        if (out_map.count(lv)) {
            int vn = get_vn(out_map[lv]);
            std::string rep = vn_rep[vn];
            if (rep != lv) {
                opt1.push_back({Op::ID, lv, {rep}, "", int64_t(0)});
            }
            needed.insert(lv);
        }
    }

    // Pass 3: 反向死代码消除 (DCE)
    std::vector<Instr> rev;
    for (auto it = opt1.rbegin(); it != opt1.rend(); ++it) {
        bool side_eff = (it->op == Op::GUARD || it->op == Op::PRINT);
        if (side_eff || (!it->dest.empty() && needed.count(it->dest))) {
            rev.push_back(*it);
            if (!side_eff) needed.erase(it->dest);
            for (const auto& a : it->args) needed.insert(a);
        }
    }
    std::reverse(rev.begin(), rev.end());
    return rev;
}

int main() {
    std::vector<Instr> raw_trace = {
        {Op::CONST_INT, "zero", {}, "", int64_t(0)},
        {Op::CONST_INT, "ten", {}, "", int64_t(10)},
        {Op::CONST_INT, "one", {}, "", int64_t(1)},
        {Op::GT, "g1", {"x", "ten"}, "", int64_t(0)},        // 检查 x > 10
        {Op::GUARD, "", {"g1"}, "recover", int64_t(0)},
        {Op::ADD, "t0", {"x", "zero"}, "", int64_t(0)},      // 代数化简: x + 0
        {Op::SUB, "t1", {"t0", "x"}, "", int64_t(0)},        // 代数化简: x - x = 0!
        {Op::ADD, "acc", {"acc", "t1"}, "", int64_t(0)},     // acc + 0 -> 整个 acc 更新可消失!
        {Op::GT, "g2", {"t0", "zero"}, "", int64_t(0)},      // 蕴含条件: x > 10 已保证 x > 0!
        {Op::GUARD, "", {"g2"}, "recover", int64_t(0)},      // 蕴含守卫 -> 直接消除!
        {Op::MUL, "step", {"one", "ten"}, "", int64_t(0)},   // 1 * 10 -> 常量折叠 10
        {Op::ADD, "acc", {"acc", "step"}, "", int64_t(0)},
    };

    auto optimized = optimize_ssa_trace(raw_trace, {"acc"});

    std::cout << "原始 Trace (" << raw_trace.size() << " 条指令):\n";
    for (size_t i = 0; i < raw_trace.size(); ++i) std::cout << "  [" << i << "] " << raw_trace[i].str() << "\n";

    std::cout << "\n经过 SSA + LVN + 区间蕴含 Guard 消除 + DCE 后 (" << optimized.size() << " 条指令):\n";
    for (size_t i = 0; i < optimized.size(); ++i) std::cout << "  [" << i << "] " << optimized[i].str() << "\n";
    return 0;
}
```

实测编译与运行输出：

```text
原始 Trace (12 条指令):
  [0] zero = const 0;
  [1] ten = const 10;
  [2] one = const 1;
  [3] g1 = gt x ten;
  [4] guard g1 .recover;
  [5] t0 = add x zero;
  [6] t1 = sub t0 x;
  [7] acc = add acc t1;
  [8] g2 = gt t0 zero;
  [9] guard g2 .recover;
  [10] step = mul one ten;
  [11] acc = add acc step;

经过 SSA + LVN + 区间蕴含 Guard 消除 + DCE 后 (5 条指令):
  [0] ten_s1 = const 10;
  [1] g1_s1 = gt x ten_s1;
  [2] guard g1_s1 .recover;
  [3] acc_s2 = add acc ten_s1;
  [4] acc = id acc_s2;
```

---

## 五、Trace Stitching（轨迹缝合）、去优化防抖与堆内存 STM 事务回滚

### 5.1 三种核心缝合拓扑与“无限回退死循环”陷阱

把优化后的 Trace 接回原控制流图（CFG）时，共有三种渐进拓扑：

1. **拓扑 A：非循环区域缝合（Acyclic Region Stitching）**
   - `orig_entry` $\rightarrow$ `speculate` $\rightarrow$ `opt_trace` $\rightarrow$ `commit` $\rightarrow$ `jmp .post_trace`；
   - `.recover` $\rightarrow$ 原程序从 `orig_entry` 到 `.post_trace` 的原始多分支慢路径。
2. **拓扑 B：热点循环分离缝合（Fast/Slow Separation）**
   - **绝对不能把 `.recover` 直接指回带 `speculate` 的快循环头！** 否则当循环自然结束（`i == n`）或遇到冷分支时，`guard` 回滚变量并跳回 `speculate`，紧接着又失败、又回滚、又跳回，触发**无限回退死循环（Infinite Bailout Loop）**！
   - 必须分离出 `.fast_loop`（`speculate ... commit; jmp .fast_loop`）与 `.slow_loop`（原始未优化循环）。
3. **拓扑 C：慢路径重入桥 + 去优化风暴熔断器（Re-entry Bridge & Thrashing Circuit Breaker）**
   - 拓扑 B 有个小遗憾：万一一个 100 万次的循环只是在第 500 轮遇到了一次偶发冷毛刺（Spike），难道剩下 999,500 轮就彻底放弃快路径了吗？
   - **工程完美解法**：在 `.slow_loop` 跑完 **1 轮**（确保 `i` 确实向前推进，绝不会原地死循环）并递减一个重试预算计数器 `budget`（例如允许最多回退重入 3 次）：
     - 若刚才这 1 轮慢路径走回热条件且 `budget > 0`，重新跳回 `.fast_loop` 恢复全速！
     - 若是 100% 冷负载，`budget` 在几次试探后归零并**永久熔断（Circuit Break）**留在 `.slow_loop`，彻底避免在快慢路径之间反复横跳抖动（Deopt Thrashing）。

```graphviz
digraph TraceStitchingTopologies {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_bad {
    label="反例: .recover 指回 Fast Loop -> 无限回退死循环!";
    style="rounded,dashed"; color="#dc2626"; bgcolor="#fef2f2";
    B_fast [label="fast_hdr:\nspeculate -> guard cond .recover", fillcolor="#ffffff", color="#dc2626"];
    B_rec [label=".recover:\n变量已回滚至原点!\njmp fast_hdr", fillcolor="#fee2e2", color="#dc2626"];
    B_fast -> B_rec [label="guard false"];
    B_rec -> B_fast [label="死循环!\ni 未推进，下轮必再次失败", color="#dc2626", penwidth=2];
  }

  subgraph cluster_good {
    label="工业级拓扑: 4x 展开 Fast Loop + 慢路径重入桥与熔断器";
    style="rounded,dashed"; color="#16a34a"; bgcolor="#f0fdf4";
    G_fast [label="fast_loop (4x 展开特化):\nspeculate\nguard (i+3 < n) + 4x 热分支守卫\nacc += 68; i += 4;\ncommit -> jmp fast_loop", fillcolor="#ffffff", color="#16a34a"];
    G_rec [label=".recover:\nbudget -= 1", fillcolor="#fefce8", color="#ca8a04"];
    G_slow [label="slow_loop:\n跑完完整 1 轮原始逻辑\n(状态推进 i += 1)", fillcolor="#eff6ff", color="#2563eb"];
    G_chk [label="budget > 0 且\n本轮为热路径?", shape=diamond, fillcolor="#fefce8", color="#ca8a04"];
    G_exit [label="loop_exit:\nprint acc; ret;", fillcolor="#f1f5f9", color="#475569"];

    G_fast -> G_fast [label="成功 (分摊 4 倍开销!)"];
    G_fast -> G_rec [label="guard 失败\n(末尾余数或冷毛刺)"];
    G_rec -> G_slow;
    G_slow -> G_chk [label="继续循环"];
    G_slow -> G_exit [label="i >= n"];
    G_chk -> G_fast [label="是: 重入快路径!", color="#16a34a"];
    G_chk -> G_slow [label="否: 熔断止损留慢路径", color="#dc2626"];
  }
}
```

### 5.2 动手实验 5（C++17）：4x 展开 Trace + 重入桥与熔断器端到端实测

下面这份 C++17 程序（`05_end_to_end_trace_optimizer_stitcher.cpp`）对比了**全热路径**、**全冷路径（触发熔断）**与**中途出现 3 轮冷毛刺后自动重入 Fast Loop** 三种真实场景。不仅 100% 保证语义等价，而且在热路径与毛刺路径上均实现了 **~64% 的动态指令数削减**！

```cpp
// 文件名: 05_end_to_end_trace_optimizer_stitcher.cpp
// 编译: g++ -std=c++17 -O2 -Wall -Wextra 05_end_to_end_trace_optimizer_stitcher.cpp -o 05_end_to_end_trace_optimizer_stitcher
// 功能: C++17 端到端 Bril Trace Optimizer + 4x 循环展开 + Fast/Slow 重入桥与防抖熔断器 (Circuit Breaker)
//       对比三种输入负载 (全热路径 / 全冷路径 / 中途冷毛刺切换回热路径) 的输出等价性与动态指令削减比。

#include <cassert>
#include <iostream>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <variant>
#include <vector>

using Val = std::variant<int64_t, bool>;

enum class Op {
    LABEL, CONST_INT, CONST_BOOL, ID, ADD, SUB, MUL, LT, GT, EQ, NOT,
    JMP, BR, RET, PRINT, SPECULATE, GUARD, COMMIT,
    CHECK_SPIKE_MODE
};

struct Instr {
    Op op;
    std::string dest;
    std::vector<std::string> args;
    std::vector<std::string> labels;
    Val imm = int64_t(0);
};

struct RunStats {
    int64_t output = 0;
    int64_t dyn_instrs = 0;
    int64_t commits = 0;
    int64_t aborts = 0;
};

class StitchVM {
public:
    bool spike_window_enabled = false; // 启用时在 i in [500, 502] 期间 mode 临时变为 1

    RunStats run(const std::vector<Instr>& instrs, int64_t n, int64_t init_mode) {
        RunStats st;
        std::unordered_map<std::string, size_t> lbl_pc;
        for (size_t i = 0; i < instrs.size(); ++i) {
            if (instrs[i].op == Op::LABEL) lbl_pc[instrs[i].labels[0]] = i;
        }

        std::vector<std::unordered_map<std::string, Val>> env_stack(1);
        env_stack[0]["n"] = n;
        env_stack[0]["mode"] = init_mode;

        auto lookup = [&](const std::string& k) -> Val {
            for (auto it = env_stack.rbegin(); it != env_stack.rend(); ++it) {
                auto f = it->find(k);
                if (f != it->end()) return f->second;
            }
            throw std::runtime_error("Missing var: " + k);
        };
        auto assign = [&](const std::string& k, Val v) { env_stack.back()[k] = v; };

        size_t pc = 0;
        while (pc < instrs.size()) {
            const Instr& ins = instrs[pc];
            if (ins.op == Op::LABEL) { pc++; continue; }
            st.dyn_instrs++;

            switch (ins.op) {
                case Op::CONST_INT:
                case Op::CONST_BOOL:
                    assign(ins.dest, ins.imm); pc++; break;
                case Op::ID:
                    assign(ins.dest, lookup(ins.args[0])); pc++; break;
                case Op::ADD:
                    assign(ins.dest, std::get<int64_t>(lookup(ins.args[0])) + std::get<int64_t>(lookup(ins.args[1])));
                    pc++; break;
                case Op::SUB:
                    assign(ins.dest, std::get<int64_t>(lookup(ins.args[0])) - std::get<int64_t>(lookup(ins.args[1])));
                    pc++; break;
                case Op::MUL:
                    assign(ins.dest, std::get<int64_t>(lookup(ins.args[0])) * std::get<int64_t>(lookup(ins.args[1])));
                    pc++; break;
                case Op::LT:
                    assign(ins.dest, std::get<int64_t>(lookup(ins.args[0])) < std::get<int64_t>(lookup(ins.args[1])));
                    pc++; break;
                case Op::GT:
                    assign(ins.dest, std::get<int64_t>(lookup(ins.args[0])) > std::get<int64_t>(lookup(ins.args[1])));
                    pc++; break;
                case Op::EQ:
                    assign(ins.dest, lookup(ins.args[0]) == lookup(ins.args[1]));
                    pc++; break;
                case Op::NOT:
                    assign(ins.dest, !std::get<bool>(lookup(ins.args[0])));
                    pc++; break;
                case Op::CHECK_SPIKE_MODE: {
                    int64_t cur_i = std::get<int64_t>(lookup(ins.args[0]));
                    int64_t eff_mode = (spike_window_enabled && cur_i >= 500 && cur_i <= 502) ? 1 : init_mode;
                    assign(ins.dest, eff_mode);
                    pc++; break;
                }
                case Op::JMP:
                    pc = lbl_pc.at(ins.labels[0]); break;
                case Op::BR: {
                    bool c = std::get<bool>(lookup(ins.args[0]));
                    pc = lbl_pc.at(ins.labels[c ? 0 : 1]); break;
                }
                case Op::PRINT:
                    st.output = std::get<int64_t>(lookup(ins.args[0]));
                    pc++; break;
                case Op::RET:
                    return st;
                case Op::SPECULATE:
                    env_stack.emplace_back(); pc++; break;
                case Op::COMMIT: {
                    auto top = std::move(env_stack.back());
                    env_stack.pop_back();
                    for (const auto& kv : top) env_stack.back()[kv.first] = kv.second;
                    st.commits++;
                    pc++; break;
                }
                case Op::GUARD: {
                    if (std::get<bool>(lookup(ins.args[0]))) {
                        pc++;
                    } else {
                        env_stack.pop_back();
                        st.aborts++;
                        pc = lbl_pc.at(ins.labels[0]);
                    }
                    break;
                }
                default:
                    pc++;
            }
        }
        return st;
    }
};

std::vector<Instr> make_original_program() {
    return {
        {Op::CONST_INT, "acc", {}, {}, int64_t(0)},
        {Op::CONST_INT, "i", {}, {}, int64_t(0)},
        {Op::CONST_INT, "one", {}, {}, int64_t(1)},
        {Op::CONST_INT, "zero", {}, {}, int64_t(0)},
        {Op::LABEL, "", {}, {"loop_hdr"}, {}},
        {Op::LT, "c_loop", {"i", "n"}, {}, {}},
        {Op::BR, "", {"c_loop"}, {"loop_body", "loop_exit"}, {}},
        {Op::LABEL, "", {}, {"loop_body"}, {}},
        {Op::CHECK_SPIKE_MODE, "cur_mode", {"i"}, {}, {}},
        {Op::EQ, "is_hot1", {"cur_mode", "zero"}, {}, {}},
        {Op::BR, "", {"is_hot1"}, {"hot1", "cold_path"}, {}},
        {Op::LABEL, "", {}, {"hot1"}, {}},
        {Op::CONST_INT, "a", {}, {}, int64_t(3)},
        {Op::CONST_INT, "b", {}, {}, int64_t(4)},
        {Op::MUL, "k1", {"a", "b"}, {}, {}},          // 3 * 4 = 12
        {Op::CONST_INT, "c", {}, {}, int64_t(5)},
        {Op::ADD, "k2", {"k1", "c"}, {}, {}},         // 12 + 5 = 17
        {Op::EQ, "is_hot2", {"cur_mode", "zero"}, {}, {}},
        {Op::BR, "", {"is_hot2"}, {"hot2", "cold_path"}, {}},
        {Op::LABEL, "", {}, {"hot2"}, {}},
        {Op::ADD, "acc", {"acc", "k2"}, {}, {}},
        {Op::JMP, "", {}, {"loop_latch"}, {}},
        {Op::LABEL, "", {}, {"cold_path"}, {}},
        {Op::CONST_INT, "cold_val", {}, {}, int64_t(100)},
        {Op::ADD, "acc", {"acc", "cold_val"}, {}, {}},
        {Op::LABEL, "", {}, {"loop_latch"}, {}},
        {Op::ADD, "i", {"i", "one"}, {}, {}},
        {Op::JMP, "", {}, {"loop_hdr"}, {}},
        {Op::LABEL, "", {}, {"loop_exit"}, {}},
        {Op::PRINT, "", {"acc"}, {}, {}},
        {Op::RET, "", {}, {}, {}},
    };
}

std::vector<Instr> make_stitched_unrolled_program() {
    return {
        {Op::CONST_INT, "acc", {}, {}, int64_t(0)},
        {Op::CONST_INT, "i", {}, {}, int64_t(0)},
        {Op::CONST_INT, "one", {}, {}, int64_t(1)},
        {Op::CONST_INT, "four", {}, {}, int64_t(4)},
        {Op::CONST_INT, "zero", {}, {}, int64_t(0)},
        {Op::CONST_INT, "k68", {}, {}, int64_t(68)},     // 4 * 17 折叠常量!
        {Op::CONST_INT, "budget", {}, {}, int64_t(3)},   // 最多允许 3 次回退重入

        // === Fast Path: 4x 展开优化后的单一投机块 ===
        {Op::LABEL, "", {}, {"fast_loop"}, {}},
        {Op::SPECULATE, "", {}, {}, {}},
        {Op::ADD, "i3", {"i", "four"}, {}, {}},
        {Op::SUB, "i3m1", {"i3", "one"}, {}, {}},
        {Op::LT, "c_batch", {"i3m1", "n"}, {}, {}},
        {Op::GUARD, "", {"c_batch"}, {"recover"}, {}},

        {Op::CHECK_SPIKE_MODE, "m0", {"i"}, {}, {}},
        {Op::EQ, "g0", {"m0", "zero"}, {}, {}},
        {Op::GUARD, "", {"g0"}, {"recover"}, {}},

        {Op::ADD, "i1", {"i", "one"}, {}, {}},
        {Op::CHECK_SPIKE_MODE, "m1", {"i1"}, {}, {}},
        {Op::EQ, "g1", {"m1", "zero"}, {}, {}},
        {Op::GUARD, "", {"g1"}, {"recover"}, {}},

        {Op::ADD, "i2", {"i1", "one"}, {}, {}},
        {Op::CHECK_SPIKE_MODE, "m2", {"i2"}, {}, {}},
        {Op::EQ, "g2", {"m2", "zero"}, {}, {}},
        {Op::GUARD, "", {"g2"}, {"recover"}, {}},

        {Op::CHECK_SPIKE_MODE, "m3", {"i3m1"}, {}, {}},
        {Op::EQ, "g3", {"m3", "zero"}, {}, {}},
        {Op::GUARD, "", {"g3"}, {"recover"}, {}},

        {Op::ADD, "acc", {"acc", "k68"}, {}, {}},
        {Op::ADD, "i", {"i", "four"}, {}, {}},
        {Op::COMMIT, "", {}, {}, {}},
        {Op::JMP, "", {}, {"fast_loop"}, {}},

        // === Recover 桥梁 ===
        {Op::LABEL, "", {}, {"recover"}, {}},
        {Op::SUB, "budget", {"budget", "one"}, {}, {}},

        // === Slow Path: 原始安全循环 ===
        {Op::LABEL, "", {}, {"slow_loop"}, {}},
        {Op::LT, "c_loop", {"i", "n"}, {}, {}},
        {Op::BR, "", {"c_loop"}, {"slow_body", "loop_exit"}, {}},
        {Op::LABEL, "", {}, {"slow_body"}, {}},
        {Op::CHECK_SPIKE_MODE, "cur_mode", {"i"}, {}, {}},
        {Op::EQ, "is_hot", {"cur_mode", "zero"}, {}, {}},
        {Op::BR, "", {"is_hot"}, {"slow_hot", "slow_cold"}, {}},
        {Op::LABEL, "", {}, {"slow_hot"}, {}},
        {Op::CONST_INT, "a", {}, {}, int64_t(3)},
        {Op::CONST_INT, "b", {}, {}, int64_t(4)},
        {Op::MUL, "k1", {"a", "b"}, {}, {}},
        {Op::CONST_INT, "c", {}, {}, int64_t(5)},
        {Op::ADD, "k2", {"k1", "c"}, {}, {}},
        {Op::ADD, "acc", {"acc", "k2"}, {}, {}},
        {Op::JMP, "", {}, {"slow_latch"}, {}},
        {Op::LABEL, "", {}, {"slow_cold"}, {}},
        {Op::CONST_INT, "cold_val", {}, {}, int64_t(100)},
        {Op::ADD, "acc", {"acc", "cold_val"}, {}, {}},
        {Op::LABEL, "", {}, {"slow_latch"}, {}},
        {Op::ADD, "i", {"i", "one"}, {}, {}},
        {Op::GT, "has_budget", {"budget", "zero"}, {}, {}},
        {Op::BR, "", {"has_budget"}, {"try_reenter", "slow_loop"}, {}},
        {Op::LABEL, "", {}, {"try_reenter"}, {}},
        {Op::BR, "", {"is_hot"}, {"fast_loop", "slow_loop"}, {}},

        {Op::LABEL, "", {}, {"loop_exit"}, {}},
        {Op::PRINT, "", {"acc"}, {}, {}},
        {Op::RET, "", {}, {}, {}},
    };
}

int main() {
    auto orig = make_original_program();
    auto opt = make_stitched_unrolled_program();
    StitchVM vm;

    auto run_case = [&](const std::string& title, int64_t mode, bool spike) {
        vm.spike_window_enabled = spike;
        RunStats r_orig = vm.run(orig, 1000, mode);
        RunStats r_opt = vm.run(opt, 1000, mode);
        double pct = (1.0 - static_cast<double>(r_opt.dyn_instrs) / r_orig.dyn_instrs) * 100.0;
        std::cout << "=== " << title << " ===\n";
        std::cout << "  原程序: output=" << r_orig.output << ", dyn_instrs=" << r_orig.dyn_instrs << "\n";
        std::cout << "  优化后: output=" << r_opt.output << ", dyn_instrs=" << r_opt.dyn_instrs
                  << " (commits=" << r_opt.commits << ", aborts=" << r_opt.aborts
                  << ", 指令削减 " << pct << "%)\n";
        assert(r_orig.output == r_opt.output);
    };

    run_case("场景 A: 100% 热路径 (n=1000, mode=0)", 0, false);
    run_case("场景 B: 100% 冷路径 (n=1000, mode=1, 触发熔断止损)", 1, false);
    run_case("场景 C: 中途冷毛刺 (i=500..502 变冷后自动重入 Fast Loop!)", 0, true);
    std::cout << "\n[断言全部通过] 三种负载语义 100% 等价!\n";
    return 0;
}
```

实测编译与运行输出：

```text
=== 场景 A: 100% 热路径 (n=1000, mode=0) ===
  原程序: output=17000, dyn_instrs=16008
  优化后: output=17000, dyn_instrs=5767 (commits=250, aborts=1, 指令削减 63.9743%)
=== 场景 B: 100% 冷路径 (n=1000, mode=1, 触发熔断止损) ===
  原程序: output=100000, dyn_instrs=9008
  优化后: output=100000, dyn_instrs=11020 (commits=0, aborts=1, 指令削减 -22.3357%)
=== 场景 C: 中途冷毛刺 (i=500..502 变冷后自动重入 Fast Loop!) ===
  原程序: output=17249, dyn_instrs=15987
  优化后: output=17249, dyn_instrs=5802 (commits=249, aborts=2, 指令削减 63.708%)

[断言全部通过] 三种负载语义 100% 等价!
```

### 5.3 堆内存写（`store`）的软件事务语义：Eager Undo Log vs Lazy Write Buffer

如果 Trace 里真的包含了 Bril 内存扩展指令（`alloc`、`load`、`store`），原生的 `speculate`/`guard` **绝不会帮你回滚堆内存**。要赋予堆内存事务原子性，业界有两种经典设计：

| 机制流派 | 写入时机 | 读取开销 (`load`) | 提交开销 (`commit`) | 回滚开销 (`guard` 失败) | 别名写处理关键 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Eager Versioning (Undo Log)** | **立即写入真实堆**，写前先将旧值压入 Undo Log | **极低**（直接读堆） | **低**（直接丢弃日志） | **中等**（须严格按 **LIFO 逆序** 把旧值写回堆） | 同一地址连续改写多次时，FIFO 重放会把中间脏值覆盖成最终值，**必须 LIFO**！ |
| **Lazy Versioning (Write Buffer)** | **暂存局部写缓冲**，绝不碰真实堆 | **较高**（须先查缓冲再查堆，即 **Load Forwarding**） | **中等**（把缓冲逐条刷入真实堆） | **极低 $O(1)$**（直接丢弃写缓冲） | 若 `store p, 200` 后紧接着 `load q`（运行时 `p == q` 别名），必须靠缓冲转发才能读到 200！ |

```graphviz
digraph HeapSTMComparison {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="monospace", fontsize=10];

  subgraph cluster_undo {
    label="方案 1: Eager Undo Log (写前备旧, LIFO 逆序回滚)";
    style="rounded,dashed"; color="#ca8a04"; bgcolor="#fefce8";
    U1 [label="store(p, 200):\nlog.push(p, 100)\nheap[p] = 200", fillcolor="#ffffff", color="#ca8a04"];
    U2 [label="store(q, 300) [q==p]:\nlog.push(q, 200)\nheap[q] = 300", fillcolor="#ffffff", color="#ca8a04"];
    U3 [label="Abort 逆序重放:\n1) heap[q] = 200\n2) heap[p] = 100 (精准还原!)", fillcolor="#f0fdf4", color="#16a34a"];
    U1 -> U2 -> U3;
  }

  subgraph cluster_wb {
    label="方案 2: Lazy Write Buffer (缓冲暂存 + Load Forwarding)";
    style="rounded,dashed"; color="#2563eb"; bgcolor="#eff6ff";
    W1 [label="store(p, 200):\nbuf[p] = 200\n(heap[p] 仍是 100)", fillcolor="#ffffff", color="#2563eb"];
    W2 [label="store(q, 300) [q==p]:\nbuf[q] = 300\nload(p) -> 命中 buf 返回 300!", fillcolor="#ffffff", color="#2563eb"];
    W3 [label="Abort: buf.clear()\n(O(1) 丢弃! 堆毫发无损)", fillcolor="#f0fdf4", color="#16a34a"];
    W1 -> W2 -> W3;
  }
}
```

### 5.4 动手实验 6（C++17）：堆内存别名与 Undo Log / Write Buffer 完整实现

运行下面的 `06_stm_undo_and_write_buffer.cpp`，直观验证“无保护脏堆内存泄漏”以及 Undo Log（LIFO）与 Write Buffer（支持别名转发 + 嵌套提交）的正确性：

```cpp
// 文件名: 06_stm_undo_and_write_buffer.cpp
// 编译: g++ -std=c++17 -O2 -Wall -Wextra 06_stm_undo_and_write_buffer.cpp -o 06_stm_undo_and_write_buffer
// 功能: 对比 Bril 堆内存扩展在 speculate 下的三种机制:
//   1. 无事务保护: guard 失败后局部变量回滚，但堆内存残留脏写！
//   2. Eager Undo Log (撤销日志): 支持别名写回与 LIFO 逆序回滚
//   3. Lazy Write Buffer (写缓冲): 支持投机期内 Load-Store 别名转发，commit 时才落盘到真堆

#include <iostream>
#include <stack>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

class HeapSpecEngine {
public:
    enum class STMMode { NONE, UNDO_LOG, WRITE_BUFFER };

    std::unordered_map<int64_t, int64_t> heap;
    int64_t next_addr = 0x1000;
    STMMode mode;

    std::vector<std::unordered_map<std::string, int64_t>> env_stack;
    std::vector<std::vector<std::pair<int64_t, int64_t>>> undo_layers;
    std::vector<std::unordered_map<int64_t, int64_t>> write_buffers;

    explicit HeapSpecEngine(STMMode m) : mode(m) {
        env_stack.emplace_back();
    }

    int64_t get_var(const std::string& name) const {
        for (auto it = env_stack.rbegin(); it != env_stack.rend(); ++it) {
            auto f = it->find(name);
            if (f != it->end()) return f->second;
        }
        return 0;
    }

    void set_var(const std::string& name, int64_t val) {
        env_stack.back()[name] = val;
    }

    int64_t alloc(int64_t init_val) {
        int64_t addr = next_addr;
        next_addr += 8;
        heap[addr] = init_val;
        return addr;
    }

    void begin_speculate() {
        env_stack.emplace_back();
        if (mode == STMMode::UNDO_LOG) undo_layers.emplace_back();
        if (mode == STMMode::WRITE_BUFFER) write_buffers.emplace_back();
    }

    int64_t load(int64_t addr) const {
        if (mode == STMMode::WRITE_BUFFER) {
            // Write-Buffer Load Forwarding: 从内层到外层查找是否有未提交的缓冲写
            for (auto it = write_buffers.rbegin(); it != write_buffers.rend(); ++it) {
                auto f = it->find(addr);
                if (f != it->end()) return f->second;
            }
        }
        auto f = heap.find(addr);
        return f != heap.end() ? f->second : 0;
    }

    void store(int64_t addr, int64_t new_val) {
        if (mode == STMMode::NONE || env_stack.size() <= 1) {
            heap[addr] = new_val;
            return;
        }
        if (mode == STMMode::UNDO_LOG) {
            undo_layers.back().emplace_back(addr, heap[addr]);
            heap[addr] = new_val;
        } else if (mode == STMMode::WRITE_BUFFER) {
            write_buffers.back()[addr] = new_val;
        }
    }

    bool guard(bool cond) {
        if (cond) return true;
        env_stack.pop_back();
        if (mode == STMMode::UNDO_LOG) {
            // 必须按逆序 (LIFO) 重放撤销日志，以保证同一地址多次写入最终还原为最初快照！
            const auto& logs = undo_layers.back();
            for (auto it = logs.rbegin(); it != logs.rend(); ++it) {
                heap[it->first] = it->second;
            }
            undo_layers.pop_back();
        } else if (mode == STMMode::WRITE_BUFFER) {
            write_buffers.pop_back();
        }
        return false;
    }

    void commit() {
        auto top_env = std::move(env_stack.back());
        env_stack.pop_back();
        for (const auto& kv : top_env) env_stack.back()[kv.first] = kv.second;

        if (mode == STMMode::UNDO_LOG) {
            auto logs = std::move(undo_layers.back());
            undo_layers.pop_back();
            if (!undo_layers.empty()) {
                undo_layers.back().insert(undo_layers.back().end(), logs.begin(), logs.end());
            }
        } else if (mode == STMMode::WRITE_BUFFER) {
            auto buf = std::move(write_buffers.back());
            write_buffers.pop_back();
            if (!write_buffers.empty()) {
                for (const auto& kv : buf) write_buffers.back()[kv.first] = kv.second;
            } else {
                for (const auto& kv : buf) heap[kv.first] = kv.second;
            }
        }
    }
};

void run_scenario(const std::string& label, HeapSpecEngine::STMMode mode, bool guard_ok) {
    HeapSpecEngine vm(mode);
    int64_t p = vm.alloc(100);
    int64_t q = p; // 故意构造指针别名 (p == q)!
    vm.set_var("x", 5);

    vm.begin_speculate();
    vm.set_var("x", 999);
    vm.store(p, 200);
    vm.store(q, 300);                   // 别名写 *q = 300
    int64_t in_spec_read = vm.load(p);  // 投机区内读取 *p (应看到最新 300!)

    bool passed = vm.guard(guard_ok);
    if (passed) vm.commit();

    std::cout << label << " (guard=" << (guard_ok ? "true" : "false") << "):\n"
              << "  投机期内读 *p = " << in_spec_read
              << " | 结束后 x = " << vm.get_var("x")
              << " | 结束后真实堆 *p = " << vm.load(p) << "\n";
}

int main() {
    std::cout << "初始状态: x = 5, *p = 100 (且 q 与 p 别名指向同一地址)\n\n";
    run_scenario("1) 无事务保护 [反例]", HeapSpecEngine::STMMode::NONE, false);
    run_scenario("2) Eager Undo Log (LIFO 逆序回滚)", HeapSpecEngine::STMMode::UNDO_LOG, false);
    run_scenario("3) Lazy Write Buffer (支持 Load Forwarding)", HeapSpecEngine::STMMode::WRITE_BUFFER, false);
    run_scenario("4) Lazy Write Buffer 正常 Commit 验证", HeapSpecEngine::STMMode::WRITE_BUFFER, true);
    return 0;
}
```

实测编译与运行输出：

```text
初始状态: x = 5, *p = 100 (且 q 与 p 别名指向同一地址)

1) 无事务保护 [反例] (guard=false):
  投机期内读 *p = 300 | 结束后 x = 5 | 结束后真实堆 *p = 300
2) Eager Undo Log (LIFO 逆序回滚) (guard=false):
  投机期内读 *p = 300 | 结束后 x = 5 | 结束后真实堆 *p = 100
3) Lazy Write Buffer (支持 Load Forwarding) (guard=false):
  投机期内读 *p = 300 | 结束后 x = 5 | 结束后真实堆 *p = 100
4) Lazy Write Buffer 正常 Commit 验证 (guard=true):
  投机期内读 *p = 300 | 结束后 x = 999 | 结束后真实堆 *p = 300
```

---

## 六、工业前沿视野：从 Bril `guard` 到 LLVM `experimental.guard` 与现代 JIT

不要以为 `speculate` 和 `guard` 只是教学玩具——现代顶级工业编译器已经把几乎一模一样的原语直接搬进了生产 IR 里！

### 6.1 LLVM IR 中的 `llvm.experimental.guard` 与 Deoptimize Bundles

在基于 LLVM 构建的 JIT 编译器（如 Azul **Falcon** JVM JIT、部分 Graal / WebAssembly 运行时）中，LLVM 官方引入了 **`@llvm.experimental.guard(i1 %cond, ...)`** 与 **`[ "deopt"(...) ]` 操作数捆绑包（Operand Bundles）**：
- 在优化阶段（如 GVN、LICM、InstCombine），LLVM 像优化普通控制流一样对待 `guard`——知道 `guard` 之后 `%cond` 必为 `true`，从而自动消除冗余边界检查与冗余类型检查；
- 当进入后端机器码降级（`LowerGuardIntrinsicPass`）时，LLVM 才把 `guard` 真正拆开为“条件跳转 + 跳向 Deoptimize Stub（携带存活寄存器快照重建原解释器栈帧）”。
这和我们在 Bril 里**先用直线 `guard` 放开优化、最后再 Stitch 回 `.recover`** 的两段式工程思想完全一致！

### 6.2 跨系统横向大比武

| 系统 / 引擎 | 触发机制 | 核心 IR 形态 | 投机 / Guard 机制 | 侧出口与回滚机制 |
| :--- | :--- | :--- | :--- | :--- |
| **Bril AOT Tracer (CS6120)** | 解释器插桩 + 离线剖析 | Bril JSON + `speculate`/`guard`/`commit` | 显式变量栈隔离 + `.recover` | `guard` 失败弹出 Shadow Map 并退回 `.slow_loop` |
| **HP Dynamo (PA-RISC)** | 回边计数 + **NET** 算法 | 二进制指令片段（Fragments） | 分支改写为条件退出口 | 退回 Fragment Cache 查找或解释执行 |
| **TraceMonkey (JS)** | 回边热点计数 | Nanojit LIR（Trace Tree） | 类型与形状 Guard | Side Exit 变热后嫁接二级分支轨迹形成树 |
| **LuaJIT** | 回边计数 + 字节码录制 | 线性 SSA Trace IR (极其紧凑) | 强类型/范围 Guard + 分配下沉 | **Snapshots** 元数据精确还原 Lua 栈帧 |
| **PyPy (Meta-Tracing)** | 追踪解释器主循环 | RPython Trace IR | 追踪用户解释器的分派分支 | 构造虚拟栈帧并退回 RPython 解释器 |
| **LLVM + Falcon JIT** | JVM 热点方法编译 | LLVM IR (Method + Region) | `llvm.experimental.guard` | Deopt Operand Bundles 重建 JVM 帧 |

---

## 七、实操自查清单、十道高阶思考题与术语对照表

### 7.1 六大 C++17 独立实验源码索引

| 实验编号 | 核心主题 | 编译命令 |
| :--- | :--- | :--- |
| `01_hw_speculation_rob_sim.cpp` | 乱序 CPU `RAT + ROB` 投机执行与 Squash 回滚模拟 | `g++ -std=c++17 -O2 -Wall -Wextra 01_hw_speculation_rob_sim.cpp -o exp1 && ./exp1` |
| `02_bril_speculative_vm_and_tracer.cpp` | Bril 环境栈、`evalInstr` 录制、`test.bril` 与 `print` 泄漏 | `g++ -std=c++17 -O2 -Wall -Wextra 02_bril_speculative_vm_and_tracer.cpp -o exp2 && ./exp2` |
| `03_net_profiler_and_trace_recorder.cpp` | Dynamo NET 回边剖析、跨过程 Trace 内联与变量隔离 | `g++ -std=c++17 -O2 -Wall -Wextra 03_net_profiler_and_trace_recorder.cpp -o exp3 && ./exp3` |
| `04_trace_ssa_lvn_guard_opt.cpp` | 零 Phi 线性 SSA、代数化简、区间蕴含 Guard 消除与 DCE | `g++ -std=c++17 -O2 -Wall -Wextra 04_trace_ssa_lvn_guard_opt.cpp -o exp4 && ./exp4` |
| `05_end_to_end_trace_optimizer_stitcher.cpp` | 4x 展开 Trace 缝合、慢路径重入桥与熔断防抖三场景验证 | `g++ -std=c++17 -O2 -Wall -Wextra 05_end_to_end_trace_optimizer_stitcher.cpp -o exp5 && ./exp5` |
| `06_stm_undo_and_write_buffer.cpp` | 堆内存别名、`Eager Undo Log (LIFO)` 与 `Lazy Write Buffer` | `g++ -std=c++17 -O2 -Wall -Wextra 06_stm_undo_and_write_buffer.cpp -o exp6 && ./exp6` |

### 7.2 十道高阶思考题（附深度解析）

1. **为什么硬件 CPU 的分支误预测冲刷（Pipeline Squash）和 Bril 的 `guard` 失败回滚都会留下“不可回滚的盲区”？**
   > **解析**：两者都只隔离并撤销了核心局部状态（CPU 撤销 ROB/RAT 寄存器；Bril 撤销 `envStack` 局部变量）。一旦操作越过了隔离边界——在 CPU 上是 L1 Cache 缓存行替换留下了计时侧信道（Spectre）；在 Bril 上是 `print` 写出 `stdout` 或 `store` 改写了全局堆内存——事后销毁草稿区无法抹除既成事实。

2. **Itanium IA-64 的 `ld.s` / `chk.s` 指令对与 Bril 的 `speculate` / `guard` 有什么异同？**
   > **解析**：思想同源——两者都允许编译器把操作大胆提前并由一条“轻量级检查指令（`chk.s` / `guard`）”在出错时跳转到修复块。区别在于：IA-64 `ld.s` 仅靠 1-bit `NaT` 标记位传递延迟异常、不回滚其他通用寄存器状态，恢复块需要专门重新计算；而 Bril `speculate` 提供了完整的多变量草稿沙盒与自动 $O(1)$ 回滚。

3. **在 `brili.ts` 中插桩导出指令流时，为什么要用 `console.error` 而不是 `console.log`？配合 `tsc --watch` 时又要注意什么？**
   > **解析**：`console.log` 写向 `stdout`，会与 Bril 程序的 `print` 输出混在一起，破坏自动化测试校验；应写向 `stderr` 或由环境变量控制的独立文件。`tsc --watch` 会将修改实时编入项目目录下的 `dist/brili.js`，测试时须显式运行 `node dist/brili.js` 而非系统全局旧版 `brili`。

4. **把动态条件分支 `br cond .then .else` 转化为直线 Guard 时，如果 Trace 走的是 `.else` 分支，该如何改写？**
   > **解析**：`guard` 仅在条件为 `false` 时失败回滚。走 `.else` 说明当时 `cond == false`，因此必须先生成 `neg: bool = not cond;`，再生成 `guard neg .recover;`。

5. **为什么说“跨过程 Trace 内联”天然不需要传统静态编译器的调用图与克隆框架，但必须做变量作用域重命名？**
   > **解析**：动态录制时解释器本就逐条走进了被调函数体，记录出的指令流天然就是跨函数展平的。但由于不同 Bril 函数允许存在同名局部变量（如都叫 `x`、`tmp`），若直接拼接会导致覆盖污染，因此必须为每次动态 `call` 分配唯一前缀（如 `__inl1_x`）并将传参/`ret` 转为 `id` 拷贝。

6. **为什么直线 Trace 转 SSA 不需要支配边界与 $\phi$ 节点？转完 SSA 之后为什么还要在 `commit` 前补 `id` 写回？**
   > **解析**：$\phi$ 节点只存在于多个前驱控制流边汇合的 Join Point；Trace 是单入口直线代码，完全没有汇合点，只需维护每个变量的最新版本计数器即可线性重命名。但由于外部慢路径与循环后续指令仍按原变量名（如 `acc`、`i`）读取状态，必须在 `commit` 之前插入 `acc = id acc_s2;` 把活跃输出变量对齐写回原名。

7. **如何证明“已知 `guard (x > 10)` 通过后，后续 `guard (x > 0)` 可以安全删除”，而 `div z = a / b` 却不能随意提前到 `guard (b != 0)` 之前？**
   > **解析**：前者是**逻辑蕴含单调性**：在直线无副作用修改 `x` 的前提下，$x > 10 \implies x > 0$ 永真，第二道 `guard` 不可能失败；后者涉及**陷阱异常安全（Exception Safety）**：如果 `b == 0`，提前执行 `div` 会先触发硬件/虚拟机除零错误，改变了程序在原路径上的异常行为。

8. **为什么循环 Trace Stitching 中，`.recover` 绝对不能直接跳回带 `speculate` 的 `.fast_loop` 头部？加了“慢路径重入桥”之后为什么又需要熔断预算 `budget`？**
   > **解析**：`guard` 失败后，本轮对循环计数器 `i` 的修改已被回滚到原点；若直接跳回 `fast_loop`，状态毫无前进，必定再次触发同一 `guard` 失败造成**无限回退死循环**。引入慢路径跑完 1 轮确保状态前进后，若遇 100% 冷负载，反复“进快路径 $\to$ 失败 $\to$ 走一轮慢路径 $\to$ 又进快路径”会产生严重的**去优化抖动（Thrashing）**，因此必须靠 `budget` 熔断止损。

9. **为什么在 Bril Memory 扩展下，Eager Undo Log 恢复堆内存时必须采用 LIFO（后进先出）逆序重放，而不能 FIFO 正序重放？**
   > **解析**：假设投机区内先执行 `store p, 200`（旧值 100 入日志），又通过别名指针执行 `store q, 300`（`q == p`，旧值 200 入日志）。如果按 FIFO 正序重放，先写回 100、后写回 200，最终堆里会错误残留下中间态 `200`！唯有严格按 LIFO 逆序，先恢复 `200` 再恢复 `100`，才能精准回到进入投机前的快照值。

10. **在 Lazy Write Buffer 模式下，如果投机区内执行 `store p, 300`，随后立即执行 `v = load q`（编译期不知道 `p` 和 `q` 是否相等，但运行时 `p == q`），如何保证 `load q` 读到 `300` 而不是真实堆里的旧值 `100`？**
    > **解析**：必须在 `load` 实现中加入 **Write-Buffer Load Forwarding（写缓冲转发）**：先用运行时实际地址查当前及外层 Write Buffer，命中则直接返回缓冲里的最新值 `300`，未命中再去查真实堆。若在静态编译期想彻底消除运行期查缓冲开销，也可以反过来插入别名守卫 `guard (p != q) .recover;`！

---

### 7.3 关键术语英汉对照表 & 经典参考资料

| 英文术语 | 中文译名 |
| :--- | :--- |
| Speculative Execution Extension | 投机执行扩展（`speculate` / `guard` / `commit`） |
| Reorder Buffer (ROB) / Register Alias Table (RAT) | 重排序缓冲区 / 寄存器重命名别名表 |
| Pipeline Flush / Squash | 流水线冲刷 / 作废清空 |
| Transient Execution Side-Channel | 瞬态执行侧信道（如 Spectre 幽灵漏洞） |
| Hardware Transactional Memory (HTM / TSX) | 硬件事务内存 |
| Compiler-Directed Speculation (`ld.s` / `chk.s`) | 编译器导引硬件投机（安腾 IA-64 架构） |
| Architectural State vs Shadow State | 架构状态 vs 影子草稿状态 |
| Next Executing Tail (NET) | 下一条执行尾部算法（HP Dynamo） |
| Trace Tree / Secondary Trace | 轨迹树 / 侧出口二次轨迹（TraceMonkey） |
| Superblock vs Hyperblock | 超块（直线多出口） vs 超基本块（谓词合并） |
| Implied Guard Elimination | 蕴含守卫消除 |
| Deoptimization Thrashing & Circuit Breaker | 去优化风暴抖动与熔断器 |
| Eager Undo Log vs Lazy Write Buffer | 急切撤销日志 vs 延迟写缓冲（Load Forwarding） |

**经典论文与官方文档**：
1. Cornell CS6120: [Lesson 12 — Dynamic Compilers & Tracing via Speculation](https://www.cs.cornell.edu/courses/cs6120/2020fa/lesson/12/)
2. Bril 官方规范：[Speculative Execution Extension (`speculate`, `commit`, `guard`)](https://capra.cs.cornell.edu/bril/lang/spec.html)
3. Bala, Duesterwald & Banerjia (PLDI 2000): *Dynamo: A Transparent Dynamic Optimization System*（NET 算法奠基之作）
4. Gal et al. (PLDI 2009): *Trace-Based Just-in-Time Type Specialization for Dynamic Languages*（Mozilla TraceMonkey 与 Trace Tree）
5. LLVM Language Reference: [`llvm.experimental.guard` Intrinsic & Deoptimization Operand Bundles](https://llvm.org/docs/LangRef.html#llvm-experimental-guard-intrinsic)
