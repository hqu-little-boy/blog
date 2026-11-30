---
author: hqu-little-boy
pubDatetime: 2026-11-30T06:30:00Z
title: 从状态机模型到系统启动：零基础读懂 CPU Reset、多核并发不确定性、BIOS/UEFI 固件与中断机制
featured: false
draft: false
tags:
  - 操作系统
  - 计算机体系结构
  - 状态机
  - 固件启动
  - 并发编程
  - 教程
description: 面向初学者的计算机系统底层原理与启动全景教程。在每个专业名词首次出现时给出通俗解释与前置术语速查表，结合多张 Graphviz 与 Mermaid 可视化图表，系统讲解计算机系统的状态机抽象、四大指令类型与 x86 CPU Reset 初始状态；剖析多处理器共享内存架构、NUMA 与状态迁移的非确定性（并发竞态根源）；梳理固件从传统 BIOS（16 位实模式、640K 限制、IVT 中断服务）到现代 UEFI 的演进与三大职责；完整还原 x86/MBR 从 0xFFFF0 复位到 0x7C00 引导扇区加载及中断/系统调用处理全链路；最后附带 4 份可编译运行的 C++17 模拟实验代码与实测输出。
---

> **导读**：学习操作系统与计算机体系结构时，初学者最容易迷失在各种看似零散的硬件细节里：寄存器、内存、多核并发、BIOS/UEFI、`0x7C00` 引导扇区、中断向量表……它们之间到底是什么关系？
>
> 其实，只要抓住一条核心主线就能把它们全部串起来——**计算机本质上是一台由硬件手册严格定义的“状态机”**：
>
> 1. **单核时代**：计算机按“当前状态 $\xrightarrow{\text{执行指令}}$ 下一个状态”确定地运转；而开机通电那一刻的 **CPU Reset（处理器复位）**，就是这台状态机的**初始状态 $S_0$**。
> 2. **多核时代**：多个 CPU 共享同一块物理内存，每一步该轮到谁执行、谁先响应外部事件不再唯一确定，状态机从“单线剧本”变成“多叉树”，这正是**并发程序充满竞态与随机性**的根本原因。
> 3. **开机启动与中断**：CPU 刚复位时内存里空空如也，必须靠固化在主板芯片里的**固件（BIOS/UEFI）**迈出第一步，校验并把磁盘里的操作系统引导扇区搬进内存 `0x7C00`；而在操作系统运行起来之后，**中断与系统调用**则像状态机上的“安全切换开关”，让用户程序与内核之间能够有序交接控制权。
>
> 为了照顾**零基础初学者**，本文在每一个专业名词首次出现时都会附带通俗解释，并在关键环节穿插 **Graphviz** 与 **Mermaid** 可视化图解，最后提供 **4 份亲测编译通过的 C++17 模拟实验**，帮你把抽象概念真正跑在自己电脑上。

---

## 零、初学者前置核心名词速查表

在正式进入第一章之前，建议先花 1 分钟浏览下面这张“行军词典”。正文中第一次遇到这些术语时，我们还会结合具体场景再展开讲解：

| 术语 / 缩写           | 英文全称                              | 通俗解释                                                                                                                                       |
| :-------------------- | :------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------- |
| **状态机**            | State Machine                         | 用“当前所处状态”和“状态之间如何跳转”来描述系统行为的数学模型，就像棋盘局面加上每一步走棋规则。                                                 |
| **寄存器**            | Register                              | 焊在 CPU 内部、容量极小（几十到几百字节）但读写速度极快的“随身草稿格”，用来存放当前正在算的数据和关键控制信息。                                |
| **PC / IP**           | Program Counter / Instruction Pointer | **程序计数器 / 指令指针**：CPU 里的“阅读书签”，记录下一条即将执行指令的内存地址。x86 架构中 16 位模式下叫 `IP`，32 位叫 `EIP`，64 位叫 `RIP`。 |
| **DRAM（内存）**      | Dynamic Random-Access Memory          | 我们常说的“内存条”（主存），断电后数据会丢失，容量远大于寄存器，供 CPU 和所有程序临时存放代码与数据。                                          |
| **MMU**               | Memory Management Unit                | **内存管理单元**：负责把软件看到的“虚拟地址”翻译成物理内存条上的“物理地址”，并提供内存隔离保护的硬件模块。                                     |
| **Cache（缓存）**     | CPU Cache                             | 夹在高速 CPU 与较慢内存之间的小容量“高速中转站”，把刚用过或即将用到的数据提前存近一点以加速访问。                                              |
| **特权级**            | Privilege Level                       | CPU 划分的“安全权限等级”（x86 分为 Ring 0 到 Ring 3）。**最高特权级（Ring 0）**可执行任意硬件指令；普通应用程序运行在低特权级（Ring 3）。      |
| **NUMA**              | Non-Uniform Memory Access             | **非均匀内存访问**：多颗 CPU 插在不同插槽上时，每颗 CPU 访问自己身边的“本地内存”很快，访问另一颗 CPU 身边的“远端内存”较慢的架构。              |
| **固件（Firmware）**  | Firmware                              | 烧录在主板只读存储器（ROM/Flash）里的底层程序，断电不会丢失，是 CPU 上电复位后执行的第一段软件（如 BIOS、UEFI）。                              |
| **中断向量表（IVT）** | Interrupt Vector Table                | 一张记录“几号中断对应哪段处理程序地址”的通讯录。早期 x86 实模式下位于内存最开头（`0x00000`–`0x003FF`），共 256 个表项。                        |
| **MBR**               | Master Boot Record                    | **主引导记录**：传统分区磁盘最开头的第 1 个扇区（大小固定 **512 字节**），存放最早期的引导加载程序和分区表，末尾带有 `0x55AA` 校验标记。       |
| **系统调用**          | System Call (`SYSCALL` / `INT 0x80`)  | 普通应用程序无法直接操作磁盘和网卡时，主动向操作系统内核“递交申请单”的受控入口机制。                                                           |

下面是全篇的知识全景路线图：

```mermaid
flowchart TD
    Root["计算机系统核心脉络：从状态机到系统启动"] --> C1["第一章：单核状态机模型<br/>状态=寄存器+内存 | 四大指令类型 | CPU Reset"]
    Root --> C2["第二章：多处理器系统<br/>共享内存与 NUMA | 迁移不确定性与并发竞态"]
    Root --> C3["第三章：固件 Firmware<br/>ROM/Flash 首段代码 | BIOS 到 UEFI 演进 | 三大职责"]
    Root --> C4["第四章：x86/MBR 启动与中断闭环<br/>0xFFFF0 → POST → 0x7C00 → 内核与 IVT 中断"]
    Root --> C5["第五章：4 份 C++17 动手模拟实验<br/>状态机 / 多核竞态 / BIOS 引导 / 中断分发"]

    C1 --> C2
    C1 --> C3
    C3 --> C4
    C2 --> C5
    C4 --> C5

    style Root fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style C1 fill:#f0fdf4,stroke:#16a34a
    style C2 fill:#fefce8,stroke:#ca8a04
    style C3 fill:#fff7ed,stroke:#ea580c
    style C4 fill:#f3e8ff,stroke:#9333ea
    style C5 fill:#ecfeff,stroke:#0891b2
```

---

## 一、计算机系统的状态机模型

### 1.1 基本模型：把一台电脑抽象成状态与迁移

在写程序时，我们很容易把计算机想得过于神秘。实际上，从最底层硬件的视角来看，一台单处理器计算机可以被精确地建模为一台**状态机（State Machine）**——也就是一个由“当前所有数据快照”和“每次往前走一步的规则”组成的系统：

