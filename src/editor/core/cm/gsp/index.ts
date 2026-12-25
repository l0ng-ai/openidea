/**
 * Groovy Server Pages (Grails): `gsp.grammar` parses the GSP layer, and the
 * template text around its elements is one HTML document, an overlay as in JSP
 * and FreeMarker pages, so markup split by a scriptlet still nests and
 * `value="${book.title}"` is an attribute with a hole. Each scriptlet and
 * expression is Groovy of its own, in the mode of `.groovy` files.
 */
import {
  LRLanguage,
  LanguageSupport,
  StreamLanguage,
  foldInside,
  foldNodeProp,
  indentService,
  syntaxTree,
  type IndentContext,
} from "@codemirror/language";
import { html } from "@codemirror/lang-html";
import { groovy } from "@codemirror/legacy-modes/mode/groovy";
import { NodeProp, parseMixed, type NestedParse, type SyntaxNode, type SyntaxNodeRef } from "@lezer/common";
import { styleTags, tags as t } from "@lezer/highlight";
import { HTML_SCRIPT_TYPES, HTML_STYLE_ATTRIBUTE } from "../htmlScripts";
import { interpolationParser } from "../interpolation";
import { parser } from "./parser";

const baseHTML = html({
  selfClosingTags: true,
  nestedLanguages: HTML_SCRIPT_TYPES,
  nestedAttributes: HTML_STYLE_ATTRIBUTE,
});

const GSP_COMMENT = { block: { open: "%{--", close: "--}%" } };

/** The delimiters of the elements, opening to closing. */
const DELIMITERS = {
  "<%": ["%>"],
  "<%=": ["%>"],
  "<%!": ["%>"],
  "<%@": ["%>"],
  "%{": ["}%"],
  "!{": ["DeclarationEnd"],
  "@{": ["DirectiveEnd"],
  "${": ["ExpressionEnd"],
};

const templateParser = parser.configure({
  props: [
    styleTags({
      Comment: t.blockComment,
      '"<%" "<%=" "<%!" "<%@" "%>" "%{" "}%" "!{" "@{" DeclarationEnd DirectiveEnd': t.processingInstruction,
      '"${" ExpressionEnd': t.special(t.brace),
      DirectiveName: t.keyword,
      AttributeName: t.attributeName,
      AttributeValue: t.attributeValue,
      Is: t.definitionOperator,
    }),
    foldNodeProp.add({
      "Scriptlet OutputScriptlet Declaration Expression": foldInside,
      Comment: (node, state) => ({
        from: node.from + 4,
        to: /^--(?:\}%|%>)$/.test(state.sliceDoc(node.to - 4, node.to)) ? node.to - 4 : node.to,
      }),
    }),
    NodeProp.closedBy.add((type) => DELIMITERS[type.name as keyof typeof DELIMITERS]),
    NodeProp.openedBy.add({
      "%>": ["<%", "<%=", "<%!", "<%@"],
      "}%": ["%{"],
      DeclarationEnd: ["!{"],
      DirectiveEnd: ["@{"],
      ExpressionEnd: ["${"],
    }),
  ],
});

const htmlMixed: NestedParse = { parser: baseHTML.language.parser, overlay: (node) => node.name == "Text" };
const groovyMixed: NestedParse = { parser: StreamLanguage.define(interpolationParser(groovy, "Groovy")).parser };

function mixGsp(node: SyntaxNodeRef): NestedParse | null {
  if (node.type.isTop) return htmlMixed;
  return node.name.endsWith("Code") ? groovyMixed : null;
}

export const gspLanguage = LRLanguage.define({
  name: "gsp",
  parser: templateParser.configure({ wrap: parseMixed(mixGsp) }),
  languageData: { commentTokens: GSP_COMMENT },
});

/** Strings and comments, whose brackets do not count; those that can span lines may lack their end. */
const NOT_CODE =
  /"""(?:[^\\]|\\[^])*?(?:"""|$)|'''(?:[^\\]|\\[^])*?(?:'''|$)|\/\*[^]*?(?:\*\/|$)|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\/\/.*/g;
