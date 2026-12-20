import type { Root } from "mdast";
import { bundledLanguages, type LanguageRegistration } from "shiki";
import { visit } from "unist-util-visit";
import mlir from "./grammars/mlir.tmLanguage.json";
import tablegen from "./grammars/tablegen.tmLanguage.json";
import { localLanguages } from "./local";

export const compilerLanguages: LanguageRegistration[] = [
  // JSON inference adds optional undefined keys to heterogeneous capture maps.
  { ...mlir, name: "mlir" } as LanguageRegistration,
  { ...tablegen, name: "tablegen" },
  ...localLanguages,
];

const languages = new Set([
  ...Object.keys(bundledLanguages),
  ...compilerLanguages.map(language => language.name),
]);
const aliases = new Map(
  Object.entries({
    ttir: "mlir",
    ttgir: "mlir",
    td: "tablegen",
    ll: "llvm",
    cuda: "cpp",
    cu: "cpp",
    cxx: "cpp",
    arm: "asm",
    txt: "plaintext",
    text: "plaintext",
    plain: "plaintext",
    plaintext: "plaintext",
  })
);

// Run after diagram rendering. Preserve the author's label separately from
// the grammar so aliases and unknown languages still get an accurate badge.
export function remarkCodeLanguages() {
  return (tree: Root) => {
    visit(tree, "code", node => {
      if (!node.lang) return;
      const label = node.lang;
      const name = label.toLowerCase();
      if (name === "math") return;
      node.lang = languages.has(name)
        ? name
        : (aliases.get(name) ?? "generic-code");
      if (node.lang !== label && node.lang !== "plaintext") {
        node.meta = `${node.meta ?? ""} fence-lang=${label}`.trim();
      }
    });
  };
}