- **状态（State）** $=$ **处理器寄存器（Registers）的当前值** $+$ **内存（Memory）的当前全部内容**。
  - **寄存器**是 CPU 内部用来暂存运算数据、程序地址和标志位的“小抽屉”；
  - **内存**是存放程序指令和运行数据的“大仓库”。只要把某一瞬间所有寄存器和所有内存单元的比特（`0` 和 `1`）全部抄录下来，计算机的“此刻状态”就被完全定格了。
- **状态迁移（Transition）** $=$ **CPU 执行一条指令**。每次迁移都严格遵循经典的指令周期三步曲：
  1. **取指（Fetch）**：根据**程序计数器（PC，Program Counter）**里保存的地址，从内存中取出一条机器指令；
  2. **译码（Decode）**：分析这条指令的操作码（要做什么）和操作数（用谁来算）；
  3. **执行（Execute）**：完成计算、读写内存或修改控制流，并更新 `PC` 指向下一条指令，从而让系统进入一个全新的状态。

```mermaid
stateDiagram-v2
    direction LR
    [*] --> S0: CPU Reset 上电复位
    S0: 状态 S₀<br/>(初始寄存器 + 初始内存)
    S1: 状态 S₁<br/>(寄存器/内存局部更新, PC 前进)
    S2: 状态 S₂<br/>(继续更新状态)
    Sn: 后续状态 ...

    S0 --> S1: 执行第 1 条指令<br/>(取指 → 译码 → 执行)
    S1 --> S2: 执行第 2 条指令<br/>(取指 → 译码 → 执行)
    S2 --> Sn: 持续执行指令流
```

> [!TIP] 为什么“状态机视角”如此重要？
> 当你把程序调试（单步调试 `step`）、虚拟机快照（Snapshot）、操作系统进程切换（保存/恢复上下文）放到状态机模型下看时，它们瞬间就统一了：**单步调试**就是观察每次状态迁移；**保存快照**就是把当前“寄存器 + 内存”打包存盘；**进程切换**就是把一套状态搬走、换另一套状态放进 CPU！

---

### 1.2 指令的四大类型：状态迁移能触达哪里？

既然状态迁移是由“执行一条指令”触发的，那么指令能改写哪些地方呢？按作用范围，CPU 指令可以清晰地分为四大类：

| 指令类型            | 作用范围                          | 典型汇编示例        | 初学者通俗理解                                                                   |
| :------------------ | :-------------------------------- | :------------------ | :------------------------------------------------------------------------------- |
| **计算指令**        | 处理器内部                        | `ADD`、`MOV`、`SUB` | 只动 CPU 内部的寄存器和算术逻辑单元（ALU），不碰外部内存，速度最快。             |
| **内存访问指令**    | 处理器 $\leftrightarrow$ 内存     | `LOAD`、`STORE`     | 在“随身草稿格（寄存器）”和“大仓库（内存）”之间搬运数据。                         |
| **I/O 指令**        | 处理器 $\leftrightarrow$ 物理世界 | `IN`、`OUT`         | 通过硬件端口或设备接口与键盘、串口、显卡、磁盘控制器等外部设备对话。             |
| **中断 / 异常指令** | 内部状态与特权级切换              | `INT`、`SYSCALL`    | 打破常规顺序执行，保存当前现场并触发特权级跃迁，把控制权交给固件或操作系统内核。 |

下面这张 Graphviz 数据流向图展示了这四类指令各自操控的硬件边界：

```graphviz
digraph InstructionCategories {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_cpu {
    label="处理器内部 (CPU Core)";
    style="filled,rounded";
    color="#2563eb";
    fillcolor="#eff6ff";

    Regs [label="通用寄存器与控制寄存器\n(如 R0-R15, PC, EFLAGS)", fillcolor="#dbeafe", color="#1d4ed8"];
    ALU [label="ALU 算术逻辑单元\n与状态控制逻辑", fillcolor="#dbeafe", color="#1d4ed8"];
    Regs -> ALU [label="1. 计算指令\nADD / MOV / SUB", color="#16a34a", dir="both"];
  }

  MEM [label="主内存 (DRAM)\n存放代码与数据", fillcolor="#fefce8", color="#ca8a04"];
  IO [label="物理世界外设 (I/O)\n磁盘 / 网卡 / 串口 / 显示器", fillcolor="#fff7ed", color="#ea580c"];
  Kernel [label="高特权级处理入口\n中断向量表 / OS 内核", fillcolor="#f3e8ff", color="#9333ea"];

  Regs -> MEM [label="2. 内存访问\nLOAD / STORE", color="#ca8a04", dir="both"];
  Regs -> IO [label="3. I/O 指令\nIN / OUT (或 MMIO)", color="#ea580c", dir="both"];
  ALU -> Kernel [label="4. 中断 / 异常\nINT / SYSCALL", color="#9333ea"];
}
```

---

### 1.3 CPU Reset 状态：状态机从哪里出发？

每一台状态机都必须有一个确定无疑的起点。当你按下电脑电源键（或点击重启按钮）时，主板电源稳定后会向 CPU 发送一个硬件复位信号——这就是 **CPU Reset（处理器复位）**。

CPU Reset 后的行为并不是随机的，而是 **well-defined（由硬件架构手册严格规定好的）**。以经典的 **x86 架构**为例，复位瞬间硬件会自动把 CPU 锁定到如下初始状态：

```graphviz
digraph CPUResetState {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_reset {
    label="x86 CPU Reset 后的确定性初始状态 (实模式 / 最高特权级)";
    style="filled,rounded";
    color="#2563eb";
    fillcolor="#eff6ff";

    CSIP [label="指令地址寄存器：\nCS (代码段寄存器) = 0xF000\nIP (指令指针) = 0xFFF0", fillcolor="#dbeafe", color="#1d4ed8"];
    PhysAddr [label="实模式物理地址计算：\n(CS << 4) + IP = 0xF0000 + 0xFFF0 = 0xFFFF0\n(紧贴 1MB 地址空间顶部 0xFFFFF 下方 16 字节)", fillcolor="#fefce8", color="#ca8a04"];
    Flags [label="标志与通用寄存器：\n• EFLAGS = 0x00000002 (位 1 恒为 1，IF=0 中断关闭)\n• 大多数通用寄存器清零 (或存硬件步进/自检 ID)", fillcolor="#f0fdf4", color="#16a34a"];
    Env [label="硬件子系统与权限：\n• MMU 禁用（无虚拟内存，直接按物理地址访问）\n• 缓存 (Cache) 禁用，避免读到未初始化脏数据\n• 特权模式 = 最高特权级 (Ring 0)", fillcolor="#fff7ed", color="#ea580c"];

    CSIP -> PhysAddr [label="地址左移 4 位相加"];
  }

  ROM [label="主板 BIOS / UEFI 固件芯片\n(映射在 0xFFFF0 处的跳转指令)", fillcolor="#f3e8ff", color="#9333ea"];
  PhysAddr -> ROM [label="CPU 取指执行第一条指令", color="#9333ea", style="bold"];
}
```

这里有几个初学者常问的细节，理解后会对底层豁然开朗：

1. **为什么 `CS = 0xF000`、`IP = 0xFFF0` 会跳到 `0xFFFF0`？**
   早期 x86 的 **16 位实模式（Real Mode）** 只有 16 位寄存器（最大只能表示 `0xFFFF` = 64KB），但 CPU 有 20 根地址线（可访问 $2^{20} = 1\text{ MB}$ 内存，即 `0x00000` 到 `0xFFFFF`）。为了用 16 位寄存器拼出 20 位地址，硬件设计了“**段基址左移 4 位 + 段内偏移**”的规则：
   $$\text{物理地址} = (\text{CS} \times 16) + \text{IP} = \text{0xF0000} + \text{0xFFF0} = \text{0xFFFF0}$$
   _(注：在 32/64 位现代 x86 CPU 上，实际上电还会通过隐藏的段描述符基址先从 `0xFFFFFFF0` 处开始执行，但实模式地址空间中对应的经典复位向量仍是 `0xFFFF0`，距离 1MB 顶边界仅剩 16 字节，因此里面通常只放一条 `JMP` 跳转指令，跳去固件真正的代码主体。)_
