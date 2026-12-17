/**
 * Jumping to an agent task from wherever it is (the switcher overlay, the Agents tool
 * window and the status bar share this): its conversation opens as a tab here, its
 * window comes forward, its worktree opens as a window bound to the task, or this
 * window switches to the task's project. One implementation, three callers.
 */
import { executeAction } from "@/platform/actions";
import { call, commands, isTauri } from "@/platform/ipc";
import type { AgentTask } from "@/bindings";
import { confirmLeaveProject, openProject } from "@/platform/project";
import { tx } from "@/platform/i18n";
import { isWebMode } from "@/platform/webBridge";
import { useWindowGroup } from "@/platform/windowGroups";
import { notifications, toolWindowService } from "@/workbench/contributions";
import { useAgents, projectGeneration } from "../store";
import { TOOL_WINDOW } from "../model";
import { resolveAgentSettings } from "@/platform/agentSettings";
import { useProject } from "@/platform/project";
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

/** Switches this window to the task's project, then opens the task's conversation here. */
async function switchToTaskProject(row: SwitcherTask): Promise<void> {
  const root = row.task.projectRoot ?? row.task.cwd;
  if (!root) return;
  // Unsaved named-file edits get the same save/discard/cancel prompt as opening a folder.
  if (!(await confirmLeaveProject())) return;
  try {
    await openProject(root);
  } catch (e) {
    notifications().notify({
      level: "error",
      title: tx("Could not open the project"),
      body: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  toolWindowService().show(TOOL_WINDOW, true);
  // The agents store repopulates when the project switch's `agentSubscribe` lands
  // (`loaded` turns true), so the conversation follows the switch without a fixed poll
  // budget. A stale generation (another switch meanwhile) drops this silently; a load that
  // fails or never lands surfaces a retryable error: the project is already switched, so
  // clicking the task again only has to open the conversation.
  const startedGeneration = projectGeneration();
  const taskKnown = new Promise<boolean>((resolve) => {
    const check = (s: { loaded: boolean; error: string | null; tasks: Map<string, AgentTask> }) => {
      if (s.tasks.has(row.task.id)) return true;
      // A failed load is final for this attempt: without the task there is nothing to open.
      if (s.loaded && s.error) return false;
      return null;
    };
    const initial = check(useAgents.getState());
    if (initial !== null) {
      resolve(initial);
      return;
    }
    const unsubscribe = useAgents.subscribe((s, prev) => {
      // Another switch (or any project change) reset the store: this navigation is abandoned.
      if (projectGeneration() !== startedGeneration) {
        unsubscribe();
        clearTimeout(timer);
        resolve(false);
        return;
      }
      const outcome = check(s);
      if (outcome === null || outcome === check(prev)) return;
      unsubscribe();
      clearTimeout(timer);
      resolve(outcome);
    });
    const timer = setTimeout(() => {
      unsubscribe();
      resolve(false);
    }, 30000);
  });
  if (projectGeneration() !== startedGeneration) return;
  if (await taskKnown) void executeAction("agents.openTask", row.task.id);
  else
    notifications().notify({
      level: "error",
      title: tx("Could not open the task"),
      body: tx("The task's project opened, but its conversation is not available yet. Try opening it again."),
    });
}

/** Goes to `row`'s task: opens it here, focuses its window, opens its worktree as one, or switches this window's project. */
export function jumpToTask(row: SwitcherTask): void {
  if (row.local) {
    void executeAction("agents.openTask", row.task.id);
    return;
  }
  const { navigation } = resolveAgentSettings(useProject.getState().settings?.agents);
  // Another window's task: this window becomes its project, when asked to.
  if (navigation.click === "project" && row.remote) {
    void switchToTaskProject(row).catch(console.warn);
    return;
  }
  const target = row.windowLabel;
  if (target && isTauri() && !isWebMode()) {
    void focusProjectWindow(target).catch(console.warn);
    return;
  }
  if (row.task.isolation === "worktree" && !isWebMode()) {
    void executeAction("agents.openTaskInWorktreeWindow", row.task.id);
    return;
  }
  // A remote task with no window to raise belongs to another project: switching this
  // window to that project (with its leave guard) is the only way to open it.
  if (!isWebMode() && row.remote) {
    void switchToTaskProject(row).catch(console.warn);
    return;
  }
  // Tauri mode: a task of this window with no window to raise opens here.
  if (!isWebMode()) void executeAction("agents.openTask", row.task.id);
  // Web mode: a task of another session has no window to raise; the row shows the hint.
}
