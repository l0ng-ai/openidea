/**
 * PyCharm's "Copy string literal content to clipboard": copies the decoded value of the string
 * literal expression at the caret, with `?` for each replacement field of an f-string.
 */
import { language, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { templatePrefix } from "./quotes";

const LITERALS = new Set(["String", "FormatString", "ContinuedString"]);

/** The decoded value of the string literal expression at `pos`, or null when there is none to copy. */
export function pythonCopiedString(state: EditorState, pos: number): string | null {
  const literal = literalAt(state, pos);
  if (!literal) return null;
  if (literal.name === "ContinuedString") return continuedValue(state, literal);
  return partValue(state, literal);
}

export function pythonCopyStringIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (docOf(view)?.uiMode !== "Python" || !state.selection.main.empty) return [];
  if (pythonCopiedString(state, state.selection.main.head) === null) return [];
  return [
    {
      id: "python.copyStringLiteral",
      label: tx("Copy string literal content to clipboard"),
      icon: "bulb",
      run: () => {
        const text = pythonCopiedString(view.state, view.state.selection.main.head);
        if (text !== null) return writeClipboardText(text);
      },
    },
  ];
}

/** The string literal expression around `pos`: a string, an f-string or an implicit concatenation. */
function literalAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    while (node && !LITERALS.has(node.name)) node = node.parent;
    if (!node) continue;
    const literal =
      node.name === "ContinuedString" ? node : node.parent?.name === "ContinuedString" ? node.parent : node;
    if (pos > literal.from && pos < literal.to) return literal;
  }
  return null;
}

function continuedValue(state: EditorState, literal: SyntaxNode): string | null {
  let out = "";
  let parts = 0;
  for (let part = literal.firstChild; part; part = part.nextSibling) {
    if (part.type.isError) return null;
    if (part.name !== "String" && part.name !== "FormatString") continue;
    const value = partValue(state, part);
    if (value === null) return null;
    out += value;
    parts++;
  }
  return parts ? out : null;
}

/** The value of one string or f-string node, or null when it isn't a complete literal. */
function partValue(state: EditorState, node: SyntaxNode): string | null {
  if (templatePrefix(state, node)) return null;
  const text = state.sliceDoc(node.from, node.to);
  const prefix = /^[A-Za-z]*/.exec(text)![0];
  const quote = text[prefix.length];
  if (quote !== "'" && quote !== '"') return null;
  const quoteLen = text.startsWith(quote.repeat(3), prefix.length) ? 3 : 1;
  const quoteText = quote.repeat(quoteLen);
  if (text.length < prefix.length + quoteLen * 2 || !text.endsWith(quoteText)) return null;
  // A closing quote escaped by a backslash does not terminate the literal.
  let backslashes = 0;
  for (let i = text.length - quoteLen - 1; i >= prefix.length + quoteLen && text[i] === "\\"; i--) backslashes++;
  if (backslashes % 2 === 1) return null;
  const raw = /[rR]/.test(prefix);
  const bytes = /[bB]/.test(prefix);
  const format = node.name === "FormatString" || /[fF]/.test(prefix);
  if (!format && hasErrorChild(node)) return null;
  const contentStart = node.from + prefix.length + quoteLen;
  const contentEnd = node.to - quoteLen;
  if (contentEnd < contentStart) return null;
  if (format) return formatValue(state, contentStart, contentEnd, raw, bytes);
  const content = state.sliceDoc(contentStart, contentEnd);
  return raw ? content : decodeEscapes(content, bytes);
}

function hasErrorChild(node: SyntaxNode): boolean {
  for (let child = node.firstChild; child; child = child.nextSibling) if (child.type.isError) return true;
  return false;
}

interface FStringField {
  start: number;
  end: number;
}

interface FStringParts {
  fields: FStringField[];
  literals: string[];
}

/** The end (after `}`) of the replacement field starting at `start`, or -1 when it doesn't close. */
function fieldEnd(content: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < content.length) {
    const ch = content[i]!;
    if (ch === "'" || ch === '"') {
      i = skipStringLiteral(content, i);
      if (i < 0) return -1;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
      if (depth < 0) return -1;
    }
    i++;
  }
  return -1;
}

/** The position after a quoted string literal starting at `start`, or -1 when it doesn't close. */
function skipStringLiteral(text: string, start: number): number {
  const quote = text[start]!;
  const triple = text.startsWith(quote.repeat(3), start);
  const delimiter = quote.repeat(triple ? 3 : 1);
  let i = start + delimiter.length;
  let backslashes = 0;
  while (i < text.length) {
    if (text[i] === "\\") {
      backslashes++;
      i++;
      continue;
    }
    if (text[i] === quote) {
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

/** Split f-string source content into replacement fields and the literal text between them. */
function splitFStringContent(content: string): FStringParts | null {
  const fields: FStringField[] = [];
  let i = 0;
  while (i < content.length) {
    const ch = content[i]!;
    if (ch === "{") {
      if (content[i + 1] === "{") {
        i += 2;
        continue;
      }
      const end = fieldEnd(content, i);
      if (end < 0) return null;
      fields.push({ start: i, end });
      i = end;
    } else if (ch === "}") {
      if (content[i + 1] === "}") {
        i += 2;
        continue;
      }
      return null;
    } else i++;
  }
  const literals: string[] = [];
  let from = 0;
  for (const field of fields) {
    literals.push(content.slice(from, field.start));
    from = field.end;
  }
  literals.push(content.slice(from));
  return { fields, literals };
}

/** The first index of `target` at bracket depth zero, skipping quoted strings. */
function topLevelIndex(text: string, target: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      const end = skipStringLiteral(text, i);
      if (end < 0) return -1;
      i = end - 1;
    } else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === target) return i;
  }
  return -1;
}

