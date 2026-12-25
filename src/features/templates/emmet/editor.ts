/** Editor side of Emmet: abbreviation expansion, Surround with Emmet and Update Tag with Emmet. */
import { snippet } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { enclosingTag, expandAt, JSX_LANGUAGES, syntaxAt, updateTagEdits, wrapSyntax, type EmmetSyntax } from "./model";
import { useEmmetSettings } from "./store";

const JSX: EmmetSyntax = { type: "markup", syntax: "jsx" };

/** Element names a bare word after `return` / `=>` expands as, so `return value` + Tab stays code. */
const HTML_TAGS = new Set(
  (
    "a article aside b blockquote br button canvas code dd details dialog div dl dt em fieldset figure footer " +
    "form h1 h2 h3 h4 h5 h6 header hr i iframe img input label legend li main nav ol option p pre section " +
    "select small span strong summary svg table tbody td textarea tfoot th thead tr ul video"
  ).split(" "),
);

/**
 * Where an abbreviation starting at `from` becomes JSX: among an element's
 * children, or as the value of `return` / an arrow function (`return (div`)
 * when it reads as markup — Emmet operators, an HTML element name or a
 * component name.
 */
function jsxAbbreviationContext(state: EditorState, from: number, abbr: string): boolean {
  const node = syntaxTree(state).resolveInner(from, 1);
  if (node.name === "JSXText") return true;
  if (!node.type.isTop && /String|Comment|Template|JSX/.test(node.name)) return false;
  if (!/(?:\breturn|=>)\s*\(?\s*$/.test(state.sliceDoc(Math.max(0, from - 200), from))) return false;
  return /[.#>+*^[{:]/.test(abbr) || HTML_TAGS.has(abbr) || /^[A-Z]/.test(abbr);
}

/** Expands the Emmet abbreviation before the caret in a `language` document. */
export function expandEmmetAtCaret(view: EditorView, language: string): boolean {
  if (!useEmmetSettings.getState().enabled) return false;
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty || state.selection.ranges.length > 1) return false;
  const jsx = JSX_LANGUAGES.has(language);
  const syntax = jsx ? JSX : syntaxAt(language, state.sliceDoc(0, sel.head));
  if (!syntax) return false;
  const line = state.doc.lineAt(sel.head);
  const found = expandAt(line.text, sel.head - line.from, syntax);
  if (!found) return false;
  const from = line.from + found.from;
  if (jsx && !jsxAbbreviationContext(state, from, line.text.slice(found.from, found.to))) return false;
  snippet(found.snippet)(view, null, from, line.from + found.to);
  return true;
}

/** The markup syntax for wrapping `from..to` of a `language` document, or null where that is not markup. */
export function surroundSyntax(state: EditorState, language: string, from: number, to: number): EmmetSyntax | null {
  if (JSX_LANGUAGES.has(language)) return isJsxRange(state, from, to) ? JSX : null;
  // Without a selection the range is the caret's line.
  return wrapSyntax(state.doc.toString(), language, from, to, state.selection.main.empty);
}

/** Whether `from..to` is a JSX element, or whole children of one (text may be cut). */
export function isJsxRange(state: EditorState, from: number, to: number): boolean {
  const tree = syntaxTree(state);
  /** The element or element's child that starts (`side` 1) or ends (-1) at `pos`. */
  const nodeAt = (pos: number, side: 1 | -1, parent?: SyntaxNode) => {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name === "JSXText") return node;
      if ((side === 1 ? node.from : node.to) !== pos) return null;
      const child = node.parent?.name === "JSXElement" && /^JSX(Element|Escape)$/.test(node.name);
      if (parent ? child && sameNode(node.parent!, parent) : child || node.name === "JSXElement") return node;
    }
    return null;
  };
  const first = nodeAt(from, 1);
  if (!first) return false;
  if (first.parent?.name !== "JSXElement") return first.to === to;
  const last = nodeAt(to, -1, first.parent);
  return !!last?.parent && sameNode(last.parent, first.parent);
}

const sameNode = (a: SyntaxNode, b: SyntaxNode) => a.from === b.from && a.to === b.to && a.name === b.name;

/** The enclosing tag's name at the caret (for the prompt). */
export function tagAtCaret(view: EditorView, language: string): string | null {
  return enclosingTag(view.state.doc.toString(), view.state.selection.main.head, language)?.name ?? null;
}

/** Applies `abbreviation` to the tag enclosing the caret; false when nothing changed. */
export function updateTag(view: EditorView, language: string, abbreviation: string): boolean {
  if (!useEmmetSettings.getState().enabled) return false;
  const tag = enclosingTag(view.state.doc.toString(), view.state.selection.main.head, language);
  const edits = tag && updateTagEdits(tag, abbreviation);
  if (!edits) return false;
  view.dispatch({ changes: edits, userEvent: "input.emmet", scrollIntoView: true });
  return true;
}
