/**
 * Jumping to an agent task from wherever it is (the switcher overlay and the Agents tool
 * window share this): its conversation opens as a tab here, its window comes forward, or
 * its worktree opens as a window bound to the task. One implementation, two callers.
 */
import { executeAction } from "@/platform/actions";
import { call, commands, isTauri } from "@/platform/ipc";
import { isWebMode } from "@/platform/webBridge";
import { useWindowGroup } from "@/platform/windowGroups";
import type { SwitcherTask } from "./taskSwitcherModel";

/** Raises the window-group tab or project window whose label `label` names. */
export async function focusProjectWindow(label: string): Promise<void> {
  const tab = useWindowGroup.getState().tabs.find((t) => t.label === label && t.root);
  // A grouped window is brought forward by selecting its tab; the label is not
  // necessarily an OS window label, so `Window.getByLabel` only runs without one.
  if (tab) {
    await call(commands.windowGroupSelect(tab.label));
    return;
  }
  const { Window } = await import("@tauri-apps/api/window");
  const window = await Window.getByLabel(label);
  if (!window) return;
  await window.unminimize();
  await window.show();
  await window.setFocus();
}

/** Goes to `row`'s task: opens it here, focuses its window, or opens its worktree as one. */
export function jumpToTask(row: SwitcherTask): void {
  if (row.local) {
    void executeAction("agents.openTask", row.task.id);
    return;
  }
  // Another window's task: focus that window, or offer opening the worktree as one.
  const target = row.windowLabel;
  if (target && isTauri() && !isWebMode()) {
    void focusProjectWindow(target).catch(console.warn);
    return;
  }
  if (row.task.isolation === "worktree" && !isWebMode()) {
    void executeAction("agents.openTaskInWorktreeWindow", row.task.id);
  }
  // Web mode: a task of another session has no window to raise; the row shows the hint.
}
