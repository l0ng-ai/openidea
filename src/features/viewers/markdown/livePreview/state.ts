import { Annotation, Facet, StateEffect, StateField, type EditorState, type Text } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";

export interface LivePreviewConfig {
  filePath: string;
  readOnly?: boolean;
  onOpenLink?: (href: string) => void;
}

export interface ActiveTableCell {
  tableFrom: number;
  row: number;
  col: number;
}

export interface BlockMathRange {
  from: number;
  to: number;
  tex: string;
}

export const livePreviewConfig = Facet.define<LivePreviewConfig, LivePreviewConfig>({
  combine: (values) => values.at(-1) ?? { filePath: "" },
});

/** Toggles in-place Markdown Live Preview on an editor view. */
export const setMarkdownLivePreview = StateEffect.define<boolean>();

/** Tracks which cell inside a rendered GFM table widget is currently active for in-place editing. */
export const setActiveTableCell = StateEffect.define<ActiveTableCell | null>();

/** Temporarily shows raw pipe syntax for the table starting at `number`, or `null` for rich rendering. */
export const setRawTable = StateEffect.define<number | null>();

/** Marks transactions dispatched from inside an active table cell editor so DOM focus is preserved. */
export const tableWidgetEdit = Annotation.define<boolean>();

export const markdownLivePreviewField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setMarkdownLivePreview)) value = effect.value;
    }
    return value;
  },
});

export const activeTableCellField = StateField.define<ActiveTableCell | null>({
  create: () => null,
  update(value, tr) {
    let next = value;
    if (next && tr.docChanged) {
      next = { ...next, tableFrom: tr.changes.mapPos(next.tableFrom, 1) };
    }
    for (const effect of tr.effects) {
      if (effect.is(setMarkdownLivePreview) && !effect.value) return null;
      if (effect.is(setActiveTableCell)) next = effect.value;
      if (effect.is(setRawTable) && effect.value !== null && next && next.tableFrom === effect.value) next = null;
    }
    if (next && tr.selection && !tr.annotation(tableWidgetEdit)) {
      const hasExplicitSet = tr.effects.some((e) => e.is(setActiveTableCell));
      if (!hasExplicitSet) {
        const table = findTableAt(tr.state, next.tableFrom);
        const sel = tr.state.selection.main;
        if (!table || sel.from < table.from || sel.to > table.to) return null;
      }
    }
    return next;
  },
});

export const rawTableField = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    let next = value;
    if (next !== null && tr.docChanged) {
      next = tr.changes.mapPos(next, 1);
    }
    for (const effect of tr.effects) {
      if (effect.is(setMarkdownLivePreview) && !effect.value) return null;
      if (effect.is(setRawTable)) next = effect.value;
    }
    if (next !== null) {
      const table = findTableAt(tr.state, next);
      if (!table) return null;
      if (tr.selection && !selectionOverlapsLines(tr.state, table.from, table.to)) return null;
    }
    return next;
  },
});

export function findTableAt(state: EditorState, pos: number): { from: number; to: number } | null {
  let found: { from: number; to: number } | null = null;
  const clamped = Math.max(0, Math.min(pos, state.doc.length));
  syntaxTree(state).iterate({
    from: clamped,
    to: Math.min(state.doc.length, clamped + 1),
    enter(node) {
      if (node.name === "Table") {
        found = { from: node.from, to: node.to };
        return false;
      }
    },
  });
  return found;
}

/** True when any selection range overlaps `[from, to]` inclusively. */
export function selectionOverlaps(state: EditorState, from: number, to: number): boolean {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

/** True when any selection range touches any line intersecting `[from, to]`. */
export function selectionOverlapsLines(state: EditorState, from: number, to: number): boolean {
  const doc = state.doc;
  const startLine = doc.lineAt(Math.max(0, Math.min(from, doc.length)));
  const endLine = doc.lineAt(Math.max(0, Math.min(to, doc.length)));
  for (const range of state.selection.ranges) {
    if (range.from <= endLine.to && range.to >= startLine.from) return true;
  }
  return false;
}

/** True when any selection range spans outside `[from, to]` while also overlapping it (multi-block selection). */
export function selectionCrossesOutside(state: EditorState, from: number, to: number): boolean {
  for (const range of state.selection.ranges) {
    if (range.empty) continue;
    const overlaps = range.from <= to && range.to >= from;
    const crosses = range.from < from || range.to > to;
    if (overlaps && crosses) return true;
  }
  return false;
}

const FENCE_DOLLAR_OPEN = /^ {0,3}\$\$[ \t]*$/;

/** Linear-time matcher for single-line `$$...$$` display math (no backtracking on unterminated backslashes). */
export function matchSingleLineDisplayMath(line: string): string | null {
  let start = 0;
  while (start < 3 && start < line.length && line[start] === " ") start++;
  if (!line.startsWith("$$", start)) return null;
  let i = start + 2;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "$" && line[i + 1] === "$") {
      const trailing = line.slice(i + 2);
      if (/^[ \t]*$/.test(trailing)) {
        const inner = line.slice(start + 2, i).trim();
        return inner.length > 0 ? inner : null;
      }
      return null;
    }
    i++;
  }
  return null;
}

/**
 * Finds display math blocks (`$$...$$` single-line or multi-line) in `doc`, skipping
 * any ranges inside fenced code blocks or tables. Scans sorted intervals with a moving cursor.
 */
export function findBlockMathRanges(doc: Text, skipRanges: readonly { from: number; to: number }[]): BlockMathRange[] {
  const ranges: BlockMathRange[] = [];
  const sorted = skipRanges.length > 1 ? [...skipRanges].sort((a, b) => a.from - b.from || a.to - b.to) : skipRanges;
  let skipIdx = 0;
  const isSkipped = (pos: number): boolean => {
    while (skipIdx < sorted.length && sorted[skipIdx]!.to < pos) skipIdx++;
    const cur = sorted[skipIdx];
    return cur !== undefined && pos >= cur.from && pos <= cur.to;
  };

  let lineNo = 1;
  while (lineNo <= doc.lines) {
    const line = doc.line(lineNo);
    if (isSkipped(line.from)) {
      lineNo++;
      continue;
    }
    const single = matchSingleLineDisplayMath(line.text);
    if (single !== null) {
      ranges.push({ from: line.from, to: line.to, tex: single });
      lineNo++;
      continue;
    }
    if (FENCE_DOLLAR_OPEN.test(line.text)) {
      let closeNo = lineNo + 1;
      const bodyLines: string[] = [];
      while (closeNo <= doc.lines) {
        const cur = doc.line(closeNo);
        if (isSkipped(cur.from)) break;
        if (FENCE_DOLLAR_OPEN.test(cur.text)) {
          const tex = bodyLines.join("\n").trim();
          if (tex) ranges.push({ from: line.from, to: cur.to, tex });
          lineNo = closeNo + 1;
          closeNo = -1;
          break;
        }
        bodyLines.push(cur.text);
        closeNo++;
      }
      if (closeNo === -1) continue;
    }
    lineNo++;
  }
  return ranges;
}
