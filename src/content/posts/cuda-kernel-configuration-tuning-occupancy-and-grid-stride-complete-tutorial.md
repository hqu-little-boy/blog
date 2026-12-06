---
author: hqu-little-boy
pubDatetime: 2026-12-06T08:25:00Z
title: CUDA 核函数配置调优完全教程：从 Block Size、Occupancy、L2 缓存到 Grid-Stride Loop 与算子调度模型
featured: false
draft: false
tags:
  - CUDA
  - GPU
  - 性能调优
  - Occupancy
  - Grid-Stride Loop
  - 体系结构
  - AI编译器
  - 教程
description: 面向初学者与 AI 编译器学习者的 CUDA 核函数配置调优深度指南。从第 16 天经典的向量加法调优代码出发，揭秘“未预热冷启动”测量陷阱；结合 RTX 4060 Ti 实测数据与大量 Graphviz / Mermaid 可视化图表，深入剖析 GPU 双层调度、SM 硬件资源碎片化、CTA 管理吞吐率、L2 Cache 与 DRAM 瓶颈转移、带宽延迟积（BDP）、Grid-Stride Loop 上下文复用及 Wave Quantization（尾部效应），最终建立起面向算子编译器的硬件代价模型。
---

> **导读**：在学习 **CUDA** 并行编程时，很多初学者都会写过同一个“Hello World 级”实验——**调整向量加法核函数（Kernel）的线程块大小（Block Size），观察执行时间变化**。
>
> 但在真实 GPU 上一跑，奇怪的事情接踵而至：
> 1. 为什么原封不动跑教程代码，Block Size 从 `32` 改到 `512`，时间居然相差将近 **10 倍**（`0.090 ms` vs `0.009 ms`）？难道线程块越大真的就快十倍？
> 2. 加上预热和反序测试后，为什么 `64` 和 `256` 的理论 **Occupancy（占用率）** 都是 **100%**，性能依然相差将近 **一倍**（`15.222 μs` vs `7.829 μs`）？
> 3. 当数据量从 `12 MiB` 扩大到 `192 MiB` 后，为什么原来最慢的 `1024`（Occupancy 只有 `66.67%`）突然逆袭成了 **全场最快**？
> 4. 改写 **Grid-Stride Loop（网格跨步循环）** 后，为什么有时反而变慢了 `25%`，有时却能超越普通核函数、而且 `Grid Size = 272` 会比 `204` 和 `408` 都慢？
>
> 本教程将从初学者最容易踩坑的“第 16 天核函数配置调优”起步，通过**六组层层递进的控制变量实测**与**第一性原理拆解**，带你彻底打通 **CUDA 配置调优 → GPU 硬件调度 → 算子编译器代价模型（Cost Model）** 的完整认知链路。**文中每一个专业名词在首次出现时都会附带通俗解释**，并配合丰富的 **Graphviz** 与 **Mermaid** 图表帮助可视化理解。

---

## 零、初学者名词破冰速查表

在正式动手写代码和看实验数据之前，先用一张白话对照表把高频核心概念“混个脸熟”。后文每次首次使用这些术语时，我们还会结合具体场景再展开说明。

| 术语 | 英文全称 / 常见简写 | 一句话白话解释（生活中的类比） |
| :--- | :--- | :--- |
| **Kernel** | 核函数（`__global__`） | 由 CPU 发号施令、真正在 GPU 上由成千上万个线程同时运行的函数。 |
| **Host / Device** | 主机端 / 设备端 | **Host** 指 CPU 和内存条；**Device** 指 GPU 显卡和显存。 |
| **Thread / Block / Grid** | 线程 / 线程块 / 网格 | **Thread** 是单个工人；**Block**（硬件上常叫 **CTA**）是一个施工小队；**Grid** 是整场工程所有小队的集合。 |
| **Warp** | 线程束 | GPU 硬件真正调度执行指令的最小“齐步走小分队”，NVIDIA GPU 上固定由 **32 个连续线程** 组成。 |
| **SM** | Streaming Multiprocessor（流式多处理器） | GPU 芯片内部的“独立计算车间”。一块 GPU 有几十个 SM，每个 SM 自带算力核心、寄存器和驻留槽位。 |
| **Occupancy** | 占用率 | 一个 SM 上“当前活跃驻留的 Warp 数”与“该 SM 硬件最多能容纳的 Warp 数”之比。 |
| **Latency Hiding** | 延迟隐藏 | 当一个 Warp 去慢速显存取数据时，SM 立刻切去执行另一个已备好数据的 Warp，不让车间闲着。 |
| **Warm-up** | 预热 | 正式计时前先空跑几遍 Kernel，消除首次加载驱动/代码和 GPU 降频带来的“冷启动”误差。 |
| **Register** | 寄存器 | 离计算核心最近、速度最快的极小容量存储（每个线程独享的“随身口袋”），用太多会限制 SM 能驻留的线程数。 |
| **L2 Cache / DRAM** | 二级缓存 / 显存 | **L2 Cache** 是所有 SM 共享的“片上高速中转站”；**DRAM** 是容量大但路途远、带宽有限的“片外大仓库”。 |
| **Grid-Stride Loop** | 网格跨步循环 | 让固定数量的一批线程像“流水线工人”一样循环多轮处理数据，而不是为每个数据单独雇一个一次性线程。 |
| **Wave / Tail Effect** | 执行波次 / 尾部效应 | 一批能同时塞满整个 GPU 的 Block 算一个 **Wave**；多出来零头不足一整轮时，最后那波资源利用不足就是 **尾部效应**。 |
| **BDP / MLP / ILP** | 带宽延迟积 / 内存级并行 / 指令级并行 | **BDP** 是打满高速通路所需的在途数据量；**MLP** 靠多线程并发访存；**ILP** 靠单线程内发出多条互不依赖的指令。 |

---

## 一、从零开始：核函数配置调优基础与初版实验

### 1.1 什么是核函数配置调优？

在 CUDA 中启动一个核函数时，我们必须通过尖括号 `<<<blocksPerGrid, threadsPerBlock>>>` 指定两个关键参数：
- **线程块大小（Block Size，`threadsPerBlock`）**：每个线程块包含多少个线程。硬件规定一个 Block 最多只能有 `1024` 个线程（不同架构略有上限差异），且**强烈建议设为线程束大小（Warp Size = 32）的整数倍**。
- **网格大小（Grid Size，`blocksPerGrid`）**：整个任务一共要启动多少个线程块。

为什么建议 Block Size 取 `32` 的整数倍？因为 GPU 硬件调度器并不是一个线程一个线程地调度，而是**把每 32 个连续线程打包成一个 Warp（线程束）** 来统一发指令。如果你只在一个 Block 里放 `40` 个线程，硬件依然要分配 `2` 个 Warp（共 `64` 个线程槽位），其中有 `24` 个线程槽位全程空转、白白浪费硬件资源。

> [!TIP] 初学者类比：后厨点菜单与“占用率”
> 可以把 **SM（流式多处理器）** 想象成一家餐厅的后厨，把 **Warp（32 线程一组的调度单位）** 想象成“一桌客人的菜单”。当其中一桌菜需要等待慢速的“冷库取料”（访问片外显存，延迟长达几百个时钟周期）时，厨师不会干站着等，而是立刻转身去炒另一桌已经备好料的菜。
>
> **占用率（Occupancy）越高，说明后厨同时挂着的就绪菜单越多，厨师越不容易闲着（即更好的 Latency Hiding，延迟隐藏）**。但如果后厨台面空间（寄存器、共享内存、最大 Block 槽位数）已经塞满了，硬塞更多菜单反而会放不下。

> **Warp（线程束）** 与 **Latency Hiding（延迟隐藏）** 的真实工作机制可以用下面这张图来理解：在低占用率下，少数几个 Warp 一旦全在等显存数据，计算核心就只能“发呆（Stall）”；而在高占用率下，调度器手头有更多就绪 Warp 可以轮流上场，把等待时间填满。

```mermaid
flowchart LR
    subgraph Low["低 Occupancy：可调度 Warp 太少"]
        direction LR
        L1["Warp 0 发射访存"] --> L2["Warp 1 发射访存"]
        L2 --> L3["所有 Warp 都在等数据<br/>SM 算力核心空转 (Stall)"]
    end

    subgraph High["高 Occupancy：多个 Warp 交替补位"]
        direction LR
        H1["Warp 0 访存等待中"] --> H2["调度器切到 Warp 1 执行"]
        H2 --> H3["Warp 1 访存等待中"]
        H3 --> H4["切到 Warp 2 / Warp 3 ...<br/>Warp 0 数据刚好返回继续算"]
    end
```

