/**
 * FreeMarker templates: `freemarker.grammar` parses the template layer (directives,
 * user-defined directive calls, interpolations, comments), and the text between its
 * elements is one HTML document, an overlay as in Django and JSP templates, so markup
 * split by a directive still nests, `href="${url}"` is an attribute with a hole, and
 * `<script>` / `<style>` get JavaScript and CSS. Block directives fold, indent their
 * content and match their end tags; finishing a block directive adds its end tag.
 * Completion offers directives after `<#`, the open blocks' end tags after `</` and
 * built-ins after `?`.
 */
import {
  LRLanguage,
  LanguageSupport,
  bracketMatchingHandle,
  foldNodeProp,
  indentNodeProp,
  syntaxTree,
  type TreeIndentContext,
} from "@codemirror/language";
import { html } from "@codemirror/lang-html";
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorSelection, EditorState, Prec, type Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { styleTags, tags as t } from "@lezer/highlight";
import { NodeProp, parseMixed, type SyntaxNode, type SyntaxNodeRef } from "@lezer/common";
import { HTML_SCRIPT_TYPES, HTML_STYLE_ATTRIBUTE } from "../htmlScripts";
import { parser } from "./parser";
import { BLOCK_DIRECTIVES, CAPTURING, DIRECTIVES, RAW_DIRECTIVES } from "./tokens";

const baseHTML = html({
  selfClosingTags: true,
  nestedLanguages: HTML_SCRIPT_TYPES,
  nestedAttributes: HTML_STYLE_ATTRIBUTE,
});

const FTL_COMMENT = { block: { open: "<#--", close: "-->" } };
const SQUARE_COMMENT = { block: { open: "[#--", close: "--]" } };

const OPENERS = ["OpenTag", "RawTag"];

const startTagOf = (element: SyntaxNode) => element.firstChild;
const endTagOf = (element: SyntaxNode) => (element.lastChild?.name == "EndTag" ? element.lastChild : null);
const tagNameOf = (node: SyntaxNode) => node.getChild("DirectiveName") ?? node.getChild("MacroName");

/** The content of a block: from the end of its start tag to its end tag (or the end of the block). */
function foldBlock(element: SyntaxNode, state: EditorState) {
  const start = startTagOf(element);
  const end = endTagOf(element);
  if (!start) return null;
  // An end tag the parser inserted to recover is empty.
  const to = end && end.to > end.from ? end.from : element.to;
  return start.to < to && state.doc.lineAt(start.to).number < state.doc.lineAt(to).number
    ? { from: start.to, to }
    : null;
}

