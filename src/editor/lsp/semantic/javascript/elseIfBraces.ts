/**
 * WebStorm's Merge 'else-if' and Split 'else-if' intentions, which turn `else { if (b) … }`
 * into `else if (b) …` and back.
 */
import { indentUnit, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { hasError, parsedTo, rewriteIntention, type Rewrite } from "./conditional";
import { needsSemicolon, wouldRebindElse } from "./controlFlowBraces";
import { COMMENTS, inBraces, indentAt, insideString, reindented, type Source } from "./flipIf";

const MERGE = "javascript.mergeElseIf";
const SPLIT = "javascript.splitElseIf";

function nextNonComment(node: SyntaxNode): SyntaxNode | null {
  let next = node.nextSibling;
  while (next && COMMENTS.includes(next.name)) next = next.nextSibling;
  return next;
}

/** Whether `pos` is in a comment, which doesn't belong to the statement it sits in. */
function inComment(state: EditorState, pos: number): boolean {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent)
      if (COMMENTS.includes(node.name) && node.from <= pos && pos <= node.to) return true;
  }
  return false;
}

/** Whether `node` is inside a JSX expression or a Svelte template expression overlay. */
function inOverlay(node: SyntaxNode): boolean {
  for (let at: SyntaxNode | null = node; at; at = at.parent)
    if (at.name.startsWith("Svelte") || at.name === "JSXEscape") return true;
  return false;
}

/** The `IfStatement`s containing `pos`, innermost first. */
function ifStatementsAt(state: EditorState, pos: number): SyntaxNode[] {
  const tree = syntaxTree(state);
  const found: SyntaxNode[] = [];
  const seen = new Set<string>();
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name !== "IfStatement" || pos < node.from || pos > node.to) continue;
      const key = `${node.from}:${node.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(node);
    }
  }
  return found.sort((a, b) => a.to - a.from - (b.to - b.from));
}

/** Whether `statement` has a comment between `from` and `to`, which merging would drop. */
function commentsIn(statement: SyntaxNode, from: number, to: number): boolean {
  let found = false;
  statement.cursor().iterate((at) => {
    if (COMMENTS.includes(at.name) && at.from >= from && at.to <= to) found = true;
  });
  return found;
}

/** The position in `reindented(state, node, outer, inner)` that `pos` of `node` maps to. */
function reindentedPos(state: EditorState, node: SyntaxNode, outer: string, inner: string, pos: number): number {
  const inString = insideString(node);
  let offset = 0;
  for (let at = node.from; at <= node.to;) {
    const line = state.doc.lineAt(at);
    const end = Math.min(line.to, node.to);
    const rest = state.sliceDoc(at, end);
    const shifted = at !== node.from && rest.trim() !== "" && !inString(at) && rest.startsWith(outer);
    if (pos >= at && pos <= end) {
      if (!shifted) return offset + (pos - at);
      if (pos - at <= outer.length) return offset + (pos - at);
      return offset + inner.length + (pos - at - outer.length);
    }
    offset += (shifted ? inner.length + rest.length - outer.length : rest.length) + 1;
    at = line.to + 1;
  }
  return 0;
}

/** The edit that merges the `else` block at `pos` into an `else if`, or null when there is none. */
function mergeElseIf(state: EditorState, pos: number): Rewrite | null {
  if (inComment(state, pos)) return null;
  const source: Source = (from, to) => state.sliceDoc(from, to);
  for (const statement of ifStatementsAt(state, pos)) {
    if (inOverlay(statement)) return null;
    const elseKeyword = statement.getChild("else");
    if (!elseKeyword) continue;
    const block = nextNonComment(elseKeyword);
    if (!block || block.name !== "Block") continue;
    if (pos < elseKeyword.from || pos > block.to) continue;
    if (!parsedTo(state, statement.to) || hasError(statement)) return null;
    const statements: SyntaxNode[] = [];
    for (let child = block.firstChild; child; child = child.nextSibling) {
      if (child.name === "{" || child.name === "}") continue;
      if (COMMENTS.includes(child.name)) return null;
      statements.push(child);
    }
    if (statements.length !== 1) return null;
    const inner = statements[0]!;
    if (inner.name !== "IfStatement") return null;
    if (commentsIn(statement, elseKeyword.to, inner.from)) return null;
    if (commentsIn(statement, inner.to, block.to)) return null;
    if (wouldRebindElse(block, inner)) return null;
    const after = source(block.to, Math.min(state.doc.length, block.to + 200));
    // A comment on the closing brace's line would end up beside the inner if's brace.
    if (/^[^\S\n]*\/[/*]/.test(after)) return null;
    const indent = indentAt(state, elseKeyword.from);
    const existing = indentAt(state, inner.from);
    const text = reindented(state, inner, existing, indent);
    const from = elseKeyword.to;
    const semicolon = !/^\s*;/.test(after) && needsSemicolon(inner, source, after) ? ";" : "";
    const insert = ` ${text}${semicolon}`;
    let caret = from + 1;
    if (pos <= from) caret = pos;
    else if (pos >= inner.from && pos <= inner.to)
      caret = from + 1 + reindentedPos(state, inner, existing, indent, pos);
    else if (pos > inner.to) caret = from + insert.length;
    return { from, to: block.to, insert, caret };
  }
  return null;
}

/** The edit that splits the `else if` branch at `pos` into an `else` holding the `if`, or null. */
function splitElseIf(state: EditorState, pos: number): Rewrite | null {
  if (inComment(state, pos)) return null;
  const source: Source = (from, to) => state.sliceDoc(from, to);
  for (const statement of ifStatementsAt(state, pos)) {
    if (inOverlay(statement)) return null;
    const elseKeyword = statement.getChild("else");
    if (!elseKeyword) continue;
    const inner = nextNonComment(elseKeyword);
    if (!inner || inner.name !== "IfStatement") continue;
    const ifKeyword = inner.getChild("if");
    if (!ifKeyword) continue;
    const onElse = pos >= elseKeyword.from && pos <= elseKeyword.to;
    const onIf = pos >= ifKeyword.from && pos <= ifKeyword.to;
    if (!onElse && !onIf) continue;
    if (!parsedTo(state, statement.to) || hasError(statement)) return null;
    // A comment or anything else between `else` and `if` would be lost.
    if (/[^\s]/.test(source(elseKeyword.to, inner.from))) return null;
    const indent = indentAt(state, elseKeyword.from);
    const block = inBraces(state, inner, indent);
    const from = elseKeyword.to;
    const insert = ` ${block}`;
    const innerIndent = indent + state.facet(indentUnit);
    const caret = pos <= from ? pos : from + 3 + innerIndent.length + (pos - inner.from);
    return { from, to: inner.to, insert, caret };
  }
  return null;
}

/** Merge 'else-if' on an `else` branch holding one `if`, and Split 'else-if' on an `else if`. */
export function elseIfBracesIntentions(view: EditorView): ContributedIntention[] {
  return [
    ...rewriteIntention(view, MERGE, tx("Merge 'else-if'"), mergeElseIf),
    ...rewriteIntention(view, SPLIT, tx("Split 'else-if'"), splitElseIf),
  ];
}
