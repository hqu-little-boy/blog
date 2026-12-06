---
author: hqu-little-boy
pubDatetime: 2026-12-06T06:00:00Z
title: CUDA 共享内存（Shared Memory）与分块矩阵乘法完全教程：从直觉误区、硬件原理到可调试实验
featured: false
draft: false
tags:
  - CUDA
  - GPU
  - 共享内存
  - 矩阵乘法
  - 体系结构
  - 性能优化
  - AI编译器
  - 教程
description: 面向初学者的 CUDA Shared Memory 与分块矩阵乘法（Tiled Matrix Multiplication）深度教程。从“加了共享内存却感觉和没用一样”的直觉困惑出发，在每个专业名词首次出现时给出通俗解释，并配备多张 Graphviz 与 Mermaid 可视化图解，逐层拆解分块计算（Tiling）、协作加载（Cooperative Loading）、双 __syncthreads() 屏障（RAW/WAR 冒险）、算术强度（Arithmetic Intensity）、硬件 Cache 与 Bank Conflict / Broadcast 广播机制，提供 1024×1024 完整可运行工程代码、TILE_WIDTH=4 最小可调试实验及编译器视角总结。
---

> **导读**：几乎每一位刚学习 **CUDA（Compute Unified Device Architecture，NVIDIA 推出的 GPU 并行计算平台与编程模型）** 的同学，在第一次看到教科书上的**分块矩阵乘法（Tiled Matrix Multiplication）**代码时，都会产生两个直击灵魂的困惑：
>
> 1. **“我算了一遍，每个元素该乘几次还是乘几次，代码里还多了一堆搬运和同步指令——用了 Shared Memory（共享内存）怎么感觉和没用没区别？”**
> 2. **“Thread（线程）明明是按行连续排列的，一个线程块（Block）怎么可能同时复用矩阵 $A$ 的行和矩阵 $B$ 的列？难道不同线程能同时读同一个共享内存地址吗？”**
>
> 本文从这两个最真实、最接地气的初学者困惑切入，**对文中首次出现的每一个专业名词都附带通俗解释**，并通过大量 **Graphviz** 与 **Mermaid** 可视化图表，把看不见的 GPU 硬件行为画出来，最后给出**完整主机端+核函数工程代码**以及一个**仅 16 个线程、可直接用 `printf` 和 `cuda-gdb` 调试的最小实验**，帮你彻底打通共享内存优化的底层逻辑。

---

## 零、初学者名词破冰速查表

在正式看代码之前，我们先花一分钟把本文即将反复遇到的 GPU 核心名词“混个脸熟”。如果你已经熟悉 CUDA 基础概念，可以快速浏览后直接进入第一章。

| 术语 | 英文全称 / 常见简写 | 一句话白话解释（比喻版） |
| :--- | :--- | :--- |
| **Host / Device** | 主机端 / 设备端 | **Host** 指 CPU 和电脑内存（RAM）；**Device** 指 GPU 显卡和显存。 |
| **Kernel** | 核函数（`__global__`） | 由 CPU 发起调用、真正在 GPU 上成千上万个线程里并行运行的函数。 |
| **Thread** | 线程 | 干活的最小“工人”。在矩阵乘法里，通常一个工人只负责算出输出矩阵 $C$ 中的一个格子。 |
| **Thread Block (CTA)** | 线程块 / 协作线程阵列 | 由若干工人组成的一个“施工小队”（比如 $16 \times 16 = 256$ 个线程）。**同一小队共享同一块 Shared Memory**，不同小队之间默认互不相通。 |
| **Grid** | 线程网格 | 整场工程所有施工小队（Block）的集合，用来覆盖整个大矩阵。 |
| **SM** | Streaming Multiprocessor（流式多处理器） | GPU 芯片内部的“独立计算车间”。一块 GPU 里有几十到上百个 SM，Block 会被派驻到某个 SM 上直到完工。 |
| **Warp** | 线程束 | GPU 硬件调度的最小“齐步走小分队”，NVIDIA GPU 上固定由 **32 个连续线程**（称为 Lane 0 ~ Lane 31）组成。 |
| **Global Memory** | 全局内存（显存） | 安装在 GPU 芯片外部的大容量“城郊大仓库”（通常几 GB 到上百 GB）。容量大，但每次去取货都要等 **几百个时钟周期**，延迟极高、带宽宝贵。 |
| **Shared Memory (SMEM)** | 共享内存（片上 SRAM） | 建在每个 SM 车间工位旁的“高速工具箱”（通常几十 KB）。容量小，但速度极快（仅约二十几个周期），且对**同一个 Block 内的所有线程可见**。 |
| **Register** | 寄存器 | 每个工人手边最贴身的“私人衣兜”，容量极小，速度最快（几乎零延迟），只有线程自己能读写。 |
| **Tiling** | 分块（切块） | 大矩阵塞不进小小的工具箱，于是像切豆腐一样把矩阵切成一块块小 **Tile（数据块）**，分批搬进工具箱算完再拼起来。 |
| **FMA** | Fused Multiply-Add（融合乘加） | 一条指令同时完成 `a * b + c`，通常计作 **2 次浮点运算（FLOPs）**。 |
| **Arithmetic Intensity** | 算术强度（AI） | 每从慢速内存读取 1 字节数据，能支撑多少次数学计算（FLOPs/Byte）。数值越高，程序越不容易被内存速度卡脖子。 |

> [!NOTE] 先记住一个核心比喻
> 把 **Global Memory** 想象成“距离车间几公里远的城郊大仓库”，把 **Shared Memory** 想象成“车间工位旁的小工具箱”。
>
> Shared Memory 的本质是**一块由程序员或编译器显式管理的片上高速缓存（User-Managed Cache / Scratchpad Memory）**。它不能自动变出算力，它的全部价值在于：**把大家都要用的零件提前从大仓库搬进工具箱里反复取用，避免成百上千个工人反复跑远路。**

下面这张图先帮你建立起 CUDA 软件编程概念与 GPU 物理硬件之间的对应关系：

```dot
digraph SoftwareHardwareMapping {
    rankdir=LR;
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [color="#475569", fontname="sans-serif", fontsize=10];

    subgraph cluster_sw {
        label="CUDA 软件编程视角（代码里写的逻辑结构）";
        style="rounded";
        color="#2563eb";
        bgcolor="#eff6ff";

        grid [label="Grid（线程网格）\n覆盖整个输出矩阵 C", fillcolor="#dbeafe", color="#1d4ed8"];
        block [label="Thread Block（线程块 / CTA）\n负责输出矩阵的一块 Tile\n同一 Block 共享 Shared Memory", fillcolor="#dbeafe", color="#1d4ed8"];
        warp [label="Warp（线程束）\n32 个连续线程同步发射指令", fillcolor="#dbeafe", color="#1d4ed8"];
        thread [label="Thread（单个线程）\n负责计算 1 个输出元素\n拥有私有 Register", fillcolor="#dbeafe", color="#1d4ed8"];

        grid -> block -> warp -> thread;
    }

    subgraph cluster_hw {
        label="GPU 物理硬件视角（芯片上的真实单元）";
        style="rounded";
        color="#16a34a";
        bgcolor="#f0fdf4";

        chip [label="整颗 GPU + 外部 Global Memory (显存)\n大容量、高延迟（数百周期）", fillcolor="#dcfce7", color="#15803d"];
        sm [label="SM（流多处理器车间）\n内部拥有 Shared Memory (几十 KB 片上 SRAM)", fillcolor="#dcfce7", color="#15803d"];
        sched [label="Warp Scheduler（线程束调度器）\n以 32 线程为单位执行 SIMT 指令", fillcolor="#dcfce7", color="#15803d"];
        alu [label="CUDA Core / Register File & 32-Bank SMEM\n算术单元与多通道片上存储体", fillcolor="#dcfce7", color="#15803d"];

        chip -> sm -> sched -> alu;
    }

    grid -> chip [style=dashed, label=" 全局分发"];
    block -> sm [style=bold, color="#dc2626", label=" 绑定 SM 至完工"];
    warp -> sched [style=bold, color="#dc2626", label=" 硬件最小调度单位"];
    thread -> alu [style=dashed, label=" 执行通道与寄存器"];
}
```

---

## 一、灵魂拷问：加了 Shared Memory，怎么感觉和没用没区别？

我们先来看一段经典的 CUDA 分块矩阵乘法核函数（假设 $A$、$B$、$C$ 均为 `width × width` 的单精度浮点数 `float` 方阵）：

