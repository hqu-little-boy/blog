---
author: hqu-little-boy
pubDatetime: 2026-12-02T02:01:00Z
title: 基于投机执行的 Trace 优化器完全指南：从 Bril Speculative Execution 扩展、解释器轨迹录制到直线 Trace 优化与 CFG 缝合实战
featured: false
draft: false
tags:
  - 编译原理
  - 编译器优化
  - Bril
  - 投机执行
  - Trace优化
  - JIT
  - Python
  - 教程
description: 面向初学者与编译器学习者的 Trace-Based Optimizer（基于轨迹的投机优化器）全景实战教程（以 Cornell CS6120 Tracing via Speculation 为核心并全面拓展硬件投机、解释器插桩、Trace 选择/优化/缝合与事务内存原理）。从“为什么用 AOT 投机变换就能体验 Tracing JIT 的魔力”出发，系统解析 Bril IR 工具链、Speculative Execution 扩展三条核心指令（speculate / guard / commit）的语义、环境栈隔离模型、嵌套投机、不可回滚副作用与堆内存陷阱；手把手解剖 brili.ts 的 evalInstr 插桩与 tsc --watch 调试流；深入展开 NET/回边热点录制、Branch-to-Guard 分支倒置、Trace 内联、超块（Superblock）上的常量折叠/LVN/冗余 Guard 消除/DCE，以及 Trace Stitching 中最致命的“无限回退死循环”陷阱与 Undo Log 事务回滚方案。每个首次出现的专业术语均附零门槛通俗解释，配备 10 张 Graphviz 与 Mermaid 可视化图表、4 个实机验证的可运行 Python 实验与真实输出，以及 8 道高阶思考题。
---

> **导读**：在上一篇[《动态编译器（Dynamic Compilers & JIT）完全指南》](/posts/dynamic-compilers-jit-method-tracing-osr-deoptimization-complete-tutorial/)中，我们看到**追踪即时编译器（Tracing JIT）**如何像“边飞边换引擎”一样，在运行时把最常走的热路径录制成直线代码并配合 **Guard（守卫）** 与 **去优化（Deoptimization）** 实现惊人的加速。
>
> 但从零搭建一个工业级 Tracing JIT 的工程门槛极高——你要写运行时 Profiling 计数器、动态汇编代码生成器、OSR 栈上替换以及复杂的栈帧重构器。那么，有没有一种方法能**把复杂庞大的 JIT 运行时基础设施剥离掉，只用标准静态编译器（AOT）的 IR 改写，就让你亲手触摸到 Tracing 优化的真正灵魂**？
>
> 答案正是康奈尔大学 **Cornell CS6120 (Advanced Compilers)** 的经典设计——为教学中间表示 **Bril** 引入 **Speculative Execution Extension（投机执行扩展）**（`speculate`、`guard`、`commit` 三条指令），并在参考解释器 `brili.ts` 中插桩录制执行轨迹（Trace），最终实现一个**AOT（提前编译）模式的 Trace-Based Optimizer（基于轨迹的优化器）**！
>
> 本文将完整涵盖该课程视频的全部核心内容，并全面拓展初学者必须掌握的底层关联知识：**硬件 CPU 投机执行（ROB/RAT）与软件投机的同构性 -> Bril 工具链与投机状态机 -> `brili.ts` `evalInstr` 插桩与 Trace 录制策略 -> 直线超块（Superblock）优化流水线 -> Trace Stitching 缝合与防死循环拓扑 -> 堆内存非事务泄漏与 STM Undo Log 修复**。正文对每一个首次出现的专业术语均提供零门槛通俗解释，配备 **10 张 Graphviz 与 Mermaid 可视化图表**（支持缩放、拖拽、全屏与查看源码），穿插 **4 个在实机 Python 3.12 上验证通过的完整实验源码与真实输出**，文末附带 **8 道思考题与术语对照表**。

---

## 目录（Table of contents）

---

## 零、初学者前置核心名词速查表

如果你刚开始接触编译器优化或动态执行，不妨先花 2 分钟浏览这张“术语地图”。**正文里每一个术语第一次正式出场时，我们还会结合代码、比喻和图表展开细讲**：

| 术语 / 缩写 | 英文全称 | 零门槛通俗解释 |
| :--- | :--- | :--- |
| **Bril** | Big Red Intermediate Language | 康奈尔大学 CS6120 课程专为编译器教学设计的极简中间表示语言（得名于康奈尔“大红熊”校色），同时提供人类可读文本格式与机器友好的 JSON 格式。 |
| **IR** | Intermediate Representation | **中间表示**：编译器内部在“源代码”和“最终机器码”之间搭的桥梁，结构规整，专门用来做各种分析与代码优化。 |
| **AOT** | Ahead-of-Time Compilation | **提前编译 / 静态编译**：程序还没运行之前，就一次性把代码全部翻译优化完毕（例如 `gcc`、`clang`）。 |
| **JIT** | Just-in-Time Compilation | **即时编译 / 动态编译**：程序正在运行的过程中，挑出跑得最多的热点代码当场编译优化，边跑边改。 |
| **Trace（轨迹）** | Execution Trace | 程序在实际运行过程中**真实走过的一串连续指令序列**——没有未执行的死分支，就像一条被手电筒照亮的单行小路。 |
| **投机执行** | Speculative Execution | “先大胆按最常见的情况假设并提前算起来，同时留好后悔药；万一假设猜错了，立刻撤销修改、退回保险路径重算”。 |
| **Speculate** | 投机开始指令 | Bril 投机扩展指令：告诉虚拟机“从现在开始进入模拟沙盒模式，之后改的变量都只是草稿，先别真正覆盖真实世界”。 |
| **Commit** | 投机提交指令 | Bril 投机扩展指令：表示“刚才的假设全部安全过关，把草稿箱里修改的变量正式提交覆盖到真实世界”。 |
| **Guard（守卫）** | Guard Instruction | 插在投机代码里的“安检哨兵”：检查某个布尔条件是否为真。为真则放行；为假则**立刻中止投机、撤销草稿箱修改，并跳转到恢复标签**。 |
| **Rollback（回滚）** | State Rollback / Abort | 当 Guard 检查失败时，自动丢弃进入 `speculate` 以来对局部变量的全部临时改动，让程序状态瞬间回到起点。 |
| **Side Effect** | 副作用 | 指那些“一旦发生就收不回来”的操作，最典型的是往控制台打印输出（`print`）、发网络请求或修改全局堆内存（`store`）。 |
| **基本块 vs 超级块** | Basic Block vs Superblock | **基本块**是“单入口、单出口”的直线代码；**超级块（Trace）**是“单入口、多出口（通过 Guard 退出）”的更长直线代码，优化空间远大于基本块。 |
| **Trace Stitching** | 轨迹缝合 | 把优化好的直线 Trace 重新“贴”回原程序控制流图（CFG）的过程，既要让热路径飞起来，又要保证冷路径能安全兜底。 |
| **LVN / CSE / DCE** | Local Value Numbering / CSE / DCE | 三大经典局部优化：**LVN/CSE** 负责发现并复用算过的相同表达式；**DCE** 负责删掉永远用不到的废代码（详见[《局部优化指南》](/posts/local-optimization-dce-and-lvn-complete-tutorial/)）。 |
| **Undo Log** | 撤销日志 | 事务系统中的“后悔药账本”：修改某块内存前先记下它的旧值，万一事务失败回滚，按账本把旧值写回去。 |

先通过一张全景图把握整篇文章的知识脉络：

```mermaid
flowchart TD
    Root["基于投机执行的 Bril Trace 优化器全景体系"] --> S1["一、设计哲学与底层同源<br/>AOT vs PGO vs JIT | 为何用 AOT 探索 Tracing | CPU ROB/RAT 硬件投机类比"]
    S1 --> S2["二、Bril 与投机执行扩展<br/>Bril 工具链与 JSON IR | speculate/guard/commit 语义<br/>test.bril 实操 | 环境栈 | 副作用/嵌套/堆内存三大陷阱"]
    S2 --> S3["三、解释器插桩与 Trace 录制<br/>brili.ts evalInstr 架构 | tsc --watch | stdout 污染避坑<br/>热点与回边触发 | Branch-to-Guard 倒置 | Trace 内联"]
    S3 --> S4["四、直线 Trace 优化流水线<br/>基本块 vs 超级块 | 常量折叠与 LVN | 冗余 Guard 消除<br/>DCE 与副作用屏障 (Side-Effect Barrier)"]
    S4 --> S5["五、Trace Stitching 缝合实战<br/>Fast/Slow 拓扑 | 无限回退死循环陷阱 | 活跃变量一致性<br/>堆内存 STM Undo Log 修复 | 端到端动态指令削减验证"]
    S5 --> S6["六、工业界对比与进阶扩展<br/>Bril AOT Tracer vs LuaJIT/PyPy/TraceMonkey | 8 道高阶思考题"]

    style Root fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style S1 fill:#fefce8,stroke:#ca8a04
    style S2 fill:#f0fdf4,stroke:#16a34a
    style S3 fill:#fef2f2,stroke:#dc2626
    style S4 fill:#f3e8ff,stroke:#9333ea
    style S5 fill:#fff7ed,stroke:#ea580c
    style S6 fill:#ecfeff,stroke:#0891b2
```

---

## 一、设计哲学与底层同源：为什么用“静态投机”来学习 Tracing 编译器？

### 1.1 静态编译器（AOT）的困境与 Tracing JIT 的魔法

传统的 **AOT（Ahead-of-Time，提前编译）编译器**（如 `gcc`、`clang`）有一个核心信条：**保守正确（Conservative Soundness）**。只要程序里存在哪怕一条极少走到的异常分支 `if (rare_error)`，编译器就必须假设它随时可能发生，从而在控制流汇合点（Control-Flow Join / $\phi$ 节点）丢失大量常量与类型信息，不敢大胆做跨分支化简。

而在现实世界里，程序执行极度遵循**二八定律甚至一九定律**：99% 的 CPU 时间都消耗在 1% 的热循环路径上。**Tracing JIT（追踪式即时编译器）**的思路极为大胆：
1. 我不管源代码里写了多少错综复杂的 `if/else` 分支和函数调用；
2. 我只观察程序**实际跑起来时走过的一条具体直线路径（Trace）**；
3. 我在沿途的每个岔路口贴上一张“假设校验条（**Guard**）”，保证“只要程序依然走这条老路，我就把整条 Trace 当成一段**没有任何分支的直线代码**疯狂优化”；
4. 一旦某天输入变了、某个 Guard 校验失败，就立刻**撤销（Rollback / Deoptimize）**并退回到原本未优化的慢路径安全执行。

### 1.2 为什么在 Bril 中用“AOT + 投机指令”实现，而不直接写完整 JIT？

正如课程主讲人 **Adrian Sampson** 在课上反复强调的：构建一个真实的生产级 Tracing JIT（例如 LuaJIT 或 Mozilla TraceMonkey），你需要同时维护解释器、热点计数器、汇编代码发射器（Codegen）、`W^X` 可执行内存页管理、以及最令人头疼的 **OSR 栈帧重构（On-Stack Replacement）**。庞大的工程脚手架往往会掩盖“Tracing 优化”本身的核心思想。

于是，CS6120 采取了一种非常优雅的**分治抽象**：
- **先跑后改（AOT Transformation）**：把“运行时动态生成机器码”替换为“先通过解释器采集 Trace -> 离线分析优化 Trace -> 生成带 `speculate`/`guard`/`commit` 指令的新 Bril IR 程序 -> 再交给普通解释器运行”。
- **虚拟化的撤退机制**：用 Bril 新增的三条指令（`speculate`、`guard`、`commit`）来模拟真实 JIT 中“进入编译快路径 -> 守卫检查 -> 失败去优化回退解释器”的完整语义！

下面这张 Graphviz 图清晰展示了四种编译优化范式在**实现复杂度**与**投机能力**上的位置差异：

```graphviz
digraph ParadigmSpectrum {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  AOT [label="传统静态 AOT\n(GCC/Clang -O3)\n\n• 不依赖运行输入\n• 必须保守兼顾所有分支\n• 无运行时回滚机制", fillcolor="#f1f5f9", color="#475569"];
  PGO [label="离线剖析引导 PGO\n(Profile-Guided Opt)\n\n• 采集分支概率/热点\n• 指导内联与代码块布局\n• 依然无法消除冷分支语义约束", fillcolor="#fefce8", color="#ca8a04"];
  BrilTrace [label="Bril AOT Trace 优化器\n(本文核心架构)\n\n• 解释器采集直线 Trace\n• AOT 改写并插入 speculate/guard/commit\n• 无需动态汇编器与栈帧重构\n• 完整体验 Tracing 优化精髓", fillcolor="#f0fdf4", color="#16a34a", penwidth=2];
  FullJIT [label="工业级 Tracing JIT\n(LuaJIT / PyPy)\n\n• 运行时边跑边录边编译\n• 直接发射 x86/ARM64 机器码\n• 需维护 W^X、ICache 与 Deopt 栈帧", fillcolor="#eff6ff", color="#2563eb"];

  AOT -> PGO [label="引入运行 Profile"];
  PGO -> BrilTrace [label="引入 Guard 与投机回滚"];
  BrilTrace -> FullJIT [label="下沉到运行时 + 原生机器码生成"];
}
```

### 1.3 扩展视野：CPU 硬件里的投机执行 vs Bril 软件投机扩展

课程视频一开篇就指出：**Bril 的 Speculative Execution Extension（投机执行扩展）正是受现代 CPU 硬件投机执行的启发**。初学者在体系结构课里经常听说“分支预测”、“乱序执行”、“ROB”，其实它们的逻辑与 Bril 的 `speculate`/`guard`/`commit` 几乎**一一对应**！

