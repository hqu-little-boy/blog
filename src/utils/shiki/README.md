# Markdown 代码高亮

`index.ts` 在图表插件之后处理代码块。优先使用 Shiki 内置语言和注册的语法，其次查找别名；未知标签使用 `generic-code`，未标注语言或标注 `text`、`txt`、`plain`、`plaintext` 的代码块保留纯文本。`local.ts` 中的 PTX、GNU ld 和通用规则是启发式匹配，不会自动推断编程语言。

新增语言时，先检查 Shiki 的 `bundledLanguages`。相同语法只需增加别名；独立语法放入 `grammars/` 并在 `compilerLanguages` 注册，同时记录来源、版本、依赖和许可证。

## 上游规则

以下文件原样取自 LLVM 的 [vscode-mlir 0.0.15](https://open-vsx.org/extension/llvm-vs-code-extensions/vscode-mlir/0.0.15) 扩展，使用 [Apache-2.0 WITH LLVM-exception](./LLVM-LICENSE.txt)。只在注册时将语言名转为小写，无需安装扩展。

- `grammars/mlir.tmLanguage.json` ← `extension/grammar.json`
- `grammars/tablegen.tmLanguage.json` ← `extension/tablegen-grammar.json`
- `LLVM-LICENSE.txt` ← `extension/LICENSE.txt`
