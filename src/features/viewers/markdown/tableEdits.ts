/** Insert and remove the columns and rows of a Markdown table (⌥↵ in one of its cells), as in IDEA. */
import { isolateHistory } from "@codemirror/commands";
import { type ChangeSpec, type EditorState, findClusterBreak, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { readTable, type Table } from "./reformatTable";

type Edit = (state: EditorState) => TransactionSpec | null;

/** The table at the caret and the column the selection is in; null unless every row has both outer pipes. */
function columnAtCaret(state: EditorState): (Table & { column: number }) | null {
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
  (side: "left" | "right"): Edit =>
  (state) => {
    const table = columnAtCaret(state);
    if (!table) return null;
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

const removeColumn: Edit = (state) => {
  const table = columnAtCaret(state);
  if (!table || table.delimiter.cells.length < 2) return null;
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

export function tableEditIntentions(view: EditorView): ContributedIntention[] {
  if (view.state.readOnly) return [];
  const edits: [id: string, label: string, edit: Edit][] = [
    ["markdown.insertColumnLeft", tx`Insert column to the left`, insertColumn("left")],
    ["markdown.insertColumnRight", tx`Insert column to the right`, insertColumn("right")],
    ["markdown.removeColumn", tx`Remove column`, removeColumn],
    ["markdown.removeRow", tx`Remove row`, removeRow],
  ];
  return edits
    .filter(([, , edit]) => edit(view.state))
    .map(([id, label, edit]) => ({
      id,
      label,
      run: () => {
        const spec = view.state.readOnly ? null : edit(view.state);
        if (spec) view.dispatch({ ...spec, userEvent: "input", annotations: isolateHistory.of("full") });
      },
    }));
}
