---
author: hqu-little-boy
pubDatetime: 2026-12-12T15:21:00Z
title: Triton 源码精读：从 TableGen 和 SSA 读懂 Combine.cpp 的六类优化
featured: false
draft: false
tags:
  - Triton
  - MLIR
  - TableGen
  - AI编译器
  - 编译原理
  - GPU
  - 教程
description: 从两次指针偏移能否合并出发，逐行拆解 Combine.td、常量匹配与 AxisInfo，再用访存、矩阵乘法和重排反例理解六类重写的合法性边界。
---

给一个指针先加 `2147483647`，再加 `1`，和直接加上两者的和，结果一样吗？如果编译器先用 32 位整数算这个和，两条路径可能差 **4 GiB**。而让编译器决定是否合并的代码，藏在一段很不像 C++ 的字符串里：

```text
CPred<"isAddPtrOffsetCombinable($0, $1)">
```

要读懂这一行，得回答三个问题：谁把 `$0` 换成真实参数？编译器拿到的是一个数，还是一条计算的结果？如果不知道这个数，凭什么改变计算顺序？

本文从这三个问题出发，精读 Triton（面向 GPU 等加速器的编程语言和编译器）的 [Combine.cpp](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Dialect/Triton/Transforms/Combine.cpp) 与 [Combine.td](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Dialect/Triton/Transforms/Combine.td)。**版本固定在 `73126ea7149a`**，便于按行对照。这个版本有八条注册规则，其中一条后来被上游删除；第七节会用四个整数重现它的问题。

## 目录（Table of contents）

## 一、先学会沿着一条边读程序

编译器把源程序翻译成便于分析和修改的**中间表示**（IR）。MLIR 是构建这类表示的框架。它允许多套操作共存，每套称为一个**方言**（Dialect）。例如 `arith` 提供通用算术，`tt` 提供 Triton 的指针和张量操作。张量就是带形状的多维数组。

```mlir
func.func @example(%arg: i32) -> i32 {
  %c = arith.constant 42 : i32
  %r = arith.addi %arg, %c : i32
  return %r : i32
}
```

`i32` 表示 32 位整数。`arith.addi` 是一个**操作**（Operation，简称 Op），读两个输入（Operand，操作数），产生一个结果（Result）。`%r` 是这个结果的名字。这里用的是**静态单赋值**（SSA）：每个值只有一个定义，可以被使用多次。

```dot
digraph SSA {
  node [shape=box, style=rounded];
  arg [label="入口参数 %arg", shape=ellipse];
  c [label="arith.constant 42"];
  add [label="arith.addi"];
  ret [label="return"];
  arg -> add [label="左输入"];
  c -> add [label="%c：右输入"];
  add -> ret [label="%r"];
  add -> c [style=dashed, constraint=false, label="从 %c 反查定义"];
}
```

实线沿数据流，从定义找到使用处（Def-Use）；虚线反向，从一次使用找到定义（Use-Def）。`%arg` 是入口**基本块**的参数。基本块是一段按顺序执行、从入口进入的操作序列。块参数也是 SSA 值，但没有产生它的那条操作。

再区分 **Use** 和 **User**：`arith.addi %r, %r` 是一个使用者（User），却占了两个输入位置，即两次使用（Use）。后面看到 `hasOneUse()`，请数边，不要数框。

### Combine 是谁在调用？

一次组织好的编译处理称为 **Pass**。一条说明“在哪种结构上、满足什么条件、如何改写”的规则称为 **Pattern**。开始尝试匹配的操作叫根操作（Root），不一定是整段程序的起点。

[上一篇的描述符转换](/posts/triton-rewrite-tensor-descriptor-to-pointer-complete-tutorial/)把一份描述数据块的高层对象拆成指针、边界判断和读写，这叫 **Lowering**，即向更具体的表示转换。Combine 有时反过来：从逐元素乘法和求和中认出矩阵乘法，让后端知道它可以考虑专门的矩阵指令。

| 从哪个根开始 | 往哪里找 | 重写目标 |
| --- | --- | --- |
| `tt.addptr` | 指针输入的定义 | 两次元素偏移合成一次 |
| `arith.select` | 真值的定义及其读内存条件 | 让读取操作负责填充值 |
| `tt.reduce` | 乘法及两侧的广播 | 恢复矩阵乘加 `tt.dot` |
| `tt.reshape` | 所有使用者 | 允许改变元素顺序（历史规则） |
| `tt.reshape` | 输入的描述符读取 | 直接返回更少维度的结果 |
| `arith.addi` / `arith.addf` | 两侧的矩阵乘加 | 将另一个加数作为累加器输入，三个类型组合 |

