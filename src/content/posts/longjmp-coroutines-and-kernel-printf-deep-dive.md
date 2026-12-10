---
author: hqu-little-boy
pubDatetime: 2026-12-10T14:30:00Z
title: 从 longjmp 到协程与内核打印：C 系统编程中的非局部控制流、栈与 I/O 深度教程
featured: false
draft: false
tags:
  - C 语言
  - 系统编程
  - 操作系统
  - RISC-V
  - 协程
  - 内核
  - 调试
  - 教程
description: 从 setjmp/longjmp 的栈回退、volatile 陷阱与 RISC-V 汇编讲起，对比有栈/无栈协程和上下文切换；再深入内核为什么不能用 libc printf，以及 printk、ring buffer、UART/MMIO、panic 路径和 JTAG/KGDB 调试接口的分层设计哲学。
---

# 从 longjmp 到协程与内核打印：C 系统编程中的非局部控制流、栈与 I/O 深度教程

> **导读**：这篇教程把两组经常被分开学习、但在底层其实是同一类问题的知识放在一起讲：
>
> - **上篇：控制流**。`longjmp` 为什么能从一个深层函数“跳回”上层？它到底保存了什么？为什么局部变量会“失效”？它和协程切换差在哪里？
> - **下篇：输出与观测**。操作系统内核为什么不能直接调用标准库的 `printf`？既然底层都是写串口寄存器，为什么还要分普通日志、紧急输出、调试接口？
>
> 两条主线的共同点是：**它们都在处理“执行状态”与“外部世界”的边界**。`longjmp` 在用户态粗暴地改写执行状态；内核打印则必须在“系统可能已经半死不活”的情况下，仍然把状态可靠地送出去。
>
> 本文面向初学者，但不会停留在比喻上。每一个新名词第一次出现时都会解释；每一段关键机制都会尽量落到栈帧、寄存器、ABI 和硬件寄存器上。文中配有 Mermaid 与 Graphviz 图，方便建立整体结构。

---

## 零、先建立一张地图

```mermaid
flowchart TB
    Root["C 系统编程的两条主线"] --> A["上篇：控制流<br/>longjmp / 协程"]
    Root --> B["下篇：输出与观测<br/>内核打印 / 调试接口"]

    A --> A1["setjmp：保存现场"]
    A --> A2["longjmp：非局部回退"]
    A --> A3["协程：保留栈的切换"]

    B --> B1["printf：libc + 系统调用"]
    B --> B2["printk：ring buffer + console"]
    B --> B3["UART / MMIO / JTAG / KGDB"]

    A2 --> Core["共同底层问题<br/>执行状态保存在哪里？<br/>谁能看见？何时失效？"]
    B2 --> Core
```

### 0.1 初学者术语破冰表

| 术语 / 缩写             | 英文全称                                    | 一句话解释                                                                                                   |
| :---------------------- | :------------------------------------------ | :----------------------------------------------------------------------------------------------------------- |
| **调用栈**              | Call Stack                                  | 程序运行时自动维护的“后进先出”内存区域，记录“谁调用了谁、返回后去哪里”。                                     |
| **栈帧**                | Stack Frame                                 | 每次函数调用压入栈中的一块记录，通常保存参数、局部变量、返回地址和保存的寄存器。                             |
| **栈指针**              | Stack Pointer, `sp`                         | 指向当前栈顶的寄存器。函数调用和返回时它会移动。                                                             |
| **程序计数器**          | Program Counter, `PC`                       | 指向下一条要执行指令的寄存器。RISC-V 中没有可直接读写的通用 `PC`，但返回地址 `ra` 承担了类似角色。           |
| **返回地址**            | Return Address, `ra`                        | 子函数执行完后要跳回的那条指令地址。RISC-V 放在 `ra`（`x1`）中。                                             |
| **ABI**                 | Application Binary Interface                | 已编译二进制模块之间的约定：参数放哪个寄存器、谁负责保存寄存器、栈如何对齐。                                 |
| **被调用者保存寄存器**  | Callee-saved Register                       | 函数调用前后必须保持不变的一组寄存器；被调函数若要用，就先保存、返回前恢复。RISC-V 中是 `s0`–`s11` 等。      |
| **调用者保存寄存器**    | Caller-saved Register                       | 调用者自己负责保存的临时寄存器；被调函数可以随意覆盖。RISC-V 中是 `t0`–`t6`、`a0`–`a7` 等。                  |
| **未定义行为**          | Undefined Behavior, UB                      | C 标准不规定结果的行为。程序可能“看起来正常”，也可能崩溃、算错，甚至被优化成完全不同的逻辑。                 |
| **`volatile`**          | —                                           | 告诉编译器“这个对象可能在程序控制之外被改变”，不要把它优化进寄存器或删除访问。它不是锁，也不是线程同步工具。 |
| **`jmp_buf`**           | Jump Buffer                                 | `setjmp` 用来保存“现场”的对象。它的具体布局由实现决定，对程序员是不透明的。                                  |
| **非局部跳转**          | Nonlocal Goto                               | 跨越函数边界的跳转，不是普通的函数返回。`longjmp` 是 C 标准库提供的经典实现。                                |
| **协程**                | Coroutine                                   | 可以暂停、恢复的执行流。**有栈协程**保留完整调用栈；**无栈协程**通常由编译器改写成状态机。                   |
| **上下文切换**          | Context Switch                              | 保存当前执行流的寄存器状态，恢复另一个执行流的状态。线程、协程、进程都会做类似的事，代价和边界不同。         |
| **`libc`**              | C Standard Library                          | C 标准库实现，提供 `printf`、`malloc`、`memcpy` 等。用户态程序通常依赖它。                                   |
| **宿主环境 / 独立环境** | Hosted / Freestanding                       | C 标准区分两种运行环境。操作系统内核属于独立环境，只保证很少的库设施。                                       |
| **系统调用**            | System Call                                 | 用户态程序请求内核服务的受控入口，例如 `write(2)`。                                                          |
| **`stdout`**            | Standard Output                             | C 标准库里的标准输出流，类型是 `FILE *`。`printf` 最终写到它。                                               |
| **UART**                | Universal Asynchronous Receiver/Transmitter | 通用异步收发器，常见的串口硬件。CPU 通过寄存器读写它。                                                       |
| **MMIO**                | Memory-Mapped I/O                           | 把设备寄存器映射到内存地址空间，CPU 用普通访存指令访问。RISC-V、ARM 常用。                                   |
| **PIO**                 | Port I/O                                    | 独立的 I/O 端口空间，x86 用 `in`/`out` 指令访问。                                                            |
| **`printk`**            | Kernel Print                                | 类 Unix 内核中的打印接口，通常带日志级别、环形缓冲区和控制台输出。                                           |
| **环形缓冲区**          | Ring Buffer                                 | 固定大小、头尾相接的缓冲区。写满后覆盖最旧数据，适合内核日志这种“不能随意分配内存”的场景。                   |
| **控制台**              | Console                                     | 内核日志的输出去向，可以是串口、VGA 文本、帧缓冲、网络等。                                                   |
| **`panic`**             | Kernel Panic                                | 内核遇到无法继续的错误时进入的紧急状态。此时很多锁、内存和驱动可能已经不可靠。                               |
| **JTAG / SWD**          | Joint Test Action Group / Serial Wire Debug | 芯片级硬件调试接口。可以暂停 CPU、读写寄存器和内存、设断点。                                                 |
| **KGDB**                | Kernel GDB                                  | Linux 内核的 GDB 远程调试支持，通常通过串口或网络与 GDB 通信。                                               |