让我们把现代超标量乱序 CPU 的微架构动作，与 Bril 的三条指令逐项映射：

1. **分支预测与投机开启 (`speculate`) $\leftrightarrow$ CPU 预测跳转 + 寄存器重命名（Register Renaming）**
   - 当 CPU 遇到一个条件分支 `if (cond)` 时，由于 `cond` 可能还在等待漫长的内存加载（Cache Miss），CPU 不会傻等，而是由**分支预测器（Branch Predictor）**猜一个方向直接往前跑。
   - 为了不破坏程序员可见的真实寄存器（**架构寄存器 Architectural Registers**），CPU 内部的**寄存器重命名表（RAT）**把新指令的结果写入临时的**物理寄存器**，并把指令放进**重排序缓冲区（Reorder Buffer, ROB）**排队——这正是 Bril 执行 `speculate` 时压入“影子变量空间（Shadow Map）”的过程！
2. **条件验证 (`guard`) $\leftrightarrow$ 分支结果就绪比对（Branch Resolution）**
   - 几拍之后，`cond` 的真实值算出来了。CPU 把“真实方向”与“当初预测方向”一比对：如果猜对了，一切照旧（对应 `guard` 条件为 `true` 时什么都不做）。
3. **提交 (`commit`) $\leftrightarrow$ ROB 按序退休（In-Order Retirement / Commit）**
   - 只有当一条指令前面的所有预测都确认无误，ROB 才会允许它**退休（Retire）**，把物理寄存器里的临时结果正式生效为架构状态。
4. **回滚 (`guard` 失败) $\leftrightarrow$ 流水线冲刷（Pipeline Flush / Squash）**
   - 一旦发现猜错了，CPU 立刻拉响警报：把 ROB 里这条错误分支之后的所有投机指令全部作废清空（Squash），恢复 RAT 到检查点状态，并把程序计数器（PC）跳转到正确的分支地址（`.recover`）重新取指执行！

```graphviz
digraph HardwareVsSoftwareSpeculation {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_hw {
    label="现代乱序 CPU 硬件投机流水线 (微架构层)";
    style="rounded,dashed"; color="#2563eb"; bgcolor="#eff6ff";
    HW1 [label="1. 分支预测器猜方向\nRAT 分配临时物理寄存器", fillcolor="#ffffff", color="#2563eb"];
    HW2 [label="2. 投机执行后续指令\n结果暂存 Reorder Buffer (ROB)", fillcolor="#ffffff", color="#2563eb"];
    HW3 [label="3. 分支条件算毕比对\n(Branch Resolution)", fillcolor="#fefce8", color="#ca8a04"];
    HW_OK [label="猜对: ROB 按序退休 (Retire)\n临时状态转为架构状态", fillcolor="#f0fdf4", color="#16a34a"];
    HW_FAIL [label="猜错: Pipeline Flush!\n清空 ROB 并恢复 RAT 快照\n跳转到正确分支 PC", fillcolor="#fef2f2", color="#dc2626"];
    HW1 -> HW2 -> HW3;
    HW3 -> HW_OK [label="预测命中"];
    HW3 -> HW_FAIL [label="预测失误"];
  }

  subgraph cluster_sw {
    label="Bril Speculative Execution 扩展 (软件 IR 层)";
    style="rounded,dashed"; color="#16a34a"; bgcolor="#f0fdf4";
    SW1 [label="1. speculate;\n环境栈压入新 Shadow Map", fillcolor="#ffffff", color="#16a34a"];
    SW2 [label="2. 投机更新变量\n写入顶层 Shadow Map (草稿)", fillcolor="#ffffff", color="#16a34a"];
    SW3 [label="3. guard cond .recover;\n检查热路径假设条件", fillcolor="#fefce8", color="#ca8a04"];
    SW_OK [label="cond == true: commit;\n将 Shadow Map 合并入真实环境", fillcolor="#f0fdf4", color="#16a34a"];
    SW_FAIL [label="cond == false: Abort!\n弹出并丢弃 Shadow Map\n直接跳转至 .recover", fillcolor="#fef2f2", color="#dc2626"];
    SW1 -> SW2 -> SW3;
    SW3 -> SW_OK [label="cond 为 true"];
    SW3 -> SW_FAIL [label="cond 为 false"];
  }

  HW1 -> SW1 [style=dotted, label="概念同构", dir=both];
  HW3 -> SW3 [style=dotted, label="概念同构", dir=both];
}
```

> [!NOTE]
> **为什么硬件投机（如 Spectre 幽灵漏洞）与 Bril 的 `print`/内存缺陷本质相通？**
> 在硬件世界，2018 年爆发的 **Spectre（幽灵）漏洞**之所以能发生，是因为当 CPU 发现分支预测错误并触发 Pipeline Flush 时，它虽然完美回滚了**寄存器和架构状态**，却**没有回滚 CPU 缓存（Cache）里留下的访问痕迹**——攻击者正是通过测量缓存访问时间差窃取了投机期间读到的机密数据！
> 这与本课后半段要讲的 **Bril 投机扩展不回滚 `print`（I/O）和 `store`（堆内存）** 如出一辙：无论是硬件还是软件，一旦状态溢出到“核心快照边界”之外，简单回滚就鞭长莫及。

此外，在硬件指令集层面，Intel 曾推出过 **TSX（Transactional Synchronization Extensions，事务同步扩展）**，提供 `XBEGIN`、`XEND`、`XABORT` 三条指令——如果把这三条指令里的“内存事务”换成“局部变量事务”，它和 Bril 的 `speculate`、`commit`、`guard` 几乎就是孪生兄弟！

---

## 二、Bril IR 与 Speculative Execution 扩展完全解析

### 2.1 Bril 工具链与双形态表示（Text vs JSON）

在进入代码前，我们先认识一下课程视频里反复敲出的几个命令行工具。**Bril** 的设计哲学非常极客且务实——**“Nobody likes parsing in 6120（在编译课上没人喜欢把时间浪费在写词法/语法分析器上）”**。

因此，Bril 把代码表示拆成了两层：
1. **文本格式（`.bril`）**：给人读和手写的简洁汇编风格格式（每条指令必须以分号 `;` 结尾）。例如：
   ```text
   @main {
     x: int = const 5;
     print x;
   }
   ```
2. **规范 JSON AST 格式（Canonical JSON Representation）**：所有编译器 Pass 和解释器真正消费的格式！你不需要写复杂的正则表达式或递归下降解析器，直接用 Python 的 `json.load()` 或 TypeScript 的 `JSON.parse()` 就能拿到结构化的函数与指令列表。

两者之间的标准管道（Pipeline）工作流如下：

```bash
# 1. 把人类写的文本 .bril 转成 JSON，再喂给参考解释器 brili 运行
bril2json < test.bril | brili

# 2. 运行你自己的优化 Pass（读入 JSON，优化后再输出 JSON），并打印结果
bril2json < test.bril | python3 my_trace_opt.py | brili

# 3. 如果想看优化后的 Bril 代码长什么样，管道最后接 bril2txt
bril2json < test.bril | python3 my_trace_opt.py | bril2txt
```

### 2.2 `speculate`、`guard`、`commit` 三条指令精确语义

Bril 的核心指令集（Core Bril）只包含整数、布尔、分支和函数调用；而 **Speculative Execution Extension** 在此基础上添加了三条**无返回值副作用指令（Effect Operations）**：

| 指令（Text 语法） | JSON 格式核心字段 | 语义与行为 |
| :--- | :--- | :--- |
| `speculate;` | `{"op": "speculate"}` | **进入投机上下文**：在虚拟机环境栈顶压入一个新的空影子映射（Shadow Map）。此后的变量赋值只写入这个顶层草稿区，不改变下层状态。允许在投机内部再次执行 `speculate`（支持嵌套）。 |
| `guard <cond> .<label>;` | `{"op": "guard", "args": ["<cond>"], "labels": ["<label>"]}` | **条件守卫**：读取布尔变量 `<cond>`。<br>• 若为 `true`：等价于空操作（No-op），继续留在当前投机上下文执行下一条指令。<br>• 若为 `false`：**中止当前层投机**，瞬间弹出并丢弃当前层 Shadow Map 中对变量的一切修改（实现自动回滚），并将控制流直接跳转到 `.<label>`！ |
| `commit;` | `{"op": "commit"}` | **提交投机上下文**：弹出当前层 Shadow Map，并将其中所有修改过的变量键值合并覆盖到上一层环境（若只有一层投机，则正式写入真实环境）。若当前不在投机上下文中调用 `commit`，解释器直接报错终止。 |

### 2.3 跟着课程视频实战：`test.bril` 的提交与回滚验证

我们把课程视频中现场编写的 `test.bril` 完整还原为标准 Bril 文本格式。程序逻辑非常直观：
1. 在真实环境中初始化 `x = 5`、`b = true`（或 `false`）；
2. 调用 `speculate;` 进入投机模式；
3. 在投机模式中把 `x` 改写为 `12`；
4. 执行 `guard b .recover;` 校验布尔条件 `b`；
5. 若校验通过，执行 `commit;` 让 `x = 12` 生效，打印 `x` 并 `ret;` 返回；
6. 若校验失败，自动回滚并跳到 `.recover:` 标签，先创建一个 `y = 42` 并打印 `y`，随后**再打印 `x`**，用来验证 `x` 是否真的从 `12` 回滚回了初始值 `5`！

```text
@main {
  x: int = const 5;
  b: bool = const true;      # 先测试 true；之后改为 false 测试回滚

  speculate;
  x: int = const 12;         # 投机修改：草稿箱里的 x = 12
  guard b .recover;          # 哨兵检查：b 为 true 则放行；false 则回滚并跳转
  commit;                    # 正式提交：真实世界的 x 变成 12

  print x;
  ret;

.recover:
  y: int = const 42;
  print y;                   # 输出 42（证明确实走到了恢复分支）
  print x;                   # 关键验证：必须输出 5（证明 x=12 已被撤销！）
}
```

用下面这张 Mermaid 时序图对比 `b = true` 与 `b = false` 时虚拟机内部状态的差异：

```mermaid
sequenceDiagram
    autonumber
    participant Real as 真实环境 (Base Env)
    participant Shadow as 投机草稿层 (Shadow Env)
    participant Flow as 控制流 (PC & 输出)

    Note over Real: x = 5, b = true/false
    Flow->>Shadow: 执行 speculate (压入空草稿层)
    Flow->>Shadow: x = const 12 (仅写入 Shadow: {x: 12}, Real 仍为 {x: 5})

    alt 情况 A: b == true (投机成功)
        Flow->>Shadow: guard b .recover -> b 为 true，放行！
        Flow->>Real: commit -> 将 {x: 12} 合并入 Real (Real.x = 12)
        Flow->>Real: print x -> 控制台输出: 12
        Flow->>Flow: ret 正常结束
    else 情况 B: b == false (投机失败并回滚)
        Flow->>Shadow: guard b .recover -> b 为 false，触发 Abort！
        Note over Shadow: 弹出并销毁 Shadow 层 ({x: 12} 灰飞烟灭)
        Flow->>Real: 跳转 PC 到 .recover:
        Flow->>Real: y = const 42; print y -> 输出: 42
        Flow->>Real: print x -> 读取 Real.x，输出: 5 (完美回滚!)
    end
```

### 2.4 深入底层：环境栈（Environment Stack）与嵌套投机语义

参考解释器 `brili.ts` 是如何以 **$O(1)$ 的创建与回滚开销**实现 `speculate`/`guard`/`commit` 的？它并没有把整个程序的所有变量深度拷贝（Deep Copy）一份，而是维护了一个**环境栈（Environment Stack）**：

- `envStack[0]` 永远存放真实的**架构状态（Architectural State）**。
- 每次执行 `speculate`，只需在栈顶 `push({})` 一个**空的哈希表**。
- **读取变量（Lookup）**：从栈顶往下逐层查找，找到的第一个就是当前可见的最新值（支持只读外层已定义变量）。
- **写入变量（Assign）**：永远只写进栈顶 `envStack[top]` 这一张表！
- **嵌套投机（Nested Speculation）**：如果在一个 `speculate` 内部再调一次 `speculate`，栈就会长出第 3 层。此时：
  - 内层执行 `commit`：**只是把第 3 层合并进第 2 层**，并没有提交到第 1 层真实世界！
  - 如果随后外层的 `guard` 失败，整个第 2 层（连同刚才内层合并进来的修改）会被一并弹出丢弃，**真实世界毫发无损**！

```graphviz
digraph EnvStackNested {
  rankdir=LR;
  node [shape=record, style="filled", fontname="monospace", fontsize=10];
  edge [fontname="sans-serif", fontsize=10];

  S0 [label="{ Step 0: 初始态 | envStack[0] (真实): x=10 }", fillcolor="#f1f5f9", color="#475569"];
  S1 [label="{ Step 1: 外层 speculate | envStack[1] (外层影子): x=20 | envStack[0] (真实): x=10 }", fillcolor="#eff6ff", color="#2563eb"];
  S2 [label="{ Step 2: 内层 speculate | envStack[2] (内层影子): x=99 | envStack[1] (外层影子): x=20 | envStack[0] (真实): x=10 }", fillcolor="#fefce8", color="#ca8a04"];
  S3 [label="{ Step 3: 内层 commit | envStack[1] (外层影子): x=99 | envStack[0] (真实): x=10 }", fillcolor="#f0fdf4", color="#16a34a"];
  S4 [label="{ Step 4: 外层 guard 失败! | 丢弃 envStack[1]\n仅剩 envStack[0] (真实): x=10 }", fillcolor="#fef2f2", color="#dc2626"];

  S0 -> S1 [label="speculate"];
  S1 -> S2 [label="speculate\n+ x=99"];
  S2 -> S3 [label="内层 commit\n(合并到外层)"];
  S3 -> S4 [label="外层 guard false\n(整层弹出回滚!)"];
}
```

