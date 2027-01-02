/** Start New Line (⇧↵) adds an empty row below the caret's row of a Markdown table, as in IDEA. */
import type { EditorState, TransactionSpec } from "@codemirror/state";
import { newLineOverride } from "@/editor/core/cm/editing";
import { visibleColumn, visibleWidth } from "@/editor/core/cm/visibleColumn";
import { readTable, type Table } from "./reformatTable";

/** A row of blank cells as wide as the header's, with both outer pipes. */
export function emptyRow(state: EditorState, { rows }: Table): string {
  const { from: start, cells, pipes } = rows[0]!;
  const header = state.doc.lineAt(start);
  const columnOf = (pos: number) => visibleColumn(header.text, pos - header.from, state.tabSize);
  const blanks = cells.map(({ from, to, text }) => {
    const open = pipes.findLast((pipe) => pipe < from);
    const close = pipes.find((pipe) => pipe >= to);
    // Without a pipe on a side, a space takes the place of the one before it.
    const width =
      open !== undefined && close !== undefined
        ? columnOf(close) - columnOf(open + 1)
        : visibleWidth(text, state.tabSize) + 2;
    return " ".repeat(Math.max(1, width));
  });
  return `|${blanks.join("|")}|`;
}

export function newTableRow(state: EditorState): TransactionSpec | null {
  const line = state.doc.lineAt(state.selection.main.head);
  const table = readTable(state, line.from);
  if (!table) return null;
  // Below the header comes the delimiter row, so a new row can't go there.
  const row = [table.delimiter, ...table.rows.slice(1)].find(({ from }) => from >= line.from && from <= line.to);
  if (!row) return null;
  // The quote marks or the indent of a table in a quote or a list item.
  const prefix = state.sliceDoc(line.from, row.from);
  return {
    changes: { from: line.to, insert: state.lineBreak + prefix + emptyRow(state, table) },
    // After the first cell's leading space.
    selection: { anchor: line.to + 1 + prefix.length + 2 },
  };
}

export const tableNewRow = newLineOverride.of(newTableRow);