---

# 上篇：longjmp、栈与非局部控制流

## 一、从函数调用说起：为什么需要“非局部跳转”

### 1.1 函数调用在硬件层面发生了什么

先看一段普通的 C 代码：

```c
void f3(void) { /* ... */ }
void f2(void) { f3(); }
void f1(void) { f2(); }
int main(void) { f1(); return 0; }
```

当 `main` 调用 `f1` 时，处理器大致做这些事：

1. 把返回地址（`f1` 执行完后回到 `main` 的哪条指令）保存起来；
2. 把参数放到 ABI 规定的寄存器或栈上；
3. 跳转到 `f1` 的入口；
4. `f1` 在栈上建立自己的**栈帧**，保存它要用的局部变量和“被调用者保存寄存器”；
5. `f1` 调用 `f2`，重复上述过程；
6. `f3` 返回 `f2`，`f2` 返回 `f1`，`f1` 返回 `main`。

在 RISC-V 中，返回地址通常放在 `ra`（`x1`）里。`f1` 调用 `f2` 前，如果 `f1` 自己还需要原来的 `ra`，它必须先把 `ra` 存到自己的栈帧里；否则 `f2` 的调用会覆盖 `ra`。

> [!NOTE] 为什么栈通常“向下增长”？
> 这不是 C 语言规定的，而是具体 ABI 和操作系统布局的约定。RISC-V、x86-64 等常见平台上，栈从高地址向低地址增长。`sp` 减小就是“压栈”，增大就是“弹栈”。

### 1.2 常规错误返回的痛点

假设你在写一个解析器：

```c
int parse_file(const char *path) {
    FILE *fp = fopen(path, "r");
    if (!fp) return -1;

    char *buf = malloc(4096);
    if (!buf) { fclose(fp); return -1; }

    if (parse_header(buf) < 0) { free(buf); fclose(fp); return -1; }
    if (parse_body(buf) < 0)   { free(buf); fclose(fp); return -1; }
    if (parse_footer(buf) < 0) { free(buf); fclose(fp); return -1; }

    free(buf);
    fclose(fp);
    return 0;
}
```

每层出错都要手动清理，而且清理代码重复。更深的调用链会更痛苦：

```c
int a(void) { if (b() < 0) return -1; ... }
int b(void) { if (c() < 0) return -1; ... }
int c(void) { if (d() < 0) return -1; ... }
```

每一层都要检查、传递错误。C 没有内置异常，所以常见方案有：

- 返回错误码，逐层传播；
- `goto cleanup`，在函数内部统一清理；
- `setjmp` / `longjmp`，直接跳回上层统一错误处理；
- 使用第三方异常库或语言扩展；
- 在 C++ 中用异常和 RAII（资源获取即初始化）。

`longjmp` 解决的是：**我不想逐层返回，我想直接从深层跳到上层。**

### 1.3 `goto` 和 `longjmp` 的边界

`goto` 只能在同一函数内跳转。`longjmp` 可以跨越函数边界，回到之前 `setjmp` 标记的位置。所以它常被称为“非局部 `goto`”。

```mermaid
flowchart LR
    subgraph Same["goto：同一函数内"]
        A1["语句 A"] --> A2["语句 B"]
        A2 -.->|"goto label"| A3["label: 清理代码"]
    end

    subgraph Cross["longjmp：跨函数"]
        M["main<br/>setjmp(env)"] --> F1["f1"]
        F1 --> F2["f2"]
        F2 --> F3["f3<br/>longjmp(env, 1)"]
        F3 -.->|"恢复现场"| M
    end
```

---

## 二、`setjmp` / `longjmp` 的最小完整模型

### 2.1 两个接口

C 标准在 `<setjmp.h>` 中提供：

```c
#include <setjmp.h>

int setjmp(jmp_buf env);
void longjmp(jmp_buf env, int val);
```

- `setjmp(env)`：把当前执行环境保存到 `env` 中。**直接调用时返回 0**。
- `longjmp(env, val)`：恢复 `env` 中保存的环境，让 `setjmp` **再次返回**，这次返回 `val`。
- 如果 `val` 是 `0`，`setjmp` 实际返回 `1`。这是为了避免和第一次返回 `0` 混淆。

> [!IMPORTANT] `setjmp` 是宏，不是普通函数
> C 标准把它规定为宏，并且限制它只能出现在少数上下文中，例如 `if (setjmp(env) == 0)`、`switch (setjmp(env))`、单独的表达式语句等。最稳妥的写法是把它直接放在 `if` 或 `switch` 的条件里，不要随意赋值给变量或塞进复杂表达式。

### 2.2 一个最小示例

```c
#include <setjmp.h>
#include <stdio.h>

static jmp_buf g_env;

static void level3(void) {
    puts("level3: 准备跳回 main");
    longjmp(g_env, 42);
    puts("level3: 这一行永远不会执行");
}

static void level2(void) { level3(); }
static void level1(void) { level2(); }

int main(void) {
    switch (setjmp(g_env)) {
        case 0:
            puts("main: 第一次返回 0，进入正常路径");
            level1();
            break;
        case 42:
            puts("main: longjmp 回来了，setjmp 第二次返回 42");
            break;
        default:
            puts("main: 其他值");
            break;
    }
    return 0;
}
```

输出大致是：

```text
main: 第一次返回 0，进入正常路径
level3: 准备跳回 main
main: longjmp 回来了，setjmp 第二次返回 42
```

注意：`level1`、`level2`、`level3` 的栈帧在 `longjmp` 后**没有再执行任何代码**。它们不是“返回”了，而是被跳过了。

### 2.3 “返回两次”不是魔法

`setjmp` 的第二次返回，本质上是：

1. `setjmp` 保存了当时的 `sp`、`ra`、被调用者保存寄存器等；
2. `longjmp` 把这些寄存器恢复；
3. `longjmp` 执行 `ret`，跳到 `setjmp` 保存的返回地址；
4. 返回值通过 ABI 的返回值寄存器（RISC-V 的 `a0`）传回。

所以 `setjmp` 不是“函数被重新调用”，而是“执行流被强行恢复到它当时的状态”。这也是为什么它的语义和普通函数调用不同。