2. **为什么 Reset 时要禁用 MMU、禁用缓存并关闭中断？**
   - **禁用 MMU**：刚通电时内存里还没有建立页表（地址翻译表格），开启 MMU 只会立刻触发地址翻译崩溃；
   - **禁用缓存**：CPU 刚上电时 Cache 里的电路状态可能是乱码（未清零），必须绕开缓存、老老实实先去固定硬件映射的固件芯片里取指令；
   - **关闭中断（`EFLAGS` 中中断使能位 `IF = 0`）**：此时中断向量表和内核都还不存在，如果突然来了键盘或定时器中断，CPU 根本不知道该跳去哪里处理，只能直接死机。

---

## 二、多处理器系统：为什么并发程序这么难写？

单核状态机的世界是安静、线性的：给定初始状态 $S_0$ 和确定程序，每次运行走过的状态序列 $S_0 \to S_1 \to S_2 \to \dots$ 完全一样。但现代计算机几乎都是**多处理器 / 多核系统（Multiprocessor System）**，状态机模型立刻发生了质变。

### 2.1 多核状态模型与非均匀内存访问（NUMA）

在多处理器系统中，硬件结构呈现出“**私有寄存器 + 共享物理内存**”的格局：

- **独立私有部分**：每个 CPU 核心（CPU 0、CPU 1、CPU 2……）拥有**完全独立的一套寄存器组**（包括各自的 `PC`、通用寄存器、标志寄存器等），这意味着 CPU 0 正在执行的代码位置和临时计算结果，与 CPU 1 互不干扰。
- **全局共享部分**：所有 CPU 核心连接到**同一片物理内存（DRAM，动态随机存取存储器）**，因此 CPU 0 往内存地址 `0x1000` 写入的值，CPU 1 随后也能从 `0x1000` 读出来——这就是多核协同工作的基础。
- **NUMA（Non-Uniform Memory Access，非均匀内存访问）**：在大型服务器或双路/多路主板中，内存条往往分插在不同物理 CPU 插槽旁边。每颗 CPU 访问插在自己身边的“本地内存”延迟低、带宽高；而通过互联总线跨芯片访问另一颗 CPU 身边的“远端内存”延迟就会明显变高。

```graphviz
digraph MultiprocessorNUMA {
  rankdir=TB;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  subgraph cluster_node0 {
    label="处理器插槽 / NUMA 节点 0";
    style="filled,rounded";
    color="#2563eb";
    fillcolor="#eff6ff";

    CPU0 [label="CPU 0\n独立寄存器组 (PC₀, R0-R15)", fillcolor="#dbeafe", color="#1d4ed8"];
    CPU1 [label="CPU 1\n独立寄存器组 (PC₁, R0-R15)", fillcolor="#dbeafe", color="#1d4ed8"];
    DRAM0 [label="本地内存 (DRAM Node 0)\n共享物理地址空间低段", fillcolor="#fefce8", color="#ca8a04"];

    CPU0 -> DRAM0 [label="本地访存 (快)", dir="both", color="#16a34a"];
    CPU1 -> DRAM0 [label="本地访存 (快)", dir="both", color="#16a34a"];
  }

  subgraph cluster_node1 {
    label="处理器插槽 / NUMA 节点 1";
    style="filled,rounded";
    color="#9333ea";
    fillcolor="#faf5ff";

    CPU2 [label="CPU 2\n独立寄存器组 (PC₂, R0-R15)", fillcolor="#ede9fe", color="#7e22ce"];
    DRAM1 [label="本地内存 (DRAM Node 1)\n共享物理地址空间高段", fillcolor="#fefce8", color="#ca8a04"];

    CPU2 -> DRAM1 [label="本地访存 (快)", dir="both", color="#16a34a"];
  }

  DRAM0 -> DRAM1 [label="高速互联总线 (UPI / Infinity Fabric)\n跨节点远端访存 (较慢, NUMA 特性)", dir="both", color="#dc2626", style="dashed"];
}
```

---

### 2.2 状态迁移的不确定性：并发 Bug 的万恶之源

一旦系统里存在多个 CPU 核心，以及随时可能敲门的外设中断，状态机在任意一个时刻 $S$ 面临的“下一步选择”就**不再唯一**了。系统必须不断面对三个不确定的问题：

1. **选哪个 CPU 往前走一步？**（CPU 0 跑得快一点，还是 CPU 1 跑得快一点？）
2. **该 CPU 在此刻是否恰好响应了中断？**（时钟中断、网卡数据包到达中断等）
3. **具体执行哪条指令？**（不同核心交织执行，指令在全局时间线上的相对先后顺序每次运行都可能变化）

这就把单核的一条直线，变成了一棵不断分叉的**非确定性状态迁移树**：

```mermaid
flowchart TD
    S["当前全局状态 S<br/>(共享内存 counter = 0)"]
    S -->|"分支 1：CPU 0 先执行指令 A"| S1["状态 S₁"]
    S -->|"分支 2：CPU 1 先执行指令 B"| S2["状态 S₂"]
    S -->|"分支 3：CPU 0 恰好响应硬件中断"| S3["状态 S₃"]
    S -->|"分支 4：CPU 1 恰好响应硬件中断"| S4["状态 S₄"]

    S1 --> E1["后续交织路径 A→B..."]
    S2 --> E2["后续交织路径 B→A..."]

    style S fill:#eff6ff,stroke:#2563eb,stroke-width:2px
    style S1 fill:#f0fdf4,stroke:#16a34a
    style S2 fill:#fefce8,stroke:#ca8a04
    style S3 fill:#fff7ed,stroke:#ea580c
    style S4 fill:#fef2f2,stroke:#dc2626
```

为了直观感受这种“迁移不确定性”为什么会直接破坏程序逻辑，来看一个经典的**并发竞态条件（Race Condition，多个执行流因时序交错而争夺同一共享资源导致结果错误）**例子：假设共享内存 `counter` 初始为 `0`，CPU 0 和 CPU 1 各执行一次 `counter++`。在机器指令层面，`counter++` 并不是一步完成的，而是拆成“**读出 → 加 1 → 写回**”三步。只要两个核心的迁移顺序交错如下，一次自增就会凭空消失：

```mermaid
sequenceDiagram
    autonumber
    participant CPU0 as CPU 0 (寄存器 R0)
    participant MEM as 共享内存 counter (初始 = 0)
    participant CPU1 as CPU 1 (寄存器 R1)

    CPU0->>MEM: 1. LOAD 读取 counter → R0 = 0
    Note over CPU0,CPU1: 不确定性发生：硬件调度/总线交错让 CPU 1 紧接着也读了旧值
    CPU1->>MEM: 2. LOAD 读取 counter → R1 = 0
    CPU0->>CPU0: 3. ADD R0 = 0 + 1 = 1
    CPU1->>CPU1: 4. ADD R1 = 0 + 1 = 1
    CPU0->>MEM: 5. STORE 写回 counter = 1
    CPU1->>MEM: 6. STORE 写回 counter = 1 (覆盖了 CPU 0 的结果!)
    Note over MEM: 最终结果 counter = 1，期望是 2！每次运行交错不同，丢的次数也不同
```

