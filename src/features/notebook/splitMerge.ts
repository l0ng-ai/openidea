/** Split Cell and Merge Cell Above / Below. */
import { registerActions } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import type { MenuItem } from "@/ui";
import type { NotebookCell } from "@/bindings";
import { target, type Focused } from "./runCell";
import { editorLines, positionOf } from "./session";

export const SPLIT_MERGE_MENU: MenuItem[] = [
  { kind: "action", action: "notebook.splitCell" },
  { kind: "action", action: "notebook.mergeCellAbove" },
  { kind: "action", action: "notebook.mergeCellBelow" },
];

/** The notebook and its cells, when it takes structural edits. */
export function editable(focused: Focused | null) {
  if (!focused) return null;
  const { running, frozen, snapshot } = focused.session.getState();
  return running || frozen || !snapshot ? null : { ...focused, cells: focused.session.cells() };
}

/** The cell `id`, or the selected one, when the notebook takes structural edits. */
export function cellAt(focused: Focused | null, id?: string) {
  const found = editable(focused);
  if (!found) return null;
  const { session, cells } = found;
  const wanted = id ?? session.selectedCell;
  const cell = cells.find((c) => c.id === wanted) ?? (id ? undefined : cells.find((c) => c.cellType === "code"));
  return cell ? { ...found, cell } : null;
}
type Found = NonNullable<ReturnType<typeof cellAt>>;

/**
 * The cell the action was invoked on, once the edits under way are committed: the next one names
 * cells and neighbours as they leave them.
 */
export async function settledCell(): Promise<Found | null> {
  const found = cellAt(target());
  if (!found) return null;
  await found.session.settled();
  return found.session.getState().pending ? null : cellAt(found, found.cell.id);
}

/** The caret in a cell that shows its text. */
function caretIn(found: Found | null): number | null {
  if (!found) return null;
  const { session, cell } = found;
  return session.showsEditor(cell.id) && !session.collapsedCells.has(cell.id) ? session.caret(cell.id) : null;
}

async function splitCell() {
  const found = await settledCell();
  const head = caretIn(found);
  if (!found || head === null) return;
  const { session, view, cell } = found;
  const text = editorLines(cell.source);
  session.edit({
    type: "splitCell",
    cell: cell.id,
    // As in Jupyter, the line breaks around the caret go: the cells' border replaces them.
    above: text.slice(0, head).replace(/\n+$/, ""),
    below: text.slice(head).replace(/^\n+/, ""),
  });
  session.reveal(cell.id, { line: 0, col: 0 }, "auto", { view });
  await session.settled();
  // The new cell above has pushed this one down.
  if (session.focusedCell === cell.id) session.reveal(cell.id, undefined, "auto", { view });
}

/** The neighbour a cell can be merged with; raw and unknown cells are read-only. */
function neighbour(found: Found | null, direction: 1 | -1): NotebookCell | null {
  if (!found || !["code", "markdown"].includes(found.cell.cellType)) return null;
  const other = found.cells[found.cells.indexOf(found.cell) + direction];
  return other?.cellType === found.cell.cellType ? other : null;
}

async function mergeCells(direction: 1 | -1) {
  const found = await settledCell();
  const other = neighbour(found, direction);
  if (!found || !other) return;
  const { session, view, cell } = found;
  const files = (c: NotebookCell) => Object.entries((c.attachments ?? {}) as Record<string, unknown>);
  const taken = new Map(files(cell));
  const clash = files(other).find(([name, file]) => {
    const own = taken.get(name);
    return own !== undefined && JSON.stringify(own) !== JSON.stringify(file);
  });
  if (clash) {
    const [name] = clash;
    session.report(new Error(tx`Cannot merge the cells: both have an attachment named ${name}.`), "mutation");
    return;
  }
  const above = editorLines((direction < 0 ? other : cell).source);
  const below = editorLines((direction < 0 ? cell : other).source);
  // A blank line, as Jupyter puts there: without it two Markdown paragraphs would run together.
  const gap = above && below ? "\n\n" : "";
  const source = above + gap + below;
  const head = caretIn(found);
  // The merged cell has no outputs.
  session.truncated.delete(cell.id);
  session.edit({ type: "mergeCells", cell: cell.id, with: other.id, source });
  if (head === null) session.reveal(cell.id, undefined, "auto", { view, target: "cell" });
  else {
    const caret = direction < 0 ? above.length + gap.length + head : head;
    session.reveal(cell.id, positionOf(source, caret), "auto", { view });
  }
}

export function registerSplitMergeActions(): () => void {
  const shared = {
    category: "Edit",
    when: "projectOpen",
    keyWhen: "notebookFocus",
    keywords: ["jupyter", "notebook"],
  };
  return registerActions([
    {
      ...shared,
      id: "notebook.splitCell",
      title: "Split Cell",
      enabled: () => caretIn(cellAt(target())) !== null,
      run: splitCell,
    },
    {
      ...shared,
      id: "notebook.mergeCellAbove",
      title: "Merge Cell Above",
      enabled: () => !!neighbour(cellAt(target()), -1),
      run: () => mergeCells(-1),
    },
    {
      ...shared,
      id: "notebook.mergeCellBelow",
      title: "Merge Cell Below",
      enabled: () => !!neighbour(cellAt(target()), 1),
      run: () => mergeCells(1),
    },
  ]);
}
