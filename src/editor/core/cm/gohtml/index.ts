/**
 * Go html/template files: `gohtml.grammar` parses the template layer (actions and
 * comments), and the text between its elements is one HTML document, an overlay as in
 * Django templates, so markup split by an action still nests and `href="{{ .URL }}"` is
 * an attribute with a hole. Block actions fold, indent their content and match their `end`;
 * finishing one adds its `end`.
 */
import {
  LRLanguage,
  LanguageSupport,
  bracketMatchingHandle,
  foldNodeProp,
  indentNodeProp,
  type TreeIndentContext,
} from "@codemirror/language";
import { html } from "@codemirror/lang-html";
import type { EditorState } from "@codemirror/state";
import { styleTags, tags as t } from "@lezer/highlight";
import { NodeProp, parseMixed, type SyntaxNode, type SyntaxNodeRef } from "@lezer/common";
import { HTML_SCRIPT_TYPES, HTML_STYLE_ATTRIBUTE } from "../htmlScripts";
import { goTemplateBlocks } from "../goTemplateBlocks";
import { parser } from "./parser";

const baseHTML = html({
  selfClosingTags: true,
  nestedLanguages: HTML_SCRIPT_TYPES,
  nestedAttributes: HTML_STYLE_ATTRIBUTE,
});

const GO_COMMENT = { block: { open: "{{/*", close: "*/}}" } };

const OPEN_BRACES = ["BlockStartBrace", "BlockElseBrace", "BlockEndBrace", "StatementBrace", "InterpolationBrace"];

const startOf = (block: SyntaxNode) => block.firstChild;
const endOf = (block: SyntaxNode) => (block.lastChild?.name == "BlockEnd" ? block.lastChild : null);
const keyword = (node: SyntaxNode) => node.getChild("Keyword");

/** The content of a block: from the end of its start to its `end` (or the end of the block). */
function foldBlock(block: SyntaxNode, state: EditorState) {
  const start = startOf(block);
  const end = endOf(block);
  if (!start) return null;
  // An end the parser inserted to recover is empty.
  const to = end && end.to > end.from ? end.from : block.to;
  return start.to < to && state.doc.lineAt(start.to).number < state.doc.lineAt(to).number
    ? { from: start.to, to }
    : null;
}

const CLOSING_LINE = /^\s*\{\{(?:-\s)?\s*(?:end|else)\b/;

/** A block's content one unit in from its start's line; its `else` and `end` at that line's indent. */
function indentBlock(cx: TreeIndentContext) {
  const start = startOf(cx.node);
  if (!start) return null;
  const base = cx.lineIndent(start.from);
  return CLOSING_LINE.test(cx.textAfter) ? base : base + cx.unit;
}

const templateParser = parser.configure({
  props: [
    styleTags({
      [`${OPEN_BRACES.join(" ")} CloseBrace`]: t.special(t.brace),
      "Keyword if with": t.keyword,
      Comment: t.blockComment,
      VariableName: t.variableName,
      PropertyName: t.propertyName,
      FunctionName: t.function(t.variableName),
      "String RawString Character": t.string,
      Number: t.number,
      BooleanLiteral: t.bool,
      Nil: t.null,
      PipeOp: t.operator,
      AssignOp: t.definitionOperator,
      Dot: t.derefOperator,
      '","': t.separator,
      '"(" ")"': t.paren,
    }),
    foldNodeProp.add({ Block: foldBlock }),
    indentNodeProp.add({ Block: indentBlock }),
    NodeProp.closedBy.add({ BlockStart: ["BlockEnd"], [OPEN_BRACES.join(" ")]: ["CloseBrace"] }),
    NodeProp.openedBy.add({ BlockEnd: ["BlockStart"], CloseBrace: OPEN_BRACES }),
    bracketMatchingHandle.add({ "BlockStart BlockEnd": keyword }),
  ],
});

// HTML's document gives no indentation past its last text; there the block around it does.
const htmlBase = (baseHTML.language as LRLanguage).parser;
const htmlDocumentIndent = htmlBase.nodeSet.types.find((type) => type.name == "Document")?.prop(indentNodeProp);
const htmlParser = htmlBase.configure({
  props: [indentNodeProp.add({ Document: (cx) => htmlDocumentIndent?.(cx) ?? cx.continue() })],
});

// The template text is one HTML document.
const htmlMixed = { parser: htmlParser, overlay: (node: SyntaxNodeRef) => node.name == "Text" };

export const goHtmlLanguage = LRLanguage.define({
  name: "gohtml",
  parser: templateParser.configure({ wrap: parseMixed((node) => (node.type.isTop ? htmlMixed : null)) }),
});

export function goHtml(): LanguageSupport {
  return new LanguageSupport(goHtmlLanguage, [
    baseHTML.support,
    // Markup is commented out with a template comment: an action in an HTML comment still runs.
    baseHTML.language.data.of({ commentTokens: GO_COMMENT }),
    goHtmlLanguage.data.of({ commentTokens: GO_COMMENT }),
    goTemplateBlocks,
  ]);
}