下面这张 Graphviz 图展示了线程块大小、单线程资源消耗与 SM 硬件上限如何共同决定最终的占用率：

```dot
digraph OccupancyFactors {
    rankdir=TB;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10, color="#64748b"];

    subgraph cluster_inputs {
        label="三大输入与约束条件";
        style="rounded,dashed";
        color="#94a3b8";
        bgcolor="#f8fafc";
        BS [label="线程块大小 (Block Size)\n建议为 32 的整数倍", fillcolor="#dbeafe", color="#2563eb"];
        Res [label="单线程/块资源消耗\n寄存器 (Registers) 与共享内存 (Shared Memory)", fillcolor="#fef3c7", color="#d97706"];
        HW [label="SM 硬件上限\n单 SM 最大 Block 数、最大 Warp 数、总寄存器等", fillcolor="#e2e8f0", color="#475569"];
    }

    subgraph cluster_warp {
        label="线程束划分对比 (Warp Size = 32)";
        style="rounded";
        color="#94a3b8";
        bgcolor="#f1f5f9";
        W_good [label="Block Size = 64\n划分为 2 个完整 Warp（64/64 线程活跃）", fillcolor="#dcfce7", color="#16a34a"];
        W_bad [label="Block Size = 40\n划分为 2 个 Warp（仅 40/64 活跃，24 个空闲）", fillcolor="#fee2e2", color="#dc2626"];
    }

    Occ [label="SM 占用率 (Occupancy)\n= 实际驻留活跃 Warp 数 / SM 最大支持 Warp 数", fillcolor="#fef3c7", color="#d97706"];
    Effect [label="延迟隐藏能力 (Latency Hiding)\n一个 Warp 等待访存时切换执行其他就绪 Warp", fillcolor="#dcfce7", color="#16a34a"];

    BS -> W_good [label=" 32 的整数倍"];
    BS -> W_bad [label=" 非 32 的整数倍"];
    W_good -> Occ;
    W_bad -> Occ;
    Res -> Occ [label=" 制约可同时驻留的 Block 数"];
    HW -> Occ [label=" 决定硬件总槽位上限"];
    Occ -> Effect;
}
```

### 1.2 经典实战代码：向量加法与 CUDA Event 计时

我们以最简单的 **FP32（32 位单精度浮点数，`float`，每个占 4 字节）** 向量加法 $C[i] = A[i] + B[i]$ 作为实验对象：

#### a) 核函数代码（Device 端）

```cpp
// vectorAddKernel.cu
#include <cuda_runtime.h>
#include <stdio.h>

// __global__ 表示这是一个在 GPU 上执行、可由 CPU 调用的核函数
__global__ void vectorAddKernel(const float *A, const float *B, float *C, int N) {
    // 计算当前线程在全校（整个 Grid）中的唯一全局索引
    int idx = threadIdx.x + blockIdx.x * blockDim.x;

    // 边界检查：防止最后一个未填满的 Block 里多余线程越界读写内存
    if (idx < N) {
        C[idx] = A[idx] + B[idx];
    }
}
```

**核心公式通俗拆解**：
- `blockIdx.x`：当前线程所在的线程块编号（好比“第几间教室”，从 `0` 开始）。
- `blockDim.x`：每个线程块包含的线程数（好比“每间教室有多少个座位”）。
- `threadIdx.x`：当前线程在所属线程块内的局部编号（好比“教室里的第几个座位”）。
- 把三者组合成 `blockIdx.x * blockDim.x + threadIdx.x`，就能得到全网唯一的“总学号” `idx`。
- **`if (idx < N)` 边界保护**：如果向量长度 `N = 100`，`blockDim.x = 32`，向上取整需要启动 `4` 个线程块（共 `128` 个线程）。最后多出来的 `28` 个线程（`idx = 100..127`）必须靠这道 `if` 跳过，否则就会踩进非法内存！

```dot
digraph ThreadMapping {
    rankdir=TB;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=10];
    edge [fontname="sans-serif", fontsize=9, color="#64748b"];

    subgraph cluster_grid {
        label="一维网格 (Grid)：共 blocksPerGrid 个线程块";
        style="rounded,dashed";
        color="#94a3b8";
        bgcolor="#f8fafc";

        subgraph cluster_b0 {
            label="Block 0 (blockIdx.x = 0)";
            style="rounded";
            color="#2563eb";
            bgcolor="#eff6ff";
            T0 [label="threadIdx.x = 0\nidx = 0", fillcolor="#dbeafe", color="#2563eb"];
            T1 [label="threadIdx.x = 1\nidx = 1", fillcolor="#dbeafe", color="#2563eb"];
            Td0 [label="...\nidx = blockDim.x - 1", fillcolor="#dbeafe", color="#2563eb"];
        }

        subgraph cluster_bn {
            label="最后一个 Block (blockIdx.x = gridDim.x - 1)";
            style="rounded";
            color="#2563eb";
            bgcolor="#eff6ff";
            T2 [label="threadIdx.x = 0\nidx < N (有效)", fillcolor="#dbeafe", color="#2563eb"];
            Td1 [label="多余线程 (idx >= N)\n由 if (idx < N) 跳过", fillcolor="#fee2e2", color="#dc2626"];
        }
    }

    Vec [label="输出向量 C[0 .. N-1]\n每个有效线程执行 C[idx] = A[idx] + B[idx]", fillcolor="#dcfce7", color="#16a34a", width=4.2];

    T0 -> Vec;
    T1 -> Vec;
    Td0 -> Vec;
    T2 -> Vec;
}
```

#### b) 初始主机端测试代码（Host 端，含隐蔽测量陷阱）

下面是一份常见的初版调优测试代码——**注意，这份代码里刻意保留了一个极易误导初学者的基准测试陷阱**：

```cpp
// kernelTuning_naive.cu
#include <cuda_runtime.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

__global__ void vectorAddKernel(const float *A, const float *B, float *C, int N);

int main() {
    int N = 1 << 20;  // 1M 个元素（2^20 = 1,048,576）
    size_t size = N * sizeof(float);

    float *h_A = (float*)malloc(size);
    float *h_B = (float*)malloc(size);
    float *h_C = (float*)malloc(size);

    srand(time(NULL));
    for (int i = 0; i < N; i++) {
        h_A[i] = (float)(rand() % 100) / 10.0f;
        h_B[i] = (float)(rand() % 100) / 10.0f;
    }

    float *d_A, *d_B, *d_C;
    cudaMalloc((void**)&d_A, size);
    cudaMalloc((void**)&d_B, size);
    cudaMalloc((void**)&d_C, size);

    cudaMemcpy(d_A, h_A, size, cudaMemcpyHostToDevice);
    cudaMemcpy(d_B, h_B, size, cudaMemcpyHostToDevice);

    int blockSizes[] = {32, 64, 128, 256, 512};
    int numBlockSizes = sizeof(blockSizes) / sizeof(blockSizes[0]);
    float timeTaken;

    cudaEvent_t start, stop;
    cudaEventCreate(&start);
    cudaEventCreate(&stop);

    for (int i = 0; i < numBlockSizes; i++) {
        int threadsPerBlock = blockSizes[i];
        // 向上取整公式：保证宁可多分配半个 Block，也绝不漏掉末尾元素
        int blocksPerGrid = (N + threadsPerBlock - 1) / threadsPerBlock;

        cudaEventRecord(start);
        vectorAddKernel<<<blocksPerGrid, threadsPerBlock>>>(d_A, d_B, d_C, N);
        cudaEventRecord(stop);

        // 必须同步等待！因为 CPU 发射 Kernel 是异步的，不等 GPU 跑完就读时间会出错
        cudaEventSynchronize(stop);

        cudaEventElapsedTime(&timeTaken, start, stop);
        printf("Block Size: %d, Blocks Per Grid: %d, Time Taken: %f ms\n",
               threadsPerBlock, blocksPerGrid, timeTaken);
    }

    cudaMemcpy(h_C, d_C, size, cudaMemcpyDeviceToHost);

    cudaFree(d_A); cudaFree(d_B); cudaFree(d_C);
    free(h_A); free(h_B); free(h_C);
    cudaEventDestroy(start); cudaEventDestroy(stop);
    return 0;
}
```

