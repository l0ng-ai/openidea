/**
 * Comments and string literals of a document, for the find bar's search
 * context ("In Comments", "Except String Literals" …): from the Lezer syntax
 * tree, or from the backend's tree-sitter highlights for languages without a
 * CodeMirror mode.
 */
import { StateField, type EditorState } from "@codemirror/state";
import { ensureSyntaxTree, language, StreamLanguage, syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import type { SyntaxNode, Tree } from "@lezer/common";
import { type Tag, getStyleTags, highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import type { SyntaxHighlightKind } from "@/platform/ipc";
import type { LiteralKind } from "@/platform/search";
import { setSyntaxHighlights } from "./syntaxHighlight";

/** Sorted, non-overlapping `[from, to)` ranges. */
export interface LiteralRange {
  from: number;
  to: number;
  kind: LiteralKind;
}

const KINDS: Partial<Record<SyntaxHighlightKind, LiteralKind>> = {
  comment: "comment",
  docComment: "comment",
  string: "string",
  stringSpecial: "string",
  escape: "string",
};

/** Literal ranges of the tree-sitter highlights, mapped through edits until the next refresh. */
const treeSitterLiterals = StateField.define<readonly LiteralRange[]>({
  create: () => [],
  update(v, tr) {
    for (const e of tr.effects) {
      if (!e.is(setSyntaxHighlights)) continue;
      const { kinds, data } = e.value;
      const out: LiteralRange[] = [];
      for (let i = 0; i + 2 < data.length; i += 3) {
        const kind = KINDS[kinds[data[i + 2]!]!];
        if (kind) push(out, data[i]!, data[i + 1]!, kind);
      }
      return out;
    }
    if (!tr.docChanged || !v.length) return v;
    return v
      .map((r) => ({ from: tr.changes.mapPos(r.from, 1), to: tr.changes.mapPos(r.to, -1), kind: r.kind }))
      .filter((r) => r.to > r.from);
  },
});

export const literalsExtension = treeSitterLiterals;

const highlighter = tagHighlighter([
  { tag: t.comment, class: "comment" },
  { tag: t.string, class: "string" },
]);

function push(out: LiteralRange[], from: number, to: number, kind: LiteralKind) {
  const last = out[out.length - 1];
  if (last && last.kind === kind && last.to >= from) last.to = Math.max(last.to, to);
  else if (to > from) out.push({ from, to, kind });
}

const cache = new WeakMap<object, readonly LiteralRange[]>();
/** How long counting may wait for the parser to reach the end of the document. */
const PARSE_BUDGET_MS = 50;

/** Comments and string literals of `tree` between `from` and `to`; a literal reaching past either end is cut there. */
function highlightedLiterals(tree: Tree, from: number, to: number): LiteralRange[] {
  const out: LiteralRange[] = [];
  highlightTree(
    tree,
    highlighter,
    (start, end, cls) => {
      const kind: LiteralKind | null = cls.includes("comment") ? "comment" : cls.includes("string") ? "string" : null;
      if (kind) push(out, start, end, kind);
    },
    from,
    to,
  );
  // Escapes (`\n`) are nodes of their own inside the string, often without a highlight tag.
  const escapes: LiteralRange[] = [];
  tree.iterate({
    from,
    to,
    enter: (n) => {
      if (!/Escape/.test(n.name)) return;
      const parent = n.node.parent;
      if (parent && getStyleTags(parent)?.tags.some((tag) => tag.set.includes(t.string)))
        escapes.push({ from: Math.max(from, n.from), to: Math.min(to, n.to), kind: "string" });
    },
  });
  if (!escapes.length) return out;
  const merged: LiteralRange[] = [];
  for (const r of [...out, ...escapes].sort((x, y) => x.from - y.from)) push(merged, r.from, r.to, r.kind);
  return merged;
}

/** Comments and string literals of `state` (cached per syntax tree). */
export function literalRanges(state: EditorState): readonly LiteralRange[] {
  const tree = ensureSyntaxTree(state, state.doc.length, PARSE_BUDGET_MS) ?? syntaxTree(state);
  if (tree.length === 0) return state.field(treeSitterLiterals, false) ?? [];
  const hit = cache.get(tree);
  if (hit) return hit;
  const out = highlightedLiterals(tree, 0, tree.length);
  cache.set(tree, out);
  return out;
}

/** What `pos` lies in: a comment, a string literal or plain code (`null`). */
export function literalKindAt(state: EditorState, pos: number): LiteralKind | null {
  return literalAt(state, pos)?.kind ?? null;
}

/** The comment or string literal `pos` lies in, if any. */
export function literalAt(state: EditorState, pos: number): LiteralRange | null {
  const line = state.doc.lineAt(pos);
  const from = Math.max(0, line.from - 1);
  const to = Math.min(state.doc.length, line.to + 1);
  const tree = ensureSyntaxTree(state, to, PARSE_BUDGET_MS) ?? syntaxTree(state);
  if (tree.length === 0) return rangeAt(state.field(treeSitterLiterals, false) ?? [], pos);
  const limit = Math.min(tree.length, to);
  if (limit >= to) {
    const hit = rangeAt(highlightedLiterals(tree, from, limit), pos);
    // No literal at `pos` in a fully parsed window means plain code: a multi-line
    // literal or comment that started earlier would have been cut at `from`.
    if (!hit) return null;
    // A bounded result is exact only when the literal does not touch the window edge; a
    // multi-line literal or comment that continues into this line needs the full tree.
    if (hit.from > from && hit.to < limit) return hit;
  }
  return rangeAt(literalRanges(state), pos);
}

/**
 * Like `literalAt`, for a caller that only wants literals within one line: it parses and highlights
 * the line of `pos` and the line breaks around it, not the document. A literal that goes on past
 * the line comes back cut at the line break, so it still reaches into another line.
 */
export function lineLiteralAt(state: EditorState, pos: number): LiteralRange | null {
  const line = state.doc.lineAt(pos);
  const tree = ensureSyntaxTree(state, line.to, PARSE_BUDGET_MS) ?? syntaxTree(state);
  if (tree.length === 0) return literalAt(state, pos);
  return rangeAt(highlightedLiterals(tree, Math.max(0, line.from - 1), Math.min(tree.length, line.to + 1)), pos);
}

function rangeAt(ranges: readonly LiteralRange[], pos: number): LiteralRange | null {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = ranges[mid]!;
    if (pos < r.from) hi = mid - 1;
    else if (pos >= r.to) lo = mid + 1;
    else return r;
  }
  return null;
}

/**
 * The context of text inserted at the caret, not the token under the next
 * character. Never advance the parser or scan the document in an input event.
 * Backend-only or not-yet-parsed regions deliberately report unknown.
 */
export function insertionContext(state: EditorState, pos: number): "code" | LiteralKind | "unknown" {
  if (!syntaxTreeAvailable(state, Math.min(state.doc.length, pos + 1))) return "unknown";
  const tree = syntaxTree(state);
  if (tree.length < pos) return "unknown";
  const left = tree.resolveInner(pos, -1);
  let recovered = false;
  let literalEnded = false;
  // A line comment still owns the insertion point before its newline. A
  // closed block comment/string does not own the point after its delimiter.
  if (left.to === pos) {
    for (let n: SyntaxNode | null = left; n && n.to === pos; n = n.parent) {
      const style = getStyleTags(n);
      const tagged = (tag: Tag) => style?.tags.some((v) => v.set.includes(tag));
      if (tagged(t.lineComment)) return "comment";
      if (tagged(t.comment)) {
        const tokens = state.languageDataAt<{ line?: string; block?: { open: string; close: string } }>(
          "commentTokens",
          pos,
          -1,
        );
        for (const { line, block } of tokens) {
          if (line && state.sliceDoc(n.from, Math.min(n.to, n.from + line.length)) === line) return "comment";
          if (block && state.sliceDoc(n.from, Math.min(n.to, n.from + block.open.length)) === block.open) {
            if (state.sliceDoc(Math.max(n.from, pos - block.close.length), pos) !== block.close) return "comment";
            literalEnded = true;
          }
        }
      }
      if (n.lastChild?.type.isError && n.lastChild.from === pos) {
        if (tagged(t.string)) return "string";
        if (tagged(t.comment)) return "comment";
        recovered = true;
      }
      if (tagged(t.string)) {
        if (state.facet(language) instanceof StreamLanguage) {
          // Stream modes return a single highlighted token even when a quote
          // has not been closed. Inspect its delimiters, not the entire line.
          const open = state.sliceDoc(n.from, Math.min(pos, n.from + 3));
          const q = open[0];
          if (!q || !["'", '"', "`"].includes(q)) return "unknown";
          const delimiter = open === q.repeat(3) ? open : q;
          if (pos - n.from < delimiter.length * 2 || state.sliceDoc(pos - delimiter.length, pos) !== delimiter)
            return "string";
          // An escaped final quote is not proof of closure; conservatively
          // report unknown for modes whose escape convention we don't know.
          if (state.sliceDoc(pos - delimiter.length - 1, pos - delimiter.length) === "\\") return "unknown";
        }
        literalEnded = true;
      }
      if (n.type.isTop) break;
    }
  }
  const inside = tree.resolveInner(pos, 0);
  const escape = /Escape/.test(inside.name);
  for (let n: SyntaxNode | null = inside; n; n = n.parent) {
    if (n.type.isError) return "unknown";
    const style = getStyleTags(n);
    if (n === inside || style?.inherit || style?.opaque || (escape && n.from < pos && pos < n.to)) {
      if (style?.tags.some((tag) => tag.set.includes(t.comment))) return "comment";
      if (style?.tags.some((tag) => tag.set.includes(t.string))) return "string";
    }
    if (n.type.isTop) break;
  }
  return recovered && !literalEnded ? "unknown" : "code";
}