```cpp
// 定义分块宽度（每个小方块为 16×16，可根据硬件资源调整）
#define TILE_WIDTH 16

__global__ void tiledMatrixMul(const float *A, const float *B, float *C, int width) {
    // 1. 在片上 Shared Memory 中为 A 和 B 的当前分块各开一块 16×16 空间
    __shared__ float tileA[TILE_WIDTH][TILE_WIDTH];
    __shared__ float tileB[TILE_WIDTH][TILE_WIDTH];

    // 2. 计算当前线程负责的输出矩阵 C 元素的全局行索引与列索引
    int row = blockIdx.y * TILE_WIDTH + threadIdx.y;
    int col = blockIdx.x * TILE_WIDTH + threadIdx.x;
    float Pvalue = 0.0f;

    // 3. 沿公共维度（K 轴）遍历计算 C[row][col] 所需的所有分块
    // 'm' 表示当前正在处理的分块编号
    for (int m = 0; m < (width + TILE_WIDTH - 1) / TILE_WIDTH; m++) {
        // 若未越界，将矩阵 A 的对应元素加载到共享内存；越界则补 0
        if (row < width && (m * TILE_WIDTH + threadIdx.x) < width) {
            tileA[threadIdx.y][threadIdx.x] = A[row * width + m * TILE_WIDTH + threadIdx.x];
        } else {
            tileA[threadIdx.y][threadIdx.x] = 0.0f;
        }

        // 若未越界，将矩阵 B 的对应元素加载到共享内存；越界则补 0
        if (col < width && (m * TILE_WIDTH + threadIdx.y) < width) {
            tileB[threadIdx.y][threadIdx.x] = B[(m * TILE_WIDTH + threadIdx.y) * width + col];
        } else {
            tileB[threadIdx.y][threadIdx.x] = 0.0f;
        }

        // 屏障 1：确保整个 Block 的所有线程都已经把数据搬进共享内存
        __syncthreads();

        // 对当前分块执行乘加运算并累加到私有寄存器 Pvalue
        for (int k = 0; k < TILE_WIDTH; k++) {
            Pvalue += tileA[threadIdx.y][k] * tileB[k][threadIdx.x];
        }

        // 屏障 2：确保所有线程都算完当前分块后，再进入下一轮覆盖加载
        __syncthreads();
    }

    // 4. 若未越界，将最终累加结果写回全局内存
    if (row < width && col < width) {
        C[row * width + col] = Pvalue;
    }
}
```

作为对比，再看看**不使用 Shared Memory 的朴素实现（Naive Matrix Multiplication）**：

```cpp
__global__ void naiveMatrixMul(const float *A, const float *B, float *C, int width) {
    int row = blockIdx.y * blockDim.y + threadIdx.y;
    int col = blockIdx.x * blockDim.x + threadIdx.x;

    if (row < width && col < width) {
        float sum = 0.0f;
        for (int k = 0; k < width; k++) {
            sum += A[row * width + k] * B[k * width + col];
        }
        C[row * width + col] = sum;
    }
}
```

### 1.1 你的直觉其实非常敏锐！

如果只站在**单个线程（Single Thread）**的视角看：

- 朴素版本：循环 `width` 次，做 `width` 次乘加，从内存读 `width` 个 $A$ 元素和 `width` 个 $B$ 元素。
- 分块版本：外层循环 `width / 16` 次、内层循环 `16` 次，一共还是做 `width` 次乘加，每个线程还是要读 `width` 次 `tileA` 和 `width` 次 `tileB`，**数学计算量一丁点都没有减少，甚至还多了写 Shared Memory 的代码和两次 `__syncthreads()` 同步等待！**

那为什么大家还要费尽心思写分块版本？

### 1.2 切换视角：从“单个线程”切换到“整个线程块（Block）”

让我们算一笔账。假设矩阵大小是 $1024 \times 1024$，每个 Block 大小是 $16 \times 16 = 256$ 个线程。

在 **朴素版本（`naiveMatrixMul`）** 里，一个 Block 的 256 个线程各自单干：
- 负责 $C$ 第 0 行的 16 个线程（`T(0,0)` ~ `T(0,15)`），全都要把 $A$ 的第 0 行（1024 个数）从 Global Memory 请求一遍——**同一份 $A$ 数据被请求了 16 次！**
- 负责 $C$ 第 0 列的 16 个线程（`T(0,0)` ~ `T(15,0)`），全都要把 $B$ 的第 0 列（1024 个数）从 Global Memory 请求一遍——**同一份 $B$ 数据也被请求了 16 次！**
- 整个 Block 算下来，仅逻辑上向 Global Memory 发起的元素读取请求总数就高达：$256 \times (1024 + 1024) = \mathbf{524,288}$ 次！

核心问题在于：**这些线程虽然在计算不同的输出格子 $C[row][col]$，但它们需要的输入数据存在海量重叠！**

```mermaid
flowchart LR
    subgraph Naive["朴素模式：Thread 各自为战（大量重复搬运）"]
        direction TB
        GM1["Global Memory（慢速显存）"]
        T00_n["Thread(0,0) 计算 C[0][0]"]
        T01_n["Thread(0,1) 计算 C[0][1]"]
        T10_n["Thread(1,0) 计算 C[1][0]"]
        GM1 -->|"读取 A 第 0 行 + B 第 0 列"| T00_n
        GM1 -->|"重复读取 A 第 0 行 + B 第 1 列"| T01_n
        GM1 -->|"读取 A 第 1 行 + 重复读取 B 第 0 列"| T10_n
    end

    subgraph Tiled["分块协作模式：Block 级先合买、再分用"]
        direction TB
        GM2["Global Memory（慢速显存）"]
        SMEM["Shared Memory（片上高速工具箱）<br/>tileA[16][16] & tileB[16][16]"]
        GRP["Block 内所有 256 个线程"]
        GM2 -->|"每人只搬 1 个 A + 1 个 B（全局访存暴降）"| SMEM
        SMEM -->|"低延迟反复复用 16 次"| GRP
    end
```

这就引出了 GPU 矩阵乘法优化中至关重要的四大核心思想：

1. **Tiling（分块计算）**：把大矩阵切分成片上放得下的小块（Tile），分批处理。
2. **Cooperative Loading（协作加载）**：一个 Block 里的线程分工合作，每人从显存只搬自己对应位置的那一小点数据，拼成完整的 Tile。
3. **Data Reuse（数据复用）**：数据一旦进入高速的 Shared Memory，Block 里的所有线程都可以多次重复读取它，不必再去惊动慢速的 Global Memory。
4. **Arithmetic Intensity（算术强度）**：通过片上复用，让每搬运 1 字节慢速显存数据所能支撑的浮点计算次数成倍暴涨。

---

## 二、最精妙的“错位设计”：加载映射 $\ne$ 计算映射

为了彻底看透这段代码，我们把 `TILE_WIDTH` 从 `16` 缩小到 **`4`**（一个 Block 共 $4 \times 4 = 16$ 个线程），逐行对比代码里的**加载阶段**和**计算阶段**：

- **加载阶段（每个线程只搬 2 个数）**：
  ```cpp
  tileA[threadIdx.y][threadIdx.x] = A[row * width + m * TILE_WIDTH + threadIdx.x];
  tileB[threadIdx.y][threadIdx.x] = B[(m * TILE_WIDTH + threadIdx.y) * width + col];
  ```
- **计算阶段（每个线程吃进一整行 + 一整列）**：
  ```cpp
  for (int k = 0; k < TILE_WIDTH; k++) {
      Pvalue += tileA[threadIdx.y][k] * tileB[k][threadIdx.x];
  }
  ```

> [!IMPORTANT] 破局关键：加载下标与计算下标完全不同！
> - 加载时下标是 `[y][x]` 和 `[y][x]`（**点对点搬运**：每个线程只负责把对应自己坐标的 1 个 $A$ 元素和 1 个 $B$ 元素抬进 Shared Memory）。
> - 计算时下标变成了 `[y][k]` 和 `[k][x]`（**交叉消费**：每个线程需要消费一整行 `tileA[y][0..3]` 和一整列 `tileB[0..3][x]`）。
>
> **线程负责搬运的数据，和线程负责计算的数据，根本不是一一对应的！** 这正是 Shared Memory 最精妙的地方：**每个数据只有一个“生产者”，却服务于一整排“消费者”。**

我们来看一个 $4 \times 4$ 分块下，以 `Thread(0, 0)`（记为 `T00`）为主角的全流程数据流向图：