### 2.5 必须牢记的三大语义陷阱

课程视频专门对投机扩展的边界语义提出了三个极其关键的警告，写 Trace 优化器时任何一条踩坑都会导致难以排查的 Bug：

1. **陷阱一：不可逆的外部副作用（`print` 等 I/O 操作）**
   - Bril 规范**并没有在语法上禁止**你在 `speculate` 和 `commit` 之间写 `print`。解释器不会报错，它会老老实实把字打印到屏幕上。
   - 但**屏幕上打印出去的字符是泼出去的水，根本无法回滚！** 如果在 `print x` 之后才遇到一个失败的 `guard`，虽然变量回滚了，但用户已经在终端看到了一行本不该出现的输出！
   - **工程准则**：切勿在未决的 `guard` 之前执行 `print`（在 Trace 优化器中，通常把 `print` 视为 **Trace 终止点**，或者只允许把它放在所有 `guard` 都通过且 `commit` 之后）。

2. **陷阱二：嵌套投机只回滚到“最近的”匹配 `speculate`**
   - 当存在多层 `speculate` 时，内层的 `guard` 失败只会弹出最顶层的那一层影子状态，并跳到该 `guard` 指定的标签；外层投机依然保持激活状态，直到遇到外层自己的 `commit` 或 `guard`。在 Trace 缝合时要确保每个 `speculate` 在每条路径上都有且仅有一次配对的 `commit` 或失败 `guard`，否则会导致栈不平衡或嵌套意外。

3. **陷阱三：堆内存扩展（Memory Extension）不参与回滚！**
   - 如果你在 Bril 中同时开启了内存扩展（`alloc`、`load`、`store`、`free`），**`speculate`/`guard` 只回滚局部变量，绝不会自动回滚堆内存上的 `store` 写入**！
   - 原因很简单：在 `brili.ts` 里，堆内存是一个全局的独立对象，没有接入环境栈的压栈/出栈机制。
   - 如果你希望你的 Trace 优化器也能处理包含 `store` 的代码，你有两条路：
     - **保守路线（推荐入门）**：在录制 Trace 时一旦遇到 `store` 就停止录制（或禁止把 `store` 放进投机区）。
     - **进阶路线（事务内存）**：自己在编译器里为堆写入实现**软件事务内存（STM）语义**（如后文实验 4 演示的 **Undo Log 撤销日志**或 **Write Buffer 写缓冲区**）。

---

## 三、从参考解释器（`brili.ts`）录制动态执行轨迹（Trace Extraction）

有了投机原语之后，下一步要解决的问题是：**Trace（执行轨迹）从哪里来？**

课程主讲人给出的方案非常务实：**不要从零重写一个支持追踪的解释器，直接去微调现成的 TypeScript 参考解释器 `brili.ts`！**

### 3.1 解剖 `brili.ts` 与 `evalInstr` 插桩位置

在 `brili.ts` 源码中，程序的执行核心是一个非常清晰的分层结构：
- `evalProg`：加载整个 JSON 程序，寻找 `@main` 函数启动执行；
- `evalFunc`：维护当前函数的环境栈（`env`）、标签跳转表（`labels`）以及程序计数器循环，逐条取指调用 `evalInstr`；
- `evalInstr(instr, state)`：整个解释器最核心的大 `switch (instr.op)`，处理 `const`、`add`、`and`、`br`、`jmp` 以及新增的 `speculate`、`commit`、`guard`，并返回一个 `Action`（如继续下一条、跳转某标签、返回值等）。

**只要在 `evalInstr` 函数的最顶部插入几行代码，就能截获程序运行期间每一条实际执行过的指令！**

```typescript
// 在 brili.ts 的 evalInstr 函数最顶部插桩：
function evalInstr(instr: bril.Operation, state: State): Action {
  // [Trace 插桩]：注意！不要直接用 console.log()，看下方工程避坑提示！
  if (TRACING_ENABLED) {
    console.error(JSON.stringify(instr));
  }

  switch (instr.op) {
    case "const": // ...
    case "speculate": // ...
    case "guard": // ...
    case "commit": // ...
  }
}
```

```mermaid
flowchart TD
  subgraph Toolchain ["Bril 轨迹录制与实时调试流水线"]
    direction LR
    Src["test.bril<br/>(人类可读源码)"] -->|"bril2json"| Json["JSON AST<br/>标准中间表示"]
    Ts["brili.ts<br/>(evalInstr 顶部插桩)"] -->|"tsc --watch<br/>后台自动增量编译"| Js["dist/brili.js<br/>可执行解释器"]
    Json -->|"管道输入 stdin"| Js
    Js -->|"stdout (正常输出)"| ProgOut["程序运行输出<br/>(如 12 或 42 5)"]
    Js -->|"stderr / 文件<br/>JSON.stringify(instr)"| TraceOut["trace.jsonl<br/>动态指令轨迹流"]
  end
```

### 3.2 视频实操之外的两个工程必踩之坑

在真实动手改造 `brili.ts` 时，视频里主讲人随手演示了 `console.log(JSON.stringify(instr))`，但在实际写自动化优化器管道时，初学者立刻会遇到两个坑：

1. **坑 1：`console.log` 会污染程序自身的 `stdout` 输出！**
   - 原本 `print x;` 也是输出到 `stdout` 的。如果你把 Trace JSON 也 `console.log` 到 `stdout`，测试脚本校验程序输出是否正确时就会彻底乱套！
   - **最佳实践**：把 Trace 输出到 **`stderr`**（`console.error(JSON.stringify(instr))`），或者通过环境变量（如 `process.env.BRIL_TRACE_FILE`）直接写入指定的 `trace.jsonl` 文件。
2. **坑 2：`tsc --watch` 增量编译工作流**
   - 视频中演示了在修改 `brili.ts` 时另开一个终端运行 `tsc --watch`。每当你保存 `brili.ts`，TypeScript 编译器会在 1 秒内自动重编出最新的 `brili.js`，如果有类型错误会立刻红字提示，省去手动反复编译的烦恼。测试时直接通过 `bril2json < test.bril | node dist/brili.js` 调用你刚编译好的解释器即可（而不是全局旧版的 `brili`）。

### 3.3 录制策略：什么时候开始？什么时候停止？分支如何处理？

`evalInstr` 会把程序从头到尾跑过的所有指令一股脑吐出来。作为编译器工程师，你必须自己设计 **Trace Selection（轨迹选择）** 策略，回答四个核心问题：

#### 问题 1：什么时候开始录 Trace？（Start Trigger）
- **方案 A（简单入门：标签/函数入口锚点）**：从 `@main` 中第一个循环头（如 `.loop_hdr`）开始录，或者统计每个跳转目标标签被跳回的次数（**回边计数器 Back-Edge Counter**），一旦某条回边被执行超过阈值（如 10 次）就启动录制。
- **方案 B（经典工业算法：Dynamo Next-Executing Tail, NET）**：HP Dynamo 论文提出的极简策略——只要发现某条后向跳转目标（或侧出口失败处）变热，就立刻从“当前紧接着要执行的下一条指令”开始录制。

#### 问题 2：什么时候停止录 Trace？（Stop Condition）
一个好的 Trace 长度不能无限膨胀，通常遇到以下情况之一立即停止并截断（封口）：
1. **循环闭合（Loop Closure）**：程序再次走回了本次 Trace 开始录制时的那个 PC 地址 / 标签（形成了一条完整的单圈循环热路径！）；
2. **遇到不可逆副作用**：如 `print`、`store`、`free`（保守策略下不让它们进入投机区）；
3. **遇到函数返回 `ret` 或外部调用**（如果你选择不做 Trace 内联）；
4. **达到最大指令上限**（例如 `MAX_TRACE_LEN = 200`），防止路径过长造成代码膨胀（Code Bloat）。

#### 问题 3：遇到条件分支 `br cond .then .else` 怎么变成直线？—— 分支倒置与 Guard 生成
这是 Tracing 编译器最核心的魔法！在动态执行流中，条件分支 `br cond .L_true .L_false` 只会走其中一条路。我们需要在录制时记下当时的 `cond` 实际值（`_taken`）：
- **如果当时走了真分支（`.L_true`）**：直线 Trace 里紧接着的是 `.L_true` 的指令，我们就在此处把 `br` 改写为：
  ```text
  guard cond .recover;
  ```
- **如果当时走了假分支（`.L_false`）**：直线 Trace 里紧接着的是 `.L_false` 的指令，由于 `guard` 只有在条件为 **false** 时才触发失败，我们必须先用 `not` 反转条件，再生成守卫：
  ```text
  __neg_cond: bool = not cond;
  guard __neg_cond .recover;
  ```
- **如果是无条件跳转 `jmp .target`**：在直线 Trace 里它已经被“拍平”了，直接删除 `jmp` 本身，接着录 `.target` 后面的指令即可！

#### 问题 4：遇到函数调用 `call @helper` 怎么办？—— 天生的跨过程内联（Trace Inlining）
Tracing 编译器有一个 Method JIT 羡慕不已的天然优势：**函数调用在动态指令流里本来就是一条直线**！如果你在 `evalInstr` 里不停止录制，它会自动走进 `@helper` 内部，把 `@helper` 的指令也录进同一个 Trace，甚至都不需要调用指令和栈帧切换！
- **唯一需要注意的坑（变量命名冲突）**：Bril 不同函数里的局部变量名可以重名（比如 `@main` 和 `@helper` 里都有变量 `x`）。如果你把 `@helper` 内联进 `@main` 的 Trace，**必须给被内联函数的变量名和标签加上唯一前缀**（例如 `__inl_call1_x`），并把参数传递改写成 `id` 复制指令！

```graphviz
digraph BranchToGuard {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="monospace", fontsize=10];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_cfg {
    label="原控制流图 (CFG): 分支交错";
    style="rounded,dashed"; color="#475569"; bgcolor="#f8fafc";
    H [label="loop_hdr:\ncond = lt i n\nbr cond .body .exit", fillcolor="#eff6ff", color="#2563eb"];
    B [label="body:\nis_hot = eq mode zero\nbr is_hot .hot .cold", fillcolor="#eff6ff", color="#2563eb"];
    Hot [label="hot (99% 执行):\nacc = add acc k\njmp .latch", fillcolor="#f0fdf4", color="#16a34a"];
    Cold [label="cold (1% 执行):\nacc = add acc 11\njmp .latch", fillcolor="#fef2f2", color="#dc2626"];
    Latch [label="latch:\ni = add i 1\njmp .loop_hdr", fillcolor="#eff6ff", color="#2563eb"];
    Exit [label="exit:\nprint acc", fillcolor="#f1f5f9", color="#475569"];
    H -> B [label="true"];
    H -> Exit [label="false"];
    B -> Hot [label="true (99%)"];
    B -> Cold [label="false (1%)"];
    Hot -> Latch;
    Cold -> Latch;
    Latch -> H;
  }

  subgraph cluster_trace {
    label="录制并转换后的直线 Trace (Superblock)";
    style="rounded,dashed"; color="#16a34a"; bgcolor="#f0fdf4";
    T1 [label="speculate;\ncond = lt i n;\nguard cond .recover;", fillcolor="#ffffff", color="#16a34a"];
    T2 [label="is_hot = eq mode zero;\nguard is_hot .recover;", fillcolor="#ffffff", color="#16a34a"];
    T3 [label="acc = add acc k;\ni = add i 1;\ncommit;", fillcolor="#ffffff", color="#16a34a"];
    T1 -> T2 -> T3;
  }
}
```

### 3.4 动手实验 1：实现支持 `speculate/guard/commit` 的 Mini-Bril 虚拟机与轨迹录制器

为了让你在**无需安装外部工具链**的纯 Python 环境中也能 100% 复现课程视频的所有实验，我们编写了下面这份独立的解释器与轨迹录制脚本（在 Python 3.12 上实测通过）。它实现了与 `brili.ts` 完全同构的环境栈机制与 `evalInstr` 顶部插桩：

