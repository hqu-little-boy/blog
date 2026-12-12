---
author: hqu-little-boy
pubDatetime: 2026-12-12T15:21:00Z
modDatetime: 2026-12-12T15:47:00Z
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

### 2.1 先分清眼前是哪一种语言

打开 `Combine.td`，最难的地方是同一行里混着三个层次的语法。先把下面四行并排看，它们描述的是同一类操作，却在回答不同的问题：

| 看到的写法 | 在哪里出现 | 读成什么 |
| --- | --- | --- |
| `def TT_AddPtrOp : TT_Op<"addptr", ...>` | `TritonOps.td` | 定义一种操作，它有哪些输入、结果和约束？ |
| `(TT_AddPtrOp $ptr, $idx0)` | `Combine.td` 的源模式 | 我想找这种操作的一次出现，给两个输入起什么名字？ |
| `%inner = tt.addptr %p, %a` | 用户程序的 IR | 这一次计算具体用了哪两个值？ |
| `inner.getOffset()` | 编译器的 C++ | 我已经拿到这条操作，如何取出偏移？ |

遇到陌生符号，可以先问它属于哪一列。比如在 C++ 里搜索一个叫 `TT_AddPtrOp` 的类很可能走错方向：它是 TableGen 的记录名，生成的 C++ 类名是 `mlir::triton::AddPtrOp`，IR 中打印的是 `tt.addptr`。

### 2.2 从 class、def 到一条具体记录

**TableGen** 是 LLVM 用来描述结构化记录并生成代码的语言，源文件后缀是 `.td`。先看一个与编译无关的例子：

```text
class Tile<int rows, int cols> {
  int Rows = rows;
  int Cols = cols;
}
def Small : Tile<16, 32>;
```

`class` 定义记录的结构，`def` 定义具体记录，冒号表示继承，尖括号传参数，分号结束定义。`Small.Rows` 是 16。这里没有在 GPU 上创建任何对象。

如果有 `llvm-tblgen`，把例子存成 `tile.td`，运行 `llvm-tblgen -print-records tile.td`。在输出的 `Defs` 部分能看到如下内容（略去注释）：

```text
def Small {
  int Rows = 16;
  int Cols = 32;
}
```

`rows`、`cols` 是构造记录时使用的形参，`Rows`、`Cols` 是最终留在记录上的字段。调用 `-print-records` 就像看一张已经填好的表。换一个代码生成器读取这张表，就可以生成别的东西。**记录描述数据，读取记录的程序决定怎么用它。**

再来看 Triton 文件开头的三行：

```text
include "mlir/Dialect/Arith/IR/ArithOps.td"
include "triton/Dialect/Triton/IR/TritonOps.td"
include "mlir/IR/PatternBase.td"
```

它们分别带来算术操作的定义、Triton 操作的定义，以及 MLIR 的 **DRR**（Declarative Rewrite Rules，声明式重写规则）基础设施。TableGen 自身认识 `class`、`def`、`dag`、`list`，但并不知道什么是指针加法，也不知道要把哪个结果替换成哪个结果。看不懂某个名字时，先沿这三条 `include` 找到定义。

### 2.3 第一遍只划分参数，不读括号内部

下面是 Triton 的规则，调整了换行。试着先用手遮住每对括号里的内容，只找最外层的逗号：

```text
defvar DefOverflow = ConstantEnumCase<Arith_IntegerOverflowAttr, "none">;

def CombineAddPtrPattern : Pat<
  (TT_AddPtrOp:$src (TT_AddPtrOp $ptr, $idx0), $idx1),
  (TT_AddPtrOp:$dest $ptr, (Arith_AddIOp $idx0, $idx1, DefOverflow)),
  [(Constraint<CPred<"isAddPtrOffsetCombinable($0, $1)">> $idx0, $idx1)],
  [(CopyDiscardableAttrs $src, $dest)]
>;
```

```text
def CombineAddPtrPattern : Pat<
    ( ... ),     // 一个 dag
    ( ... ),     // 一个 dag
    [ ( ... ) ], // 一个列表，含一个 dag
    [ ( ... ) ]  // 另一个列表，含一个 dag
>;
```