> [!IMPORTANT] 核心结论
> 并发程序“有时对、有时错、很难复现”，根源就在于**多处理器 + 中断带来了状态迁移的非确定性**。后面我们在第五章的 `multiprocessor.cpp` 实验中，将用 4 个线程对共享计数器各加 10 万次，亲眼验证期望 `400000` 最终却少掉一大截的现象！

---

## 三、固件（Firmware）：连接冰冷硬件与操作系统的桥梁

既然电脑刚上电时内存（DRAM）里全是不确定内容，CPU Reset 后却马上就要执行第一条指令，那第一段代码究竟藏在哪里？答案就是**固件（Firmware）**。

### 3.1 什么是固件？

**固件**是**固化在硬件主板芯片中的底层程序**，是 CPU 复位后执行的第一份代码。在电脑断电关机后，它依然安安静静地保存在主板的只读存储器（**ROM**，Read-Only Memory）或可擦写闪存（**Flash**）芯片中。

| 核心特性     | 详细说明                                                                 |
| :----------- | :----------------------------------------------------------------------- |
| **存储来源** | 由主板厂商或硬件供应商预先烧录在主板 ROM / SPI Flash 芯片中              |
| **执行时机** | CPU Reset 信号释放后立即执行（从复位向量如 `0xFFFF0` 开始）              |
| **运行权限** | 拥有**最高特权级（Ring 0）**，可直接读写任意硬件控制寄存器与物理端口     |
| **核心使命** | 检测并初始化基础硬件（内存控制器、总线、磁盘等），最终加载并启动操作系统 |

---

### 3.2 固件的演进：从传统 BIOS 到现代 UEFI

PC 世界的固件并不是一成不变的，它经历了从 **1983 年 IBM PC 时代 BIOS** 到 **现代 UEFI** 的巨大跨越：

```graphviz
digraph FirmwareEvolution {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  BIOS [label="1983 IBM PC 时代：传统 BIOS\n(Basic Input/Output System)\n\n• 运行在 16 位实模式，受限于 640KB 常规内存\n• 用汇编编写，扩展性差、启动较慢\n• 通过中断向量表 (IVT) 向早期软件提供服务：\n  - INT 0x10：屏幕显示服务\n  - INT 0x13：磁盘扇区读写服务\n• 依赖传统 MBR 引导，仅支持 2TB 以下磁盘", fillcolor="#fff7ed", color="#ea580c"];

  UEFI [label="现代体系：UEFI\n(Unified Extensible Firmware Interface)\n\n• 直接进入 32/64 位保护/长模式，突破 640KB 限制\n• C 语言模块化架构，专设 FAT 格式 EFI 系统分区存放驱动\n• 原生支持网络启动 (PXE)、USB 启动与图形化配置界面\n• 模块化设计支持更灵活的运行环境（甚至部分服务可协作于用户态）\n• 内置数字签名验证 (Secure Boot)，防恶意篡改", fillcolor="#eff6ff", color="#2563eb"];

  BIOS -> UEFI [label="架构升级与安全性演进", color="#2563eb", style="bold"];
}
```

这里有几个初学者常遇到但一知半解的名词：

- **16 位实模式与 640KB 限制**：早期 IBM PC 设计内存布局时，把 `0x00000`–`0x9FFFF`（共 **640 KB**）划给常规程序使用，而把 `0xA0000`–`0xFFFFF`（384 KB）留给显卡显存和主板 BIOS ROM。这就是著名的“640KB 内存天花板”，在传统 BIOS 启动阶段依然得遵守这套老规矩。
- **中断向量表服务（`INT 0x10` / `INT 0x13`）**：在操作系统还没加载起来之前，磁盘驱动和显卡驱动都还没有。BIOS 贴心地把自己的简易显示代码登记在中断号 `0x10`、磁盘读写代码登记在 `0x13`，Boot Loader 只需要执行一条 `INT 0x13` 软中断指令，就能让 BIOS 帮自己把操作系统内核从硬盘读进内存！
- **UEFI 的 FAT 分区（ESP）**：UEFI 不再把所有东西硬塞进狭小的主板 Flash 芯片，而是在硬盘上专门划出一个通用文件系统 **FAT32 格式的 EFI 系统分区（ESP）**，里面可以直接存放 `.efi` 可执行启动程序和网卡/显卡驱动，极大提升了扩展能力。

---

### 3.3 固件的三大核心职责

无论是老式 BIOS 还是现代 UEFI，它们在系统上电后都要挑起三副重担：

1. **硬件扫描、初始化与配置（POST，Power-On Self-Test 上电自检）**
   - 探测 CPU 核心数、检测并训练内存条（DRAM 初始化后内存才真正能读写！）、扫描硬盘/SSD、USB 控制器、PCIe 设备等；
   - 提供开机按键进入的 BIOS/UEFI 设置界面，用来调整启动顺序、CPU 虚拟化开关、超频或风扇策略。
2. **加载操作系统（Booting）**
   - 按照启动优先级依次扫描存储设备（硬盘、U 盘、光盘或网络），寻找可引导设备；
   - 在传统 BIOS 模式下，读取硬盘第 1 扇区（MBR）并校验合法标记后，将其加载到物理内存 **`0x7C00`**，随后跳转移交控制权给 **Boot Loader（引导加载程序，如 GRUB）**。
3. **安全保护（Security）**
   - 在更新主板固件时验证固件包的**数字签名**，防止黑客刷入带有后门的恶意固件（固件一旦被植入木马，重装操作系统都无法清除）；
   - 现代 UEFI 还会通过 **Secure Boot（安全启动）** 逐级校验操作系统引导程序和内核的签名链，阻断引导级病毒（Bootkit）。

---

## 四、x86/MBR 启动过程与中断处理全链路

理解了状态机和固件之后，我们来把最经典的 **x86 传统 BIOS + MBR 启动流程** 以及紧随其后的 **中断 / 系统调用机制** 完整串起来——这也是第五章 `firmware_boot.cpp` 和 `interrupt_handler.cpp` 两个实验的直接原理原型。

### 4.1 物理内存 1MB 地图与启动接力棒

在 x86 实模式下，通电之初 CPU 只能看到最低的 1MB（`0x00000`–`0xFFFFF`）物理地址空间。下面这张 Graphviz 内存地图 + Mermaid 时序图展示了控制权是如何从主板芯片一步步交到操作系统手里的：

```graphviz
digraph X86RealModeMemoryMap {
  rankdir=TB;
  node [shape=record, style="filled", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  MemMap [
    label="{ 0xFFFFF | BIOS ROM 映射区顶部\n0xFFFF0: CPU Reset 第一条指令 (JMP 到 BIOS 主体) } | { 0xF0000 - 0xFFFFF | 主板 BIOS 固件代码区 (64 KB) } | { 0xA0000 - 0xEFFFF | 显卡显存 (VGA) 与扩展卡 ROM 映射区 } | { 0x07E00 - 0x9FFFF | 可用常规内存 (Boot Loader 后续可加载内核到这里) } | { 0x07C00 - 0x07DFF | ★ MBR 引导扇区加载区 (512 Bytes)\n末尾 2 字节必须为 0x55 0xAA ★ } | { 0x00500 - 0x07BFF | 自由可用内存与早期栈空间 } | { 0x00400 - 0x004FF | BIOS 数据区 (BDA) } | { 0x00000 - 0x003FF | 中断向量表 (IVT, 256 项 × 4 字节 = 1 KB) }",
    fillcolor="#f8fafc",
    color="#334155"
  ];
}
```

每一步的接力过程可以清晰分解为以下五个阶段：

1. **Step 1：CPU Reset（硬件复位）**
   CPU 上电后 `CS = 0xF000, IP = 0xFFF0`，算出物理地址 `0xFFFF0`，从 BIOS ROM 取指并跳转到 BIOS 主体程序。
