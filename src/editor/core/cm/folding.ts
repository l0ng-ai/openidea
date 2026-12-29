/**
 * Folding: ranges from the backend (`doc_folding`, tree-sitter based) merged
 * with CodeMirror's syntax folding (`foldNodeProp`) as fallback, IDEA-style
 * chevrons in the gutter (open chevrons can be shown only on hover).
 */
import {
  countColumn,
  EditorSelection,
  EditorState,
  Prec,
  RangeSet,
  StateEffect,
  StateField,
  Text,
  type ChangeSet,
  type Extension,
  type Line,
  type Range,
} from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, gutter, type ViewUpdate } from "@codemirror/view";
import {
  codeFolding,
  foldEffect,
  foldGutter,
  foldNodeProp,
  foldService,
  foldable,
  foldedRanges,
  language,
  syntaxTree,
  unfoldEffect,
} from "@codemirror/language";
import type { FoldRange } from "@/platform/ipc";
import type { FoldingOutlineVisibility } from "@/bindings";
import { tx } from "@/platform/i18n";
import { enclosingCodeBlock } from "./caretCommands";
import { foldPreviewExtension } from "./foldPreview";
import { regionMarkerAt, regionNameAt } from "./regions";
import { previewHighlightSets, previewMarks, renderSyntaxRange, samePreviewHighlightSets } from "./renderLineContent";

export interface BackendFold {
  /** Offset where the fold starts (end of the header line). */
  from: number;
  to: number;
  /** 1-based number of the closing line, carried through edits so lookups skip line offsets. */
  endLine: number;
  /** 0-based header line at the time the folds were computed (for sticky scroll). */
  kind: FoldRange["kind"];
  /** A custom region (`//region` … `//endregion`): folds from its start marker, which the placeholder names. */
  custom?: boolean;
}

export const setBackendFolds = StateEffect.define<FoldRange[]>();

/**
 * A block whose `{` sits alone on its line (Allman style: C#, some Java / C)
 * folds from the declaration line above it, so the fold and the sticky line
 * show `namespace Demo` / `void F()` rather than a bare brace.
 */
