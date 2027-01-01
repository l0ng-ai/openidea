/**
 * Razor views, pages and components (`.cshtml`, `.razor`), layered like the Razor editor in
 * Visual Studio: `scan.ts` splits the file into markup, C# and Razor syntax, and the markup
 * around the C# is one HTML document. That is an overlay, so `<a href="@Url.Action("x")">`
 * is an attribute with a hole and an element closed after `@if (…) { … }` still nests.
 *
 * Each Razor construct is one piece of C# of its own, an overlay too: the C# of `@if (…) { <p/> }
 * else { … }` is `if (…) {  } else { … }`. `@* *@` comments markup out, Razor blocks fold and match
 * their braces, and a line in a code block is indented by the code around it.
 */
import {
  Language,
  LanguageSupport,
  StreamLanguage,
  defineLanguageFacet,
  foldNodeProp,
  indentService,
  languageDataProp,
  syntaxTree,
  type IndentContext,
} from "@codemirror/language";
import { html } from "@codemirror/lang-html";
import { csharp } from "@codemirror/legacy-modes/mode/clike";
import { EditorSelection, Prec, type EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { styleTags, tags as t } from "@lezer/highlight";
import {
  NodeSet,
  NodeType,
  Parser,
  Tree,
  parseMixed,
  type Input,
  type NestedParse,
  type PartialParse,
  type SyntaxNode,
  type SyntaxNodeRef,
  type TreeFragment,
} from "@lezer/common";
import { HTML_SCRIPT_TYPES, HTML_STYLE_ATTRIBUTE } from "../htmlScripts";
import { interpolationParser } from "../interpolation";
import { scanRazor, type RazorNode, type RazorNodeName } from "./scan";

const RAZOR_COMMENT = { block: { open: "@*", close: "*@" } };

const NAMES: readonly RazorNodeName[] = [
  "Document",
  "Text",
  "CSharp",
  "Transition",
  "MarkupTransition",
  "RazorComment",
  "DirectiveName",
  "DirectiveValue",
  "Expression",
  "CodeBlock",
  "Statement",
  "Directive",
  "Markup",
  "Block",
  "{",
  "}",
  "(",
  ")",
];
const ID = new Map(NAMES.map((name, id) => [name, id]));

const razorData = defineLanguageFacet({ commentTokens: RAZOR_COMMENT });

/** The content between a construct's Razor braces (`@{ … }`, `@code { … }`, `@section S { … }`). */
function foldBraces(node: SyntaxNode) {
  const open = node.getChild("{");
  if (!open) return null;
  const close = node.getChild("}");
  return { from: open.to, to: close ? close.from : node.to };
}

const nodeSet = new NodeSet(NAMES.map((name, id) => NodeType.define({ id, name, top: id === 0 }))).extend(
  languageDataProp.add({ Document: razorData }),
  styleTags({
    'Transition MarkupTransition "{" "}" "(" ")"': t.special(t.brace),
    DirectiveName: t.keyword,
    DirectiveValue: t.string,
    RazorComment: t.blockComment,
  }),
  foldNodeProp.add({
    "CodeBlock Directive": foldBraces,
    // A statement body: its C# braces are the first and last character.
    Block: (node, state) =>
      state.sliceDoc(node.to - 1, node.to) === "}" ? { from: node.from + 1, to: node.to - 1 } : null,
    RazorComment: (node, state) => ({
      from: node.from + 2,
      to: node.to - node.from >= 4 && state.sliceDoc(node.to - 2, node.to) === "*@" ? node.to - 2 : node.to,
    }),
  }),
);

/** The Razor document type: the top of a syntax tree this mode parsed. */
export const razorDocumentType = nodeSet.types[0]!;

/**
 * Resolves inner nodes from the top every time. `Tree`'s own `resolveInner` starts from the node
 * of its previous call, and from inside a Razor construct it never gets back into the HTML
 * overlay of the document around it: `<p>` in `@{ … }` would resolve to a Razor `Text` node.
 */
class RazorTree extends Tree {
  override resolveInner(pos: number, side: -1 | 0 | 1 = 0): SyntaxNode {
    return this.topNode.resolveInner(pos, side);
  }
}

function toTree(node: RazorNode): Tree {
  return new (node.name === "Document" ? RazorTree : Tree)(
    nodeSet.types[ID.get(node.name)!]!,
    node.children.map(toTree),
    node.children.map((child) => child.from - node.from),
    node.to - node.from,
  );
}

/** One scan of the whole text: it is linear and fast, and the nested parses below stay incremental. */
class RazorParse implements PartialParse {
  parsedPos: number;
  stoppedAt: number | null = null;

  constructor(
    private readonly input: Input,
    private readonly ranges: readonly { from: number; to: number }[],
  ) {
    this.parsedPos = ranges[0]!.from;
  }

  advance(): Tree {
    const from = this.ranges[0]!.from,
      to = this.ranges[this.ranges.length - 1]!.to;
    this.parsedPos = to;
    return toTree(scanRazor(this.input.read(from, to)));
  }

  stopAt(pos: number) {
    this.stoppedAt = pos;
  }
}

const baseHTML = html({
  selfClosingTags: true,
  nestedLanguages: HTML_SCRIPT_TYPES,
  nestedAttributes: HTML_STYLE_ATTRIBUTE,
});

// The HTML overlay is on the document: every `Text` leaf, also those in markup inside code.
const htmlMixed: NestedParse = { parser: baseHTML.language.parser, overlay: (node) => node.name === "Text" };

// To reuse old inner trees, parseMixed takes those that the node at a mount's start and its
// ancestors had with the same parser, so each kind of mount has its own instance.
const csharpMode = interpolationParser(csharp, "C#");
const CSHARP: Partial<Record<RazorNodeName, Parser>> = {
  Expression: StreamLanguage.define(csharpMode).parser,
  CodeBlock: StreamLanguage.define(csharpMode).parser,
  Statement: StreamLanguage.define(csharpMode).parser,
  Directive: StreamLanguage.define(csharpMode).parser,
};

/** The C# of a construct: its `CSharp` leaves and those of its brace blocks, not of the markup in it. */
function csharpRanges(container: SyntaxNode): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  const add = (parent: SyntaxNode) => {
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (child.name === "Block") add(child);
      else if (child.name === "CSharp") {
        const last = out[out.length - 1];
        if (last && last.to === child.from) last.to = child.to;
        else out.push({ from: child.from, to: child.to });
      }
    }
  };
  add(container);
  return out;
}