2. **Step 2：POST 自检与硬件唤醒**
   BIOS 初始化芯片组、测试并激活内存条、建立内存开头的 **IVT（中断向量表）** 并注册好 `INT 0x10` / `INT 0x13` 等基础服务。
3. **Step 3：扫描启动盘与校验 `0x55AA` 魔数**
   BIOS 按顺序读取存储设备的第 1 个扇区（512 字节的 **MBR**），检查最后两个字节（偏移 `510` 和 `511`）是否恰好等于 **`0x55` 和 `0xAA`**（合称引导签名/魔数）。若不是，说明该设备不可引导，继续尝试下一个设备或报错 `No bootable device`。
4. **Step 4：加载到 `0x7C00` 并跳转（交接棒）**
   校验通过后，BIOS 把这 512 字节原封不动拷贝到物理内存 **`0x07C00`**（历史约定，由早年 IBM PC 留足内存空间而定），随后把 `CS:IP` 设置为 `0x0000:0x7C00`，正式把 CPU 控制权交给 Boot Loader。
5. **Step 5：Boot Loader 接力加载内核**
   512 字节的代码太小，装不下整个操作系统，因此 MBR 里的第一阶段代码会通过 BIOS 磁盘服务（`INT 0x13`）把更大的第二阶段引导器（如 GRUB）和操作系统内核（Linux `vmlinuz` 等）读入内存，随后打开 **A20 地址线**、配置全局描述符表并切换进入 **32 位保护模式 / 64 位长模式**，开启分页（MMU），最终跳入操作系统内核的 `start_kernel`！

```mermaid
sequenceDiagram
    autonumber
    participant CPU as CPU 硬件
    participant BIOS as 主板 BIOS (ROM)
    participant Disk as 磁盘 MBR (第1扇区 512B)
    participant Mem as 物理内存 0x7C00
    participant OS as Boot Loader & OS 内核

    CPU->>BIOS: 上电复位 CS:IP = 0xF000:0xFFF0 (物理 0xFFFF0)
    BIOS->>BIOS: POST 自检、初始化内存、建立 IVT
    BIOS->>Disk: 读取第 1 扇区 512 字节
    alt 偏移 510..511 == 0x55, 0xAA
        Disk-->>BIOS: 签名合法！返回 512B 引导代码
        BIOS->>Mem: 复制 MBR 到物理地址 0x7C00
        BIOS->>OS: 设置 CS:IP = 0x0000:0x7C00，移交控制权
        OS->>Disk: 借助 INT 0x13 加载完整内核
        OS->>CPU: 切换保护模式/长模式、开启 MMU、启动操作系统
    else 签名不等于 0x55AA
        BIOS-->>CPU: 报错：No bootable device
    end
```

---

### 4.2 中断处理机制与系统调用：CPU 如何优雅地“暂停与切换”？

操作系统启动后，不仅要同时跑多个应用程序，还要响应键盘敲击、定时器滴答、磁盘读写完成，以及应用程序请求内核帮忙的**系统调用（System Call）**。这背后的统一底层机制，就是**中断处理机制（Interrupt Handling）**。

中断按来源通常分为两类：

- **外部硬件中断（如 `0x20` 定时器中断）**：由外部硬件芯片主动拍 CPU 的门。例如每隔几毫秒时钟芯片发出一次脉冲，CPU 就会暂停手头程序，进入内核调度器看看“当前程序的时间片用完了没有，要不要切换到另一个程序”。
- **软件主动触发的软中断 / 陷阱（如传统 32 位 Linux 的 `INT 0x80` 系统调用）**：当用户程序想往屏幕打印 `"Hello, OS!"` 或退出进程时，它自己没有硬件权限，于是通过 `INT 0x80` 主动触发中断，请求高特权级的内核代为执行 `sys_write` 或 `sys_exit`。

不管谁触发，只要 CPU 允许响应中断（标志位 `IF = 1`，即未关中断），硬件都会严格按以下四步“保护与恢复现场”：

```mermaid
flowchart TD
    Run["用户程序正常顺序执行"] --> Trig{"收到中断信号<br/>(如 0x20 定时器 / 0x80 系统调用)"}
    Trig --> Check{"当前是否开启中断？<br/>(interruptEnabled / IF == 1)"}
    Check -->|"否 (关中断)"| Ignore["暂不响应/屏蔽，继续当前临界区执行"]
    Check -->|"是 (开中断)"| S1["1. 硬件保存当前状态 (压栈)<br/>保存 EFLAGS、CS、EIP 等返回现场"]
    S1 --> S2["2. 查询中断向量表 IVT[vector]<br/>取出对应处理函数入口地址"]
    S2 --> S3["3. 跳转进入高特权级处理程序<br/>(执行 sys_write / 调度器检查等)"]
    S3 --> S4["4. 恢复保存的状态 (出栈) 并 IRET<br/>精准回到刚才被打断的指令处继续执行"]

    style Run fill:#f0fdf4,stroke:#16a34a
    style Ignore fill:#fef2f2,stroke:#dc2626
    style S1 fill:#eff6ff,stroke:#2563eb
    style S2 fill:#fefce8,stroke:#ca8a04
    style S3 fill:#f3e8ff,stroke:#9333ea
    style S4 fill:#ecfeff,stroke:#0891b2
```

> [!NOTE] 为什么要区分“开中断”和“关中断”？
> 当内核正在修改极其关键的全局数据结构（例如正在压栈保存现场、或者正在操作锁/中断控制器本身）时，必须先临时**关中断（`disableInterrupts` / `CLI`）**防止被另一场中断“套娃打断”造成状态混乱；等这段**临界区（Critical Section）**执行完，再立刻**开中断（`enableInterrupts` / `STI`）**恢复响应。

---

## 五、动手实践：用 4 份 C++17 代码模拟底层机制

理论看十遍，不如亲手把状态机跑一遍。下面我们用四份短小精悍的 C++17 模拟程序，把前面四章的所有核心机制全部还原出来。每段代码均已修正下标与边界细节，可在 Linux / macOS 下直接通过 `g++ -std=c++17` 零警告编译运行。

```graphviz
digraph LabsOverview {
  rankdir=LR;
  node [shape=box, style="filled,rounded", fontname="sans-serif", fontsize=11];
  edge [fontname="sans-serif", fontsize=10];

  L1 [label="实验 5.1：cpu_state_machine.cpp\n模拟单核 CPU 状态机与取指/译码/执行周期", fillcolor="#f0fdf4", color="#16a34a"];
  L2 [label="实验 5.2：multiprocessor.cpp\n模拟多核共享内存与读-改-写竞态丢失", fillcolor="#fefce8", color="#ca8a04"];
  L3 [label="实验 5.3：firmware_boot.cpp\n模拟 BIOS 复位、0x55AA 校验与 0x7C00 引导", fillcolor="#fff7ed", color="#ea580c"];
  L4 [label="实验 5.4：interrupt_handler.cpp\n模拟 IVT 中断分发、开关中断与系统调用", fillcolor="#f3e8ff", color="#9333ea"];

  L1 -> L2 [label="从单核扩展到多核"];
  L1 -> L3 [label="状态机起点 S₀"];
  L3 -> L4 [label="启动后进入 OS 运行态"];
}
```

### 5.1 实验一：模拟单核 CPU 状态机（`cpu_state_machine.cpp`）

这个实验把“状态 = 寄存器 + 内存”、“迁移 = 取指 → 译码 → 执行一条指令”直接写成 C++ 类：