```python
# 文件名: 01_bril_speculate_and_tracer.py
# 功能: 模拟 Bril 参考解释器 (brili) 的 Speculative Execution 扩展 (speculate/guard/commit)
#       并在 eval_instr 入口插桩录制 JSON 格式动态执行轨迹 (Trace)

import json
import copy
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple


class SpeculativeBrilVM:
    """支持 speculate / guard / commit 的极简 Bril 解释器（对应 brili.ts 的状态机模型）"""

    def __init__(self, trace_enabled: bool = False):
        self.trace_enabled = trace_enabled
        self.trace_log: List[Dict[str, Any]] = []
        self.output: List[str] = []
        self.dyn_instr_count = 0

    def run(self, prog: Dict[str, Any], main_args: Optional[Dict[str, Any]] = None) -> List[str]:
        funcs = {f["name"]: f for f in prog["functions"]}
        main_fn = funcs["main"]
        env: Dict[str, Any] = dict(main_args or {})
        self.output = []
        self.trace_log = []
        self.dyn_instr_count = 0
        self._eval_func(main_fn, env, funcs)
        return self.output

    def _eval_func(self, fn: Dict[str, Any], base_env: Dict[str, Any], funcs: Dict[str, Any]) -> Any:
        instrs = fn["instrs"]
        labels = {ins["label"]: idx for idx, ins in enumerate(instrs) if "label" in ins}

        # 环境栈: env_stack[0] 为真实架构状态 (Architectural State),
        # 每次 speculate 压入一层影子映射 (Shadow Map)
        env_stack: List[Dict[str, Any]] = [base_env]
        spec_checkpoints: List[int] = []  # 记录每次 speculate 对应的栈深

        def lookup(var: str) -> Any:
            for layer in reversed(env_stack):
                if var in layer:
                    return layer[var]
            raise KeyError(f"未定义变量: {var}")

        def assign(var: str, val: Any) -> None:
            env_stack[-1][var] = val

        pc = 0
        while pc < len(instrs):
            ins = instrs[pc]
            if "label" in ins:
                pc += 1
                continue

            # === 对应 brili.ts 中 evalInstr 顶部的 Trace 插桩点 ===
            self.dyn_instr_count += 1
            if self.trace_enabled:
                self.trace_log.append(copy.deepcopy(ins))

            op = ins["op"]
            if op == "const":
                assign(ins["dest"], ins["value"])
                pc += 1
            elif op == "id":
                assign(ins["dest"], lookup(ins["args"][0]))
                pc += 1
            elif op in ("add", "sub", "mul", "div", "lt", "gt", "eq", "le", "ge", "and", "or"):
                a, b = lookup(ins["args"][0]), lookup(ins["args"][1])
                ops_map = {
                    "add": a + b, "sub": a - b, "mul": a * b,
                    "div": a // b if b != 0 else 0,
                    "lt": a < b, "gt": a > b, "eq": a == b,
                    "le": a <= b, "ge": a >= b,
                    "and": bool(a and b), "or": bool(a or b),
                }
                assign(ins["dest"], ops_map[op])
                pc += 1
            elif op == "not":
                assign(ins["dest"], not lookup(ins["args"][0]))
                pc += 1
            elif op == "print":
                vals = [str(lookup(a)).lower() if isinstance(lookup(a), bool) else str(lookup(a))
                        for a in ins["args"]]
                self.output.append(" ".join(vals))
                pc += 1
            elif op == "jmp":
                pc = labels[ins["labels"][0]]
            elif op == "br":
                cond = lookup(ins["args"][0])
                target = ins["labels"][0] if cond else ins["labels"][1]
                pc = labels[target]
            elif op == "ret":
                return lookup(ins["args"][0]) if ins.get("args") else None
            elif op == "speculate":
                # 压入新的影子环境层，隔离后续变量修改
                env_stack.append({})
                spec_checkpoints.append(len(env_stack) - 1)
                pc += 1
            elif op == "commit":
                if len(env_stack) <= 1:
                    raise RuntimeError("commit 调用不在 speculate 上下文内！")
                top = env_stack.pop()
                spec_checkpoints.pop()
                # 将本层影子修改合并到父层（若为嵌套投机则合并到外层影子状态；否则合并到真实状态）
                env_stack[-1].update(top)
                pc += 1
            elif op == "guard":
                cond = lookup(ins["args"][0])
                if cond:
                    pc += 1  # 条件为真: 无操作，继续留在投机区
                else:
                    if len(env_stack) <= 1:
                        raise RuntimeError("guard 失败但当前不在 speculate 上下文内！")
                    # 丢弃当前投机层的所有变量修改，实现 O(1) 状态回滚
                    env_stack.pop()
                    spec_checkpoints.pop()
                    pc = labels[ins["labels"][0]]
            else:
                raise ValueError(f"不支持的指令: {op}")
        return None


def make_lecture_demo(cond_val: bool) -> Dict[str, Any]:
    """复现课程视频中的 test.bril 演示程序"""
    return {
        "functions": [{
            "name": "main",
            "instrs": [
                {"op": "const", "type": "int", "dest": "x", "value": 5},
                {"op": "const", "type": "bool", "dest": "b", "value": cond_val},
                {"op": "speculate"},
                {"op": "const", "type": "int", "dest": "x", "value": 12},
                {"op": "guard", "args": ["b"], "labels": ["recover"]},
                {"op": "commit"},
                {"op": "print", "args": ["x"]},
                {"op": "ret"},
                {"label": "recover"},
                {"op": "const", "type": "int", "dest": "y", "value": 42},
                {"op": "print", "args": ["y"]},
                {"op": "print", "args": ["x"]},
            ],
        }]
    }


def make_nested_speculation_demo() -> Dict[str, Any]:
    """演示嵌套投机 (Nested Speculation): 内层 commit 只提交到外层, 外层 guard 失败整层回滚"""
    return {
        "functions": [{
            "name": "main",
            "instrs": [
                {"op": "const", "type": "int", "dest": "x", "value": 10},
                {"op": "const", "type": "bool", "dest": "outer_ok", "value": False},
                {"op": "const", "type": "bool", "dest": "inner_ok", "value": True},
                {"op": "speculate"},  # 外层投机
                {"op": "const", "type": "int", "dest": "x", "value": 20},
                {"op": "speculate"},  # 内层投机
                {"op": "const", "type": "int", "dest": "x", "value": 99},
                {"op": "guard", "args": ["inner_ok"], "labels": ["inner_fail"]},
                {"op": "commit"},     # 内层成功 -> 仅提交到外层影子状态 (x=99 仍未提交到真实状态)
                {"op": "guard", "args": ["outer_ok"], "labels": ["outer_fail"]},
                {"op": "commit"},
                {"op": "print", "args": ["x"]},
                {"op": "ret"},
                {"label": "inner_fail"},
                {"op": "const", "type": "int", "dest": "tag", "value": -1},
                {"op": "print", "args": ["tag"]},
                {"op": "ret"},
                {"label": "outer_fail"},
                {"op": "print", "args": ["x"]},  # 外层回滚后应打印初始真实值 10!
            ],
        }]
    }


if __name__ == "__main__":
    vm = SpeculativeBrilVM(trace_enabled=True)

    print("=== 实验 1A: Guard 条件为 true (投机提交) ===")
    out_true = vm.run(make_lecture_demo(True))
    print("程序输出:", out_true)
    print("采集到的 JSON Trace (前 5 条):")
    for idx, ins in enumerate(vm.trace_log[:5]):
        print(f"  [{idx}] {json.dumps(ins)}")

    print("\n=== 实验 1B: Guard 条件为 false (中止并回滚到 speculate 前状态) ===")
    out_false = vm.run(make_lecture_demo(False))
    print("程序输出 (应先输出 42, 再输出回滚后的 x=5):", out_false)

    print("\n=== 实验 1C: 嵌套投机 (内层 commit -> 外层 guard 失败) ===")
    out_nested = vm.run(make_nested_speculation_demo())
    print("程序输出 (应回滚到最外层 speculate 前的 x=10):", out_nested)
```

实测运行输出：

```text
=== 实验 1A: Guard 条件为 true (投机提交) ===
程序输出: ['12']
采集到的 JSON Trace (前 5 条):
  [0] {"op": "const", "type": "int", "dest": "x", "value": 5}
  [1] {"op": "const", "type": "bool", "dest": "b", "value": true}
  [2] {"op": "speculate"}
  [3] {"op": "const", "type": "int", "dest": "x", "value": 12}
  [4] {"op": "guard", "args": ["b"], "labels": ["recover"]}

=== 实验 1B: Guard 条件为 false (中止并回滚到 speculate 前状态) ===
程序输出 (应先输出 42, 再输出回滚后的 x=5): ['42', '5']

=== 实验 1C: 嵌套投机 (内层 commit -> 外层 guard 失败) ===
程序输出 (应回滚到最外层 speculate 前的 x=10): ['10']
```

---

## 四、Trace 优化引擎：为什么“直线轨迹（Superblock）”让编译器火力全开？

一旦我们把录下来的动态轨迹里的无条件跳转 `jmp` 抹平、把条件跳转 `br` 替换成了 `guard`，我们手头就得到了一块在传统编译器里梦寐以求的宝地——**超级块（Superblock / Trace）**。

### 4.1 基本块 vs 超级块：消除“汇合点（Join Point）”的威力

在普通控制流图（CFG）里，绝大多数局部优化（如 LVN、常量传播）都被迫止步于一个短短的**基本块（Basic Block）**（通常平均只有 4~6 条指令），因为一旦遇到 `if/else` 汇合点（Join Point），一个变量可能同时从左分支带来 `5`、从右分支带来未知输入 `y`，编译器只能老老实实放弃常量折叠。

而在一条 **Trace（超级块）** 里：
- **单入口（Single-Entry）**：只能从最顶部进入；
- **多出口（Multi-Exit）**：中途允许通过多个 `guard` 紧急撤退，但**绝对没有任何一条边能从侧面跳进来（No Side Entries）**！
- **惊人红利**：没有侧面合流，意味着**你原本在[《编译器局部优化完全指南（DCE / LVN）》](/posts/local-optimization-dce-and-lvn-complete-tutorial/)里学到的全部基本块优化，现在可以毫无阻拦地跨越十几个原来的基本块、甚至跨越内联进来的函数边界，一撸到底！**

### 4.2 Trace 上的五大核心优化 Pass

在 Trace 上运行优化器，下面五个 Pass 叠加起来能产生惊人的代码压缩效应：

1. **常量传播与折叠（Constant Propagation & Folding）**
   - 例如原程序沿路计算的 `two = const 2; one = const 1; t1 = mul two one;` 直接在编译期折叠为 `t1 = const 2;`。
2. **代数化简与局部变量编号（LVN / CSE）**
   - 把 `add x zero` 化简为 `id x`；当发现后面又重复计算了 `add x two`（哪怕在原本 CFG 里位于完全不同的基本块），LVN 发现它们的值编号（Value Number）一致，直接复用之前的计算结果！
3. **冗余守卫消除（Redundant Guard Elimination）**
   - 直线代码跨过多个原分支时，经常会对同一个条件反复做守卫（例如两次检查 `mode == 0`、或者面向对象程序里多次检查同一个对象类型标签 / 非空指针）。一旦第一条 `guard cond .recover;` 通过，紧随其后的代码就处于“已知 `cond == true`”的绝对事实之下，后面所有等价于 `cond` 的 `guard` 可以**直接整条删除**！
   - 如果某个 `guard` 依赖的条件在 Trace 上已经被静态折叠为 `true`，同样直接删除！
4. **守卫提升（Guard Hoisting）**
   - 如果一个 `guard` 依赖的变量早已在 Trace 顶部就绪，可以把 `guard` 尽量往前面（甚至提到耗时计算之前）挪动——这样一旦条件不满足，**早死早回滚（Fail Fast）**，省得白算半天再全部作废。
5. **死代码消除（Dead Code Elimination, DCE）**
   - 把 `br` 变成 `guard`、又把冗余 `guard` 删掉之后，原本为了计算那些多余条件而写的一堆临时变量瞬间变成了“无人读取的僵尸指令”，反向 DCE 一扫而光！

### 4.3 安全性铁律：副作用屏障（Side-Effect Barrier）

优化 Trace 时，有一个绝不能逾越的红线——**副作用屏障（Side-Effect Barrier）**：
- **禁止把不可逆副作用（`print`、`store`）往前挪到未通过的 `guard` 之前！** 否则本来该回滚不执行的代码，却提前打印或写坏了内存。
- **在非 SSA 格式的 Trace 上做 LVN 时，必须处理“变量覆盖（Overwrite）”**！如果在 Trace 第 3 行计算了 `a = add x 1`，第 6 行又写了 `x = add x 1` 覆盖了 `x`，那么第 8 行的 `add x 1` 就绝不能再复用第 3 行的 `a`！工程上最干净的做法是：**在优化 Trace 前先把直线 Trace 转成 SSA 命名（每个新赋值生成唯一新版本名如 `x_1`, `x_2`），优化完再用 Copy/Live-out 映射回原变量名**——这正是我们在[《SSA 完全指南》](/posts/ssa-static-single-assignment-phi-insertion-mlir-complete-tutorial/)里讲过“直线代码无需 $\phi$ 节点、转 SSA 只需 10 行代码”的绝佳应用场景！

```graphviz
digraph TraceOptimization {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="monospace", fontsize=10];
  edge [fontname="sans-serif", fontsize=10];

  Before [label="优化前 Raw Trace (13 条指令)\n\nzero = const 0\none  = const 1\ntwo  = const 2\nt0   = add x zero      # x + 0\nt1   = mul two one     # 2 * 1\nis_pos = gt t0 zero\nguard is_pos .recover\na    = add t0 t1       # x + 2\nb    = add x two       # 重复 x + 2\nis_pos2 = gt x zero    # 重复检查\nguard is_pos2 .recover # 冗余 guard!\ndead_tmp = add a b\nres  = add a b", fillcolor="#fef2f2", color="#dc2626"];

  Passes [label="Trace 优化流水线\n1. 常量折叠 & 代数化简\n2. LVN / CSE 值编号\n3. 冗余 Guard 消除\n4. 复制传播 (Copy Prop)\n5. 反向死代码消除 (DCE)", shape=ellipse, fillcolor="#fefce8", color="#ca8a04"];

  After [label="优化后 Trace (7 条指令)\n\nzero = const 0\ntwo  = const 2\nis_pos = gt x zero\nguard is_pos .recover\na    = add x two\ndead_tmp = add a a\nres  = id dead_tmp\n(删掉 6 条冗余指令与 1 个 Guard!)", fillcolor="#f0fdf4", color="#16a34a"];

  Before -> Passes -> After;
}
```

### 4.4 动手实验 2：独立运行的直线 Trace 优化器（`02_trace_optimizer.py`）

下面这份完全独立可运行的 Python 脚本实现了上述五个核心 Pass（并针对非 SSA 变量覆盖做了严格防护），把一条 13 条指令的原始 Trace 一步步折叠为 7 条紧凑指令：

