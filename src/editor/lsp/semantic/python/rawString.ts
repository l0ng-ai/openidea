/**
 * PyCharm's "Convert to raw string literal" and "Convert to regular string literal" on the string,
 * bytes or f-string literal at the caret. Making a literal raw is offered only when every escape is
 * `\\`, so the value is unchanged and the raw literal cannot end in a single backslash; the reverse
 * doubles every backslash and keeps delimiter quotes escaped.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { hasError } from "./deMorgan";
import { afterCutTemplate, templatePrefix } from "./quotes";

const STRINGS = new Set(["String", "FormatString"]);
const STRING_PREFIX = /^(?:[uUbB]|[rR][bB]?|[bB][rR])?$/;
const FORMAT_PREFIX = /^(?:[fF]|[rR][fF]|[fF][rR])$/;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

interface LiteralInfo {
  node: SyntaxNode;
  prefix: string;
  quote: string;
  quoteChar: string;
  content: string;
  raw: boolean;
  format: boolean;
}

interface RawStringConversion {
  kind: "raw" | "regular";
  from: number;
  to: number;
  insert: string;
}

function endsWithOddBackslashes(text: string): boolean {
  let count = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === "\\"; i--) count++;
  return count % 2 === 1;
}

/** The prefix, quotes and content of a complete string literal, or null. */
function literalInfo(state: EditorState, node: SyntaxNode): LiteralInfo | null {
  if (!STRINGS.has(node.name)) return null;
  const text = state.sliceDoc(node.from, node.to);
  const prefix = /^[A-Za-z]*/.exec(text)![0];
  const format = node.name === "FormatString";
  if (format ? !FORMAT_PREFIX.test(prefix) : !STRING_PREFIX.test(prefix)) return null;
  const rest = text.slice(prefix.length);
  const quote = rest.startsWith('"""') || rest.startsWith("'''") ? rest.slice(0, 3) : rest.charAt(0);
  if (quote !== '"' && quote !== "'" && quote !== '"""' && quote !== "'''") return null;
  if (text.length < prefix.length + quote.length * 2 || !text.endsWith(quote)) return null;
  const contentFrom = node.from + prefix.length + quote.length;
  const contentTo = node.to - quote.length;
  if (contentTo < contentFrom) return null;
  const content = state.sliceDoc(contentFrom, contentTo);
  // A backslash before the closing delimiter continues the literal instead of ending it.
  let backslashes = 0;
  for (let i = content.length - 1; i >= 0 && content[i] === "\\"; i--) backslashes++;
  if (backslashes % 2 === 1) return null;
  if (hasError(node)) return null;
  return { node, prefix, quote, quoteChar: quote[0]!, content, raw: /[rR]/.test(prefix), format };
}

/** The innermost string or f-string node containing `pos`. */
function stringNodeAt(tree: Tree, pos: number): SyntaxNode | null {
  let found: SyntaxNode | null = null;
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    while (node && !STRINGS.has(node.name)) node = node.parent;
    if (!node || pos < node.from || pos > node.to) continue;
    if (!found || (node.from >= found.from && node.to <= found.to)) found = node;
  }
  return found;
}

function hasAdjacentString(node: SyntaxNode): boolean {
  if (node.parent?.name === "ContinuedString") return true;
  for (const sibling of [node.prevSibling, node.nextSibling]) {
    if (sibling && (STRINGS.has(sibling.name) || sibling.name === "ContinuedString")) return true;
  }
  return false;
}

/** Literal text with each `\\` turned into one `\`, or null if it has any other escape. */
function rawText(text: string): string | null {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    if (text[i + 1] !== "\\") return null;
    out += "\\";
    i++;
  }
  return out;
}

/** Raw literal text escaped for a regular literal: every backslash doubles, escaped quotes stay escaped. */
function regularText(text: string, quoteChar: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    out += "\\\\";
    if (text[i + 1] === quoteChar) {
      out += `\\${quoteChar}`;
      i++;
    }
  }
  return out;
}

interface FormatField {
  start: number;
  end: number;
}

/** End of a quoted string literal in an f-string expression, or -1. */
function skipQuoted(text: string, start: number): number {
  const quote = text[start]!;
  const triple = text.startsWith(quote.repeat(3), start);
  const delimiter = quote.repeat(triple ? 3 : 1);
  let i = start + delimiter.length;
  let backslashes = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      backslashes++;
      i++;
      continue;
    }
    if (ch === quote) {
      if (backslashes % 2 === 0 && (!triple || text.startsWith(delimiter, i))) return i + delimiter.length;
      backslashes = 0;
      i++;
      continue;
    }
    backslashes = 0;
    i++;
  }
  return -1;
}