- `CPUState` 保存 `R0`–`R15` 共 16 个 64 位通用寄存器、`pc` 程序计数器和停机标志 `halted`；
- `SimpleCPU` 维护 256 个 64 位内存槽位，每条指令按 8 字节步进（`pc` 每次加 `8`，取指索引为 `pc / 8`）；
- 示例程序依次完成 `R1 = 10`、`R2 = 20`、`R3 = R1 + R2`、再通过 `STORE` 把结果写进内存地址 `800`（槽位 `100`），最后用 `LOAD` 读回 `R5` 并 `HALT` 停机。

```cpp
// cpu_state_machine.cpp
// 编译命令: g++ -std=c++17 -O2 -Wall -Wextra cpu_state_machine.cpp -o cpu_state_machine
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdio>
#include <iostream>
#include <vector>

struct CPUState {
    uint64_t registers[16] = {0};  // 通用寄存器 R0-R15
    uint64_t pc = 0;               // 程序计数器 (每条指令占 8 字节)
    bool halted = false;

    void reset() {
        for (auto& reg : registers) reg = 0;
        pc = 0;
        halted = false;
    }

    void dump() const {
        std::cout << "=== CPU State ===" << std::endl;
        for (int i = 0; i < 16; i++) {
            std::printf("R%-2d = 0x%016llX\n", i,
                        static_cast<unsigned long long>(registers[i]));
        }
        std::printf("PC  = 0x%016llX\n", static_cast<unsigned long long>(pc));
        std::printf("Halted = %s\n", halted ? "true" : "false");
    }
};

enum class Opcode : uint8_t {
    MOV_IMM = 0,  // R[dst] = immediate
    ADD = 1,      // R[dst] = R[src1] + R[src2]
    SUB = 2,      // R[dst] = R[src1] - R[src2]
    LOAD = 3,     // R[dst] = MEM[R[src1] / 8]
    STORE = 4,    // MEM[R[src1] / 8] = R[dst]
    HALT = 5
};

struct Instruction {
    Opcode op;
    uint8_t dst;
    uint8_t src1;
    uint8_t src2;
    uint32_t immediate;
};

class SimpleCPU {
private:
    CPUState state;
    uint64_t memory[256] = {0};  // 简单内存模型 (256 个 64 位槽位)

public:
    void reset() {
        state.reset();
        std::fill(std::begin(memory), std::end(memory), 0);
    }

    void loadProgram(const std::vector<Instruction>& program) {
        for (size_t i = 0; i < program.size() && i < 256; i++) {
            // 将指令编码为 64 位机器字并连续存入内存槽位 i
            memory[i] = (static_cast<uint64_t>(program[i].op) << 56) |
                        (static_cast<uint64_t>(program[i].dst) << 48) |
                        (static_cast<uint64_t>(program[i].src1) << 40) |
                        (static_cast<uint64_t>(program[i].src2) << 32) |
                        static_cast<uint64_t>(program[i].immediate);
        }
    }

    void step() {
        if (state.halted) return;

        // 1. 取指 (Fetch)
        uint64_t instr = memory[state.pc / 8];
        // 2. 译码 (Decode)
        Opcode op = static_cast<Opcode>((instr >> 56) & 0xFF);
        uint8_t dst = static_cast<uint8_t>((instr >> 48) & 0xFF);
        uint8_t src1 = static_cast<uint8_t>((instr >> 40) & 0xFF);
        uint8_t src2 = static_cast<uint8_t>((instr >> 32) & 0xFF);
        uint32_t imm = static_cast<uint32_t>(instr & 0xFFFFFFFF);

        // 3. 执行 (Execute)
        switch (op) {
            case Opcode::MOV_IMM:
                state.registers[dst] = imm;
                break;
            case Opcode::ADD:
                state.registers[dst] = state.registers[src1] + state.registers[src2];
                break;
            case Opcode::SUB:
                state.registers[dst] = state.registers[src1] - state.registers[src2];
                break;
            case Opcode::LOAD:
                state.registers[dst] = memory[state.registers[src1] / 8];
                break;
            case Opcode::STORE:
                memory[state.registers[src1] / 8] = state.registers[dst];
                break;
            case Opcode::HALT:
                state.halted = true;
                return;
        }

        state.pc += 8;  // 指向下一条指令
    }

    void run(int maxSteps = 100) {
        int steps = 0;
        while (!state.halted && steps < maxSteps) {
            step();
            steps++;
        }
    }

    const CPUState& getState() const { return state; }
};

int main() {
    SimpleCPU cpu;
    cpu.reset();

    // 示例程序：计算 10 + 20，存入内存槽位 100 (地址 800)，再读回 R5
    std::vector<Instruction> program = {
        {Opcode::MOV_IMM, 1, 0, 0, 10},   // R1 = 10
        {Opcode::MOV_IMM, 2, 0, 0, 20},   // R2 = 20
        {Opcode::ADD, 3, 1, 2, 0},        // R3 = R1 + R2 = 30
        {Opcode::MOV_IMM, 4, 0, 0, 800},  // R4 = 800 (对应 memory[100])
        {Opcode::STORE, 3, 4, 0, 0},      // MEM[800 / 8] = R3
        {Opcode::LOAD, 5, 4, 0, 0},       // R5 = MEM[800 / 8]
        {Opcode::HALT, 0, 0, 0, 0}
    };

    cpu.loadProgram(program);
    cpu.run();

    std::cout << "计算结果: R3 = " << cpu.getState().registers[3]
              << ", 访存读回 R5 = " << cpu.getState().registers[5] << std::endl;
    cpu.getState().dump();

    return 0;
}
```

**实测运行输出**：

```text
计算结果: R3 = 30, 访存读回 R5 = 30
=== CPU State ===
R0  = 0x0000000000000000
R1  = 0x000000000000000A
R2  = 0x0000000000000014
R3  = 0x000000000000001E
R4  = 0x0000000000000320
R5  = 0x000000000000001E
...
PC  = 0x0000000000000030
Halted = true
```

---

### 5.2 实验二：模拟多处理器系统与竞态条件（`multiprocessor.cpp`）

在这个实验里，我们用 `SharedMemory` 模拟所有 CPU 共享的物理内存，并用 4 个并发线程模拟 4 个 CPU 核心同时对地址 `0` 进行 `100000` 次加一操作。

> [!TIP] 观察重点
> 注意 `SharedMemory::read()` 和 `SharedMemory::write()` 内部各自都加了互斥锁（`std::mutex`），这保证了**单次读**或**单次写**不会撕裂数据。但 `read → val++ → write` 这三步组合在一起**不是原子操作（Atomic Operation，要么全部做完、要么完全没做的不可分割操作）**，因此多核状态迁移一交错，大量更新就会互相覆盖！