```mermaid
sequenceDiagram
    participant M as main
    participant S as setjmp
    participant F as level1/2/3
    participant L as longjmp

    M->>S: setjmp(g_env)
    S-->>M: 返回 0，保存 ra/sp/s0-s11
    M->>F: 正常调用
    F->>L: longjmp(g_env, 42)
    L->>L: 恢复 ra/sp/s0-s11，a0 = 42
    L-->>M: ret 跳回 setjmp 之后
    Note over M: setjmp 第二次返回 42
```

---

## 三、`jmp_buf` 里到底装了什么？

### 3.1 标准只说“不透明”

C 标准只规定 `jmp_buf` 是一种能保存调用环境的数组类型，具体内容由实现决定。你**不应该**假设它里面一定是某几个寄存器，也不应该手动解析它。

不同平台、不同 C 库的布局都可能不同：

- x86-64 可能保存 `rbx`、`rbp`、`r12`–`r15`、`rsp`、`rip`，还可能保存信号屏蔽字或指针保护值；
- RISC-V 可能保存 `ra`、`sp`、`s0`–`s11`，硬浮点时还可能保存 `fs0`–`fs11`；
- 某些实现会保存浮点环境、信号掩码或栈保护相关字段。

### 3.2 RISC-V 的示意实现

下面是一段**教学示意**，不是某个具体 libc 的真实源码。它展示了核心思想：

```asm
# 假设 jmp_buf 布局（偏移仅作示意）：
#   0(env)  = ra
#   8(env)  = sp
#   16(env) = s0
#   24(env) = s1
#   ...
#   104(env)= s11

setjmp:
    sd  ra,   0(a0)
    sd  sp,   8(a0)
    sd  s0,  16(a0)
    sd  s1,  24(a0)
    # ... 保存 s2-s10 ...
    sd  s11, 104(a0)

    li  a0, 0          # 第一次返回 0
    ret

longjmp:
    mv  t0, a0         # t0 = env
    mv  a0, a1         # a0 = val
    bnez a0, 1f
    li  a0, 1          # val == 0 时改成 1
1:
    ld  ra,   0(t0)
    ld  sp,   8(t0)
    ld  s0,  16(t0)
    ld  s1,  24(t0)
    # ... 恢复 s2-s10 ...
    ld  s11, 104(t0)

    ret                # 伪指令：jalr x0, 0(ra)
```

这里有几个关键点：

- `setjmp` 保存的是**它自己作为函数被调用时的现场**。`ra` 指向 `setjmp` 返回后调用者继续执行的地址。
- `longjmp` 恢复 `ra` 和 `sp`，所以 `ret` 会跳回 `setjmp` 的调用点。
- `a0` 被设置为 `val`，所以调用者看到 `setjmp` “返回”了 `val`。
- `s0`–`s11` 是被调用者保存寄存器，必须恢复，否则调用者长期变量会被破坏。
- `t0`–`t6` 是调用者保存寄存器，不需要恢复；`longjmp` 自己可以随意使用。

### 3.3 为什么只保存“被调用者保存寄存器”就够了？

这是 ABI 的核心思想：

> 一次函数调用返回后，调用者只能假设**被调用者保存寄存器**保持不变；**调用者保存寄存器**可能已经被被调函数改得面目全非。

`setjmp` 和 `longjmp` 的组合，本质上是在模拟一次“从 `setjmp` 这个调用点正常返回”。因此：

- 需要恢复 `sp`、`ra`、`s0`–`s11` 等“跨调用必须存活”的状态；
- 不需要恢复 `t0`–`t6`、`a1`–`a7` 等“调用者自己会保存”的临时值；
- 返回值放在 `a0`，由 `longjmp` 设置。

这也解释了为什么 `jmp_buf` 的布局和 ABI 紧密相关。它不是“通用的 CPU 快照”，而是“为了回到某个调用点所需要的最小现场”。

### 3.4 和普通函数返回的对比

| 行为     | 普通 `return`                 | `longjmp`                                                 |
| :------- | :---------------------------- | :-------------------------------------------------------- |
| 跳转目标 | 直接调用者的返回地址          | `setjmp` 保存的返回地址                                   |
| 栈指针   | 逐层弹栈，恢复到调用者        | 直接覆盖为 `setjmp` 时的 `sp`                             |
| 中间栈帧 | 正常返回、逐个销毁            | 被遗弃，不执行任何清理                                    |
| 寄存器   | 按 ABI 恢复被调用者保存寄存器 | 恢复 `jmp_buf` 中保存的寄存器                             |
| 可重复性 | 每次调用都正常                | 同一 `jmp_buf` 可多次 `longjmp`，但必须保证目标函数仍存活 |

---

## 四、`longjmp` 的栈语义：是“回退”，不是“展开”

很多初学者会把 `longjmp` 想成“异常展开（unwinding）”。这两个概念不一样。

- **异常展开**：从抛出点逐层退出函数，每一层都有机会执行清理代码（C++ 析构函数、`catch`、`finally` 等）。
- **`longjmp` 回退**：直接把 `sp` 指回旧位置，中间栈帧被逻辑上丢弃，**没有任何清理回调**。

```mermaid
flowchart LR
    subgraph Before["longjmp 之前：栈向下增长"]
        M1["main 栈帧<br/>setjmp 保存点"] --> F1["level1 栈帧"]
        F1 --> F2["level2 栈帧"]
        F2 --> F3["level3 栈帧<br/>调用 longjmp"]
    end

    subgraph After["longjmp 之后"]
        M2["main 栈帧<br/>sp/ra 恢复"]
        X["level1/2/3 栈帧被遗弃<br/>内存可能还在，但逻辑上已失效"]
        M2 -.-> X
    end
```

在 C 中，这通常不会“自动”造成析构问题，因为 C 没有析构函数。但资源泄漏仍然可能发生：

```c
void deep(void) {
    FILE *fp = fopen("data.txt", "r");
    void *p = malloc(100);
    if (something_bad()) {
        longjmp(env, 1);   // fp 和 p 都没有被释放
    }
    free(p);
    fclose(fp);
}
```

如果上层没有统一记录并回收这些资源，就会泄漏。常见做法是：

- 让上层拥有资源，深层只借用；
- 在跳转前手动清理；
- 用资源池/arena 统一回收；
- 在 C++ 中避免 `longjmp`，改用异常和 RAII。

> [!WARNING] C++ 中的 `longjmp`
> C++ 标准规定：如果用 `throw` / `catch` 替换 `setjmp` / `longjmp` 会调用某个自动对象的非平凡析构函数，那么这种 `setjmp` / `longjmp` 的行为是未定义的。简单说：**`longjmp` 会绕过 C++ 析构函数，通常不应在 C++ 对象语义中使用。**

---

## 五、`volatile` 陷阱：为什么局部变量会“失效”？

### 5.1 一个经典错误

```c
#include <setjmp.h>
#include <stdio.h>

static jmp_buf env;

static void jump_now(void) {
    longjmp(env, 1);
}

int main(void) {
    int flag = 0;          // 非 volatile 局部变量

    if (setjmp(env) == 0) {
        flag = 1;
        jump_now();
    } else {
        printf("flag = %d\n", flag);  // 可能打印 0，也可能打印 1
    }
    return 0;
}
```