function mixRazor(node: SyntaxNodeRef): NestedParse | null {
  if (node.name === "Document") return htmlMixed;
  const parser = CSHARP[node.name as RazorNodeName];
  if (!parser) return null;
  const overlay = csharpRanges(node.node);
  return overlay.length ? { parser, overlay } : null;
}

class RazorParser extends Parser {
  private readonly wrap = parseMixed(mixRazor);

  createParse(
    input: Input,
    fragments: readonly TreeFragment[],
    ranges: readonly { from: number; to: number }[],
  ): PartialParse {
    return this.wrap(new RazorParse(input, ranges), input, fragments, ranges);
  }
}

export const razorLanguage = new Language(razorData, new RazorParser(), [], "razor");

// ---- indentation ----

/** Brackets `code` leaves open (C# strings and comments skipped). */
function bracketDepth(code: string): number {
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === "/" && code[i + 1] === "/") {
      const end = code.indexOf("\n", i);
      if (end < 0) break;
      i = end;
    } else if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
    } else if (c === '"' || c === "'") {
      for (i++; i < code.length && code[i] !== c && code[i] !== "\n"; i++) if (code[i] === "\\") i++;
    } else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
  }
  return depth;
}

/** Brackets the C# of `container` opens from `start` up to `pos`. */
function depthIn(state: EditorState, container: SyntaxNode, start: number, pos: number): number {
  let depth = 0;
  for (let child = container.firstChild; child && child.from < pos; child = child.nextSibling) {
    if (child.name === "CSharp" && child.to > start)
      depth += bracketDepth(state.sliceDoc(Math.max(child.from, start), Math.min(child.to, pos)));
  }
  return depth;
}