```dot
digraph CooperativeLoadAndCompute {
    rankdir=TB;
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=10];
    edge [fontname="sans-serif", fontsize=9];

    subgraph cluster_load {
        label="阶段一：Cooperative Loading（协作加载：16 个线程各搬 2 个元素进 SMEM）";
        style="rounded";
        color="#2563eb";
        bgcolor="#eff6ff";

        t_load [label="线程分工搬运\nT00 搬 A[0][0], B[0][0]\nT01 搬 A[0][1], B[0][1]\nT02 搬 A[0][2], B[0][2]\nT03 搬 A[0][3], B[0][3]\nT10 搬 A[1][0], B[1][0] ...\nT20 搬 A[2][0], B[2][0] ...\nT30 搬 A[3][0], B[3][0] ...", fillcolor="#dbeafe", color="#1d4ed8"];
    }

    sync1 [label="__syncthreads() 屏障 1\n确保 32 个元素全部安全落入 Shared Memory", shape=octagon, fillcolor="#fef3c7", color="#d97706"];

    subgraph cluster_smem {
        label="片上 Shared Memory（所有线程共享可见）";
        style="rounded";
        color="#7c3aed";
        bgcolor="#f5f3ff";

        tileA [label="tileA[4][4]（高亮 T00 所需的第 0 行）\n[ a00(T00) | a01(T01) | a02(T02) | a03(T03) ]\n[ a10(T10) | a11(T11) | a12(T12) | a13(T13) ]\n[ ... ]", fillcolor="#ede9fe", color="#6d28d9"];
        tileB [label="tileB[4][4]（高亮 T00 所需的第 0 列）\n[ b00(T00) | b01 | b02 | b03 ]\n[ b10(T10) | b11 | b12 | b13 ]\n[ b20(T20) | b21 | b22 | b23 ]\n[ b30(T30) | b31 | b32 | b33 ]", fillcolor="#dcfce7", color="#15803d"];
    }

    t00_comp [label="阶段二：T00 计算 C[0][0]\nC[0][0] = a00*b00 + a01*b10 + a02*b20 + a03*b30\n（用到的 8 个操作数中，有 6 个是由其他 6 个线程帮它搬来的！）", fillcolor="#ffedd5", color="#c2410c"];

    t_load -> sync1;
    sync1 -> tileA;
    sync1 -> tileB;
    tileA -> t00_comp [color="#6d28d9", label=" 读取第 0 行 (T00~T03 搬运)"];
    tileB -> t00_comp [color="#15803d", label=" 读取第 0 列 (T00,T10,T20,T30 搬运)"];
}
```

再把格局放大到原本的 `TILE_WIDTH = 16` 和 $1024 \times 1024$ 矩阵，来看看一个 Block 的**访存账本**到底省了多少：

- **仅看单次外层 `m` 循环（处理一个 $16 \times 16$ 分块）**：
  - 不用 Shared Memory：256 个线程每人读 16 个 $A$ + 16 个 $B$ $\implies 16 \times 16 \times 16 \times 2 = \mathbf{8,192}$ 次 Global Memory 逻辑元素读取。
  - 使用 Shared Memory：256 个线程每人只从显存读 1 个 $A$ + 1 个 $B$ $\implies 16 \times 16 \times 2 = \mathbf{512}$ 次 Global Memory 逻辑元素读取。
  - **单次分块的逻辑全局访存量直接下降 $93.75\%$，实现 $16\times$ 数据复用！**

- **完整跑完整个 $1024 \times 1024$ 矩阵（外层循环 $1024 / 16 = 64$ 轮），单个 Block 的对比账本**：

| 对比指标 | 朴素实现（无 SMEM） | 分块实现（`TILE_WIDTH=16`） | 变化本质 |
| :--- | ---: | ---: | :--- |
| 每个 Block 的线程数 | 256 | 256 | 相同 |
| 数学 FMA 乘加总次数 | 262,144 | 262,144 | **计算量完全不变** |
| Global Memory 逻辑元素读取次数 | **524,288** | **32,768** | **降为原来的 1/16** |
| Global Memory 逻辑读取字节数 | 2 MiB | 128 KiB | 慢速仓库往返暴降 93.75% |
| Shared Memory 元素写入次数 | 0 | 32,768 | 新增：搬入工具箱 |
| Shared Memory 元素读取次数 | 0 | 524,288 | 新增：从工具箱高频读取 |
| Shared Memory 空间占用 | 0 | **2 KiB** | $(16\times 16 \times 2) \times 4\text{ B}$ |
| Block 同步次数（`__syncthreads`） | 0 | 128 | 64 轮 $\times$ 每轮 2 次 |

> [!TIP] 读懂访存账本背后的真相
> 你可以清楚地看到：**总的“逻辑访存动作次数”不仅没少，反而多了写入 Shared Memory 那一步！**
> 但是，**524,288 次慢如蜗牛的外部 Global Memory 访问，被成功替换成了 524,288 次极高速的片上 Shared Memory 访问**。这就是存储层次（Memory Hierarchy）优化的本质：**用空间换时间，用廉价高速访存替代昂贵慢速访存。**

---

## 三、为什么要沿 $K$ 轴分块循环？两个 `__syncthreads()` 分别在防什么？

### 3.1 为什么不能把整行 $A$ 和整列 $B$ 一口气全塞进 Shared Memory？

矩阵乘法涉及三个维度：

$$C_{M \times N} = A_{M \times K} \times B_{K \times N}$$

- **空间划分**：`grid` 和 `block` 把输出矩阵的 $(M, N)$ 两个维度切成了无数个 $16 \times 16$ 的 Block。
- **时间划分**：外层的 `for (int m = 0; ...)` 循环，沿着公共的归约维度（Reduce 轴，即 $K$ 轴）一格一格向右/向下推进。

为什么非要切 $K$ 轴？**因为 Shared Memory 的容量非常有限！**
假设 $K = 1024$：
- 如果不切 $K$ 轴，一口气把 16 行 $A$ 和 16 列 $B$ 全放进 Shared Memory，单 Block 就需要 $(16 \times 1024 + 1024 \times 16) \times 4\text{ B} = \mathbf{128\text{ KiB}}$（在很多 GPU 上会直接超出单 Block 48 KiB 的默认上限，或者把 SM 的容量一口吃光）。
- 沿 $K$ 轴切成 16 宽的分块后，每次只需要 $(16 \times 16 + 16 \times 16) \times 4\text{ B} = \mathbf{2\text{ KiB}}$，然后**像一个循环使用的“周转餐盘”一样，算完一块就用下一块的数据覆盖原位**。

```mermaid
flowchart TD
    Start["初始化累加器 Pvalue = 0.0f<br/>设分块索引 m = 0"] --> Load["协作加载第 m 块<br/>tileA[y][x] ← A 分块，tileB[y][x] ← B 分块<br/>（越界位置自动补 0.0f）"]
    Load --> Sync1["屏障 1：__syncthreads()<br/>确保全 Block 数据全部加载完毕（防 RAW 写后读冒险）"]
    Sync1 --> Compute["内层循环 k = 0 .. TILE_WIDTH-1<br/>Pvalue += tileA[y][k] * tileB[k][x]<br/>（高速片上多次复用）"]
    Compute --> Sync2["屏障 2：__syncthreads()<br/>确保全 Block 当前分块计算完毕（防 WAR 读后写冒险）"]
    Sync2 --> Check{"是否还有下一个 K 轴分块？<br/>m + 1 < ceil(width / TILE_WIDTH)"}
    Check -->|"是（m++，覆盖复用同一块 SMEM）"| Load
    Check -->|"否（全部 K 轴分块处理完毕）"| Write["未越界线程写回结果<br/>C[row][col] = Pvalue"]
```

### 3.2 为什么循环体里必须有两个 `__syncthreads()`？

`__syncthreads()` 是 CUDA 的**块内同步屏障（Barrier）**——同一 Block 内的所有线程都必须停在屏障前，直到最后一名队员也赶到，大家才一起放行。

很多初学者会问：“我在加载完加一个 `__syncthreads()` 不就够了吗？为什么计算完还要再加一个？”

因为 GPU 内部不同的 **Warp（线程束）** 执行进度并不是锁死同步的（有的 Warp 可能提前算完，有的 Warp 可能还在慢悠悠地算），两个屏障解决的是**两种截然不同的数据冒险（Data Hazard）**：

1. **第一个 `__syncthreads()`（加载之后、计算之前）$\to$ 防止 RAW（Read After Write，写后读）冒险**：
   确保“大家都把菜端上桌了再动筷子”。否则跑得快的 Warp 0 已经开始算了，结果跑得慢的 Warp 3 还没把对应的 `tileA` 元素写入 Shared Memory，Warp 0 就会读到上一次循环残留的旧数据或未初始化的垃圾数据。
2. **第二个 `__syncthreads()`（计算之后、下一轮加载之前）$\to$ 防止 WAR（Write After Read，读后写）冒险**：
   确保“大家都吃完了再撤盘换菜”。假如没有第二个屏障，算得快的 Warp 0 已经结束本轮 `k` 循环，率先跳进 `m + 1` 轮把新分块的数据覆盖写进 `tileA` 和 `tileB`；而此时算得慢的 Warp 3 还在计算第 `m` 轮！它读到的就会是**被偷梁换柱的下一轮数据**，结果瞬间算错。

