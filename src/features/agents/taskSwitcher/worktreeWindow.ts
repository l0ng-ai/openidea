/**
 * Opening a task's worktree as a project window (`agents.openTaskInWorktreeWindow`, D1):
 * the window's project is the worktree root, and a task-bound launch makes it show the
 * task's conversation. Only worktree-isolated tasks have a root of their own to open.
 */
import type { AgentTask } from "@/bindings";
import { tx } from "@/platform/i18n";
import { notifications } from "@/workbench/contributions";

/** The task's worktree root, when opening it as a window makes sense. */
export const worktreeRootOf = (task: AgentTask): string | null =>
  task.isolation === "worktree" && task.cwd ? task.cwd : null;

/** Opens (or focuses) a project window on the task's worktree, bound to its conversation. */
export async function openTaskInWorktreeWindow(task: AgentTask): Promise<void> {
  const root = worktreeRootOf(task);
  if (!root) return;
  try {
    const { openProjectInWindow } = await import("@/features/app/windows");
    await openProjectInWindow(root, true, [], task.id);
  } catch (e) {
    notifications().notify({
      level: "error",
      title: tx("Could not open the worktree window"),
      body: e instanceof Error ? e.message : String(e),
    });
  }
}