const MIDDLE = new Set([...BLOCK_DIRECTIVES.values()].flat());
const CLOSING_LINE = /^\s*(?:<|\[)(?:\/[#@]|#([A-Za-z]+))/;

/** A block's content one unit in from its start tag's line; its middle and end tags at that line's indent. */
function indentBlock(cx: TreeIndentContext) {
  const start = startTagOf(cx.node);
  if (!start) return null;
  const base = cx.lineIndent(start.from);
  const m = CLOSING_LINE.exec(cx.textAfter);
  return m && (!m[1] || MIDDLE.has(m[1])) ? base : base + cx.unit;
}

const templateParser = parser.configure({
  props: [
    styleTags({
      "TagStart OpenTagStart RawTagStart MidTagStart EndTagStart StrayEndTagStart TagEnd SelfCloseEnd InterpolationStart InterpolationEnd":
        t.special(t.brace),
      DirectiveName: t.keyword,
      MacroName: t.function(t.variableName),
      "Comment RawBody": t.blockComment,
      VariableName: t.variableName,
      "PropertyName Member/.": t.propertyName,
      "BuiltInName BuiltIn/?": t.standard(t.function(t.variableName)),
      String: t.string,
      Number: t.number,
      BooleanLiteral: t.bool,
      "Operator CompareOp": t.operator,
      "as in using gt gte lt lte": t.keyword,
      "( ) [ ] { }": t.bracket,
    }),
    foldNodeProp.add({ "Element RawElement": foldBlock }),
    indentNodeProp.add({
      Element: indentBlock,
      // The raw content keeps its own indentation.
      RawElement: () => null,
    }),
    NodeProp.closedBy.add({ "OpenTag RawTag": ["EndTag"] }),
    NodeProp.openedBy.add({ EndTag: OPENERS }),
    bracketMatchingHandle.add({ "OpenTag RawTag EndTag": tagNameOf }),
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

export const freemarkerLanguage = LRLanguage.define({
  name: "freemarker",
  parser: templateParser.configure({ wrap: parseMixed((node) => (node.type.isTop ? htmlMixed : null)) }),
});

/** Where the template layer reaches: FreeMarker's own nodes, or the HTML outside `<script>` and `<style>`. */
function inTemplate(state: EditorState, pos: number): boolean {
  return freemarkerLanguage.isActiveAt(state, pos, -1) || baseHTML.language.isActiveAt(state, pos, -1);
}

const squareSyntaxOf = new WeakMap<Text, boolean>();

/** The square tag syntax, when the template's first directive uses it. */
function squareSyntax(state: EditorState): boolean {
  let square = squareSyntaxOf.get(state.doc);
  if (square == undefined) {
    const head = state.sliceDoc(0, Math.min(state.doc.length, 20_000));
    square = /<\/?[#@][A-Za-z]|\[\/?[#@][A-Za-z]/.exec(head)?.[0][0] == "[";
    squareSyntaxOf.set(state.doc, square);
  }
  return square;
}

/** The blocks open at `pos`, innermost first, as `#if` / `@badge`. */
function openBlocks(state: EditorState, pos: number): string[] {
  const names: string[] = [];
  for (let node: SyntaxNode | null = syntaxTree(state).resolve(pos, -1); node; node = node.parent) {
    if (node.name != "Element" && node.name != "RawElement") continue;
    const start = startTagOf(node);
    const name = start && tagNameOf(start);
    if (start && name && start.to <= pos) {
      names.push(state.sliceDoc(start.from, name.from).replace(/^[<[]/, "") + state.sliceDoc(name.from, name.to));
    }
  }
  return names;
}

/** Whether the block `name` opened before `pos` has no end tag after it, nested blocks counted. */
function unclosed(state: EditorState, sigil: string, name: string, pos: number): boolean {
  const rest = state.sliceDoc(pos);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`[<\\[](/)?${sigil}${escaped}(?![\\w.:-])`, "g");
  let depth = 0;
  for (let m; (m = re.exec(rest));) {
    if (!m[1]) depth++;
    else if (depth-- == 0) return false;
  }
  return true;
}

const TAG_BEFORE = /[<[]([#@])([A-Za-z_][\w.:-]*)(?:\s[^<>[\]]*)?$/;

/** Typing the `>` (`]`) of a block directive or a call with content adds its end tag after the caret. */
const closeBlock = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  if ((text != ">" && text != "]") || from != to || state.selection.ranges.length > 1 || state.readOnly) return false;
  const square = squareSyntax(state);
  if ((text == "]") != square) return false;
  const line = state.doc.lineAt(from);
  const before = state.sliceDoc(line.from, from);
  const m = TAG_BEFORE.exec(before);
  if (!m || before.endsWith("/") || (m[0][0] == "[") != square) return false;
  const [, sigil, name] = m;
  // `<#assign x>…</#assign>` captures its content; `<#assign x = 1>` doesn't.
  const assigns = /(?:^|[^=!<>])=(?!=)/.test(before.slice(before.length - m[0].length + 2 + name!.length));
  const block = BLOCK_DIRECTIVES.has(name!) || RAW_DIRECTIVES.has(name!) || (CAPTURING.has(name!) && !assigns);
  if (sigil == "#" && !block) return false;
  if (!inTemplate(state, from - m[0].length)) return false;
  if (!unclosed(state, sigil!, name!, from)) return false;
  const close = square ? `[/${sigil}${name}]` : `</${sigil}${name}>`;
  view.dispatch({
    changes: { from, insert: text + close },
    selection: EditorSelection.cursor(from + 1),
    userEvent: "input.type",
  });
  return true;
});

const DIRECTIVE_OPTIONS: Completion[] = DIRECTIVES.map((label) => ({ label, type: "keyword" }));

/** Built-ins most templates use, for completion after `?`. */
const BUILT_INS = [
  "api",
  "boolean",
  "c",
  "c_lower_case",
  "cap_first",
  "capitalize",
  "chop_linebreaks",
  "chunk",
  "contains",
  "counter",
  "date",
  "datetime",
  "default",
  "drop_while",
  "ends_with",
  "ensure_ends_with",
  "ensure_starts_with",
  "eval",
  "eval_json",
  "filter",
  "first",
  "groups",
  "has_content",
  "has_next",
  "html",
  "if_exists",
  "index",
  "index_of",
  "interpret",
  "is_boolean",
  "is_date",
  "is_even_item",
  "is_first",
  "is_hash",
  "is_last",
  "is_number",
  "is_odd_item",
  "is_sequence",
  "is_string",
  "item_cycle",
  "item_parity",
  "j_string",
  "join",
  "js_string",
  "json_string",
  "keep_after",
  "keep_after_last",
  "keep_before",
  "keep_before_last",
  "keys",
  "last",
  "last_index_of",
  "left_pad",
  "length",
  "lower_case",
  "map",
  "matches",
  "max",
  "min",
  "no_esc",
  "number",
  "number_to_date",
  "number_to_datetime",
  "remove_beginning",
  "remove_ending",
  "replace",
  "reverse",
  "right_pad",
  "round",
  "seq_contains",
  "seq_index_of",
  "size",
  "sort",
  "sort_by",
  "split",
  "starts_with",
  "string",
  "substring",
  "switch",
  "take_while",
  "then",
  "time",
  "trim",
  "truncate",
  "uncap_first",
  "upper_case",
  "url",
  "values",
  "word_list",
  "xhtml",
  "xml",
].map((label): Completion => ({ label, type: "function" }));

/** `<#…`, `</#…` and `?…` inside the template layer. */
function templateCompletion(context: CompletionContext): CompletionResult | null {
  const { state } = context;
  const end = context.matchBefore(/[<[]\/(?:[#@][\w.:-]*)?$/);
  if (end) {
    const from = end.from + 2;
    const options = openBlocks(state, from).map((block, i) => ({ label: block, type: "keyword", boost: 99 - i }));
    return options.length ? { from, options, validFor: /^(?:[#@][\w.:-]*)?$/ } : null;
  }
  const directive = context.matchBefore(/[<[]#\w*$/);
  if (directive) {
    if ((directive.text[0] == "[") != squareSyntax(state)) return null;
    const name = /\w*$/.exec(directive.text)![0];
    return { from: directive.to - name.length, options: DIRECTIVE_OPTIONS, validFor: /^\w*$/ };
  }
  const builtIn = context.matchBefore(/\?\w*$/);
  // The `?` is a built-in's, not text or a string's.
  const mark = builtIn && syntaxTree(state).resolveInner(builtIn.from + 1, -1);
  if (builtIn && mark && (mark.name == "BuiltIn" || mark.parent?.name == "BuiltIn")) {
    return { from: builtIn.from + 1, options: BUILT_INS, validFor: /^\w*$/ };
  }
  return null;
}

export function freemarker(): LanguageSupport {
  return new LanguageSupport(freemarkerLanguage, [
    // Before HTML's, so the template's completions come first.
    baseHTML.language.data.of({ autocomplete: templateCompletion }),
    baseHTML.support,
    // Markup is commented out with a template comment, which FreeMarker drops from the page.
    baseHTML.language.data.of({ commentTokens: FTL_COMMENT }),
    freemarkerLanguage.data.of({ autocomplete: templateCompletion, commentTokens: FTL_COMMENT }),
    // In the square syntax, `[#-- --]`.
    Prec.highest(
      EditorState.languageData.of((state, pos) =>
        squareSyntax(state) && inTemplate(state, pos) ? [{ commentTokens: SQUARE_COMMENT }] : [],
      ),
    ),
    Prec.high(closeBlock),
  ]);
}