> [!NOTE] 初学者必须掌握的两个代码细节
> 1. **向上取整公式 `(N + threadsPerBlock - 1) / threadsPerBlock`**：C/C++ 整数除法会自动向下取整（如 `100 / 32 = 3`），直接除会漏掉末尾 `4` 个元素。加上 `threadsPerBlock - 1` 再除等价于数学上的 $\lceil N / \text{threadsPerBlock} \rceil$。
> 2. **为什么必须调用 `cudaEventSynchronize(stop)`**：CPU 启动 GPU 核函数是**异步（Asynchronous）**的——CPU 把指令放进队列就立刻继续往下跑。`cudaEventRecord(stop)` 只是在 GPU 指令流里插了一面“终点旗帜”，如果不调用 `cudaEventSynchronize(stop)` 让 CPU 等到 GPU 真正跑过终点旗，读出来的时间就会是错的或直接报错。

---

## 二、真机跑分惊现“10 倍差距”？揭开基准测试陷阱

把上面的初版代码编译运行在一块 **NVIDIA GeForce RTX 4060 Ti** 上，你会看到如下输出：

```text
Block Size: 32,  Blocks Per Grid: 32768, Time Taken: 0.090432 ms
Block Size: 64,  Blocks Per Grid: 16384, Time Taken: 0.017344 ms
Block Size: 128, Blocks Per Grid: 8192,  Time Taken: 0.010240 ms
Block Size: 256, Blocks Per Grid: 4096,  Time Taken: 0.009920 ms
Block Size: 512, Blocks Per Grid: 2048,  Time Taken: 0.009216 ms
```

| Block Size | Grid 中 Block 数量 | 实测耗时（μs） | 相对加速比 |
| ---: | ---: | ---: | ---: |
| 32 | 32,768 | 90.432 μs | 1.00× |
| 64 | 16,384 | 17.344 μs | 5.21× |
| 128 | 8,192 | 10.240 μs | 8.83× |
| 256 | 4,096 | 9.920 μs | 9.12× |
| 512 | 2,048 | 9.216 μs | 9.81× |

初学者看到这里很容易得出一个结论：“Block Size 从 32 调到 512，性能暴涨 **9.81 倍**！”

**慢着！这个结论有一半是真现象，另一半是严重的测量误差。**

### 2.1 初版代码踩了哪些测量坑？

1. **没有 Warm-up（预热），首轮背了“冷启动”黑锅**：
   CUDA 从 CUDA 11.7/12 起默认开启 **Lazy Loading（延迟加载）**，第一次执行某个 Kernel 时，驱动可能正在把核函数机器码加载到 GPU、初始化上下文，甚至 GPU 刚从省电低频状态唤醒（**Dynamic Boost Clock** 还没拉起来）。在初版代码中，`32` 刚好排在第一个，于是这 `90.432 μs` 里掺杂了大量一次性初始化开销。
2. **只跑 1 次且受 Cache 状态影响**：
   微秒级（`~10 μs`）的 Kernel 单次计时抖动极大，而且首次访问显存和后续缓存命中状态也完全不同。
3. **检查是否误用了 Debug 构建（`-G`）**：
   如果使用 `cmake-build-debug` 并对 `nvcc` 传入了 `-G`（设备端调试符号），编译器会关闭大量优化并插入额外检查指令。做性能对比测试务必在 **Release** 模式下进行。

### 2.2 科学的对照测试代码（Warm-up + 正反序交错 + Occupancy 查询）

为了把“测量误差”和“真实硬件差异”剥离开来，我们对测试代码做四项升级：
1. 加入 `CUDA_CHECK` 宏，杜绝核函数静默失败；
2. 调用 `cudaGetDeviceProperties`、`cudaFuncGetAttributes` 与 `cudaOccupancyMaxActiveBlocksPerMultiprocessor` 直接查询真实显卡的 SM 上限、寄存器消耗和理论 Occupancy；
3. 每次配置先执行 `WARMUP = 20` 次预热，再连续执行 `REPEAT = 200` 次取平均耗时；
4. 采用**正序 + 逆序镜像测试**（`{32, 64, 128, 256, 512, 1024, 1024, 512, 256, 128, 64, 32}`），验证结果是否受测试顺序污染。

```cpp
// kernelTuning_scientific.cu
#include <cuda_runtime.h>
#include <cstdio>
#include <cstdlib>
#include <vector>

#define CUDA_CHECK(call)                                        \
    do {                                                        \
        cudaError_t err = (call);                               \
        if (err != cudaSuccess) {                               \
            fprintf(stderr, "%s:%d: %s\n",                      \
                    __FILE__, __LINE__,                         \
                    cudaGetErrorString(err));                   \
            exit(EXIT_FAILURE);                                 \
        }                                                       \
    } while (0)

__global__ void vectorAddKernel(const float* A, const float* B, float* C, int N) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < N) {
        C[idx] = A[idx] + B[idx];
    }
}

int main() {
    int N = 1 << 20;  // 1M 元素，A/B/C 共占 12 MiB
    size_t size = N * sizeof(float);

    // 1. 查询真实 GPU 硬件参数
    int device;
    CUDA_CHECK(cudaGetDevice(&device));
    cudaDeviceProp prop{};
    CUDA_CHECK(cudaGetDeviceProperties(&prop, device));

    int maxWarpsPerSM = prop.maxThreadsPerMultiProcessor / prop.warpSize;
    printf("GPU: %s\n", prop.name);
    printf("SM Count: %d | Warp Size: %d\n", prop.multiProcessorCount, prop.warpSize);
    printf("Max Threads/SM: %d | Max Warps/SM: %d | Max Blocks/SM: %d\n",
           prop.maxThreadsPerMultiProcessor, maxWarpsPerSM, prop.maxBlocksPerMultiProcessor);
    printf("Registers/SM: %d | L2 Cache: %.2f MiB\n",
           prop.regsPerMultiprocessor, prop.l2CacheSize / 1048576.0);

    // 2. 分配并初始化内存
    std::vector<float> h_A(N, 1.0f);
    std::vector<float> h_B(N, 2.0f);
    std::vector<float> h_C(N);

    float *d_A, *d_B, *d_C;
    CUDA_CHECK(cudaMalloc(&d_A, size));
    CUDA_CHECK(cudaMalloc(&d_B, size));
    CUDA_CHECK(cudaMalloc(&d_C, size));
    CUDA_CHECK(cudaMemcpy(d_A, h_A.data(), size, cudaMemcpyHostToDevice));
    CUDA_CHECK(cudaMemcpy(d_B, h_B.data(), size, cudaMemcpyHostToDevice));

    // 3. 查询 Kernel 编译后的资源消耗（寄存器与静态共享内存）
    cudaFuncAttributes attr{};
    CUDA_CHECK(cudaFuncGetAttributes(&attr, vectorAddKernel));
    printf("\nKernel Resources: Registers/Thread = %d, Static SMEM/Block = %zu bytes\n",
           attr.numRegs, attr.sharedSizeBytes);

    // 正序 + 逆序测试，消除先后顺序带来的温度/缓存偏差
    int blockSizes[] = {32, 64, 128, 256, 512, 1024, 1024, 512, 256, 128, 64, 32};
    constexpr int WARMUP = 20;
    constexpr int REPEAT = 200;

    cudaEvent_t start, stop;
    CUDA_CHECK(cudaEventCreate(&start));
    CUDA_CHECK(cudaEventCreate(&stop));

    for (int blockSize : blockSizes) {
        if (blockSize > prop.maxThreadsPerBlock || blockSize > attr.maxThreadsPerBlock) {
            continue;
        }
        int gridSize = (N + blockSize - 1) / blockSize;

        // 4. 调用 CUDA API 计算真实硬件上的理论 Occupancy
        int activeBlocks = 0;
        CUDA_CHECK(cudaOccupancyMaxActiveBlocksPerMultiprocessor(
            &activeBlocks, vectorAddKernel, blockSize, 0));

        int warpsPerBlock = (blockSize + prop.warpSize - 1) / prop.warpSize;
        int activeWarps = activeBlocks * warpsPerBlock;
        float occupancy = 100.0f * activeWarps / maxWarpsPerSM;

        // 5. Warm-up 预热（不计入耗时）
        for (int i = 0; i < WARMUP; ++i) {
            vectorAddKernel<<<gridSize, blockSize>>>(d_A, d_B, d_C, N);
        }
        CUDA_CHECK(cudaGetLastError());
        CUDA_CHECK(cudaDeviceSynchronize());

        // 6. 连续多次运行求平均耗时
        CUDA_CHECK(cudaEventRecord(start));
        for (int i = 0; i < REPEAT; ++i) {
            vectorAddKernel<<<gridSize, blockSize>>>(d_A, d_B, d_C, N);
        }
        CUDA_CHECK(cudaEventRecord(stop));
        CUDA_CHECK(cudaGetLastError());
        CUDA_CHECK(cudaEventSynchronize(stop));

        float totalMs = 0;
        CUDA_CHECK(cudaEventElapsedTime(&totalMs, start, stop));
        float avgMs = totalMs / REPEAT;
        double bandwidth = (3.0 * size) / (avgMs * 1e-3) / 1e9;

        printf("\nBlock Size: %d | Grid: %d | Warps/Blk: %d | Active Blk/SM: %d | Active Warp/SM: %d\n"
               "  Occupancy: %.2f%% | Avg Time: %.3f us | Effective BW: %.2f GB/s\n",
               blockSize, gridSize, warpsPerBlock, activeBlocks, activeWarps,
               occupancy, avgMs * 1000.0f, bandwidth);

        // 7. 校验计算正确性
        CUDA_CHECK(cudaMemcpy(h_C.data(), d_C, size, cudaMemcpyDeviceToHost));
        for (int i = 0; i < N; ++i) {
            if (h_C[i] != 3.0f) {
                fprintf(stderr, "Wrong result at %d\n", i);
                return EXIT_FAILURE;
            }
        }
    }

    CUDA_CHECK(cudaEventDestroy(start));
    CUDA_CHECK(cudaEventDestroy(stop));
    CUDA_CHECK(cudaFree(d_A));
    CUDA_CHECK(cudaFree(d_B));
    CUDA_CHECK(cudaFree(d_C));
    return 0;
}
```

