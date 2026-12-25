/** The Agents task list holding focus, so its shortcuts act on the selected tasks. */
import { setContext } from "@/platform/context";

let selection: (() => string[]) | null = null;
let lastSelection: string[] = [];
const listeners = new Set<() => void>();

export function setFocusedTaskList(get: (() => string[]) | null) {
  if (!get && selection) lastSelection = selection();
  selection = get;
  if (selection) lastSelection = selection();
  setContext("agentTaskListFocus", !!get);
  listeners.forEach((fn) => fn());
}

export function notifyTaskListSelectionChanged() {
  if (selection) {
    lastSelection = selection();
    listeners.forEach((fn) => fn());
  }
}

export function onTaskListSelectionChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const focusedTaskListSelection = (): string[] => selection?.() ?? [];

/** Selection from the focused task list, or its last selection when a popup (e.g. Find Action) took focus. */
export const lastFocusedTaskListSelection = (): string[] => (selection ? selection() : lastSelection);