```cpp
// multiprocessor.cpp
// 编译命令: g++ -std=c++17 -O2 -Wall -Wextra -pthread multiprocessor.cpp -o multiprocessor
#include <atomic>
#include <cstdint>
#include <functional>
#include <iostream>
#include <mutex>
#include <thread>
#include <vector>

struct SharedMemory {
    static constexpr int SIZE = 1024;
    uint64_t data[SIZE] = {0};
    std::mutex mtx;

    uint64_t read(int addr) {
        std::lock_guard<std::mutex> lock(mtx);
        return data[addr];
    }

    void write(int addr, uint64_t value) {
        std::lock_guard<std::mutex> lock(mtx);
        data[addr] = value;
    }
};

// 模拟带有独立寄存器组与 PC 的处理器核心模型
class Processor {
private:
    uint64_t registers[16] = {0};
    uint64_t pc = 0;
    int id;
    SharedMemory& sharedMem;
    std::atomic<bool> running{true};

public:
    Processor(int id, SharedMemory& mem) : id(id), sharedMem(mem) {}

    void reset() {
        for (auto& reg : registers) reg = 0;
        pc = 0;
    }

    void executeInstruction(uint64_t instr) {
        uint8_t op = static_cast<uint8_t>((instr >> 56) & 0xFF);
        uint8_t dst = static_cast<uint8_t>((instr >> 48) & 0xF);
        uint8_t src = static_cast<uint8_t>((instr >> 40) & 0xF);
        uint64_t addr = instr & 0xFFFF;

        switch (op) {
            case 0x01:  // LOAD
                registers[dst] = sharedMem.read(static_cast<int>(addr));
                break;
            case 0x02:  // STORE
                sharedMem.write(static_cast<int>(addr), registers[dst]);
                break;
            case 0x03:  // ADD
                registers[dst] += registers[src];
                break;
        }

        pc += 4;
    }

    void run(const std::function<uint64_t()>& fetchInstr, int maxSteps = 100) {
        for (int i = 0; i < maxSteps && running; i++) {
            uint64_t instr = fetchInstr();
            executeInstruction(instr);
        }
    }

    void stop() { running = false; }
    uint64_t getRegister(int idx) const { return registers[idx]; }
    int getId() const { return id; }
};

// 演示多处理器竞态条件
void demonstrateRaceCondition() {
    SharedMemory mem;
    mem.write(0, 0);  // 内存位置 0 存储共享计数器

    const int NUM_THREADS = 4;
    const int ITERATIONS = 100000;

    std::vector<std::thread> threads;

    for (int i = 0; i < NUM_THREADS; i++) {
        threads.emplace_back([&mem, ITERATIONS]() {
            for (int j = 0; j < ITERATIONS; j++) {
                uint64_t val = mem.read(0);  // 1. 读取旧值
                val++;                       // 2. 在核心本地寄存器递增（非原子！）
                mem.write(0, val);           // 3. 写回共享内存，可能覆盖其他核心成果
            }
        });
    }

    for (auto& t : threads) t.join();

    uint64_t actual = mem.read(0);
    uint64_t expected = static_cast<uint64_t>(NUM_THREADS) * ITERATIONS;
    std::cout << "=== 多处理器竞态条件演示 ===" << std::endl;
    std::cout << "期望值: " << expected << std::endl;
    std::cout << "实际值: " << actual << std::endl;
    std::cout << "丢失的更新次数: " << expected - actual << std::endl;
}

int main() {
    demonstrateRaceCondition();
    return 0;
}
```

**实测运行输出（每次运行实际值都会随机波动！）**：

```text
=== 多处理器竞态条件演示 ===
期望值: 400000
实际值: 165447
丢失的更新次数: 234553
```

---

### 5.3 实验三：模拟 BIOS 固件启动过程（`firmware_boot.cpp`）

本实验用 `Disk` 类模拟 1MB 磁盘，用 `BIOS` 类模拟 1MB 实模式物理内存和固件逻辑，完整复现了“情况 1：扇区末尾存在 `0x55AA` 签名时加载到 `0x7C00` 成功启动”与“情况 2：签名损坏时拒绝启动并提示 `No bootable device`”两种场景。

```cpp
// firmware_boot.cpp
// 编译命令: g++ -std=c++17 -O2 -Wall -Wextra firmware_boot.cpp -o firmware_boot
#include <array>
#include <cstdint>
#include <cstring>
#include <iostream>

// 模拟磁盘
class Disk {
private:
    std::array<uint8_t, 512 * 2048> storage;  // 1MB 磁盘

public:
    Disk() { storage.fill(0); }

    // 写入引导扇区并自动填充 0x55AA 签名
    bool writeBootSector(const uint8_t* code, size_t len) {
        if (len > 510) return false;
        std::memcpy(storage.data(), code, len);
        // 合法 MBR 签名：0x55, 0xAA 位于第 510, 511 字节
        storage[510] = 0x55;
        storage[511] = 0xAA;
        return true;
    }

    // 破坏引导签名，用于模拟不可引导磁盘
    void corruptBootSignature() {
        storage[510] = 0x00;
        storage[511] = 0x00;
    }

    // 检查引导扇区签名
    bool checkBootSignature() const {
        return storage[510] == 0x55 && storage[511] == 0xAA;
    }

    // 读取前 512 字节引导扇区
    void readBootSector(uint8_t* buffer) const {
        std::memcpy(buffer, storage.data(), 512);
    }
};

// 模拟 BIOS/固件
class BIOS {
private:
    std::array<uint8_t, 1024 * 1024> memory{};  // 1MB 实模式内存
    Disk& disk;

public:
    explicit BIOS(Disk& d) : disk(d) {}

    void cpuReset() {
        std::cout << "[BIOS] CPU Reset (CS=0xF000, IP=0xFFF0 -> 0xFFFF0) - 开始执行固件代码"
                  << std::endl;
        std::cout << "[BIOS] POST 自检与硬件初始化..." << std::endl;
        std::cout << "[BIOS] 扫描存储设备..." << std::endl;
    }

    bool scanBootDevices() {
        std::cout << "[BIOS] 检查软盘 (A:)... 无" << std::endl;
        std::cout << "[BIOS] 检查硬盘 (C:)..." << std::endl;

        if (disk.checkBootSignature()) {
            std::cout << "[BIOS] 找到可引导设备！引导签名校验通过 (0x55AA)" << std::endl;
            return true;
        }

        std::cout << "[BIOS] 引导签名校验失败 (非 0x55AA)" << std::endl;
        return false;
    }

    bool loadBootSector() {
        uint8_t bootCode[512];
        disk.readBootSector(bootCode);

        // 加载到物理内存 0x7C00
        std::memcpy(memory.data() + 0x7C00, bootCode, 512);
        std::cout << "[BIOS] 加载 512B 引导扇区到物理内存 0x7C00" << std::endl;
        std::cout << "[BIOS] 设置 CS:IP = 0x0000:0x7C00" << std::endl;
        std::cout << "[BIOS] 跳转执行 Boot Loader..." << std::endl;
        return true;
    }

    void executeBootLoader() {
        std::cout << "[Boot Loader] 正在 0x7C00 执行第一阶段引导代码..." << std::endl;
        std::cout << "[Boot Loader] 加载操作系统内核并切换至保护模式/长模式..." << std::endl;
        std::cout << "[Boot Loader] 跳转到操作系统内核入口..." << std::endl;
    }

    void boot() {
        cpuReset();
        if (scanBootDevices()) {
            loadBootSector();
            executeBootLoader();
            std::cout << "[OS] 操作系统已接管控制权！" << std::endl;
        } else {
            std::cout << "[BIOS] 无法启动 - No bootable device" << std::endl;
        }
    }

    const uint8_t* getMemory() const { return memory.data(); }
};

int main() {
    uint8_t bootCode[] = {0xEB, 0xFE, 0x90};  // x86 机器码：JMP $ + NOP

    std::cout << "=== 情况 1：有效引导扇区 ===" << std::endl;
    Disk disk1;
    disk1.writeBootSector(bootCode, sizeof(bootCode));
    BIOS bios1(disk1);
    bios1.boot();

    std::cout << "\n=== 情况 2：无效签名 ===" << std::endl;
    Disk disk2;
    disk2.writeBootSector(bootCode, sizeof(bootCode));
    disk2.corruptBootSignature();
    BIOS bios2(disk2);
    bios2.boot();

    return 0;
}
```

**实测运行输出**：