export function allmanHeader(state: EditorState, line: Line): Line {
  if (line.text.trim() !== "{" || line.number === 1) return line;
  const prev = state.doc.line(line.number - 1);
  const code = prev.text.trim();
  return code && !/[;{},]$/.test(code) && !/^(\/\/|#|\*|\/\*|--)/.test(code) ? prev : line;
}

function commentPlaceholderFold(
  state: EditorState,
  first: Line,
  end: Line,
): { from: number; to: number; text: string } | null {
  const from = first.from + first.text.length - first.text.trimStart().length;
  const source = state.doc.sliceString(from, end.to);
  let prefix: string;
  let suffix: string;
  let body: string;
  let lines: string[];
  let inlineBlockText = false;
  if (source.startsWith("/*") && !source.startsWith("/**/")) {
    prefix = source.startsWith("/**") ? "/**" : "/*";
    const close = source.indexOf("*/", prefix.length);
    if (close < 0) return null;
    suffix = "*/";
    body = source.slice(prefix.length, close);
    inlineBlockText = !!body.split("\n", 1)[0]?.trim();
    lines = body.split("\n").map((line, index) => (index ? line.replace(/^\s*\*/, "") : line).trimEnd());
  } else if (/^\/\/[/!](?!\/)/.test(source)) {
    prefix = source.slice(0, 3);
    suffix = "";
    lines = source.split("\n");
    if (lines.some((line) => !line.trimStart().startsWith(prefix))) return null;
    lines = lines.map((line) => line.trimStart().slice(prefix.length).trimEnd());
    body = lines.join("\n");
  } else {
    const quote = /^(?:(?:@(?:doc|moduledoc|typedoc)\s+)?(?:~[A-Za-z])?|[rRuU]?)("""|''')/.exec(source);
    if (!quote) return null;
    prefix = quote[0];
    suffix = quote[1]!;
    const close = source.indexOf(suffix, prefix.length);
    if (close < 0) return null;
    body = source.slice(prefix.length, close);
    lines = body.split("\n").map((line) => line.trim());
  }
  // IDEA takes a block comment's summary from the line after its opener.
  const header = inlineBlockText ? "" : (lines.slice(0, 2).find((line) => line.trim()) ?? "");
  const more = prefix.startsWith("//") || lines.join("").replace(/\s/g, "") !== header.replace(/\s/g, "");
  const separator =
    prefix.startsWith("/*") || (!prefix.startsWith("//") && !source.slice(prefix.length).startsWith(header)) ? " " : "";
  const text =
    prefix +
    (header ? `${separator}${prefix.startsWith("/*") ? header.trim() : header} ` : "") +
    (more ? "..." : "") +
    suffix;
  const closeOffset = suffix ? source.indexOf(suffix, prefix.length) + suffix.length : source.length;
  return { from, to: from + closeOffset, text };
}

/** Converts backend line ranges to offsets in `state`. */
export function foldsFromRanges(state: EditorState, ranges: readonly FoldRange[]): BackendFold[] {
  const out: BackendFold[] = [];
  const lines = state.doc.lines;
  for (const r of ranges) {
    if (r.start_line + 1 > lines || r.end_line + 1 > lines || r.end_line <= r.start_line) continue;
    const first = state.doc.line(r.start_line + 1);
    const end = state.doc.line(r.end_line + 1);
    if (regionMarkerAt(state, first)?.start) {
      const from = first.from + /^\s*/.exec(first.text)![0].length;
      if (end.to > from) out.push({ from, to: end.to, kind: r.kind, custom: true, endLine: end.number });
      continue;
    }
    if (r.kind === "comment") {
      const doc = commentPlaceholderFold(state, first, end);
      if (doc) {
        out.push({ from: doc.from, to: doc.to, kind: r.kind, endLine: end.number });
        continue;
      }
    }
    const start = allmanHeader(state, first);
    const importHead = r.kind === "imports" && /^\s*import\s+/.exec(first.text);
    const from = importHead && /(?:\{|,)\s*$/.test(first.text) ? first.from + importHead[0].length : start.to;
    const trimmed = end.text.trimStart();
    // `}` / `)` / `]` on the last line stays visible after the placeholder, like IDEA. An import
    // run ending in `} from '…'` hides that whole statement; a bare `)` / `};` still shows.
    const delimiter = r.kind === "imports" ? /^[}\])]+[;,]?$/.test(trimmed.trimEnd()) : /^[}\])]/.test(trimmed);
    if (r.kind === "compact" && r.end_line === r.start_line + 1) {
      out.push({ from, to: end.to, kind: r.kind, endLine: end.number });
      continue;
    }
    const to = delimiter ? end.from + (end.text.length - trimmed.length) : end.to;
    if (to > from) out.push({ from, to, kind: r.kind, endLine: end.number });
  }
  return out.sort((a, b) => a.from - b.from || b.to - a.to);
}

function compactBody(state: EditorState, range: { from: number; to: number }) {
  const header = state.doc.lineAt(range.from);
  const end = state.doc.lineAt(range.to);
  const braced = end.number === header.number + 2;
  if (range.from !== header.to || (end.number !== header.number + 1 && !braced)) return null;
  const body = state.doc.line(header.number + 1);
  const source = body.text.trim();
  if (!source) return null;
  const from = body.from + body.text.length - body.text.trimStart().length;
  return { from, to: from + source.length, source, header, end, braced };
}

export function compactFoldFits(state: EditorState, range: BackendFold, margin: number): boolean {
  const body = compactBody(state, range);
  if (!body) return false;
  const tail = body.braced ? ` ${body.end.text.trimStart()}` : "";
  return countColumn(`${body.header.text} ${body.source}${tail}`, state.tabSize) <= margin;
}

/** The folds' indexes by closing line, once per result: headers may be offscreen. */
const endsByBackend = new WeakMap<BackendFold[], Map<number, number[]>>();

/** The class this module puts on a compact fold's chip, which the view later finds to repaint it. */
const COMPACT_CHIP = "cm-foldCompact";

/** The statement a compact fold shows inline, in the syntax and semantic colours it has in the editor. */
function compactChipContent(state: EditorState, body: NonNullable<ReturnType<typeof compactBody>>) {
  const content = document.createDocumentFragment();
  content.append(" ");
  const tree = syntaxTree(state);
  const parser = state.facet(language)?.parser;
  const marks = previewMarks(state, body.from, body.to);
  if (parser && tree.length < body.to) {
    // The initial parse may stop before this fold. Only parse the statement.
    const snippet = Text.of(["package main", "func _() {", body.source, "}"]);
    const line = snippet.line(3);
    const shift = line.from - body.from;
    renderSyntaxRange(
      snippet,
      parser.parse(snippet.toString()),
      line.from,
      line.to,
      content,
      [],
      undefined,
      marks.map((m) => ({ ...m, from: m.from + shift, to: m.to + shift })),
    );
  } else {
    renderSyntaxRange(state.doc, tree, body.from, body.to, content, [], undefined, marks);
  }
  if (body.braced) content.append(" ");
  return content;
}

export const backendFolds = StateField.define<BackendFold[]>({
  create: () => [],
  update(folds, tr) {
    for (const e of tr.effects) if (e.is(setBackendFolds)) return foldsFromRanges(tr.state, e.value);
    if (!tr.docChanged || !folds.length) return folds;
    const out: BackendFold[] = [];
    const linesChanged = tr.startState.doc.lines !== tr.state.doc.lines;
    let changedFrom = Infinity;
    tr.changes.iterChangedRanges((fromA) => {
      if (fromA < changedFrom) changedFrom = fromA;
    });
    for (const f of folds) {
      if (f.to < changedFrom) {
        out.push(f);
        continue;
      }
      const from = tr.changes.mapPos(f.from, -1);
      const to = tr.changes.mapPos(f.to, 1);
      if (to > from) {
        const endLine = linesChanged ? tr.state.doc.lineAt(to).number : f.endLine;
        out.push(from === f.from && to === f.to && endLine === f.endLine ? f : { ...f, from, to, endLine });
      }
    }
    const ends = endsByBackend.get(folds);
    if (ends && !linesChanged && out.length === folds.length) endsByBackend.set(out, ends);
    return out;
  },
});

/** First backend fold starting within [lineStart, lineEnd]. */
function foldAtLine(folds: readonly BackendFold[], lineStart: number, lineEnd: number): BackendFold | null {
  let lo = 0;
  let hi = folds.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (folds[mid]!.from < lineStart) lo = mid + 1;
    else hi = mid;
  }
  let best: BackendFold | null = null;
  for (let i = lo; i < folds.length && folds[i]!.from <= lineEnd; i++) {
    const f = folds[i]!;
    // Multiline import groups and custom regions can start within their header line.
    if ((f.from === lineEnd || f.custom || f.kind === "imports" || f.kind === "comment") && (!best || f.to > best.to))
      best = f;
  }
  return best;
}

function backendFoldService(state: EditorState, lineStart: number, lineEnd: number) {
  const folds = state.field(backendFolds, false);
  if (!folds?.length) return null;
  const f = foldAtLine(folds, lineStart, lineEnd);
  if (!f) return null;
  // Don't fold away the caret line's own content.
  return { from: f.from, to: f.to };
}

/** Lines scanned upwards from the caret when looking for the enclosing fold region. */
const MAX_SCAN_LINES = 2000;

/**
 * IDEA "Collapse" (⌘-): the innermost not-yet-folded region that contains the
 * caret — the caret line's own region first, then enclosing ones above it.
 */
export function enclosingFoldRange(state: EditorState, pos: number): { from: number; to: number } | null {
  const folded = foldedRanges(state);
  const isFolded = (r: { from: number; to: number }) => {
    let hit = false;
    folded.between(r.from, r.from, (a, b) => {
      if (a === r.from && b === r.to) hit = true;
    });
    return hit;
  };
  let line = state.doc.lineAt(pos);
  for (let i = 0; i < MAX_SCAN_LINES; i++) {
    const r = foldable(state, line.from, line.to);
    const onCaretLine = i === 0;
    if (r && (onCaretLine || (r.from <= pos && pos <= r.to)) && !isFolded(r)) return r;
    if (line.number === 1) break;
    line = state.doc.line(line.number - 1);
  }
  return null;
}

/** Folds the region around each caret. */
export function foldAtCaret(view: EditorView): boolean {
  const effects: StateEffect<unknown>[] = [];
  for (const range of view.state.selection.ranges) {
    const r = enclosingFoldRange(view.state, range.head);
    if (r) effects.push(foldEffect.of(r));
  }
  return dispatchFolding(view, effects);
}

/**
 * IDEA "Expand" (⌘=): the visible fold at the caret — the outermost fold
 * containing it (inner ones are hidden inside it), else a fold on its line.
 */
export function foldToExpand(state: EditorState, head: number): { from: number; to: number } | null {
  const line = state.doc.lineAt(head);
  let containing: { from: number; to: number } | null = null;
  let onLine: { from: number; to: number } | null = null;
  foldedRanges(state).between(0, state.doc.length, (from, to) => {
    if (from <= head && head <= to) {
      if (!containing || to - from > containing.to - containing.from) containing = { from, to };
    } else if (from >= line.from && from <= line.to) {
      if (!onLine || to - from > onLine.to - onLine.from) onLine = { from, to };
    }
  });
  return containing ?? onLine;
}

export function unfoldAtCaret(view: EditorView): boolean {
  const effects: StateEffect<unknown>[] = [];
  for (const range of view.state.selection.ranges) {
    const r = foldToExpand(view.state, range.head);
    if (r) effects.push(unfoldEffect.of(r));
  }
  if (effects.length) view.dispatch({ effects });
  return effects.length > 0;
}

/**
 * IDEA "Collapse Block" (⇧⌘.): folds the inside of the `{…}` block around the
 * caret, whether or not the language offers a fold there; an already folded
 * block passes on to the one enclosing it.
 */
export function collapseBlockEffects(state: EditorState): StateEffect<unknown>[] {
  const effects: StateEffect<unknown>[] = [];
  for (const range of state.selection.ranges) {
    let block = enclosingCodeBlock(state, range.head);
    while (block && isFolded(state, block)) block = enclosingCodeBlock(state, block.from - 1);
    if (block && block.to > block.from) effects.push(foldEffect.of(block));
  }
  return effects;
}

export function collapseBlock(view: EditorView): boolean {
  return dispatchFolding(view, collapseBlockEffects(view.state));
}

/** IDEA "Collapse Doc Comments" / "Expand Doc Comments": folds (`collapse`) or unfolds `regions`. */
export function foldRegions(
  view: EditorView,
  regions: ReadonlyArray<{ from: number; to: number }>,
  collapse: boolean,
): boolean {
  return dispatchFolding(view, setFoldedEffects(view.state, regions, collapse));
}

/** A caret a collapse moved to the start of the fold hiding it: back to `anchor`/`head` on expand (IDEA's `SavedCaretPosition`). */
interface SavedCaret {
  at: number;
  anchor: number;
  head: number;
}

const saveCarets = StateEffect.define<SavedCaret[]>();

const hiddenAt = (state: EditorState, pos: number): boolean => {
  let hidden = false;
  foldedRanges(state).between(pos, pos, (from, to) => {
    if (from < pos && pos < to) hidden = true;
  });
  return hidden;
};

/** Dropped by an edit or a caret move, as IDEA drops its saved position. */
const savedCarets = StateField.define<readonly SavedCaret[]>({
  create: () => [],
  update(value, tr) {
    if (tr.docChanged) return [];
    for (const e of tr.effects) if (e.is(saveCarets)) return e.value;
    if (!value.length) return value;
    // An expand keeps the carets it could not restore yet (still inside another fold).
    if (tr.effects.some((e) => e.is(unfoldEffect))) return value.filter((c) => hiddenAt(tr.state, c.head));
    return tr.selection ? [] : value;
  },
});

/** An expand (⌘=, the gutter arrow, Expand All…) puts each caret it uncovers back where the collapse took it from. */
const restoreCarets = EditorState.transactionFilter.of((tr) => {
  if (tr.docChanged || tr.selection || !tr.effects.some((e) => e.is(unfoldEffect))) return tr;
  const saved = tr.startState.field(savedCarets, false);
  if (!saved?.length) return tr;
  const state = tr.state;
  const restorable = saved.filter((c) => !hiddenAt(state, c.head) && !hiddenAt(state, c.anchor));
  if (!restorable.length) return tr;
  let restored = false;
  const ranges = state.selection.ranges.map((r) => {
    const i = restorable.findIndex((c) => r.empty && r.head === c.at);
    if (i < 0) return r;
    const [c] = restorable.splice(i, 1);
    restored = true;
    return EditorSelection.range(c!.anchor, c!.head);
  });
  if (!restored) return tr;
  return [tr, { selection: EditorSelection.create(ranges, state.selection.mainIndex), sequential: true }];
});

/**
 * Applies fold `effects`, moving each caret a new fold hides to the start of the outermost fold
 * around it (as IDEA does) and remembering where it was for the next expand.
 */
export function dispatchFolding(view: EditorView, effects: StateEffect<unknown>[]): boolean {
  if (!effects.length) return false;
  // A caret inside a fold would unfold it again: it moves to the start of the
  // outermost fold around it once the effects apply, as in IDEA.
  const folded = foldedRanges(view.state.update({ effects }).state);
  // Repeated for overlapping folds.
  const outside = (pos: number): number => {
    let start = pos;
    folded.between(pos, pos, (from, to) => {
      if (from < pos && pos < to) start = Math.min(start, from);
    });
    return start === pos ? pos : outside(start);
  };
  // A hidden head takes its anchor out too; a visible one keeps the range as it is.
  // Merging ranges can flip one's direction and hide its head again, so repeat until stable.
  const original = view.state.selection;
  let sel = original;
  for (;;) {
    const next = EditorSelection.create(
      sel.ranges.map((r) => {
        const head = outside(r.head);
        return head === r.head ? r : EditorSelection.range(outside(r.anchor), head);
      }),
      sel.mainIndex,
    );
    if (next.eq(sel)) break;
    sel = next;
  }
  // An unchanged selection stays out of the transaction (Vim resets its repeat record on one).
  if (sel === original) {
    view.dispatch({ effects });
    return true;
  }
  const saved = original.ranges
    .filter((r) => outside(r.head) !== r.head)
    .map((r) => ({ at: outside(r.head), anchor: r.anchor, head: r.head }));
  view.dispatch({ effects: [...effects, saveCarets.of(saved)], selection: sel });
  return true;
}

/**
 * IDEA "Fold Selection / Remove Region" (⌘.): folds each selection (without
 * a trailing line break); with no selection, toggles the region at the caret.
 */
export function foldSelectionEffects(state: EditorState): StateEffect<unknown>[] {
  const effects: StateEffect<unknown>[] = [];
  for (const range of state.selection.ranges) {
    if (!range.empty) {
      const to = state.sliceDoc(range.to - 1, range.to) === "\n" ? range.to - 1 : range.to;
      if (to > range.from) effects.push(foldEffect.of({ from: range.from, to }));
      continue;
    }
    const folded = foldToExpand(state, range.head);
    if (folded) effects.push(unfoldEffect.of(folded));
    else {
      const r = enclosingFoldRange(state, range.head);
      if (r) effects.push(foldEffect.of(r));
    }
  }
  return effects;
}

export function foldSelection(view: EditorView): boolean {
  const effects = foldSelectionEffects(view.state);
  if (!effects.length) return false;
  const sel = view.state.selection;
  const folded = effects.filter((e) => e.is(foldEffect)).map((e) => e.value as { from: number; to: number });
  // The caret lands after the new fold, like IDEA.
  const after =
    sel.ranges.some((r) => !r.empty) && folded.length ? { anchor: folded[folded.length - 1]!.to } : undefined;
  view.dispatch({ effects, selection: after });
  return true;
}

function isFolded(state: EditorState, r: { from: number; to: number }): boolean {
  let hit = false;
  foldedRanges(state).between(r.from, r.from, (a, b) => {
    if (a === r.from && b === r.to) hit = true;
  });
  return hit;
}

/** Every foldable region (nested ones included) of the lines in `[from, to]`, kept within `[from, to]`. */
export function foldableRegions(
  state: EditorState,
  from = 0,
  to = state.doc.length,
): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  for (let pos = state.doc.lineAt(from).from; pos <= to;) {
    const line = state.doc.lineAt(pos);
    const r = foldable(state, line.from, line.to);
    if (r && r.from >= from && r.to <= to) out.push(r);
    if (line.to >= state.doc.length) break;
    pos = line.to + 1;
  }
  return out;
}

/** The selection, when it holds whole regions to work on; else the whole document. */
function regionScope(state: EditorState): { from: number; to: number } | null {
  const main = state.selection.main;
  return main.empty ? null : { from: main.from, to: main.to };
}

/**
 * IDEA "Collapse All" (⌘⇧-): every region, nested ones included; with a
 * selection, the regions inside it (all of them when it holds none).
 */
export function collapseAllEffects(state: EditorState): StateEffect<unknown>[] {
  const scope = regionScope(state);
  let regions = scope ? foldableRegions(state, scope.from, scope.to) : [];
  if (!regions.length) regions = foldableRegions(state);
  return regions.filter((r) => !isFolded(state, r)).map((r) => foldEffect.of(r));
}

/** IDEA "Expand All" (⌘⇧=): every folded region, or those inside the selection. */
/**
 * IDEA "Expand to Level N" (⌘* N) / "Expand All to Level N" (⌘⇧* N): the
 * regions of the region around the caret (of the file with `all`) nested at most
 * `level` deep are expanded, deeper ones collapsed.
 */
export function expandToLevelEffects(state: EditorState, level: number, all = false): StateEffect<unknown>[] {
  const regions = foldableRegions(state);
  let scope = regions;
  if (!all) {
    const head = state.selection.main.head;
    const around = regions.filter((r) => r.from <= head && head <= r.to);
    const root = around.reduce<(typeof regions)[number] | null>(
      (best, r) => (!best || r.to - r.from < best.to - best.from ? r : best),
      null,
    );
    if (!root) return [];
    scope = regions.filter((r) => r.from >= root.from && r.to <= root.to);
  }
  const effects: StateEffect<unknown>[] = [];
  for (const r of scope) {
    const depth = scope.filter((o) => o !== r && o.from <= r.from && r.to <= o.to).length + 1;
    const folded = isFolded(state, r);
    if (depth <= level && folded) effects.push(unfoldEffect.of(r));
    else if (depth > level && !folded) effects.push(foldEffect.of(r));
  }
  return effects;
}

/** Folds (`collapse`) or unfolds each of `regions` that is not so already. */
function setFoldedEffects(
  state: EditorState,
  regions: ReadonlyArray<{ from: number; to: number }>,
  collapse: boolean,
): StateEffect<unknown>[] {
  return regions
    .filter((r) => isFolded(state, r) !== collapse)
    .map(({ from, to }) => (collapse ? foldEffect : unfoldEffect).of({ from, to }));
}

export function expandAllEffects(state: EditorState): StateEffect<unknown>[] {
  const all: Array<{ from: number; to: number }> = [];
  foldedRanges(state).between(0, state.doc.length, (from, to) => void all.push({ from, to }));
  const scope = regionScope(state);
  const inside = scope ? all.filter((r) => r.from >= scope.from && r.to <= scope.to) : [];
  return (inside.length ? inside : all).map((r) => unfoldEffect.of(r));
}

/**
 * IDEA "Collapse Recursively" (⌘⌥-): the region at the caret line (else the
 * innermost one around the caret) and every region inside it.
 */
export function collapseRecursivelyEffects(state: EditorState, head: number): StateEffect<unknown>[] {
  const line = state.doc.lineAt(head);
  const own = foldable(state, line.from, line.to);
  const root = own && !isFolded(state, own) ? own : enclosingFoldRange(state, head);
  if (!root) return [];
  const inner = foldableRegions(state, root.from, root.to).filter((r) => !isFolded(state, r));
  if (!isFolded(state, root) && !inner.some((r) => r.from === root.from && r.to === root.to)) inner.push(root);
  return inner.map((r) => foldEffect.of(r));
}

/** IDEA "Expand Recursively" (⌘⌥=): the region at the caret and every folded region inside it. */
export function expandRecursivelyEffects(state: EditorState, head: number): StateEffect<unknown>[] {
  const line = state.doc.lineAt(head);
  const root = foldToExpand(state, head) ?? foldable(state, line.from, line.to);
  if (!root) return [];
  const out: StateEffect<unknown>[] = [];
  foldedRanges(state).between(root.from, root.to, (from, to) => {
    if (from >= root.from && to <= root.to) out.push(unfoldEffect.of({ from, to }));
  });
  return out;
}

function dispatchEffects(view: EditorView, effects: StateEffect<unknown>[]): boolean {
  if (effects.length) view.dispatch({ effects });
  return effects.length > 0;
}

export const collapseAll = (view: EditorView) => dispatchFolding(view, collapseAllEffects(view.state));
export const expandAll = (view: EditorView) => dispatchEffects(view, expandAllEffects(view.state));
export const collapseRecursively = (view: EditorView) =>
  dispatchFolding(
    view,
    view.state.selection.ranges.flatMap((r) => collapseRecursivelyEffects(view.state, r.head)),
  );
export const expandRecursively = (view: EditorView) =>
  dispatchEffects(
    view,
    view.state.selection.ranges.flatMap((r) => expandRecursivelyEffects(view.state, r.head)),
  );

function chevron(open: boolean, visibility: FoldingOutlineVisibility, button = false): HTMLElement {
  const span = document.createElement(button ? "button" : "span");
  if (span instanceof HTMLButtonElement) {
    span.type = "button";
    span.tabIndex = -1; // Arrow keys and the Collapse / Expand actions keep keyboard focus in the editor.
  }
  span.className = open ? "cm-openidea-foldOpen" : "cm-openidea-foldClosed";
  span.classList.toggle("cm-openidea-foldOnHover", open && visibility === "hover");
  span.title = open ? tx("Collapse") : tx("Expand");
  if (button) span.setAttribute("aria-label", span.title);
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "9");
  svg.setAttribute("height", "9");
  svg.setAttribute("viewBox", "0 0 9 9");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", open ? "M8 2.75 4.5 6.25 1 2.75" : "M3 8 6.5 4.5 3 1");
  svg.appendChild(path);
  span.appendChild(svg);
  return span;
}

/**
 * Backend folds arrive asynchronously (`setBackendFolds`) and are not a document,
 * viewport or language change, so CodeMirror's fold gutter keeps the chevrons it
 * built before they arrived. A click then hits a gutter element at a stale line
 * and silently does nothing. Rebuild the markers whenever the backend field changes.
 */
export function backendFoldingChanged(update: ViewUpdate): boolean {
  return update.startState.field(backendFolds, false) !== update.state.field(backendFolds, false);
}

/**
 * A compact chip is painted when its fold is made, which is before the server's semantic tokens
 * arrive when a file opens with its folds already applied. Repaint the visible chips when they do.
 */
const repaintCompactChips = ViewPlugin.fromClass(
  class {
    update(u: ViewUpdate) {
      if (u.docChanged || samePreviewHighlightSets(previewHighlightSets(u.startState), previewHighlightSets(u.state)))
        return;
      for (const chip of u.view.contentDOM.querySelectorAll<HTMLElement>(`.${COMPACT_CHIP}`)) {
        const line = u.state.doc.lineAt(u.view.posAtDOM(chip));
        const fold = foldAtLine(u.state.field(backendFolds, false) ?? [], line.from, line.to);
        const body = fold?.kind === "compact" ? compactBody(u.state, fold) : null;
        if (body) chip.replaceChildren(compactChipContent(u.state, body));
      }
    }
  },
);

/**
 * The folded chip is an in-flow widget drawn at the fold start, which for header-line folds is
 * the same position as the zero-width anchors of the line-end annotations (`codeLens.ts`, inline
 * blame, plugin messages). Their absolutely positioned boxes park a fixed offset past those
 * anchors, so a chip drawn after them — and any in-flow content kept after it by an IDEA-style
 * fold — paints under (over) the hint. Each consumer measures that width and steps past it, but
 * only when the chip follows its anchor in the DOM — a chip earlier in the line (mid-line import
 * folds) already sits before the anchor and cannot overlap.
 */
export function foldChipWidth(el: HTMLElement): number {
  const chip = el.closest(".cm-line")?.querySelector(".cm-foldPlaceholder");
  if (!chip || !(el.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING)) return 0;
  let width = chip.getBoundingClientRect().width;
  for (let node = chip.nextSibling; node; node = node.nextSibling) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!node.textContent?.trim()) continue;
      try {
        const range = document.createRange();
        range.selectNodeContents(node);
        width += range.getBoundingClientRect().width || 0;
      } catch {
        // Environments without Range layout geometry contribute 0.
      }
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const sibling = node as Element;
      const position = getComputedStyle(sibling).position;
      if (position === "absolute" || position === "fixed") continue;
      width += sibling.getBoundingClientRect().width;
    }
  }
  return Math.round(width);
}

// Long image payloads would occupy thousands of soft-wrapped rows before the first editor measure.
export function markdownImageFolds(state: EditorState) {
  const effects = [];
  const destination =
    /(?:\]\(\s*<?|<img\b[^>]*?\ssrc\s*=\s*["'])data:image\/[\w.+-]+;base64,([A-Za-z0-9+/]{256,}={0,2})(?=[>\s)"'])/gi;
  let offset = 0;
  let fence = "";
  for (const line of state.doc.iterLines()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) fence = marker;
    else if (marker && marker.startsWith(fence) && !line.trim().slice(marker.length).trim()) fence = "";
    else if (!fence && line.length >= 256) {
      for (const match of line.matchAll(destination)) {
        const to = offset + match.index + match[0].length;
        effects.push(foldEffect.of({ from: to - match[1]!.length, to }));
      }
    }
    offset += line.length + 1;
  }
  return effects;
}

type Fold = { from: number; to: number };
type ArrowDirection = "open" | "closed" | "bottom";

/**
 * What an arrow folds. With the range in the arrow itself, an edit above a fold made every
 * arrow below the caret a new arrow on each keystroke, and so a new element, though the
 * chevron looks the same. The gutter plugin moves the target in place instead: an arrow is
 * the same arrow, and keeps its element, while it points at the same target.
 */
class FoldTarget {
  constructor(
    readonly direction: ArrowDirection,
    public fold: Fold,
  ) {}
}

const targetKey = (direction: ArrowDirection, fold: Fold) => `${direction}:${fold.from}:${fold.to}`;

class FoldArrow extends GutterMarker {
  constructor(
    readonly target: FoldTarget,
    readonly visibility: FoldingOutlineVisibility,
  ) {
    super();
  }

  eq(other: FoldArrow): boolean {
    return this.target === other.target;
  }

  toDOM(view: EditorView) {
    const bottom = this.target.direction === "bottom";
    const open = this.target.direction !== "closed";
    const el = chevron(open, this.visibility, true);
    if (bottom) el.classList.replace("cm-openidea-foldOpen", "cm-openidea-foldBottom");
    el.addEventListener("mousedown", (e) => e.preventDefault());
    el.addEventListener("click", () => {
      // Where the fold is now: an edit above may have moved it since this element was built.
      const fold = this.target.fold;
      if (!bottom) {
        view.dispatch({ effects: (open ? foldEffect : unfoldEffect).of(fold) });
      } else {
        // Keep the surviving header where the reader clicked the closing line.
        const y = el.getBoundingClientRect().top - view.scrollDOM.getBoundingClientRect().top;
        dispatchFolding(view, [
          foldEffect.of(fold),
          EditorView.scrollIntoView(fold.from, { y: "start", yMargin: Math.max(0, y) }),
        ]);
      }
      view.focus();
    });
    return el;
  }
}

function backendEnds(state: EditorState): Map<number, number[]> {
  const folds = state.field(backendFolds);
  let ends = endsByBackend.get(folds);
  if (!ends) {
    ends = new Map();
    for (const [i, fold] of folds.entries()) {
      const closing = ends.get(fold.endLine);
      if (closing) closing.push(i);
      else ends.set(fold.endLine, [i]);
    }
    endsByBackend.set(folds, ends);
  }
  return ends;
}

const refreshFoldEnds = StateEffect.define<null>();

function foldingGutter(visibility: FoldingOutlineVisibility): Extension {
  const markers = ViewPlugin.fromClass(
    class {
      marks: RangeSet<GutterMarker>;
      // Custom fold services (Angular blocks, Gherkin sections) answer only by start line.
      // Index the unvisited prefix in short idle slices when the reader jumps directly to a closing line.
      serviceHeaders = new Map<number, Set<number>>();
      nextLine = 1;
      cancelIdle?: () => void;
      /** The targets of the arrows drawn last, by where their folds are. */
      private targets = new Map<string, FoldTarget>();
      private drawn = new Set<string>();

      constructor(view: EditorView) {
        this.marks = this.build(view);
        this.schedule(view);
      }

      update(update: ViewUpdate) {
        const servicesChanged = update.startState.facet(foldService) !== update.state.facet(foldService);
        const treeChanged = syntaxTree(update.startState) !== syntaxTree(update.state);
        if (update.docChanged || servicesChanged || treeChanged) {
          this.nextLine = 1;
          this.serviceHeaders.clear();
        }
        if (
          update.docChanged ||
          update.viewportChanged ||
          backendFoldingChanged(update) ||
          treeChanged ||
          foldedRanges(update.startState) !== foldedRanges(update.state) ||
          servicesChanged ||
          update.transactions.some((tr) => tr.effects.some((e) => e.is(refreshFoldEnds)))
        ) {
          this.move(update.changes);
          this.marks = this.build(update.view);
          this.schedule(update.view);
        }
      }

      /** Carries each target to where the edit put its fold, so an arrow whose fold only moved is kept. */
      private move(changes: ChangeSet) {
        const moved = new Map<string, FoldTarget>();
        for (const target of this.targets.values()) {
          // As CodeMirror moves a folded range: the start stays before an insertion at it, the end goes after.
          target.fold = {
            from: changes.mapPos(target.fold.from, -1),
            to: changes.mapPos(target.fold.to, 1),
          };
          moved.set(targetKey(target.direction, target.fold), target);
        }
        this.targets = moved;
      }

      private arrow(fold: Fold, direction: ArrowDirection): FoldArrow {
        const key = targetKey(direction, fold);
        this.drawn.add(key);
        let target = this.targets.get(key);
        if (!target) this.targets.set(key, (target = new FoldTarget(direction, fold)));
        return new FoldArrow(target, visibility);
      }

      destroy() {
        this.cancelIdle?.();
      }

      remember(end: number, from: number) {
        const known = this.serviceHeaders.get(end);
        if (known) known.add(from);
        else this.serviceHeaders.set(end, new Set([from]));
      }

      schedule(view: EditorView) {
        if (
          this.cancelIdle ||
          view.state.facet(foldService).length <= 1 ||
          this.nextLine >= view.state.doc.lineAt(view.viewport.from).number
        )
          return;
        const index = () => {
          this.cancelIdle = undefined;
          const { state } = view;
          const stop = state.doc.lineAt(view.viewport.from).number;
          const services = state.facet(foldService).filter((service) => service !== backendFoldService);
          const deadline = performance.now() + 4;
          let changed = false;
          for (let count = 0; this.nextLine < stop && count < 128 && performance.now() < deadline; count++) {
            const line = state.doc.line(this.nextLine++);
            for (const service of services) {
              const fold = service(state, line.from, line.to);
              if (!fold) continue;
              const end = state.doc.lineAt(fold.to).from;
              if (end > line.from) {
                this.remember(end, line.from);
                if (end >= view.viewport.from && end <= view.viewport.to) changed = true;
              }
              break;
            }
          }
          if (changed) view.dispatch({ effects: refreshFoldEnds.of(null) });
          this.schedule(view);
        };
        if (typeof requestIdleCallback === "function") {
          const id = requestIdleCallback(index, { timeout: 100 });
          this.cancelIdle = () => cancelIdleCallback(id);
        } else {
          const id = setTimeout(index, 16);
          this.cancelIdle = () => clearTimeout(id);
        }
      }

      build(view: EditorView): RangeSet<GutterMarker> {
        const { state } = view;
        const visible = new Set<number>();
        const headers = new Set<number>();
        const marks: Range<GutterMarker>[] = [];
        const bottoms = new Map<number, Fold>();
        const folded = foldedRanges(state);
        const folds = state.field(backendFolds);
        const ends = backendEnds(state);
        this.drawn.clear();
        for (const block of view.viewportLineBlocks) {
          let closed: Fold | null = null;
          folded.between(block.from, block.to, (from, to) => {
            if (!closed || from < closed.from || (from === closed.from && to > closed.to)) closed = { from, to };
          });
          if (closed) {
            marks.push(this.arrow(closed, "closed").range(block.from));
            continue;
          }
          visible.add(block.from);
          headers.add(block.from);
          for (const header of this.serviceHeaders.get(block.from) ?? []) headers.add(header);
          for (const fold of ends.get(state.doc.lineAt(block.from).number) ?? [])
            headers.add(state.doc.lineAt(folds[fold]!.from).from);
        }
        // A syntax fold ending in a visible range may start above it. Walk its ancestor
        // stack, including embedded languages, instead of scanning back to the file start.
        const tree = syntaxTree(state);
        for (const range of view.visibleRanges) {
          for (
            let stack: ReturnType<typeof tree.resolveStack> | null = tree.resolveStack(range.from, 1);
            stack;
            stack = stack.next
          ) {
            const node = stack.node;
            const fold = node.type.prop(foldNodeProp)?.(node, state);
            if (fold) headers.add(state.doc.lineAt(fold.from).from);
          }
        }
        for (const from of headers) {
          const line = state.doc.lineAt(from);
          const fold = foldable(state, line.from, line.to);
          if (!fold || isFolded(state, fold)) continue;
          if (visible.has(from)) marks.push(this.arrow(fold, "open").range(from));
          const end = state.doc.lineAt(fold.to).from;
          if (state.facet(foldService).length > 1 && end !== from) this.remember(end, from);
          if (end !== from && visible.has(end) && fold.from > (bottoms.get(end)?.from ?? -1)) bottoms.set(end, fold);
        }
        for (const [end, fold] of bottoms) marks.push(this.arrow(fold, "bottom").range(end));
        // A target no arrow shows any more is not carried along.
        for (const key of this.targets.keys()) if (!this.drawn.has(key)) this.targets.delete(key);
        return RangeSet.of(marks, true);
      }
    },
  );
  return [
    markers,
    gutter({
      class: "cm-foldGutter",
      markers: (view) => view.plugin(markers)?.marks ?? RangeSet.empty,
      domEventHandlers: {
        click: (_view, _line, event) => {
          const target = event.target;
          if (!(target instanceof Element) || target.closest("button")) return false;
          const arrow = target.closest(".cm-gutterElement")?.querySelector("button");
          arrow?.click();
          return !!arrow;
        },
      },
    }),
  ];
}

export function foldingExtension(
  showOutline = true,
  visibility: FoldingOutlineVisibility = "hover",
  showBottomArrows = true,
): Extension {
  const outline = showBottomArrows
    ? foldingGutter(visibility)
    : foldGutter({ markerDOM: (open) => chevron(open, visibility), foldingChanged: backendFoldingChanged });
  return [
    // The chevron column sits right of contributed icon gutters (IDEA new UI).
    showOutline ? Prec.lowest(outline) : [],
    backendFolds,
    savedCarets,
    restoreCarets,
    repaintCompactChips,
    foldService.of(backendFoldService),
    foldPreviewExtension,
    // Recreate the preview by expanding a folded statement if its source is changed.
    // Edits above it simply move CodeMirror's fold and keep the preview intact.
    EditorState.transactionFilter.of((tr) => {
      if (!tr.docChanged) return tr;
      const state = tr.startState;
      const effects: StateEffect<unknown>[] = [];
      tr.changes.iterChangedRanges((fromA, toA) => {
        foldedRanges(state).between(fromA, toA, (from, to) => {
          const header = state.doc.lineAt(from);
          const fold = foldAtLine(state.field(backendFolds), header.from, header.to);
          if (fold?.kind !== "compact" || fold.from !== from || fold.to !== to) return;
          effects.push(unfoldEffect.of({ from: tr.changes.mapPos(from, 1), to: tr.changes.mapPos(to, -1) }));
        });
      });
      return effects.length ? [tr, { effects, sequential: true }] : tr;
    }),
    codeFolding({
      // A folded custom region shows its name, as in IDEA.
      preparePlaceholder: (state, range) => {
        const name = regionNameAt(state, range.from);
        if (name) return name;
        const header = state.doc.lineAt(range.from);
        const fold = foldAtLine(state.field(backendFolds), header.from, header.to);
        if (fold?.kind === "compact" && fold.from === range.from && fold.to === range.to) {
          const body = compactBody(state, range);
          if (body) return compactChipContent(state, body);
        }
        const doc = commentPlaceholderFold(state, state.doc.lineAt(range.from), state.doc.lineAt(range.to));
        if (!doc || range.from < doc.from || range.to > doc.to) return null;
        const before = state.doc.sliceString(doc.from, range.from);
        const after = state.doc.sliceString(range.to, doc.to);
        return doc.text.startsWith(before) && doc.text.endsWith(after)
          ? doc.text.slice(before.length, doc.text.length - after.length)
          : null;
      },
      placeholderDOM: (view, onclick, placeholder: string | DocumentFragment | null) => {
        const el = document.createElement("span");
        el.className = "cm-foldPlaceholder";
        if (placeholder instanceof DocumentFragment) {
          el.classList.add(COMPACT_CHIP);
          el.append(placeholder.cloneNode(true));
        } else {
          el.textContent = placeholder ?? "…";
          el.setAttribute("aria-label", tx("Folded code"));
        }
        // The chip is a button, not a text anchor. Letting the mousedown through
        // starts a mouse selection that moves the caret to the chip's line; a caret
        // change re-runs the inline blame refresh, which replaces this line's DOM
        // before the click fires, so the browser never dispatches the click
        // (its down-target is no longer connected). Swallowing the mousedown
        // keeps the caret where it is and the click reliably reaches `onclick`.
        el.onmousedown = (event) => {
          event.preventDefault();
          event.stopPropagation();
        };
        el.onclick = (event) => {
          // CodeMirror's own handler resolves the fold through the clicked line
          // block, which can miss a fold starting at a line boundary (docstring,
          // Allman header). Resolving at the chip's own position cannot miss.
          const folded = foldToExpand(view.state, view.posAtDOM(el));
          if (folded) view.dispatch({ effects: unfoldEffect.of(folded) });
          else onclick(event);
          event.preventDefault();
        };
        return el;
      },
    }),
  ];
}