function parsesCleanly(state: EditorState, expr: string): boolean {
  const parser = state.facet(language)?.parser;
  if (!parser) return false;
  const tree = parser.parse(expr);
  let error = false;
  tree.iterate({
    enter: (node) => {
      if (node.type.isError) {
        error = true;
        return false;
      }
    },
  });
  return !error;
}

/** Whether the source of one `{...}` replacement field is a valid f-string field. */
function validField(state: EditorState, source: string): boolean {
  const inner = source.slice(1, -1);
  const colon = topLevelIndex(inner, ":");
  const formatSpec = colon >= 0 ? inner.slice(colon + 1) : "";
  let expression = colon >= 0 ? inner.slice(0, colon) : inner;
  const bang = topLevelIndex(expression, "!");
  if (bang >= 0 && /^[sra]$/.test(expression.slice(bang + 1).trim())) expression = expression.slice(0, bang);
  expression = expression.trim();
  // `f"{value=}"` and `f"{value = }"` print the expression source.
  if (expression.endsWith("=")) expression = expression.slice(0, -1).trim();
  if (!expression || !parsesCleanly(state, expression)) return false;
  if (!formatSpec) return true;
  const nested = splitFStringContent(formatSpec);
  if (!nested) return false;
  return nested.fields.every((field) => validField(state, formatSpec.slice(field.start, field.end)));
}

/** An f-string's value: literal parts decoded, each replacement field as `?`. */
function formatValue(
  state: EditorState,
  contentStart: number,
  contentEnd: number,
  raw: boolean,
  bytes: boolean,
): string | null {
  const parts = splitFStringContent(state.sliceDoc(contentStart, contentEnd));
  if (!parts) return null;
  for (const field of parts.fields) {
    if (!validField(state, state.sliceDoc(contentStart + field.start, contentStart + field.end))) return null;
  }
  let out = "";
  for (let i = 0; i < parts.literals.length; i++) {
    out += decodeFStringLiteral(parts.literals[i]!, raw, bytes);
    if (i < parts.fields.length) out += "?";
  }
  return out;
}

/** F-string literal text: doubled braces become single braces, and escapes decode unless raw. */
function decodeFStringLiteral(text: string, raw: boolean, bytes: boolean): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    // Braces are handled before escapes: in Python a backslash never hides a brace in an f-string.
    if ((ch === "{" || ch === "}") && text[i + 1] === ch) {
      out += ch;
      i += 2;
      continue;
    }
    if (ch === "\\" && !raw) {
      const next = text[i + 1];
      if (next === "{" || next === "}") {
        out += "\\";
        i++;
        continue;
      }
      const escape = escapeAt(text, i, bytes);
      out += escape.value;
      i = escape.end;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/** Python escape sequences of a non-raw string or bytes literal. */
function decodeEscapes(text: string, bytes: boolean): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "\\") {
      out += text[i]!;
      i++;
      continue;
    }
    const escape = escapeAt(text, i, bytes);
    out += escape.value;
    i = escape.end;
  }
  return out;
}

const SIMPLE_ESCAPES: Record<string, string> = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
};

interface Escape {
  end: number;
  value: string;
}

/** The escape starting at `at`, whose character is a backslash. */
function escapeAt(text: string, at: number, bytes: boolean): Escape {
  const next = text[at + 1];
  if (next === undefined) return { end: at + 1, value: "\\" };
  const simple = SIMPLE_ESCAPES[next];
  if (simple !== undefined) return { end: at + 2, value: simple };
  if (next === "\n") return { end: at + 2, value: "" };
  if (next === "\r") return { end: text[at + 2] === "\n" ? at + 3 : at + 2, value: "" };
  if (next >= "0" && next <= "7") {
    const digits = /^[0-7]{1,3}/.exec(text.slice(at + 1))![0];
    return { end: at + 1 + digits.length, value: String.fromCharCode(Number.parseInt(digits, 8)) };
  }
  if (next === "x") {
    const code = hexAt(text, at + 2, 2);
    if (code !== null) return { end: at + 4, value: String.fromCharCode(code) };
  } else if (!bytes && next === "u") {
    const code = hexAt(text, at + 2, 4);
    if (code !== null) return { end: at + 6, value: String.fromCodePoint(code) };
  } else if (!bytes && next === "U") {
    const code = hexAt(text, at + 2, 8);
    if (code !== null && code <= 0x10ffff) return { end: at + 10, value: String.fromCodePoint(code) };
  } else if (!bytes && next === "N") {
    // Unicode names need the Unicode database; leave `\N{…}` as written.
    if (text[at + 2] === "{") {
      const close = text.indexOf("}", at + 3);
      if (close >= 0) return { end: close + 1, value: text.slice(at, close + 1) };
    }
  }
  return { end: at + 2, value: text.slice(at, at + 2) };
}

function hexAt(text: string, at: number, length: number): number | null {
  const digits = text.slice(at, at + length);
  return digits.length === length && /^[0-9a-fA-F]+$/.test(digits) ? Number.parseInt(digits, 16) : null;
}
