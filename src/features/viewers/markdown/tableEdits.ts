/** Insert, remove, move and align the columns of a Markdown table, and remove its rows (⌥↵ in a cell), as in IDEA. */
import { isolateHistory } from "@codemirror/commands";
import { type ChangeSpec, type EditorState, findClusterBreak, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { caretAnchor, openPopup } from "@/editor/lsp/popupStore";
import { tx } from "@/platform/i18n";
import { readTable, type Table } from "./reformatTable";

type ColumnTable = Table & { column: number };
type Edit = (state: EditorState) => TransactionSpec | null;
type ColumnEdit = (state: EditorState, table: ColumnTable) => TransactionSpec | null;

/** The table at the caret and the column the selection is in; null unless every row has both outer pipes. */
function columnAtCaret(state: EditorState): ColumnTable | null {
  const { head, from: start, to: end } = state.selection.main;
  const table = readTable(state, head);
  if (!table) return null;
  const lines = [...table.rows, table.delimiter];
  const closed = lines.every(({ from, to, pipes }) => {
    const [first, last] = [pipes[0], pipes.at(-1)];
    return first !== last && !state.sliceDoc(from, first).trim() && !state.sliceDoc(last! + 1, to).trim();
  });
  const pipes = lines.find(({ from, to }) => from <= head && head <= to)?.pipes;
  if (!closed || !pipes || pipes.some((pipe) => pipe >= start && pipe < end)) return null;
  const column = pipes.filter((pipe) => pipe < head).length - 1;
  // Cells past the last column aren't rendered and belong to none.
  return column >= 0 && column < Math.min(pipes.length, table.delimiter.pipes.length) - 1 ? { ...table, column } : null;
}

/** The new cells go outside the pipes around the caret's cell, so the caret stays in that cell. */
const insertColumn =
  (side: "left" | "right"): ColumnEdit =>
  (_state, table) => {
    const changes: ChangeSpec[] = [];
    for (const row of [...table.rows, table.delimiter]) {
      const pipe = row.pipes[side === "left" ? table.column : table.column + 1];
      // A short row has nothing to move over.
      if (pipe === undefined) continue;
      const cell = row === table.delimiter ? " --- " : "     ";
      changes.push(side === "left" ? { from: pipe, insert: `|${cell}` } : { from: pipe + 1, insert: `${cell}|` });
    }
    return { changes };
  };

/** The neighbor changes sides, so the caret stays in its cell. */
const moveColumn =
  (side: "left" | "right"): ColumnEdit =>
  (state, table) => {
    const first = side === "left" ? table.column - 1 : table.column;
    if (first < 0 || first + 2 >= table.delimiter.pipes.length) return null;
    const { head } = state.selection.main;
    const changes: ChangeSpec[] = [];
    for (const { from, to, pipes, cells } of [...table.rows, table.delimiter]) {
      const [open, middle, close] = pipes.slice(first, first + 3);
      if (open === undefined || middle === undefined) continue;
      if (close === undefined) {
        // A short row ends here: its last value, or the caret, moves past a new empty cell.
        if (cells[first]?.text || (from <= head && head <= to)) changes.push({ from: open, insert: "| " });
      } else if (side === "left") {
        changes.push({ from: open, to: middle }, { from: close, insert: state.sliceDoc(open, middle) });
      } else {
        changes.push({ from: open, insert: state.sliceDoc(middle, close) }, { from: middle, to: close });
      }
    }
    return { changes };
  };

type Alignment = "left" | "center" | "right";

/** Sets the colons of the delimiter row and moves the padding of the cells accordingly. Only `-` and `--` can get wider. */
const alignColumn =
  (align: Alignment): ColumnEdit =>
  (_state, table) => {
    const { column, rows, delimiter } = table;
    const { from, to, text } = delimiter.cells[column]!;
    const start = align === "right" ? "" : ":";
    const end = align === "left" ? "" : ":";
    if (text.startsWith(":") === !!start && text.endsWith(":") === !!end) return null;
    const dashes = "-".repeat(Math.max(1, text.length - start.length - end.length));
    const changes: ChangeSpec[] = [{ from, to, insert: start + dashes + end }];
    for (const { pipes, cells } of rows) {
      const cell = cells[column];
      if (!cell?.text) continue;
      const [open, close] = [pipes[column]! + 1, pipes[column + 1]!];
      // One space on each side isn't padding.
      const space = cell.from - open + (close - cell.to) - 2;
      if (cell.from === open || cell.to === close || !space) continue;
      const before = align === "left" ? 0 : align === "right" ? space : space >> 1;
      changes.push(
        { from: open, to: cell.from, insert: " ".repeat(before + 1) },
        { from: cell.to, to: close, insert: " ".repeat(space - before + 1) },
      );
    }
    return { changes };
  };

const removeColumn: ColumnEdit = (_state, table) => {
  if (table.delimiter.cells.length < 2) return null;
  const { column } = table;
  const changes: ChangeSpec[] = [];
  for (const { pipes } of [...table.rows, table.delimiter]) {
    const [open, close] = [pipes[column], pipes[column + 1]];
    if (open === undefined || close === undefined) continue;
    // The only cell of a short row is emptied: a row needs one.
    if (pipes.length === 2) changes.push({ from: open + 1, to: close, insert: " " });
    // The caret goes to the next cell, or to the previous one from the last.
    else if (column + 2 < pipes.length) changes.push({ from: open + 1, to: close + 1 });
    else changes.push({ from: open, to: close });
  }
  return { changes };
};

const removeRow: Edit = (state) => {
  const { doc, selection } = state;
  const { head, from, to } = selection.main;
  const line = doc.lineAt(head);
  if (from < line.from || to > line.to) return null;
  const rows = readTable(state, head)?.rows.slice(1);
  const index = rows?.findIndex((row) => row.from >= line.from && row.from <= line.to) ?? -1;
  if (index < 0) return null;
  // The caret goes to the next row, or to the line above from the last one.
  const last = index === rows!.length - 1;
  const target = doc.line(line.number + (last ? -1 : 1));
  // Not inside an emoji or a combined character.
  const next = findClusterBreak(target.text, Math.min(head - line.from, target.length));
  const caret = head - line.from < target.length ? target.from + findClusterBreak(target.text, next, false) : target.to;
  return {
    changes: last ? { from: target.to, to: line.to } : { from: line.from, to: target.from },
    selection: { anchor: last ? caret : caret - line.length - 1 },
  };
};

/** The edit of the column at the caret, as the table is when it runs. */
const atCaret =
  (edit: ColumnEdit): Edit =>
  (state) => {
    const table = columnAtCaret(state);
    return table && edit(state, table);
  };

function apply(view: EditorView, edit: Edit) {
  const spec = view.state.readOnly ? null : edit(view.state);
  if (spec) view.dispatch({ ...spec, userEvent: "input", annotations: isolateHistory.of("full") });
}

function chooseAlignment(view: EditorView) {
  const { state } = view;
  const table = columnAtCaret(state);
  if (!table) return;
  const alignments: [align: Alignment, label: string][] = [
    ["left", tx`Align left`],
    ["center", tx`Align center`],
    ["right", tx`Align right`],
  ];
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, state.selection.main.head),
    title: tx`Set column alignment`,
    items: alignments
      .filter(([align]) => alignColumn(align)(state, table))
      .map(([id, label]) => ({ id, label, run: () => apply(view, atCaret(alignColumn(id))) })),
  });
}

export function tableEditIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly) return [];
  const intentions: ContributedIntention[] = [];
  const table = columnAtCaret(state);
  if (table) {
    // First, as typing "set column" in the list also matches "Insert column".
    intentions.push({
      id: "markdown.setColumnAlignment",
      label: tx`Set column alignment`,
      run: () => chooseAlignment(view),
    });
    const edits: [id: string, label: string, edit: ColumnEdit][] = [
      ["markdown.insertColumnLeft", tx`Insert column to the left`, insertColumn("left")],
      ["markdown.insertColumnRight", tx`Insert column to the right`, insertColumn("right")],
      ["markdown.moveColumnLeft", tx`Move column left`, moveColumn("left")],
      ["markdown.moveColumnRight", tx`Move column right`, moveColumn("right")],
      ["markdown.removeColumn", tx`Remove column`, removeColumn],
    ];
    for (const [id, label, edit] of edits) {
      if (edit(state, table)) intentions.push({ id, label, run: () => apply(view, atCaret(edit)) });
    }
  }
  if (removeRow(state)) {
    intentions.push({ id: "markdown.removeRow", label: tx`Remove row`, run: () => apply(view, removeRow) });
  }
  return intentions;
}
