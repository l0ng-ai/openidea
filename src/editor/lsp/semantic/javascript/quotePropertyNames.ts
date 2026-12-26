/**
 * WebStorm's Quote property names and Unquote property names: wraps every eligible property name
 * of the object literal at the caret in double quotes, and removes quotes from a string property
 * name that spells a valid JavaScript identifier name. Nested object literals in property values
 * and object literals in array values are rewritten too.
 *
 * Spread elements, computed and numeric keys, shorthand properties and code with syntax errors
 * are left alone; a key is replaced in place, so comments around it stay where they are.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { parsedTo, rewriteIntention, type Rewrite } from "./conditional";
import { COMMENTS, type Source } from "./flipIf";

/** A JavaScript IdentifierName, reserved words included (property names allow them). */
const IDENTIFIER = /^[$_\p{ID_Start}](?:[$\p{ID_Continue}]|\u200C|\u200D)*$/u;

/** Modifier tokens in front of a method or accessor name. */
const PREFIXES = new Set(["async", "get", "set", "Star"]);

const LINE_TERMINATORS = new Set(["\n", "\r", "\u2028", "\u2029"]);
const SIMPLE_ESCAPES: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
const HEX = /^[0-9a-fA-F]+$/;

interface Replacement {
  from: number;
  to: number;
  insert: string;
}

type KeyRewrite = (key: SyntaxNode, source: Source) => string | null;

function hexCode(raw: string, from: number, length: number, end: number): number | null {
  if (from + length > end) return null;
  const digits = raw.slice(from, from + length);
  return HEX.test(digits) ? parseInt(digits, 16) : null;
}

function unicodeEscape(raw: string, at: number, end: number): { text: string; last: number } | null {
  if (raw[at] === "{") {
    const close = raw.indexOf("}", at + 1);
    if (close < 0 || close >= end) return null;
    const digits = raw.slice(at + 1, close);
    if (digits.length < 1 || digits.length > 6 || !HEX.test(digits)) return null;
    const code = parseInt(digits, 16);
    return code > 0x10ffff ? null : { text: String.fromCodePoint(code), last: close };
  }
  const code = hexCode(raw, at, 4, end);
  return code === null ? null : { text: String.fromCharCode(code), last: at + 3 };
}

/**
 * The value of the JavaScript string literal `raw` (quotes included), or null when it has a line
 * continuation, a legacy octal escape or another form that can't be decoded straightforwardly.
 */
function decodeString(raw: string): string | null {
  const quote = raw[0];
  const end = raw.length - 1;
  if ((quote !== '"' && quote !== "'") || raw[end] !== quote) return null;
  let out = "";
  for (let i = 1; i < end; i++) {
    const ch = raw[i]!;
    if (LINE_TERMINATORS.has(ch)) return null;
    if (ch !== "\\") {
      if (ch === quote) return null;
      out += ch;
      continue;
    }
    if (i + 1 >= end) return null;
    const next = raw[++i]!;
    if (LINE_TERMINATORS.has(next)) return null;
    if (next === "x") {
      const code = hexCode(raw, i + 1, 2, end);
      if (code === null) return null;
      out += String.fromCharCode(code);
      i += 2;
    } else if (next === "u") {
      const escape = unicodeEscape(raw, i + 1, end);
      if (!escape) return null;
      out += escape.text;
      i = escape.last;
    } else if (next >= "0" && next <= "9") {
      return null;
    } else {
      out += Object.hasOwn(SIMPLE_ESCAPES, next) ? SIMPLE_ESCAPES[next]! : next;
    }
  }
  return out;
}

function quoteKey(key: SyntaxNode, source: Source): string | null {
  if (key.name !== "PropertyDefinition") return null;
  return `"${source(key.from, key.to)}"`;
}

function unquoteKey(key: SyntaxNode, source: Source): string | null {
  if (key.name !== "String") return null;
  const name = decodeString(source(key.from, key.to));
  return name !== null && IDENTIFIER.test(name) ? name : null;
}

/** Whether the caret is inside a comment; resolving with `-1` keeps a comment that starts at `pos` out. */
function inComment(state: EditorState, pos: number): boolean {
  const tree = syntaxTree(state);
  for (let node: SyntaxNode | null = tree.resolveInner(pos, -1); node; node = node.parent)
    if (COMMENTS.includes(node.name) && node.from <= pos && pos <= node.to) return true;
  return false;
}

