/** Copy, Cut, Paste and Duplicate Cell. */
import type { KeyboardEvent } from "react";
import type { NotebookCell } from "@/bindings";
import { executeAction, registerActions } from "@/platform/actions";
import { readClipboardPlainText, writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { hasPrimaryModifier, letterOf } from "@/platform/keymap";
import type { MenuItem } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { target, type Focused } from "./runCell";
import { cellAt, editable, settledCell } from "./splitMerge";
import { cellOutputText, isErrorOutput, outputCopyText } from "./outputs";
import { editorLines, type NotebookSession } from "./session";

export const CELL_CLIPBOARD_MENU: MenuItem[] = [
  { kind: "action", action: "notebook.cutCell" },
  { kind: "action", action: "notebook.copyCell" },
  { kind: "action", action: "notebook.pasteCell" },
  { kind: "action", action: "notebook.duplicateCell" },
];

const KEYS: Record<string, string> = { X: "notebook.cutCell", C: "notebook.copyCell", V: "notebook.pasteCell" };

/** The cell copied last. The clipboard has its text, which tells whether something was copied since. */
let copied: NotebookCell | null = null;

/** Cells of other types are kept as they are, but not created. */
const copyable = (cell: NotebookCell | undefined) =>
  cell && ["code", "markdown", "raw"].includes(cell.cellType) ? cell : null;

/** The selected cell, also while the notebook runs. */
function selectedCell(): NotebookCell | null {
  const session = target()?.session;
  const cells = session?.cells() ?? [];
  return copyable(cells.find((c) => c.id === session?.selectedCell) ?? cells.find((c) => c.cellType === "code"));
}

/** Puts `cell` on the clipboard; false, with the reason shown, when the system refuses. */
async function copy(cell: NotebookCell): Promise<boolean> {
  try {
    await writeClipboardText(cell.source);
  } catch (error) {
    notifications().notify({ level: "error", title: tx("Cannot copy the cell"), body: String(error) });
    return false;
  }
  copied = cell;
  return true;
}

async function copyCell() {
  const cell = selectedCell();
  if (cell) await copy(cell);
}

/** Copies cell output text and confirms or reports a clipboard failure. */
export async function copyOutputValue(text: string): Promise<boolean> {
  try {
    await writeClipboardText(text);
  } catch (error) {
    notifications().notify({ level: "error", title: tx("Cannot copy the output"), body: String(error) });
    return false;
  }
  notifications().notify({ level: "info", key: "notebook.copyOutput", title: tx("Copied to the clipboard") });
  return true;
}

function selectedOutputText(kind: "normal" | "error"): string | null {
  return cellOutputText(selectedCell()?.outputs ?? [], kind);
}

async function copySelectedOutput(kind: "normal" | "error") {
  const text = selectedOutputText(kind);
  if (text !== null) await copyOutputValue(text);
}

/** Context menu item for the right-clicked output block, if it has copyable text. */
export function outputContextMenuFor(targetElement: HTMLElement, outputs: readonly unknown[]): MenuItem[] | null {
  const block = targetElement.closest<HTMLElement>("[data-output-index]");
  if (!block) return null;
  const index = Number(block.dataset.outputIndex);
  if (!Number.isInteger(index) || index < 0 || index >= outputs.length) return null;
  const output = outputs[index];
  const text = outputCopyText(output);
  if (text === null) return null;
  return [
    {
      id: "copy-output",
      label: isErrorOutput(output) ? "Copy Error Output" : "Copy Output",
      icon: "copy",
      run: () => void copyOutputValue(text),
    },
  ];
}

async function cutCell() {
  const found = cellAt(target());
  // Copied before waiting for the edits under way: a browser allows it only right after the key press.
  if (!found || !copyable(found.cell) || !(await copy(found.cell))) return;
  const { session, view, cell } = found;
  await session.settled();
  const now = cellAt(found, cell.id)?.cell;
  // Not the text typed since: it is not on the clipboard.
  if (session.getState().pending || now?.source !== cell.source) return;
  // Its type may have changed with the edits under way.
  copied = now;
  const at = session.cells().findIndex((c) => c.id === cell.id);
  session.edit({ type: "deleteCell", cell: cell.id });
  await session.settled();
  if (!session.getState().pending) session.selectAt(at, view);
}

/** What Paste Cell adds: the copied cell, or a code cell with text copied since from elsewhere. */
async function clipboardCell(): Promise<NotebookCell | null> {
  const text = await readClipboardPlainText().catch(() => null);
  if (copied && (text === null || editorLines(text) === editorLines(copied.source))) return copied;
  if (!text) return null;
  return {
    id: "",
    cellType: "code",
    source: editorLines(text),
    metadata: {},
    outputs: [],
    executionCount: null,
    attachments: {},
  };
}

/** Adds `cell` below the cell `after`, or to a notebook without cells, and selects it. */
async function insert(focused: Focused, after: string | null, cell: NotebookCell) {
  const { session, view } = focused;
  const known = new Set(session.cells().map((c) => c.id));
  session.edit({ type: "pasteCell", after, copy: cell });
  await session.settled();
  const cells = session.cells();
  const added = cells[cells.findIndex((c) => c.id === after) + 1];
  if (added && !known.has(added.id)) session.reveal(added.id, undefined, "auto", { view, target: "cell" });
}

/** The cut under way. */
let cutting: { session: NotebookSession; done: Promise<void> } | null = null;

function startCut(): Promise<void> {
  const session = target()?.session;
  if (!session) return Promise.resolve();
  const cut = { session, done: cutCell() };
  cutting = cut;
  return cut.done.finally(() => {
    if (cutting === cut) cutting = null;
  });
}

async function pasteCell() {
  const focused = target();
  // ⌘V right after ⌘X goes where the cut leaves the selection.
  if (focused && cutting?.session === focused.session) await cutting.done;
  const notebook = editable(focused);
  if (!notebook) return;
  const after = cellAt(notebook)?.cell.id ?? notebook.cells.at(-1)?.id ?? null;
  const cell = await clipboardCell();
  await notebook.session.settled();
  const now = editable(notebook);
  if (!cell || !now || notebook.session.getState().pending) return;
  if (after === null || now.cells.some((c) => c.id === after)) await insert(notebook, after, cell);
}

async function duplicateCell() {
  const found = await settledCell();
  if (found && copyable(found.cell)) await insert(found, found.cell.id, found.cell);
}

/** Runs the command of ⌘C, ⌘X or ⌘V pressed on a cell that is selected, not edited. */
export function cellClipboardKey(event: KeyboardEvent<HTMLElement>): boolean {
  if (event.target !== event.currentTarget || event.defaultPrevented || event.nativeEvent.isComposing) return false;
  const action = KEYS[letterOf(event) ?? ""];
  if (!action || !hasPrimaryModifier(event) || event.altKey || event.shiftKey) return false;
  if (action === "notebook.copyCell" && hasSelectedText(event.currentTarget)) return false;
  event.preventDefault();
  // A key held down would cut one cell after another.
  if (!event.repeat) void executeAction(action);
  return true;
}

/** Whether text of the cell's output or rendered Markdown is selected: Copy takes it as text. */
function hasSelectedText(section: HTMLElement): boolean {
  const selection = section.ownerDocument.getSelection();
  const node = selection?.anchorNode;
  if (!node || !selection.toString() || !section.contains(node)) return false;
  // The cell's editor keeps its selection when the cell itself is selected.
  return !(node instanceof Element ? node : node.parentElement)?.closest(".cm-editor");
}

export function registerCellClipboardActions(): () => void {
  const shared = {
    category: "Edit",
    when: "projectOpen",
    keyWhen: "notebookFocus",
    keywords: ["jupyter", "notebook"],
  };
  const canChange = () => !!copyable(cellAt(target())?.cell);
  return registerActions([
    { ...shared, id: "notebook.cutCell", title: "Cut Cell", enabled: canChange, run: startCut },
    { ...shared, id: "notebook.copyCell", title: "Copy Cell", enabled: () => !!selectedCell(), run: copyCell },
    {
      ...shared,
      id: "notebook.copyOutput",
      title: "Copy Output",
      icon: "copy",
      enabled: () => selectedOutputText("normal") !== null,
      run: () => copySelectedOutput("normal"),
    },
    {
      ...shared,
      id: "notebook.copyErrorOutput",
      title: "Copy Error Output",
      icon: "copy",
      enabled: () => selectedOutputText("error") !== null,
      run: () => copySelectedOutput("error"),
    },
    {
      ...shared,
      id: "notebook.pasteCell",
      title: "Paste Cell Below",
      enabled: () => !!editable(target()),
      run: pasteCell,
    },
    {
      ...shared,
      id: "notebook.duplicateCell",
      title: "Duplicate Cell Below",
      enabled: canChange,
      run: duplicateCell,
    },
  ]);
}