```python
# 文件名: 02_trace_optimizer.py
# 功能: 演示直线 Trace 上的五大核心优化 Pass:
#   1. 常量传播与折叠 (Constant Folding)
#   2. 局部值编号与公共子表达式消除 (LVN + CSE)
#   3. 复制传播 (Copy Propagation)
#   4. 冗余守卫消除 (Redundant Guard Elimination)
#   5. 死代码消除 (DCE，含 Side-Effect Barrier 保护)

import copy
from typing import Any, Dict, List, Set, Tuple


PURE_OPS = {"const", "id", "add", "sub", "mul", "div", "lt", "gt", "eq", "le", "ge", "and", "or", "not"}
COMMUTATIVE_OPS = {"add", "mul", "eq", "and", "or"}


def optimize_trace(trace: List[Dict[str, Any]], live_out: Set[str]) -> List[Dict[str, Any]]:
    """对直线 Trace（仅含普通运算与 guard）执行多轮优化"""
    instrs = copy.deepcopy(trace)

    var_to_vn: Dict[str, int] = {}
    vn_to_const: Dict[int, Any] = {}
    vn_to_rep: Dict[int, str] = {}
    expr_to_vn: Dict[Tuple[Any, ...], int] = {}
    proven_true_vns: Set[int] = set()
    next_vn = 0

    def new_vn() -> int:
        nonlocal next_vn
        v = next_vn
        next_vn += 1
        return v

    def get_or_init_arg_vn(var: str) -> int:
        if var not in var_to_vn:
            v = new_vn()
            var_to_vn[var] = v
            vn_to_rep[v] = var
        return var_to_vn[var]

    def register_const(dest: str, val_type: str, val: Any) -> Tuple[int, Dict[str, Any]]:
        key = ("const", val_type, val)
        if key in expr_to_vn:
            vn = expr_to_vn[key]
            var_to_vn[dest] = vn
            return vn, {"op": "id", "type": val_type, "dest": dest, "args": [vn_to_rep[vn]]}
        vn = new_vn()
        expr_to_vn[key] = vn
        vn_to_const[vn] = val
        vn_to_rep[vn] = dest
        var_to_vn[dest] = vn
        return vn, {"op": "const", "type": val_type, "dest": dest, "value": val}

    pass1_out: List[Dict[str, Any]] = []
    for ins in instrs:
        op = ins["op"]

        if op == "guard":
            cond_var = ins["args"][0]
            vn = get_or_init_arg_vn(cond_var)
            if vn in proven_true_vns or vn_to_const.get(vn) is True:
                # 冗余守卫：同一语义条件之前已经通过检验（或静态为真），安全消除！
                continue
            rep = vn_to_rep.get(vn, cond_var)
            proven_true_vns.add(vn)
            pass1_out.append(dict(ins, args=[rep]))
            continue

        if op == "const":
            _, new_ins = register_const(ins["dest"], ins["type"], ins["value"])
            pass1_out.append(new_ins)
            continue

        if op == "id":
            src = ins["args"][0]
            dest = ins["dest"]
            vn = get_or_init_arg_vn(src)
            var_to_vn[dest] = vn
            pass1_out.append({"op": "id", "type": ins.get("type", "int"), "dest": dest, "args": [vn_to_rep[vn]]})
            continue

        if op in PURE_OPS:
            dest = ins["dest"]
            args = ins.get("args", [])
            arg_vns = [get_or_init_arg_vn(a) for a in args]

            # 1) 尝试常量折叠
            if all(v in vn_to_const for v in arg_vns):
                cvals = [vn_to_const[v] for v in arg_vns]
                folded = None
                if op == "not":
                    folded = not cvals[0]
                elif op == "add":
                    folded = cvals[0] + cvals[1]
                elif op == "sub":
                    folded = cvals[0] - cvals[1]
                elif op == "mul":
                    folded = cvals[0] * cvals[1]
                elif op == "div" and cvals[1] != 0:
                    folded = cvals[0] // cvals[1]
                elif op == "lt":
                    folded = cvals[0] < cvals[1]
                elif op == "gt":
                    folded = cvals[0] > cvals[1]
                elif op == "eq":
                    folded = cvals[0] == cvals[1]
                elif op == "and":
                    folded = bool(cvals[0] and cvals[1])
                elif op == "or":
                    folded = bool(cvals[0] or cvals[1])

                if folded is not None:
                    val_type = "bool" if isinstance(folded, bool) else ins.get("type", "int")
                    _, new_ins = register_const(dest, val_type, folded)
                    pass1_out.append(new_ins)
                    continue

            # 2) 代数化简 (如 x + 0 -> x, x * 1 -> x, x * 0 -> 0)
            if len(args) == 2:
                v0, v1 = arg_vns
                if op == "add" and (vn_to_const.get(v1) == 0 or vn_to_const.get(v0) == 0):
                    kept_vn = v0 if vn_to_const.get(v1) == 0 else v1
                    var_to_vn[dest] = kept_vn
                    pass1_out.append({"op": "id", "type": ins.get("type", "int"), "dest": dest, "args": [vn_to_rep[kept_vn]]})
                    continue
                if op == "mul" and (vn_to_const.get(v1) == 1 or vn_to_const.get(v0) == 1):
                    kept_vn = v0 if vn_to_const.get(v1) == 1 else v1
                    var_to_vn[dest] = kept_vn
                    pass1_out.append({"op": "id", "type": ins.get("type", "int"), "dest": dest, "args": [vn_to_rep[kept_vn]]})
                    continue
                if op == "mul" and (vn_to_const.get(v1) == 0 or vn_to_const.get(v0) == 0):
                    _, new_ins = register_const(dest, ins.get("type", "int"), 0)
                    pass1_out.append(new_ins)
                    continue

            # 3) LVN 公共子表达式消除 (CSE)
            canon_args = [vn_to_rep[v] for v in arg_vns]
            norm_vns = tuple(sorted(arg_vns)) if op in COMMUTATIVE_OPS else tuple(arg_vns)
            expr_key = (op, norm_vns)
            if expr_key in expr_to_vn:
                vn = expr_to_vn[expr_key]
                var_to_vn[dest] = vn
                pass1_out.append({"op": "id", "type": ins.get("type", "int"), "dest": dest, "args": [vn_to_rep[vn]]})
            else:
                vn = new_vn()
                expr_to_vn[expr_key] = vn
                vn_to_rep[vn] = dest
                var_to_vn[dest] = vn
                pass1_out.append(dict(ins, args=canon_args))
            continue

        pass1_out.append(ins)

    # Pass 2: 复制传播 (Copy Propagation)
    copy_map: Dict[str, str] = {}
    pass2_out: List[Dict[str, Any]] = []
    for ins in pass1_out:
        new_ins = copy.deepcopy(ins)
        if "args" in new_ins:
            new_ins["args"] = [copy_map.get(a, a) for a in new_ins["args"]]
        dest = new_ins.get("dest")
        if dest is not None:
            for k in [k for k, v in copy_map.items() if k == dest or v == dest]:
                del copy_map[k]
            if new_ins["op"] == "id" and new_ins["args"][0] != dest:
                copy_map[dest] = new_ins["args"][0]
        pass2_out.append(new_ins)

    # Pass 3: 反向死代码消除 (Backward DCE)
    needed: Set[str] = set(live_out)
    final_rev: List[Dict[str, Any]] = []
    for ins in reversed(pass2_out):
        op = ins["op"]
        dest = ins.get("dest")
        has_side_effect = op in ("guard", "print", "store", "speculate", "commit")
        if has_side_effect or (dest is not None and dest in needed):
            final_rev.append(ins)
            if dest is not None and not has_side_effect:
                needed.discard(dest)
            for a in ins.get("args", []):
                needed.add(a)
    final_rev.reverse()
    return final_rev


def format_instr(ins: Dict[str, Any]) -> str:
    op = ins["op"]
    if op == "guard":
        return f"guard {ins['args'][0]} .{ins['labels'][0]};"
    if op == "const":
        val = str(ins["value"]).lower() if isinstance(ins["value"], bool) else ins["value"]
        return f"{ins['dest']}: {ins['type']} = const {val};"
    args_str = " ".join(ins.get("args", []))
    if "dest" in ins:
        return f"{ins['dest']}: {ins.get('type', 'int')} = {op} {args_str};"
    return f"{op} {args_str};"


if __name__ == "__main__":
    raw_trace = [
        {"op": "const", "type": "int", "dest": "zero", "value": 0},
        {"op": "const", "type": "int", "dest": "one", "value": 1},
        {"op": "const", "type": "int", "dest": "two", "value": 2},
        {"op": "add", "type": "int", "dest": "t0", "args": ["x", "zero"]},      # 代数冗余: x + 0
        {"op": "mul", "type": "int", "dest": "t1", "args": ["two", "one"]},       # 常量折叠: 2 * 1 = 2
        {"op": "gt", "type": "bool", "dest": "is_pos", "args": ["t0", "zero"]},   # 假设外部传入 x > 0
        {"op": "guard", "args": ["is_pos"], "labels": ["recover"]},               # 第一次 guard
        {"op": "add", "type": "int", "dest": "a", "args": ["t0", "t1"]},          # x + 2
        {"op": "add", "type": "int", "dest": "b", "args": ["x", "two"]},          # CSE 命中: 与 x + 2 相同!
        {"op": "gt", "type": "bool", "dest": "is_pos2", "args": ["x", "zero"]},   # 重复检查 x > 0
        {"op": "guard", "args": ["is_pos2"], "labels": ["recover"]},              # 冗余 guard -> 可消除!
        {"op": "add", "type": "int", "dest": "dead_tmp", "args": ["a", "b"]},     # 死代码: dead_tmp 不在 live_out
        {"op": "add", "type": "int", "dest": "res", "args": ["a", "b"]},          # 活跃输出 res
    ]

    opt_trace = optimize_trace(raw_trace, live_out={"res"})

    print(f"原始 Trace 指令数: {len(raw_trace)}")
    for i, ins in enumerate(raw_trace):
        print(f"  [{i:02d}] {format_instr(ins)}")

    print(f"\n优化后 Trace 指令数: {len(opt_trace)}")
    for i, ins in enumerate(opt_trace):
        print(f"  [{i:02d}] {format_instr(ins)}")
```

实测运行输出：

```text
原始 Trace 指令数: 13
  [00] zero: int = const 0;
  [01] one: int = const 1;
  [02] two: int = const 2;
  [03] t0: int = add x zero;
  [04] t1: int = mul two one;
  [05] is_pos: bool = gt t0 zero;
  [06] guard is_pos .recover;
  [07] a: int = add t0 t1;
  [08] b: int = add x two;
  [09] is_pos2: bool = gt x zero;
  [10] guard is_pos2 .recover;
  [11] dead_tmp: int = add a b;
  [12] res: int = add a b;

优化后 Trace 指令数: 7
  [00] zero: int = const 0;
  [01] two: int = const 2;
  [02] is_pos: bool = gt x zero;
  [03] guard is_pos .recover;
  [04] a: int = add x two;
  [05] dead_tmp: int = add a a;
  [06] res: int = id dead_tmp;
```

---

## 五、Trace Stitching（轨迹缝合）：把优化后的 Trace 完美接回原程序

拿到优化精简后的 Trace 只是成功了一半；最考验编译器工程功底的，是最后一步——**Trace Stitching（轨迹缝合）**：把这段投机优化后的直线代码插回原程序的控制流图（CFG）里，既要在猜对时跑得飞快，又要在猜错时严丝合缝地兜底。

### 5.1 两种基本缝合拓扑与“无限回退死循环”陷阱

#### 拓扑 1：非循环区域（Acyclic Region）缝合
如果录制的 Trace 是从某个入口点 `.entry` 开始、一路直行到 `.post_trace` 结束（中间没有循环跳回自己）：
1. 在 `.entry:` 处插入 `speculate;`
2. 紧接优化后的 Trace（含所有 `guard ... .recover;`）
3. 末尾执行 `commit;` 并 `jmp .post_trace;`（直接跳过原程序里一大堆分支代码！）
4. 在 `.recover:` 标签后放置**原封不动保留下来的原始代码体**（从 `.entry` 对应逻辑开始执行到 `.post_trace`）。

#### 拓扑 2：热点循环（Cyclic Loop）缝合与致命死循环陷阱！
如果你把热点循环的一整轮迭代录成 Trace，希望每次循环都在高速快路径里打转，新手最容易写出下面这种**错误缝合**，导致程序当场卡死：

> [!CAUTION]
> **致命陷阱：无限回退死循环（Infinite Bailout Loop）**
> 假设你把 `loop_hdr` 改成了 `speculate -> trace -> commit -> jmp loop_hdr`，然后把 `.recover:` 也指回 `loop_hdr`！
> 想一想当 `i == n`（循环自然结束）或输入进入冷分支时发生什么？
> `guard` 失败 -> 回滚变量 -> 跳到 `.recover`（也就是 `loop_hdr`）-> **立刻又执行 `speculate` -> 再次触发同一个 `guard` 失败 -> 又跳回 `loop_hdr`……死循环直到宇宙终结！**

**正确破解之道（Fast-Path / Slow-Path 拓扑分离）**：
- 快路径循环（`.fast_loop_hdr`）：只负责在投机条件下高速空转：`speculate -> opt_trace -> commit -> jmp .fast_loop_hdr`。
- 慢路径兜底（`.slow_loop_hdr`）：`.recover` **必须跳转到完全不带 `speculate` 的原始未优化循环 `.slow_loop_hdr`**！一旦进入慢路径，要么老老实实按原始逻辑跑完剩余迭代（或者跑完 1 轮慢迭代推进进度后，再视情况尝试跳回快路径，但最稳妥的 AOT 缝合是直接留在慢路径安全跑完）。

下面这张 Graphviz 图直观对比了“错误缝合死循环”与“正确的 Fast/Slow 分离拓扑”：

