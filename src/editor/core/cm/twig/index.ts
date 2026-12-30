/**
 * Twig templates (Symfony, Drupal, Craft): `twig.grammar` parses the template layer (tags,
 * expressions, comments), and the text between its elements is one HTML document, an overlay
 * as in Django templates. Block tags fold, indent their content and match their end tags;
 * finishing a block tag adds its end tag.
 * No completion: the PHP language server completes Twig's names.
 */
import {
  LRLanguage,
  LanguageSupport,
  bracketMatchingHandle,
  foldNodeProp,
  indentNodeProp,
  type TreeIndentContext,
} from "@codemirror/language";
import { closePercentBrace } from "@codemirror/lang-jinja";
import { html } from "@codemirror/lang-html";
import type { EditorState } from "@codemirror/state";
import { styleTags, tags as t } from "@lezer/highlight";
import { NodeProp, parseMixed, type SyntaxNode, type SyntaxNodeRef } from "@lezer/common";
import { templateEndTag, type TemplateTag } from "../templateEndTag";
import { parser } from "./parser";
import { BLOCK_TAGS } from "./tokens";

const baseHTML = html();

const TWIG_COMMENT = { block: { open: "{#", close: "#}" } };

const TAG_STARTS = ["TagStart", "OpenTagStart", "VerbatimTagStart", "MidTagStart", "EndTagStart"];

const OPENERS = ["OpenTag", "VerbatimTag"];

/** The content of a block: from the end of its start tag to its end tag (or the end of the block). */
function foldBlock(element: SyntaxNode, state: EditorState) {
  const start = element.firstChild;
  const end = element.lastChild?.name == "EndTag" ? element.lastChild : null;
  if (!start) return null;
  // An end tag the parser inserted to recover is empty.
  const to = end && end.to > end.from ? end.from : element.to;
  return start.to < to && state.doc.lineAt(start.to).number < state.doc.lineAt(to).number
    ? { from: start.to, to }
    : null;
}

const TAG_LINE = /^\s*\{%[-~]?\s*(\w+)/;

/** A block's content one unit in from its start tag's line; its middle and end tags at that line's indent. */
function indentBlock(cx: TreeIndentContext) {
  const start = cx.node.firstChild;
  if (!start) return null;
  const base = cx.lineIndent(start.from);
  const name = start.getChild("TagName");
  const block = name ? cx.state.sliceDoc(name.from, name.to) : "";
  const tag = TAG_LINE.exec(cx.textAfter)?.[1];
  // The end of another block is the end of a custom tag (Craft's `{% nav %}`): part of the content.
  return tag && (tag == `end${block}` || BLOCK_TAGS.get(block)?.includes(tag)) ? base : base + cx.unit;
}

const templateParser = parser.configure({
  props: [
    styleTags({
      [`${TAG_STARTS.join(" ")} TagEnd InterpolationStart InterpolationEnd`]: t.brace,
      "BraceL BraceR StringInterpolationStart": t.brace,
      '"(" ")"': t.paren,
      '"[" "]"': t.squareBracket,
      "TagName Keyword IgnoreMissing": t.keyword,
      "Comment LineComment": t.comment,
      VariableName: t.variableName,
      BuiltinVariable: t.standard(t.variableName),
      PropertyName: t.propertyName,
      FilterName: t.special(t.variableName),
      'Operator "|"': t.operator,
      '"." "?."': t.derefOperator,
      String: t.string,
      Number: t.number,
      BooleanLiteral: t.bool,
      Null: t.null,
      CompareOp: t.compareOperator,
      AssignOp: t.definitionOperator,
      "JoiningWord Not": t.operatorKeyword,
      '"," ":"': t.punctuation,
    }),
    foldNodeProp.add({
      "Element VerbatimElement": foldBlock,
      Comment: ({ from, to }, state) =>
        state.doc.lineAt(from).number < state.doc.lineAt(to).number
          ? { from: from + 2, to: state.sliceDoc(to - 2, to) == "#}" ? to - 2 : to }
          : null,
    }),
    indentNodeProp.add({
      Element: indentBlock,
      // The raw content keeps its own indentation.
      VerbatimElement: () => null,
    }),
    NodeProp.closedBy.add({
      [OPENERS.join(" ")]: ["EndTag"],
      [TAG_STARTS.join(" ")]: ["TagEnd"],
      InterpolationStart: ["InterpolationEnd"],
      "BraceL StringInterpolationStart": ["BraceR"],
    }),
    NodeProp.openedBy.add({
      EndTag: OPENERS,
      TagEnd: TAG_STARTS,
      InterpolationEnd: ["InterpolationStart"],
      BraceR: ["BraceL", "StringInterpolationStart"],
    }),
    bracketMatchingHandle.add({ "OpenTag VerbatimTag EndTag": (tag) => tag.getChild("TagName") }),
  ],
});

// HTML's document gives no indentation past its last text; there the block around it does.
const htmlBase = (baseHTML.language as LRLanguage).parser;
const htmlDocumentIndent = htmlBase.nodeSet.types.find((type) => type.name == "Document")?.prop(indentNodeProp);
const htmlParser = htmlBase.configure({
  props: [indentNodeProp.add({ Document: (cx) => htmlDocumentIndent?.(cx) ?? cx.continue() })],
});

// The template text, and the content of `verbatim`, are one HTML document.
const htmlMixed = {
  parser: htmlParser,
  overlay: (node: SyntaxNodeRef) => node.name == "Text" || node.name == "VerbatimBody",
};

const twigLanguage = LRLanguage.define({
  name: "twig",
  parser: templateParser.configure({ wrap: parseMixed((node) => (node.type.isTop ? htmlMixed : null)) }),
  languageData: { indentOnInput: /^\s*\{%[-~]?\s*(?:end\w+|elseif|else|plural)$/ },
});

/** The tags of `text`, but for those in comments and in `verbatim`. */
function templateTags(text: string): TemplateTag[] {
  const tags: TemplateTag[] = [];
  templateParser.parse(text).iterate({
    enter({ name: type, node, from, to }) {
      if (!/^(?:Open|Verbatim|Mid|End)?Tag$/.test(type)) return;
      const name = node.getChild("TagName");
      if (name) tags.push({ from, to, name: text.slice(name.from, name.to), opens: OPENERS.includes(type) });
    },
  });
  return tags;
}

export function twig(): LanguageSupport {
  return new LanguageSupport(twigLanguage, [
    baseHTML.support,
    baseHTML.language.data.of({ commentTokens: TWIG_COMMENT, closeBrackets: { brackets: ["{"] } }),
    twigLanguage.data.of({ commentTokens: TWIG_COMMENT }),
    closePercentBrace,
    templateEndTag({ blocks: BLOCK_TAGS, raw: "verbatim", tags: templateTags }),
  ]);
}