很多初学者会认为一定打印 `1`。但实际上，C 标准规定：

> 在 `setjmp` 和 `longjmp` 之间被修改过的、属于包含 `setjmp` 的函数的、非 `volatile` 的自动存储期对象，在 `longjmp` 之后的值是**不确定的**。

为什么？因为编译器完全可以把 `flag` 放在寄存器里。`longjmp` 恢复寄存器时，恢复的是 `setjmp` 当时的寄存器状态，而不是 `flag = 1` 之后的状态。于是 `flag` 可能又变回 0。

### 5.2 `volatile` 能做什么

```c
volatile int flag = 0;
```

`volatile` 告诉编译器：每次读写都必须真正访问内存，不能把这个对象缓存到寄存器里，也不能假设它不会改变。这样 `longjmp` 之后重新从内存读取，通常就能看到修改后的值。

但请注意：

> [!CAUTION] `volatile` 不是锁
> `volatile` 只约束编译器对访问的优化，不提供原子性、内存顺序、互斥或线程同步。多线程共享数据仍需原子操作和锁。

### 5.3 哪些变量不受影响？

- **全局变量和 `static` 变量**：不受这条规则影响，因为它们的生命周期不依赖栈帧。
- **`volatile` 局部变量**：值有保证。
- **在 `setjmp` 和 `longjmp` 之间没有被修改的局部变量**：保留原值。
- **已经被跳过的函数里的局部变量**：那些栈帧已经失效，不应再访问。

---

## 六、生命周期与使用边界

`longjmp` 很强大，但限制也很硬。下面这些规则必须记住。

### 6.1 目标函数必须仍然存活

`longjmp` 只能跳回**尚未返回**的 `setjmp` 调用点。如果包含 `setjmp` 的函数已经返回，它的栈帧已经不存在，再 `longjmp` 回去就是未定义行为，常见结果是段错误。

```c
jmp_buf env;

void setup(void) {
    setjmp(env);
}   // setup 返回，栈帧销毁

void later(void) {
    longjmp(env, 1);  // 未定义行为：目标栈帧已经没了
}
```

### 6.2 `jmp_buf` 不能“逃逸”

`jmp_buf` 本身可以放在全局、静态或上层栈帧中，但它代表的目标调用点必须仍然有效。不要把它保存到别处，等目标函数返回后再用。

### 6.3 同一线程

`setjmp` / `longjmp` 不用于跨线程跳转。一个线程的栈和寄存器上下文不能直接恢复到另一个线程。跨线程请用同步原语、消息队列或协程/线程调度器。

### 6.4 信号处理函数的限制

在信号处理函数中使用 `longjmp` 是高风险操作：

- C 标准对嵌套信号处理中的 `longjmp` 有未定义行为限制；
- `setjmp` 不一定保存信号屏蔽字；POSIX 提供 `sigsetjmp` / `siglongjmp` 来恢复信号掩码；
- 不同平台对 async-signal-safe（异步信号安全）函数的列表不同，必须查文档。

一个常见模式是：

```c
sigjmp_buf sig_env;

void handler(int sig) {
    siglongjmp(sig_env, sig);   // POSIX，恢复信号掩码
}

int main(void) {
    if (sigsetjmp(sig_env, 1) == 0) {
        signal(SIGINT, handler);
        // ...
    } else {
        // 从信号处理返回
    }
}
```

即便如此，也要尽量少在信号处理函数里做事。

### 6.5 C++ 兼容性

前面已经提到：`longjmp` 会绕过析构函数。除此之外，C++ 的异常、栈展开、`thread_local` 对象等语义也可能被破坏。在 C++ 中通常应使用异常、`std::expected`、错误码或协程，而不是 `longjmp`。

### 6.6 `setjmp` 的出现位置有约束

因为 `setjmp` 是宏，标准限制它只能出现在特定上下文中。推荐：

```c
if (setjmp(env) == 0) {
    // ...
} else {
    // ...
}
```

或：

```c
switch (setjmp(env)) {
    case 0: /* ... */ break;
    case 1: /* ... */ break;
}
```

不要写：

```c
int r = setjmp(env);   // 不推荐，可能不符合标准对上下文的要求
foo(setjmp(env));     // 不推荐
```

### 6.7 能做与不能做

| 能做                                         | 不能做 / 要避免            |
| :------------------------------------------- | :------------------------- |
| 同一线程内从深层函数跳回仍存活的 `setjmp` 点 | 跳回已经返回的函数         |
| 用于解析器、解释器、错误恢复                 | 跨线程跳转                 |
| 配合全局/静态错误状态                        | 依赖被跳过函数的局部变量   |
| 在明确清理资源的前提下使用                   | 在 C++ 中绕过析构函数      |
| 用 `volatile` 保护需要的局部变量             | 把 `volatile` 当成线程同步 |
| 用 `sigsetjmp` / `siglongjmp` 处理信号掩码   | 在信号处理里随意 `longjmp` |

---

## 七、从 `longjmp` 到协程：同样是切换上下文，差在哪？

### 7.1 先区分“有栈协程”和“无栈协程”

**协程（coroutine）** 是可以暂停和恢复的执行流。它和普通函数的区别是：普通函数只能“进去、返回”，协程可以“进去、暂停、回来、再进去”。

常见实现分两类：

- **有栈协程（stackful coroutine）**：每个协程有自己独立的栈。挂起时，整个调用栈原地保留；恢复时，换回那个栈继续执行。典型代表：Go 的 goroutine、Lua 协程、libco、Boost.Coroutine。
- **无栈协程（stackless coroutine）**：没有独立栈，通常由编译器把函数改写成状态机。只能在协程体的特定位置挂起，调用链需要 `async` / `await` 逐层传播。典型代表：C++20 协程、Rust `async`、JavaScript `async`、Python `async`。

### 7.2 栈的行为：丢弃 vs 保留

这是 `longjmp` 和协程最核心的区别。

```graphviz
digraph StackCompare {
    rankdir=LR;
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10];

    subgraph cluster_longjmp {
        label = "longjmp：回退并遗弃中间栈";
        style = dashed;
        color = "#94A3B8";
        LMain [label="main\nsetjmp 保存点", fillcolor="#DBEAFE", color="#3B82F6"];
        LF1 [label="f1", fillcolor="#FEE2E2", color="#EF4444"];
        LF2 [label="f2", fillcolor="#FEE2E2", color="#EF4444"];
        LF3 [label="f3\nlongjmp", fillcolor="#FEE2E2", color="#EF4444"];
        LMain -> LF1 -> LF2 -> LF3;
        LF3 -> LMain [style=dashed, color="#EF4444", label="sp/ra 直接恢复"];
    }

    subgraph cluster_coro {
        label = "有栈协程：切换并保留两个栈";
        style = dashed;
        color = "#94A3B8";
        C1 [label="协程 A 的栈\nA1 → A2 → A3\nyield 时完整保留", fillcolor="#DCFCE7", color="#22C55E"];
        C2 [label="协程 B 的栈\nB1 → B2\nresume 时继续", fillcolor="#FEF3C7", color="#F59E0B"];
        TCB [label="调度器 / TCB\n保存 sp、ra、s0-s11", fillcolor="#E0E7FF", color="#6366F1"];
        C1 -> TCB [label="yield：保存 A"];
        TCB -> C2 [label="resume：装入 B"];
        C2 -> TCB [label="yield：保存 B"];
        TCB -> C1 [label="resume：恢复 A"];
    }
}
```

