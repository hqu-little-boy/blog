---
author: hqu-little-boy
pubDatetime: 2026-12-21T13:23:00Z
title: 从 llvm::zip、enumerate 到 C++ Ranges：读懂 MLIR 重写里的循环
featured: false
draft: false
tags:
  - LLVM
  - MLIR
  - C++
  - Triton
description: 用两组可编译实验追踪迭代器、引用、惰性求值和生命周期，对照 C++20/23/26 与 LLVM STLExtras，写出可验证的张量形状匹配逻辑。
---

把下面的 `zip_equal` 换成 C++23 的 `std::views::zip`，正常输入的测试很可能全部通过。

```cpp
for (auto [oldValue, newValue] : llvm::zip_equal(oldValues, newValues))
  mapping.map(oldValue, newValue);
```

直到某次转换把三个结果变成两个，你才发现第三个旧值没有映射。标准库的 `zip` 做对了它承诺的事：只走公共前缀。丢掉的是原代码里的一个前提：**这两列必须等长**。

本文从这两行出发，最后写一个 MLIR 张量形状检查器。沿途我们会反复问四个问题：循环在哪里停？解引用得到什么？什么时候执行计算？循环结束前谁必须还活着？这四个问题也适用于阅读 Triton 的编译器源码。

完整实验以 LLVM/MLIR 23.1 和 C++20 为基线；标了 C++23、C++26 的片段单独看。源码细节以本机 23.1.8 头文件为准，在线主线可能变化。文中的 MLIR 片段默认使用 `mlir` 命名空间，省略外围函数的地方会说明输入。

## 速查表：遍历、转换与消费 Range