```graphviz
digraph TraceStitchingTopology {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=10];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_bad {
    label="错误示范: .recover 跳回带 speculate 的循环头 -> 死循环!";
    style="rounded,dashed"; color="#dc2626"; bgcolor="#fef2f2";
    B_hdr [label="loop_hdr:\nspeculate -> guard cond .recover", fillcolor="#ffffff", color="#dc2626"];
    B_ok [label="commit -> jmp loop_hdr", fillcolor="#f0fdf4", color="#16a34a"];
    B_rec [label=".recover:\njmp loop_hdr", fillcolor="#fee2e2", color="#dc2626"];
    B_hdr -> B_ok [label="guard true"];
    B_ok -> B_hdr;
    B_hdr -> B_rec [label="guard false\n(变量已回滚)"];
    B_rec -> B_hdr [label="死循环!\n状态未前进，立刻再次失败", color="#dc2626", penwidth=2];
  }

  subgraph cluster_good {
    label="正确拓扑: Fast Loop 与 Slow Loop 彻底分离";
    style="rounded,dashed"; color="#16a34a"; bgcolor="#f0fdf4";
    G_fast [label="fast_loop_hdr:\nspeculate\nopt_trace + guards", fillcolor="#ffffff", color="#16a34a"];
    G_commit [label="commit\njmp fast_loop_hdr", fillcolor="#dcfce7", color="#16a34a"];
    G_rec [label=".recover:\n(自动回滚至 fast_loop_hdr 入口状态)", fillcolor="#fefce8", color="#ca8a04"];
    G_slow [label="slow_loop_hdr:\n原始未优化循环\n(br cond_loop .body .exit)", fillcolor="#eff6ff", color="#2563eb"];
    G_exit [label="loop_exit:\nprint acc; ret;", fillcolor="#f1f5f9", color="#475569"];

    G_fast -> G_commit [label="全部 guard 通过"];
    G_commit -> G_fast [label="下一轮高速迭代"];
    G_fast -> G_rec [label="任意 guard 失败\n(含循环结束 i==n)"];
    G_rec -> G_slow [label="安全兜底\n(永不再回死循环)"];
    G_slow -> G_slow [label="慢路径推进"];
    G_slow -> G_exit [label="循环结束"];
  }
}
```

### 5.2 正确性校验四件套

在编写完缝合器准备提交实验前，请对照下面 4 条逐一核查：
1. **活跃变量（Live-Out Variables）命名对齐**：优化器执行 DCE 时，必须把 Trace 结束之后（例如下一轮循环或 `.post_trace` 之后）还会用到的所有变量加入 `live_out` 集合！如果优化过程曾重命名过变量，在 `commit` 之前必须通过 `id` 指令映射回原变量名。
2. **Trace 内部自我覆盖不破坏恢复路径**：万一 Trace 里已经先修改了循环计数器 `i = i + 1`，后面紧接着另一个 `guard` 失败了怎么办？**不用担心！** 正因为有 `speculate` 保护，`guard` 失败会自动把 `i` 撤销回本轮迭代刚进入 `speculate` 时的原始值，交给 `.slow_loop_hdr` 从头重算这一轮！
3. **循环结束本身也可以是一个 Guard**：在上面的设计里，连 `i < n` 的循环退出条件都被我们变成了 `guard cond_loop .recover;`！跑满 1000 轮时，第 1001 轮的 `guard` 失败并跳转到 `.slow_loop_hdr`，慢路径检查 `i < n` 为假，顺理成章跳到 `.loop_exit` 打印最终结果！
4. **验证双路输入（Hot Input vs Cold Input）**：不仅要测“命中热路径的输入”能跑快且结果相同，更要故意构造“冷分支输入”甚至“跑了 500 轮热路径后第 501 轮突然变冷”的混合输入，确保 `guard` 回滚 100% 语义等价！

### 5.3 动手实验 3：端到端 AOT Trace-Based Optimizer（`03_end_to_end_trace_optimizer.py`）

下面这份完整的端到端程序串起了：**原程序执行采样录制 -> `Branch-to-Guard` 转换 -> 直线 Trace 优化 -> Fast/Slow CFG 缝合 -> 热/冷双路输入自动断言对比**。

```python
# 文件名: 03_end_to_end_trace_optimizer.py
# 功能: 完整的 Bril AOT Trace-Based Optimizer 端到端演示:
#   Stage 1: 带插桩运行原程序 (Profiling + Trace Recording)
#   Stage 2: 将热点区域条件分支转化为 Guard，并优化直线 Trace
#   Stage 3: Trace Stitching —— 安全缝合回原 CFG (规避无限回退死循环陷阱)
#   Stage 4: 用热路径输入 & 冷路径输入双路验证语义 100% 等价 + 动态指令数对比

import copy
from typing import Any, Dict, List, Set, Tuple


class BrilTraceVM:
    """支持 PC 级轨迹录制与 speculate/guard/commit 的 Bril 虚拟机"""

    def __init__(self, trace_start_label: str = None, trace_stop_label: str = None):
        self.trace_start_label = trace_start_label
        self.trace_stop_label = trace_stop_label
        self.recorded_trace: List[Tuple[int, Dict[str, Any]]] = []
        self.output: List[str] = []
        self.dyn_instrs = 0
        self.spec_commits = 0
        self.spec_aborts = 0

    def run(self, prog: Dict[str, Any], main_args: Dict[str, Any]) -> List[str]:
        fn = prog["functions"][0]
        instrs = fn["instrs"]
        labels = {ins["label"]: i for i, ins in enumerate(instrs) if "label" in ins}
        env_stack: List[Dict[str, Any]] = [dict(main_args)]
        self.output = []
        self.recorded_trace = []
        self.dyn_instrs = 0
        self.spec_commits = 0
        self.spec_aborts = 0

        recording = False
        trace_done = False

        def lookup(v: str) -> Any:
            for layer in reversed(env_stack):
                if v in layer:
                    return layer[v]
            raise KeyError(f"未定义变量: {v}")

        def assign(v: str, val: Any) -> None:
            env_stack[-1][v] = val

        pc = 0
        while pc < len(instrs):
            ins = instrs[pc]
            if "label" in ins:
                lbl = ins["label"]
                if not trace_done:
                    if lbl == self.trace_start_label and not recording:
                        recording = True
                    elif lbl == self.trace_stop_label and recording:
                        recording = False
                        trace_done = True
                pc += 1
                continue

            self.dyn_instrs += 1
            op = ins["op"]

            # 在执行指令前（记录实际走过的分支选择）
            if recording:
                rec_ins = copy.deepcopy(ins)
                if op == "br":
                    rec_ins["_taken"] = bool(lookup(ins["args"][0]))
                self.recorded_trace.append((pc, rec_ins))

            if op == "const":
                assign(ins["dest"], ins["value"])
                pc += 1
            elif op == "id":
                assign(ins["dest"], lookup(ins["args"][0]))
                pc += 1
            elif op in ("add", "sub", "mul", "lt", "gt", "eq", "le", "ge", "and", "or"):
                a, b = lookup(ins["args"][0]), lookup(ins["args"][1])
                ops = {
                    "add": a + b, "sub": a - b, "mul": a * b,
                    "lt": a < b, "gt": a > b, "eq": a == b,
                    "le": a <= b, "ge": a >= b,
                    "and": bool(a and b), "or": bool(a or b),
                }
                assign(ins["dest"], ops[op])
                pc += 1
            elif op == "not":
                assign(ins["dest"], not lookup(ins["args"][0]))
                pc += 1
            elif op == "print":
                assign_vals = [str(lookup(a)) for a in ins["args"]]
                self.output.append(" ".join(assign_vals))
                pc += 1
            elif op == "jmp":
                pc = labels[ins["labels"][0]]
            elif op == "br":
                cond = lookup(ins["args"][0])
                pc = labels[ins["labels"][0] if cond else ins["labels"][1]]
            elif op == "ret":
                break
            elif op == "speculate":
                env_stack.append({})
                pc += 1
            elif op == "commit":
                top = env_stack.pop()
                env_stack[-1].update(top)
                self.spec_commits += 1
                pc += 1
            elif op == "guard":
                if lookup(ins["args"][0]):
                    pc += 1
                else:
                    env_stack.pop()
                    self.spec_aborts += 1
                    pc = labels[ins["labels"][0]]
            else:
                raise ValueError(f"未知指令: {op}")
        return self.output


def build_trace_body(recorded: List[Tuple[int, Dict[str, Any]]], recover_label: str) -> List[Dict[str, Any]]:
    """将动态轨迹中的 jmp 去除、br 转化为 guard"""
    out: List[Dict[str, Any]] = []
    guard_id = 0
    for _, ins in recorded:
        op = ins["op"]
        if op == "jmp":
            # 直线 Trace 中无条件跳转已被直接展平，无需保留
            continue
        elif op == "br":
            cond = ins["args"][0]
            taken = ins["_taken"]
            if taken:
                out.append({"op": "guard", "args": [cond], "labels": [recover_label]})
            else:
                neg_var = f"__neg_g{guard_id}"
                guard_id += 1
                out.append({"op": "not", "type": "bool", "dest": neg_var, "args": [cond]})
                out.append({"op": "guard", "args": [neg_var], "labels": [recover_label]})
        else:
            clean = {k: v for k, v in ins.items() if k != "_taken"}
            out.append(clean)
    return out


def optimize_straight_trace(trace: List[Dict[str, Any]], live_out: Set[str]) -> List[Dict[str, Any]]:
    """对直线 Trace 执行常量折叠、冗余计算消除、冗余 Guard 消除与 DCE"""
    var_to_vn: Dict[str, int] = {}
    vn_to_const: Dict[int, Any] = {}
    vn_to_rep: Dict[int, str] = {}
    expr_to_vn: Dict[Tuple[Any, ...], int] = {}
    proven_true: Set[int] = set()
    next_vn = 0

    def new_vn() -> int:
        nonlocal next_vn
        v = next_vn
        next_vn += 1
        return v

    def get_vn(var: str) -> int:
        if var not in var_to_vn:
            v = new_vn()
            var_to_vn[var] = v
            vn_to_rep[v] = var
        return var_to_vn[var]

    def invalidate_var(dest: str) -> None:
        old_vn = var_to_vn.get(dest)
        if old_vn is not None and vn_to_rep.get(old_vn) == dest:
            other = [k for k, v in var_to_vn.items() if v == old_vn and k != dest]
            if other:
                vn_to_rep[old_vn] = other[0]
            else:
                for ek in [ek for ek, ev in expr_to_vn.items() if ev == old_vn]:
                    del expr_to_vn[ek]
                vn_to_rep.pop(old_vn, None)

    pass1: List[Dict[str, Any]] = []
    for ins in trace:
        op = ins["op"]
        if op == "guard":
            vn = get_vn(ins["args"][0])
            if vn in proven_true or vn_to_const.get(vn) is True:
                continue
            proven_true.add(vn)
            pass1.append(dict(ins, args=[vn_to_rep.get(vn, ins["args"][0])]))
            continue

        if op == "const":
            dest, val, typ = ins["dest"], ins["value"], ins["type"]
            key = ("const", typ, val)
            if key in expr_to_vn:
                vn = expr_to_vn[key]
                invalidate_var(dest)
                var_to_vn[dest] = vn
                pass1.append({"op": "id", "type": typ, "dest": dest, "args": [vn_to_rep[vn]]})
            else:
                invalidate_var(dest)
                vn = new_vn()
                expr_to_vn[key] = vn
                vn_to_const[vn] = val
                vn_to_rep[vn] = dest
                var_to_vn[dest] = vn
                pass1.append(ins)
            continue

        if op in ("add", "sub", "mul", "lt", "gt", "eq", "not"):
            dest = ins["dest"]
            args = ins["args"]
            arg_vns = [get_vn(a) for a in args]

            if all(v in vn_to_const for v in arg_vns):
                c = [vn_to_const[v] for v in arg_vns]
                folded = None
                if op == "not":
                    folded = not c[0]
                elif op == "add":
                    folded = c[0] + c[1]
                elif op == "sub":
                    folded = c[0] - c[1]
                elif op == "mul":
                    folded = c[0] * c[1]
                elif op == "lt":
                    folded = c[0] < c[1]
                elif op == "gt":
                    folded = c[0] > c[1]
                elif op == "eq":
                    folded = c[0] == c[1]
                if folded is not None:
                    typ = "bool" if isinstance(folded, bool) else ins.get("type", "int")
                    invalidate_var(dest)
                    key = ("const", typ, folded)
                    if key in expr_to_vn:
                        vn = expr_to_vn[key]
                        var_to_vn[dest] = vn
                        pass1.append({"op": "id", "type": typ, "dest": dest, "args": [vn_to_rep[vn]]})
                    else:
                        vn = new_vn()
                        expr_to_vn[key] = vn
                        vn_to_const[vn] = folded
                        vn_to_rep[vn] = dest
                        var_to_vn[dest] = vn
                        pass1.append({"op": "const", "type": typ, "dest": dest, "value": folded})
                    continue

            key = (op, tuple(arg_vns))
            if key in expr_to_vn:
                vn = expr_to_vn[key]
                invalidate_var(dest)
                var_to_vn[dest] = vn
                pass1.append({"op": "id", "type": ins.get("type", "int"), "dest": dest, "args": [vn_to_rep[vn]]})
            else:
                canon_args = [vn_to_rep[v] for v in arg_vns]
                invalidate_var(dest)
                vn = new_vn()
                expr_to_vn[key] = vn
                vn_to_rep[vn] = dest
                var_to_vn[dest] = vn
                pass1.append(dict(ins, args=canon_args))
            continue

        pass1.append(ins)

    needed = set(live_out)
    out_rev: List[Dict[str, Any]] = []
    for ins in reversed(pass1):
        op = ins["op"]
        dest = ins.get("dest")
        side_eff = op in ("guard", "print")
        if side_eff or (dest is not None and dest in needed):
            out_rev.append(ins)
            if dest is not None and not side_eff:
                needed.discard(dest)
            for a in ins.get("args", []):
                needed.add(a)
    out_rev.reverse()
    return out_rev


def make_branchy_loop_program() -> Dict[str, Any]:
    """
    构造一个带热/冷分支和冗余计算的循环程序:
    每轮循环根据 mode == 0 (热路径) 走复杂但可折叠的计算;
    若 mode != 0 (冷路径) 则走另一套逻辑。
    """
    return {
        "functions": [{
            "name": "main",
            "instrs": [
                {"op": "const", "type": "int", "dest": "acc", "value": 0},
                {"op": "const", "type": "int", "dest": "i", "value": 0},
                {"op": "const", "type": "int", "dest": "one", "value": 1},
                {"op": "const", "type": "int", "dest": "ten", "value": 10},
                {"op": "const", "type": "int", "dest": "zero", "value": 0},

                {"label": "loop_hdr"},
                {"op": "lt", "type": "bool", "dest": "cond_loop", "args": ["i", "n"]},
                {"op": "br", "args": ["cond_loop"], "labels": ["loop_body", "loop_exit"]},

                {"label": "loop_body"},
                {"op": "eq", "type": "bool", "dest": "is_hot1", "args": ["mode", "zero"]},
                {"op": "br", "args": ["is_hot1"], "labels": ["hot_path", "cold_path"]},

                {"label": "hot_path"},
                {"op": "const", "type": "int", "dest": "c2", "value": 2},
                {"op": "const", "type": "int", "dest": "c5", "value": 5},
                {"op": "mul", "type": "int", "dest": "k1", "args": ["c2", "c5"]},       # 2*5=10
                {"op": "add", "type": "int", "dest": "k2", "args": ["k1", "c2"]},       # 12
                {"op": "eq", "type": "bool", "dest": "is_hot2", "args": ["mode", "zero"]},  # 冗余判断!
                {"op": "br", "args": ["is_hot2"], "labels": ["hot_finish", "cold_path"]},

                {"label": "hot_finish"},
                {"op": "add", "type": "int", "dest": "acc", "args": ["acc", "k2"]},
                {"op": "jmp", "labels": ["loop_latch"]},

                {"label": "cold_path"},
                {"op": "add", "type": "int", "dest": "acc", "args": ["acc", "ten"]},
                {"op": "add", "type": "int", "dest": "acc", "args": ["acc", "one"]},

                {"label": "loop_latch"},
                {"op": "add", "type": "int", "dest": "i", "args": ["i", "one"]},
                {"op": "jmp", "labels": ["loop_hdr"]},

                {"label": "loop_exit"},
                {"op": "print", "args": ["acc"]},
                {"op": "ret"},
            ],
        }]
    }


def stitch_trace_into_program(orig_prog: Dict[str, Any], opt_trace: List[Dict[str, Any]]) -> Dict[str, Any]:
    """
    Trace Stitching:
    将原程序的 loop_hdr -> loop_latch 替换为:
      fast_loop_hdr: speculate -> opt_trace -> commit -> jmp fast_loop_hdr
      recover (guard 失败): 直接落入原始未优化版本 slow_loop_hdr 执行!
    """
    new_prog = copy.deepcopy(orig_prog)
    instrs = new_prog["functions"][0]["instrs"]

    hdr_idx = next(i for i, ins in enumerate(instrs) if ins.get("label") == "loop_hdr")
    prefix = instrs[:hdr_idx]
    slow_loop = instrs[hdr_idx:]

    slow_loop[0]["label"] = "slow_loop_hdr"
    for ins in slow_loop:
        if ins.get("op") == "jmp" and ins["labels"][0] == "loop_hdr":
            ins["labels"][0] = "slow_loop_hdr"

    fast_block = [
        {"label": "fast_loop_hdr"},
        {"op": "speculate"},
        *opt_trace,
        {"op": "commit"},
        {"op": "jmp", "labels": ["fast_loop_hdr"]},
        {"label": "recover"},
    ]

    new_prog["functions"][0]["instrs"] = prefix + fast_block + slow_loop
    return new_prog


if __name__ == "__main__":
    orig_prog = make_branchy_loop_program()

    # Step 1: Profiling 运行，截取单轮热迭代 (loop_hdr -> loop_latch)
    vm_prof = BrilTraceVM(trace_start_label="loop_hdr", trace_stop_label="loop_latch")
    vm_prof.run(orig_prog, {"n": 1000, "mode": 0})
    raw_iter_trace = build_trace_body(vm_prof.recorded_trace, recover_label="recover")
    raw_iter_trace.append({"op": "add", "type": "int", "dest": "i", "args": ["i", "one"]})

    # Step 2: 优化直线 Trace (live_out 包含跨迭代活跃变量 acc, i)
    opt_iter_trace = optimize_straight_trace(raw_iter_trace, live_out={"acc", "i"})

    print(f"单轮循环原始动态执行指令数: {len(vm_prof.recorded_trace) + 2}")
    print(f"单轮优化后 Trace 指令数 (含 guard): {len(opt_iter_trace)}")
    for ins in opt_iter_trace:
        print(" ", ins)

    # Step 3: Stitch 缝合回原程序
    opt_prog = stitch_trace_into_program(orig_prog, opt_iter_trace)

    # Step 4: 双路验证 (热路径 mode=0 与 冷路径 mode=1)
    vm_orig = BrilTraceVM()
    vm_opt = BrilTraceVM()

    out_orig_hot = vm_orig.run(orig_prog, {"n": 1000, "mode": 0})
    dyn_orig_hot = vm_orig.dyn_instrs
    out_opt_hot = vm_opt.run(opt_prog, {"n": 1000, "mode": 0})
    dyn_opt_hot = vm_opt.dyn_instrs

    print("\n=== 热路径对比 (n=1000, mode=0) ===")
    print(f"原程序输出: {out_orig_hot}, 动态指令数: {dyn_orig_hot}")
    print(f"优化后输出: {out_opt_hot}, 动态指令数: {dyn_opt_hot} "
          f"(commits={vm_opt.spec_commits}, aborts={vm_opt.spec_aborts}, "
          f"指令削减 {(1 - dyn_opt_hot / dyn_orig_hot) * 100:.1f}%)")

    out_orig_cold = vm_orig.run(orig_prog, {"n": 1000, "mode": 1})
    dyn_orig_cold = vm_orig.dyn_instrs
    out_opt_cold = vm_opt.run(opt_prog, {"n": 1000, "mode": 1})
    dyn_opt_cold = vm_opt.dyn_instrs

    print("\n=== 冷路径回滚验证 (n=1000, mode=1，预期触发 1 次 guard abort 后安全退回慢路径) ===")
    print(f"原程序输出: {out_orig_cold}, 动态指令数: {dyn_orig_cold}")
    print(f"优化后输出: {out_opt_cold}, 动态指令数: {dyn_opt_cold} "
          f"(commits={vm_opt.spec_commits}, aborts={vm_opt.spec_aborts})")
    assert out_orig_hot == out_opt_hot and out_orig_cold == out_opt_cold
    print("\n[断言通过] 热路径与冷回滚路径语义 100% 等价！")
```

