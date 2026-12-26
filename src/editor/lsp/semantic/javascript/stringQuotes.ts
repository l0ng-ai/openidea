/**
 * WebStorm's Replace single/double-quoted string intentions: swaps the quotes of the JS/TS string
 * literal at the caret, escaping or unescaping quotes so its value stays the same.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { parsedTo, rewriteIntention, type Rewrite } from "./conditional";
import { COMMENTS } from "./flipIf";

type Quote = "'" | '"';

/**
 * The literal `text`, quoted with `quote`, rewritten with the other quotes, and the caret at
 * `caret` (relative to the literal's start) moved with its text; null when `text` is not a
 * complete literal in those quotes or a backslash runs into the closing quote.
 */
function requoted(text: string, quote: Quote, caret: number): { text: string; caret: number } | null {
  const target: Quote = quote === "'" ? '"' : "'";
  const end = text.length - 1;
  if (end < 1 || text[0] !== quote || text[end] !== quote) return null;
  let out = "";
  let mapped: number | null = caret <= 0 ? 0 : null;
  const emit = (from: number, to: number, replacement: string) => {
    if (mapped === null && caret <= to) {
      if (caret <= from) mapped = out.length;
      else if (caret >= to) mapped = out.length + replacement.length;
      // Inside a two-character escape: keep the offset when its text stays as long, else land before it.
      else mapped = out.length + (replacement.length === to - from ? caret - from : 0);
    }
    out += replacement;
  };
  emit(0, 1, target);
  let i = 1;
  while (i < end) {
    const c = text[i]!;
    if (c === "\\") {
      const next = text[i + 1];
      // A backslash before the closing quote escapes it, so the literal is incomplete.
      if (next === undefined || i + 1 >= end) return null;
      // An escaped current quote loses its backslash; every other escape stays as written.
      emit(i, i + 2, next === quote ? quote : c + next);
      i += 2;
    } else if (c === target) {
      emit(i, i + 1, `\\${target}`);
      i += 1;
    } else if (c === quote) {
      return null;
    } else {
      emit(i, i + 1, c);
      i += 1;
    }
  }
  emit(end, end + 1, target);
  return { text: out, caret: mapped ?? out.length };
}

/** The edit that requotes the `String` literal at `pos` (or touched by it) with `quote`, if there is one. */
function quoteRewrite(state: EditorState, pos: number, quote: Quote): Rewrite | null {
  const tree = syntaxTree(state);
  const seen = new Set<string>();
  for (const side of [1, -1] as const) {
    let string: SyntaxNode | null = null;
    let excluded = false;
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      // JSX attribute values are written in HTML-like quotes, and a caret inside a comment is not in code.
      if (node.name === "JSXAttributeValue" || COMMENTS.includes(node.name)) excluded = true;
      if (!string && node.name === "String") string = node;
    }
    if (!string || excluded || pos < string.from || pos > string.to) continue;
    const key = `${string.from}:${string.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // The rest of a long file may not be parsed yet.
    if (!parsedTo(state, string.to)) continue;
    const converted = requoted(state.sliceDoc(string.from, string.to), quote, pos - string.from);
    if (!converted) continue;
    return { from: string.from, to: string.to, insert: converted.text, caret: string.from + converted.caret };
  }
  return null;
}

const singleToDouble = (state: EditorState, pos: number) => quoteRewrite(state, pos, "'");
const doubleToSingle = (state: EditorState, pos: number) => quoteRewrite(state, pos, '"');

export function stringQuotesIntentions(view: EditorView): ContributedIntention[] {
  return [
    ...rewriteIntention(
      view,
      "javascript.singleToDoubleQuotedString",
      tx`Replace single-quoted string with double-quoted string`,
      singleToDouble,
    ),
    ...rewriteIntention(
      view,
      "javascript.doubleToSingleQuotedString",
      tx`Replace double-quoted string with single-quoted string`,
      doubleToSingle,
    ),
  ];
}
