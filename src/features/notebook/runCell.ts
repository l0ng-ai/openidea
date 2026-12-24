/** Run Cell and its variants, with the keys of Jupyter. */
import { closeCompletion } from "@codemirror/autocomplete";
import type { NotebookCell } from "@/bindings";
import { focusedCellEditor } from "@/editor/api";
import { registerActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { maybeEditorService, notifications } from "@/workbench/contributions";
import { existingNotebookSession, type NotebookSession, type NotebookView } from "./session";

export interface Focused {
  session: NotebookSession;
  view?: NotebookView;
}

let focused: Focused | null = null;
/** The pane that had focus last, for a notebook shown in several. */
let recent: Focused | null = null;

function setFocused(next: Focused | null) {
  focused = next;
  if (next) recent = next;
  setContext("notebookFocus", !!next);
}

/** Publishes `notebookFocus` while focus is in the notebook rendered at `root`; returns a disposer. */
export function trackNotebookFocus(root: Element, session: NotebookSession, view: NotebookView): () => void {
  const own: Focused = { session, view };
  const update = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return;
    // The editor area focuses the tab's host when it opens the tab.
    if (root.contains(target) || (target.hasAttribute("data-editor-focus") && target.contains(root))) setFocused(own);
    else if (focused === own) setFocused(null);
  };
  const onFocusIn = (event: FocusEvent) => update(event.target);
  document.addEventListener("focusin", onFocusIn);
  update(document.activeElement);
  return () => {
    document.removeEventListener("focusin", onFocusIn);
    if (focused === own) setFocused(null);
    if (recent === own) recent = null;
  };
}

/** The notebook that has focus, else the active tab's: a popup such as Find Action holds focus itself. */
export function target(): Focused | null {
  if (focused) return focused;
  const path = maybeEditorService()?.activeInput?.()?.path;
  const session = path ? existingNotebookSession(path) : undefined;
  if (!session) return null;
  return recent?.session === session ? recent : { session };
}

type Next = "stay" | "select" | "insert";

async function runCell(next: Next) {
  const found = target();
  if (!found) return;
  const { session, view } = found;
  const { running, frozen, snapshot } = session.getState();
  const cells = session.cells();
  const cell = cells.find((c) => c.id === session.selectedCell) ?? cells.find((c) => c.cellType === "code");
  if (!cell || !snapshot || frozen) return;
  // The kernel takes no second run: moving on would skip a cell that has not run.
  if (running && cell.cellType === "code") return;
  const editor = focusedCellEditor();
  if (editor) closeCompletion(editor);

  const below = cells[cells.indexOf(cell) + 1];
  const insert = !running && (next === "insert" || (next === "select" && !below));
  // Queued ahead of the run, which refuses structural edits.
  if (insert) session.edit({ type: "insertCell", after: cell.id, cellType: "code" });
  if (cell.cellType === "code") void session.execute([cell.id]).catch((error) => session.report(error));
  else session.setMarkdownEditing(cell.id, false);

  if (insert) {
    const known = new Set(cells.map((c) => c.id));
    await session.flush().catch((error) => session.report(error));
    const added = session.cells().find((c) => !known.has(c.id));
    if (added) session.reveal(added.id, { line: 0, col: 0 }, "auto", { view });
  } else if (next === "select" && below) session.reveal(below.id, undefined, "auto", { view, target: "cell" });
  else if (cell.cellType !== "code") session.reveal(cell.id, undefined, "auto", { view, target: "cell" });
}

/** Runs the code cells above the selected cell, or from it on. */
function runCells(part: "above" | "below") {
  const session = target()?.session;
  if (!session) return;
  const { running, frozen, snapshot } = session.getState();
  if (!snapshot || running || frozen) return;
  const editor = focusedCellEditor();
  if (editor) closeCompletion(editor);
  const selected = session.selectedCell;
  const pick = (cells: NotebookCell[]) => {
    const at = cells.findIndex((c) => (selected ? c.id === selected : c.cellType === "code"));
    if (at < 0) {
      // The selected cell is gone: falling back to the first one would run the whole notebook.
      if (selected) notifications().notify({ level: "info", title: tx("Select a cell to run from") });
      return [];
    }
    return part === "above" ? cells.slice(0, at) : cells.slice(at);
  };
  void session.execute(pick).catch((error) => session.report(error));
}

export function registerRunCellActions(): () => void {
  const shared = {
    category: "Run",
    icon: "run",
    when: "projectOpen",
    enabled: () => !!target(),
    // Ahead of the editor actions on the same keys, also while the kernel is busy.
    keyWhen: "notebookFocus",
    keywords: ["jupyter", "notebook"],
  };
  return registerActions([
    { ...shared, id: "notebook.runCell", title: "Run Cell", run: () => runCell("stay") },
    {
      ...shared,
      id: "notebook.runCellSelectBelow",
      title: "Run Cell and Select Below",
      run: () => runCell("select"),
    },
    {
      ...shared,
      id: "notebook.runCellInsertBelow",
      title: "Run Cell and Insert Below",
      run: () => runCell("insert"),
    },
    {
      ...shared,
      id: "notebook.runAboveCells",
      title: "Run Above Cells",
      run: () => runCells("above"),
    },
    {
      ...shared,
      id: "notebook.runCellAndBelow",
      title: "Run Cell and Below",
      run: () => runCells("below"),
    },
  ]);
}