实测运行输出：

```text
单轮循环原始动态执行指令数: 14
单轮优化后 Trace 指令数 (含 guard): 7
  {'op': 'lt', 'type': 'bool', 'dest': 'cond_loop', 'args': ['i', 'n']}
  {'op': 'guard', 'args': ['cond_loop'], 'labels': ['recover']}
  {'op': 'eq', 'type': 'bool', 'dest': 'is_hot1', 'args': ['mode', 'zero']}
  {'op': 'guard', 'args': ['is_hot1'], 'labels': ['recover']}
  {'op': 'const', 'type': 'int', 'dest': 'k2', 'value': 12}
  {'op': 'add', 'type': 'int', 'dest': 'acc', 'args': ['acc', 'k2']}
  {'op': 'add', 'type': 'int', 'dest': 'i', 'args': ['i', 'one']}

=== 热路径对比 (n=1000, mode=0) ===
原程序输出: ['12000'], 动态指令数: 14009
优化后输出: ['12000'], 动态指令数: 10012 (commits=1000, aborts=1, 指令削减 28.5%)

=== 冷路径回滚验证 (n=1000, mode=1，预期触发 1 次 guard abort 后安全退回慢路径) ===
原程序输出: ['11000'], 动态指令数: 8009
优化后输出: ['11000'], 动态指令数: 8014 (commits=0, aborts=1)

[断言通过] 热路径与冷回滚路径语义 100% 等价！
```

> [!TIP]
> **思考：还能让动态指令数进一步腰斩吗？**
> 观察上面的输出，`opt_iter_trace` 里还有一条 `k2 = const 12` 每轮都在重复执行，且每次迭代都要跑一次 `speculate`、`commit`、`jmp`（共 3 条框架指令）。如果我们在 Stitch 时执行 **循环展开（Trace Unrolling，例如把 Trace 复制展开 4 次或 8 次后再包上一对 `speculate ... commit`）**：
> - `k2 = const 12` 和 `mode == 0` 的判断因为不随 `i` 变化，会被 LVN 与冗余 Guard 消除直接**全部折叠成 1 次**！
> - `speculate`/`commit`/`jmp` 的分摊开销直接降低 **4~8 倍**！这就是真实 Tracing JIT（如 LuaJIT）在循环上跑得飞快的核心秘密之一。

### 5.4 动手实验 4（进阶）：用 Undo Log 为堆内存写（`store`）补全事务回滚能力

课程视频最后留下了一个颇有挑战性的延伸课题：**如果你真的想让优化器支持包含堆内存修改（`store`）的 Trace，该怎么填平 `speculate` 不回滚内存的坑？**

工业界和数据库系统有两种经典做法：
1. **Write Buffer（重做写缓冲 / Shadow Heap）**：投机期间的 `store` 先不改真堆内存，而是写进一个临时字典；`load` 时先查临时字典再查真堆；`commit` 时统一刷入真堆。
2. **Undo Log（撤销日志）**：写内存照样直接写进真堆（热路径零查表开销！），但在每次 `store ptr new_val` 之前，先把旧值 `old_val = load ptr` 备份到一个外层影子/持久变量里（或专用栈），并在 `.recover:` 恢复路径里按**逆序（LIFO）**把旧值 `store` 回去！

```graphviz
digraph HeapUndoLog {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="monospace", fontsize=10];
  edge [fontname="sans-serif", fontsize=10];

  Broken [label="直接 store (无事务保护)\n\nspeculate;\nx = 999;\nstore ptr x;  <-- 直接改全局堆!\nguard false .recover;\n\n结果: x 回滚为 5\n但 *ptr 永远变成 999 (脏内存泄漏!)", fillcolor="#fef2f2", color="#dc2626"];

  Safe [label="Undo Log 撤销日志保护\n\n__old = load ptr; <-- 写前备份 100\nspeculate;\nx = 999;\nstore ptr x;\nguard false .recover;\n\n.recover:\nstore ptr __old; <-- 逆序写回 100!\n结果: (x=5, *ptr=100) 完美还原!", fillcolor="#f0fdf4", color="#16a34a"];
}
```

运行下面的 `04_memory_stm_undo_log.py`，亲眼验证堆内存泄漏 Bug 与 Undo Log 修复效果：

```python
# 文件名: 04_memory_stm_undo_log.py
# 功能: 演示 Bril 堆内存扩展 (alloc / load / store) 与 speculate 的交互陷阱:
#   1. 原生 speculate 只回滚局部变量栈，不回滚堆内存 -> Guard 失败导致"脏内存泄漏"!
#   2. 通过软件事务内存 Undo Log (撤销日志) 在 recover 路径恢复旧内存值，保证事务原子性。

from typing import Any, Dict, List


class BrilMemorySpecVM:
    """带堆内存 (heap) 与 speculate/guard/commit 的最小 Bril 扩展模型"""

    def __init__(self):
        self.heap: Dict[int, Any] = {}
        self.next_addr = 1000

    def run(self, instrs: List[Dict[str, Any]]) -> List[str]:
        labels = {ins["label"]: i for i, ins in enumerate(instrs) if "label" in ins}
        env_stack: List[Dict[str, Any]] = [{}]
        out: List[str] = []

        def lookup(v: str) -> Any:
            for layer in reversed(env_stack):
                if v in layer:
                    return layer[v]
            raise KeyError(v)

        def assign(v: str, val: Any) -> None:
            env_stack[-1][v] = val

        pc = 0
        while pc < len(instrs):
            ins = instrs[pc]
            if "label" in ins:
                pc += 1
                continue
            op = ins["op"]
            if op == "const":
                assign(ins["dest"], ins["value"])
                pc += 1
            elif op == "alloc":
                addr = self.next_addr
                self.next_addr += 1
                self.heap[addr] = 0
                assign(ins["dest"], addr)
                pc += 1
            elif op == "load":
                assign(ins["dest"], self.heap[lookup(ins["args"][0])])
                pc += 1
            elif op == "store":
                # 关键: 直接修改全局堆内存，不受 env_stack 影子栈隔离！
                self.heap[lookup(ins["args"][0])] = lookup(ins["args"][1])
                pc += 1
            elif op == "print":
                out.append(" ".join(str(lookup(a)) for a in ins["args"]))
                pc += 1
            elif op == "speculate":
                env_stack.append({})
                pc += 1
            elif op == "commit":
                top = env_stack.pop()
                env_stack[-1].update(top)
                pc += 1
            elif op == "guard":
                if lookup(ins["args"][0]):
                    pc += 1
                else:
                    env_stack.pop()
                    pc = labels[ins["labels"][0]]
            elif op == "ret":
                break
        return out


def demo_broken_heap_rollback() -> List[str]:
    """反例: 投机区内直接 store 堆内存，guard 失败后局部变量 x 回滚了，但堆内存被永久污染！"""
    vm = BrilMemorySpecVM()
    prog = [
        {"op": "alloc", "dest": "ptr"},
        {"op": "const", "dest": "init_v", "value": 100},
        {"op": "store", "args": ["ptr", "init_v"]},
        {"op": "const", "dest": "x", "value": 5},
        {"op": "const", "dest": "cond", "value": False},

        {"op": "speculate"},
        {"op": "const", "dest": "x", "value": 999},          # 局部变量修改（会被回滚）
        {"op": "store", "args": ["ptr", "x"]},              # 堆内存修改（不会被原生 guard 回滚！）
        {"op": "guard", "args": ["cond"], "labels": ["recover"]},
        {"op": "commit"},
        {"op": "ret"},

        {"label": "recover"},
        {"op": "load", "dest": "mem_val", "args": ["ptr"]},
        {"op": "print", "args": ["x", "mem_val"]},
        {"op": "ret"},
    ]
    return vm.run(prog)


def demo_undo_log_safe_rollback() -> List[str]:
    """正解: 在覆盖堆地址前把旧值记入独立撤销变量 (Undo Log)，在 recover 处按序还原！"""
    vm = BrilMemorySpecVM()
    prog = [
        {"op": "alloc", "dest": "ptr"},
        {"op": "const", "dest": "init_v", "value": 100},
        {"op": "store", "args": ["ptr", "init_v"]},
        {"op": "const", "dest": "x", "value": 5},
        {"op": "const", "dest": "cond", "value": False},

        # 在进入 speculate 前（或保存到只读外层快照变量）记录 Undo Log
        {"op": "load", "dest": "__undo_ptr_old", "args": ["ptr"]},

        {"op": "speculate"},
        {"op": "const", "dest": "x", "value": 999},
        {"op": "store", "args": ["ptr", "x"]},
        {"op": "guard", "args": ["cond"], "labels": ["recover"]},
        {"op": "commit"},
        {"op": "ret"},

        {"label": "recover"},
        # 显式重放 Undo Log，恢复堆内存到进入投机前的快照值 100！
        {"op": "store", "args": ["ptr", "__undo_ptr_old"]},
        {"op": "load", "dest": "mem_val", "args": ["ptr"]},
        {"op": "print", "args": ["x", "mem_val"]},
        {"op": "ret"},
    ]
    return vm.run(prog)


if __name__ == "__main__":
    print("反例（无 Undo Log）输出 [x, *ptr]:", demo_broken_heap_rollback(),
          "<-- x 回滚为 5，但堆内存 *ptr 残留脏数据 999!")
    print("正解（带 Undo Log）输出 [x, *ptr]:", demo_undo_log_safe_rollback(),
          "<-- x 与堆内存 *ptr 均完整恢复为 (5, 100)!")
```

