/**
 * Edit › Column Selection Mode (⇧⌘8): while on, a plain mouse drag and
 * ⇧+arrows make rectangular (block) selections, one range per line.
 */
import {
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type Extension,
  type SelectionRange,
} from "@codemirror/state";
import { EditorView, keymap, type MouseSelectionStyle } from "@codemirror/view";
import {
  offsetAtVisibleColumn,
  stepVisibleColumn,
  visibleColumn,
  visibleColumnRange,
  visibleWidth,
} from "./visibleColumn";

/** A block between two visible columns (tabs expanded, wide characters 2) of two lines. */
interface Block {
  anchorLine: number;
  anchorCol: number;
  headLine: number;
  headCol: number;
}

interface ColumnState {
  on: boolean;
  /** The block ⇧+arrows extend; reset by any other selection change. */
  block: Block | null;
}

export const setColumnMode = StateEffect.define<boolean>();
const setBlock = StateEffect.define<Block | null>();

function sameBlock(a: Block | null, b: Block | null): boolean {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.anchorLine === b.anchorLine &&
      a.anchorCol === b.anchorCol &&
      a.headLine === b.headLine &&
      a.headCol === b.headCol)
  );
}

export const columnModeField = StateField.define<ColumnState>({
  create: () => ({ on: false, block: null }),
  update(value, tr) {
    let next = value;
    for (const e of tr.effects) {
      if (e.is(setColumnMode)) next = { on: e.value, block: null };
      else if (e.is(setBlock)) return { ...next, block: e.value };
    }
    if (next.block && (tr.docChanged || tr.selection)) next = { ...next, block: null };
    return next;
  },
});

export function isColumnMode(state: EditorState): boolean {
  return state.field(columnModeField, false)?.on ?? false;
}

export function toggleColumnMode(view: EditorView): boolean {
  view.dispatch({ effects: setColumnMode.of(!isColumnMode(view.state)) });
  return true;
}

/** One range per line from the anchor column to the head column (visible columns, clamped to each line). */
export function blockSelection(state: EditorState, b: Block): EditorSelection {
  const ranges = [];
  const step = b.headLine >= b.anchorLine ? 1 : -1;
  const at = (text: string, col: number) => offsetAtVisibleColumn(text, col, state.tabSize);
  for (let n = b.anchorLine; ; n += step) {
    const line = state.doc.line(n);
    ranges.push(EditorSelection.range(line.from + at(line.text, b.anchorCol), line.from + at(line.text, b.headCol)));
    if (n === b.headLine) break;
  }
  return EditorSelection.create(ranges, ranges.length - 1);
}

/** Reconstruct the block corners when a multi-line selection (e.g. Alt+drag or Clone Caret) is already a rectangle. */
function inferBlock(state: EditorState): Block | null {
  const { ranges, mainIndex } = state.selection;
  if (ranges.length < 2 || (mainIndex !== 0 && mainIndex !== ranges.length - 1)) return null;
  let firstLine = 0;
  let aLo = 0;
  let aHi = Infinity;
  let hLo = 0;
  let hHi = Infinity;
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]!;
    const aLine = state.doc.lineAt(r.anchor);
    const hLine = state.doc.lineAt(r.head);
    if (aLine.number !== hLine.number) return null;
    if (i === 0) firstLine = aLine.number;
    else if (aLine.number !== firstLine + i) return null;
    const aRange = visibleColumnRange(aLine.text, r.anchor - aLine.from, state.tabSize);
    const hRange = visibleColumnRange(hLine.text, r.head - hLine.from, state.tabSize);
    if (!aRange || !hRange) return null;
    if (aRange[0] > aLo) aLo = aRange[0];
    if (aRange[1] < aHi) aHi = aRange[1];
    if (hRange[0] > hLo) hLo = hRange[0];
    if (hRange[1] < hHi) hHi = hRange[1];
    if (aLo > aHi || hLo > hHi) return null;
  }
  const lastLine = firstLine + ranges.length - 1;
  const anchorLine = mainIndex === 0 ? lastLine : firstLine;
  const headLine = mainIndex === 0 ? firstLine : lastLine;
  const main = state.selection.main;
  const mainLine = state.doc.lineAt(main.head);
  const anchorRange = ranges[mainIndex === 0 ? ranges.length - 1 : 0]!;
  const anchorDocLine = state.doc.lineAt(anchorRange.anchor);
  const mainA = visibleColumn(mainLine.text, main.anchor - mainLine.from, state.tabSize);
  const mainH = visibleColumn(mainLine.text, main.head - mainLine.from, state.tabSize);
  const anchorA = visibleColumn(anchorDocLine.text, anchorRange.anchor - anchorDocLine.from, state.tabSize);
  const anchorH = visibleColumn(anchorDocLine.text, anchorRange.head - anchorDocLine.from, state.tabSize);
  const pick = (mainCol: number, mainOpen: boolean, anchorCol: number, lo: number, hi: number) => {
    if (mainOpen && mainCol >= lo && mainCol <= hi) return mainCol;
    if (anchorCol >= lo && anchorCol <= hi) return anchorCol;
    if (mainCol >= lo && mainCol <= hi) return mainCol;
    return lo;
  };
  return {
    anchorLine,
    anchorCol: pick(mainA, main.anchor < mainLine.to, anchorA, aLo, aHi),
    headLine,
    headCol: pick(mainH, main.head < mainLine.to, anchorH, hLo, hHi),
  };
}