```mermaid
sequenceDiagram
    autonumber
    participant W0 as Warp 0（跑得快的小队）
    participant W1 as Warp 1（跑得慢的小队）
    participant SMEM as Shared Memory（tileA / tileB 缓冲区）

    Note over W0,SMEM: 第 m 轮：生产者—消费者周期开始
    W0->>SMEM: 写入属于自己的 Tile m 元素
    W1->>SMEM: 写入较慢，稍后完成 Tile m 写入
    Note over W0,W1: 🛑 Barrier 1: __syncthreads()（防 RAW 写后读冒险）
    W0-->>W0: W0 先到达屏障，原地等待 W1 写完

    Note over W0,SMEM: 确认全员写完，开始读取计算
    W0->>SMEM: 读取并完成 Tile m 乘加计算（早早算完）
    W1->>SMEM: 仍在读取 Tile m 进行乘加计算...
    Note over W0,W1: 🛑 Barrier 2: __syncthreads()（防 WAR 读后写冒险）
    W0-->>W0: W0 先到达屏障，被拦住！严禁提前覆盖 SMEM
    W1->>SMEM: W1 终于读完 Tile m
    Note over W0,W1: 全员消费完毕，放行进入第 m+1 轮覆盖写入！
```

> [!WARNING] 致命死锁陷阱：绝不能把 `__syncthreads()` 放进条件分支里！
> `__syncthreads()` 要求**整个 Block 的每一个线程**都必须到达该同步点。
> 如果你把 `__syncthreads()` 写进只让部分线程进入的 `if (row < width)` 分支中，那么越界未进入该分支的线程会直接跳过屏障，而进入分支的线程会永远死等这些“缺席的队友”，导致 GPU 核函数永久**死锁（Deadlock）**！
>
> 回头看本文开头的 `tiledMatrixMul` 代码：边界检查 `if (...)` 只包裹了赋值语句，而两次 `__syncthreads()` 都在外层主循环体中，所有线程都会执行到——这才是安全规范的写法。

---

## 四、深水区三连问：打破最容易卡住你的三个认知误区

理解了基本流程后，我们来啃下三块最硬、也最容易产生直觉偏差的骨头。

### 4.1 追问一：Shared Memory 跟 Block 绑定，怎么保证需要共享的线程刚好在同一 Block？

先明确 Shared Memory 的作用域边界：
- 同一个 Block 内的所有线程（无论是否属于同一个 Warp）都可以读写本 Block 的 `tileA` 和 `tileB`；
- 普通 Shared Memory 对**其他 Block 完全隔离**（注：Hopper H100+ 架构引入了 **Thread Block Cluster 线程块簇** 与 **Distributed Shared Memory 分布式共享内存**，允许簇内相邻 SM 的 Block 跨块访问彼此的 SMEM，但传统模型下仍以 Block 为边界）。

那么，**为什么需要共享数据的线程刚好落在同一个 Block？**
答案不是 Shared Memory 有什么智能魔法，而是**人类/编译器先分析了矩阵乘法的数学依赖，主动设计了匹配的二维 Block 划分！**

从公式 $C_{i,j} = \sum_k A_{i,k} B_{k,j}$ 可知：
- $C$ 中**同一行**的元素，共用 $A$ 的同一行；
- $C$ 中**同一列**的元素，共用 $B$ 的同一列。

因此我们用这两行索引映射把 $C$ 切成二维方块：
```cpp
int row = blockIdx.y * TILE_WIDTH + threadIdx.y;
int col = blockIdx.x * TILE_WIDTH + threadIdx.x;
```
这保证了一个 $16 \times 16$ 的 Block 负责一块集中在一起的矩形区域，块内同行的 16 个线程自然共享 $A$ 的同一行，同列的 16 个线程自然共享 $B$ 的同一列。

#### 延伸推导：为什么 256 个线程要排成 $16 \times 16$，而不是 $1 \times 256$ 或 $8 \times 32$？

假设一个 Block 固定拥有 $256$ 个线程，负责输出矩形 $M_b \times N_b = 256$ 个元素。对于 $K$ 轴上的一个分块 $K_b$：
- 需要加载的 $A$ 数据量 $= M_b \cdot K_b$（每个元素被复用 $N_b$ 次）；
- 需要加载的 $B$ 数据量 $= K_b \cdot N_b$（每个元素被复用 $M_b$ 次）；
- 执行的总乘加次数 $= M_b \cdot N_b \cdot K_b$。

| Block 形状 ($M_b \times N_b$) | $A$ 元素复用倍数 ($N_b$) | $B$ 元素复用倍数 ($M_b$) | $K_b=16$ 时需搬入 SMEM 的总元素数 | 理想化输入算术强度（FLOPs/Byte） |
| :---: | :---: | :---: | :---: | :---: |
| $1 \times 256$ | 256× | 1×（无复用！） | $(1 + 256) \times 16 = 4,112$ | $0.50$ |
| $4 \times 64$ | 64× | 4× | $(4 + 64) \times 16 = 1,088$ | $1.88$ |
| $8 \times 32$ | 32× | 8× | $(8 + 32) \times 16 = 640$ | $3.20$ |
| **$16 \times 16$** | **16×** | **16×** | **$(16 + 16) \times 16 = 512$（最小！）** | **$4.00$（最高！）** |
| $32 \times 8$ | 8× | 32× | $(32 + 8) \times 16 = 640$ | $3.20$ |

由基本不等式可知，当 $M_b N_b = 256$ 固定时：

$$M_b + N_b \ge 2\sqrt{M_b N_b} = 32$$

**当且仅当 $M_b = N_b = 16$ 时取等号**，此时搬运量最小、对 $A$ 和 $B$ 的复用能力达到完美平衡！（注：真实高性能工业库如 cuBLAS/CUTLASS 还会考虑合并访存、寄存器分块与 Tensor Core 指令形状，因此常用非正方形 Tile 如 $128 \times 256$，但原理一脉相承。）

同时别忘了：**不同 Block 之间仍然存在冗余！** 比如 `Block(0, 0)` 和 `Block(0, 1)` 负责 $C$ 的同一横条，它们都需要同一块 $A$ 的分块，但只能各自加载一份到自己的 SMEM 中。跨 Block 的复用要靠硬件 **L2 Cache**、**Block Swizzling（块调度重排）** 或 Hopper 的 **Cluster Multicast（簇组播）** 来缓解：

| 数据复用作用域 | 常见实现机制 |
| :--- | :--- |
| 同一 **Thread** 内 | **Register Tiling**（寄存器分块，1 个线程算多个 $C$ 元素） |
| 同一 **Warp** 内 | Register、**Warp Shuffle**（线程束洗牌）、Shared Memory |
| 同一 **Block** 内 | **Shared Memory**（本文核心） |
| 同一 **Cluster** 内 | Distributed Shared Memory（Hopper+ 新特性） |
| 不同 **Block** 之间 | **L2 Cache**、Block Swizzling |

---

### 4.2 追问二（最常见卡点）：“Thread 按行连续排列，应该只能复用 $A$ 或 $B$ 中的一个，怎么可能同时共享两处？”

这个疑问非常经典，许多已经会写 CUDA 的工程师也会在这里卡住。它的根源在于混淆了三个完全不同层级的概念，并下意识地**把 Shared Memory 误当成了“按 Lane 绑定的 SIMD 私有寄存器”**！

```dot
digraph SIMDvsSMEM {
    rankdir=TB;
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=10];

    subgraph cluster_wrong {
        label="❌ 错误心理模型：把 SMEM 当成 Lane 私有存储（只能一对一）";
        style="rounded";
        color="#dc2626";
        bgcolor="#fef2f2";

        w_t0 [label="T0", fillcolor="#fee2e2", color="#b91c1c"];
        w_t1 [label="T1", fillcolor="#fee2e2", color="#b91c1c"];
        w_t2 [label="T2", fillcolor="#fee2e2", color="#b91c1c"];
        w_t3 [label="T3", fillcolor="#fee2e2", color="#b91c1c"];

        w_m0 [label="Mem[0]", fillcolor="#fecaca", color="#b91c1c"];
        w_m1 [label="Mem[1]", fillcolor="#fecaca", color="#b91c1c"];
        w_m2 [label="Mem[2]", fillcolor="#fecaca", color="#b91c1c"];
        w_m3 [label="Mem[3]", fillcolor="#fecaca", color="#b91c1c"];

        w_t0 -> w_m0;
        w_t1 -> w_m1;
        w_t2 -> w_m2;
        w_t3 -> w_m3;
    }

    subgraph cluster_right {
        label="✅ 真实硬件模型：Shared Memory 是全块可任意寻址的交叉共享存储";
        style="rounded";
        color="#16a34a";
        bgcolor="#f0fdf4";

        r_t0 [label="T0", fillcolor="#dcfce7", color="#15803d"];
        r_t1 [label="T1", fillcolor="#dcfce7", color="#15803d"];
        r_t2 [label="T2", fillcolor="#dcfce7", color="#15803d"];
        r_t3 [label="T3", fillcolor="#dcfce7", color="#15803d"];

        xbar [label="Shared Memory 交叉路由开关\n（地址仲裁 + Bank 并发 + Broadcast 广播）", fillcolor="#fef3c7", color="#d97706"];

        r_m0 [label="tile[0]", fillcolor="#dbeafe", color="#1d4ed8"];
        r_m1 [label="tile[1]", fillcolor="#dbeafe", color="#1d4ed8"];
        r_m2 [label="tile[2]", fillcolor="#dbeafe", color="#1d4ed8"];
        r_m3 [label="tile[3]", fillcolor="#dbeafe", color="#1d4ed8"];

        r_t0 -> xbar;
        r_t1 -> xbar;
        r_t2 -> xbar;
        r_t3 -> xbar;

        xbar -> r_m0;
        xbar -> r_m1;
        xbar -> r_m2;
        xbar -> r_m3;
    }
}
```