### 7.3 RISC-V 上下文切换伪汇编

协程切换和任务切换的汇编结构通常是“先保存旧上下文，再恢复新上下文”：

```asm
# a0 = 旧上下文指针，a1 = 新上下文指针
__switch_to:
    # 1. 保存当前执行流
    sd  ra,   0(a0)
    sd  sp,   8(a0)
    sd  s0,  16(a0)
    sd  s1,  24(a0)
    # ... 保存 s2-s11 ...

    # 2. 恢复目标执行流
    ld  ra,   0(a1)
    ld  sp,   8(a1)
    ld  s0,  16(a1)
    ld  s1,  24(a1)
    # ... 恢复 s2-s11 ...

    ret        # 跳到目标执行流上次保存的 ra
```

看起来和 `longjmp` 很像，但关键区别是：

- `longjmp` 的 `sp` 是**回到当前栈的旧位置**；
- 协程切换的 `sp` 是**切换到另一个栈**；
- 协程切换是**双向、可重复**的：A 切到 B，B 还能切回 A；
- `longjmp` 是**单向**的：只能回到已经存在的 `setjmp` 点，不能“再下去继续”。

### 7.4 协程能完全替代 `longjmp` 吗？

不能简单地说“能”。更准确的说法是：

> **有栈协程在控制流能力上更强，可以模拟 `longjmp` 的“从深层回到上层”效果，但必须额外销毁/取消中间执行流并做资源清理。无栈协程通常不能从任意深层直接跳回上层。**

原因如下：

1. **有栈协程**挂起时保留中间栈。如果你想模拟 `longjmp` 的“丢弃中间栈”，不能只 `yield` 回上层，还要显式取消/销毁那个协程，否则中间状态一直挂着，可能泄漏资源。
2. **无栈协程**只能在 `await` / `co_await` 点挂起，调用链需要逐层传播。它无法像 `longjmp` 那样从任意深层函数直接跳回。
3. `longjmp` 的“不执行清理”是它的语义（也是危险之处）。协程通常需要配合取消机制、RAII、`defer`、错误传播来做清理。

| 维度             | `longjmp`        | 有栈协程                   | 无栈协程                  |
| :--------------- | :--------------- | :------------------------- | :------------------------ |
| 控制流方向       | 单向回退         | 双向切换                   | 双向，但只能在挂起点      |
| 中间栈           | 遗弃             | 保留                       | 通过状态机/帧保留必要状态 |
| 能否恢复深层继续 | 不能             | 能                         | 能，但需状态机支持        |
| 资源清理         | 不自动           | 需取消/销毁机制            | 需语言/框架机制           |
| 开销             | 很小             | 较大（独立栈、寄存器切换） | 很小（状态机）            |
| 典型用途         | 错误逃生、解析器 | 并发任务、用户态线程       | `async/await`、生成器     |

### 7.5 工程选型：什么时候用哪个？

```mermaid
flowchart TD
    Q["需要从深层调用返回上层？"] -->|否| N["普通 return / 错误码"]
    Q -->|是| Q2["需要保留中间栈，之后再恢复吗？"]
    Q2 -->|是| C["有栈协程 / 线程 / 状态机"]
    Q2 -->|否| Q3["目标 setjmp 函数仍存活？同线程？能接受跳过清理？"]
    Q3 -->|是| J["longjmp（或 goto cleanup）"]
    Q3 -->|否| E["重新设计：错误码逐层返回 / 异常 / 协程 + 取消"]

    style Q fill:#eff6ff,stroke:#2563eb
    style J fill:#fef3c7,stroke:#d97706
    style C fill:#dcfce7,stroke:#16a34a
    style E fill:#fee2e2,stroke:#dc2626
```

一个实用的经验法则是：

- **只需要单向错误逃生，且清理可控**：`longjmp` 或 `goto cleanup`。
- **需要暂停/恢复、多个执行流、保留栈**：协程或线程。
- **在 C++ 中**：优先异常、`std::expected`、协程，而不是 `longjmp`。
- **在解析器/解释器中**：`longjmp` 很常见，但要把资源所有权设计清楚。

---

## 八、上篇小结与检查清单

- `setjmp` 保存现场，`longjmp` 恢复现场；`setjmp` 会返回两次。
- `jmp_buf` 的内容是实现相关的，通常保存 `sp`、`ra`、被调用者保存寄存器等。
- `longjmp` 是**栈回退**，不是异常展开；它不执行清理。
- 包含 `setjmp` 的函数必须仍然存活。
- 被修改的非 `volatile` 局部变量在 `longjmp` 后可能失效。
- `jmp_buf` 不能跨线程，不能逃逸出目标函数生命周期。
- C++ 中慎用；信号处理中更慎用。
- 协程不是 `longjmp` 的简单超集：有栈协程能模拟跳转效果，但要额外取消/清理；无栈协程不能任意非局部跳转。

---

# 下篇：内核为什么不直接使用 `printf`

## 九、`printf` 不是“往屏幕写字”这么简单

### 9.1 宿主环境与独立环境

C 标准区分两种实现环境：

- **宿主环境（hosted）**：有操作系统、有完整 C 标准库。普通 Linux 用户态程序就属于这类。
- **独立环境（freestanding）**：没有操作系统或只有有限运行时。操作系统内核、裸机程序、引导加载器通常属于这类。

在独立环境中，标准只保证很少的头文件和函数可用。`printf` 属于依赖 I/O 的库设施，内核不能想当然地使用。

### 9.2 `printf` 的完整调用链

当你在用户态写：

```c
printf("value = %d\n", x);
```

实际发生的事情远不止“格式化一个字符串”：

```mermaid
flowchart LR
    App["应用程序<br/>printf(\"%d\", x)"] --> Libc["libc: vfprintf<br/>解析格式串 + 格式化"]
    Libc --> Stdout["stdout / FILE*<br/>用户态缓冲区"]
    Stdout --> Write["write(2) 系统调用"]
    Write --> VFS["内核 VFS / TTY 层"]
    VFS --> Driver["串口 / 控制台驱动"]
    Driver --> UART["UART 寄存器<br/>MMIO 或 PIO"]
```

这条链上的每一环，在内核里都可能不存在或不可用：

- `libc` 本身可能不存在；
- `stdout` 是用户态概念；
- `write` 是系统调用，而内核本身就是系统调用的提供者；
- 内核早期还没有 VFS、TTY、驱动模型；
- 中断上下文不能睡眠等待；
- 内存分配可能不可用。

### 9.3 内核里缺了什么？

