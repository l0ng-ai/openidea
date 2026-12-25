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
import { EditorSelection, Prec, type EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { styleTags, tags as t } from "@lezer/highlight";
import { NodeProp, parseMixed, type SyntaxNode, type SyntaxNodeRef } from "@lezer/common";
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

interface TemplateTag {
  from: number;
  to: number;
  name: string;
  /** It starts a block: `{% set a %}`, not `{% set a = 1 %}`. */
  opens: boolean;
}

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

const VERBATIM_START = /\{%[-~]?\s*verbatim\b/;

const isEnd = (name: string) => name == "endverbatim" || (name.startsWith("end") && BLOCK_TAGS.has(name.slice(3)));

/** How many of `tags` Twig would reject: blocks with no end tag, and middle and end tags with no block. */
function countErrors(tags: readonly TemplateTag[]): number {
  let errors = 0;
  const open: string[] = [];
  for (const { name, opens } of tags) {
    if (opens) open.push(name);
    else if (isEnd(name)) {
      const start = open.lastIndexOf(name.slice(3));
      // The blocks inside the one that ends here have no end tag.
      errors += start < 0 ? 1 : open.length - start - 1;
      if (start >= 0) open.length = start;
    } else if (name == "else" || name == "elseif") {
      if (!BLOCK_TAGS.get(open.at(-1) ?? "")?.includes(name)) errors++;
    }
  }
  return errors + open.length;
}

/**
 * Typing the `}` of a tag's `%}` replaces the `%}` that was paired with its `{%`. A block tag gets its end
 * tag after the caret when it has none, and an end tag typed right before a spare one replaces it.
 */
const closeTag = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  if (text != "}" || from != to || state.selection.ranges.length > 1 || state.readOnly) return false;
  if (state.sliceDoc(from - 1, from) != "%") return false;
  const paired = state.sliceDoc(from, from + 2) == "%}" ? 2 : 0;
  const caret = from + 1;
  const doc = `${state.sliceDoc(0, from)}}${state.sliceDoc(from + paired)}`;
  const tags = templateTags(doc);
  const index = tags.findIndex((tag) => tag.to == caret);
  const tag = tags[index];
  if (!tag) return false;

  let end = "";
  let spare = 0;
  const next = tags[index + 1];
  if (tag.opens) {
    const name = `end${tag.name}`;
    const added = { from: caret, to: caret, name, opens: false };
    const closed = [...tags.slice(0, index + 1), added, ...tags.slice(index + 1)];
    // `verbatim` doesn't nest: with another start before the end tag, that one is the other block's.
    const taken = tag.name == "verbatim" && VERBATIM_START.test(doc.slice(caret, next?.from));
    if (taken || countErrors(closed) < countErrors(tags)) {
      // Written as the start tag is: `{%if` or `{% if`, and `{%-` that trims the text before it.
      const [start] = /^\{%[-~]?\s?/.exec(doc.slice(tag.from))!;
      end = /\s$/.test(start) ? `${start.trimEnd()} ${name} %}` : `${start}${name}%}`;
    }
  } else if (isEnd(tag.name) && next?.from == caret && next.name == tag.name) {
    if (countErrors(tags.filter((other) => other != next)) < countErrors(tags)) spare = next.to - next.from;
  }
  if (!end && !spare && !paired) return false;
  view.dispatch({
    changes: { from, to: from + paired + spare, insert: `}${end}` },
    selection: EditorSelection.cursor(caret),
    scrollIntoView: true,
    userEvent: "input.type",
  });
  return true;
});

export function twig(): LanguageSupport {
  return new LanguageSupport(twigLanguage, [
    baseHTML.support,
    baseHTML.language.data.of({ commentTokens: TWIG_COMMENT, closeBrackets: { brackets: ["{"] } }),
    twigLanguage.data.of({ commentTokens: TWIG_COMMENT }),
    closePercentBrace,
    // Before the handler that steps over a closing bracket.
    Prec.high(closeTag),
  ]);
}