### 2.3 预热后的 RTX 4060 Ti 实测结果

在 **NVIDIA GeForce RTX 4060 Ti**（Ada Lovelace 架构）上运行上述程序，硬件参数如下：
- **SM Count**：`34` 个流式多处理器（全 GPU 合计 `4352` 个 FP32 CUDA Core）
- **Max Threads/SM**：`1536`（全 GPU 最多同时驻留 `52,224` 个线程的执行上下文）
- **Max Warps/SM**：`48`（全 GPU 最多同时驻留 `1632` 个 Warp）
- **Max Blocks/SM**：`24`（全 GPU 最多同时驻留 `816` 个 Block）
- **Registers/SM**：`65536`（每个 32-bit）；本核函数消耗 **`12` Registers/Thread**，`0` 静态共享内存
- **L2 Cache**：`32.00 MiB`（理论显存物理带宽为 `288 GB/s`）

正序与逆序实测汇总结果如下：

| Block Size | Grid Size | Active Blocks/SM | Active Warps/SM | 理论 Occupancy | 正序耗时 (μs) | 逆序耗时 (μs) | 平均耗时 (μs) | 有效带宽 (GB/s) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 32 | 32,768 | 24 | 24 | 50.00% | 29.246 | 29.307 | 29.277 | 429.80 |
| 64 | 16,384 | 24 | 48 | 100.00% | 15.154 | 15.290 | 15.222 | 826.65 |
| 128 | 8,192 | 12 | 48 | 100.00% | 8.300 | 8.366 | 8.333 | 1510.07 |
| **256** | **4,096** | **6** | **48** | **100.00%** | **7.797** | **7.861** | **7.829** | **1607.27** |
| 512 | 2,048 | 3 | 48 | 100.00% | 8.099 | 8.141 | 8.120 | 1549.68 |
| 1024 | 1,024 | 1 | 32 | 66.67% | 12.180 | 12.180 | 12.180 | 1033.04 |

结果非常震撼：
1. **测量误差已消除**：正序和逆序的差异全部小于 **1%**；原本 `32` 的 `90.432 μs` 掉回了 **`29.277 μs`**，证明初版实验里确实有 `~60 μs` 是冷启动噪音！
2. **依然存在 3.74 倍的真实性能鸿沟**：最快的 `256`（`7.829 μs`）比 `32`（`29.277 μs`）快了 `3.74×`。
3. **更大的反常出现**：`64`、`128`、`256`、`512` 的理论 Occupancy **全都是 100%**，为什么 `64` 耗时 `15.222 μs`，几乎是 `256`（`7.829 μs`）的 **两倍**？为什么 `1024` 反而比 `512` 慢了 `50%`？

接下来，我们用**第一性原理**把这几个现象彻底抽丝剥茧。

---

## 三、第一性原理剖析：为什么相同计算量与相同占用率，速度却差一倍？

### 3.1 控制变量排除法：到底什么变了，什么没变？

首先用排除法检验所有常见因素。对于总长度 $N = 2^{20} = 1,048,576$ 的向量加法，无论 Block Size 取 `32`、`64`、`256` 还是 `1024`：

| 检查维度 | 是否发生变化 | 说明 |
| :--- | :--- | :--- |
| 数学计算总量 | **不变** | 永远是 $1,048,576$ 次 FP32 加法 |
| 逻辑 Thread 总数 | **不变** | 永远是 $1,048,576$ 个有效线程 |
| 逻辑 Warp 总数 | **不变** | $1,048,576 / 32 = 32,768$ 个 Warp |
| Warp 内合并访存（Memory Coalescing） | **不变** | Warp 0 永远读 `A[0..31]`（连续 128 B），Warp 1 永远读 `A[32..63]` |
| **Grid 中的 Block 总数** | **改变** | 从 `32,768` 个一路降到 `1,024` 个 |
| **SM 理论 Occupancy** | **改变** | `32` 只有 `50%`，`1024` 只有 `66.67%`，其余 `100%` |
| **CTA 调度与管理开销** | **改变** | 每个 SM 需管理与回收的 Block 数量剧烈变化 |

也就是说：**不是算力变了，也不是合并访存变了，真正改变的是 GPU 对 Block（CTA）与 Warp 的两级调度组织方式！**

### 3.2 GPU 的两级调度：Block（CTA）调度 vs Warp 调度

很多初学者误以为 GPU 只有一层调度，其实硬件内部有**两个不同层次的调度器**：

1. **GPU 全局层次 — Block Scheduler / CWD（Compute Work Distributor，计算任务分发器）**：
   把 Grid 里成千上万个 Block（专业术语也叫 **CTA，Cooperative Thread Array**）分配到各个 SM 的空闲槽位上；Block 不能拆开分给两个 SM，必须整块分配、整块回收。
2. **SM 内部层次 — Warp Scheduler（线程束调度器）**：
   从已经驻留在 SM 上的众多 Warp 中，每一拍挑出已经拿到数据的 **就绪 Warp（Eligible Warp）**，向 ALU（算术逻辑单元）或 LSU（访存单元）发射指令。

```dot
digraph TwoLevelScheduling {
    rankdir=TB;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10, color="#64748b"];

    Grid [label="Grid：待执行的 Block 队列\n（Block 32 时有 32768 个；Block 256 时有 4096 个）", fillcolor="#e2e8f0", color="#475569", width=4.8];
    CWD [label="第 1 层调度：Block Scheduler (CWD)\n负责把完整 Block 分配到 SM，并在结束时回收上下文", fillcolor="#fef3c7", color="#d97706", width=4.8];

    subgraph cluster_sm0 {
        label="SM 0（受限于 Max Blocks/SM = 24 与 Max Warps/SM = 48）";
        style="rounded";
        color="#2563eb";
        bgcolor="#eff6ff";

        Slots [label="已驻留的 Block 与 Warp 上下文\nBlock 64：24 个 Block × 2 Warp = 48 Warps\nBlock 256：6 个 Block × 8 Warp = 48 Warps", fillcolor="#dbeafe", color="#2563eb"];
        WS [label="第 2 层调度：SM 内 Warp Schedulers\n每拍从驻留的就绪 Warp 中挑选指令发射", fillcolor="#dcfce7", color="#16a34a"];
        EU [label="执行单元：CUDA Core (ALU) / 访存单元 (LSU)", fillcolor="#f1f5f9", color="#64748b"];

        Slots -> WS -> EU;
    }

    Grid -> CWD -> Slots;
}
```

关键结论：**SM 不仅限制了最多能驻留多少个 Warp（48 个），还独立限制了最多能驻留多少个 Block（24 个）**。