实测运行输出：

```text
反例（无 Undo Log）输出 [x, *ptr]: ['5 999'] <-- x 回滚为 5，但堆内存 *ptr 残留脏数据 999!
正解（带 Undo Log）输出 [x, *ptr]: ['5 100'] <-- x 与堆内存 *ptr 均完整恢复为 (5, 100)!
```

> [!WARNING]
> **注意 Undo Log 的写入顺序**：在实验 4 中我们故意把 `__undo_ptr_old = load ptr` 放在 `speculate` **之前**（或者放在一个专门的不可回滚撤销区里）。因为如果你在 `speculate` **之后**才去定义局部变量保存旧值，`guard` 失败时这个局部变量自己也会被 `env_stack.pop()` 销毁掉！想一想：如果在循环里有很多次未知次数的 `store` 怎么办？那就必须把 Undo Log 存进同样**不会被局部变量栈回滚的堆数组里**（例如一段预先分配好的 Undo Ring Buffer）！

---

## 六、全景视野：Bril AOT Trace Optimizer vs 工业级 Tracing JIT

学完 Bril 的 `speculate`/`guard`/`commit` 实现后，我们把它和真正的工业界引擎（LuaJIT、PyPy、Firefox TraceMonkey）放在同一张表里做一次全景对比，你会瞬间看清“教学原型”与“工业生产”之间到底隔着哪些桥梁：

| 对比维度 | Bril AOT Trace Optimizer (CS6120) | 工业级 Tracing JIT (LuaJIT / PyPy / TraceMonkey) |
| :--- | :--- | :--- |
| **优化发生时机** | **离线 AOT**：先跑一次采集 Trace，离线重写 IR 再运行 | **在线 JIT**：运行时发现热点当场录制、当场编译进内存立即切换 |
| **Trace 载体** | Bril 文本 / JSON IR（插入 `speculate` / `guard` / `commit`） | 专用 SSA Trace IR（如 LuaJIT IR），最终降级为 x86-64 / ARM64 机器码 |
| **回滚 / 去优化机制** | 虚拟机环境栈自动丢弃 Shadow Map，跳到 `.recover` | **Snapshotting + Deoptimization**：由 Snapshots 元数据把 CPU 物理寄存器恢复为解释器栈帧 |
| **侧出口（Side Exit）演化** | 单次 `guard` 失败直接退回未优化慢路径 | 若同一个 `guard` 失败次数变高（变热），触发 **Trace Tree / Trace Stitching** 嫁接一条二级热轨迹！ |
| **内存与副作用** | 需手工规避 `print`/`store`，或自建 Undo Log | 借助**分配下沉（Allocation Sinking）**延后堆分配，仅在侧出口才真正向堆分配对象 |
| **工程复杂度** | 极低（约 200~400 行 Python/TS 代码即可跑通完整闭环） | 极高（数万行 C/汇编，含寄存器分配、GC 安全点、W^X、ICache 刷新） |

---

## 七、课程实战自查清单、八道高阶思考题与术语对照表

### 7.1 动手完成 CS6120 Trace Optimizer 作业的自查清单

如果你正在亲手做 Cornell CS6120 的这个任务（利用原生 `brili.ts` + `bril2json` + `bril2txt`），请按下面 6 步推进，切忌一口吃成胖子：

1. **验证基础工具**：写一个最小 `test.bril` 手动包含 `speculate;`、`guard`、`commit;`，用 `bril2json < test.bril | brili` 确认环境安装正确且能看到回滚效果。
2. **改造 `brili.ts`**：打开 `tsc --watch`，在 `evalInstr` 最上方用 `console.error(JSON.stringify(instr))`（或写文件）导出执行指令流，并用 `bril2json < test.bril | node dist/brili.js` 验证确实打印出了 JSON 指令。
3. **设计最简 Tracer**：先别追求完美自动化，先实现“从循环头/函数入口录制，遇到循环闭合、副作用（`print`/`store`）或达到最大长度就停止”，并正确把 `br` 转为 `guard`（注意 `taken == false` 时要插 `not`！）。
4. **先跑通“空优化缝合（Identity Stitching）”**：先不做任何优化，直接把录好的 Trace 套上 `speculate ... commit` 缝回原程序，确保热路径和冷路径在所有官方 Benchmark 上语义 **100% 一致**且没有死循环。
5. **加上核心 Trace 优化 Pass**：打开常量折叠、LVN/CSE、冗余 Guard 消除和 DCE（记得保护 `live_out` 变量和不可逆副作用）。
6. **跑基准测试对比动态指令数**：使用 `brili -p`（Bril 解释器自带的 Dynamic Instruction Profiling 开关）统计优化前后 `total_dyn_inst` 的下降比例！

---

### 7.2 八道高阶思考题（附深度解析）

1. **为什么 `brili.ts` 里不建议直接用 `console.log(JSON.stringify(instr))` 来导出 Trace？**
   > **解析**：`console.log` 默认输出到标准输出流 `stdout`，这会和 Bril 程序本身的 `print` 指令输出混杂在一起，导致后续自动化测试对比程序输出时全部失败。正确做法是输出到 `stderr`（`console.error`）或独立文件。

2. **如果 Trace 在转换 `br cond .then .else` 时录到的是假分支（`.else`），直接写 `guard cond .recover;` 会发生什么灾难？**
   > **解析**：`guard` 的语义是“条件为 `true` 放行，为 `false` 中止回滚”。热路径走的是 `cond == false` 的 `.else` 分支，如果直接写 `guard cond .recover;`，热路径每次跑到这里都会直接触发回滚，永远走不到优化代码！必须先插入 `neg: bool = not cond;`，再执行 `guard neg .recover;`。

3. **为什么嵌套投机中，内层的 `commit;` 执行完之后，结果依然可能被外层的 `guard` 撤销？**
   > **解析**：因为 `brili` 使用栈式环境（`envStack`）。内层 `commit` 只是把栈顶第 $k$ 层的修改合并进第 $k-1$ 层（外层影子环境），此时修改尚未抵达第 0 层的真实架构状态。只要外层后续 `guard` 失败，第 $k-1$ 层整体被弹出销毁，所有修改便一起化为乌有。

4. **在 Trace Stitching 中，如果循环的快路径 `guard` 失败并跳转到 `.recover`，为什么 `.recover` 绝不能立即跳回带 `speculate` 的快路径头部？**
   > **解析**：因为 `guard` 失败的瞬间，本轮投机期间的所有变量更新（包括循环计数器 `i = i + 1`）都已经被回滚到了进入 `speculate` 前的原点！如果 `.recover` 直接跳回 `speculate`，程序状态没有任何前进，会立刻再次触发一模一样的 `guard` 失败，形成**无限回退死循环**。必须先在不含 `speculate` 的慢路径完成本轮迭代（甚至跑完循环）。

5. **为什么说“消除汇合点（Join Point）”是 Trace 比普通基本块（Basic Block）更容易做深层优化的根本原因？**
   > **解析**：在普通 CFG 中，每当 `if/else` 两条路重新汇合，变量可能来自不同路径的不同值（需要插入 $\phi$ 节点或保守取并集），从而打断常量传播和 LVN。而 Trace 是单入口、多退出的直线路径，没有任何侧面合流，沿着路径向下推演时所有的信息都是精确且累积的，等价于把十几个基本块融合成了一个超大基本块。

6. **假设你的 Trace 中包含一条 `print x;` 语句，你能否把一条位于 `print x;` 之后的 `guard cond .recover;` 提升（Hoist）到 `print x;` 之前？反过来，能把 `guard` 降级到 `print x;` 之后吗？**
   > **解析**：把 `guard` **提前**到 `print x;` 之前通常是**安全且有益的**（如果 `cond` 早就计算好），因为这样一旦 `cond` 为假，能在打印发生之前及时中止，避免产生无法撤销的副作用输出（但要注意如果原程序语义在 `cond` 为假时本来就会在冷路径打印不同的东西，提前到慢路径依然会保证打印正确）；反之，**绝不能把 `guard` 推迟（Sink）到 `print` 之后**，否则本该回滚不打印的投机路径会把废话先打印到屏幕上，造成不可逆的语义破坏！

7. **如果优化器在 Trace 里把某个变量 `tmp` 的值算完后直接覆盖写入了全局变量 `x`（但在后面还有一条 `guard`），当那条 `guard` 失败时，会不会破坏慢路径读取的 `x`？**
   > **解析**：**不会！** 这正是 Bril 投机扩展最省心的地方——只要 `x` 是普通的 Bril 局部变量（而不是堆内存里的 `*ptr`），所有在 `speculate` 之后对 `x` 的覆写全都落在栈顶影子映射里。一旦后续 `guard` 失败，栈顶影子映射被整层丢弃，跳回 `.recover` 后看到的 `x` 依然是进入 `speculate` 前的原值。

8. **假如一段程序在 Profiling 期间走的都是路径 A，正式运行时有 50% 走路径 A、50% 走路径 B（分支不可预测，高度随机），此时启用本文的 Trace Optimizer 性能会变快还是变慢？**
   > **解析**：**很可能变慢！** 因为在 50% 的迭代里，快路径跑了一半都会撞上 `guard` 失败，触发“执行投机指令 + 压栈 + 丢弃 + 跳回慢路径从头重跑这一轮”的**双重执行惩罚（Bailout Overhead）**。在真实 JIT（如 LuaJIT / HotSpot）中，遇到这种高度随机的“摇摆分支（Bimorphic/Megamorphic Branch）”，会通过**侧出口二次录制（Trace Linking / Tree）**或**去优化风暴熔断器（Deopt Hysteresis）**放弃对该分支投机。

---

### 7.3 关键术语英汉对照表 & 经典参考资料

| 英文术语 | 中文译名 |
| :--- | :--- |
| Speculative Execution Extension | 投机执行扩展（`speculate` / `guard` / `commit`） |
| Architectural State vs Shadow State | 架构状态 vs 影子状态（草稿状态） |
| Rollback / Abort / Bailout | 回滚 / 中止 / 紧急退出 |
| Superblock / Trace | 超级块 / 执行轨迹（单入口多出口直线块） |
| Branch Inversion (Branch-to-Guard) | 分支倒置（将动态条件分支转换为 Guard） |
| Trace Stitching | 轨迹缝合 |
| Side-Effect Barrier | 副作用屏障 |
| Redundant Guard Elimination | 冗余守卫消除 |
| Guard Hoisting | 守卫提升 |
| Undo Log / Write Buffer | 撤销日志 / 写缓冲（软件事务内存回滚机制） |
| Infinite Bailout Loop | 无限回退死循环 |

**经典参考资料**：
1. Cornell CS6120: [Lesson 12 — Dynamic Compilers & Tracing via Speculation](https://www.cs.cornell.edu/courses/cs6120/2020fa/lesson/12/)
2. Bril 官方文档：[Speculative Execution Extension (`speculate`, `commit`, `guard`)](https://capra.cs.cornell.edu/bril/lang/spec.html)
3. Bala et al. (PLDI 2000): *Dynamo: A Transparent Dynamic Optimization System*（动态轨迹选择与 NET 算法鼻祖论文）
4. Gal et al. (PLDI 2009): *Trace-Based Just-in-Time Type Specialization for Dynamic Languages*（Mozilla TraceMonkey 与 Trace Tree 经典论文）