怎么知道这四个位置各是什么意思？不要猜，直接去 [PatternBase.td](https://github.com/llvm/llvm-project/blob/b010a18d2b648cab83c83967ff26b8fde11acdc6/mlir/include/mlir/IR/PatternBase.td) 看 `Pat` 的形参。下面以本机 MLIR 23 的定义为例：

```text
class Pat<dag pattern, dag result, list<dag> preds = [],
  list<dag> supplemental_results = [],
  dag benefitAdded = (addBenefit 0)> :
  Pattern<pattern, [result], preds, supplemental_results, benefitAdded>;
```

把它当成刚才的 `Tile`，逐个代入：

| 形参类型和名字 | 这里传入的值 | 生成器怎样使用 |
| --- | --- | --- |
| `dag pattern` | 外层 `TT_AddPtrOp:$src` | 从哪个根开始，沿哪些边匹配 |
| `dag result` | 外层 `TT_AddPtrOp:$dest` | 用什么结果替换根 |
| `list<dag> preds` | 含 `Constraint` 的列表 | 额外检查，任一不满足就放弃 |
| `list<dag> supplemental_results` | 含 `CopyDiscardableAttrs` 的列表 | 新结果造好后，替换旧根前做什么 |
| `dag benefitAdded` | 没有写，取默认 `(addBenefit 0)` | 调整规则收益值 |

最后一行 `Pattern<pattern, [result], ...>` 解释了为什么同时存在 `Pat` 和 `Pattern`：基类接收结果模式的列表，`Pat` 替我们把一个结果模式包成列表。**一个结果模式不等于只创建一条操作。** 本例第二个参数里嵌套着整数加法，总共要创建两条操作。

收益值（Benefit）是驱动器给竞争规则排序的权重，不是节省的时钟周期。这里源模式有两个操作，默认收益为 2，再加 0 仍是 2。稍后我们会在生成的构造函数里看到这个 2。

### 2.4 第二遍读源模式：谁使用了谁的结果？

TableGen 的 `dag` 是描述有向无环图的值类型。圆括号里的第一个名字叫操作符，**它和第一个参数之间没有逗号**，其余参数用逗号分开。先用假想的 `Add` 和 `Mul` 练习：

| 前缀写法 | 改写成函数调用的样子 | 乘法结果用在哪里 |
| --- | --- | --- |
| `(Add $a, $b)` | `Add(a,b)` | 没有乘法 |
| `(Add (Mul $a, $b), $c)` | `Add(Mul(a,b),c)` | 加法的第 0 个输入 |
| `(Add $a, (Mul $b, $c))` | `Add(a,Mul(b,c))` | 加法的第 1 个输入 |

这种翻译只是读法，TableGen 没有真的调用 `Add()`。类似地，把源模式缩进到每行一个输入：

```text
(TT_AddPtrOp:$src                 // 根：外层 addptr
    (TT_AddPtrOp $ptr, $idx0),    // 根的第 0 个输入：另一条 addptr 的结果
    $idx1)                        // 根的第 1 个输入：这次偏移
```

这里有两个不同的阅读方向：

1. **从内向外读计算。** 先算 `inner = addptr(ptr, idx0)`，再算 `src = addptr(inner, idx1)`。
2. **从外向内读匹配。** 驱动器先给出外层 `op0`。取它的第 0 个输入，反查定义者 `op1`。若不存在定义者，或定义者不是 `tt.addptr`，立即失败。

括号嵌套描述的是 SSA 数据依赖，不要求两条操作相邻，也不表示 `op1` 在 `op0` 的代码块里。甚至 `op0` 这个编号都是按匹配视角命名的：它是**后**算出来的外层操作。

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

### 2.5 这两个输入为什么一个是指针，一个是偏移？

只看 `$ptr` 的名字没法证明它一定是指针。把它换成 `$banana` 并一致地修改引用，匹配含义并不会变。真正规定参数位置的是 **ODS**（Operation Definition Specification，操作定义规范）。它也是用 TableGen 写的。打开 [TritonOps.td 第 196 行](https://github.com/triton-lang/triton/blob/73126ea7149a/include/triton/Dialect/Triton/IR/TritonOps.td#L196-L209)，把暂时无关的特征列表折叠起来：

```text
def TT_AddPtrOp : TT_Op<"addptr", /* 省略特征列表 */ ...> {
    let arguments = (ins TT_PtrLike:$ptr, TT_IntLike:$offset);
    let results = (outs TT_PtrLike:$result);
    let assemblyFormat = "$ptr `,` $offset attr-dict `:` type($result) `,` type($offset)";
    let hasFolder = 1;
}
```

`let` 为继承的字段设置值。`ins`、`outs` 是描述输入、输出列表的 DAG 操作符。`TT_PtrLike` 和 `TT_IntLike` 限制可接受的类型，分别对应指针类和整数类；`:$ptr`、`:$offset` 是给这两个位置起的**接口名**。因此同一个类可以提供 `getPtr()` 和 `getOffset()`。

`assemblyFormat` 是打印、解析文本 IR 的格式说明。反引号围住字面标点，`attr-dict` 放尚未单独打印的属性，`type(...)` 打印类型。把这一行和实际 IR 对齐：

```text
格式：$ptr  `,`  $offset  attr-dict  `:`  type($result)  `,`  type($offset)
实例：%p     ,   %a                   :   !tt.ptr<f32>    ,   i32
```

空的属性字典不显示。`hasFolder = 1` 表示这个操作提供折叠接口，并没有说“任何两个 addptr 都能折叠”。本节讨论的组合规则在另一个文件里，触发条件也不同。

注意三个作用域：ODS 的 `$offset` 属于操作定义；DRR 的 `$idx0` 与 `$idx1` 属于这一条重写规则；IR 的 `%a` 与 `%b` 属于正在编译的程序。**同一个 ODS 输入位置，可以在规则的不同节点上绑定到不同的值。**

```dot
digraph Bindings {
  node [shape=box, style=rounded];
  schema [label="ODS：TT_AddPtrOp 的输入组 1\noffset / getOffset()"];
  inner [label="内层 op1\n规则名 $idx0"];
  outer [label="外层 op0\n规则名 $idx1"];
  a [label="本次匹配的 %a", shape=ellipse];
  b [label="本次匹配的 %b", shape=ellipse];
  schema -> inner [label="用在内层"];
  schema -> outer [label="用在外层"];
  inner -> a; outer -> b;
}
```

那 `TT_AddPtrOp:$src` 中的冒号呢？它命名的是这个节点，不会让 `tt.addptr` 多出一个输入。内层没有写 `:$inner`，因为规则不需要再次按名引用它。匹配器仍然得找到这条操作，才能拿到 `$ptr` 和 `$idx0`。

### 2.6 第三遍读结果模式：为何两个操作数后面还有一项？

```text
(TT_AddPtrOp:$dest
    $ptr,
    (Arith_AddIOp $idx0, $idx1, DefOverflow))
```

同样的括号在结果位置意味着创建操作。这里 `$ptr` 是**复用**刚才捕获的值，不是重新分配指针。`$dest` 则在创建新操作时才绑定。按依赖顺序，先造 `arith.addi`，再把它的结果交给 `tt.addptr`。

问题在于：加法只加两个数，为什么 `Arith_AddIOp` 后有三个参数？查 [ArithOps.td](https://github.com/llvm/llvm-project/blob/b010a18d2b648cab83c83967ff26b8fde11acdc6/mlir/include/mlir/Dialect/Arith/IR/ArithOps.td) 时别只读 `def Arith_AddIOp` 那几行；沿冒号找到 `Arith_IntBinaryOpWithOverflowFlags`，可以看到类似下面的输入定义：

```text
Arguments<(ins
    Arith_SignlessIntegerOrIndexLike:$lhs,
    Arith_SignlessIntegerOrIndexLike:$rhs,
    DefaultValuedAttr<Arith_IntegerOverflowAttr,
      "::mlir::arith::IntegerOverflowFlags::none">:$overflowFlags)>
```

前两项是 SSA 操作数。第三项是有默认值的枚举**属性**（Attribute，即附在操作上的静态信息），用来描述整数溢出的语义。规则前面的 `defvar` 给一段可复用的 TableGen 表达式起名：

```text
defvar DefOverflow = ConstantEnumCase<Arith_IntegerOverflowAttr, "none">;
```

`ConstantEnumCase` 让生成器构造枚举的固定取值。`DefOverflow` 不带 `$`，因为它不从待匹配的 IR 中捕获。它既不是第三个加数，也不是让程序在运行时计算一个 `overflow` 布尔值。看三种文本形式：

```mlir
%r0 = arith.addi %a, %b : i32
%r1 = arith.addi %a, %b overflow<nsw> : i32
%r2 = arith.addi %a, %b overflow<nuw> : i32
```

三行都有两个输入。第一行就是本规则要创建的默认形式。

`none` 表示不附加无回绕承诺。普通 `arith.addi` 只保留给定位宽的低位；`nsw` 和 `nuw` 分别承诺不会发生有符号和无符号回绕，违反承诺的结果是 `poison`（会传播的无效值），并不会自动加宽或报运行时错误。**不加承诺也不等于合并就安全**，第三个参数正要检查这一点。

### 2.7 第四遍读约束：三个连续的右括号分别关掉什么？

把最难读的一行展开。下面只是排版变化，没有改动符号：

```text
[                                            // ① 列表开始
  (                                          // ② 一个约束 DAG
    Constraint<                              // ③ 临时构造一条约束记录
      CPred<                                 // ④ 构造一个 C++ 谓词记录
        "isAddPtrOffsetCombinable($0, $1)"   // ⑤ 字符串内容
      >                                      // 结束 CPred
    >                                        // 结束 Constraint
    $idx0, $idx1                             // 传给该 DAG 操作符的两个实参
  )
]
```

`Constraint<...>` 在这个位置产生一条匿名记录，整个记录充当 DAG 的操作符。`$idx0` **不在** `Constraint<...>` 的尖括号里，它是外层圆括号中的实参。这和 `(TT_AddPtrOp $ptr, $idx0)` 是同一种语法。字符串里面的圆括号则属于未来的 C++ 函数调用，TableGen 不会在这一步调用它。

如果仍觉得嵌套难读，先把匿名记录提取出来，给它起一个名字：

```text
def CanCombine : Constraint<CPred<"isAddPtrOffsetCombinable($0, $1)">>;
// 原规则的第三个参数可以写成：
[(CanCombine $idx0, $idx1)]
```

`CPred` 包装一个 C++ 谓词，即返回真假的表达式。`$0`、`$1` 按**这个约束的实参顺序**替换，分别对应 `$idx0`、`$idx1`，不是根操作的第 0、1 个输入。根的第 0 个输入其实是 `%inner`！

再用一组不对称的数字做追踪。假设 `%a` 是 100，`%b` 是 200。在这次匹配中：

| 层次 | 位置 0 | 位置 1 |
| --- | --- | --- |
| 根操作 `tt.addptr` 的操作数 | `%inner` | `%b` |
| 约束 DAG 的实参 | `$idx0` | `$idx1` |
| 谓词字符串里的占位符 | `$0` | `$1` |
| 生成代码传给函数的 SSA 值 | `%a` | `%b` |
| 若常量提取成功，得到的整数 | 100 | 200 |

前四行里没有哪一步把字符串拼成 `isAddPtrOffsetCombinable(100, 200)`。生成器工作时还没见过用户程序。它只生成**将来如何取得两个 Value** 的 C++ 表达式，等编译用户程序时才可能读出 100 和 200。

### 2.8 第五遍读附加动作：为什么 $0 又变了？

```text
[(CopyDiscardableAttrs $src, $dest)]
```

返回文件头，这次找的是 `def CopyDiscardableAttrs`。下面是实际定义，保留字符串中的转义：

```text
def CopyDiscardableAttrs: NativeCodeCallVoid<
  "$1.getOwner()->setDiscardableAttrs(triton::filterDiscardableAttrs($0.getOwner(), "
  "{\"tt.divisibility\", \"tt.contiguity\", \"tt.constancy\", \"tt.pointee_type\"}))">;
```

两段相邻的字符串拼成一段 C++ 文本，`\"` 让双引号成为文本内容，最终 C++ 看到的是 `"tt.divisibility"`。这次调用的第 0 个实参是 `$src`，第 1 个实参是 `$dest`。**每个调用单独编号**，前一个 `CPred` 的 `$0` 不会沿用到这里。

```cpp
// 先把两个占位符用有意义的名字代替
Operation *oldRoot = srcResult.getOwner();
Operation *newRoot = destResult.getOwner();
auto attrs = triton::filterDiscardableAttrs(oldRoot, {
    "tt.divisibility", "tt.contiguity", "tt.constancy", "tt.pointee_type"});
newRoot->setDiscardableAttrs(attrs);
```

先读最内层：`getOwner()` 从操作结果 `OpResult` 找到产生它的操作。`filterDiscardableAttrs` 按允许名单筛选**旧根已经有的**属性，并不会凭空为新根推导四个保证。最外层的 `setDiscardableAttrs` 将筛选结果写到新根上。为什么不从内层复制，第四节会算一遍。

| 扩展点 | 生成代码需要什么 | 本例中的用途 |
| --- | --- | --- |
| `CPred` | 可以作为真假条件的表达式 | 决定能否安全合并偏移 |
| `NativeCodeCall` | 原生 C++ 表达式，通常要消费其返回结果 | 例如为新操作计算一个属性 |
| `NativeCodeCallVoid` | 不需要拿返回值替换 SSA 结果的动作 | 给已创建的操作设置属性 |

若把属性复制放在匹配阶段，`$dest` 还不存在；若等删除旧根后再执行，`$src` 所属的操作已经失效。第四个参数的位置表达了一个实实在在的生命周期要求。

### 2.9 字符串里的 C++ 到底从哪里来？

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

可以把预处理后的文件想象成下面的样子。**编译单元**就是把一个 `.cpp` 的头文件等展开以后，一起交给 C++ 编译器处理的内容。

```cpp
// 从 DiscardableAttributes.h 看到 filterDiscardableAttrs 的声明
namespace mlir::triton {
namespace {
  bool isAddPtrOffsetCombinable(Value first, Value second) {
    // 开发者手写的函数体，见第三节
  }
  // 从这里开始原本是 #include "TritonCombine.inc"
  struct CombineAddPtrPattern : public ::mlir::RewritePattern {
    // 生成的 matchAndRewrite 可以直接调用上面的函数
  };
} // 匿名命名空间
} // namespace mlir::triton
```

只要调用点能看到正确声明，C++ 并不要求函数体必须写在前面。这里恰好把本地辅助函数的定义放在 `.inc` 之前。`add_public_tablegen_target` 创建生成目标，`TritonTransforms` 对该目标的构建依赖确保在编译 `.cpp` 前已有 `.inc`。**构建顺序**解决文件何时存在，**C++ 名字查找**解决文件展开后能否找到函数，别混为一谈。

### 2.10 动手生成两份输出：先看记录，再看 C++

本节用 Triton `73126ea7149a` 的 `.td` 和 Ubuntu LLVM **23.1.8** 实际运行了下面两个生成器。Triton 自身指定的 LLVM 提交见 [llvm-info.json](https://github.com/triton-lang/triton/blob/73126ea7149a/cmake/llvm-info.json)；这里是独立的代码生成实验，不是用发行版 LLVM 构建了整套 Triton。不同版本的局部变量名、生成接口和诊断文案可能变化。

从 Triton 源码根目录运行。`-I` 提供搜索 `include` 文件的根目录，`-o` 指定输出。两次输入完全相同，只是请求的输出不同：

```bash
LLVM=/usr/lib/llvm-23   # 换成本机 LLVM 安装目录
TD=lib/Dialect/Triton/Transforms/Combine.td
OUT=$(mktemp -d)
"$LLVM/bin/mlir-tblgen" --version
"$LLVM/bin/mlir-tblgen" -I include -I "$LLVM/include" \
  -print-records "$TD" -o "$OUT/records.txt"
"$LLVM/bin/mlir-tblgen" -I include -I "$LLVM/include" \
  -gen-rewriters "$TD" -o "$OUT/TritonCombine.inc"
rg -A 6 '^def CombineAddPtrPattern ' "$OUT/records.txt"
rg -n 'Match|Rewrite|idx0|idx1|replaceOp' "$OUT/TritonCombine.inc"
```

第一份输出很适合检查自己对 `Pat` 形参的理解。下面的 `anonymous_942` 和 `anonymous_947` 是这次生成的编号，不应依赖其具体数字：

```text
def CombineAddPtrPattern {  // Pattern Pat
  dag sourcePattern = (TT_AddPtrOp:$src (TT_AddPtrOp ?:$ptr, ?:$idx0), ?:$idx1);
  list<dag> resultPatterns = [(TT_AddPtrOp:$dest ?:$ptr, (Arith_AddIOp ?:$idx0, ?:$idx1, anonymous_942))];
  list<dag> constraints = [(anonymous_947 ?:$idx0, ?:$idx1)];
  list<dag> supplementalPatterns = [(CopyDiscardableAttrs ?:$src, ?:$dest)];
  dag benefitDelta = (addBenefit 0);
}
```

此处 `?:$idx0` 里的 `?` 是 TableGen 的未指定值标记，后面仍保留了参数名。它不是说运行时的整数一定未知。`resultPatterns` 已经是列表，`benefitDelta` 已经填好默认值。如果你困惑“为什么原来只有四个参数，生成器却能读到第五项”，答案就在这里。

### 2.11 打开真正的 TritonCombine.inc，按执行顺序跟一次

接下来用同一个例子跟踪第二份输出。下面按生成文件行号节选，部分长行换行、略去诊断和未使用变量标记。不要先从头读模板类型，先在编辑器里搜 `// Match`、`// Rewrite`、`replaceOp` 三个路标。

#### 第 13–23 行：驱动器给了我们什么？

```cpp
struct CombineAddPtrPattern : public ::mlir::RewritePattern {
  CombineAddPtrPattern(::mlir::MLIRContext *context)
      : ::mlir::RewritePattern("tt.addptr", 2, context,
                               {"arith.addi", "tt.addptr"}) {}
  ::llvm::LogicalResult matchAndRewrite(::mlir::Operation *op0,
      ::mlir::PatternRewriter &rewriter) const override {
    ::mlir::Operation::operand_range idx1(op0->getOperands());
    ::mlir::Operation::operand_range idx0(op0->getOperands());
    ::mlir::Operation::operand_range ptr(op0->getOperands());
    ::mlir::triton::AddPtrOp src;
    ::llvm::SmallVector<::mlir::Operation *, 4> tblgen_ops;
```

这里能验证三个猜想：根确实是 `tt.addptr`；刚才算出的收益 2 出现在构造函数里；花括号列出可能生成的两种操作。真正传进 `matchAndRewrite` 的只有一个候选 `op0` 和重写工具，没有人预先把内层操作作为第二个参数传进来。

还有两个容易误读的地方：

- `idx0`、`idx1`、`ptr` 的实际 C++ 类型是 `operand_range`，即一段操作数的视图，不是三个整数，也不是三个裸 `Value`。初始化时它们暂时都指向根的全部输入，**后续赋值才完成绑定**。
- `src` 的存储类型是 `AddPtrOp`，不是一个名为 `src` 的 `Value` 变量。前面把 `$src` 读成 `%out` 便于推理；真正生成代码时，生成器保存操作包装对象，在需要结果的位置再取出结果。

#### 第 25–46 行：一对嵌套括号怎样变成一次反向查询？

```cpp
tblgen_ops.push_back(op0);
auto castedOp0 = ::llvm::dyn_cast<::mlir::triton::AddPtrOp>(op0);
src = castedOp0;
{
  auto *op1 = (*castedOp0.getODSOperands(0).begin()).getDefiningOp();
  // 此处省略：若 op1 为空，报告没有定义该输入的操作并返回
  auto castedOp1 = ::llvm::dyn_cast<::mlir::triton::AddPtrOp>(op1);
  // 此处省略：若类型不是 AddPtrOp，报告类型不匹配并返回
  ptr = castedOp1.getODSOperands(0);
  idx0 = castedOp1.getODSOperands(1);
  tblgen_ops.push_back(op1);
}
idx1 = castedOp0.getODSOperands(1);
```

最难读的那一行可以一刀一刀切开：

```cpp
auto group = castedOp0.getODSOperands(0); // 第 0 组输入，本例只有 %inner
auto it = group.begin();                  // 指向组首的迭代器
mlir::Value outerPtr = *it;               // 解引用，取出 %inner
mlir::Operation *op1 = outerPtr.getDefiningOp(); // 找到产生 %inner 的操作
```

为什么不直接返回 `Value`？ODS 支持可选输入和可变数量输入，一个逻辑位置可能对应零个、一个或多个实际操作数，所以通用生成器使用“组”。本例 ODS 明确规定每组恰有一个值，才可以直接解引用组首。不要对任意可选组照抄这个写法。

沿着调试器走，应该出现这张表：

| 停在哪条语句之后 | 现在能确定什么 |
| --- | --- |
| `src = castedOp0` | `src` 包装产生 `%out` 的外层操作 |
| `op1 = ...getDefiningOp()` | `op1` 指向产生 `%inner` 的操作，此时还未验证类型 |
| `castedOp1` 检查通过 | 内层确实是 `tt.addptr`，可以按其 ODS 取输入 |
| `ptr = ...` | `ptr` 是只含 `%p` 的范围 |
| `idx0 = ...` | `idx0` 是只含 `%a` 的范围 |
| `idx1 = ...` | `idx1` 是只含 `%b` 的范围 |

#### 第 47–51 行：字符串终于成了函数调用

```cpp
if (!((isAddPtrOffsetCombinable((*idx0.begin()), (*idx1.begin()))))) {
  return rewriter.notifyMatchFailure(op0, [&](::mlir::Diagnostic &diag) {
    diag << "entities 'idx0, idx1' failed to satisfy constraint: ''";
  });
}
```

现在能精确回答文章开头的问题：`$0` 替换成 `(*idx0.begin())`，`$1` 替换成 `(*idx1.begin())`。两个表达式各自从范围中取出一个 SSA 值。字符串中的函数名原样留下，真正检查整数位宽的是手写 C++。`notifyMatchFailure` 让驱动器有机会记录未匹配原因，不是说用户写的 IR 一定非法。

```mermaid
flowchart TD
  A[候选根 op0 是 addptr] --> B{第 0 个输入有定义操作吗}
  B -->|没有| X[结构失败：可能是块参数]
  B -->|有| C{定义操作也是 addptr 吗}
  C -->|不是| Y[结构失败：生产者类型不同]
  C -->|是| D[绑定 ptr、idx0、idx1]
  D --> E{偏移可以安全合并吗}
  E -->|否| Z[约束失败：例如 i32 加法溢出]
  E -->|是| F[进入 Rewrite 创建新操作]
```

#### 第 53–76 行：为什么先造加法，后造指针？

代码先用 `getFusedLoc` 合并两条旧操作的源位置，便于后面诊断“这条新操作来自哪里”。然后进入两个独立的花括号作用域，里面都叫 `tblgen_values`，但它们是两个不同的临时列表。`SmallVector<T, 4>` 是小规模时能就地保存元素的动态数组，4 不是输入数量上限。

```cpp
// 第一段：Arith_AddIOp $idx0, $idx1, DefOverflow
::llvm::SmallVector<::mlir::Value, 4> tblgen_values;
::mlir::arith::AddIOp::Properties tblgen_props;
tblgen_values.push_back((*idx0.begin()));
tblgen_values.push_back((*idx1.begin()));
// 此处略去长类型转换：将 IntegerOverflowFlags::none 写入
// tblgen_props.overflowFlags
tblgen_AddIOp_0 = ::mlir::arith::AddIOp::create(
    rewriter, odsLoc, tblgen_values, tblgen_props);
```

只有两个 `push_back`。第三个 DAG 参数进了 `Properties`（操作固有字段的存储结构），没有进入 SSA 操作数列表。这就是 2.6 节从 ODS 推断的结论。

```cpp
// 第二段：TT_AddPtrOp:$dest $ptr, (Arith_AddIOp ...)
::llvm::SmallVector<::mlir::Value, 4> tblgen_values;
::mlir::triton::AddPtrOp::Properties tblgen_props;
tblgen_values.push_back((*ptr.begin()));
tblgen_values.push_back((*tblgen_AddIOp_0.getODSResults(0).begin()));
::llvm::SmallVector<::mlir::Type, 4> tblgen_types;
for (auto v: castedOp0.getODSResults(0)) {
  tblgen_types.push_back(v.getType());
}
dest = ::mlir::triton::AddPtrOp::create(
    rewriter, odsLoc, tblgen_types, tblgen_values, tblgen_props);
```

在源模式中，括号嵌套生成了 `getDefiningOp()`；在结果模式中，同样的嵌套生成了 `getODSResults(0)` 再 `push_back`。前者查已有的边，后者接一条新边。`tblgen_types` 取自旧根的结果类型，而不是 `arith.addi` 的整数类型。

#### 第 78–84 行：属性复制时，$src 到底是什么？

```cpp
for (auto v: ::llvm::SmallVector<::mlir::Value, 4>{ dest.getODSResults(0) }) {
  tblgen_repl_values.push_back(v);
}
(*dest.getODSResults(0).begin()).getOwner()->setDiscardableAttrs(
    triton::filterDiscardableAttrs(
        (*src.getODSResults(0).begin()).getOwner(),
        {"tt.divisibility", "tt.contiguity", "tt.constancy", "tt.pointee_type"}));
rewriter.replaceOp(op0, tblgen_repl_values);
return ::mlir::success();
```

这里出现一个看似绕远的往返：`src` 已经包装了操作，为什么先取结果，再 `getOwner()` 回去？因为 DRR 在这个原生调用的参数位置展开的是**结果表达式**，而 `filterDiscardableAttrs` 需要的却是**操作指针**。前半段由生成器补上，后半段 `.getOwner()` 是 Triton 作者写进 `.td` 的。把两种来源在心里分开，就不难读了。

最后还有一个 `populateWithGenerated` 辅助函数，可以批量注册生成的规则。文件里有这个函数，不等于 Pass 一定调用了它。本文版本的 `runOnOperation()` 使用的是显式的 `patterns.add<CombineAddPtrPattern>(context)`。

### 2.12 收起生成器细节，自己写一遍

把范围、临时数组、源位置和诊断隐藏后，下面是便于记忆的 C++ 伪代码。**实际执行顺序是第 1 个参数 → 第 3 个 → 第 2 个 → 第 4 个 → 替换根**：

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

### 2.13 两个最小实验：哪些错误由谁发现？

复制 `Combine.td` 到刚才的临时目录，每次只改一处。用副本做实验，不要改生成的 `.inc`，下一次构建会覆盖它。

```bash
cp "$TD" "$OUT/Probe.td"
# 用编辑器改 Probe.td 后，每次重新运行下面两行
"$LLVM/bin/mlir-tblgen" -I include -I "$LLVM/include" \
  -gen-rewriters "$OUT/Probe.td" -o "$OUT/Probe.inc" && \
  rg 'isAddPtrOffsetCombinable' "$OUT/Probe.inc"
```

**实验 A：只把约束末尾的 `$idx0, $idx1` 换成 `$idx1, $idx0`。** 不改源模式，也不改字符串。两次生成结果中，函数调用分别是：

```cpp
isAddPtrOffsetCombinable((*idx0.begin()), (*idx1.begin()))
isAddPtrOffsetCombinable((*idx1.begin()), (*idx0.begin()))
```

这次检查碰巧是对称的，交换参数未必会改变最终 IR。只比较优化结果很容易误以为没有变化，对比 `.inc` 就能看见位置替换确实发生了。

**实验 B：恢复原文件，只把约束的第二个实参写成 `$typo`。** 这次生成器直接报错：

```text
error: referencing unbound symbol 'typo'
```

`$typo` 从未被源模式捕获，生成器没法替它写出取值表达式。对比前面提到的 C++ 函数名拼错：一个是生成器认识的符号，一个只是字符串里的文本。两者都叫“名字写错了”，排查入口完全不同。

| 现象 | 先看什么 |
| --- | --- |
| 找不到 `TritonOps.td` | `-I` 应指向包含 `triton/` 的目录，而不是直接指向 `IR/` |
| `Variable not defined` | 检查 `.td` 中 `def` 后的记录名、是否漏 `include` |
| `referencing unbound symbol` | 检查源模式绑定和后续引用的拼写 |
| `.inc` 已生成，编译 C++ 时找不到函数 | 检查 `.inc` 展开位置、头文件声明、命名空间 |
| 程序能编译，但规则始终不触发 | 检查是否注册、根操作类型、实际生产者、约束失败点 |

### 2.14 换一道题：不创建任何操作的 DRR 怎么读？

只读一条规则，很容易把 `TT_AddPtrOp` 的偶然写法当成通用语法。下面换一条只需要 MLIR 自带算术方言的练习。`arith.select %c, %x, %y` 在条件为真时选择 `%x`，否则选择 `%y`。现在假定条件是正常的布尔值，且两侧都是同一个 `%x`。试着先预测这条模式会生成几个操作：

```text
include "mlir/IR/PatternBase.td"
include "mlir/Dialect/Arith/IR/ArithOps.td"

def FoldSelectSame : Pat<
  (SelectOp $cond, $x, $x),
  (replaceWithValue $x)
>;
```

存成 `same.td` 后运行 `"$LLVM/bin/mlir-tblgen" -I "$LLVM/include" -gen-rewriters same.td`。这里有三个新细节：

1. 在本次 MLIR 23 安装中，`arith.select` 的记录名就是 `SelectOp`。按 `Arith_AddIOp` 的形式猜成 `Arith_SelectOp` 会报 `Variable not defined`。遇到这种错误，去 `ArithOps.td` 搜 `"select"`，看 `def` 后究竟写了什么。
2. 同一源模式中两个操作数位置都写 `$x`，不是“第二个覆盖第一个”。生成器给第二个捕获起了内部名字 `x0`，并额外生成一次相等检查。
3. `replaceWithValue` 是 DRR 的特殊指令，表示直接复用既有 SSA 值。结果位置有一个 DAG，并不表示一定要创建新操作。

这是实际生成代码中的关键几行：

```cpp
x = castedOp0.getODSOperands(1);
x0 = castedOp0.getODSOperands(2);
if (!(*x.begin() == *x0.begin())){
  return rewriter.notifyMatchFailure(op0, [&](::mlir::Diagnostic &diag) {
    diag << "Operands 'x' and 'x0' must be equal";
  });
}
```

```mlir
%a = arith.constant 7 : i32
%b = arith.constant 7 : i32
%s0 = arith.select %c, %a, %a : i32
%s1 = arith.select %c, %a, %b : i32
```

在这份还没有消除重复常量的 IR 上，`%s0` 满足身份检查，`%s1` 不满足。两个常量的数值相同，定义却不同。如果其他 Pass 先让它们共享同一个定义，匹配结果又会变化。这个实验只验证生成机制；要把练习作为正式优化，还需考虑条件为 `poison` 时的语义以及方言已提供的折叠规则。

### 2.15 拿到下一份 .td 的阅读清单

| 遇到的写法 | 在纸上做什么 |
| --- | --- |
| `def Foo : Bar<...>` | 找到 `class Bar`，把实参与形参逐项对齐 |
| `let arguments = (ins ...)` | 按顺序标出每一组是操作数还是静态属性 |
| `let results = (outs ...)` | 标出结果数量与类型，不假定每个节点只有一个结果 |
| `(AOp:$r (BOp $x), $y)` | 先画 `B → A`，再从 A 的第 0 个输入逆向追踪 |
| 同名 `$x` 多次出现 | 区分源模式的重复绑定、结果模式的复用和字符串内的位置替换 |
| `[(Constraint<CPred<...>> ...)]` | 暂时给匿名记录起名，再用实参表替换 `$0`、`$1` |
| `NativeCodeCallVoid` | 找出调用时哪些节点已经创建、哪些还不能删除 |
| `Pat` 与 `Pattern` | 看结果模式是一个 DAG 还是列表，别按新操作数量猜 |
| `#include "...inc"` | 反查 CMake 的生成选项，确认自己在看操作定义还是重写规则 |

现在还剩一个问题：生成文件已经把 `%a`、`%b` 交给手写谓词了，可它们是 `Value`，并不是可以直接相加的 C++ 整数。接下来跟进函数体，看它怎样一步步取得位模式。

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

### 3.1 两个 if 看起来一样，判断的东西却不同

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

### 3.2 从 SplatOp 的定义一路追到 getSrc()

如果你习惯了 C++ 的继承关系，可能会想：“是不是先有 `class Operation`，再由 `class SplatOp : public Operation` 继承它？”实际更接近下面这个极简模型。这里不实现真正的转换，只演示一个包装对象需要保存什么：

```cpp
struct SplatView {
  Operation *op;
  explicit operator bool() const { return op != nullptr; }
  Value getSrc() const { return op->getOperand(0); }
};
```

真实的 `SplatOp` 通过 `Op<SplatOp, ...>` 继承 `OpState` 提供的通用能力。`OpState` 持有底层操作指针并提供布尔转换。`explicit` 不妨碍 `if` 这样的布尔上下文使用它。用这个模型，可以回答三个不同的问题：

| 问题 | 谁回答 | 不成立会怎样 |
| --- | --- | --- |
| 这个 SSA 值有操作定义者吗？ | `Value::getDefiningOp()` | 对块参数返回空指针 |
| 这个定义者就是 `tt.splat` 吗？ | `dyn_cast<SplatOp>` 使用的类型检查 | 类型不符，得到空包装对象 |
| `tt.splat` 输入是编译期常量吗？ | 继续匹配 `getSrc()` 的结果 | 动态输入无法取得整数 |

第二问不是比较结果类型。`arith.constant dense<42>` 和 `tt.splat %c42` 都能产生 `tensor<4xi32>`，但只有后者可以包装成 `SplatOp`。本机 `OpDefinition.h` 中 `classof` 对已注册操作的判断是：

```cpp
if (auto info = op->getRegisteredInfo())
  return TypeID::get<ConcreteType>() == info->getTypeID();
```

`ConcreteType` 在这里就是 `SplatOp`。`TypeID` 是识别注册的 C++ 类型的标识，不是 `%v.getType()` 所表示的张量类型。前者回答“这是什么操作”，后者回答“它产出了什么类型的值”。

再沿着第二节学到的 ODS 线索，去 [TritonOps.td 第 496 行](https://github.com/triton-lang/triton/blob/73126ea7149a/include/triton/Dialect/Triton/IR/TritonOps.td#L496-L508) 看 `TT_SplatOp`：

```text
let arguments = (ins TT_Type:$src);
let results = (outs TT_Tensor:$result);
```

第 0 个输入叫 `src`，所以会生成 `getSrc()`。还是用上一节的 `LLVM` 和 `OUT` 变量，这次把后端从 `-gen-rewriters` 换成 `-gen-op-decls`（生成操作类声明及内联访问器）：

```bash
"$LLVM/bin/mlir-tblgen" -I include -I "$LLVM/include" \
  -gen-op-decls include/triton/Dialect/Triton/IR/TritonOps.td \
  -o "$OUT/TritonOps.h.inc"
rg -A 100 '^class SplatOp : public' "$OUT/TritonOps.h.inc"
```

本机生成的访问器如下：

```cpp
::mlir::TypedValue<::mlir::Type> getSrc() {
  return ::llvm::cast<::mlir::TypedValue<::mlir::Type>>(
      *getODSOperands(0).begin());
}
```

去掉外层类型包装，最里面又是 `*getODSOperands(0).begin()`。同样的取值逻辑，在重写生成器里直接展开，在操作类生成器里则有了易读的名字。现在可以解释为什么第二节见到的是 `getODSOperands`，第三节手写代码中却是 `getSrc()`。

最后，把下面三行放在一起，判断哪一行会修改 IR：

```cpp
Value val = splatOp.getResult();  // ①
val = splatOp.getSrc();           // ②
splatOp.getSrcMutable().set(v);   // ③ 假定 v 的类型和定义位置都合法
```

①、② 只改变 C++ 局部变量引用哪个 SSA 值。③ 拿到的是操作内部真实的输入槽 `OpOperand`，写入后，下一次读取 `splatOp.getSrc()` 就会得到 `v`。在重写规则里，实际修改还应该通过 `rewriter.modifyOpInPlace` 等途径通知驱动器。原来的取常量函数只做了②。

### 3.3 两种 splat：一条计算与一份常量数据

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

### 3.4 跟进 Matchers.h：为什么传地址，匹配器为什么也要 fold？

`matchPattern(defOp, m_Constant(&constAttr))` 一行里同时有构造和调用。先把它拆开：

```cpp
DenseElementsAttr constAttr;                // ① 空属性句柄
const auto matcher = m_Constant(&constAttr); // ② 记住输出变量地址
bool ok = matchPattern(defOp, matcher);      // ③ 对当前操作尝试匹配
if (ok && constAttr.isSplat()) {             // ④ 成功后才能读属性
  // ...
}
```

`m_Constant` 根据 `&constAttr` 的类型，知道要构造的是 `constant_op_binder<DenseElementsAttr>`。这里的 binder 是“匹配成功后把数据写到指定位置”的对象。看 MLIR 23 中的 `match` 主体，省略断言和调试代码：

```cpp
if (!op->hasTrait<OpTrait::ConstantLike>())
  return false;
SmallVector<OpFoldResult, 1> foldedOp;
op->fold(/*operands=*/{}, foldedOp);
if (auto attr = llvm::dyn_cast<AttrT>(cast<Attribute>(foldedOp.front()))) {
  if (bind_value)
    *bind_value = attr;
  return true;
}
return false;
```

`AttrT` 代入本例就是 `DenseElementsAttr`，`bind_value` 就是第二步保存的地址。现在分别代入两条值都为 42 的操作：

| 检查 | `arith.constant 42 : i32` | `arith.constant dense<42> : tensor<4xi32>` |
| --- | --- | --- |
| 有 `ConstantLike` 特征吗？ | 有 | 有 |
| `fold` 交出什么？ | 标量 `IntegerAttr` | 稠密张量属性 |
| 能包装为 `DenseElementsAttr` 吗？ | 不能，返回 `false` | 能，写入 `constAttr` |
| 会调用 `constAttr.isSplat()` 吗？ | 不会，`&&` 短路 | 会，得到 `true` |
| 从哪里拿到整数？ | 末尾 `m_ConstantInt` | 当前分支直接提取 |

为什么说它“不递归折叠加法”，内部却调用了 `fold`？关键在第一行。先通过 `ConstantLike` 门槛，才请求这条常量操作交出它表示的属性。普通 `arith.addi` 即使两个输入碰巧都是常量，也不会因此变成 `ConstantLike` 操作。匹配器不会反查这两个输入、求和并用常量重写加法。

再跟到 `constant_int_value_binder::match(Attribute)`，本机版本还有下面的逻辑：

```cpp
attr_value_binder<IntegerAttr> matcher(bind_value);
if (matcher.match(attr))
  return true;
if (auto splatAttr = dyn_cast<SplatElementsAttr>(attr))
  return matcher.match(splatAttr.getSplatValue<Attribute>());
return false;
```

也就是说，这个版本的 `m_ConstantInt` 对整型稠密 splat 确实存在一条备用路径。这里有一个很好的代码审查练习：如果想删掉显式的稠密常量分支，需要用目标版本的依赖测试标量、稠密 splat、非均匀张量等输入。而 `tt.splat %c` 是另一类情况，不能因为匹配器认识 `SplatElementsAttr` 就顺手删掉对 `SplatOp` 的处理。

### 3.5 为什么相加要使用 sadd_ov？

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

### 逐行算一次：恒定性怎么变成下一条操作的连续性？

读 [AddSubOpAxisInfoVisitor](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Analysis/AxisInfo.cpp#L493-L558) 时，最容易跳过的是加法连续性的这两行。`lhs` 和 `rhs` 分别是左右输入的分析信息，`dim` 是当前考察的轴：

```cpp
return std::max(gcd(lhs.getConstancy(dim), rhs.getContiguity(dim)),
                gcd(lhs.getContiguity(dim), rhs.getConstancy(dim)));
```

`gcd` 是最大公约数。先不看公式，设运行时有两个未知整数 `x` 和 `y`：

```text
左侧 A：   x    x    x    x  |  y    y    y    y
右侧 B：   0    1    2    3  |  4    5    6    7
相加 S：   x   x+1  x+2  x+3 | y+4  y+5  y+6  y+7
```

左侧每 4 个相等，右侧 8 个连续。前四个和后四个结果各自连续。跨过中线时，`y+4` 与 `x+3` 的差是 `y-x+1`，除非能证明 `x==y`，否则没法保证这一步也是 1。

| 推导方向 | 代入值 | 可以保证的连续组长 |
| --- | --- | --- |
| 左边恒定，右边递增 | `gcd(4, 8)` | 4 |
| 左边递增，右边恒定 | `gcd(1, 1)` | 1 |
| 取两个可证明结论中较强的一个 | `max(4, 1)` | 4 |

对这里从轴起点对齐、组长为 2 的幂的分组，取最大公约数就能得到两边都适用的分组粒度。加法可以交换，所以两种方向都试。换成减法就要重新思考：`x - [0,1,2,3]` 是递减，不能把它误判为步长正 1。实际源码对减法另有分支。

再看 `tt.addptr` 对整除性的处理。假设基址只知道为 16 字节对齐，偏移为 `4*k` 个 `f32`，其中 `k` 未知。偏移换算成字节是 `16*k`，和基址相加仍保证 16 字节对齐。如果偏移仅保证为 `2*k` 个元素，字节偏移只能保证为 8 的倍数，取 `k=1` 就能否定 16 字节对齐。**整除性合并前必须先把两边换成同一个单位。** 这是对齐推理示例，完整实现还要处理连续分组、常量和保守上界等情形。

### 提示在源码中是怎样被读回来的？

在 [AxisInfoAnalysis::visitOperation](https://github.com/triton-lang/triton/blob/73126ea7149a/lib/Analysis/AxisInfo.cpp#L1280-L1318) 中，可以找到 `getDiscardableAttr("tt.contiguity")`、`getDiscardableAttr("tt.divisibility")` 和 `getDiscardableAttr("tt.constancy")`。把这一段的角色分开：

1. 操作对应的分析代码读入操作数已有的保证，计算结果的候选信息。上面的 `gcd` 公式就是一例，这类计算叫**传递函数**。
2. `AxisInfo::initDimVectorFromHint` 读取显式给出的属性，更新对应的轴信息。这里能重新看到第二节 `CopyDiscardableAttrs` 迁移的三个名字。
3. 分析框架把结果记录到 SSA 值的分析状态中。下游操作再以这些状态为输入。若上游保证变化，相关用户可能需要重新计算，直到结果稳定。

这里有个容易做错的实验：删掉对齐提示，发现汇编没变，就认为复制属性没有用。若新地址表达式本身能证明同样的对齐，删掉提示当然可能不变。要测出区别，应选一个**调用方能够保证、但单靠当前表达式推不出来**的动态偏移，并固定布局和掩码条件。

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

### 用刚才的 TableGen 阅读法，反过来拆手写 Pattern

把第二节的四个问题带回来：根是谁，沿哪些边走，哪些值必须相同，什么时候才能改？第一步先看构造函数，别一上来就读条件判断：

```cpp
RewritePattern(arith::SelectOp::getOperationName(), 3, context,
               {LoadOp::getOperationName()})
```

对照生成文件中的 `RewritePattern("tt.addptr", 2, ...)`，可知根是 `arith.select`，收益为 3。这里的 3 不是输入个数，更不表示它要在 AddPtr 之前跑。两条规则根都不同。最后的操作名列表也不能告诉你到底有没有创建新读取，必须继续读重写体。

```cpp
Value trueValue = selectOp.getTrueValue();    // %loaded
Value falseValue = selectOp.getFalseValue();  // %fallback
Value condSelect = selectOp.getCondition();    // %cond

auto loadOp = trueValue.getDefiningOp<LoadOp>();
if (!loadOp) return failure();
Value mask = loadOp.getMask();
if (!mask) return failure();
auto splatOp = mask.getDefiningOp<SplatOp>();
if (!splatOp) return failure();
auto splatCond = splatOp.getSrc();
if (splatCond != condSelect) return failure();
```

这时可以看到第三种布尔判断：`if (!mask)` 中的 `mask` 是 `Value` 句柄。它问“有没有传入可选的掩码操作数”，**不是在问运行时的掩码是不是全假**。即使传入的是 `dense<false>`，也有一个合法的掩码值；它会继续走到下一步，再因为定义者是常量而不是显式 `SplatOp` 被拒绝。

最后的 `splatCond != condSelect` 正是第二节练习中两次 `$x` 生成的身份检查。分别取两条路径上的值，再验证它们是同一个 SSA 定义。可以把它在纸上写成下面的结构草图，省略读取操作的其他字段，**不是完整可编译的 DRR**：

```text
Select(
    $cond,
    Load($ptrs, Splat($cond), $old),
    $fallback)
```

重复的 `$cond` 为什么重要？把两个条件分开，设旧填充值是 0，新的填充值是 10，内存里是 7。若强行取消 Select，只保留原读取条件，会发生什么？

| 读取条件 | 选择条件 | 原读取 | 原 Select | 强行改写后 |
| --- | --- | --- | --- | --- |
| 真 | 真 | 7 | 7 | 7 |
| 真 | 假 | 7 | 10 | 7，错 |
| 假 | 真 | 0 | 0 | 10，错 |
| 假 | 假 | 0 | 10 | 10 |

同一个 SSA 值让中间两行不可能出现。换成两条独立的比较操作，即使人能证明它们等价，这条规则也没有做这样的证明。至此才完成结构匹配，还没有获得修改生产者的许可。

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