让我们直接解剖 $16 \times 16$ Block 中，**Warp 0（即线性编号 `tid = y * 16 + x` 的 Thread 0 ~ 31，共覆盖第 0 行和第 1 行）** 在 `k = 0` 时的真实访问行为：

| Thread ID | 二维坐标 `(y, x)` | 本条指令读取 `tileA[y][0]` | 本条指令读取 `tileB[0][x]` |
| :---: | :---: | :---: | :---: |
| **0** | `(0, 0)` | **`tileA[0][0]`** | **`tileB[0][0]`** |
| **1** | `(0, 1)` | **`tileA[0][0]`** | `tileB[0][1]` |
| ... | ... | ... | ... |
| **15** | `(0, 15)` | **`tileA[0][0]`** | `tileB[0][15]` |
| **16** | `(1, 0)` | `tileA[1][0]` | **`tileB[0][0]`** |
| **17** | `(1, 1)` | `tileA[1][0]` | `tileB[0][1]` |
| ... | ... | ... | ... |
| **31** | `(1, 15)` | `tileA[1][0]` | `tileB[0][15]` |

你看：
1. **读 $A$ 时**：连续的 `T0~T15` 全都要读同一个地址 `tileA[0][0]`；`T16~T31` 全都要读 `tileA[1][0]`（**Warp 内 16× 复用**）。
2. **读 $B$ 时**：不连续的 `T0` 和 `T16` 同时读 `tileB[0][0]`，`T1` 和 `T17` 同时读 `tileB[0][1]`（**Warp 内 2× 复用**，其余 14 次复用发生在后续的 Warp 1 ~ Warp 7 中！）。

如果把 Block 改成 `dim3 block(32, 8)`（一个 Warp 恰好独占 1 行），那么在单个 Warp 内，$B$ 确实只有 1 次复用（没有 Warp 内复用），**但不同 Warp 在不同时刻仍会读取驻留在 SMEM 里的同一份 $B$！**

这就引出了数据复用的两个重要维度：
- **Spatial Reuse（空间复用）**：同一条 Warp 指令执行瞬间，多个线程同时读取同一份数据（由硬件广播完成）。
- **Temporal Reuse（时间复用）**：数据驻留在 SMEM 中，不同 Warp（比如 Warp 0、Warp 1、...、Warp 7）在不同时间先后读取同一份数据，不需要回 Global Memory 重新拉取。

#### 硬件如何允许多个线程“同时读取同一处共享内存”？——32-Bank 与 Broadcast 广播机制

NVIDIA GPU 的 Shared Memory 并不是一根单车道，而是被切分成了 **32 个并行的存储体（Memory Bank）**。对于 4 字节（`float`）数据，默认映射规则为：

$$\text{bank\_id} = \left(\frac{\text{byte\_address}}{4}\right) \bmod 32$$

在同一次 Warp 访存中，会出现三种截然不同的硬件情形：

```dot
digraph BankAccessPatterns {
    rankdir=TB;
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=10];

    subgraph cluster_c1 {
        label="情形 1：不同线程读不同 Bank → 并行直出（0 冲突）";
        style="rounded";
        color="#16a34a";
        bgcolor="#f0fdf4";
        c1_t [label="T0, T1, T2, T3\n访问 Addr 0, 1, 2, 3", fillcolor="#dcfce7", color="#15803d"];
        c1_b [label="Bank 0 | Bank 1 | Bank 2 | Bank 3\n四车道同时响应", fillcolor="#bbf7d0", color="#15803d"];
        c1_t -> c1_b;
    }

    subgraph cluster_c2 {
        label="情形 2：多个线程读【同 Bank 同地址】→ Broadcast 广播（0 冲突！）";
        style="rounded";
        color="#2563eb";
        bgcolor="#eff6ff";
        c2_t [label="T0 ~ T15\n同时请求 tileA[0][0]", fillcolor="#dbeafe", color="#1d4ed8"];
        c2_b [label="Bank 0 / Addr 0\n只读 1 次，硬件直接广播分发给 16 个线程！", fillcolor="#bfdbfe", color="#1d4ed8"];
        c2_t -> c2_b;
    }

    subgraph cluster_c3 {
        label="情形 3：多个线程读【同 Bank 不同地址】→ Bank Conflict（堵车串行化！）";
        style="rounded";
        color="#dc2626";
        bgcolor="#fef2f2";
        c3_t [label="T0, T1, T2, T3\n分别请求 Addr 0, 32, 64, 96", fillcolor="#fee2e2", color="#b91c1c"];
        c3_b [label="全部撞进 Bank 0 的不同行\n必须分 4 拍排队串行读取（4-way 冲突）", fillcolor="#fecaca", color="#b91c1c"];
        c3_t -> c3_b;
    }
}
```

验证一下我们的 `tiledMatrixMul` 代码（`TILE_WIDTH = 16`，以标量访存模式与各自基址落在 Bank 0 为例）：
- 读 `tileA[threadIdx.y][k]` 时：Warp 0 的前 16 个线程读 `tileA[0][k]`（同 Bank 同地址），后 16 个线程读 `tileA[1][k]`（偏移差 16 个元素，在另一个 Bank 上同地址）。**硬件触发两次广播，0 Bank Conflict！**
- 读 `tileB[k][threadIdx.x]` 时：16 个列号对应 **16 个连续不同的 Bank**（`Bank 0` ~ `Bank 15`），其中第 0 行和第 1 行的同列线程（如 `T0` 和 `T16`）读取的是**同一个地址**，同样各自触发广播。**0 Bank Conflict！**

> [!TIP] 记住正确的 SIMT 硬件模型
> 在 **SIMT（Single Instruction, Multiple Threads，单指令多线程）** 架构中，同一个 Warp 的线程执行的是**同一条指令**，但每个线程可以自己独立计算**操作数地址**：
>
> ```cpp
> Address addresses[32]; // 32 个 Lane 各自算出要读的地址（可以不同，也可以相同！）
> Value results[32] = SharedMemoryLoad(addresses);
> ```
>
> **Thread 的一维连续排列只决定谁和谁在同一个 Warp 里执行指令，绝不限制它们访问 Shared Memory 的哪个角落！**

---

### 4.3 追问三：那 `TILE_WIDTH` 越大越好吗？况且 GPU 不是本来就有 L1/L2 Cache 吗？

#### （1）为什么 `TILE_WIDTH` 不能无限放大？

用理想的**算术强度（Arithmetic Intensity, AI）**公式（仅计输入逻辑读取，一次 FMA 计为 2 FLOPs，一个 `float` 占 4 Bytes）计算：
- 朴素矩阵乘法（每算 1 次 FMA 读 2 个 `float`）：$AI_{\text{naive}} = \frac{2}{2 \times 4} = \mathbf{0.25}\text{ FLOPs/Byte}$
- 分块矩阵乘法（每算 $T^3$ 次 FMA 只从 Global 读 $2T^2$ 个 `float`）：

$$AI_{\text{tiled}} = \frac{2T^3}{2T^2 \times 4} = \frac{T}{4}\text{ FLOPs/Byte}$$

| `TILE_WIDTH` ($T$) | 每 Block 线程数 ($T^2$) | SMEM 占用 ($2T^2 \times 4\text{ B}$) | 理论算术强度 ($T/4$) | 工程现实制约 |
| :---: | ---: | ---: | ---: | :--- |
| **4** | 16 | 0.125 KiB | 1.0 | 线程太少（连半个 Warp 都凑不满），硬件浪费严重 |
| **8** | 64 | 0.5 KiB | 2.0 | 复用偏低 |
| **16** | 256 | 2.0 KiB | 4.0 | **经典甜点值**，兼顾复用与 SM 资源驻留 |
| **32** | **1,024** | 8.0 KiB | 8.0 | **已撞上 CUDA 单 Block 最大线程数上限（1024）**，易导致寄存器或 SMEM 挤占，降低 SM 上的 **Occupancy（驻留率，同时活跃的 Warp 比例）**，反而削弱延迟隐藏能力！ |