/** Active block corners: stored column-mode block, inferred rectangular selection, else main range. */
function activeBlock(state: EditorState): Block {
  const stored = state.field(columnModeField, false)?.block;
  if (stored) return stored;
  const inferred = inferBlock(state);
  if (inferred) return inferred;
  const main = state.selection.main;
  const a = state.doc.lineAt(main.anchor);
  const h = state.doc.lineAt(main.head);
  const col = (text: string, offset: number) => visibleColumn(text, offset, state.tabSize);
  return {
    anchorLine: a.number,
    anchorCol: col(a.text, main.anchor - a.from),
    headLine: h.number,
    headCol: col(h.text, main.head - h.from),
  };
}

/** ⇧+arrow in column mode: moves the block's head by a line / column. */
export function extendBlock(view: EditorView, dLine: number, dCol: number): boolean {
  const state = view.state;
  const field = state.field(columnModeField, false);
  if (!field?.on) return false;
  const b = activeBlock(state);
  const headLine = Math.max(1, Math.min(state.doc.lines, b.headLine + dLine));
  const next = {
    ...b,
    headLine,
    headCol: stepVisibleColumn(state.doc.line(b.headLine).text, b.headCol, dCol, state.tabSize),
  };
  view.dispatch({
    selection: blockSelection(state, next),
    effects: setBlock.of(next),
    scrollIntoView: true,
    userEvent: "select.column",
  });
  return true;
}

interface BlockPoint {
  line: number;
  col: number;
}

/** The line and visible column under the pointer; past the line end, columns of the default character width. */
function blockPointAt(view: EditorView, e: MouseEvent): BlockPoint {
  const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
  const line = view.state.doc.lineAt(pos);
  let col = visibleColumn(line.text, pos - line.from, view.state.tabSize);
  if (pos === line.to) {
    const end = view.coordsAtPos(line.to, -1);
    if (end) col += Math.max(0, Math.round((e.clientX - end.left) / view.defaultCharacterWidth));
  }
  return { line: line.number, col };
}

/** One range per line of the rectangle between two pointer points; lines ending left of it get a caret at their end. */
export function rectangleRanges(state: EditorState, a: BlockPoint, b: BlockPoint): SelectionRange[] {
  const from = Math.min(a.col, b.col);
  const to = Math.max(a.col, b.col);
  const ranges: SelectionRange[] = [];
  for (let n = Math.min(a.line, b.line); n <= Math.max(a.line, b.line); n++) {
    const line = state.doc.line(n);
    if (visibleWidth(line.text, state.tabSize) < from) {
      ranges.push(EditorSelection.cursor(line.to));
      continue;
    }
    const start = offsetAtVisibleColumn(line.text, from, state.tabSize);
    const end = offsetAtVisibleColumn(line.text, to, state.tabSize);
    ranges.push(EditorSelection.range(line.from + start, line.from + end));
  }
  return ranges;
}

/** Starting corner of the active block (stored, inferred from a rectangular selection, else main range's anchor). */
function blockAnchor(state: EditorState): BlockPoint {
  const block = activeBlock(state);
  return { line: block.anchorLine, col: block.anchorCol };
}

interface PendingBlock {
  block: Block;
  selection: EditorSelection;
  exact: boolean;
}

const pendingBlock = new WeakMap<EditorState, PendingBlock>();