这就立刻解释了 **`Block Size = 32` 为什么只有 50% Occupancy**：
- 每个 Block 只有 `1` 个 Warp；
- 当 SM 塞进 `24` 个 Block 后，**Block 槽位已满（24/24）**，此时一共才占用了 `24` 个 Warp（仅 `24/48 = 50%`）！
- 尽管 SM 上还有整整一半的 Warp 槽位空着，但因为 Block 名额用光了，CWD 再也塞不进第 25 个 Block。

### 3.3 为什么 64 和 256 占用率同为 100%，速度却差近一倍？

再来对比 `64` 和 `256`：
- **Block Size = 64**：每 SM 驻留 `24` 个 Block × `2` Warp = `48` Warps（100% Occupancy），全 Grid 共有 `16,384` 个 Block。
- **Block Size = 256**：每 SM 驻留 `6` 个 Block × `8` Warp = `48` Warps（100% Occupancy），全 Grid 共有 `4,096` 个 Block。

从 Warp 数量看完全一样，但每当一个 Block 运行结束，硬件都必须**销毁它的执行上下文、释放槽位、再由 CWD 分配并初始化一个新 Block**。对于只有一行 `C[idx] = A[idx] + B[idx]` 的极短 Kernel，单个 Block 转瞬即逝，于是**Block（CTA）的分配与生命周期管理吞吐率**成了关键瓶颈！

我们直接用实测数据反推 **平均 CTA 完成吞吐率**：

$$
R_{CTA} = \frac{\text{GridSize}}{T_{kernel}}
$$

| Block Size | Grid 总 Block 数 | 实测平均耗时 (μs) | 平均 CTA 完成吞吐率 |
| ---: | ---: | ---: | ---: |
| 32 | 32,768 | 29.277 | **11.19 亿 Block/s** |
| 64 | 16,384 | 15.222 | **10.76 亿 Block/s** |
| 128 | 8,192 | 8.333 | **9.83 亿 Block/s** |
| 256 | 4,096 | 7.829 | 5.23 亿 Block/s |
| 512 | 2,048 | 8.120 | 2.52 亿 Block/s |
| 1024 | 1,024 | 12.180 | 0.84 亿 Block/s |

看前三行：`32`、`64`、`128` 的 Block 数量依次减半，而平均 CTA 完成速率几乎死死卡在 **~10～11 亿 Block/s** 的天花板上！到了 `128` 之后，Block 数量继续减少，耗时却不再成比例下降——说明此时瓶颈已经从 **CTA 管理吞吐率** 转移到了 **存储系统有效带宽平台（~1.6 TB/s）**！

我们可以建立一个简洁的双瓶颈竞争模型（Bottleneck Shift Model）：

$$
T_{kernel} \approx \max\left(T_{CTA},\ T_{memory}\right) = \max\left(\frac{N/B}{R_{CTA}},\ \frac{12N}{BW_{eff}}\right)
$$

（注：取 $\max$ 而非直接相加，表示调度开销与访存流水线在硬件上可以高度重叠；取 $R_{CTA} \approx 1.1 \times 10^9\text{ Block/s}$，$BW_{eff} \approx 1.6\text{ TB/s}$ 作为教学近似，并非官方硬件规格。）

```mermaid
flowchart LR
    S1["阶段一：Block Size 32 ~ 64<br/>CTA 数量极多（3.2万 ~ 1.6万）<br/>受限于 CTA 分发与回收吞吐率 (~11亿/s)"] --> S2["阶段二：Block Size 128 ~ 512<br/>CTA 压力消退，Occupancy 100%<br/>撞上片上存储有效带宽平台 (~1.6 TB/s)"]
    S2 --> S3["阶段三：Block Size = 1024<br/>单个 SM 只能塞下 1 个 Block（1536/1024=1）<br/>内部资源碎片化，Occupancy 跌至 66.67%"]
```

### 3.4 为什么 Block Size = 1024 反而变慢（内部资源碎片化与 Wave 暴涨）？

RTX 4060 Ti 每个 SM 最多容纳 `1536` 个线程（`48` 个 Warp）：
- 当 `Block Size = 512` 时：$\lfloor 1536 / 512 \rfloor = 3\text{ Blocks} \implies 1536$ 线程满载（100%）。
- 当 `Block Size = 1024` 时：$\lfloor 1536 / 1024 \rfloor = 1\text{ Block} \implies 1024$ 线程（**66.67%**），**白白浪费了 512 个线程槽位**！因为 Block 不能被劈成两半塞进去，这和内存分配里的**内部碎片化（Internal Fragmentation）**一模一样。

此外，如果定义 **Wave（执行波次）** 为“全 GPU 34 个 SM 满载一轮能同时容纳的一批 Block”：

$$
\text{Blocks}_{wave} = 34 \times \text{ActiveBlocksPerSM}, \qquad \text{Waves} = \frac{\text{GridSize}}{\text{Blocks}_{wave}}
$$

- `64 / 128 / 256 / 512` 全 GPU 都可以同时驻留 $34 \times 48 = 1632$ 个 Warp，因此整个任务等效只需要 **`20.08` 个 Wave**。
- `1024` 每个 SM 只能驻留 `32` 个 Warp，全 GPU 同时只剩 $34 \times 32 = 1088$ 个 Warp，等效 Wave 暴涨 50% 到 **`30.12` 个 Wave**——实测耗时从 `7.829 μs` 涨到 `12.180 μs`（增加 **`55.6%`**），与 Wave 暴涨高度吻合！

### 3.5 为什么有效带宽高达 1600 GB/s，远超 RTX 4060 Ti 物理显存带宽（288 GB/s）？

细心的你一定注意到了：`256` 配置下的有效带宽居然高达 **`1607 GB/s`**，而 RTX 4060 Ti 的 GDDR6 显存理论物理带宽明明只有 **`288 GB/s`**！难道突破物理定律了？

答案藏在容量里：
- 我们的向量长度 $N = 2^{20}$，每个 `float` 4 字节，三个数组 `A`、`B`、`C` 合计数据量只有：

$$
3 \times 1,048,576 \times 4\text{ Bytes} = 12\text{ MiB}
$$

- 而 RTX 4060 Ti 的片上 **L2 Cache（二级缓存）** 高达 **`32 MiB`**！

```dot
digraph L2Resident {
    rankdir=LR;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10, color="#64748b"];

    subgraph cluster_l2 {
        label="RTX 4060 Ti 片上 L2 Cache（总容量 32 MiB）";
        style="rounded";
        color="#2563eb";
        bgcolor="#eff6ff";

        A [label="数组 A\n4 MiB", fillcolor="#dbeafe", color="#2563eb"];
        B [label="数组 B\n4 MiB", fillcolor="#dcfce7", color="#16a34a"];
        C [label="数组 C\n4 MiB", fillcolor="#fef3c7", color="#d97706"];
        Free [label="剩余空闲 L2 容量\n20 MiB", fillcolor="#f1f5f9", color="#64748b"];
    }

    DRAM [label="片外 GDDR6 显存\n物理峰值带宽：288 GB/s", fillcolor="#e2e8f0", color="#475569"];
    SM [label="34 个 SM 计算核心\n反复命中片上 L2/L1 Cache", fillcolor="#dcfce7", color="#16a34a"];

    DRAM -> A [style=dashed, label="仅预热阶段冷加载"];
    A -> SM [penwidth=2.0, color="#16a34a", label=" ~1600 GB/s 有效带宽"];
    B -> SM [penwidth=2.0, color="#16a34a"];
    SM -> C [penwidth=2.0, color="#16a34a"];
}
```

因为测试代码循环预热了 `20` 次并重复执行 `200` 次，这 `12 MiB` 数据完全装进了 `32 MiB` 的 L2 Cache 里。我们当前测出来的其实是 **Cache-resident Kernel（片上缓存驻留型核函数）** 的有效带宽，而不是片外显存带宽！

---

## 四、控制变量进阶实验：打破四大性能迷思

为了彻底验证上面的硬件推导，我们设计并实测了三组控制变量进阶实验。

### 4.1 实验一：细粒度扫描 Block Size（打破“必须是 2 的幂”迷思）

许多初学者奉行“Block Size 必须取 2 的幂（64, 128, 256, 512）”的教条。如果我们在 `32 ~ 1024` 之间加入非 2 的幂（如 `96, 160, 192, 224, 320, 384, 448, 640, 768, 896`），在 RTX 4060 Ti 上跑出的实测数据如下：

