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

/**
 * The `t`, `rt` or `tr` in front of a template string (Python 3.14), or "". The parser doesn't know the
 * prefix: it reads a name followed by a plain string, without replacement fields.
 */
export function templatePrefix(state: EditorState, node: SyntaxNode): string {
  if (node.name !== "String") return "";
  return /(?:^|\W)(t|rt|tr)$/i.exec(state.sliceDoc(Math.max(0, node.from - 3), node.from))?.[1] ?? "";
}

/**
 * What a template string's replacement fields hold: a quote, no quote, or a field left open because the
 * parser ended the string at a nested quote. Strings in fields can't be told apart, so only "plain" converts.
 */
function templateFields(state: EditorState, node: SyntaxNode): "plain" | "quoted" | "open" {
  if (!templatePrefix(state, node)) return "plain";
  const body = state.sliceDoc(node.from + 1, node.to - 1);
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (depth === 0 && ch === "{" && body[i + 1] === "{") i++;
    else if (ch === "{") depth++;
    else if (ch === "}" && depth > 0) depth--;
    else if (depth > 0 && (ch === "'" || ch === '"')) {
      quoted = true;
      // A brace in the nested string doesn't close the field.
      for (i++; i < body.length && body[i] !== ch; i++) if (body[i] === "\\") i++;
    }
  }
  return depth > 0 ? "open" : quoted ? "quoted" : "plain";
}

/**
 * Whether `node` may start in the middle of a string: before it on its logical line is a template string cut
 * at a nested quote, or a quote the parser skipped while it recovered from earlier template strings.
 */
export function afterCutTemplate(state: EditorState, node: SyntaxNode): boolean {
  let line = state.doc.lineAt(node.from);
  while (line.number > 1 && state.doc.line(line.number - 1).text.endsWith("\\")) line = state.doc.line(line.number - 1);
  let cut = false;
  syntaxTree(state).iterate({
    from: line.from,
    to: node.from,
    enter: (n) => {
      if (n.from >= node.from) return false;
      if (n.name === "String") cut ||= templateFields(state, n.node) === "open";
      else if (n.type.isError && !n.node.firstChild) cut ||= /['"]/.test(state.sliceDoc(n.from, n.to));
      return !cut;
    },
  });
  return cut;
}

/** The quote of a terminated, single-line string element, or null when it can't be converted. */
function quoteOf(state: EditorState, node: SyntaxNode): string | null {
  const text = state.sliceDoc(node.from, node.to);
  const prefix = /^[A-Za-z]*/.exec(text)![0];
  const quote = text[prefix.length];
  if ((quote !== "'" && quote !== '"') || text.startsWith(quote.repeat(3), prefix.length)) return null;
  const body = text.slice(prefix.length + 1, -1);
  if (text.length < prefix.length + 2 || !text.endsWith(quote) || /(?:^|[^\\])(?:\\\\)*\\$/.test(body)) return null;
  if (templateFields(state, node) !== "plain") return null;
  const nested = nestedStrings(state, node);
  if (!nested || nested.some((n) => !quoteOf(state, n))) return null;
  // A raw string keeps its backslashes, so a quote of its own text that would need (or lose) one can't flip.
  if (/r/i.test(templatePrefix(state, node) + prefix)) {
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
 * Also null when a field doesn't parse because of a template string in it.
 */
function nestedStrings(state: EditorState, node: SyntaxNode): SyntaxNode[] | null {
  const out: SyntaxNode[] = [];
  if (node.name !== "FormatString") return out;
  const template = /\W(?:t|rt|tr)["']/i.test(state.sliceDoc(node.from, node.to));
  for (const field of node.getChildren("FormatReplacement")) {
    const before = out.length;
    let broken = false;
    field.cursor().iterate((n) => {
      broken ||= template && n.type.isError;
      if (!STRINGS.has(n.name)) return true;
      out.push(n.node);
      return false;
    });
    if (broken || (out.length > before && field.getChild("FormatSelfDoc"))) return null;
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
  for (const nested of nestedStrings(state, node)!) {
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
export function isDocstring(state: EditorState, literal: SyntaxNode): boolean {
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
  if (!element || !quote || afterCutTemplate(state, element)) return null;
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