const CLOSED = /^(?:"""[^]*"""|'''[^]*'''|\/\*[^]*\*\/)$/;

/** Whether `code` ends inside a multi-line string or comment. */
function endsInLiteral(code: string): boolean {
  const last = [...code.matchAll(NOT_CODE)].at(-1);
  if (!last || last.index + last[0].length < code.length) return false;
  return /^(?:"""|'''|\/\*)/.test(last[0]) && !CLOSED.test(last[0]);
}

/** The brackets `code` leaves open, or closes when negative; those closed first in the line indented it already. */
function openBrackets(code: string): number {
  let open = 0;
  for (const ch of code.replace(NOT_CODE, "").replace(/^[\s)\]}]+/, "")) {
    if ("([{".includes(ch)) open++;
    else if (")]}".includes(ch)) open--;
  }
  return open;
}

/** A line of an element that spans lines: as the code line before it, one unit in after an open bracket. */
function codeIndent(cx: IndentContext, element: SyntaxNode, pos: number): number {
  const { doc } = cx.state;
  const after = cx.textAfterPos(pos, 1);
  const start = element.firstChild!;
  const end = element.lastChild!;
  // In a multi-line string or comment the text keeps its own indentation.
  if (endsInLiteral(doc.sliceString(start.to, pos))) return cx.lineIndent(pos, -1);
  // Only the closing delimiter follows; `after` is empty when the caret gets a line between two of them.
  const code = end.from - pos;
  if (end !== start && code >= 0 && code < after.length && !/\S/.test(after.slice(0, code)))
    return cx.lineIndent(start.from);
  // Back over blank lines and to the first line of a literal.
  let line = doc.lineAt(pos);
  const before = () => doc.sliceString(Math.max(line.from, start.to), pos);
  while (line.from > start.from && (!/\S/.test(before()) || endsInLiteral(doc.sliceString(start.to, line.from))))
    line = doc.lineAt(line.from - 1);
  // Only the opening delimiter is on the line before.
  const open = /\S/.test(before()) ? openBrackets(before()) : 1;
  const units = Math.sign(open) - (/^\s*[)\]}]/.test(after) ? 1 : 0);
  return Math.max(0, cx.lineIndent(line.from) + units * cx.unit);
}

/** Next to an element, where the HTML tree does not reach: one unit in from the tag around it. */
function markupIndent(cx: IndentContext, element: SyntaxNode, pos: number): number {
  let node: SyntaxNode | null = syntaxTree(cx.state).resolveInner(element.from, -1);
  while (node && !(node.name === "Element" && node.to > pos)) node = node.parent;
  if (!node || /^<(?:script|style|pre|textarea)\b/i.test(cx.state.sliceDoc(node.from, node.from + 10)))
    return cx.lineIndent(pos, -1);
  return cx.lineIndent(node.from) + (/^\s*<\//.test(cx.textAfterPos(pos, 1)) ? 0 : cx.unit);
}

/** The Groovy mode's own indentation reads whole lines, the markup and `<%` before the code included. */
const gspIndent = indentService.of((cx, pos) => {
  const tree = syntaxTree(cx.state);
  if (tree.length < pos) return undefined;
  const top = tree.topNode;
  const element = [top.childBefore(pos), top.childAfter(pos)].find(
    (node) => node && !node.type.isError && node.name !== "Text" && node.from <= pos && node.to >= pos,
  );
  if (!element) return undefined;
  if (element.from === pos || element.to === pos) return markupIndent(cx, element, pos);
  return element.name === "Comment" ? cx.lineIndent(pos, -1) : codeIndent(cx, element, pos);
});

export function gsp(): LanguageSupport {
  return new LanguageSupport(gspLanguage, [
    baseHTML.support,
    // Markup is commented out with a GSP comment, which stays out of the page sent to the browser.
    baseHTML.language.data.of({ commentTokens: GSP_COMMENT }),
    gspIndent,
  ]);
}