#### （2）GPU 本来就有硬件 L1/L2 Cache，16× 复用能直接带来 16 倍加速吗？

**不能！** 这也是做性能分析时必须保持清醒的地方。

在 `naiveMatrixMul` 里，硬件其实已经默默干了很多脏活累活：
1. **Memory Coalescing（合并访存）**：同 Warp 内相邻线程访问 `B[k * width + col]` 时地址天然连续，硬件会自动合并成极少量的显存事务；
2. **同地址访问合并**：同 Warp 内相邻线程同时请求 `A[row * width + k]` 的同一个地址，硬件会合并请求；
3. **L1 / L2 Cache（硬件高速缓存）**：刚刚读过的 $A$ 和 $B$ 数据大概率还热乎地躺在 L1/L2 Cache 里。

根据 *NVIDIA CUDA C++ Best Practices Guide* 中矩阵乘法 $C = AB$ 在 Tesla V100 上的实测示例：
- 未优化版本有效带宽：**119.9 GB/s**
- 用 Shared Memory 缓存 $A$：**144.4 GB/s**
- 用 Shared Memory 同时缓存 $A$ 和 $B$：**195.5 GB/s**（约 **1.63 倍**有效带宽提升，而非理论逻辑访存降幅对应的 16 倍）。

那么 Shared Memory 相比硬件 Cache 不可替代的价值是什么？**确定性与显式控制权！** L1 Cache 会因为容量竞争、替换策略被别的线程踢出数据（Cache Thrashing），而 Shared Memory 的数据驻留与生命周期完全掌握在程序员/编译器手里。

---

## 五、完整可运行工程实现与常见陷阱（1024×1024）

下面给出包含**核函数（Device）**与**主机端调度（Host）**的完整、规范工程代码（`tiled_matmul.cu`），并对关键工程技巧逐一拆解。

### 5.1 完整代码实现

```cpp
#include <cuda_runtime.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

// 定义分块宽度（可根据硬件能力调整）
#define TILE_WIDTH 16

// 1. 核函数代码（运行在 GPU 上）
__global__ void tiledMatrixMul(const float *A, const float *B, float *C, int width) {
    // 为矩阵 A 和 B 的分块分配共享内存
    __shared__ float tileA[TILE_WIDTH][TILE_WIDTH];
    __shared__ float tileB[TILE_WIDTH][TILE_WIDTH];

    // 计算当前线程负责的输出矩阵 C 元素的行索引与列索引
    int row = blockIdx.y * TILE_WIDTH + threadIdx.y;
    int col = blockIdx.x * TILE_WIDTH + threadIdx.x;
    float Pvalue = 0.0f;

    // 遍历计算 C[row][col] 所需的所有分块
    // 'm' 表示沿公共维度（K 轴）方向的分块索引
    for (int m = 0; m < (width + TILE_WIDTH - 1) / TILE_WIDTH; m++) {
        // 若未越界，将矩阵 A 的对应元素加载到共享内存
        if (row < width && (m * TILE_WIDTH + threadIdx.x) < width) {
            tileA[threadIdx.y][threadIdx.x] = A[row * width + m * TILE_WIDTH + threadIdx.x];
        } else {
            tileA[threadIdx.y][threadIdx.x] = 0.0f;
        }

        // 若未越界，将矩阵 B 的对应元素加载到共享内存
        if (col < width && (m * TILE_WIDTH + threadIdx.y) < width) {
            tileB[threadIdx.y][threadIdx.x] = B[(m * TILE_WIDTH + threadIdx.y) * width + col];
        } else {
            tileB[threadIdx.y][threadIdx.x] = 0.0f;
        }

        // 同步线程，确保所有数据均已加载进共享内存（防止 RAW 写后读冒险）
        __syncthreads();

        // 对当前分块执行乘加运算并累加结果
        for (int k = 0; k < TILE_WIDTH; k++) {
            Pvalue += tileA[threadIdx.y][k] * tileB[k][threadIdx.x];
        }

        // 同步线程，确保在加载新分块前当前分块的计算已全部完成（防止 WAR 读后写冒险）
        __syncthreads();
    }

    // 若未越界，将最终结果写回全局内存
    if (row < width && col < width) {
        C[row * width + col] = Pvalue;
    }
}

void initializeMatrix(float *mat, int width) {
    for (int i = 0; i < width * width; i++) {
        mat[i] = (float)(rand() % 100) / 100.0f;
    }
}

// 2. 主机端代码（运行在 CPU 上，负责数据管理与启动核函数）
int main() {
    // 设置矩阵维度（方阵）
    int width = 1024; // 示例：1024 x 1024 矩阵
    size_t size = (size_t)width * width * sizeof(float);

    // 为矩阵 A、B 和 C 分配主机内存
    float *h_A = (float *)malloc(size);
    float *h_B = (float *)malloc(size);
    float *h_C = (float *)malloc(size);
    if (!h_A || !h_B || !h_C) {
        fprintf(stderr, "Host memory allocation failed!\n");
        exit(EXIT_FAILURE);
    }

    // 使用随机值初始化矩阵 A 和 B
    srand((unsigned int)time(NULL));
    initializeMatrix(h_A, width);
    initializeMatrix(h_B, width);

    // 分配设备显存
    float *d_A, *d_B, *d_C;
    cudaError_t err;
    err = cudaMalloc((void **)&d_A, size);
    if (err != cudaSuccess) { fprintf(stderr, "cudaMalloc d_A error: %s\n", cudaGetErrorString(err)); exit(EXIT_FAILURE); }
    err = cudaMalloc((void **)&d_B, size);
    if (err != cudaSuccess) { fprintf(stderr, "cudaMalloc d_B error: %s\n", cudaGetErrorString(err)); exit(EXIT_FAILURE); }
    err = cudaMalloc((void **)&d_C, size);
    if (err != cudaSuccess) { fprintf(stderr, "cudaMalloc d_C error: %s\n", cudaGetErrorString(err)); exit(EXIT_FAILURE); }

    // 将矩阵 A 和 B 从主机拷贝到设备显存
    cudaMemcpy(d_A, h_A, size, cudaMemcpyHostToDevice);
    cudaMemcpy(d_B, h_B, size, cudaMemcpyHostToDevice);

    // 配置核函数启动参数（Block 尺寸与 Grid 网格尺寸）
    dim3 threadsPerBlock(TILE_WIDTH, TILE_WIDTH);
    dim3 blocksPerGrid(
        (width + TILE_WIDTH - 1) / TILE_WIDTH,
        (width + TILE_WIDTH - 1) / TILE_WIDTH
    );

    // 启动分块矩阵乘法核函数
    tiledMatrixMul<<<blocksPerGrid, threadsPerBlock>>>(d_A, d_B, d_C, width);

    // 检查核函数启动配置错误
    err = cudaGetLastError();
    if (err != cudaSuccess) { fprintf(stderr, "Kernel launch error: %s\n", cudaGetErrorString(err)); exit(EXIT_FAILURE); }

    // 可选：显式同步以立刻捕获核函数运行时错误
    err = cudaDeviceSynchronize();
    if (err != cudaSuccess) { fprintf(stderr, "Kernel execution error: %s\n", cudaGetErrorString(err)); exit(EXIT_FAILURE); }

    // 将结果矩阵 C 拷贝回主机内存
    cudaMemcpy(h_C, d_C, size, cudaMemcpyDeviceToHost);

    // 释放设备显存与主机内存
    cudaFree(d_A);
    cudaFree(d_B);
    cudaFree(d_C);
    free(h_A);
    free(h_B);
    free(h_C);

    printf("Tile-based matrix multiplication completed successfully!\n");
    return 0;
}
```

### 5.2 初学者必看的 4 个工程细节与常见陷阱

