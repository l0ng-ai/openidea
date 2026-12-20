/**
 * PyCharm's "Convert single-quoted string to double-quoted string" (and back) on the string at the
 * caret: the quotes flip, a quote of the new kind inside is escaped and an escaped quote of the old
 * kind loses its backslash. An implicit concatenation whose parts all share the quote flips as a whole.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

const STRINGS = new Set(["String", "FormatString"]);

const flip = (quote: string) => (quote === "'" ? '"' : "'");

/** The quote of a terminated, single-line string element, or null when it can't be converted. */
function quoteOf(state: EditorState, node: SyntaxNode): string | null {
  const text = state.sliceDoc(node.from, node.to);
  const prefix = /^[A-Za-z]*/.exec(text)![0];
  const quote = text[prefix.length];
  if ((quote !== "'" && quote !== '"') || text.startsWith(quote.repeat(3), prefix.length)) return null;
  const body = text.slice(prefix.length + 1, -1);
  if (text.length < prefix.length + 2 || !text.endsWith(quote) || /(?:^|[^\\])(?:\\\\)*\\$/.test(body)) return null;
  const nested = nestedStrings(node);
  if (!nested || nested.some((n) => !quoteOf(state, n))) return null;
  // A raw string keeps its backslashes, so a quote of its own text that would need (or lose) one can't flip.
  if (/r/i.test(prefix)) {
    let own = "";
    let at = node.from + prefix.length + 1;
    for (const n of nested) {
      own += state.sliceDoc(at, n.from);
      at = n.to;
    }
    own += state.sliceDoc(at, node.to - 1);
    if (own.includes(flip(quote)) || own.includes(`\\${quote}`)) return null;
  }
  return quote;
}

/**
 * The outermost strings inside a format string's replacement fields, or null when a self-documenting
 * field (`{d["k"]=}`) has one: Python prints that field's source, so flipping it would change the value.
 */
function nestedStrings(node: SyntaxNode): SyntaxNode[] | null {
  const out: SyntaxNode[] = [];
  if (node.name !== "FormatString") return out;
  for (const field of node.getChildren("FormatReplacement")) {
    const before = out.length;
    field.cursor().iterate((n) => {
      if (!STRINGS.has(n.name)) return true;
      out.push(n.node);
      return false;
    });
    if (out.length > before && field.getChild("FormatSelfDoc")) return null;
  }
  return out;
}

/** `text` with `quote` and the other quote swapped, escapes adjusted (PyCharm's `PyQuotesUtil`). */
function flipText(text: string, quote: string): string {
  const target = flip(quote);
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === quote) out += target;
    else if (ch === target) out += `\\${target}`;
    else if (ch === "\\" && i + 1 < text.length) {
      const next = text[++i]!;
      out += next === quote ? next : ch + next;
    } else out += ch;
  }
  return out;
}

/** The converted text of a string element; nested strings in replacement fields flip their own quotes. */
function converted(state: EditorState, node: SyntaxNode, quote: string): string {
  let out = "";
  let at = node.from;
  for (const nested of nestedStrings(node)!) {
    out += flipText(state.sliceDoc(at, nested.from), quote);
    out += converted(state, nested, quoteOf(state, nested)!);
    at = nested.to;
  }
  return out + flipText(state.sliceDoc(at, node.to), quote);
}

/** The top-level string element at the caret, outside any replacement field. */
function stringAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    while (node && !STRINGS.has(node.name) && node.name !== "FormatReplacement") node = node.parent;
    if (!node || node.name === "FormatReplacement") continue;
    for (let up = node.parent; up; up = up.parent) if (up.name === "FormatReplacement") return null;
    return node;
  }
  return null;
}

/** Whether `literal` (a string or an implicit concatenation) is the docstring of a module, class or function. */
function isDocstring(state: EditorState, literal: SyntaxNode): boolean {
  const parts = literal.name === "ContinuedString" ? literal.getChildren("String") : [literal];
  // Bytes and f-strings never become `__doc__`.
  if (literal.getChildren("FormatString").length || literal.name === "FormatString") return false;
  if (parts.some((part) => !/^(?:r|u|ru|ur)?["']/i.test(state.sliceDoc(part.from, part.from + 3)))) return false;
  let statement = literal.parent;
  while (statement?.name === "ParenthesizedExpression") statement = statement.parent;
  if (statement?.name !== "ExpressionStatement") return false;
  let first = statement.parent?.firstChild ?? null;
  while (first && (first.name === ":" || first.name === "Comment")) first = first.nextSibling;
  if (first?.from !== statement.from) return false;
  const owner = statement.parent!;
  return (
    owner.name === "Script" ||
    (owner.name === "Body" && /^(?:Function|Class)Definition$/.test(owner.parent?.name ?? ""))
  );
}

/** The string at the caret with its quote and the parts that flip, or null when not offered. */
function conversionAt(view: EditorView): { element: SyntaxNode; quote: string; parts: SyntaxNode[] } | null {
  const { state } = view;
  const selection = state.selection.main;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !selection.empty) return null;
  const element = stringAt(state, selection.head);
  const quote = element && quoteOf(state, element);
  if (!element || !quote) return null;
  const literal = element.parent?.name === "ContinuedString" ? element.parent : element;
  if (isDocstring(state, literal)) return null;
  const parts: SyntaxNode[] = [];
  for (let part = literal.firstChild; part; part = part.nextSibling) if (STRINGS.has(part.name)) parts.push(part);
  const whole = literal !== element && parts.every((part) => quoteOf(state, part) === quote);
  return { element, quote, parts: whole ? parts : [element] };
}

export function pythonQuoteIntentions(view: EditorView): ContributedIntention[] {
  const listed = conversionAt(view);
  if (!listed) return [];
  return [
    {
      id: "python.convertQuotes",
      label:
        listed.quote === "'"
          ? tx`Convert single-quoted string to double-quoted string`
          : tx`Convert double-quoted string to single-quoted string`,
      icon: "bulb",
      run: () => {
        // The document or caret may have moved since the list was shown: flip only the string it named.
        const now = conversionAt(view);
        if (!now || now.quote !== listed.quote || now.element.from !== listed.element.from) return;
        const { state } = view;
        view.dispatch({
          changes: now.parts.map((part) => ({
            from: part.from,
            to: part.to,
            insert: converted(state, part, now.quote),
          })),
          userEvent: "input",
        });
      },
    },
  ];
}