| 用户态 `printf` 依赖   | 内核早期/中断上下文中的现实            |
| :--------------------- | :------------------------------------- |
| 完整 C 库              | 只有极小子集，甚至没有                 |
| `stdout` / `FILE` 缓冲 | 没有文件流抽象                         |
| `malloc`               | 可能还没初始化，或不能在原子上下文分配 |
| `write` 系统调用       | 内核自己就是服务端，不能递归调用       |
| 进程/线程上下文        | 可能在中断、异常、`panic` 中           |
| 浮点运算环境           | 可能未保存浮点寄存器，或不允许使用     |
| 文件系统、终端         | 可能尚未挂载                           |

因此，内核需要自己的打印设施。

---

## 十、内核打印真正需要什么？

### 10.1 一个典型的分层结构

以 Linux 的 `printk` 家族为例（不同版本实现细节不同，但结构思想相近）：

```graphviz
digraph KernelPrint {
    rankdir=TB;
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10];

    Caller [label="调用者\npr_info / pr_err / printk", fillcolor="#DBEAFE", color="#3B82F6"];
    Ring [label="日志缓冲区\nring buffer（固定大小，可覆盖旧日志）", fillcolor="#FEF3C7", color="#D97706"];
    Console [label="console 注册表\n串口 / VGA / framebuffer / netconsole", fillcolor="#DCFCE7", color="#22C55E"];
    Uart [label="UART 驱动\n轮询或中断", fillcolor="#E0E7FF", color="#6366F1"];
    Hw [label="UART 硬件\nTHR / RBR / LSR ...", fillcolor="#FCE7F3", color="#DB2777"];
    Debug [label="调试与观测通道\nKGDB / JTAG / ftrace / pstore", fillcolor="#F3E8FF", color="#9333EA"];

    Caller -> Ring [label="格式化并写入"];
    Ring -> Console [label="按日志级别路由"];
    Console -> Uart [label="输出驱动"];
    Uart -> Hw [label="读写寄存器"];
    Ring -> Debug [style=dashed, label="旁路读取 / 持久化"];
}
```

它至少包含四层：

1. **格式化层**：解析 `%d`、`%s`、`%x` 等，把可变参数变成字符序列。
2. **日志缓冲区**：保存最近的内核日志，供 `dmesg` 读取。
3. **控制台路由**：决定哪些日志输出到哪些设备。
4. **底层驱动**：真正写 UART、显存或网络。

### 10.2 日志级别与路由

内核日志通常带级别，例如 Linux 的 `KERN_EMERG`（0）到 `KERN_DEBUG`（7）。常见宏：

```c
pr_emerg("system is dead\n");
pr_alert("...\n");
pr_crit("...\n");
pr_err("...\n");
pr_warn("...\n");
pr_notice("...\n");
pr_info("...\n");
pr_debug("...\n");
```

级别的作用：

- 过滤：控制台只显示高于某个级别的日志；
- 路由：不同级别可以送到不同目的地；
- 诊断：`panic` 时提高级别，确保关键信息尽量输出。

`dmesg` 读的是日志缓冲区，不是“屏幕”。控制台是另一条输出路径。两者可以独立配置。

### 10.3 环形缓冲区：为什么不用 `malloc`

内核日志不能依赖动态内存分配，原因包括：

- 早期启动时堆还没准备好；
- 中断上下文不能睡眠等待分配；
- 内存紧张时日志不应该成为新的故障源；
- 日志是高频、可覆盖的，不需要无限增长。

环形缓冲区（ring buffer）是固定大小的数组，用头尾指针循环使用：

```text
+----+----+----+----+----+----+----+----+
|    | old|    |    |    |new |    |    |
+----+----+----+----+----+----+----+----+
       ^                   ^
      tail                head
```

写入时：

- `head` 前进；
- 如果 `head` 追上 `tail`，说明满了，覆盖最旧数据，`tail` 也前进；
- 读取者从 `tail` 追 `head`。

优点：

- 不需要分配；
- 内存上限固定；
- 天然保留“最近发生的事”；
- 适合崩溃后回看。

难点：

- 多核并发写需要同步；
- 中断上下文和普通上下文可能同时写；
- `panic` 时锁可能已经损坏；
- 读者和写者需要内存顺序（memory ordering）保证。

> [!NOTE] “无锁”不是“没有代价”
> 内核里常见 per-CPU 缓冲、原子操作、`trylock`、延迟打印等技巧。它们不是为了让代码“酷”，而是为了在不能睡眠、不能死锁的上下文里尽量保留输出能力。

### 10.4 UART 与 MMIO：真正写出去的那一步

**UART**（通用异步收发器）是常见的串口硬件。CPU 通过一组寄存器控制它。以 16550 兼容 UART 为例：

| 偏移   | 名称      | 作用                                 |
| :----- | :-------- | :----------------------------------- |
| `0x00` | THR / RBR | 发送保持寄存器 / 接收缓冲寄存器      |
| `0x01` | IER       | 中断使能                             |
| `0x02` | FCR / IIR | FIFO 控制 / 中断标识                 |
| `0x03` | LCR       | 线路控制（字长、停止位、校验、DLAB） |
| `0x05` | LSR       | 线路状态（发送空、数据就绪等）       |
| `0x07` | SCR       | 暂存寄存器                           |

在 RISC-V 的 QEMU `virt` 机器上，UART0 常见基址是 `0x10000000`；在 x86 上，COM1 常见 I/O 端口是 `0x3F8`。具体地址取决于平台。

一个最小的轮询输出：

```c
#include <stdint.h>

#define UART0_BASE 0x10000000UL
#define UART_THR   (*(volatile uint8_t *)(UART0_BASE + 0x00))
#define UART_LSR   (*(volatile uint8_t *)(UART0_BASE + 0x05))
#define UART_LSR_THRE 0x20

void uart_putc(char c) {
    while ((UART_LSR & UART_LSR_THRE) == 0) {
        /* 等待发送保持寄存器为空 */
    }
    UART_THR = (uint8_t)c;
}

void uart_puts(const char *s) {
    while (*s) uart_putc(*s++);
}
```

关键点：

- `volatile` 防止编译器把寄存器访问优化掉；
- `volatile` 不提供内存屏障（memory barrier），有顺序要求时还要 `fence` / `wmb()`；
- 轮询简单，但在某些平台上可能很慢；
- 中断驱动输出更复杂，但能减少忙等；
- `\n` 在串口终端上可能需要转换成 `\r\n`，取决于终端和驱动。

### 10.5 并发与上下文：为什么内核打印这么难

内核打印可能发生在：

- 普通进程上下文；
- 软中断；
- 硬中断；
- NMI（不可屏蔽中断）；
- 异常/`panic`；
- 多核同时执行。

这带来几个问题：

1. **不能睡眠**：中断上下文不能用会阻塞的锁。
2. **可能死锁**：CPU A 持有日志锁，CPU B 在中断中等待同一把锁，而 A 又在等 B 处理的中断。
3. **重入**：打印函数本身可能触发异常，异常又打印。
4. **多核交错**：两个 CPU 同时写，日志会乱序或撕裂。
5. **`panic` 时状态已坏**：原来的锁可能永远不会释放。