```text
=== 情况 1：有效引导扇区 ===
[BIOS] CPU Reset (CS=0xF000, IP=0xFFF0 -> 0xFFFF0) - 开始执行固件代码
[BIOS] POST 自检与硬件初始化...
[BIOS] 扫描存储设备...
[BIOS] 检查软盘 (A:)... 无
[BIOS] 检查硬盘 (C:)...
[BIOS] 找到可引导设备！引导签名校验通过 (0x55AA)
[BIOS] 加载 512B 引导扇区到物理内存 0x7C00
[BIOS] 设置 CS:IP = 0x0000:0x7C00
[BIOS] 跳转执行 Boot Loader...
[Boot Loader] 正在 0x7C00 执行第一阶段引导代码...
[Boot Loader] 加载操作系统内核并切换至保护模式/长模式...
[Boot Loader] 跳转到操作系统内核入口...
[OS] 操作系统已接管控制权！

=== 情况 2：无效签名 ===
[BIOS] CPU Reset (CS=0xF000, IP=0xFFF0 -> 0xFFFF0) - 开始执行固件代码
[BIOS] POST 自检与硬件初始化...
[BIOS] 扫描存储设备...
[BIOS] 检查软盘 (A:)... 无
[BIOS] 检查硬盘 (C:)...
[BIOS] 引导签名校验失败 (非 0x55AA)
[BIOS] 无法启动 - No bootable device
```

---

### 5.4 实验四：模拟中断处理与系统调用机制（`interrupt_handler.cpp`）

最后这份实验演示了中断向量表（`ivt` 数组共 256 个槽位）、中断屏蔽开关（`interruptEnabled`）、以及系统调用 `sys_write` / `sys_exit` 如何通过软中断 `0x80`、时钟事件如何通过硬件中断 `0x20` 进入处理程序并在完成后恢复现场。

```cpp
// interrupt_handler.cpp
// 编译命令: g++ -std=c++17 -O2 -Wall -Wextra interrupt_handler.cpp -o interrupt_handler
#include <array>
#include <functional>
#include <iostream>

class InterruptHandler {
private:
    // 中断向量表 (IVT)：存储 256 个中断号对应的处理函数
    std::array<std::function<void()>, 256> ivt;
    bool interruptEnabled = true;

public:
    InterruptHandler() {
        ivt.fill([]() { std::cout << "    -> [默认中断处理]" << std::endl; });
    }

    // 注册中断处理程序
    void registerHandler(int vector, std::function<void()> handler) {
        if (vector >= 0 && vector < 256) {
            ivt[vector] = std::move(handler);
        }
    }

    // 触发中断
    void triggerInterrupt(int vector) {
        if (!interruptEnabled) {
            std::cout << "[中断被屏蔽 (IF=0)，暂不响应]" << std::endl;
            return;
        }

        std::cout << "[触发中断 0x" << std::hex << vector << std::dec << "]" << std::endl;
        std::cout << "  1. 硬件自动保存当前现场 (EFLAGS/CS/EIP 压栈)" << std::endl;
        std::cout << "  2. 查询 IVT[0x" << std::hex << vector << std::dec << "] 并跳转到处理程序"
                  << std::endl;
        ivt[vector]();
        std::cout << "  3. 恢复保存的现场 (出栈)" << std::endl;
        std::cout << "  4. 执行 IRET 返回被中断的程序" << std::endl;
    }

    void enableInterrupts() { interruptEnabled = true; }
    void disableInterrupts() { interruptEnabled = false; }
};

// 系统调用接口
class SystemCall {
private:
    InterruptHandler& ih;

public:
    explicit SystemCall(InterruptHandler& handler) : ih(handler) {}

    void sys_write(const char* msg) {
        std::cout << "[用户态发起系统调用: write] 内容=\"" << msg << "\"" << std::endl;
        ih.triggerInterrupt(0x80);  // 传统 Linux 32 位系统调用中断号
    }

    void sys_read() {
        std::cout << "[用户态发起系统调用: read]" << std::endl;
        ih.triggerInterrupt(0x80);
    }

    void sys_exit() {
        std::cout << "[用户态发起系统调用: exit]" << std::endl;
        ih.triggerInterrupt(0x80);
    }
};

int main() {
    InterruptHandler ih;
    SystemCall syscall(ih);

    // 注册系统调用中断处理程序
    ih.registerHandler(0x80, []() {
        std::cout << "    -> [内核态] 进入系统调用分发器" << std::endl;
        std::cout << "    -> [内核态] 代为用户程序完成 I/O 或退出操作" << std::endl;
    });

    // 注册定时器中断处理程序
    ih.registerHandler(0x20, []() {
        std::cout << "    -> [内核态] 定时器硬件中断处理程序" << std::endl;
        std::cout << "    -> [内核态] 时间片计数更新，调度器检查是否需要切换进程" << std::endl;
    });

    std::cout << "=== 程序开始执行 ===" << std::endl;
    syscall.sys_write("Hello, OS!");

    std::cout << "\n=== 外部时钟周期到达 ===" << std::endl;
    ih.triggerInterrupt(0x20);

    std::cout << "\n=== 关中断临界区测试 ===" << std::endl;
    ih.disableInterrupts();
    ih.triggerInterrupt(0x20);
    ih.enableInterrupts();

    std::cout << "\n=== 程序准备退出 ===" << std::endl;
    syscall.sys_exit();

    return 0;
}
```

**实测运行输出**：

```text
=== 程序开始执行 ===
[用户态发起系统调用: write] 内容="Hello, OS!"
[触发中断 0x80]
  1. 硬件自动保存当前现场 (EFLAGS/CS/EIP 压栈)
  2. 查询 IVT[0x80] 并跳转到处理程序
    -> [内核态] 进入系统调用分发器
    -> [内核态] 代为用户程序完成 I/O 或退出操作
  3. 恢复保存的现场 (出栈)
  4. 执行 IRET 返回被中断的程序

=== 外部时钟周期到达 ===
[触发中断 0x20]
  1. 硬件自动保存当前现场 (EFLAGS/CS/EIP 压栈)
  2. 查询 IVT[0x20] 并跳转到处理程序
    -> [内核态] 定时器硬件中断处理程序
    -> [内核态] 时间片计数更新，调度器检查是否需要切换进程
  3. 恢复保存的现场 (出栈)
  4. 执行 IRET 返回被中断的程序

=== 关中断临界区测试 ===
[中断被屏蔽 (IF=0)，暂不响应]

=== 程序准备退出 ===
[用户态发起系统调用: exit]
[触发中断 0x80]
  1. 硬件自动保存当前现场 (EFLAGS/CS/EIP 压栈)
  2. 查询 IVT[0x80] 并跳转到处理程序
    -> [内核态] 进入系统调用分发器
    -> [内核态] 代为用户程序完成 I/O 或退出操作
  3. 恢复保存的现场 (出栈)
  4. 执行 IRET 返回被中断的程序
```

---

## 六、全篇总结

回顾整套知识体系，我们可以用四句话记住操作系统与硬件最核心的骨架：

1. **单核看状态机**：电脑的瞬间状态是 `寄存器 + 内存`，每条指令让它做一次确定迁移；**CPU Reset**（如 x86 的 `CS=0xF000, IP=0xFFF0 -> 0xFFFF0`）规定了全局的初始起点，且禁用 MMU、缓存和中断以保安全。
2. **多核看交织树**：多处理器各自有私有寄存器但共享 DRAM（或存在 NUMA 远近延迟），核间调度顺序与中断到来时机带来了**非确定性**，使非原子的读-改-写产生竞态丢数。
3. **启动靠固件接力**：主板 ROM/Flash 里的固件从传统 16 位实模式 BIOS（640KB 限制、IVT 服务）演进到模块化安全验证的 UEFI；在传统 x86/MBR 下，固件校验磁盘第 1 扇区末尾 `0x55AA` 后将其搬入 `0x7C00`，由 Boot Loader 拉起操作系统内核。
4. **交互靠中断切换**：系统跑起来后，外部时钟与用户态系统调用（如 `0x80`）统一经由“关中断保护 → 压栈保存现场 → 查向量表执行 → 出栈 `IRET` 返回”完成安全高效的控制权交接。
