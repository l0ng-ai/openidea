/** History for Selection tab input; kept apart from `SelectionHistory` so opening one does not load it. */
import { activeEditor, focusedCellEditor } from "@/editor/api";
import { isVirtualUri } from "@/platform/virtualDocs";
import { editorService, notifications, type EditorInput } from "@/workbench/contributions";

export const SELECTION_HISTORY_KIND = "selectionHistory";

export interface SelectionHistoryData {
  path: string;
  /** 0-based first and last selected line of `text`. */
  lines: [number, number];
  /** The editor's text when the history was asked for (unsaved edits included). */
  text: string;
}

export function selectionHistoryInput(data: SelectionHistoryData): EditorInput {
  const [from, to] = data.lines;
  return { kind: SELECTION_HISTORY_KIND, key: `selectionHistory:${data.path}:${from}-${to}`, path: data.path, data };
}

/**
 * The selected lines of a text (IDEA): the caret line without a selection, and a
 * selection ending at the start of a line leaves that line out.
 */
export function selectedLines(
  doc: { lineAt(pos: number): { number: number; from: number } },
  from: number,
  to: number,
): [number, number] {
  const first = doc.lineAt(from);
  const last = doc.lineAt(to);
  const end = to > from && last.from === to && last.number > first.number ? last.number - 1 : last.number;
  return [first.number - 1, end - 1];
}

/**
 * The active editor's path, selected lines and text (Show History for Selection), or null
 * after telling why there is none.
 */
export function activeSelection(): SelectionHistoryData | null {
  // A notebook cell has no line range in its file yet: ask for a file rather than
  // showing the last text tab's selection (the notebook's own lines are a later step).
  if (focusedCellEditor()) {
    notifications().notify({ group: "vcs", level: "info", title: "Open a file to show the history of its selection" });
    return null;
  }
  const editor = activeEditor();
  if (!editor || isVirtualUri(editor.ctx.path)) {
    notifications().notify({ group: "vcs", level: "info", title: "Open a file to show the history of its selection" });
    return null;
  }
  const { state } = editor.view;
  const { from, to } = state.selection.main;
  return { path: editor.ctx.path, lines: selectedLines(state.doc, from, to), text: state.doc.toString() };
}

/** Git › Show History for Selection: the active editor's selected lines. */
export function showSelectionHistory() {
  const data = activeSelection();
  if (data) void editorService().openInput(selectionHistoryInput(data), { focus: true });
}