常见策略：

- 早期用极简轮询，不依赖锁和内存分配；
- 使用 per-CPU 缓冲区，减少竞争；
- 使用 `trylock`，拿不到锁就丢弃或延迟；
- 使用原子控制台（atomic console）；
- 把格式化与真正输出分离，延迟到安全上下文；
- `panic` 路径使用“尽力而为”的紧急输出。

---

## 十一、为什么不把普通输出和调试输出统一成一套？

这是一个很好的设计问题。表面上，既然底层都是“往串口写字节”，为什么不共用同一个函数？

在**极简教学 OS** 或**裸机小程序**里，完全可以先统一：一个 `uart_putc` 加一个 `kprintf` 就能跑。工程上不反对“先统一”，反对的是“永远不分层”。

### 11.1 可用时机不同：启动是渐进的

```mermaid
flowchart LR
    P["上电"] --> E["early console<br/>轮询 UART，无锁无堆"]
    E --> M["MMU / 堆 / 中断 / 驱动就绪"]
    M --> C["完整 console<br/>缓冲、锁、多设备"]
    C --> S["调度器 / 用户态"]
    S --> D["调试器接口<br/>KGDB / JTAG / ftrace"]
```

如果只有“完整版输出”，早期代码根本用不了；如果整套都退化成“轮询写寄存器”，后期又会失去多设备、分级、缓冲和并发能力。分层是按系统成熟度提供不同档次的设施。

### 11.2 失效隔离：调试通道必须比被调试系统更坚韧

排错通道的生命力，必须强于被排错的系统。

正常日志路径可能依赖锁、内存分配、驱动、文件系统。系统 `panic` 时，这些依赖可能已经损坏。如果急救输出和普通输出共用同一套复杂路径，系统一崩，连“遗言”都打不出来。

所以常见设计是：

- **底层保留极简兜底输出**：直接轮询 UART，不拿锁；
- **上层提供丰富日志**：分级、缓冲、多控制台；
- **崩溃路径**：尽量绕过可能损坏的机制，使用 `panic` 专用路径、`pstore`、`kdump` 等。

### 11.3 上下文与安全约束不同

- 普通输出可能在进程上下文，可以睡眠、分配内存。
- 调试输出可能在中断、异常、`panic`，不能睡眠。
- 用户态输出要经过权限检查和 TTY 抽象。
- 调试接口往往需要更高权限，发布版应关闭或裁剪。

### 11.4 消费者不同：人类日志、机器调试、控制接口

- **普通日志**：面向运维和用户，强调可读性、级别、稳定性。
- **调试打印**：面向开发者，信息密度高，可能改变时序。
- **调试接口**：不只是“输出”，还包括暂停、单步、读写寄存器/内存、断点。这是**控制与观测**，不是单向打印。

### 11.5 机制与策略分离

底层机制是“把字节写到某个设备”；上层策略是“哪些日志、什么级别、送到哪里、是否加时间戳、是否限流”。把机制和策略分开，才能在同一套 UART 上实现不同用途，而不是把所有需求揉成一个巨型函数。

---

## 十二、既然底层都是写串口，为什么还要“调试接口”？

### 12.1 先区分三个层次

```graphviz
digraph DebugTaxonomy {
    rankdir=LR;
    node [shape=box, style="rounded,filled", fontname="sans-serif", fontsize=11];
    edge [fontname="sans-serif", fontsize=10];

    D [label="调试与观测手段", fillcolor="#E0E7FF", color="#6366F1"];

    O [label="输出型\nprintk / dmesg / ftrace / perf", fillcolor="#DBEAFE", color="#3B82F6"];
    C [label="控制型\n断点 / 单步 / 读写寄存器", fillcolor="#FEF3C7", color="#D97706"];
    H [label="硬件接口\nJTAG / SWD / Debug UART", fillcolor="#FCE7F3", color="#DB2777"];
    S [label="软件协议\nGDB stub / KGDB / kprobes", fillcolor="#DCFCE7", color="#22C55E"];
    P [label="持久化\npstore / ramoops / kdump", fillcolor="#F3E8FF", color="#9333EA"];

    D -> O [label="看"];
    D -> C [label="停 / 改"];
    D -> H [label="物理通路"];
    D -> S [label="协议与工具"];
    D -> P [label="崩溃后回看"];
}
```

### 12.2 UART 只是运输层

UART 是一种**物理/链路层**的串行通信方式。它可以承载：

- 普通控制台文本；
- 内核日志；
- GDB 远程协议；
- 你自己的调试命令；
- 甚至一个 shell。

所以“都是写串口寄存器”只说明运输层相同，不说明上层语义相同。就像 HTTP、SSH 和视频流都可以跑在 TCP 上，但不能因此把它们合成一个协议。

### 12.3 JTAG / SWD 能做什么？

**JTAG**（Joint Test Action Group）和 **SWD**（Serial Wire Debug）是芯片级调试接口。它们通常连接到 CPU 的**调试模块**，可以：

- 暂停 CPU；
- 设置硬件断点；
- 单步执行；
- 读写通用寄存器、CSR、内存；
- 观察总线事务；
- 在某些平台上做指令 trace。

这和“往串口打印一行字”完全不同。打印只能看到程序愿意输出的信息；调试器可以**主动检查现场**。

在 RISC-V 上，调试模块通常遵循 RISC-V Debug Specification，通过 JTAG 或类似传输访问。OpenOCD 可以作为桥接器，GDB 再通过 OpenOCD 连接目标。

### 12.4 KGDB：在串口上跑 GDB 协议

**KGDB** 让 Linux 内核支持 GDB 远程调试。典型链路是：

```text
GDB  <--->  kgdboc（串口/网络）  <--->  内核调试桩
```

它通过同一个 UART 传输，但内容是 GDB Remote Serial Protocol，而不是普通日志。它可以暂停内核、查看变量、设置断点。

所以“调试接口”并不一定是另一根线。它可以是**同一根串口上的另一种协议**，也可以是独立的 JTAG 引脚。关键区别在**语义和权限**，不在物理介质。

### 12.5 发布版为什么要裁剪？

调试接口和调试日志通常带来：

- 额外代码体积；
- 性能开销；
- 信息泄露风险（内核地址、敏感数据）；
- 被攻击者利用的入口。

因此生产内核通常会关闭大部分调试选项，限制 `dmesg`，禁用 JTAG 或加锁，裁剪 `printk` 调试级别。

---

## 十三、如果你自己写操作系统：一个可落地的分层方案

### 13.1 第 0 层：早期 UART

目标：上电能输出，不依赖堆、锁、中断。

```c
void early_putc(char c) {
    while (!(UART_LSR & UART_LSR_THRE)) { }
    UART_THR = c;
}

void early_puts(const char *s) {
    while (*s) early_putc(*s++);
}
```