/** End of the replacement field starting at `start`, or -1. */
function formatFieldEnd(content: string, start: number): number {
  let depth = 0;
  let parens = 0;
  let spec = false;
  let i = start;
  while (i < content.length) {
    const ch = content[i]!;
    if (ch === "'" || ch === '"') {
      const end = skipQuoted(content, i);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (ch === "#" && !spec) {
      const end = content.indexOf("\n", i);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    if (ch === "(" || ch === "[") parens++;
    else if (ch === ")" || ch === "]") parens = Math.max(0, parens - 1);
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
      if (depth < 0) return -1;
    } else if (ch === ":" && depth === 1 && parens === 0) spec = true;
    i++;
  }
  return -1;
}

/** Top-level replacement fields in an f-string's content, or null if braces are malformed. */
function formatFields(content: string): FormatField[] | null {
  const fields: FormatField[] = [];
  let i = 0;
  while (i < content.length) {
    const ch = content[i]!;
    if (ch === "{") {
      if (content[i + 1] === "{") {
        i += 2;
        continue;
      }
      const end = formatFieldEnd(content, i);
      if (end < 0) return null;
      fields.push({ start: i, end });
      i = end;
      continue;
    }
    if (ch === "}") {
      if (content[i + 1] !== "}") return null;
      i += 2;
      continue;
    }
    i++;
  }
  return fields;
}

/** The content of a non-raw literal converted to raw, with f-string fields kept verbatim. */
function rawContent(info: LiteralInfo): string | null {
  if (!info.format) return rawText(info.content);
  const fields = formatFields(info.content);
  if (!fields) return null;
  let out = "";
  let at = 0;
  for (const field of fields) {
    const gap = rawText(info.content.slice(at, field.start));
    if (gap === null) return null;
    const fieldText = info.content.slice(field.start, field.end);
    if (fieldText.includes("\\")) return null;
    out += gap + fieldText;
    at = field.end;
  }
  const tail = rawText(info.content.slice(at));
  return tail === null ? null : out + tail;
}

/** The content of a raw literal converted to regular, with f-string fields kept verbatim. */
function regularContent(info: LiteralInfo): string | null {
  if (!info.format) return regularText(info.content, info.quoteChar);
  const fields = formatFields(info.content);
  if (!fields) return null;
  let out = "";
  let at = 0;
  for (const field of fields) {
    out += regularText(info.content.slice(at, field.start), info.quoteChar);
    const fieldText = info.content.slice(field.start, field.end);
    if (fieldText.includes("\\")) return null;
    out += fieldText;
    at = field.end;
  }
  out += regularText(info.content.slice(at), info.quoteChar);
  return out;
}

function toRawConversion(state: EditorState, info: LiteralInfo): RawStringConversion | null {
  if (info.raw || /[uU]/.test(info.prefix)) return null;
  if (!info.content.includes("\\")) return null;
  // Adding the `r` prefix after a name would join it into a longer identifier.
  if (info.node.from > 0 && WORD_CHAR.test(state.sliceDoc(info.node.from - 1, info.node.from))) return null;
  const content = rawContent(info);
  if (content === null || endsWithOddBackslashes(content)) return null;
  return {
    kind: "raw",
    from: info.node.from,
    to: info.node.to,
    insert: `r${info.prefix}${info.quote}${content}${info.quote}`,
  };
}

function toRegularConversion(info: LiteralInfo): RawStringConversion | null {
  if (!info.raw || /[uU]/.test(info.prefix)) return null;
  const content = regularContent(info);
  if (content === null) return null;
  return {
    kind: "regular",
    from: info.node.from,
    to: info.node.to,
    insert: `${info.prefix.replace(/[rR]/g, "")}${info.quote}${content}${info.quote}`,
  };
}

function rawConversion(state: EditorState, pos: number): RawStringConversion | null {
  if (pos < 0 || pos > state.doc.length) return null;
  const tree = syntaxTree(state);
  const node = stringNodeAt(tree, pos);
  if (!node || hasAdjacentString(node) || templatePrefix(state, node) || afterCutTemplate(state, node)) return null;
  const info = literalInfo(state, node);
  if (!info) return null;
  return info.raw ? toRegularConversion(info) : toRawConversion(state, info);
}

function conversionAt(view: EditorView): RawStringConversion | null {
  const { state } = view;
  const selection = state.selection.main;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !selection.empty) return null;
  return rawConversion(state, selection.head);
}

export function pythonRawStringIntentions(view: EditorView): ContributedIntention[] {
  const listed = conversionAt(view);
  if (!listed) return [];
  const raw = listed.kind === "raw";
  return [
    {
      id: raw ? "python.toRawString" : "python.toRegularString",
      label: raw ? tx`Convert to raw string literal` : tx`Convert to regular string literal`,
      icon: "bulb",
      run: () => {
        // Recompute from the current state: the document or caret may have moved while the list was shown.
        const now = conversionAt(view);
        if (!now || now.kind !== listed.kind || now.from !== listed.from) return;
        const { state } = view;
        const offset = Math.max(0, Math.min(state.selection.main.head - now.from, now.insert.length));
        view.dispatch({
          changes: { from: now.from, to: now.to, insert: now.insert },
          selection: { anchor: now.from + offset, head: now.from + offset },
          userEvent: "input",
          scrollIntoView: true,
        });
      },
    },
  ];
}
