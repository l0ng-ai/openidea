/** Tab and ⇧Tab move between the cells of a Markdown table (Settings › Smart Keys), as in IDEA. */
import { completionStatus } from "@codemirror/autocomplete";
import { Prec, type EditorState, type Extension } from "@codemirror/state";
import { type Command, keymap } from "@codemirror/view";
import { tabOutOfScope } from "@/editor/core/cm/smartKeys";
import { editorPrefs } from "@/platform/editorSettings";
import { readTable } from "./reformatTable";

/** Where Tab or ⇧Tab takes the caret from a cell of a table, null outside of one. */
function nextCellPosition(state: EditorState, forward: boolean): number | null {
  const { head } = state.selection.main;
  const rows = readTable(state, head)?.rows;
  const index = rows?.findIndex(({ from, to }) => from <= head && head <= to) ?? -1;
  if (index < 0) return null;
  const { cells, pipes, to } = rows![index]!;
  if (!cells.length) return null;
  const pipesBefore = (pos: number) => pipes.filter((pipe) => pipe < pos).length;
  const column = pipesBefore(head) - pipesBefore(cells[0]!.from);
  // Before the first pipe or after the last one.
  if (column < 0 || column >= cells.length) return null;
  if (!forward) {
    const above = rows!
      .slice(0, index)
      .filter((row) => row.cells.length)
      .at(-1);
    // The table's first cell keeps the caret: unindenting its line could move it out of the table.
    return (cells[column - 1] ?? above?.cells.at(-1))?.to ?? head;
  }
  const below = rows!.slice(index + 1).find((row) => row.cells.length);
  const next = cells[column + 1] ?? below?.cells[0];
  // From the table's last cell the caret goes to the end of its row, where Tab indents again.
  return next?.from ?? (head < to ? to : null);
}

const moveToCell =
  (forward: boolean): Command =>
  (view) => {
    const { state } = view;
    const { ranges, main } = state.selection;
    if (state.readOnly || ranges.length > 1 || !main.empty || completionStatus(state) === "active") return false;
    if (!editorPrefs().smartKeys.markdownTableNavigation) return false;
    if (forward && tabOutOfScope(view)) return true;
    const anchor = nextCellPosition(state, forward);
    if (anchor === null) return false;
    view.dispatch({ selection: { anchor }, scrollIntoView: true, userEvent: "select" });
    return true;
  };

export const tableNavigationKeys: Extension = Prec.high(
  keymap.of([{ key: "Tab", run: moveToCell(true), shift: moveToCell(false) }]),
);