/** Attach `setBlock` to CodeMirror's `select.pointer` transaction from a column-mode block drag or extending click. */
const applyPendingBlock = EditorState.transactionExtender.of((tr) => {
  if (!tr.isUserEvent("select.pointer") || !tr.selection || tr.docChanged || !isColumnMode(tr.startState)) return null;
  const pending = pendingBlock.get(tr.startState);
  if (!pending) return null;
  pendingBlock.delete(tr.startState);
  if (pending.exact && !tr.selection.eq(pending.selection)) return null;
  return { effects: setBlock.of(pending.block) };
});

/** A rectangular drag in visible columns, anchored at the initial press. */
export function blockStyle(view: EditorView, event: MouseEvent, options?: { extend?: boolean }): MouseSelectionStyle {
  let start = blockPointAt(view, event);
  let startSel = view.state.selection;
  let anchor = options?.extend ? blockAnchor(view.state) : null;
  let mustSelect = !view.hasFocus;
  const selectBlock = (from: BlockPoint, to: BlockPoint, remember: boolean): EditorSelection => {
    const next: Block = {
      anchorLine: from.line,
      anchorCol: from.col,
      headLine: to.line,
      headCol: to.col,
    };
    const selection = blockSelection(view.state, next);
    const stateBefore = view.state;
    const eq = selection.eq(stateBefore.selection, false);
    const eqAssoc = eq && selection.eq(stateBefore.selection, true);
    const wasMustSelect = mustSelect;
    mustSelect = false;
    if (!wasMustSelect && eqAssoc) {
      pendingBlock.delete(stateBefore);
      const target = remember ? next : null;
      if (isColumnMode(stateBefore) && !sameBlock(stateBefore.field(columnModeField, false)?.block ?? null, target))
        view.dispatch({ effects: setBlock.of(target) });
      return selection;
    }
    if (remember && isColumnMode(stateBefore)) {
      const entry: PendingBlock = { block: next, selection, exact: !wasMustSelect && eq };
      pendingBlock.set(stateBefore, entry);
      queueMicrotask(() => {
        if (pendingBlock.get(stateBefore) === entry) pendingBlock.delete(stateBefore);
      });
    } else {
      pendingBlock.delete(stateBefore);
    }
    return selection;
  };
  return {
    update(update) {
      if (!update.docChanged) return;
      const mapLine = (n: number) =>
        update.state.doc.lineAt(update.changes.mapPos(update.startState.doc.line(n).from)).number;
      start = { line: mapLine(start.line), col: start.col };
      if (anchor) anchor = { line: mapLine(anchor.line), col: anchor.col };
      startSel = startSel.map(update.changes);
    },
    get(e, extend, multiple) {
      const head = blockPointAt(view, e);
      if (extend && anchor) return selectBlock(anchor, head, isColumnMode(view.state));
      if (!multiple) {
        const dragged = start.line !== head.line || start.col !== head.col;
        return selectBlock(start, head, isColumnMode(view.state) && dragged);
      }
      mustSelect = false;
      pendingBlock.delete(view.state);
      const ranges = rectangleRanges(view.state, start, head);
      if (!ranges.length) return startSel;
      return EditorSelection.create(ranges.concat(startSel.ranges));
    },
  };
}

/** Mouse rectangular (block) selection in visible columns, for the drags `filter` accepts. */
export function blockMouseSelection(filter: (e: MouseEvent) => boolean, options?: { extend?: boolean }): Extension {
  return EditorView.mouseSelectionStyle.of((view, event) => (filter(event) ? blockStyle(view, event, options) : null));
}

function viewOf(e: MouseEvent): EditorView | null {
  return e.target instanceof HTMLElement ? EditorView.findFromDOM(e.target) : null;
}

export const columnModeExtension: Extension = [
  columnModeField,
  applyPendingBlock,
  blockMouseSelection(
    (e) => {
      if (e.button !== 0 || e.altKey || e.metaKey || e.ctrlKey) return false;
      const view = viewOf(e);
      return !!view && isColumnMode(view.state);
    },
    { extend: true },
  ),
  Prec.high(
    keymap.of([
      { key: "Shift-ArrowUp", run: (v) => extendBlock(v, -1, 0) },
      { key: "Shift-ArrowDown", run: (v) => extendBlock(v, 1, 0) },
      { key: "Shift-ArrowLeft", run: (v) => extendBlock(v, 0, -1) },
      { key: "Shift-ArrowRight", run: (v) => extendBlock(v, 0, 1) },
    ]),
  ),
  EditorView.editorAttributes.compute([columnModeField], (s): Record<string, string> =>
    isColumnMode(s) ? { class: "cm-openidea-columnMode" } : {},
  ),
];