Range 是一段可以遍历的元素序列。按需求跳转：**[遍历：顺序与配对](#range-traverse)** · **[转换：筛选、映射与分组](#range-adapt)** · **[消费：判断、查找、收集与修改](#range-consume)**。

从左列找需求，或用浏览器搜索完整函数名。标准库列默认 **C++20**，「23」「26」分别表示需要 C++23、C++26 的库支持。两列按用途对照，不保证能直接替换；「—」表示没有列出直接对应的通用接口。`r`、`a`、`b` 是范围，`p` 是返回真假的判断函数，`f` 是处理函数，`n` 是数量，`v` 是值，`out` 是写入位置，`c` 是可修改容器。

<a id="range-traverse"></a>

### ① 遍历 Range：按什么顺序访问数据？

| 我要做什么 | LLVM | C++ 标准库 | 关键区别或前提 |
|---|---|---|---|
| 同时取下标和元素 | `llvm::enumerate(r)` | `std::views::enumerate(r)`〔23〕 | 从 0 开始；下标类型不同 |
| 同步遍历多列 | `llvm::zip(a, b)` | `std::views::zip(a, b)`〔23〕 | 最短列结束就停 |
| 建立等长的一一映射 | `llvm::zip_equal(a, b)` | 先验证等长，再用 `std::views::zip(a, b)`〔23〕 | 断言不能替代输入检查 |
| 按第一列长度遍历 | `llvm::zip_first(a, b)` | 先验证其余列不短于首列，再用 `std::views::zip(a, b)`〔23〕 | 首列不得更长 |
| 保留所有列的尾项 | `llvm::zip_longest(a, b)` | — | 缺项用空的 `std::optional` 表示 |
| 同时给多列编号 | `llvm::enumerate(a, b)` | `std::views::enumerate(std::views::zip(a, b))`〔23〕 | LLVM 要求等长；标准组合截短且结果嵌套 |
| 倒着读，不改变原排列 | `llvm::reverse(r)` | `std::views::reverse(r)` | 不要误用原地反转算法 |
| 首尾串联多段 | `llvm::concat<T>(a, b)` | `std::views::concat(a, b)`〔26〕 | 先读完 a，再读 b |
| 包装起止位置 | `llvm::make_range(first, last)` | `std::ranges::subrange(first, last)` | 不复制元素；标准库允许不同类型的终点 |
| 生成左闭右开整数序列 | `llvm::seq(lo, hi)` | `std::views::iota(lo, hi)` | 不含 hi |
| 生成包含右端点的整数序列 | `llvm::seq_inclusive(lo, hi)` | `std::views::iota(lo, hi + 1)` | 标准写法须保证加一不溢出 |
| 重复同一个值 n 次 | — | `std::views::repeat(v, n)`〔23〕 | 省略 n 可生成无限序列 |
| 每隔 n 项取一个 | — | `std::views::stride(r, n)`〔23〕 | 从首项起，n 必须为正 |
| 枚举所有坐标组合 | — | `std::views::cartesian_product(a, b)`〔23〕 | 相当于嵌套循环，右列变化最快 |
| 遍历时删除当前链表节点 | `llvm::make_early_inc_range(r)` | — | 下一位置和结束边界必须仍有效 |

<a id="range-adapt"></a>

### ② 转换 Range：访问哪些数据，以什么形式访问？

| 我要做什么 | LLVM | C++ 标准库 | 结果或前提 |
|---|---|---|---|
| 按需转换每一项 | `llvm::map_range(r, f)` | `std::views::transform(r, f)` | 读取时计算，不缓存完整结果 |
| 只保留符合条件的项 | `llvm::make_filter_range(r, p)` | `std::views::filter(r, p)` | 不删除原元素 |
| 同步取多列并转换 | `llvm::map_range(llvm::zip(a, b), f)` | `std::views::zip_transform(f, a, b)`〔23〕 | 左侧 f 接收一组，右侧 f 分别接收各列元素 |
| 跳过前 n 项 | `llvm::drop_begin(r, n)` | `std::views::drop(r, n)` | LLVM 要求长度足够 |
| 跳过后 n 项 | `llvm::drop_end(r, n)` | `std::views::reverse(std::views::drop(std::views::reverse(r), n))` | 需要双向访问；LLVM 要求长度足够 |
| 取前 n 项 | `llvm::ArrayRef<T>::take_front(n)` | `std::views::take(r, n)` | 左侧为指定类型的成员函数 |
| 取后 n 项 | `llvm::ArrayRef<T>::take_back(n)` | `std::views::reverse(std::views::take(std::views::reverse(r), n))` | 标准组合需要双向访问 |
| 取连续满足条件的前缀 | `llvm::ArrayRef<T>::take_while(p)` | `std::views::take_while(r, p)` | 遇到首个反例就停 |
| 跳过连续满足条件的前缀 | `llvm::ArrayRef<T>::drop_while(p)` | `std::views::drop_while(r, p)` | 首个反例及之后的项全部保留 |
| 从位置 i 起取 n 项 | `llvm::ArrayRef<T>::slice(i, n)` | `std::views::take(std::views::drop(r, i), n)` | 左侧区间必须合法 |
| 每 n 项分一块 | — | `std::views::chunk(r, n)`〔23〕 | 保留不足 n 项的尾块 |
| 按相邻关系分组 | — | `std::views::chunk_by(r, p)`〔23〕 | 相邻两项不满足 p 时切段 |
| 取长度为 n 的滑动窗口 | — | `std::views::slide(r, n)`〔23〕 | 只保留完整窗口 |
| 取相邻两项 | `llvm::zip(r, llvm::drop_begin(r))` | `std::views::pairwise(r)`〔23〕 | 左侧先排除空范围 |
| 取相邻 N 项组成元组 | — | `std::views::adjacent<N>(r)`〔23〕 | N 在编译时确定 |
| 展平一层嵌套范围 | — | `std::views::join(r)` | 依次读取各内层范围 |
| 按分隔符切段 | — | `std::views::split(r, v)` | 返回各段，不包含分隔符 |
| 统一起点和终点的类型 | — | `std::views::common(r)` | 便于对接部分旧式迭代器算法 |

<a id="range-consume"></a>

### ③ 消费 Range：最终需要获得什么结果？

#### 判断与计数：要一个布尔值还是一个数量？

| 我要做什么 | LLVM | C++ 标准库 | 结果或前提 |
|---|---|---|---|
| 判断是否为空 | `llvm::ArrayRef<T>::empty()` 等容器成员 | `std::ranges::empty(r)` | LLVM 23 不要假定存在通用 `llvm::empty` |
| 取得长度 | `llvm::range_size(r)` | `std::ranges::size(r)` | 标准接口要求能高效取得长度 |
| 计算遍历距离 | `llvm::range_size(r)` | `std::ranges::distance(r)` | 可能遍历整个范围，单遍输入可能被消耗 |
| 是否恰好一项 | `llvm::hasSingleElement(r)` | `std::ranges::size(r) == 1` | 右侧适用于能直接取得长度的范围 |
| 是否全部满足 | `llvm::all_of(r, p)` | `std::ranges::all_of(r, p)` | 空范围为真 |
| 是否至少一项满足 | `llvm::any_of(r, p)` | `std::ranges::any_of(r, p)` | 空范围为假 |
| 是否没有一项满足 | `llvm::none_of(r, p)` | `std::ranges::none_of(r, p)` | 空范围为真 |
| 单个序列内部是否全相等 | `llvm::all_equal(r)` | `std::ranges::adjacent_find(r, std::ranges::not_equal_to{}) == std::ranges::end(r)` | 空序列和单项均为真；右侧假设 r 是左值 |
| 两个序列是否逐项相等 | `llvm::equal(a, b)` | `std::ranges::equal(a, b)` | 长度也要相等 |
| 是否包含指定值 | `llvm::is_contained(r, v)` | `std::ranges::contains(r, v)`〔23〕 | 只返回真假，不返回位置 |
| 指定值出现几次 | `llvm::count(r, v)` | `std::ranges::count(r, v)` | 统计所有相等项 |
| 有多少项满足条件 | `llvm::count_if(r, p)` | `std::ranges::count_if(r, p)` | 统计所有匹配项 |
| 是否已排序 | `llvm::is_sorted(r)` | `std::ranges::is_sorted(r)` | 不改动输入 |
| 从初值开始累积 | `llvm::accumulate(r, init, f)` | `std::ranges::fold_left(r, init, f)`〔23〕 | 从左向右合并为一个结果 |

#### 查找：要一个位置还是一段区间？

| 我要找什么 | LLVM | C++ 标准库 | 结果或前提 |
|---|---|---|---|
| 第一个等于 v 的元素 | `llvm::find(r, v)` | `std::ranges::find(r, v)` | 没找到时返回末尾位置 |
| 第一个满足条件的元素 | `llvm::find_if(r, p)` | `std::ranges::find_if(r, p)` | 解引用前先检查末尾 |
| 第一个不满足条件的元素 | `llvm::find_if_not(r, p)` | `std::ranges::find_if_not(r, p)` | 适合定位首个非法输入 |
| 第一对相邻重复项 | `llvm::adjacent_find(r)` | `std::ranges::adjacent_find(r)` | 返回这一对的前一项位置 |
| 最小元素的位置 | `llvm::min_element(r)` | `std::ranges::min_element(r)` | 空范围返回末尾 |
| 最大元素的位置 | `llvm::max_element(r)` | `std::ranges::max_element(r)` | 空范围返回末尾 |
| 首个不小于 v 的位置 | `llvm::lower_bound(r, v)` | `std::ranges::lower_bound(r, v)` | 按默认升序理解，输入须按比较条件分区 |
| 首个大于 v 的位置 | `llvm::upper_bound(r, v)` | `std::ranges::upper_bound(r, v)` | 与上一行配合定位所有等值项 |
| 已分区序列的真假分界 | `llvm::partition_point(r, p)` | `std::ranges::partition_point(r, p)` | 满足条件的项必须都在前面 |

#### 收集、写入与输出：要保存结果，还是直接处理？

| 我要做什么 | LLVM | C++ 标准库 | 结果或前提 |
|---|---|---|---|
| 收集为动态数组 | `llvm::to_vector(r)` | `std::ranges::to<std::vector>(r)`〔23〕 | 左侧得到 `llvm::SmallVector` |
| 指定目标元素类型 | `llvm::to_vector_of<T>(r)` | `std::ranges::to<std::vector<T>>(r)`〔23〕 | 收集时转换为 T |
| 映射后立即保存 | `llvm::map_to_vector(r, f)` | `std::ranges::to<std::vector>(std::views::transform(r, f))`〔23〕 | 结果可反复访问，无须重新映射 |
| 逐项执行动作 | `llvm::for_each(r, f)` | `std::ranges::for_each(r, f)` | 不收集每次调用的返回值 |
| 复制到指定位置 | `llvm::copy(r, out)` | `std::ranges::copy(r, out)` | 追加到容器可用 `std::back_inserter(c)` |
| 只复制满足条件的项 | `llvm::copy_if(r, out, p)` | `std::ranges::copy_if(r, out, p)` | 不删除原元素 |
| 转换后写到指定位置 | `llvm::transform(r, out, f)` | `std::ranges::transform(r, out, f)` | 立即执行，不是视图 |
| 追加一整个范围 | `llvm::append_range(c, r)` | `std::vector<T>::append_range(r)`〔23〕 | 标准库列以支持该成员的容器为例 |
| 追加多个独立值 | `llvm::append_values(c, x, y)` | 多次调用 `std::vector<T>::push_back` | 按参数顺序追加 |
| 自定义分隔符打印 | `llvm::interleave(r, os, sep)` | `std::views::join_with(r, sep)`〔23〕后再输出 | 右侧仅适合可拼接的嵌套范围，不负责格式化 |
| 逗号分隔打印 | `llvm::interleaveComma(r, os)` | — | `os` 是输出流，不会多出尾逗号 |

#### 修改原数据：哪些操作会改变排列或长度？

| 我要做什么 | LLVM | C++ 标准库 | 结果或前提 |
|---|---|---|---|
| 原地排序 | `llvm::sort(r)` | `std::ranges::sort(r)` | 不保证等价项的相对顺序 |
| 稳定排序 | `llvm::stable_sort(r)` | `std::ranges::stable_sort(r)` | 等价项保持原相对顺序 |
| 原地反转 | — | `std::ranges::reverse(r)` | 与只倒着读的 `llvm::reverse(r)` 不同 |
| 把满足条件的项移到前面 | `llvm::partition(r, p)` | `std::ranges::partition(r, p)` | 不保证组内顺序，返回类型不同 |
| 压缩相邻重复项 | `llvm::unique(r)` | `std::ranges::unique(r)` | 左侧返回新逻辑终点，右侧返回待擦除尾段 |
| 逻辑移除符合条件的项 | `llvm::remove_if(r, p)` | `std::ranges::remove_if(r, p)` | 和上一行一样，不会缩短容器 |
| 实际删除所有指定值 | `llvm::erase(c, v)` | `std::erase(c, v)` | 针对支持的容器，长度会变化 |
| 实际删除符合条件的项 | `llvm::erase_if(c, p)` | `std::erase_if(c, p)` | 谓词为真就删除，与过滤视图的保留条件相反 |

### 把三层串起来：如何保留原下标？

例如，给一组整数编号，只保留偶数，最后收集它们在原序列中的下标：

```cpp
llvm::SmallVector<int> values{3, 8, 5, 6};
auto rows = llvm::enumerate(values);               // 遍历：(0,3) (1,8) (2,5) (3,6)
auto evens = llvm::make_filter_range(rows, [](auto row) {
  return row.value() % 2 == 0;
});                                                // 转换：保留 (1,8) (3,6)
auto indices = llvm::map_range(evens, [](auto row) {
  return row.index();
});                                                // 转换：只取下标 1、3
auto result = llvm::to_vector(indices);            // 消费：保存为 [1, 3]
```

这里要**先编号，再过滤**。如果先过滤得到 `8, 6`，再用 `enumerate` 编号，拿到的就是过滤后的下标 `0, 1`，而不是原下标 `1, 3`。

## 1. 先把一行循环拆开

STL 是 C++ 标准模板库的常用简称。传统算法通常接收两个**迭代器**，即可以移动、可以用 `*` 访问当前位置的对象。`begin` 指向第一项，`end` 表示最后一项之后的边界，不能对它解引用。两者相等就没有元素可读。

```cpp
std::vector<int> xs{1, 2, 3};
auto positive = [](int x) { return x > 0; };
bool a = std::all_of(xs.begin(), xs.end(), positive);
bool b = llvm::all_of(xs, positive);
bool c = std::ranges::all_of(xs, positive); // C++20
```

`[]` 引出一个匿名函数（lambda），空方括号表示不捕获外部变量。这里它回答一个是非问题，称为**谓词**。三行都得到 `true`。后两行直接传入一段能取得起点和终点的序列，这就是 **range（范围）**。范围可以是容器，也可以只是两个位置：

```cpp
auto tail = llvm::make_range(xs.begin() + 1, xs.end());
std::ranges::subrange same(xs.begin() + 1, xs.end());
// 两者都读到 2、3，都不保存这两个整数的副本。
```

读 `for (auto &&x : r)` 时，可以先在脑中展开为：

```cpp
auto &&range = r;
auto it = range.begin();
auto last = range.end();
for (; it != last; ++it) {
  auto &&x = *it;
  // 循环体
}
```

这是对有成员函数的范围的简化。`auto &&` 在这里能接住左值引用，也能接住临时结果。`last` 甚至不必和 `it` 同类型，只要能判断到没到终点；这种终点对象叫 **sentinel（哨兵）**。后面读 LLVM 实现时，可以把注意力分别放到 `!=`、`*` 和 `++` 上。

### 标准库里没有一个统称所有功能的 `std::range`

- `std::ranges` 是命名空间。`std::ranges::find`、`sort` 等算法在调用时就执行。
- `std::ranges::range<R>` 是 **concept（概念）**，即编译期检查模板参数能力的条件。核心要求是对 `R` 的左值能合法调用 `std::ranges::begin` 和 `end`。
- `std::views` 是 `std::ranges::views` 的别名。里面的适配器把一个范围变成另一种遍历方式。**视图（view）** 是满足特定移动、构造等要求的范围，不等于“永远不拥有数据”。

```cpp
template<std::ranges::input_range R>
void printRange(R &&r) {
  for (auto &&x : r)
    std::cout << x << '\n';
}
```

这里选 `input_range` 是因为要读元素；能不能用 `<<` 输出还要看元素类型。LLVM 里常见的 `SmallVector<T>` 是自带一小段内联存储的动态数组，小规模时可以不申请堆内存。`ArrayRef<T>` 则只借用一段连续内存，像只读的指针加长度；需要写元素时看 `MutableArrayRef<T>`。标准库中近似对应 `std::span<const T>` 和 `std::span<T>`。

```mermaid
flowchart TD
  S["数据源：1 2 3 4 5 6"] --> F["filter：只让偶数通过"]
  F --> M["transform：按需平方"]
  M --> A["find：找到 16 即停止"]
  M --> B["to_vector：保存 4 16 36"]
```

图中两条出口是两次可选的消费方式。选择左边时，完全没有必要先算出 36。

## 2. 实验一：同一个 `auto`，为什么有时能改原数组？

把下面完整保存为 `ranges.cpp`。先猜 `a` 最后是多少，再看输出。

```cpp
#include "llvm/ADT/STLExtras.h"
#include "llvm/ADT/SmallVector.h"
#include "llvm/ADT/SmallVectorExtras.h"
#include "llvm/Support/raw_ostream.h"
#include <algorithm>
#include <ranges>
#include <type_traits>
#include <vector>

int main() {
  llvm::SmallVector<int> a{1, 2, 3}, b{10, 20, 30, 40};
  for (auto x : a) x *= 100;
  for (auto [i, x] : llvm::enumerate(a)) {
    static_assert(std::is_same_v<decltype(x), int &>);
    llvm::outs() << i << ':' << x << ' ';
    x *= 2;
  }
  llvm::outs() << '\n';
  for (auto [x, y] : llvm::zip(a, b)) x += y;
  llvm::interleaveComma(a, llvm::outs());
  llvm::outs() << '\n';
  for (auto [x, y] : llvm::zip_longest(a, b))
    llvm::outs() << x.value_or(-1) << ':' << y.value_or(-1) << ' ';
  llvm::outs() << '\n';

  std::vector<int> xs{1, 2, 3, 4, 5, 6};
  auto even = [](int x) { return x % 2 == 0; };
  auto square = [](int x) { return x * x; };
  auto selected = llvm::make_filter_range(xs, even);
  auto saved = llvm::map_to_vector(selected, square);
  auto view = xs | std::views::filter(even) | std::views::transform(square);
  llvm::outs() << std::ranges::equal(saved, view) << ": ";
  llvm::interleaveComma(saved, llvm::outs());
  llvm::outs() << '\n';

  llvm::SmallVector<int> equal{7, 7, 7, 7};
  int calls = 0;
  auto keys = llvm::map_range(equal, [&](int x) { ++calls; return x; });
  llvm::outs() << "before=" << calls << '\n';
  bool ok = llvm::all_equal(keys);
  llvm::outs() << "equal=" << ok << " calls=" << calls << '\n';
}
```

在装有 LLVM 开发包的环境中运行（Bash）：

```bash
LLVM=llvm-config-23
clang++-23 $($LLVM --cxxflags) -std=c++20 ranges.cpp -o ranges \
  $($LLVM --ldflags --libs support --system-libs)
./ranges
```

`llvm-config` 给出头文件目录、库路径和链接参数。把 `-std=c++20` 放在 `--cxxflags` 后面，让本次实验选择的标准生效。`llvm::outs()` 是 LLVM 的标准输出流。忽略行尾空格：

```text
0:1 1:2 2:3
12, 24, 36
12:10 24:20 36:30 -1:40
1: 4, 16, 36
before=0
equal=1 calls=6
```

### 2.1 追踪 `operator*`，别只看循环变量前有没有 `&`

普通循环的 `auto x = *it` 从 `int &` 复制一个整数，所以第一行没有变成 `100 200 300`。第二个循环用的是 C++17 **结构化绑定**：`auto [i, x]` 先接住一个可拆解的对象，再给它的各部分命名。用标准元组模拟其中一轮：

```cpp
int n = 1;
std::tuple<std::size_t, int &> row{0, n};
auto [i, x] = row;
x = 9; // n 现在也是 9
```

复制含引用的元组，不会把其中的引用变成整数副本。实验里的 `static_assert` 直接在编译期检查绑定类型。用 `decltype(x)` 而非 `decltype((x))`，后者只因具名表达式是左值就可能给出引用，不能证明元组里存了引用。

`enumerate` 给出从零开始的下标，LLVM 单列形式也可写 `for (auto e : llvm::enumerate(a))`，用 `e.index()` 和 `e.value()`。`zip` 则把同一位置上的元素放到一起。实验里先把 `a` 翻倍再相加，所以 `2 + 10 = 12`。三个输入也一样：

```cpp
llvm::SmallVector<int> x{1,2,3}, y{10,20,30}, z{100,200,300};
for (auto [u, v, w] : llvm::zip(x, y, z))
  llvm::outs() << u + v + w << '\n'; // 111、222、333
```

### 2.2 四种 zip，四份终止约定

设 `A = [1,2,3]`，`B = [10,20,30,40,50]`。竖线表示同一轮取出的两个元素，虚线表示左列已没有值。

```graphviz
digraph zip {
  graph [ranksep=0.35, nodesep=0.14];
  node [shape=box];
  {rank=same; a1[label="1"]; a2[label="2"]; a3[label="3"]; a4[label="empty",style=dashed]; a5[label="empty",style=dashed];}
  {rank=same; b1[label="10"]; b2[label="20"]; b3[label="30"]; b4[label="40"]; b5[label="50"];}
  a1 -> a2 -> a3 -> a4 -> a5 [style=invis];
  b1 -> b2 -> b3 -> b4 -> b5 [style=invis];
  edge [dir=none]; a1 -> b1; a2 -> b2; a3 -> b3;
  edge [style=dashed]; a4 -> b4; a5 -> b5;
}
```

| 调用 | 本例 | 什么时候用 |
|---|---|---|
| `llvm::zip(A,B)` 或 C++23 `std::views::zip(A,B)` | 三轮，忽略 40、50 | 只需公共前缀 |
| `llvm::zip_equal(A,B)` | 违反前提 | 所有列等长，如每个结果正好一个替代值 |
| `llvm::zip_first(A,B)` | 三轮，反过来调用不合法 | 第一列决定工作量，其余列至少一样长 |
| `llvm::zip_longest(A,B)` | 五轮，最后两轮左侧为空 | 比较两个版本，连缺项也要报告 |

`zip_longest` 的每一格用 `std::optional` 表示“可能没有值”。`value_or(-1)` 只是在输出时选择默认值；如果数据里本就允许 `-1`，应检查 `has_value()` 来区分。不要把这里的可选值当成写回原数组的引用。

在 `STLExtras.h` 中搜索 `zip_equal`，会看到长度断言之后构造的是以 `detail::zip_first` 为迭代策略的对象。也就是说，**等长检查与每轮终止判断是两件事**。定义 `NDEBUG` 后，`assert` 不再保护调用点。第一列短可能漏项，第一列长可能越过别列末尾。外部输入不满足要求时，应在产生任何部分映射之前退出：

```cpp
// oldValues 和 newValues 是两组 MLIR Value，mapping 是 IRMapping。
if (oldValues.size() != newValues.size())
  return failure();
for (auto [from, to] : llvm::zip_equal(oldValues, newValues))
  mapping.map(from, to);
```

`IRMapping` 记录克隆或转换中旧对象到新对象的对应关系，`map` 本身不会改写所有使用点。若操作的验证器（Verifier，检查中间表示是否合法的代码）已经证明了这里的等长关系，才可省略重复检查。允许一变多的转换则需要保留分组边界，不能强行按位置配对。

### 2.3 多列 enumerate 与嵌套 zip

```cpp
// x、y 等长；较新 LLVM 可直接展开三项。
for (auto [i, u, v] : llvm::enumerate(x, y))
  llvm::outs() << i << ": " << u + v << '\n';

// 长度可不同，先 zip，再给每一对编号。
for (auto [i, row] : llvm::enumerate(llvm::zip(x, y))) {
  auto [u, v] = row;
  llvm::outs() << i << ": " << u + v << '\n';
}
```

两段对当前输入都输出 `0: 11`、`1: 22`、`2: 33`。把 `y` 缩短一项，第一段违反等长前提，第二段只输出前两行。C++23 的 `std::views::zip(x, y) | std::views::enumerate` 对应第二段。标准枚举下标是底层范围的差值类型 `range_difference_t`，通常有符号；LLVM 用 `size_t`。写 `i - 1` 前先处理 `i == 0`。

## 3. 进入 MLIR：改了 Value，为何操作数没变？

MLIR 是表示多层次程序的编译器基础设施。**IR** 即中间表示；其中一条 **Operation**（操作）读取若干 **Operand**（操作数），可以产生若干结果。**SSA** 即静态单赋值，每个值有唯一的定义来源，可以被使用多次。`Value` 是指向这种值的轻量句柄，来源可以是操作结果，也可以是基本块参数。

```mlir
%r = arith.select %cond, %a, %b : tensor<4x8xi1>, tensor<4x8xf32>
```

`select` 按条件选择 `%a` 或 `%b`。`tensor<4x8xi1>` 表示 4 行 8 列、元素为 1 位整数的张量，`f32` 表示 32 位浮点。令 `Operation *op` 指向这条操作：

```cpp
for (auto [i, v] : llvm::enumerate(op->getOperands()))
  llvm::outs() << i << " -> " << v.getType() << '\n';
```

```text
0 -> tensor<4x8xi1>
1 -> tensor<4x8xf32>
2 -> tensor<4x8xf32>
```

把“操作数”再拆细一层：`OpOperand` 是操作内部的一个使用槽位，`Value` 是槽位当前指向的对象的句柄。两个槽位甚至可以指向同一个值。

```mermaid
flowchart LR
  S["select 的槽位 1：OpOperand"] --> A["%a"]
  V["复制出来的 Value v"] -."赋值前".-> A
  V -->|"v = newValue 后"| N["%new"]
```

| 输入 | 访问到的内容 | 赋值效果 |
|---|---|---|
| 可变 `SmallVector<int>` | `int &` | 能改数组中的数 |
| `const SmallVector<int>`、`ArrayRef<int>` | `const int &` | 不能借它写元素 |
| `SmallVector<Value>` 的元素引用 | `Value &` | 换掉数组里的句柄 |
| `op->getOperands()` | 按值读取 `Value` | 改局部句柄，不改槽位 |
| `op->getOpOperands()` | `OpOperand &` | 调用 `set` 会改使用关系 |

**RewritePattern** 是先匹配条件、再改写 IR 的规则。`PatternRewriter` 是向重写框架报告变更的接口。假设已经验证新值类型合适、在使用点可用且确实要修改根操作，改一个位置可以写：

```cpp
rewriter.modifyOpInPlace(op, [&] { op->setOperand(index, newValue); });
```

若要改掉这条操作内所有使用 `oldValue` 的位置：

```cpp
rewriter.modifyOpInPlace(op, [&] {
  for (OpOperand &slot : op->getOpOperands())
    if (slot.get() == oldValue)
      slot.set(newValue);
});
```

`[&]` 表示按引用捕获用到的外部变量。应先完成匹配，避免改完一半才返回 `failure()`，也不要在没有变化时反复报告成功。若还要比较修改前后的输入，先把旧列表复制出来：

```cpp
auto oldOperands = llvm::to_vector(op->getOperands());
rewriter.modifyOpInPlace(op, [&] { op->setOperands(newOperands); });
```

快照拥有的是**句柄数组**。如果随后删除了定义 `%a` 的操作，快照不会替你保住 `%a`。这和复制一组文件路径不会备份文件内容是同一个道理。

## 4. 从 `map_range` 读到 `all_equal`：四个元素为什么调用六次？

### 4.1 映射、过滤、实体化各做了什么

对 `1 2 3 4 5 6` 选偶数再平方，手写循环如下：

```cpp
std::vector<int> result;
for (int x : xs) {
  if (x % 2 != 0) continue;
  result.push_back(x * x);
}
```

**过滤**决定哪些元素留下，**映射**决定每个留下的元素变成什么。把计算推迟到取元素时称为**惰性求值**；真正把序列存到一个容器里称为**实体化**。对照实验一里的 `even`、`square`：

```cpp
auto filtered = llvm::make_filter_range(xs, even);
auto squares = llvm::map_range(filtered, square);
auto saved = llvm::to_vector(squares);
// 对本例，也可以直接 llvm::map_to_vector(filtered, square)。
```

```cpp
// C++20：管道符把左边的范围传给右边的适配器。
auto squares = xs | std::views::filter(even) | std::views::transform(square);
// C++23：把所有结果收集进 std::vector<int>。
auto saved = squares | std::ranges::to<std::vector>();
```

两者都保存 `4, 16, 36`。只想边看边处理，就停在 `squares`。若已有目标容器，使用算法而非视图：

```cpp
std::vector<int> dst{0};
std::ranges::transform(filtered, std::back_inserter(dst), square);
// 对满足标准约束的 filtered：dst 现在是 0, 4, 16, 36。
// LLVM 写法：llvm::transform(filtered, std::back_inserter(dst), square);
```

`back_inserter` 是输出迭代器，每次写入都会调用 `push_back`。空容器的 `begin()` 没有可写的元素，`reserve()` 也只增加容量，不会增加长度。只想执行打印一类动作而不收集返回值，可选 `llvm::for_each(xs, fn)` 或 `std::ranges::for_each`。

| 意图 | LLVM | 标准库 |
|---|---|---|
| 按需转换 | `map_range` | C++20 `views::transform` |
| 按需选择 | `make_filter_range` | C++20 `views::filter` |
| 立即写到指定位置 | `transform` | C++20 `ranges::transform` |
| 收集，推导元素类型 | `to_vector` | C++23 `ranges::to<std::vector>` |
| 收集并指定元素类型 | `to_vector_of<int64_t>` | C++23 `ranges::to<std::vector<int64_t>>` |
| 转换并保存 | `map_to_vector` | C++23 `views::transform` 后接 `ranges::to` |

### 4.2 沿着头文件走一遍

找源码不必猜安装位置。下面几个文件都在 LLVM 开发包里：

```bash
inc=$(llvm-config-23 --includedir)
grep -nE 'map_range\(|mapped_iterator|make_filter_range|bool all_equal\(' "$inc/llvm/ADT/STLExtras.h"
grep -nE 'map_to_vector|to_vector_of' "$inc/llvm/ADT/SmallVector"*.h
```

`STLExtras.h` 中 `map_range` 的关键返回语句是：

```cpp
return make_range(map_iterator(adl_begin(C), F), map_iterator(adl_end(C), F));
```

从内向外读。`adl_begin/end` 取得边界，ADL 指按参数关联的命名空间查找函数，允许自定义类型提供自由函数形式的 `begin/end`。`map_iterator` 把原迭代器和函数配在一起；`make_range` 再把两端装进 `iterator_range`。忽略类型推导细节，映射迭代器的核心像这样：

```cpp
template<class I, class F> struct Mapped {
  I current;
  F fn;
  decltype(auto) operator*() { return fn(*current); }
  Mapped &operator++() { ++current; return *this; }
};
```

`decltype(auto)` 让返回类型跟随表达式，包括可能的引用。`++` 只移动，`*` 才调用 `fn`。两次读同一位置可能计算两次。过滤则不同：为了让起点就落在偶数 2 上，LLVM 构造过滤起始迭代器时就可能检查 1、2；以后递增时还得跳过 3。不能把“惰性”理解成“创建对象时所有回调都一定没运行”。

标准 `transform_view` 的典型结构是视图保存底层视图和函数，迭代器保存当前位置并通过父视图调用函数。这也解释了为什么只留下迭代器、有时连原数组都还在，却仍会出错：父视图已经销毁。

### 4.3 `all_equal` 的实现不是固定拿第一项比较

LLVM 23.1.8 中的主体如下：

```cpp
auto Begin = adl_begin(Range);
auto End = adl_end(Range);
return Begin == End || std::equal(std::next(Begin), End, Begin);
```

`||` 会短路：左边为真就不计算右边，空序列因此不会执行 `next`。三参数 `std::equal(first1, last1, first2)` 按第一段的长度，同步比较第二段。这里第一段从下标 1 开始，第二段从 0 开始。

| 轮次 | 左侧读 | 右侧读 | 映射累计次数（实验一） |
|---|---|---|---:|
| 1 | `keys[1]` | `keys[0]` | 2 |
| 2 | `keys[2]` | `keys[1]` | 4 |
| 3 | `keys[3]` | `keys[2]` | 6 |

表中下标是位置记号，不要求所有范围支持 `[]`。相等具有传递性，所以相邻全等和全都等于第一项给出相同判断；计算代价却不一定相同。这里需要两个位置能独立前进，不应直接套到只能读一遍的输入流上。六次是这组实现的观测结果，不是 API 保证的回调次数。

把实验的 `equal` 改成 `{7,8,7,7}`，第一对就能发现差异。再试空数组和单元素数组：都没有不相等的相邻对，结果都是真。若业务要求“至少有一个”，必须单独检查。

### 4.4 怎么决定要不要保存？

假设有一万个输入，第二个就不是张量。`isTensor` 接收类型，`getType` 从值取类型：

```cpp
auto getType = [](Value v) { return v.getType(); };
auto isTensor = [](Type t) { return isa<RankedTensorType>(t); };
// 三选一
auto types = llvm::map_to_vector(operands, getType);
bool a = llvm::all_of(types, isTensor);
bool b = llvm::all_of(llvm::map_range(operands, getType), isTensor);
bool c = llvm::all_of(operands, [&](Value v) { return isTensor(v.getType()); });
```

按顺序检查、遇到反例即停时，A 已经取了一万次类型，B、C 只取两次。三者都只需判断两次。A 多存一万个句柄，B、C 只需固定数量的遍历状态。若之后多次重复使用代价很高的分析结果，结论会倒过来：保存一次可以避免重算。实验里用计数器观察调用，生产代码的判断和映射不要依赖调用顺序或次数。

## 5. `find`、`all_of` 与投影：根据需要的答案选算法

对 `xs = {2,4,6,7}`，令 `even` 判断偶数。以下同名的标准算法位于 `std::ranges`，从 C++20 起提供。

| LLVM 调用 | 本例结果 | 停止条件 | 空输入 |
|---|---|---|---|
| `all_of(xs, even)` | false | 发现 7 这个反例 | true |
| `any_of(xs, even)` | true | 发现 2 这个例子 | false |
| `none_of(xs, even)` | false | 发现 2 这个例子 | true |
| `find(xs, 6)` | 指向 6 | 首次相等 | end |
| `find_if(xs, even)` | 指向 2 | 首次为真 | end |
| `find_if_not(xs, even)` | 指向 7 | 首次为假 | end |
| `count(xs, 6)` | 1 | 统计到末尾 | 0 |
| `count_if(xs, even)` | 3 | 统计到末尾 | 0 |

`none_of` 就是 `!any_of`。`all_of` 问有没有反例，因此空输入自然通过。部分旧代码中的 `llvm::empty(r)` 在本机 LLVM 23 的 `STLExtras.h` 已不可用；这里用 `r.empty()` 或满足约束时用 `std::ranges::empty(r)` 判断是否为空，`llvm::hasSingleElement(r)` 则要求恰好一个。`llvm::equal(a,b)` 比较两段长度和对应元素，不同于判断一段内部全等的 `all_equal`。只要成员关系就用 `llvm::is_contained(xs, 6)`，标准库近似对应 C++23 `std::ranges::contains`。

### 5.1 查找 Triton 广播的生产者

广播（broadcast）把可扩展的维度复制到目标形状，例如把 `1×8` 的一行扩成 `4×8`。生产某个值的操作叫它的定义操作。下面假定已引入 Triton 方言的操作定义；方言是 MLIR 中一组相关操作和类型的集合。

```cpp
auto operands = op->getOperands();
auto fromBroadcast = [](Value v) {
  return v.getDefiningOp<triton::BroadcastOp>() != nullptr;
};
auto it = llvm::find_if(operands, fromBroadcast);
if (it == operands.end()) return failure();
auto broadcast = (*it).getDefiningOp<triton::BroadcastOp>();
Value src = broadcast.getSrc();
```

`getDefiningOp<T>()` 在定义不是 `T` 或值来自块参数时返回空操作句柄。`find_if` 返回位置，要先排除 `end()` 再解引用。若只关心有没有，用 `any_of`；要统计至少两个输入位置来自广播，可比较 `count_if(...) >= 2`。注意 `%x` 被读两次算两个位置，不代表有两条不同的生产指令。

如果真正想要的是第一个广播本身，普通循环可以避免重复查询：

```cpp
triton::BroadcastOp first;
for (Value v : operands) {
  first = v.getDefiningOp<triton::BroadcastOp>();
  if (first) break;
}
if (!first) return failure();
```

### 5.2 标准算法的额外参数：Projection

**投影**是在比较或判断之前，从当前元素提取一个属性。假设编译器要按占用字节数给缓冲区排序：

```cpp
struct Buffer { int id; int64_t size, offset; };
std::vector<Buffer> buffers{{0,1024,0}, {1,4096,1024}, {2,2048,5120}};
std::ranges::sort(buffers, std::ranges::greater{}, &Buffer::size);
auto it = std::ranges::find(buffers, 1, &Buffer::id);
bool fits = std::ranges::all_of(buffers,
    [](int64_t bytes) { return bytes <= 4096; }, &Buffer::size);
```

`&Buffer::size` 是成员指针，不是某个实例的地址。算法通过类似 `std::invoke(proj, b)` 的调用取得 `b.size`。比较器 `greater{}` 让较大值在前，排序后 ID 顺序是 `1,2,0`。`find` 比较 ID，返回的却是完整 `Buffer` 的位置，所以 `it->offset` 仍能读到 1024。`fits` 为真。

```cpp
// 等价的 LLVM 排序条件
llvm::sort(buffers, [](const Buffer &a, const Buffer &b) {
  return a.size > b.size;
});
```

排序会移动整条记录。若改成先映射出 `size` 的可写引用，再对这些引用排序，就可能只交换大小字段，把 ID 与大小的联系弄错。**投影决定按什么比较，不改变算法处理的对象。** 排序也不会自动缓存投影，昂贵的键可以先算好。

对 `llvm::SmallVector<Value> operands`，同样可以把 `&Value::getType` 当成员函数指针传入：

```cpp
bool valid = std::ranges::all_of(operands,
    [](Type type) { return isa<RankedTensorType>(type); }, &Value::getType);
```

这里 `isa<T>` 只判断类型，`cast<T>` 要求调用者已证明类型正确，`dyn_cast<T>` 则尝试转换，失败给出空结果。下一节用这三种写法区分检查与取值。

## 6. 实验二：为 Broadcast 重写编写形状匹配器

先限定问题：**忽略非有秩张量，剩下的至少有一个，并且形状描述完全相同**。秩（rank）是维度个数。`tensor<4x8xf32>` 的秩是 2，形状是 `[4,8]`，元素类型是 `f32`。`tensor<?x8xf32>` 也有秩，只是第一维运行时才知道。`tensor<*xf32>` 连秩也未知。

```mermaid
flowchart TD
  I["操作数：i1、4×8xf32、4×8xf16"] --> F["筛选 RankedTensorType"]
  F --> Q{"还剩元素吗？"}
  Q -->|否| X["匹配失败"]
  Q -->|是| M["只取形状：4×8、4×8"]
  M --> E{"相邻形状相等吗？"}
  E -->|否| X
  E -->|是| Y["通过这项检查"]
```

### 6.1 先写一遍不依赖范围适配器的逻辑

```cpp
LogicalResult check(ValueRange inputs) {
  std::optional<llvm::ArrayRef<int64_t>> reference;
  for (Value v : inputs) {
    auto ty = dyn_cast<RankedTensorType>(v.getType());
    if (!ty) continue;
    if (!reference) {
      reference = ty.getShape();
      continue;
    }
    if (*reference != ty.getShape()) return failure();
  }
  return success(reference.has_value());
}
```

`LogicalResult` 表示成功或失败，`success(bool)` 按条件构造结果。`ValueRange` 是一段值的只读访问接口。`getShape()` 借用类型存储中的维度数组。为什么用 `optional` 而不是 `reference.empty()`？因为零秩张量 `tensor<f32>` 的形状就是空数组。**已看到空形状**与**还没看到张量**是两个状态。

如果已把有秩张量筛进 `tensorOperands`，也可以把首项单独拿出来：

```cpp
if (tensorOperands.empty()) return failure();
auto shapeOf = [](Value v) {
  return cast<RankedTensorType>(v.getType()).getShape();
};
auto ref = shapeOf(tensorOperands.front());
for (Value v : llvm::drop_begin(tensorOperands))
  if (shapeOf(v) != ref) return failure();
return success();
```

`drop_begin` 默认跳过一项。对 `{10,20,30,40,50}`，`drop_begin(r,2)` 得到 `30,40,50`，`drop_end(r,2)` 得到 `10,20,30`，原容器都不变。前者从起点前进，后者从终点后退，需要能向后走。LLVM 这两种写法都要先保证长度够；标准 `views::drop(2)` 对不足两项的有限序列返回空范围。对双向范围可用 `reverse | drop(2) | reverse` 去尾。

### 6.2 不用解析器，直接构造真实的 MLIR Value

保存以下完整程序为 `shapes.cpp`。`MLIRContext` 管理类型等对象，`Block` 是一串操作所在的基本块。这里仅借助块参数产生有具体类型的值，不需要注册 Triton 方言。`addArgument` 的第二个参数是源码位置，实验中用未知位置。

```cpp
#include "mlir/IR/Block.h"
#include "mlir/IR/Builders.h"
#include "mlir/IR/BuiltinTypes.h"
#include "mlir/IR/ValueRange.h"
#include "llvm/ADT/STLExtras.h"
#include "llvm/Support/raw_ostream.h"
#include <algorithm>
#include <ranges>
using namespace mlir;

static auto shapeOf(Value v) {
  return cast<RankedTensorType>(v.getType()).getShape();
}

static LogicalResult matchShapes(ValueRange inputs) {
  auto tensors = llvm::make_filter_range(inputs, [](Value v) {
    return isa<RankedTensorType>(v.getType());
  });
  if (tensors.empty()) return failure();
  auto shapes = llvm::map_range(tensors, shapeOf);
  return success(llvm::all_equal(shapes));
}

static bool matchStd(ValueRange inputs) {
  llvm::SmallVector<Value> tensors;
  for (Value v : inputs)
    if (isa<RankedTensorType>(v.getType())) tensors.push_back(v);
  if (tensors.empty()) return false;
  auto ref = shapeOf(tensors.front());
  return std::ranges::all_of(tensors | std::views::drop(1),
      [ref](auto shape) { return shape == ref; }, shapeOf);
}

int main() {
  MLIRContext ctx;
  Builder b(&ctx);
  Block block;
  auto arg = [&](Type t) { return block.addArgument(t, b.getUnknownLoc()); };
  Value flag = arg(b.getI1Type());
  Value x = arg(RankedTensorType::get({4,8}, b.getF32Type()));
  Value y = arg(RankedTensorType::get({4,8}, b.getF16Type()));
  Value z = arg(RankedTensorType::get({8,4}, b.getF32Type()));
  Value scalar = arg(RankedTensorType::get({}, b.getF32Type()));
  auto test = [](const char *name, ValueRange vs) {
    llvm::outs() << name << ": " << succeeded(matchShapes(vs))
                 << ' ' << matchStd(vs) << '\n';
  };
  test("no tensor", {flag});
  test("one", {flag,x});
  test("mixed types", {flag,x,y});
  test("permuted", {x,z});
  test("rank zero", {scalar});
}
```

下面的链接命令适用于提供合并共享库 `libMLIR.so` 和共享 LLVM 的 Linux 安装。只有静态组件库的构建可在 CMake 工程中链接 `MLIRIR` 与 `MLIRSupport`。

```bash
LLVM=llvm-config-23
lib=$($LLVM --libdir)
clang++-23 $($LLVM --cxxflags) -std=c++20 shapes.cpp -o shapes \
  -L"$lib" -Wl,-rpath,"$lib" -lMLIR $($LLVM --link-shared --libs --system-libs)
./shapes
```

```text
no tensor: 0 0
one: 1 1
mixed types: 1 1
permuted: 0 0
rank zero: 1 1
```

左列是 LLVM 的 `filter → map → all_equal`，没有完整的中间数组。右列刻意收集到 `SmallVector`，再用 C++20 的投影和参考形状比较，避免要求特定版本的 MLIR 迭代器满足标准概念。两列语义一致，存储和取形状次数不同。

第三行忽略了 `i1`，两个张量元素类型不同仍然成功。第四行即使元素总数都为 32 也失败，说明比较的是有序维度列表，不是元素数量。最后一行证明空形状并未被判为无输入。

### 6.3 从形状检查到真正改写还缺哪些证明？

1. **筛选还是拒绝？** 若每个输入都必须是有秩张量，`filter` 会悄悄跳过非法输入。应改成非空检查加 `all_of`。如果允许标量却不允许无秩张量，也要单独拒绝后者。
2. **比较哪个对象？** 两个广播的输出都为 `4×8`，源却可能分别为 `1×8` 和 `4×1`。想先做逐元素运算再统一广播，需要检查源而不只是输出。逐元素运算指在对应位置独立计算的运算。
3. **动态维度相同吗？** 两个 `?×8` 的类型形状描述相等，并不证明运行时第一维相等。保守策略可以先要求 `ty.hasStaticShape()`；也可用 `llvm::any_of(ty.getShape(), [](int64_t d) { return ShapedType::isDynamic(d); })` 找动态标记。要接受动态情况，需要其他分析或运行时条件。
4. **形状之外还需要什么？** `llvm::all_equal(op->getOperandTypes())` 比较完整类型，包括元素类型及编码（encoding，类型上附带的布局等信息）。只比较形状不会验证布局兼容、运算语义或副作用。这里实现的是一项匹配条件，不是完整的广播重排规则。

C++23 还可以对已筛选的非空 `tensors` 写出和 LLVM 源码很接近的版本：

```cpp
auto shapes = tensors | std::views::transform(shapeOf);
bool same = std::ranges::all_of(shapes | std::views::pairwise,
    [](auto row) { auto [a, b] = row; return a == b; });
```

`pairwise` 依次给出 `(0,1)`、`(1,2)` 等相邻位置。单元素输入没有相邻对，`all_of` 返回真。若混用 `llvm::all_equal(shapes)`，还得确认迭代器满足 LLVM 内部 `std::equal` 的要求。

## 7. 视图保留了哪些能力，又借用了谁？

### 7.1 为什么映射后能取下标，过滤后却不行？

```cpp
std::vector<int> xs{1,2,3,4,5,6};
auto a = xs | std::views::transform([](int x) { return x * x; });
auto b = xs | std::views::filter([](int x) { return x % 2 == 0; });
static_assert(std::ranges::random_access_range<decltype(a)>);
static_assert(std::ranges::sized_range<decltype(a)>);
static_assert(!std::ranges::random_access_range<decltype(b)>);
static_assert(!std::ranges::sized_range<decltype(b)>);
// a[2] == 9，a.size() == 6；b 的第三项是 6，但不能写 b[2]。
```

`a[i]` 只需访问 `xs[i]` 再平方。要知道第三个偶数在哪儿，通常必须依次检查前面的元素。要知道有几个偶数，还得扫到末尾。`std::ranges::distance(b)` 能给出 3，却可能是线性时间。以后要反复按下标查询，先实体化往往更合适。

| 标准概念 | 读源码时要确认的问题 |
|---|---|
| `input_range` | 能逐个读取吗？可能只能读一次 |
| `forward_range` | 能复制位置、独立多趟遍历吗？ |
| `bidirectional_range` | 能执行 `--it` 吗？反向访问需要它 |
| `random_access_range` | 能常数时间跳到相对位置吗？ |
| `contiguous_range` | 元素在内存中连续且可按地址访问吗？平方映射不会存放连续的平方值 |
| `sized_range` | 能摊销常数时间得到长度吗？ |
| `common_range` | `begin()` 和 `end()` 同类型吗？ |

最后两项是独立维度。能写范围 `for` 并不保证能把 `begin()`、`end()` 传给要求同类型迭代器的旧算法。必要时试 `std::views::common`，它能在满足约束时统一边界类型，却不能把单遍流变成多遍范围。遇到很长的模板报错，先用 `static_assert` 单独检查目标算法需要的概念。

### 7.2 两种看似对称的临时对象

```cpp
auto twice = [](int x) { return x * 2; };
// 反例：只保存迭代器，分号之后不要遍历 bad。
auto bad = llvm::map_range(std::vector<int>{1,2,3}, twice);

std::vector<int> storage{1,2,3};
auto borrowed = llvm::map_range(storage, twice);
auto saved = llvm::map_to_vector(std::vector<int>{1,2,3}, twice);
```

第一行的临时 `vector` 在完整表达式结束时销毁，指向已释放存储的迭代器叫**悬空迭代器**。第二种让存储活得足够久，第三种在临时对象销毁前完成读取。这里的结论来自 `map_range` 只保存迭代器的实现，不能一概推给 LLVM 所有适配器。

```cpp
// 支持 owning_view 的现代标准库
auto owned = std::vector<int>{1,2,3} | std::views::transform(twice);
auto ref = storage | std::views::transform(twice);
```

对普通 `vector` 左值，标准适配器通常通过 `ref_view` 引用它；对满足要求的可移动右值可用 `owning_view` 接管它。`viewable_range` 问的是能不能按规则适配为视图。`borrowed_range` 问的是迭代器有效性是否依赖该范围对象本身继续存在；对左值引用它也成立，不能据此推断底层内存永远有效。

```cpp
auto pos = std::ranges::find(std::vector<int>{1,2,3}, 2);
static_assert(std::is_same_v<decltype(pos), std::ranges::dangling>);
```

这里标准算法仍执行查找，但不交出马上失效的迭代器。`dangling` 不能解引用。它也无法拦住所有错误，例如从函数返回引用局部 `storage` 的视图，或让 `[&factor]` 捕获的局部变量比视图先销毁。审查时分别追踪**底层存储、适配器及回调、句柄指向的 IR 对象**。

## 8. 边遍历边删除：提前递增到底提前在哪一步？

一个编译器 **Pass** 是对 IR 执行分析或变换的阶段。清理不再有用的操作时，下面的普通循环有问题：

```cpp
// 反例：循环尾部还要对指向被删节点的迭代器做 ++。
for (Operation &op : block)
  if (isOpTriviallyDead(&op)) op.erase();
```

没有使用者的操作也可能写内存，不能只检查结果有没有用。`isOpTriviallyDead` 是考虑操作能否安全移除的辅助判断，见 `mlir/Interfaces/SideEffectInterfaces.h`。若在使用 `IRRewriter` 的清理过程中，可写：

```cpp
for (Operation &op : llvm::make_early_inc_range(block)) {
  if (isOpTriviallyDead(&op)) rewriter.eraseOp(&op);
}
```

```mermaid
sequenceDiagram
  participant L as 范围循环
  participant I as 提前递增迭代器
  participant B as 循环体
  L->>I: 解引用当前节点 A
  I->>I: 底层位置先移到 B
  I-->>L: 返回 A 的引用
  L->>B: 处理并删除 A
  L->>I: 外层执行 ++
  I-->>L: 底层已在 B，不再前进
```

在 `STLExtras.h` 搜 `early_inc_iterator_impl`。关键在 `operator*()` 里类似 `*I++` 的动作：后置递增给出旧位置用于解引用，同时把内部位置推进。外层 `operator++()` 不会把它再移一格。用手写循环表示就是：

```cpp
auto it = block.begin();
while (it != block.end()) {
  Operation &current = *it++;
  if (isOpTriviallyDead(&current)) rewriter.eraseOp(&current);
}
```

这类迭代器要求每轮按约定解引用一次，再递增一次。不要交给可能重复解引用的通用算法。它依赖**下一位置和结束边界仍有效**：删除块链表中的当前节点通常满足；同时删除下一节点、清空块、令 `SmallVector` 扩容，或者从 `vector` 中间删除导致后续元素移动，都不满足。遍历使用链并修改当前使用点时同样要检查这个条件。

一次正向扫描也不一定删除所有死代码：若 B 使用 A，先看 A 时它还活着，删除 B 后 A 才变死。可考虑反向扫描或维护待检查列表。若处在 `RewritePattern` 中，还必须遵守根操作更新、替换或删除等规则，不能把任意全块清理直接当成一次成功的根重写。

## 9. 用遍历顺序描述张量和地址

### 9.1 `reverse` 读反了，还是把数据反过来了？

```cpp
std::vector<int> x{1,2,3};
auto r = llvm::reverse(x);             // 读作 3 2 1，x 不变
auto s = std::views::reverse(x);       // 同样只是反向访问
std::ranges::reverse(x);               // 真正把 x 改成 3 2 1
```

`r`、`s` 不是快照。最后一行之后再遍历这两个视图，读到的是 `1 2 3`。对 `Block &block`，`for (Operation &op : llvm::reverse(block))` 逆着块内排列读取操作；它不会自动沿着 SSA 依赖跨块搜索生产者。

`llvm::seq(0,5)` 生成 `0 1 2 3 4`，右端不含；`seq_inclusive(0,5)` 还包括 5。标准 `std::views::iota(0,5)` 对应前者。它们不需要先存一张下标表。`seq` 的头文件是 `llvm/ADT/Sequence.h`。对静态、正维度、乘积不溢出的行主序张量：

```cpp
llvm::SmallVector<int64_t> shape{2,4,8};
llvm::SmallVector<int64_t> strides(shape.size());
int64_t stride = 1;
for (auto i : llvm::reverse(llvm::seq<size_t>(0, shape.size()))) {
  strides[i] = stride;
  stride *= shape[i];
}
```

**步幅（stride）**表示某一维坐标加一，线性位置增加多少。行主序让最右维相邻元素挨在一起，因此先写 1，再乘当前维长度，为左边那一维作准备。

| i | 当前维长度 | 写入的步幅 | 乘完后的累计值 |
|---:|---:|---:|---:|
| 2 | 8 | 1 | 8 |
| 1 | 4 | 8 | 32 |
| 0 | 2 | 32 | 64 |

得到 `[32,8,1]`。坐标 `(1,2,3)` 的元素偏移为 `1×32 + 2×8 + 3 = 51`。若元素是 `f32`，字节偏移是 `51×4 = 204`。最后的 64 是元素总数，不是首维步幅。带填充或特殊布局的张量不能直接套这个公式。

### 9.2 C++23 的分块、窗口和抽样

下面代码运行在编译器所在的主机上。**Tile** 是一次处理的一小块数据。`chunk` 分割互不重叠的块，`slide` 列出所有完整滑窗，`stride` 每隔固定项取一个元素。

```cpp
auto data = std::views::iota(0, 10);
for (auto tile : data | std::views::chunk(4)) {
  for (int i : tile) std::cout << i << ' ';
  std::cout << '\n';
}
```

```text
0 1 2 3
4 5 6 7
8 9
```

最后一块长度只有 2，不会自动补零。再用同一组短数据观察区别：

| 输入 `[1,2,3,4,5]` | 结果 |
|---|---|
| `views::chunk(3)` | `[1,2,3]`、`[4,5]` |
| `views::slide(3)` | `[1,2,3]`、`[2,3,4]`、`[3,4,5]` |
| `views::stride(3)` | `1,4` |
| `views::pairwise` | `(1,2)`、`(2,3)`、`(3,4)`、`(4,5)` |

以上块大小、窗口大小和采样间隔都要为正。`slide(3)` 可以在一组 `Operation *` 中寻找连续三条指令，这种只检查小片段的优化叫窥孔优化。位置相邻只是候选条件，还需检查读写副作用、值的使用关系和支配关系（定义是否在所有到达使用点的路径上都先执行）。

### 9.3 相邻地址为什么恰好要用最短 zip？

```cpp
std::vector<int64_t> addresses{0,256,512,768,1024};
if (!addresses.empty()) {
  for (auto [a, b] : llvm::zip(addresses, llvm::drop_begin(addresses)))
    llvm::outs() << b - a << '\n';
}
```

右列从 256 开始，天然比左列短一项。左列最后的 1024 没有后继，理应忽略。四行输出都是 256。C++23 可以直接表达“至少有一对，而且每对都相差 256 字节”：

```cpp
bool regular = addresses.size() >= 2 && std::ranges::all_of(
    addresses | std::views::pairwise, [](auto row) {
      auto [a, b] = row;
      return b - a == 256;
    });
```

没有长度检查，单个地址也会因为没有反例而通过。固定差值是判断 DMA（直接内存访问）搬运能否采用固定步幅的一个条件，实际硬件还可能要求对齐、长度和地址范围合法。注意 `views::stride(4)` 跳的是序列位置，与地址差了多少字节不是同一个量。

### 9.4 两个硬件循环对应笛卡尔积

`zip` 把同一下标配起来，**笛卡尔积**则让第一列的每个元素遇到第二列的每个元素。C++23：

```cpp
auto coords = std::views::cartesian_product(
    std::views::iota(0, 2), std::views::iota(0, 3));
for (auto [h, w] : coords) {
  int address = 0x2000 + h * 512 + w * 64;
  std::cout << h << ',' << w << " -> 0x" << std::hex << address
            << std::dec << '\n';
}
```

```text
0,0 -> 0x2000
0,1 -> 0x2040
0,2 -> 0x2080
1,0 -> 0x2200
1,1 -> 0x2240
1,2 -> 0x2280
```

最右边的 `w` 变化最快，相当于内层循环。换成 `zip` 只会出现 `(0,0)` 和 `(1,1)`。前者的规模是长度之积，后者是长度最小值。这里模拟的是地址生成器的计算；不会自动产生设备循环或搬运指令。

还有一些适合按问题检索的标准工具：

| 版本 | API | 用途 |
|---|---|---|
| C++20 | `views::take`、`take_while`、`drop_while` | 取固定前缀、取满足条件的连续前缀、跳过该前缀；不同于全局过滤 |
| C++20 | `views::join`、`split` | 展平一层嵌套范围、按分隔模式切段 |
| C++23 | `views::chunk_by` | 相邻两项不满足关系时切开，例如按连续相同设备编号分组 |
| C++23 | `views::adjacent<N>`、`pairwise` | 编译期固定宽度的相邻元组，后者就是宽度 2 |
| C++23 | `views::zip_transform` | 同步取多列并调用函数，如逐项相加 |
| C++23 | `views::repeat` | 重复一个值；无限范围要设置停止条件 |
| C++23 | `ranges::fold_left` | 从左向右累计，例如由初值 1 依次乘各维长度 |

## 10. 串联、组装、去重和输出

### 10.1 只是遍历，还是要生成一份新参数表？

```cpp
llvm::SmallVector<int> a{1,2}, b{3,4};
for (int x : llvm::concat<int>(a, b)) llvm::outs() << x << ' ';
// 1 2 3 4；a 仍然只有 1 2。
llvm::append_range(a, b);       // a = [1,2,3,4]
llvm::append_values(a, 5, 6);   // a = [1,2,3,4,5,6]
```

`concat` 走完一列再走下一列，长度相加。C++26 的 `std::views::concat` 也表达首尾相接。LLVM 例子显式给出元素类型，选实际存放元素的容器以避免某些版本对按值解引用范围的限制。C++23 部分容器有 `append_range` 成员；`append_values` 则接收若干独立参数。

在 Triton 张量描述符降级中，降级指把高层对象改写成底层可用的表示。假设 `adaptor` 提供已转换的输入，辅助函数 `castToI64` 把各维转换成 64 位整数值，参数组装可简化为：

```cpp
llvm::SmallVector<Value> pack;
llvm::append_values(pack, adaptor.getBase());
llvm::append_range(pack, castToI64(rewriter, adaptor.getShape()));
llvm::append_range(pack, castToI64(rewriter, adaptor.getStrides()));
```

| 步骤 | `pack` 内容（省略转换后的新名字） |
|---|---|
| 基地址是单值 | `%base` |
| 形状是序列 | `%base, %M, %N` |
| 步幅也是序列 | `%base, %M, %N, %sM, %sN` |

如果下游按位置解包，不能把最后两行换成按维交错追加的 `zip` 循环，否则会得到 `%M, %sM, %N, %sN`，数量正确但字段错位。

### 10.2 删除与去重的两个边界

```cpp
llvm::SmallVector<int> xs{3,1,3,2,2,4};
llvm::erase_if(xs, [](int x) { return x % 2 == 0; }); // 3 1 3
llvm::sort(xs);                                       // 1 3 3
auto newEnd = llvm::unique(xs);
xs.erase(newEnd, xs.end());                           // 1 3
```

`make_filter_range` 保留谓词为真的项且不改容器；`erase_if` 删除为真的项。按指定值删除可用 `llvm::erase`，标准库对支持的容器有 C++20 `std::erase` 和 `std::erase_if`。从 `SmallVector<Value>` 里删句柄，不会删 IR 操作。

`unique` 只压缩**相邻**重复项，`3 1 3` 不排序就不会变化。压缩后容器长度仍是 3，有效前缀为 `1 3`，不要依赖尾部的具体值。LLVM 返回新逻辑终点；标准 Ranges 返回应擦除的尾部子范围：

```cpp
std::vector<int> v{1,1,2,2,3};
auto tail = std::ranges::unique(v);
v.erase(tail.begin(), tail.end()); // 1 2 3
```

若按键排序且相同键要保持原顺序，用 `llvm::stable_sort`；只检查已有顺序用 `llvm::is_sorted`，标准库有同名 `std::ranges` 算法。若要按首次出现顺序去重，例如 `3 1 3 → 3 1`，排序已经破坏要求。可改用 `llvm/ADT/SetVector.h` 的 `llvm::SmallSetVector<Value, 8>`，按原顺序逐项 `insert`。

### 10.3 调试输出：分隔符只出现在元素之间

```cpp
llvm::SmallVector<int64_t> shape{2,4,8};
llvm::interleave(shape, llvm::outs(), "x"); // 2x4x8
llvm::outs() << "\nOperand Types = [";
llvm::interleaveComma(op->getOperands(), llvm::outs(), [](Value v) {
  llvm::outs() << v.getType();
});
llvm::outs() << "]\n";
```

对开头的 `select`，第二行是：

```text
Operand Types = [tensor<4x8xi1>, tensor<4x8xf32>, tensor<4x8xf32>]
```

空输入只留下 `[]`，单个元素没有多余的逗号。`interleaveComma` 负责何时插入分隔符，回调只负责打印一项。

## 11. 回到工程：哪些调用值得替换？

LLVM 许多范围工具早于标准 Ranges。已有的项目接口、宿主标准库版本、特殊迭代器和改写约定都会影响迁移。即使编译器认识 `-std=c++23`，配套的 libstdc++ 或 libc++ 也未必实现了所有视图。用实际项目的编译器和标准库选项检查 `<version>` 中的特性宏：

```bash
printf '#include <version>\n' | c++ -std=c++23 -dM -E -x c++ - \
  | grep -E '__cpp_lib_ranges_(zip|enumerate|chunk|slide|stride|to_container|cartesian_product) '
```

没有某项宏时，不要仅凭语言版本认定可用。向 LLVM、MLIR 或 Triton 提交代码时，先遵守目标分支的最低工具链和周围代码风格。

| 看到的需求 | 首选写法 | 改写前要检查 |
|---|---|---|
| 新旧值一一映射 | `llvm::zip_equal` | 谁证明长度相等？ |
| 比较相邻地址 | `views::pairwise` 或错位 `llvm::zip` | 长度不足 2 应算成功吗？ |
| 取形状后判断一致 | `llvm::map_range` + `all_equal` | 空输入、动态维、重复取值是否合适？ |
| 按结构体字段查找或排序 | 标准算法加投影 | 要返回完整对象还是字段？ |
| 跨越 IR 修改保存输入 | `llvm::to_vector` | 定义操作会不会被删除？ |
| 扫描并删除当前节点 | `make_early_inc_range` | 下一节点和边界是否仍有效？ |
| 描述分块、滑窗或多维循环 | 标准视图 | 目标工具链是否支持？尾块怎么处理？ |

这类选择首先影响编译器自身的运行时间、内存占用以及模板编译成本。若生成的 IR 和后续编译结果相同，换个 C++ 遍历接口不会直接加速设备上的计算。要验证性能，先像实验一那样确认访问了多少项，再在优化构建中测量真实工作负载。

下次遇到陌生适配器，可以从循环体倒着读：先看最终要一个布尔值、一个位置还是一份快照；再看 `operator*` 返回值还是引用；最后查终止条件和底层存储的寿命。这样就能解释开头那个错误：循环体里的 `map` 没有问题，第三对数据在进入循环体之前就被终止条件丢掉了。

## 源码与延伸阅读

- [LLVM STLExtras.h](https://llvm.org/doxygen/STLExtras_8h_source.html)：依次搜索 `zip_common`、`zip_first`、`enumerate`、`mapped_iterator`、`early_inc_iterator_impl` 和 `all_equal`。
- [iterator_range.h](https://llvm.org/doxygen/iterator__range_8h_source.html)、[Sequence.h](https://llvm.org/doxygen/Sequence_8h_source.html)、[SmallVector.h](https://llvm.org/doxygen/SmallVector_8h_source.html)：分别追踪边界包装、整数序列和实体化。
- [MLIR Value.h](https://mlir.llvm.org/doxygen/Value_8h_source.html)、[Operation.h](https://mlir.llvm.org/doxygen/Operation_8h_source.html)、[Pattern Rewriter](https://mlir.llvm.org/docs/PatternRewriter/)：核对值、使用槽位与重写通知的职责。
- [C++ Ranges 库索引](https://en.cppreference.com/w/cpp/ranges.html)、[标准草案中的范围要求](https://eel.is/c++draft/range.req)、[范围适配器](https://eel.is/c++draft/range.adaptors)：查概念约束、版本与视图的存储语义。