| Block Size | Grid Size | Warps/Block | Active Blocks/SM | Active Warps/SM | 理论 Occupancy | 平均耗时 (μs) | 有效带宽 (GB/s) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 32 | 32,768 | 1 | 24 | 24 | 50.00% | 34.468 | 365.06 |
| 64 | 16,384 | 2 | 24 | 48 | 100.00% | 15.185 | 828.62 |
| **96** | 10,923 | 3 | 16 | 48 | **100.00%** | 10.496 | 1198.83 |
| 128 | 8,192 | 4 | 12 | 48 | 100.00% | 8.438 | 1491.26 |
| 160 | 6,554 | 5 | 9 | 45 | 93.75% | 8.074 | 1558.37 |
| **192** | 5,462 | 6 | 8 | 48 | **100.00%** | **7.855** | **1601.92** |
| 224 | 4,682 | 7 | 6 | 42 | 87.50% | 8.309 | 1514.41 |
| **256** | 4,096 | 8 | 6 | 48 | **100.00%** | **7.835** | **1605.95** |
| 320 | 3,277 | 10 | 4 | 40 | 83.33% | 8.709 | 1444.80 |
| **384** | 2,731 | 12 | 4 | 48 | **100.00%** | **7.946** | **1583.57** |
| 448 | 2,341 | 14 | 3 | 42 | 87.50% | 8.704 | 1445.65 |
| 512 | 2,048 | 16 | 3 | 48 | 100.00% | 8.248 | 1525.51 |
| 640 | 1,639 | 20 | 2 | 40 | 83.33% | 9.440 | 1333.00 |
| **768** | 1,366 | 24 | 2 | 48 | **100.00%** | **8.561** | **1469.86** |
| 896 | 1,171 | 28 | 1 | 28 | 58.33% | 13.302 | 945.97 |
| 1024 | 1,024 | 32 | 1 | 32 | 66.67% | 12.221 | 1029.58 |

这组数据揭示了两个极漂亮的规律：
1. **整除 SM 容量比“是不是 2 的幂”更重要**：`192`（`7.855 μs`）和 `384`（`7.946 μs`）都不是 2 的幂，但它们分别占满 `8×6 = 48` 和 `4×12 = 48` 个 Warp 槽位，性能几乎与 `256`（`7.835 μs`）打平！同理，`768`（`8.561 μs`，100% Occ）远快于两侧的 `640`（`9.440 μs`，83.33% Occ）和 `896`（`13.302 μs`，58.33% Occ）。（当然，如果是树形规约 Reduction 或矩阵分块算法，2 的幂依然因算法结构而有优势。）
2. **Occupancy 锯齿引起性能锯齿**：每当无法整除 `48` 个 Warp 时（如 `224` 只能驻留 `6×7=42` 个、`320` 只能驻留 `4×10=40` 个），空闲槽位产生的**内部碎片**就会让耗时明显上跳，性能曲线呈现出周期性的锯齿波动。

```dot
digraph WarpSlotFragmentation {
    rankdir=TB;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=10];

    B256 [label="Block Size = 256 (8 Warps/Block)\n6 Blocks × 8 = 48 / 48 Warps 满载 (100%)\n实测耗时：7.835 μs", fillcolor="#dcfce7", color="#16a34a", width=4.6];
    B320 [label="Block Size = 320 (10 Warps/Block)\n4 Blocks × 10 = 40 / 48 Warps (83.33%) — 8 个 Warp 槽位无法塞进第 5 个 Block！\n实测耗时恶化至：8.709 μs", fillcolor="#fef3c7", color="#d97706", width=4.6];
    B384 [label="Block Size = 384 (12 Warps/Block)\n4 Blocks × 12 = 48 / 48 Warps 重新满载 (100%)\n实测耗时恢复至：7.946 μs", fillcolor="#dcfce7", color="#16a34a", width=4.6];

    B256 -> B320 [style=invis];
    B320 -> B384 [style=invis];
}
```

### 4.2 实验二：数据量扩大 16 倍突破 L2 Cache（192 MiB 下的大反转）

既然 `12 MiB` 全躲进了 `32 MiB` 的 L2 Cache 里，那如果我们把 `N` 从 `1 << 20` 改为 `1 << 24`（即 16,777,216 个元素，三个数组总计 **`192 MiB`**，是 L2 容量的 **6 倍**），强制数据必须跨越片外 GDDR6 显存通路，结果会怎样？

以下是实验二的正逆序均值实测：

| Block Size | Grid Size | 理论 Occupancy | 平均耗时 (μs) | 平均有效带宽 (GB/s) | 占理论 DRAM 带宽(288 GB/s)比例 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 32 | 524,288 | 50.00% | 825.930 | 243.82 GB/s | 84.7% |
| 64 | 262,144 | 100.00% | 832.994 | 241.69 GB/s | 83.9% |
| 128 | 131,072 | 100.00% | 833.159 | 241.65 GB/s | 83.9% |
| 256 | 65,536 | 100.00% | 918.202 | 219.26 GB/s | 76.1% |
| 512 | 32,768 | 100.00% | 881.160 | 228.49 GB/s | 79.3% |
| **1024** | **16,384** | **66.67%** | **790.758** | **254.60 GB/s** | **88.4%** |

**惊人的反转发生了！**
1. **有效带宽回到物理显存量级**：`219 ~ 255 GB/s` 贴近理论峰值 `288 GB/s`（纯 DRAM 传输 `192 MiB` 的物理理论下限为 $201,326,592 / (288 \times 10^9) \approx 699.05\ \mu s$）。
2. **`32`（50% Occupancy）与 `64 / 128`（100% Occupancy）几乎一样快！**
3. **之前慢出天际的 `1024`（仅 66.67% Occupancy），反超所有 100% Occupancy 的配置，拿下了全场第一（`790.758 μs`）！**

```dot
digraph BottleneckShiftCompare {
    rankdir=TB;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10, color="#64748b"];

    subgraph cluster_small {
        label="实验一：12 MiB 工作集（小于 32 MiB L2 Cache）";
        style="rounded";
        color="#2563eb";
        bgcolor="#eff6ff";
        S_env [label="大量命中片上 L2 Cache\n片外 DRAM 瓶颈消失", fillcolor="#dbeafe", color="#2563eb"];
        S_win [label="256 获胜（7.835 μs）\n1024 明显更慢（12.221 μs，+56.0%）", fillcolor="#dcfce7", color="#16a34a"];
        S_env -> S_win;
    }

    subgraph cluster_large {
        label="实验二：192 MiB 工作集（6 倍于 32 MiB L2 Cache）";
        style="rounded";
        color="#d97706";
        bgcolor="#fffbeb";
        L_env [label="数据流直击片外 GDDR6 DRAM（288 GB/s 上限）\n50% 驻留率已足够打满显存请求队列", fillcolor="#fef3c7", color="#d97706"];
        L_win [label="1024 获胜（790.758 μs）\n比 256（918.202 μs）快 13.9%", fillcolor="#dcfce7", color="#16a34a"];
        L_env -> L_win;
    }
}
```

#### 如何理解“Occupancy 只有 50%，却跟 100% 一样快”？—— 带宽延迟积（BDP）

为了打满显存总线，硬件里需要同时维持足够多“在路上还没返回”的访存请求，这个物理量叫 **Bandwidth-Delay Product（带宽延迟积，BDP）**：

$$
D_{\text{inflight}} = BW \times \text{Latency}
$$

- **Memory-Level Parallelism（MLP，内存级并行）**：多组 Warp 同时发出独立的读/写请求，把显存通道填满。
- 一旦在途请求数已经让 `288 GB/s` 的显存控制器**饱和**，继续增加驻留 Warp（从 50% 拉到 100% Occupancy）也挤不出更多带宽了！
- **至于为什么 `256`、`512` 在 192 MiB 下反而略慢于 `128` 和 `1024`**：在显存受限时，`32` 个驻留 Warp 已够维持并发，大 Block（1024）减少了 CTA 调度和部分请求时空分布冲突；但造成 `256` 掉到 `219 GB/s` 的更深层原因可能涉及 L2 分区负载、DRAM Bank/Row Buffer 冲突或时钟频率波动，**必须用 Nsight Compute 硬件计数器实测确认，切忌仅靠耗时表空想！**

> [!IMPORTANT] 给所有 CUDA 学习者的核心结论
> **同一个核函数，在 12 MiB 和 192 MiB 数据规模下的最佳 Block Size 完全不同！**
> Occupancy 从来不是最终优化目标，它只是用来提供足够多在途请求的**手段**；一旦硬件瓶颈已经饱和，盲目追求 100% Occupancy 毫无收益甚至适得其反。

