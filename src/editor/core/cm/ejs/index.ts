/**
 * EJS pages, layered like JSP: the markup is one HTML document even across
 * tags in attribute values. Scriptlets share a JavaScript body so a loop can
 * surround markup. Each output tag holds a separate expression.
 */
import { html } from "@codemirror/lang-html";
import { javascriptLanguage } from "@codemirror/lang-javascript";
import { LanguageSupport, LRLanguage, indentNodeProp, continuedIndent } from "@codemirror/language";
import { Parser, parseMixed, type Input, type NestedParse, type SyntaxNodeRef, type TreeFragment } from "@lezer/common";
import { styleTags, tags as t } from "@lezer/highlight";
import { HTML_SCRIPT_TYPES, HTML_STYLE_ATTRIBUTE } from "../htmlScripts";
import { JS_TAGS } from "../jsTags";
import { parser } from "./parser";

const baseHTML = html({
  selfClosingTags: true,
  nestedLanguages: HTML_SCRIPT_TYPES,
  nestedAttributes: HTML_STYLE_ATTRIBUTE,
});

const markup: NestedParse = { parser: baseHTML.language.parser, overlay: (node) => node.name === "Text" };
const script = javascriptLanguage.parser.configure({
  props: [styleTags(JS_TAGS), indentNodeProp.add({ Script: (cx) => cx.continue() })],
});
const expression = { parser: script.configure({ top: "SingleExpression" }) };

/** EJS puts scriptlets on separate lines. Read the last character of each
 * intervening opener as a newline so a // comment ends with its scriptlet. */
class ScriptletParser extends Parser {
  createParse(input: Input, fragments: readonly TreeFragment[], ranges: readonly { from: number; to: number }[]) {
    const breaks = new Set<number>();
    const lines = ranges.map(({ from, to }, i) => {
      if (i) breaks.add(from - 1);
      return { from: i ? from - 1 : from, to };
    });
    return script.createParse(
      {
        length: input.length,
        lineChunks: input.lineChunks,
        chunk: (from) => (breaks.has(from) ? "\n" : input.chunk(from)),
        read: (from, to) => (breaks.has(from) ? "\n" + input.read(from + 1, to) : input.read(from, to)),
      },
      fragments,
      lines,
    );
  }
}

const scriptlets = new ScriptletParser();

function mixEjs(node: SyntaxNodeRef): NestedParse | null {
  if (node.name === "Document") return markup;
  if (node.name === "Template") {
    const overlay = node.node.getChildren("Scriptlet").flatMap((tag) => tag.getChildren("Code"));
    return overlay.length ? { parser: scriptlets, overlay } : null;
  }
  return node.name === "Code" && node.node.parent?.name === "Output" ? expression : null;
}

const EJS_COMMENT = { block: { open: "<%#", close: "%>" } };

const ejsLanguage = LRLanguage.define({
  name: "ejs",
  parser: parser.configure({
    props: [
      styleTags({
        "Comment!": t.blockComment,
        "Open OutputOpen Close": t.processingInstruction,
        Escape: t.escape,
      }),
      indentNodeProp.add({
        Document: (cx) => cx.continue(),
        "Scriptlet Output": continuedIndent(),
      }),
    ],
    wrap: parseMixed(mixEjs),
  }),
  languageData: { commentTokens: EJS_COMMENT },
});

export function ejs(): LanguageSupport {
  return new LanguageSupport(ejsLanguage, [
    baseHTML.support,
    baseHTML.language.data.of({ commentTokens: EJS_COMMENT }),
  ]);
}