[第 298 行附近](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Dialect/Triton/Transforms/Combine.cpp#L298-L317)的 `runOnOperation()` 把八个实例装进 `RewritePatternSet`，再交给 `applyPatternsGreedily`。它与通用规范化器 Canonicalizer 共用**贪婪重写驱动器**：当前有合适的局部变换就执行，再检查受影响的操作。区别在于规范化器从方言和操作收集规则，Combine 显式挑选这八个实例。

```mermaid
flowchart TD
  A[从待处理列表取一个操作] --> B{有适用的局部重写吗}
  B -->|有| C[通过 rewriter 修改 IR]
  C --> D[将受影响的操作重新加入列表]
  D --> E{还有工作吗}
  B -->|没有| E
  E -->|有| A
  E -->|没有| F[本轮结束]
```

图中省略了常量折叠、无用操作清理和迭代限制。一条规则返回 `failure()` 通常只表示“这个候选不合适”；整个驱动器返回失败时，Combine 才调用 `signalPassFailure()`。两种失败不在同一层。

## 二、把 Combine.td 的四个参数读成四句话

`tt.addptr` 给指针加的是**元素偏移量**。假设 `%p` 指向 `f32`（32 位浮点数），加 3 就向后移动 12 字节。以下用省略类型的 IR 片段看连接关系，文末另有完整测试输入。

```mlir
// 原来
%inner = tt.addptr %p, %a
%out = tt.addptr %inner, %b

// 希望改成
%sum = arith.addi %a, %b
%new = tt.addptr %p, %sum
```

现在仍有两条操作。收益在于少了一次指针运算；若两个偏移都是常量，整数加法还可以在编译时算完。

### 从零读 TableGen

**TableGen** 是 LLVM 用来描述结构化记录并生成代码的语言，源文件后缀是 `.td`。先看一个与编译无关的例子：

```text
class Tile<int rows, int cols> {
  int Rows = rows;
  int Cols = cols;
}
def Small : Tile<16, 32>;
```

`class` 定义记录的结构，`def` 定义具体记录，冒号表示继承，尖括号传参数，分号结束定义。`Small.Rows` 是 16。这里没有在 GPU 上创建任何对象。

MLIR 用这套语言实现了 **DRR**（Declarative Rewrite Rules，声明式重写规则）。`Pat` 是 [PatternBase.td](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/PatternBase.td) 定义的类，不是关键字。下面是 Triton 规则，调整了换行：

```text
defvar DefOverflow = ConstantEnumCase<Arith_IntegerOverflowAttr, "none">;

def CombineAddPtrPattern : Pat<
  (TT_AddPtrOp:$src (TT_AddPtrOp $ptr, $idx0), $idx1),
  (TT_AddPtrOp:$dest $ptr, (Arith_AddIOp $idx0, $idx1, DefOverflow)),
  [(Constraint<CPred<"isAddPtrOffsetCombinable($0, $1)">> $idx0, $idx1)],
  [(CopyDiscardableAttrs $src, $dest)]
>;
```

**第一个参数：找什么？** 圆括号表示 `dag`（有向无环图）表达式，操作名在前，参数跟在后面。把 `(Add (Mul $a, $b), $c)` 读成 `Add(Mul(a,b),c)`。嵌套表示内层结果流进外层输入，不要求两行代码相邻，也不是说一个操作的代码块里装着另一个操作。

```dot
digraph Rewrite {
  node [shape=box, style=rounded];
  subgraph cluster_before {
    label="源模式：从外层回溯";
    p [label="%p"]; a [label="%a"]; b [label="%b"];
    i [label="内层 addptr"]; o [label="外层 addptr\n%out",peripheries=2];
    p -> i; a -> i; i -> o [label="%inner"]; b -> o;
  }
  subgraph cluster_after {
    label="结果模式：由内向外创建";
    q [label="%p"]; x [label="%a"]; y [label="%b"];
    s [label="addi"]; n [label="新 addptr\n%new",peripheries=2];
    x -> s; y -> s; s -> n [label="%sum"]; q -> n;
  }
  o -> n [style=dashed, constraint=false, label="迁移属性"];
}
```

`$` 引入规则里的符号，不是 IR 里的 `%` 名字。`:$src` 给整个节点命名，在这条单结果规则中可通过它引用外层结果。拿上面的 IR 代入：

| 模式符号 | 本次绑定 | 为什么 |
| --- | --- | --- |
| `$ptr` | `%p` | 内层的第一个输入 |
| `$idx0` | `%a` | 内层的偏移 |
| `$idx1` | `%b` | 外层的偏移 |
| `$src` | `%out` | 旧根的结果，不是 `%inner` |
| `$dest` | `%new` | 重写中新建的结果 |

**第二个参数：造什么？** 同样的括号在结果位置意味着创建操作。先创建 `arith.addi`，再把结果交给 `tt.addptr`。`defvar` 定义的 `DefOverflow` 是一个固定枚举**属性**（Attribute，即附在操作上的静态信息），不是第三个待相加的数。

`none` 表示不附加无回绕承诺。普通 `arith.addi` 只保留给定位宽的低位；`nsw` 和 `nuw` 分别承诺不会发生有符号和无符号回绕，违反承诺的结果是 `poison`（会传播的无效值），并不会自动加宽或报运行时错误。**不加承诺也不等于合并就安全**，第三个参数正要检查这一点。

**第三个参数：何时允许？** `[]` 是列表，里面只有一个约束。把匿名的 `Constraint` 单独命名，读起来更清楚：

```text
def CanCombine : Constraint<CPred<"isAddPtrOffsetCombinable($0, $1)">>;
// 原规则的第三个参数可以写成：
[(CanCombine $idx0, $idx1)]
```

`CPred` 包装一个 C++ 谓词，即返回真假的表达式。`$0`、`$1` 按**这个约束的实参顺序**替换，分别对应 `$idx0`、`$idx1`，不是根操作的第 0、1 个输入。根的第 0 个输入其实是 `%inner`！

**第四个参数：另外做什么？** 用 `NativeCodeCallVoid` 嵌入不返回结果的 C++ 代码，把旧根上指定的属性迁移到新根。为什么不能从内层复制，第四节会算一遍。`Pat` 还有可省略的额外收益参数，用于调整规则优先级。

### 字符串里的 C++ 到底从哪里来？

[同目录的 CMakeLists.txt](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Dialect/Triton/Transforms/CMakeLists.txt) 指定了输入、生成器和构建目标：

```cmake
set(LLVM_TARGET_DEFINITIONS Combine.td)
mlir_tablegen(TritonCombine.inc -gen-rewriters)
add_public_tablegen_target(TritonCombineIncGen)
```

```mermaid
flowchart TD
  subgraph Build[构建编译器]
    A[Combine.td] --> B[mlir-tblgen -gen-rewriters]
    B --> C[TritonCombine.inc]
    C -->|include| D[Combine.cpp 编译单元]
    H[手写函数和头文件声明] --> D
    D --> E[编译并链接 Triton]
  end
  E --> F[编译用户程序时：执行规则并检查偏移]
  F --> G[运行目标程序时：GPU 执行生成的地址计算]
```

`Combine.cpp` 先定义 `isAddPtrOffsetCombinable`，第 68 行才 `#include "TritonCombine.inc"`。预处理器把生成的文本放在这里，C++ 编译器自然能看到上面的函数。另一种情形是 `CopyDiscardableAttrs`：调用语句直接写在 `.td` 里，`filterDiscardableAttrs` 则由 [DiscardableAttributes.h](https://github.com/triton-lang/triton/blob/73126ea7149a/include/triton/Dialect/Triton/IR/DiscardableAttributes.h) 声明、[对应的 .cpp](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Dialect/Triton/IR/DiscardableAttributes.cpp) 实现。

如果把字符串里的函数名拼错，TableGen 仍可能成功生成文件，随后 C++ 编译器报“未声明的标识符”。如果有声明却没链接实现，通常会在链接时出错。GPU 不会运行 TableGen，也不会调用这个谓词。

把规则还原成 C++ 伪代码，注意**实际检查顺序是 1 → 3 → 2 → 4**：

```cpp
auto inner = root.getPtr().getDefiningOp<AddPtrOp>();
if (!inner) return failure();
Value a = inner.getOffset(), b = root.getOffset();
if (!isAddPtrOffsetCombinable(a, b)) return failure();

auto sum = createAddI(a, b);  // 下列 create 函数是教学简写
auto dest = createAddPtr(inner.getPtr(), sum.getResult());
dest->setDiscardableAttrs(triton::filterDiscardableAttrs(
    root.getOperation(), {"tt.divisibility", "tt.contiguity",
                          "tt.constancy", "tt.pointee_type"}));
rewriter.replaceOp(root, dest.getResult());
return success();
```

`rewriter` 是记录 IR 改动并通知驱动器的工具。这里只替换外层根。如果另一个 `tt.load` 还在用 `%inner`，内层必须留下。这与后文直接修改原有读取操作的限制不同。

## 三、读懂 GetConstantIntValue：从一个值追到它的整数位模式

[第 24–63 行](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Dialect/Triton/Transforms/Combine.cpp#L24-L63)的辅助函数要回答：这个偏移能否用**一个编译时已知的整数**概括？先把匿名函数展开为普通函数，保留分支和提前返回：

```cpp
std::optional<llvm::APInt> GetConstantIntValue(Value val) {
  DenseElementsAttr constAttr;
  Operation *defOp = val.getDefiningOp();
  if (defOp) {
    if (auto splatOp = llvm::dyn_cast<SplatOp>(defOp)) {
      val = splatOp.getSrc();
    } else if (matchPattern(defOp, m_Constant(&constAttr)) &&
               constAttr.isSplat()) {
      Attribute attr = constAttr.getSplatValue<Attribute>();
      if (auto intAttr = dyn_cast_or_null<IntegerAttr>(attr))
        return intAttr.getValue();
    }
  }
  llvm::APInt intVal;
  if (matchPattern(val, m_ConstantInt(&intVal)))
    return intVal;
  return std::nullopt;
}
```

`std::optional<T>` 表示有一个 `T` 或没有结果。`std::nullopt` 代表未知，和已知整数 0 不同。`llvm::APInt` 是可指定位宽的整数容器；`APInt(32, 42)` 保存 32 位的 42，有符号还是无符号取决于之后用什么运算解释这些位。

### 两个 if 看起来一样，判断的东西却不同

```mlir
%c = arith.constant 42 : i32
%v = tt.splat %c : i32 -> tensor<4xi32>
```

`tensor<4xi32>` 表示四个 32 位整数。`tt.splat` 将一个标量铺满张量。把 `%v` 传进函数，`val` 是指向 SSA 值的轻量句柄，`defOp` 则是产生它的 `tt.splat` 操作的裸指针。

```cpp
Operation *defOp = val.getDefiningOp();
if (defOp != nullptr) {
  SplatOp splatOp = llvm::dyn_cast<SplatOp>(defOp);
  if (splatOp.getOperation() != nullptr)
    val = splatOp.getSrc();
}
```

- `if (defOp)` 是普通 C++ 指针判空。若传入入口参数，`getDefiningOp()` 返回 `nullptr`。若传入加法结果，指针非空，但加法不一定是常量。
- `dyn_cast<SplatOp>` 用 LLVM 的类型识别机制尝试取得专用包装对象。对已注册操作，MLIR 可通过注册类型标识检查它是不是 `tt.splat`。它不会把 `arith.addi` 改造成 `tt.splat`。
- `if (splatOp)` 使用包装类继承的布尔转换，检查里面有没有有效的 `Operation*`。成功后 `getSrc()` 读取名字叫 `src` 的输入。`val` 按值传入，重新赋值只让局部句柄从 `%v` 指向 `%c`，IR 没有变化。

```dot
digraph Handles {
  node [shape=box, style=rounded];
  raw [label="Operation* defOp"];
  typed [label="SplatOp splatOp"];
  op [label="同一条 tt.splat\n输入 %c，结果 %v",peripheries=2];
  raw -> op [label="直接指向"];
  typed -> op [label="内部指针"];
  v [label="%v",shape=ellipse]; c [label="%c",shape=ellipse];
  v -> op [label="getDefiningOp()"];
  op -> c [label="getSrc()"];
}
```

阅读 [OpDefinition.h](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/OpDefinition.h) 时可以找 `OpState`、`operator bool` 和 `classof`。只想问类型用 `isa<T>`；已确信类型才用 `cast<T>`；可能不匹配用 `dyn_cast<T>`；输入本身也可能为空则用允许空值的 `dyn_cast_or_null<T>`。

### 两种 splat：一条计算与一份常量数据

```mlir
%v1 = arith.constant dense<42> : tensor<4xi32>
%v2 = arith.constant dense<[1, 2, 3, 4]> : tensor<4xi32>
```

这里没有 `tt.splat`。`%v1` 是结果，`arith.constant` 是操作，`dense<42>` 是保存整组元素的稠密常量属性 `DenseElementsAttr`。`isSplat()` 检查属性是否以单个重复值表示。反过来，`tt.splat %arg` 保证元素相同，却不保证编译器知道它们是多少。

`m_Constant(&constAttr)` 构造匹配器，`matchPattern` 执行匹配。`&` 传的是输出变量的地址；匹配成功才通过 `&&` 右边访问属性。这里的匹配器利用 `ConstantLike` 特征（操作承诺自己表示常量）和折叠接口提取对应类型的属性，不只认操作名 `arith.constant`。

随后 `getSplatValue<Attribute>()` 取出代表元素。`dense<3.5>` 也可以全相同，所以还要确认它是 `IntegerAttr`，再由 `getValue()` 读出 `APInt`。最后的 `m_ConstantInt` 则直接尝试提取整数；不同 MLIR 版本对整型张量常量的支持可能和前一分支重叠，参见 [Matchers.h](https://github.com/llvm/llvm-project/blob/main/mlir/include/mlir/IR/Matchers.h)。

```mermaid
flowchart TD
  A[传入 val] --> B{有定义操作吗}
  B -->|没有| F[对当前 val 尝试 m_ConstantInt]
  B -->|有| C{是 tt.splat 吗}
  C -->|是| D[val 改指向标量输入]
  D --> F
  C -->|否| E{稠密常量且为整数 splat 吗}
  E -->|是| G[返回带位宽的 APInt]
  E -->|否| F
  F -->|匹配| G
  F -->|不匹配| H[返回 nullopt]
```

| 输入 | 最关键的一步 | 结果 |
| --- | --- | --- |
| `42 : i32` | 最后的整数匹配器 | `APInt(32, 42)` |
| `tt.splat %c`，`%c` 为上述常量 | 先回到 `%c` | 同上 |
| `dense<42> : tensor<4xi32>` | 直接取代表元素 | 同上 |
| `dense<[1,2,3,4]>` | 没有统一值 | 未知 |
| `tt.splat %arg` | 回到动态块参数 | 未知 |
| 尚未折叠的 `arith.addi %c20, %c22` | 不递归求和 | 未知 |

最后一行区分了**常量识别**与**常量折叠**：前者问“是不是已经写成常量”，后者把 `20 + 22` 算成 `42`。同一条规则在规范化前后可能得到不同答案。

### 为什么相加要使用 sadd_ov？

先检查两个偏移的类型完全相同，包括张量形状。`i32` 和 `i64` 不能直接交给同一个 `arith.addi`，规则也不插入扩展。然后看元素位宽：64 位直接通过，其他位宽要求两边均能取出常量，且以下检查通过：

```cpp
bool overflow = false;
firstVal->sadd_ov(*secondVal, overflow);
return !overflow;
```

`sadd_ov` 按原位宽做有符号加法，通过引用写回是否溢出。以 64 位地址、单字节元素为例，**符号扩展**是把负数的高位补 1、非负数补 0，使加宽后数值不变。试把 `INT32_MAX` 与 `1` 分别送入两条路径：

```dot
digraph Overflow {
  node [shape=box, style=rounded];
  a [label="i32：2147483647 和 1"];
  b [label="分别符号扩展到 i64"];
  c [label="先做 i32 加法\n0x80000000"];
  d [label="原路径：+2147483648"];
  e [label="合并后：−2147483648"];
  a -> b -> d; a -> c; c -> e [label="符号扩展"];
  d -> f; e -> f; f [label="相差 4294967296 字节",peripheries=2];
}
```

两次独立寻址不会先把总和截到 32 位。提前相加却会把正数变成负数。反方向 `INT32_MIN + (-1)` 同样危险。这里仅比较地址位模式，不表示这些地址可访问。

64 位也会溢出，但在该实现假设的 64 位地址回绕模型中，两条路径都按模 $2^{64}$ 计算，没有新增窄位截断。动态 `i32` 则保守拒绝：就算调用者知道两个偏移都在 0 到 1024 之间，这里也没有查询值域分析来取得这个证明。

## 四、地址相同，为什么还要复制四个属性？

假设 `%p` 指向 `f32`，地址为 `0x1000`，内层加 0，外层再加 1。内层地址是 `0x1000`，满足 16 字节对齐；外层和新地址都是 `0x1004`，只满足 4 字节对齐。如果从**内层**复制 16 字节对齐保证，后端就可能选用不适合新地址的指令。

所以 `CopyDiscardableAttrs` 用 `$src.getOwner()` 所代表的旧**外层**操作作为来源，筛选后写给 `$dest` 的定义者。`replaceOp` 会重接 SSA 使用关系，不会自动复制旧操作上的全部属性。**可丢弃**（Discardable）表示这些属性不属于操作固有定义，不代表它们对性能没有价值。

### 用一组数理解 AxisInfo

**AxisInfo** 是 Triton 沿着每个轴推导数值分布特征的静态分析。“静态”表示不运行用户程序就给出保证。下面竖线标出对齐分组的边界：

```text
位置             0   1   2   3  |  4   5   6   7
整数偏移        16  17  18  19  | 32  33  34  35
读取掩码         1   1   1   1  |  0   0   0   0
```

| 属性 | 问题 | 从例子读出的信息 |
| --- | --- | --- |
| `tt.contiguity` | 沿该轴，每组有几个元素按步长 1 递增？ | 偏移每 4 个连续，19 到 32 断开 |
| `tt.divisibility` | 连续组的组首共同保证能被多大的 2 的幂整除？ | 16 和 32 都能被 16 整除；不要求 17 也能 |
| `tt.constancy` | 每组有几个元素相等？ | 掩码为 4，偏移为 1 |
| `tt.pointee_type` | 指针指向何种元素？ | `!tt.ptr<f32>` 的目标类型是 `f32`，不属于前三个轴指标 |

连续性不是最长连续子串。`[0,1,2,3,4,5,6,100]` 连最后一对都不连续，无法保证全轴每两个一组都连续。二维时每个轴单独看，例如 `[[0,1,2,3],[8,9,10,11]]` 的连续性为 `[1,4]`。

恒定性也能帮助推导连续性：`[x,x,x,x] + [0,1,2,3]` 一定得到 `[x,x+1,x+2,x+3]`，不需要知道 `x`。这正是第三节 `tt.splat %arg` 无法提取常量却仍有分析价值的原因。

要注意单位。`tt.addptr` 的输入偏移按元素计，指针对齐按字节计。基址同为 `0x1000`，偏移 3 个 `f32` 到 `0x100C`，3 个 `f16` 到 `0x1006`，3 个 `i8` 到 `0x1003`。Triton 的指针类型本身已能表达元素类型；转到 LLVM 的不透明指针 `!llvm.ptr<1>` 后，`1` 是地址空间，不再说明元素类型。保留原类型有助于调试信息等用途，见 [Triton PR #9002](https://github.com/triton-lang/triton/pull/9002)。

### 少了一条提示，会少读几个元素？

**向量化访存**是用一条指令读写多个元素。假设每线程最多持有 4 个连续 `f32`，一次最多读 128 位，指令要求自然对齐，且整组共用一个真假条件。逐项取最严的上限：

| 连续元素 | 已知组首对齐 | 掩码恒定性 | 该模型每次最多读 |
| --- | --- | --- | --- |
| 8 | 16 字节 | 4 | 4 个 `f32` |
| 8 | 4 字节 | 4 | 1 个，受对齐限制 |
| 8 | 16 字节 | 1 | 1 个，受掩码限制 |

这是教学模型，不是所有 GPU 的硬件上限。多个线程的访问能否合成较少的内存事务，是另一个相关但不同的问题。

```mermaid
flowchart TD
  A[从操作和输入推导] --> C[AxisInfo 按轴汇总保证]
  B[操作上显式保留的提示] --> C
  C --> D[为每个 SSA 值记录分析结果]
  D --> E[选择元素在线程间的布局]
  D --> F[限制单线程读写宽度]
```

`tl.multiple_of`、`tl.max_contiguous`、`tl.max_constancy` 分别提供整除性、连续性、恒定性保证。例如 `tl.multiple_of(stride, 16)` 不会把 17 修正成 16，也不是运行时检查。错误承诺可能导致错误代码。反之，丢掉正确承诺后，若 [AxisInfo.cpp](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Analysis/AxisInfo.cpp) 无法从新表达式恢复它，[访存生成代码](https://github.com/triton-lang/triton/blob/73126ea7149a/third_party/nvidia/lib/TritonNVIDIAGPUToLLVM/LoadStoreOpToLLVM.cpp) 可能只能采用更窄的读取。分析结果通常保存在编译器内部，并非每项都会写回 IR。

## 五、从 tl.where 到 Select + Masked Load

`tl.where(condition, x, y)` 对每个位置做二选一。**广播**（Broadcast）指把标量或长度为 1 的维度扩展到需要的形状，不要求实际复制一份大数组。

```text
condition   真   假   真   假
x           10   20   30   40
y           50   60   70   80
结果        10   60   30   80
```

例如 `tl.where(x > 0, x, 0)` 会把标量 0 广播到所需位置。硬件上可把它想成一个二选一的多路选择器（MUX）。[Python 语义层](https://github.com/triton-lang/triton/blob/73126ea7149a/python/triton/language/semantic.py) 处理类型和形状，[C++ 构建接口](https://github.com/triton-lang/triton/blob/73126ea7149a/python/src/ir.cc) 的 `create_select` 创建 `arith.select`。NVIDIA 的虚拟指令集 PTX 可用 `selp.f32 d, a, b, p` 表示 `d = p ? a : b`，但每个 `where` 不一定都生成这条指令。

选择不是乘加。若 `x=10` 而 `y=NaN`（非数），真条件应返回 10；改成 `1*x + 0*y` 却会得到 NaN。选择也不是短路分支：[tl.where 文档](https://triton-lang.org/main/python-api/generated/triton.language.where.html)明确两侧表达式都会求值。

```python
mask = offsets < N
# 错误：选择结果为 0 并不能阻止越界读取
bad = tl.where(mask, tl.load(X + offsets), 0)
# 正确：让读取本身受掩码约束
good = tl.load(X + offsets, mask=mask, other=0)
```

**掩码**（Mask）是控制对应位置是否访问内存的布尔值。`other` 是不读取时返回的填充值。上面的 `bad` 没有掩码，下面的优化不会修复它。

### 规则实际匹配的是哪张图？

```mlir
%mask = tt.splat %cond : i1 -> tensor<128xi1>
%loaded = tt.load %ptrs, %mask, %old
%result = arith.select %cond, %loaded, %fallback
```

这里 `i1` 是一位布尔量。`select` 用一个标量选择整块数据，读取则将**同一个标量**铺开。图中虚线表示希望新增的输入边。

```dot
digraph Select {
  node [shape=box, style=rounded];
  c [label="%cond : i1",shape=ellipse]; s [label="tt.splat"];
  l [label="tt.load"]; f [label="%fallback",shape=ellipse];
  r [label="arith.select",peripheries=2];
  c -> s -> l; c -> r [label="条件"];
  l -> r [label="真值"]; f -> r [label="假值"];
  f -> l [style=dashed,label="替换 other"];
}
```

| `%cond` | 原读取结果 | 原选择结果 | 改成 `other=%fallback` 后 |
| --- | --- | --- | --- |
| 真 | 内存值 | 内存值 | 内存值 |
| 假 | `%old` | `%fallback` | `%fallback` |

在这条路径上，`%old` 从未成为最终结果。[第 70–113 行](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Dialect/Triton/Transforms/Combine.cpp#L70-L113)从 `arith.select` 的真值反查 `LoadOp`，再从掩码反查 `SplatOp`。若真值中间多了一次加法、掩码是普通逐元素比较、条件只是类型相同而不是同一个 SSA 值，都不满足这条规则。比如读取条件为假、选择条件为真，原结果恰好是 `%old`，不能丢掉它。

### 两个保护条件分别挡住什么错误？

```cpp
if (!loadOp.getResult().hasOneUse() ||
    !DominanceInfo().properlyDominates(falseValue, loadOp))
  return failure();
```

**第一个条件保护其他使用者。** 假设另有 `%another = arith.addf %loaded, %one`。条件为假、旧填充值为 0、新填充值为 10 时，`%another` 会从 1 变成 11。不能因为 `select` 的答案没变，就原地改掉它们共享的读取。

**第二个条件保护新输入的可用性。** 在普通 SSA 控制流中，如果到达某个使用位置的所有路径都必须先经过某个定义，就说定义**支配**该位置。原来填充值只需在 `select` 时可用，现在必须在更早的 `load` 时可用。看一个同块反例：

```mlir
%loaded = tt.load %ptrs, %mask, %zero
%fallback = arith.addf %a, %b
%result = arith.select %cond, %loaded, %fallback
```

把 `%fallback` 填进第一行就是先使用后定义。跨块时更不能只看文本先后：下图中右路能绕开定义到达汇合点。

```mermaid
flowchart TD
  A[入口] --> B[左路定义 fallback]
  A --> C[右路没有该定义]
  B --> D[汇合点执行 load]
  C --> D
```

为什么不把读取移到后面？假设中间有 `tt.store %ptrs, %new`，移动后就可能读到写入后的值。判断两个地址是否可能指向同一片内存叫**别名分析**。这条规则不尝试证明移动安全，而是保留原读取及其位置：

```cpp
rewriter.modifyOpInPlace(loadOp, [&] {
  loadOp.getOtherMutable().assign(falseValue);
});
rewriter.replaceOp(op, loadOp.getResult());
```

第一步只修改 `other`，第二步用读取结果替换选择结果并删除 `select`。没有增加第二次读取。这个实现的历史背景见[保留 volatile 读取的提交](https://github.com/triton-lang/triton/commit/73126ea7149a)：这类读取本身有可观察性，不能随意复制。

## 六、为什么三维乘积沿中间轴求和就是矩阵乘法？

**归约**（Reduce）用一个二元运算把一组元素合成一个结果，例如求和、求最大值。**形状**（Shape）列出各轴长度，**秩**（Rank）是轴的数量，轴从 0 开始编号。

设 `A` 有 M 行 K 列，`B` 有 K 行 N 列。`None` 插入长度为 1 的轴。先忽略浮点舍入，考虑下面的数学表达：

```python
C = tl.sum(A[:, :, None] * B[None, :, :], axis=1)
```

```dot
digraph Matmul {
  node [shape=box, style=rounded];
  a [label="A：M × K × 1"]; b [label="B：1 × K × N"];
  x [label="沿轴 2 广播\n每个 n 都取 A[m,k]"];
  y [label="沿轴 0 广播\n每个 m 都取 B[k,n]"];
  t [label="逐元素乘：M × K × N"];
  c [label="沿轴 1 求和：M × N",peripheries=2];
  a -> x -> t; b -> y -> t; t -> c [label="消去 k"];
}
```

固定输出坐标 `(m,n)`，只让 `k` 变化。左输入不依赖 `n`，右输入不依赖 `m`，所以

$$
T_{mkn}=A_{mk}B_{kn},\qquad C_{mn}=\sum_{k=0}^{K-1}A_{mk}B_{kn}.
$$

拿一行和一列亲手算一次：

```text
A = [1 2 3]      B = [1 2]      C = [22 28]
    [4 5 6]          [3 4]          [49 64]
                     [5 6]

C[1,0] = 4×1 + 5×3 + 6×5 = 4 + 15 + 30 = 49
```

这里 M、N 是输出行列数，K 是每个输出需要累积的乘积数，不是线程数。这个小例子数学上成立，却过不了源码的尺寸检查。

### 从根操作逆着图读六道检查

[第 115–195 行](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Dialect/Triton/Transforms/Combine.cpp#L115-L195)的 `CombineBroadcastMulReducePattern` 找的是非常具体的形状：

1. 归约输入的秩为 3，`axis == 1`。沿轴 2 求和会留下 `[M,K]`。
2. `getSingleCombiner()` 取得简单的合并操作。`tt.reduce` 内部有一段描述如何合并两个部分结果的代码区域（Region）。必须认出浮点加法 `arith.addf`，不能把最大值当求和。`isAddF32` 实际检查位宽 `<= 32`，并非只接受 `f32`。
3. 输入必须直接来自浮点乘法 `arith.mulf`。中间多一条类型转换就不符合这个匹配链。
4. 乘法两边必须直接来自 `tt.broadcast`，并按固定左右顺序匹配。
5. 左侧只改变轴 2，右侧只改变轴 0。规则没有在失败后交换左右重试。
6. 广播后的 `N >= 16` 且 `M >= 16`。此处没有要求 `K >= 16`。`[32,8,32]` 能过这一关，不等于目标 GPU 一定支持该配置。

第五步浓缩在一个双重不等式里：

```cpp
if ((srcShape[i] != dstShape[i]) != (i == axis))
  return false;
```

把左右括号分别起名 `changed` 和 `expected`，就是 `if (changed != expected) return false`。指定轴必须真变，其他轴一律不能变。左侧 `[32,64,1] → [32,64,32]` 的变化向量是 `[假,假,真]`；若源形状为 `[1,64,1]`，变化向量成了 `[真,假,真]`，第 0 轴就失败。

### 创建 Dot，为什么还要准备一块零？

`tt.dot` 在这里计算的是 $D=AB+C$，第三个输入 C 叫**累加器输入**，是继续累加之前已有的值。规则取广播之前的输入，用 `reshape`（保持元素总数、改变形状）分别去掉最后和最前的单例轴，得到 `[M,K]` 和 `[K,N]`。再构造 `[M,N]` 的全零 C：

```cpp
rewriter.replaceOpWithNewOp<DotOp>(
    op, lhs, rhs, newAcc, InputPrecision::IEEE, 0);
```

注意新累加器类型取左输入元素类型，而创建零时使用 `getF32FloatAttr(0)`。仅凭 `<= 32` 那行不能断言所有低位宽组合都能通过操作的合法性验证器（Verifier）。这里以 `f32` 为例。

`M=32,K=64,N=32` 时，三维乘积逻辑上有 65,536 个元素，输出有 1,024 个。原程序未必把三维数组整个写入内存，改写也没有省掉 63/64 的乘法。它让后端明确看到矩阵乘加，有机会选择矩阵专用指令（MMA）或 Tensor Core 计算单元。是否真的选中，要看目标架构、精度和布局。原乘法或广播若还被别处使用，也不会凭空消失。

## 七、两种 Reshape 优化：放宽顺序与删除维度

### 历史规则：为什么只看使用者类型还不够？

GPU 上的**布局**（Layout）描述逻辑元素分散在哪些线程、寄存器中。假设四个执行通道（Lane）各持有两个数：

| 通道 | 0 | 1 | 2 | 3 |
| --- | --- | --- | --- | --- |
| 第一个数 | 1 | 2 | 3 | 4 |
| 第二个数 | 5 | 6 | 7 | 8 |

严格按行展开是 `[1,2,3,4,5,6,7,8]`。如果允许 `[1,5,2,6,3,7,4,8]`，就可能直接利用各通道已有的两个数，减少跨线程交换。是否需要交换取决于目标布局；严格展开也可能零成本。

历史版本的 `CombineReshapeReducePatterns` 不搬任何元素，只在以下条件成立时设置 `allowReorder=true`：原来尚未允许，输出是一维，所有使用者都是归约或直方图（按取值统计出现次数）。

为什么坚持一维？`[[1,2],[3,4]]` 按行求和得 `[3,7]`，换成 `[[1,3],[2,4]]` 就得 `[4,6]`。一维全体求和没有跨组问题。为什么看所有使用者？若还要原样写回内存，位置显然不能乱。

**但即使这两关都过了，结果仍可能错。** 设直方图还有一份掩码，只有掩码为 1 的位置参与统计：

```text
位置                  0  1  2  3
原始数据              0  1  0  1
固定掩码              1  0  1  0     选中 0、0 → 计数 [2,0]
只重排数据            0  0  1  1     选中 0、1 → 计数 [1,1]
同步重排后的掩码      1  1  0  0     选中 0、0 → 计数 [2,0]
```

这里只交换了中间两个元素。直方图不关心**选中之后**的顺序，却依赖**选中之前**数据和掩码的一一对应。多个输入一起归约时也一样，例如同时传入数值和原始下标来寻找最大值的位置。独立重排数值会让下标失去意义。

上游在 [b1c34b00c7f6](https://github.com/triton-lang/triton/commit/b1c34b00c7f6) 删除了这条规则及其注册。这个反例完全不依赖浮点舍入。审查重排时，应先问“哪些输入必须一起移动”，再问“归约顺序是否允许变化”。

### 描述符读取：只删前导的 1

`RankedReduceDescriptorLoads` 名字里也有 Reduce，这次减少的是维度数，没有做数值归约。**张量描述符**（Tensor Descriptor）封装基址、形状、步长等信息，让 `tt.descriptor_load` 一次描述一个块的读取。

```mermaid
flowchart TD
  D[描述符块形状 1 × 1 × 32 × 64] --> A[原读取返回 1 × 1 × 32 × 64]
  A --> B[reshape 为 32 × 64]
  D --> C[改写后读取直接返回 32 × 64]
```

`A[0,0,m,n]` 和 `B[m,n]` 一一对应，因为前两个轴只有坐标 0。代码要求输入直接由描述符读取产生、读取只有一次使用、新秩更小、删掉的前缀全为 1，且 `loadShape.take_back(reshapeRank) == reshapeShape`。

| 原形状 → 新形状 | 结论 |
| --- | --- |
| `[1,1,32,64] → [32,64]` | 可以，尾部完全相同 |
| `[1,32,64] → [16,128]` | 不行，元素数相等但尾部不同 |
| `[32,1,64] → [32,64]` | 不行，删除的是中间轴 |
| `[2,32,64] → [64,64]` | 不行，需要合并非单例轴 |

```cpp
rewriter.modifyOpInPlace(loadDef, [&] {
  loadDef.getResult().setType(reshapeOp.getType());
});
rewriter.replaceOp(reshapeOp, loadDef.getResult());
```

改变的是读取的**返回类型**，描述符本身的块形状没变。若还有第二个使用者，它可能仍期待四维输入。这也解释了为何要检查单次使用。不能把 `setType()` 当成可用于任意操作的转换方法，生产者本身必须支持降秩结果。

## 八、Dot + Add：为什么能移动计算，却不移动读取？

把矩阵沿 K 分两块，有 $AB=A_0B_0+A_1B_1$。用累加器可以写成 `acc = dot(A0,B0,0)`，再写 `acc = dot(A1,B1,acc)`。现在看一个更简单的机会：

```mlir
%d = tt.dot %a, %b, %zero
%bias = arith.mulf %x, %scale
%out = arith.addf %d, %bias
```

若 `%bias` 已经是与输出同形状、同类型的张量，实数运算下 `(AB + 0) + bias` 可以写成 `AB + bias`。这条规则不负责把一个短向量自动广播成矩阵。

[第 250–294 行](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Dialect/Triton/Transforms/Combine.cpp#L250-L294) 用一份模板实现三个实例：普通 `DotOp` 配整数加法或浮点加法，以及 `DotScaledOp` 配浮点加法。后者的乘法输入还带缩放信息，规则不碰缩放，只换累加器。

```mermaid
flowchart TD
  A[从 Add 开始] --> B{右侧是目标 Dot 吗}
  B -->|是| C[选右侧，左侧作新 C]
  B -->|否| D{左侧是目标 Dot 吗}
  D -->|是| E[选左侧，右侧作新 C]
  D -->|否| X[本次不改写]
  C --> F{Dot 仅一次使用且原 C 为零吗}
  E --> F
  F -->|否| X
  F -->|是| G{普通浮点 Dot 且非精确累加参数非零吗}
  G -->|是| X
  G -->|否| H[改 C，移动 Dot，替换 Add 结果]
```

两侧都是目标 Dot 时优先选右边；后续检查失败不会再回头试左边。单次使用避免其他消费者也多加一份偏置。`isZero` 用 `m_Zero()` 或 `m_AnyZeroFloat()` 识别整数零和浮点正负零。若原 C 为 3，乘积为 10，偏置为 5，直接覆盖会把 18 算成 15。

普通浮点路径还要求 `getMaxNumImpreciseAcc() == 0`。这个参数与允许的非精确累加有关。把原本最后才加入的偏置送进累加过程，可能让它也受较低精度的中间累加影响。这个检查只针对 `DotOp + AddFOp`，不是三个实例共有的条件。

### moveBefore 和两种替换 API

```cpp
rewriter.modifyOpInPlace(dotOp, [&] {
  dotOp.getCMutable().assign(isDotLHS ? addOp.getRhs() : addOp.getLhs());
  dotOp->moveBefore(addOp);
});
rewriter.replaceAllUsesWith(addOp, dotOp.getResult());
```

例子里 `%bias` 定义在 `%d` 后面。只改 C 会先用后定义。把 Dot 下移到 Add 紧前方，顺序就变成：

```mlir
%bias = arith.mulf %x, %scale
%d = tt.dot %a, %b, %bias
// 原先读取 %out 的地方现在读取 %d
```

在这个同块例子中，Dot 是不直接读写可变内存的纯计算，输入值确定后就能下移。第五节的 Load 却可能跨过写入，读出另一个数。纯计算也不是随意跨循环、控制流和嵌套区域移动的通行证。

`replaceOp` 替换结果并删除原操作；`replaceAllUsesWith` 只改使用处。后一种情况下，原 Add 可能暂时还在，但已没有人读取它的结果。驱动器可以通过**死代码消除**（DCE）清理这条不再有用且无副作用的操作。

### IEEE 输入不保证逐位相等

第六节创建 Dot 时指定 `InputPrecision::IEEE`，没有主动改用尾数精度较低的 TF32 输入。它约束的是输入精度策略，不规定每一步舍入。融合乘加（FMA）对 `a*b+c` 只舍入一次，先乘再加通常舍入两次。累加起点也会改变结果。

下面不用 GPU 就能试验。Python 的 `struct` 每次把结果写成 `f`，再读回来，模拟本例每一步存成 32 位浮点数：

```python
from struct import pack, unpack

def f32(x):
    return unpack('f', pack('f', x))[0]

p, q, bias = f32(1e20), f32(-1e20), f32(1)
print(f32(f32(p + q) + bias))  # 1.0
print(f32(f32(bias + p) + q))  # 0.0
```

先相消再加 1，能保留 1；先把 1 加到极大的数上，舍入时就丢了它。这是两种求值顺序的反例，不是某块 GPU 的实测结果。上述匹配代码没有逐项核对 FastMath（允许重结合、融合等浮点变换的标志）。要判断具体变换是否符合语言契约，还得结合归约、Dot 的语义和后端实现；不能从 `IEEE` 或参数为 0 推出逐位一致。

## 九、把几条规则连起来，再看编译顺序

假设类型、使用次数和精度检查都通过，且全零累加器已能被零值匹配器识别，可以出现下面的路径：

```mermaid
flowchart TD
  A[两侧广播后逐元素相乘] --> B[沿 K 求和]
  B --> C[加 bias]
  C -->|识别矩阵乘法| D[Dot 以零为初值，再加 bias]
  D -->|重新检查 Add| E[Dot 直接以 bias 为初值]
  E --> F[后端选择布局和指令]
```

`CombineDotAddFPattern` 注册得更早，却能消费稍后才产生的 Dot，因为驱动器会重新调度受影响的操作。注册顺序不是执行时间表。检查形状通常随秩线性增长，遍历所有使用者随使用次数增长；控制流支配分析、常量匹配和重复调度还有各自的成本，不能因此断言整个 Pass 只扫描一次。

再看[该版本 NVIDIA 后端的 `make_ttir`](https://github.com/triton-lang/triton/blob/73126ea7149a/third_party/nvidia/backend/compiler.py)。TTIR 是仍以 Triton 方言表达程序的中间表示。下面省去管理代码：

```python
passes.common.add_inliner(pm)
if capability // 10 < 9:
    passes.ttir.add_rewrite_tensor_descriptor_to_pointer(pm)
passes.common.add_canonicalizer(pm)
passes.ttir.add_combine(pm)
passes.ttir.add_reorder_broadcast(pm)
passes.common.add_cse(pm)
passes.common.add_symbol_dce(pm)
passes.ttir.add_loop_unroll(pm)
```

先内联函数，再按硬件能力决定是否拆开描述符。若读取已经变成普通指针读取，后面的降秩规则就找不到 `DescriptorLoadOp`。规范化可能让常量更容易识别；Combine 之后还有广播重排、公共子表达式消除（CSE，即复用重复计算）、无用符号清理和循环展开。不要把这条流水线的条件照搬到其他后端。

设计自己的加速器编译器时，可以把四个问题分别写进规则审查表：**结构匹配了吗？改写合法吗？目标机器值得这么做吗？要保留哪些信息？** 例如矩阵乘法识别可以在划定不可拆分的硬件执行阶段之前做；重排元素、改变累加次序、降低输入精度则是三种不同权限，不能用一个“允许优化”开关代替。

## 十、动手调试：只改一个条件，预测哪条检查失败

在已构建的 Triton 源码目录中，先确认版本，再找到生成文件。`build` 替换成实际构建目录。`triton-opt` 是对文本 IR 单独运行 Pass 的命令行工具。

```bash
git rev-parse --short HEAD
find build -name TritonCombine.inc
rg --no-ignore -n 'CombineAddPtrPattern|isAddPtrOffsetCombinable' build -g '*.inc'
```

将下面的完整例子保存为 `offset.mlir`。用返回值让指针保持有用，避免整段测试被当作死代码删掉。

```mlir
module {
  tt.func @offset(%p: !tt.ptr<f32>) -> !tt.ptr<f32> {
    %a = arith.constant 100 : i32
    %b = arith.constant 200 : i32
    %inner = tt.addptr %p, %a : !tt.ptr<f32>, i32
    %out = tt.addptr %inner, %b : !tt.ptr<f32>, i32
    tt.return %out : !tt.ptr<f32>
  }
}
```

```bash
triton-opt offset.mlir --triton-combine \
  --mlir-print-ir-before-all --mlir-print-ir-after-all

# 再按同版本官方测试文件顶部的 RUN 行运行回归用例
triton-opt test/Triton/combine.mlir -canonicalize -triton-combine \
  | FileCheck test/Triton/combine.mlir
```

`FileCheck` 按测试注释中的 `CHECK` 约束核对输出。先找合并后是否只剩一次 `tt.addptr`，再看加法是否已折叠成 300。把两个常量改成 `2147483647` 和 `1`，预测这次 `sadd_ov` 会报告什么。以下是按该版本源码推导的对照实验，不是运行日志：

| 改动 | 应观察的位置 | 预期 |
| --- | --- | --- |
| 两个偏移都换成动态 `i32`，再都换成 `i64` | `isAddPtrOffsetCombinable` | 前者缺少证明，后者走等宽分支 |
| 把填充值定义挪到读取之后 | `properlyDominates` | 拒绝原地修改读取 |
| 给读取增加另一个有效用途 | `hasOneUse` | 不能改变其他用途看到的值 |
| M 从 32 改成 8，配套更新形状 | `CombineBroadcastMulReducePattern` | 卡在尺寸门槛 |
| 增加写回展开结果的操作 | 历史版 `CombineReshapeReducePatterns` | 不允许重排 |
| 将前导单例轴移到中间 | `RankedReduceDescriptorLoads` | 前缀检查失败 |
| 把 Dot 的原 C 改成非零常量 | `isZero` | 保留外层加法 |

调试时优先对照同一提交的 [combine.mlir](https://github.com/triton-lang/triton/blob/73126ea7149a/test/Triton/combine.mlir)。若命令行工具带调试日志，可以追加 `--debug-only=greedy-rewriter`，区分“没有匹配过”和“匹配成功后又被其他规则改写”。

## 延伸阅读

- 想读懂下一份 `.td`：先看 [TableGen 语言参考](https://llvm.org/docs/TableGen/ProgRef.html)和 [MLIR 声明式重写](https://mlir.llvm.org/docs/DeclarativeRewrites/)，再把生成的 `.inc` 与 [RewriterGen.cpp](https://github.com/llvm/llvm-project/blob/main/mlir/tools/mlir-tblgen/RewriterGen.cpp) 对照。
- 想跟踪指针分析：从 [AxisInfo.h](https://github.com/triton-lang/triton/blob/73126ea7149a/include/triton/Analysis/AxisInfo.h) 的分组定义读到 [Coalesce.cpp](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Dialect/TritonGPU/Transforms/Coalesce.cpp) 的布局选择。
- 想知道 Dot 最终跑在哪里：从 [TritonOps.td](https://github.com/triton-lang/triton/blob/73126ea7149a/include/triton/Dialect/Triton/IR/TritonOps.td) 的操作定义读到 [AccelerateMatmul.cpp](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Dialect/TritonGPU/Transforms/AccelerateMatmul.cpp)。

回到开头的两次指针偏移。TableGen 描述要找的两条边，`getDefiningOp()` 帮我们沿边找到生产者，`APInt` 判断合并是否会改变地址，最后才是替换和迁移属性。下次看见一段很短的 `replaceOp`，不妨把前面的 `return failure()` 逐个遮住：**删掉哪一行，会让哪一个具体输入算错？** 这是读懂优化规则最快的切入点。