---

### 4.3 实验三：Grid-Stride Loop —— 空间并行 vs 时间复用

既然小 Block 最大的痛苦是“启动成千上万个一次性 Block，CTA 管理开销太大”，那我们能不能只启动**刚好够塞满 GPU 的一批常驻 Block**，然后让每个线程通过循环多算几个元素？

这就是 CUDA 中最经典的技巧之一：**Grid-Stride Loop（网格跨步循环）**。

```cpp
__global__ void vectorAddStrideKernel(const float* A, const float* B, float* C, int N) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    int stride = blockDim.x * gridDim.x;  // 全网格的总线程跨步

    for (int i = idx; i < N; i += stride) {
        C[i] = A[i] + B[i];
    }
}
```

#### ⚠️ 常见踩坑：改了 Kernel，却忘了改 Grid Size！

很多初学者把核函数改成了 `vectorAddStrideKernel`，但主机端依然照抄老代码：

```cpp
int gridSize = (N + blockSize - 1) / blockSize; // 依然启动 4096 个 Block！
```

当 `N = 1,048,576`、`blockSize = 256`、`gridSize = 4096` 时，`stride = 256 × 4096 = 1,048,576`。于是这个循环在运行时**只执行 1 次就退出**，完全没有复用线程上下文！更糟的是：
- 由于编译器静态编译时无法预知 `gridDim.x` 和 `N` 的关系，不能消除循环控制流；
- 单线程寄存器消耗从 **`12` 个飙升到 `26` 个**（需要维护 `stride`、归纳变量 `i` 和循环分支状态）；
- 实测耗时从普通 Kernel 的 **`7.835 μs` 恶化到了 `9.797 μs`**（慢了 `25%`），尽管两者的理论 Occupancy 都是 **100%**！

**这再次印证：相同的 Occupancy 并不代表相同的指令执行成本。**

#### ✅ 真正的 Grid-Stride 控制变量实验

现在我们固定 `blockSize = 256`，测试不同 `gridSize`（已知 RTX 4060 Ti 有 `34` 个 SM，每个 SM 最多驻留 `6` 个 `256`-线程的 Block，因此全 GPU 满载恰好是 **$34 \times 6 = 204$ 个 Block**）：

```cpp
constexpr int blockSize = 256;
int gridSizes[] = {34, 68, 102, 136, 170, 204, 272, 408, 816, 1632, 4096};
```

当 `gridSize = 204` 时，整个 GPU 只启动 `52,224` 个线程（比原来的 `1,048,576` 个线程少了 **20 倍**），每个线程循环处理约 `20` 个元素。`N = 1 << 20`（12 MiB）下的实测结果如下：

| Grid Size | 总线程数 | 每线程平均处理元素 | 全 GPU 驻留率上限 | 等效 Wave 数 | 平均耗时 (μs) | 有效带宽 (GB/s) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 34 | 8,704 | 120.47 | 16.67% | 0.17 | 15.411 | 816.48 |
| 68 | 17,408 | 60.24 | 33.33% | 0.33 | 9.006 | 1397.16 |
| 102 | 26,112 | 40.16 | 50.00% | 0.50 | 7.811 | 1610.88 |
| 136 | 34,816 | 30.12 | 66.67% | 0.67 | 7.582 | 1659.63 |
| 170 | 43,520 | 24.09 | 83.33% | 0.83 | 7.409 | 1698.26 |
| **204** | **52,224** | **20.08** | **100.00%** | **1.00** | **7.144** | **1761.25** |
| **272** | 69,632 | 15.06 | 100.00% | **1.33** | **7.878** | 1597.21 |
| **408** | 104,448 | 10.04 | 100.00% | **2.00** | **7.183** | 1751.67 |
| 816 | 208,896 | 5.02 | 100.00% | 4.00 | 7.281 | 1728.19 |
| 1632 | 417,792 | 2.51 | 100.00% | 8.00 | 7.378 | 1705.48 |
| 4096 | 1,048,576 | 1.00 | 100.00% | 20.08 | 9.262 | 1358.54 |

这组实验结果简直是教科书级的：

1. **上下文复用打败了“人海战术”**：
   `Grid = 204` 只耗时 **`7.144 μs`**（有效带宽 **`1761.25 GB/s`**），不仅比同代码的 `Grid = 4096`（`9.262 μs`）快了 **`22.9%`**，还反超了原本没有循环指令的普通 Kernel（`7.835 μs`）整整 **`8.8%`**！原因在于只分配和回收 1 波 Block 所节省的 CTA 管理成本，大于新增循环控制指令的开销。

```dot
digraph ContextReuse {
    rankdir=TB;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=10];
    edge [fontname="sans-serif", fontsize=9, color="#64748b"];

    subgraph cluster_normal {
        label="传统一次性映射：Grid = 4096（约 20 个等效 Wave）";
        style="rounded";
        color="#dc2626";
        bgcolor="#fef2f2";
        N1 [label="Wave 1 (204 Blocks)\n分配上下文 → 算 1 个元素 → 回收", fillcolor="#fee2e2", color="#dc2626"];
        N2 [label="Wave 2 (204 Blocks)\n分配上下文 → 算 1 个元素 → 回收", fillcolor="#fee2e2", color="#dc2626"];
        N20 [label="... 重复 20 轮 CTA 分配与销毁开销", fillcolor="#fee2e2", color="#dc2626"];
        N1 -> N2 -> N20;
    }

    subgraph cluster_stride {
        label="Grid-Stride 上下文复用：Grid = 204（恰好 1 个 Wave）";
        style="rounded";
        color="#16a34a";
        bgcolor="#f0fdf4";
        S_init [label="1 次分配 204 个常驻 Block 上下文", fillcolor="#fef3c7", color="#d97706"];
        S_loop [label="同一批常驻线程循环迭代 20 轮\n每次步长 stride = 52224（依然保持 Warp 合并访存）", fillcolor="#dcfce7", color="#16a34a"];
        S_end [label="全部算完后 1 次回收资源", fillcolor="#dbeafe", color="#2563eb"];
        S_init -> S_loop -> S_end;
    }
}
```

2. **再次验证 BDP 边际收益递减**：
   `Grid = 102`（只占满 GPU `50%` 的线程容量）就已经跑出了 **`1610.88 GB/s`**，达到最高带宽的 **`91.46%`**；从 `50%` 拉到 `100%`，带宽只多了 `9.3%`。
3. **Wave Quantization（执行波次量化）与 Tail Effect（尾部效应）**：
   为什么 `Grid = 272`（`7.878 μs`）比 `204`（`7.144 μs`）慢了 `10.27%`，而多出一倍 Block 的 `408`（`7.183 μs`）却又恢复高速？
   - `204` 刚好是 **1.00 个完整 Wave**；`408` 刚好是 **2.00 个完整 Wave**；
   - 而 `272 = 204 + 68`（**1.33 个 Wave**）：第一波 204 个 Block 跑完后，第二波只剩 68 个 Block，全 GPU **有三分之二的 SM 处于空闲等待状态**，这就是经典的 **尾部效应（Tail Effect）**！

```mermaid
flowchart TD
    G204["Grid = 204 (1.00 Wave)<br/>204 / 204 满载一轮，每线程迭代 ~20 次<br/>耗时：7.144 μs（最快）"]
    G272["Grid = 272 (1.33 Waves)<br/>第1轮 204 满载 + 第2轮仅 68 个 Block（2/3 GPU 闲置！）<br/>尾部效应导致耗时回升至：7.878 μs (+10.3%)"]
    G408["Grid = 408 (2.00 Waves)<br/>204 + 204 两轮全部满载，每线程迭代 ~10 次<br/>耗时恢复至：7.183 μs"]

    G204 --- G272 --- G408
```

> [!NOTE] 与 Persistent Kernel（持久化核函数）的联系
> 当 `Grid Size` 恰好等于硬件能同时驻留的最大 Block 数（如 `204`），让所有工人常驻在 SM 上循环取任务直到全部算完才退场，这已经触及了高性能算子中 **Persistent Kernel（持久化核函数）** 的核心设计思想（广泛应用于 Persistent GEMM、FlashAttention 等前沿算子优化中）。不过真实 GPU 硬件允许 Block 之间动态交错回收与发射，并非严格按全局 Wave 屏障同步，因此还需通过更密集的扫描和 Nsight Compute 来进一步确认细节。

---

## 五、专业工具实战：用 Nsight Compute（`ncu`）定位真实瓶颈