### 13.2 第 1 层：`kprintf`

目标：支持基本格式化，仍然不依赖复杂设施。

```c
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>

static int fmt_uint(char *out, unsigned long v, unsigned base, int upper) {
    const char *digits = upper ? "0123456789ABCDEF" : "0123456789abcdef";
    char tmp[32];
    int n = 0;
    do {
        tmp[n++] = digits[v % base];
        v /= base;
    } while (v);
    for (int i = 0; i < n; i++) out[i] = tmp[n - 1 - i];
    return n;
}

int kvsnprintf(char *out, size_t cap, const char *fmt, va_list ap) {
    size_t pos = 0;

#define PUT(ch) do { if (pos + 1 < cap) out[pos] = (ch); pos++; } while (0)

    for (; *fmt; fmt++) {
        if (*fmt != '%') { PUT(*fmt); continue; }
        fmt++;
        switch (*fmt) {
        case 'c':
            PUT((char)va_arg(ap, int));
            break;
        case 's': {
            const char *s = va_arg(ap, const char *);
            if (!s) s = "(null)";
            while (*s) PUT(*s++);
            break;
        }
        case 'd': {
            int v = va_arg(ap, int);
            if (v < 0) { PUT('-'); v = -(unsigned)v; }
            char b[32];
            int n = fmt_uint(b, (unsigned)v, 10, 0);
            for (int i = 0; i < n; i++) PUT(b[i]);
            break;
        }
        case 'u': {
            char b[32];
            int n = fmt_uint(b, va_arg(ap, unsigned), 10, 0);
            for (int i = 0; i < n; i++) PUT(b[i]);
            break;
        }
        case 'x': {
            char b[32];
            int n = fmt_uint(b, va_arg(ap, unsigned), 16, 0);
            for (int i = 0; i < n; i++) PUT(b[i]);
            break;
        }
        case 'p': {
            uintptr_t v = (uintptr_t)va_arg(ap, void *);
            PUT('0'); PUT('x');
            char b[32];
            int n = fmt_uint(b, v, 16, 0);
            for (int i = 0; i < n; i++) PUT(b[i]);
            break;
        }
        case '%':
            PUT('%');
            break;
        default:
            PUT('%');
            PUT(*fmt);
            break;
        }
    }
    if (cap) out[pos < cap ? pos : cap - 1] = '\0';
#undef PUT
    return (int)pos;
}

int kprintf(const char *fmt, ...) {
    char buf[256];
    va_list ap;
    va_start(ap, fmt);
    int n = kvsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    for (int i = 0; i < n && i < (int)sizeof buf - 1; i++) {
        early_putc(buf[i]);
    }
    return n;
}
```

这是一个教学实现，不是生产级 `printf`。它没有宽度、精度、浮点、长度修饰符，也没有并发保护。但它足以帮助你理解格式化层和输出层是如何分开的。

### 13.3 第 2 层：环形缓冲区 + 控制台

当你有了内存分配、锁和中断后，可以加入：

- 固定大小日志环形缓冲区；
- `dmesg` 风格的读取接口；
- 控制台注册机制；
- 日志级别；
- 多核同步。

一个简化的结构：

```c
struct klog {
    char buf[1 << 14];
    unsigned head;   // 生产者
    unsigned tail;   // 消费者
    spinlock_t lock; // 多生产者时需要
};
```

> [!NOTE] 单生产者与多生产者
> 如果只有一个 CPU 写日志，可以用简单的无锁 SPSC（单生产者单消费者）环形缓冲区。多核、中断、NMI 同时写时，需要更严格的同步，或者 per-CPU 缓冲区。

### 13.4 第 3 层：调试接口

当系统稳定后，再考虑：

- `KGDB` / GDB stub；
- JTAG / OpenOCD；
- `ftrace` 类似的函数跟踪；
- `pstore` / `ramoops` 保存崩溃日志；
- `kdump` 保存内核转储。

### 13.5 一个现实的分层原则

> **底层尽量简单，上层尽量丰富；急救路径不要依赖普通路径；物理介质可以复用，语义和权限必须分离。**

---

## 十四、全文总结

```mermaid
flowchart TB
    subgraph Control["控制流：longjmp 与协程"]
        J1["setjmp：保存 sp/ra/callee-saved"]
        J2["longjmp：恢复现场，栈回退"]
        J3["陷阱：volatile、生命周期、C++、信号"]
        J4["协程：保留栈，双向切换"]
        J1 --> J2 --> J3
        J2 -.->|"对比"| J4
    end

    subgraph IO["输出：内核打印与调试"]
        I1["printf 依赖 libc + stdout + 系统调用"]
        I2["内核：printk + ring buffer + console"]
        I3["UART/MMIO：真正写硬件"]
        I4["调试接口：JTAG/KGDB/观测 vs 控制"]
        I1 --> I2 --> I3
        I2 --> I4
    end

    Control --> Principle["共同原则<br/>状态保存要完整<br/>生命周期要明确<br/>失效路径要隔离"]
    IO --> Principle
```

### 14.1 上篇要点

- `setjmp` / `longjmp` 是 C 的非局部跳转机制。
- 它只恢复“回到调用点所需”的现场，不是完整 CPU 快照。
- 栈是回退，不是展开；没有清理回调。
- `volatile` 局部变量规则是必须理解的坑。
- 目标函数必须存活，不能跨线程，C++ 和信号处理中要特别小心。
- 协程在控制流能力上更强，但不是 `longjmp` 的语义超集。

### 14.2 下篇要点

- `printf` 依赖 libc、`stdout`、缓冲和系统调用，内核不能直接照搬。
- 内核打印需要格式化、环形缓冲区、控制台路由和底层驱动。
- 并发、中断、`panic` 和早期启动让内核打印比用户态 `printf` 难得多。
- 普通日志、紧急输出和调试接口之所以分层，是因为**可用时机、失效隔离、上下文、权限和消费者**都不同。
- UART 只是运输层；JTAG/KGDB 提供的是不同语义的调试能力。
- 在你自己的 OS 中，可以从极简 UART 开始，再逐步长成完整分层。

### 14.3 自测问题

1. 为什么 `longjmp` 之后，`setjmp` 会“第二次返回”？返回值由哪个寄存器传递？
2. `jmp_buf` 为什么不保存所有寄存器？ABI 中的 caller-saved / callee-saved 如何解释这一点？
3. 为什么一个非 `volatile` 局部变量在 `longjmp` 后可能变回旧值？
4. 有栈协程要模拟 `longjmp`，为什么还需要“取消/销毁”机制？
5. 用户态 `printf` 到最终串口输出，中间经过哪些层？
6. 为什么内核日志需要环形缓冲区，而不是 `malloc` 一个动态字符串？
7. 为什么 `panic` 路径不能随便拿普通日志锁？
8. JTAG 和“串口打印”在能力上有什么本质区别？

如果你能清楚地回答这些问题，说明你已经把“控制流的状态保存”和“内核输出的可靠性设计”这两条主线真正串起来了。