1. **整数向上取整技巧**：`(width + TILE_WIDTH - 1) / TILE_WIDTH` 是 C/C++ 整数除法中经典的向上取整写法。即便 `width = 100` 不是 `16` 的倍数，也能算出需要 `7` 个分块，绝不会漏掉尾部元素。
2. **越界补 `0.0f` 的妙用（Boundary Padding）**：当最后一个分块超出矩阵真实边界时，不要直接 `continue` 跳过加载，而是往共享内存里老老实实写入 `0.0f`。这样内层的 `for (int k = 0; k < TILE_WIDTH; k++)` 就能保持所有线程整齐一致、无需分支判断，乘以 `0.0f` 也不会污染累加和 `Pvalue`。
3. **异步启动与错误检查**：`cudaGetLastError()` 只能捕获启动参数不合法等 Launch 错误；核函数是**异步发射**的，加上 `cudaDeviceSynchronize()` 才能在 CPU 端立刻捕获执行期间的内存越界错误（若不加，紧随其后的 `cudaMemcpy(..., cudaMemcpyDeviceToHost)` 也会隐式同步）。
4. **常见陷阱排查清单**：
   - 忘记任意一个 `__syncthreads()` $\to$ 发生 **Race Condition（竞态条件）**，结果随机出错；
   - 把 `__syncthreads()` 写进 `if` 分支 $\to$ **Deadlock（死锁）**；
   - 共享内存尺寸算错或全局内存不检查 `row < width && col < width` $\to$ **Out-of-Bounds 越界崩溃**；
   - 调试建议：先用小尺寸（如 $4 \times 4$ 或 $17 \times 17$ 非整数倍矩阵）与 CPU 朴素结果比对，性能分析时使用 **NVIDIA Nsight Compute** 观察共享内存吞吐量、Bank Conflict 与 Occupancy。

---

## 六、动手实操：`TILE_WIDTH = 4` 最小可调试 CUDA 实验

如果你还是觉得脑子里转不过弯来，最好的办法就是**跑一个最小实验，亲眼看着每个线程打印出来！**

我们去掉复杂的 Grid 划分和 $K$ 轴循环，只留：
- 两个 $4 \times 4$ 矩阵：$A = [1..16]$，$B = [101..116]$；
- 仅启动 **1 个 Block**，包含 $4 \times 4 = 16$ 个线程；
- 用 **Unified Memory（统一内存 `cudaMallocManaged`，CPU 与 GPU 可共享同一指针）** 简化代码，并在核函数里打印关键日志。

### 6.1 完整实验代码（`shared_mem_demo.cu`）

```cpp
#include <cstdio>
#include <cstdlib>
#include <cuda_runtime.h>

#define TILE_WIDTH 4

#define CHECK(call)                                           \
    do {                                                      \
        cudaError_t err = (call);                             \
        if (err != cudaSuccess) {                             \
            fprintf(stderr, "%s\n", cudaGetErrorString(err)); \
            exit(EXIT_FAILURE);                               \
        }                                                     \
    } while (0)

__global__ void matrixMul(const float *A, const float *B, float *C) {
    __shared__ float tileA[TILE_WIDTH][TILE_WIDTH];
    __shared__ float tileB[TILE_WIDTH][TILE_WIDTH];

    int x = threadIdx.x;
    int y = threadIdx.y;
    int tid = y * TILE_WIDTH + x;

    // 阶段一：每个线程负责搬运 2 个元素进 Shared Memory
    tileA[y][x] = A[tid];
    tileB[y][x] = B[tid];

    printf(
        "[LOAD] T%02d (%d,%d): tileA[%d][%d] = %.0f, tileB[%d][%d] = %.0f\n",
        tid, y, x, y, x, tileA[y][x], y, x, tileB[y][x]
    );

    __syncthreads();

    // 阶段二：读取 Shared Memory 进行点积计算
    float sum = 0.0f;
    for (int k = 0; k < TILE_WIDTH; k++) {
        float a = tileA[y][k];
        float b = tileB[k][x];

        // 反推这两个数据原本是由哪两个线程搬进来的
        int a_loader = y * TILE_WIDTH + k;
        int b_loader = k * TILE_WIDTH + x;

        sum += a * b;

        // 打印 T00 的完整过程，以及所有线程在 k=2 时刻的行为
        if (tid == 0 || k == 2) {
            printf(
                "[COMPUTE] T%02d k=%d: A[%d][%d]=%.0f (from T%02d), "
                "B[%d][%d]=%.0f (from T%02d), sum=%.0f\n",
                tid, k, y, k, a, a_loader, k, x, b, b_loader, sum
            );
        }
    }

    C[tid] = sum;
}

void printMatrix(const char *name, const float *data) {
    printf("\nMatrix %s:\n", name);
    for (int y = 0; y < TILE_WIDTH; y++) {
        for (int x = 0; x < TILE_WIDTH; x++) {
            printf("%8.0f", data[y * TILE_WIDTH + x]);
        }
        printf("\n");
    }
}

int main() {
    constexpr int count = TILE_WIDTH * TILE_WIDTH;
    constexpr int bytes = count * sizeof(float);

    float *A, *B, *C;
    CHECK(cudaMallocManaged(&A, bytes));
    CHECK(cudaMallocManaged(&B, bytes));
    CHECK(cudaMallocManaged(&C, bytes));

    for (int i = 0; i < count; i++) {
        A[i] = (float)(i + 1);
        B[i] = (float)(i + 101);
        C[i] = 0.0f;
    }

    printMatrix("A", A);
    printMatrix("B", B);

    printf("\n========== Kernel Start ==========\n");
    dim3 grid(1, 1);
    dim3 block(TILE_WIDTH, TILE_WIDTH);
    matrixMul<<<grid, block>>>(A, B, C);

    CHECK(cudaGetLastError());
    CHECK(cudaDeviceSynchronize());
    printf("\n========== Kernel End ==========\n");

    printMatrix("C", C);

    CHECK(cudaFree(A));
    CHECK(cudaFree(B));
    CHECK(cudaFree(C));
    return 0;
}
```

编译运行（`-G` 用于生成设备端调试信息）：

```bash
nvcc -O0 -g -G shared_mem_demo.cu -o shared_mem_demo
./shared_mem_demo
```

### 6.2 三步观察法（看懂预期输出）

> [!NOTE] 说明
> 设备端多线程 `printf` 的输出顺序在真实 GPU 上不保证按编号从小到大排列，推荐使用 `grep` 过滤特定线程或迭代轮次来观察。

1. **第一步：看 `LOAD` 阶段——各司其职**
   每个线程只把自己的 2 个数写进对应位置（比如 `T02` 把 `3` 和 `103` 放进 `tileA[0][2]` 与 `tileB[0][2]`）。

2. **第二步：过滤 `T00`——亲眼见证“吃百家饭”**
   ```bash
   ./shared_mem_demo | grep 'COMPUTE\] T00'
   ```
   预期输出：
   ```text
   [COMPUTE] T00 k=0: A[0][0]=1 (from T00), B[0][0]=101 (from T00), sum=101
   [COMPUTE] T00 k=1: A[0][1]=2 (from T01), B[1][0]=105 (from T04), sum=311
   [COMPUTE] T00 k=2: A[0][2]=3 (from T02), B[2][0]=109 (from T08), sum=638
   [COMPUTE] T00 k=3: A[0][3]=4 (from T03), B[3][0]=113 (from T12), sum=1090
   ```
   `T00` 自己只搬了 `1` 和 `101`，计算用的 8 个数里，有 **6 个是 T01、T02、T03、T04、T08、T12 帮它搬来的**！

3. **第三步：过滤 `k=2`——一维视角彻底打通 A/B 同时共享之谜**
   ```bash
   ./shared_mem_demo | grep 'k=2'
   ```
   把 16 个线程展开成一维序列 `T0 ~ T15`，它们在这一步各自拿到的操作数是：
   - **Load A**：`[3, 3, 3, 3,  7, 7, 7, 7,  11, 11, 11, 11,  15, 15, 15, 15]`（**连续** 4 个线程通过广播共用同一个 $A$ 值，落入 Bank 2, 6, 10, 14）；
   - **Load B**：`[109, 110, 111, 112,  109, 110, 111, 112,  109, ...]`（**不连续**的 `T0, T4, T8, T12` 通过广播共用同一个 `109`，落入 Bank 8, 9, 10, 11）。

   16 次逻辑读取请求，对 A 和 B 都只命中了 **4 个不同的共享内存地址**，且两者都 **0 Bank Conflict**！

### 6.3 推荐你亲手做的三个小改造 & `cuda-gdb` 调试指令

- **改造 A（验证全块可见性）**：把计算循环里的读取改成 `float a = tileA[0][0]; float b = tileB[0][0];`，所有 16 个线程都会打印出 `a=1, b=101`。
- **改造 B（验证非连续跨线程读取）**：让线程读取 `target = 15 - tid` 位置的值 `tileA[target / 4][target % 4]`，你会看到 `T0` 轻松读出了 `T15` 写入的 `16`。
- **改造 C（对比无共享内存版）**：去掉 `tileA/tileB`，直接算 `A[y * TILE_WIDTH + k] * B[k * TILE_WIDTH + x]`，最终输出矩阵 $C$ 完全一致（`1090, 1100, ...`），但逻辑 Global 读取次数从 **32 次**暴涨回 **128 次**。
- **用 `cuda-gdb` 逐线程单步看内存**：
  ```text
  cuda-gdb ./shared_mem_demo
  (cuda-gdb) break matrixMul
  (cuda-gdb) run
  (cuda-gdb) info cuda threads        # 查看活跃线程
  (cuda-gdb) cuda thread (0,0,0)      # 切换到 T00
  (cuda-gdb) next                     # 单步越过 __syncthreads()
  (cuda-gdb) print tileA
  (cuda-gdb) print tileB[2][0]
  ```