当性能出现反常现象（例如实验二中 `192 MiB` 下 `256` 为什么比 `128` 和 `1024` 慢）时，**绝对不要靠猜，要看硬件性能计数器**。

由于本实验对“预热后的 L2 Cache 命中状态”高度敏感，而 `ncu` 默认会在每次 Replay 前清空 Cache，因此建议使用 **Application Replay + `--cache-control none` + `--launch-skip 20`**（跳过前 20 次 Warm-up，只抓取第 21 次真实执行时的缓存热态）：

```bash
ncu \
    --replay-mode application \
    --cache-control none \
    --launch-skip 20 \
    --launch-count 1 \
    --section LaunchStats \
    --section Occupancy \
    --section SchedulerStats \
    --section WarpStateStats \
    --section SpeedOfLight \
    --section MemoryWorkloadAnalysis \
    --section InstructionStats \
    ./16-Kernel-Configuration-Tuning
```

剖析报告中重点盯住这几项指标：

| Nsight Compute 核心指标 | 它能回答什么问题？ |
| :--- | :--- |
| **Theoretical / Achieved Occupancy** | 理论上能驻留多少 Warp vs 实际运行期间平均驻留了多少？ |
| **Block Limit (Registers / Warps / SM / Shared Mem)** | 是哪项硬件资源卡住了驻留 Block 数量？ |
| **Eligible Warps Per Scheduler** | 每个时钟周期，调度器手头平均有几个“随时可发射”的就绪 Warp？ |
| **Long Scoreboard Stalls** | Warp 是不是大量停顿在等待全局显存 / L2 数据返回上？ |
| **L2 Cache Hit Rate & L2 Throughput** | 工作集是否几乎全命中在 L2？片上互连是否接近带宽上限？ |
| **DRAM Read/Write Bytes & DRAM Throughput** | 真实片外显存传输量是多少？是否已经顶满物理显存总线？ |
| **Executed Instructions** | Grid-Stride 循环或编译器展开究竟增加了多少条机器指令（SASS）？ |

### 延伸实验与科学调优标准工作流

总结一整套可复用的 CUDA 核函数调优闭环流程如下：

```mermaid
flowchart TD
    A["1. 确定问题规模 N 与数据工作集大小"] --> B["2. 选取候选配置（Block Size 为 32 的倍数，或尝试 Grid-Stride）"]
    B --> C["3. 预热 Warm-up + 多轮 Repeat + 正反序交错计时"]
    C --> D["4. 查询 Occupancy API 与理论 Wave 数量"]
    D --> E{"性能是否已达硬件瓶颈？<br/>(L2/DRAM 带宽或算力)"}
    E -- "否：使用 Nsight Compute 定位瓶颈" --> F["检查 CTA 吞吐率 / Stall / 寄存器 / Wave 尾部效应"]
    F --> B
    E -- "是" --> G["5. 锁定当前规模与硬件下的最优 Schedule"]
```

如果你想继续深挖，可以按以下三个方向自己动手实验：
1. **Wave 边界密集扫描**：在 `204` 和 `408` 附近加密采样（`192, 200, 203, 204, 205, 208, ..., 407, 408, 409`），观察越过整 Wave 边界时是否出现周期性跳变。
2. **循环展开与 ILP（指令级并行）**：在 Grid-Stride 循环上尝试 `#pragma unroll 4` 或手动四路展开（每个线程同时发出 4 组独立访存与加法），观察寄存器压力、Occupancy 与性能之间的权衡。
3. **192 MiB 大数据下的 Grid-Stride 验证**：把实验三的 `N` 改为 `1 << 24`，对比 `Grid = 204` 与 `Grid = 65536` 在显存受限场景下的表现差异。

---

## 六、从 AI 编译器视角总结：算子调度的本质

把前面所有的实验收拢起来，你会发现看似只有一行的 `C[i] = A[i] + B[i]`，其实完全对应了现代 **AI 算子编译器（如 TVM、Triton、MLIR）** 中的 **Schedule Optimization（调度优化）**：

- **计算语义（Algorithm）** 始终不变：$\forall i \in [0, N),\ C[i] = A[i] + B[i]$。
- **调度空间（Schedule Space）** 决定了如何把数学语义映射到物理硬件：
  - `Block Size`：空间并行粒度（Thread/Warp 分组）；
  - `Grid Size` & `Grid-Stride`：任务总量与时间复用策略；
  - `Loop Unrolling` & `Vectorized Load`：指令级并行（ILP）与单指令数据宽度。

```dot
digraph CompilerCostModel {
    rankdir=TB;
    bgcolor="transparent";
    fontname="sans-serif";
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10, color="#64748b"];

    Algo [label="1. 数学计算语义 (Algorithm)\nC[i] = A[i] + B[i]", fillcolor="#e2e8f0", color="#475569", width=4.6];
    Sched [label="2. 调度搜索空间 (Schedule Space)\nBlock Size · Grid Size · Grid-Stride · Unroll · Vectorize", fillcolor="#dbeafe", color="#2563eb", width=4.6];
    Cost [label="3. 硬件代价模型 (Hardware Cost Model)\nCTA 吞吐率 · SM 槽位/寄存器约束 · Wave 量化 · L2/DRAM 带宽 · BDP", fillcolor="#fef3c7", color="#d97706", width=4.6];
    Best [label="4. Auto-tuning / 求解最优配置\nS* = argmin T(S, N, Hardware)", fillcolor="#dcfce7", color="#16a34a", width=4.6];

    Algo -> Sched -> Cost -> Best;
}
```

> [!IMPORTANT] 本篇教程最重要的一句话
> **Occupancy 不是优化目标，而是硬件资源约束下的一个中间变量。**
> 编译器优化的真正目标是寻找使总耗时最小化的调度配置：
> $$S^* = \arg\min_{S \in \mathcal{S}_{\text{legal}}} T(S, N, H)$$
> 其中 $S$ 是调度策略，$N$ 是输入规模，$H$ 是目标硬件参数。同一个算子在不同的数据规模（命中 L2 vs 穿透 DRAM）下，最优配置完全可能不同。

### 常见误区避坑对照表（自检清单）

| 常见错误认知 | 实测验证后的正确结论 |
| :--- | :--- |
| Block Size 越大越好 | **错**。过大（如 `1024`）会导致 SM 槽位产生内部碎片，反而降低 Occupancy 和性能。 |
| Block Size 必须是 2 的幂 | **错**。`192`、`384` 等只要能整除 SM 的 Warp 容量（48），性能同样顶尖。 |
| Occupancy 越高一定越快 | **错**。实验二（192 MiB）中 `66.67%` Occupancy 的 `1024` 反超所有 `100%` 配置。 |
| Occupancy 相同，性能就相同 | **错**。实验一中 `64` 与 `256` 同为 `100%`，因 CTA 管理开销差异耗时相差近一倍。 |
| 同一个 Kernel 有固定最优配置 | **错**。当数据规模突破 L2 Cache（32 MiB）进入 DRAM 受限区间后，最优配置转移。 |
| 代码里的“有效带宽”等于显存带宽 | **错**。小数据集反复执行可留在 L2 Cache 中，测出的是片上缓存有效带宽（`~1.7 TB/s`）。 |
| 只要写成 Grid-Stride 就能加速 | **错**。若 Grid Size 不缩小，寄存器涨到 `26` 且引入循环指令开销，反而变慢 `25%`。 |
| 寄存器变多必然降低 Occupancy | **错**。本例从 `12` 个涨到 `26` 个寄存器，只要没触及 `65536 Registers/SM` 红线，Occupancy 仍为 `100%`。 |

---

## 七、参考资料与延伸阅读

1. [NVIDIA Nsight Compute Documentation（CUDA Occupancy Calculator）](https://docs.nvidia.com/nsight-compute/)
2. [NVIDIA CUDA C++ Programming Guide — Occupancy](https://docs.nvidia.com/cuda/cuda-c-programming-guide/index.html#occupancy)
3. [NVIDIA CUDA C++ Best Practices Guide](https://docs.nvidia.com/cuda/cuda-c-best-practices-guide/index.html)
4. [NVIDIA Developer Blog — CUDA Pro Tip: Write Flexible Kernels with Grid-Stride Loops](https://developer.nvidia.com/blog/cuda-pro-tip-write-flexible-kernels-with-grid-stride-loops/)
5. 《大规模并行处理器编程实战》（*Programming Massively Parallel Processors: A Hands-on Approach*），David B. Kirk & Wen-mei W. Hwu 著