/** The innermost object literal whose braces hold `pos`. */
function literalAt(state: EditorState, pos: number): SyntaxNode | null {
  if (inComment(state, pos)) return null;
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent)
      if (node.name === "ObjectExpression" && node.from < pos && pos < node.to) return node;
  }
  return null;
}

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

/** The key token of a property, or null for a shorthand property and a spread element. */
function keyOf(property: SyntaxNode): SyntaxNode | null {
  if (!property.getChild(":") && !property.getChild("ParamList")) return null;
  for (let child = property.firstChild; child; child = child.nextSibling) {
    if (PREFIXES.has(child.name) || COMMENTS.includes(child.name)) continue;
    return child;
  }
  return null;
}

/** The value of a `key: value` property, after any comments. */
function valueOf(property: SyntaxNode): SyntaxNode | null {
  let child = property.getChild(":")?.nextSibling;
  while (child && COMMENTS.includes(child.name)) child = child.nextSibling;
  return child ?? null;
}

/** Visits the object literals in a property value: an object, or objects and arrays in an array. */
function visitValue(value: SyntaxNode, source: Source, out: Replacement[], keyRewrite: KeyRewrite): void {
  if (value.name === "ObjectExpression") rewriteLiteral(value, source, out, keyRewrite);
  else if (value.name === "ArrayExpression")
    for (let child = value.firstChild; child; child = child.nextSibling)
      if (child.name === "ObjectExpression" || child.name === "ArrayExpression")
        visitValue(child, source, out, keyRewrite);
}

function rewriteLiteral(literal: SyntaxNode, source: Source, out: Replacement[], keyRewrite: KeyRewrite): void {
  for (let child = literal.firstChild; child; child = child.nextSibling) {
    if (child.name !== "Property") continue;
    const key = keyOf(child);
    if (key) {
      const insert = keyRewrite(key, source);
      if (insert !== null) out.push({ from: key.from, to: key.to, insert });
    }
    const value = valueOf(child);
    if (value) visitValue(value, source, out, keyRewrite);
  }
}

/** The edit that replaces `literal` with its replacements applied, and the caret mapped through them. */
function rebuilt(state: EditorState, literal: SyntaxNode, pos: number, replacements: Replacement[]): Rewrite {
  replacements.sort((a, b) => a.from - b.from);
  let insert = "";
  let at = literal.from;
  let caret: number | null = null;
  for (const replacement of replacements) {
    const base = insert.length;
    const segment = state.sliceDoc(at, replacement.from);
    insert += segment;
    const start = base + segment.length;
    if (caret === null) {
      if (pos < replacement.from) caret = base + (pos - at);
      else if (pos < replacement.to) {
        const ratio = (pos - replacement.from) / (replacement.to - replacement.from);
        caret = start + Math.round(ratio * replacement.insert.length);
      }
    }
    insert += replacement.insert;
    at = replacement.to;
  }
  if (caret === null) caret = insert.length + (pos - at);
  insert += state.sliceDoc(at, literal.to);
  return { from: literal.from, to: literal.to, insert, caret: literal.from + caret };
}

function rewriteAt(state: EditorState, pos: number, keyRewrite: KeyRewrite): Rewrite | null {
  const literal = literalAt(state, pos);
  if (!literal || !parsedTo(state, literal.to) || hasError(literal)) return null;
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const replacements: Replacement[] = [];
  rewriteLiteral(literal, source, replacements, keyRewrite);
  return replacements.length ? rebuilt(state, literal, pos, replacements) : null;
}

function quoteAt(state: EditorState, pos: number): Rewrite | null {
  return rewriteAt(state, pos, quoteKey);
}

function unquoteAt(state: EditorState, pos: number): Rewrite | null {
  return rewriteAt(state, pos, unquoteKey);
}

export function quotePropertyNamesIntentions(view: EditorView): ContributedIntention[] {
  return [
    ...rewriteIntention(view, "javascript.quotePropertyNames", tx`Quote property names`, quoteAt),
    ...rewriteIntention(view, "javascript.unquotePropertyNames", tx`Unquote property names`, unquoteAt),
  ];
}