---

## 七、进阶视野与 AI 算子编译器视角

到这里，你已经彻底掌握了 Shared Memory Tiling。但如果想成为优秀的**高性能算子工程师**或 **AI 编译器开发者**，还需要知道它在全局版图中的位置。

### 7.1 本文代码只是 GEMM 优化阶梯的 Level 1

```mermaid
flowchart LR
    L0["Level 0: Naive GEMM<br/>各自读 Global Memory"] --> L1["Level 1: Shared Memory Tiling<br/>★ 本文代码（Block 内复用）"]
    L1 --> L2["Level 2: Register Tiling<br/>1 线程算多元素，进一步降 SMEM 读取"]
    L2 --> L3["Level 3: Vectorized Loading<br/>float4 向量化加载降指令开销"]
    L3 --> L4["Level 4: Double Buffering<br/>双缓冲流水线隐藏显存延迟"]
    L4 --> L5["Level 5: Tensor Core<br/>硬件矩阵指令 wmma/mma/wgmma"]
    L5 --> L6["Level 6: Warp Specialization<br/>生产者/消费者 Warp 异步分离"]

    style L1 fill:#dcfce7,stroke:#16a34a,stroke-width:2px
```

例如当前代码的搬运和计算是**串行阻塞**的（Load 0 $\to$ Compute 0 $\to$ Load 1 $\to$ Compute 1），而在进阶的 **Double Buffering（双缓冲 / Ping-Pong Buffer）** 中，会申请两份 SMEM 缓冲区，在计算 `Tile i` 的同时后台异步加载 `Tile i+1`，把搬运延迟隐藏在计算时间里。

```dot
digraph SerialVsDoubleBuffer {
    rankdir=TB;
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=10];
    edge [color="#64748b", fontname="sans-serif", fontsize=9];

    subgraph cluster_serial {
        label="当前实现（Level 1）：单缓冲串行执行（搬运时计算单元在干等）";
        style="rounded";
        color="#64748b";
        bgcolor="#f8fafc";

        s_l0 [label="Load Tile 0", fillcolor="#dbeafe", color="#1d4ed8"];
        s_c0 [label="Compute Tile 0", fillcolor="#dcfce7", color="#15803d"];
        s_l1 [label="Load Tile 1", fillcolor="#dbeafe", color="#1d4ed8"];
        s_c1 [label="Compute Tile 1", fillcolor="#dcfce7", color="#15803d"];
        s_l2 [label="Load Tile 2", fillcolor="#dbeafe", color="#1d4ed8"];
        s_c2 [label="Compute Tile 2", fillcolor="#dcfce7", color="#15803d"];

        s_l0 -> s_c0 -> s_l1 -> s_c1 -> s_l2 -> s_c2;
    }

    subgraph cluster_pipe {
        label="进阶优化（Level 4）：Double Buffering 双缓冲流水线（计算与搬运时间重叠）";
        style="rounded";
        color="#16a34a";
        bgcolor="#f0fdf4";

        p_l0 [label="T1: Load Tile 0 → Buf A", fillcolor="#dbeafe", color="#1d4ed8"];
        p_t2 [label="T2: Compute Tile 0 (Buf A)  ||  后台 Load Tile 1 → Buf B", fillcolor="#fef3c7", color="#d97706"];
        p_t3 [label="T3: Compute Tile 1 (Buf B)  ||  后台 Load Tile 2 → Buf A", fillcolor="#fef3c7", color="#d97706"];
        p_c2 [label="T4: Compute Tile 2 (Buf A)", fillcolor="#dcfce7", color="#15803d"];

        p_l0 -> p_t2 -> p_t3 -> p_c2;
    }
}
```

### 7.2 从 AI 算子编译器 & 数据流 NPU 视角反看这段代码

如果你熟悉 **AI 加速器 / 可重构数据流 NPU**，会发现 CUDA 的存储层次与数据流 NPU 高度同源（尽管底层执行与同步硬件机制并不等价）：

| 层次角色 | CUDA GPU 体系 | 数据流 NPU 体系 |
| :--- | :--- | :--- |
| 外部大容量主存 | Global Memory (HBM / GDDR) | DDR |
| 搬运机制 | Cooperative Loading（多线程协作 / TMA） | **DMA（直接内存访问控制器）** |
| 片上显式管理存储 | Shared Memory（SMEM） | **SMEM / 片上 SRAM Buffer** |
| 计算核心与贴身存储 | Registers + CUDA Core / Tensor Core | Compute Engine / PE 阵列 |

如果这段 `tiledMatrixMul` 代码不是手写，而是由 **AI 算子编译器（如 MLIR / TVM / Triton）** 自动生成，编译器实际上连续施展了 **8 种经典的 IR 变换**：

| 编译器变换 Pass / 概念 | 在 `tiledMatrixMul` 代码中的具体体现 |
| :--- | :--- |
| **Loop Tiling（循环分块）** | 将 $K$ 轴切分为步长为 `TILE_WIDTH` 的外层 `m` 循环与内层 `k` 循环 |
| **Spatial Mapping（空间映射）** | 将 $(M, N)$ 映射到 `blockIdx.(y, x)` 和 `threadIdx.(y, x)` |
| **Memory Promotion（存储提升）** | 把全局数组切片提升到片上 `__shared__` 存储区 |
| **Cooperative Fetching（协作搬运）** | 将 Tile 的搬运任务均匀分派给 Block 内的全部线程 |
| **Buffer Reuse（缓冲区复用）** | 外层 `m` 循环的不同迭代复用同一片 `tileA` / `tileB` 空间 |
| **Synchronization Insertion（同步插入）** | 依据 RAW 与 WAR 数据依赖自动插入前后两个 `__syncthreads()` |
| **Boundary Handling（边界处理）** | 越界区域自动填充中性元素 `0.0f` 以保持内层循环规整 |
| **Register Accumulation（寄存器累加）** | 用私有寄存器变量 `Pvalue` 承接内积累加，算完再写回 Global |

一个优秀的算子编译器必须把 **Execution Layout（线程执行布局）**、**Compute Layout（计算分配布局）**、**Memory Layout（SMEM 存放布局）**、**Access Mapping（访存地址映射）** 和 **Data Reuse Scope（数据复用作用域）** 解耦——就像本文第四章破除误区时看到的那样，正因为它们可以独立变化，编译器才能通过 Transpose、Padding 或 Bank Swizzle 在不改变数学语义的前提下榨干硬件极限。

---

## 八、总结与第一性原理 Checklist

以后每次遇到“要不要用 Shared Memory”或设计算子存储调度时，不要先盯着语法写 `__shared__`，请按第一性原理连续追问自己 6 个问题：

1. **重叠度**：不同线程（或计算单元）之间，是否存在大量**重复读取的输入数据**？
2. **协作化**：能不能把各扫门前雪的独立访存，改造成块内分工的**协作搬运**？
3. **复用率**：数据搬进片上之后，到底能被**复用多少次**（1 次就没有搬的必要，甚至可能更慢）？
4. **同步代价**：为了保住数据在消费期间不被覆盖，需要付出多少同步屏障与生命周期管理的代价？
5. **流水重叠**：能否用双缓冲 / 异步搬运让加载与计算重叠，进一步隐藏访存延迟？
6. **瓶颈转移**：增大分块提升复用后，是否挤压了寄存器与 Shared Memory 空间，导致 SM 的 Occupancy 暴跌成为新瓶颈？

**一句话收尾**：Shared Memory 只提供共享数据的硬件能力，**Tiling（分块）与 Spatial Mapping（空间映射）**才决定共享的价值，而 **Synchronization（双屏障同步）**则守护共享的正确性；三者合一，才构成了高性能 GPU 编程的基石。

---

### 参考资料与延伸阅读

1. NVIDIA *CUDA C++ Programming Guide* — "Shared Memory" 章节与编程模型规范
2. NVIDIA *CUDA C++ Best Practices Guide* — "Shared Memory" 与矩阵乘法带宽优化案例
3. David B. Kirk, Wen-mei W. Hwu — *Programming Massively Parallel Processors: A Hands-on Approach*（经典教材，分块矩阵乘法章节）
4. 本站相关延伸阅读：
   - [《破除容量幻觉：从物理微观到数学本质，透视 Banked 内存寻址与 Bank Conflict》](/posts/deep-dive-into-banked-memory-mapping-and-bank-conflict/)
   - [《GPU 算子开发核心要素完全指南：从 CTA、Warp、TMA、Shuffle、Barrier、Bank Swizzle 到全栈性能工程》](/posts/gpu-operator-development-hardware-scheduling-memory-sync-guide/)
