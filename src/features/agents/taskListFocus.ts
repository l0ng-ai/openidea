/** The Agents task list holding focus, so its shortcuts act on the selected tasks. */
import { setContext } from "@/platform/context";

let selection: (() => string[]) | null = null;
const listeners = new Set<() => void>();

export function setFocusedTaskList(get: (() => string[]) | null) {
  selection = get;
  setContext("agentTaskListFocus", !!get);
  listeners.forEach((fn) => fn());
}

export function notifyTaskListSelectionChanged() {
  if (selection) listeners.forEach((fn) => fn());
}

export function onTaskListSelectionChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const focusedTaskListSelection = (): string[] => selection?.() ?? [];
