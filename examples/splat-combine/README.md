# SplatCombine 实验

在本目录运行。构建需要 Linux、Clang 和 MLIR 23 开发包，命令名见各脚本。所有脚本都通过 Bash 执行。

- `bash test.sh` 编译并检查系统 MLIR 23 的加法、手动遍历、监听器、分析依赖和自定义接口实验。
- `./trace-opt --lab-reorder-broadcast test.mlir` 将 IR 写到标准输出，将事件写到标准错误。
- `~/.venvs/triton/bin/python run.py` 用安装了 Triton 3.9.0 的环境运行内置规则。
- `cd advanced && bash build.sh && ./ttir-opt --lab-reorder-broadcast cases.mlir | FileCheck-23 check.txt` 编译并检查自定义 TTIR 规则。该脚本面向本文的 ARM64 Triton 源码构建目录，需先设置 TRITON_SRC、TRITON_BUILD 和 LLVM_ROOT，确保生成头文件、TritonIR 对象文件和 LLVM 静态库相互匹配。其他构建布局需要调整链接命令。

[教程正文](../../src/content/posts/mlir-splat-combine-pass-lab.md)

## 读测试

- `one.mlir` 只保留一次加法机会，手动遍历留下三条 splat，默认贪婪驱动器留下一条。
- `dynamic.mlir` 传入运行时长度，教学规则保留张量加法。
- `boundaries.mlir` 覆盖无结果、重复输入、普通张量、元素类型变化和标量条件。
- `advanced/cases.mlir` 覆盖进位输出、非交换的减法顺序和只匹配第一项时的失败路径。
