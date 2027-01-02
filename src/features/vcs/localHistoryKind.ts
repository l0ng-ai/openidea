/** Local History tab input; kept apart from `LocalHistory` so opening one does not load it. */
import { editorService, type EditorInput } from "@/workbench/contributions";
import { activeSelection, type SelectionHistoryData } from "./selectionHistoryKind";

export const LOCAL_HISTORY_KIND = "localHistory";
export const LOCAL_SELECTION_HISTORY_KIND = "localSelectionHistory";

export function localHistoryInput(path: string): EditorInput {
  return { kind: LOCAL_HISTORY_KIND, key: `localHistory:${path}`, path, data: { path } };
}

export function openLocalHistory(path: string) {
  void editorService().openInput(localHistoryInput(path), { focus: true });
}

export function localSelectionHistoryInput(data: SelectionHistoryData): EditorInput {
  const [from, to] = data.lines;
  return {
    kind: LOCAL_SELECTION_HISTORY_KIND,
    key: `localSelectionHistory:${data.path}:${from}-${to}`,
    path: data.path,
    data,
  };
}

/** Local History › Show History for Selection: the active editor's selected lines. */
export function showLocalSelectionHistory() {
  const data = activeSelection();
  if (data) void editorService().openInput(localSelectionHistoryInput(data), { focus: true });
}
