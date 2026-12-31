/**
 * Go: `go.grammar` is the grammar of `@lezer/go` with fixes. The language data, indentation, folding
 * and completion are those of `@codemirror/lang-go`, whose language is tied to the stock parser.
 */
import { completeFromList, ifNotIn } from "@codemirror/autocomplete";
import { localCompletionSource, snippets } from "@codemirror/lang-go";
import {
  LRLanguage,
  LanguageSupport,
  continuedIndent,
  delimitedIndent,
  flatIndent,
  foldInside,
  foldNodeProp,
  indentNodeProp,
} from "@codemirror/language";
import { parser } from "./parser";
import { TOP_LEVEL_ITEMS } from "./tokens";

// The semicolon tracker finds the lists of statements by the names that lezer-generator keeps with --names.
if (!parser.nodeSet.types.some((type) => parser.getName(type.id) === TOP_LEVEL_ITEMS))
  throw new Error("No Go statement list. Check the grammar and run pnpm gen:go-grammar.");

const goLanguage = LRLanguage.define({
  name: "go",
  parser: parser.configure({
    props: [
      indentNodeProp.add({
        IfStatement: continuedIndent({ except: /^\s*({|else\b)/ }),
        LabeledStatement: flatIndent,
        "SwitchBlock SelectBlock": (cx) =>
          cx.baseIndent + (/^\s*(\}|(case|default)\b)/.test(cx.textAfter) ? 0 : cx.unit),
        Block: delimitedIndent({ closing: "}" }),
        BlockComment: () => null,
        Statement: continuedIndent({ except: /^{/ }),
      }),
      foldNodeProp.add({
        "Block SwitchBlock SelectBlock LiteralValue InterfaceType StructType SpecList": foldInside,
        BlockComment: (node) => ({ from: node.from + 2, to: node.to - 2 }),
      }),
    ],
  }),
  languageData: {
    closeBrackets: { brackets: ["(", "[", "{", "'", '"', "`"] },
    commentTokens: { line: "//", block: { open: "/*", close: "*/" } },
    indentOnInput: /^\s*(?:case\b|default\b|\})$/,
  },
});

const KEYWORDS =
  "interface struct chan map package go return break continue goto fallthrough else defer range true false nil"
    .split(" ")
    .map((label) => ({ label, type: "keyword" }));
const NO_COMPLETION = ["String", "LineComment", "BlockComment", "DefName", "LabelName", "FieldName", "."];

export function go(): LanguageSupport {
  return new LanguageSupport(goLanguage, [
    goLanguage.data.of({ autocomplete: ifNotIn(NO_COMPLETION, completeFromList([...snippets, ...KEYWORDS])) }),
    goLanguage.data.of({ autocomplete: localCompletionSource }),
  ]);
}
