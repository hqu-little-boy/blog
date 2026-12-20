// Small TextMate grammars for compiler languages not bundled with Shiki.
function token(name: string, pattern: RegExp) {
  return { name, match: pattern.source };
}

function grammar(name: string, patterns: ReturnType<typeof token>[]) {
  return {
    name,
    scopeName: `source.${name}`,
    repository: {},
    patterns: [
      token("comment.line.double-slash", /\/\/.*/),
      { name: "comment.block", begin: "/\\*", end: "\\*/" },
      token("string.quoted.double", /"(?:\\.|[^"\\])*"/),
      ...patterns,
      token(
        "constant.numeric",
        /\b(?:0x[\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[KM]?)\b/
      ),
      token("keyword.operator", /->|[=+*<>-]/),
    ],
  };
}

export const localLanguages = [
  grammar("generic-code", [
    token("comment.line.number-sign", /(?:^|\s)#.*/),
    token("string.quoted.single", /'(?:\\.|[^'\\])*'/),
    token("string.quoted.other", /`[^`]*`/),
    token(
      "keyword.control",
      /\b(?:if|else|for|while|switch|case|return|break|continue|class|def|fn|function|let|var|const|import|from|new|struct|enum|type|public|private|static|void)\b/
    ),
    token("constant.language", /\b(?:true|false|null|nil|None)\b/),
    token("constant.numeric", /\b0[bB][01]+\b/),
    token("entity.name.function", /\b[A-Za-z_]\w*(?=\s*\()/),
    token("constant.other", /\b[A-Z][A-Z_0-9]*\b/),
    token("variable.parameter", /[$%][A-Za-z_]\w*/),
    token("punctuation.section", /[(){}\[\]]/),
    token("keyword.operator", /[!&|^\/%~]/),
  ]),
  grammar("ptx", [
    token("variable.other", /@?!?%[\w.]+/),
    token("keyword.control", /\.?[a-zA-Z_]\w*(?:\.\w+)*/),
  ]),
  grammar("ld", [
    token(
      "keyword.control",
      /\b(?:MEMORY|SECTIONS|ORIGIN|LENGTH|ENTRY|KEEP|ALIGN|PROVIDE|AT|LOADADDR|SIZEOF)\b/
    ),
    token("entity.name.section", /\.[a-zA-Z_]\w*/),
    token("variable.other", /\b[A-Za-z_]\w*/),
  ]),
];