const closesFirst = (cx: IndentContext, pos: number) => /^\s*[)\]}]/.test(cx.textAfterPos(pos, 1));

/** A line of C# in a code block or statement body: one unit in from the line of its brace, and per bracket open. */
function bodyIndent(cx: IndentContext, container: SyntaxNode, pos: number): number | undefined {
  const open = container.name === "Block" ? container.from : container.getChild("{")?.from;
  if (open === undefined || pos <= open) return undefined;
  const close = container.name === "Block" ? container.to - 1 : container.getChild("}")?.from;
  if (close !== undefined && pos > close) return undefined;
  const units = 1 + Math.max(0, depthIn(cx.state, container, open + 1, pos)) - (closesFirst(cx, pos) ? 1 : 0);
  return cx.lineIndent(open) + Math.max(0, units) * cx.unit;
}

/** A continued expression or statement header (`@Html.ActionLink("a",⏎`): one unit per bracket open. */
function continuationIndent(cx: IndentContext, container: SyntaxNode, pos: number): number | undefined {
  const units = depthIn(cx.state, container, container.from + 1, pos) - (closesFirst(cx, pos) ? 1 : 0);
  return units > 0 ? cx.lineIndent(container.from) + units * cx.unit : undefined;
}

/** Markup at the top of a section body: one unit in from `@section`; in an element, HTML's indentation. */
function sectionIndent(cx: IndentContext, section: SyntaxNode, pos: number): number | undefined {
  const open = section.getChild("{");
  if (!open || pos <= open.from) return undefined;
  const close = section.getChild("}");
  if (close && pos > close.from) return undefined;
  for (let node: SyntaxNode | null = syntaxTree(cx.state).resolveInner(pos, -1); node; node = node.parent) {
    if (node.name === "Element" && node.from > open.from && node.from < pos) return undefined;
  }
  return cx.lineIndent(open.from) + (closesFirst(cx, pos) ? 0 : cx.unit);
}

const razorIndent = indentService.of((cx, pos) => {
  const tree = syntaxTree(cx.state);
  if (tree.type !== razorDocumentType) return undefined;
  for (let node: SyntaxNode | null = tree.resolve(pos, 1); node; node = node.parent) {
    switch (node.name) {
      // Inside markup in code, the HTML around the line indents it.
      case "Markup":
        if (node.from < pos) return undefined;
        break;
      case "CodeBlock":
      case "Block":
        return bodyIndent(cx, node, pos);
      case "Directive": {
        const name = node.getChild("DirectiveName");
        if (name && cx.state.sliceDoc(name.from, name.to) === "section") return sectionIndent(cx, node, pos);
        return node.getChild("{") ? bodyIndent(cx, node, pos) : undefined;
      }
      case "Expression":
      case "Statement":
        return node.from < pos ? continuationIndent(cx, node, pos) : undefined;
    }
  }
  return undefined;
});

/** Typing `*` after `@` makes a comment: `@* | *@`. */
const closeComment = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  if (text !== "*" || from !== to || state.readOnly || state.selection.ranges.length > 1) return false;
  if (state.sliceDoc(from - 1, from) !== "@" || state.sliceDoc(from - 2, from - 1) === "@") return false;
  if (state.sliceDoc(from, from + 2) === "*@") return false;
  view.dispatch({
    changes: { from, insert: "*  *@" },
    selection: EditorSelection.cursor(from + 2),
    userEvent: "input.type",
  });
  return true;
});

export function razor(): LanguageSupport {
  return new LanguageSupport(razorLanguage, [
    baseHTML.support,
    // Markup is commented out with a Razor comment, which never reaches the page.
    baseHTML.language.data.of({ commentTokens: RAZOR_COMMENT }),
    razorIndent,
    Prec.high(closeComment),
  ]);
}
