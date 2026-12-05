/**
 * Pure logic of the Task Switcher overlay: which tasks it lists, in what order, and which
 * row the keyboard selects. No React here; `TaskSwitcher.tsx` renders what these produce.
 */
import type { AgentTask } from "@/bindings";
import { isInterrupted, isWaitingForNetwork } from "../model";

/** A task the switcher lists, decorated with where it lives. */
export interface SwitcherTask {
  task: AgentTask;
  /** This window's agent store knows the task (its conversation can open as a tab here). */
  local: boolean;
  /** Another project's task (a different project root than this window's). */
  remote: boolean;
  /** The worktree root is open as a project window (its label, when known). */
  windowLabel: string | null;
  /** The unread mark is on this window's store; remote tasks carry their own `unread` flag. */
  unread: boolean;
}

/** Attention order: what waits for the user first, then what runs, then what starts, then the rest. */
export function attentionRank(task: AgentTask): number {
  if (task.status === "needsInput") return 0;
  if (isWaitingForNetwork(task) || isInterrupted(task)) return 0;
  if (task.status === "failed" || task.status === "limited") return 0;
  if (task.status === "running") return 1;
  if (task.status === "starting") return 2;
  return 3;
}

export const compareSwitcherTasks = (a: SwitcherTask, b: SwitcherTask): number =>
  attentionRank(a.task) - attentionRank(b.task) ||
  Number(b.unread) - Number(a.unread) ||
  (b.task.updatedMs ?? b.task.createdMs ?? 0) - (a.task.updatedMs ?? a.task.createdMs ?? 0);

/** Whether `task` matches the filter: its title, branch, provider or status word. */
function matches(task: AgentTask, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return [task.title, task.branch ?? "", task.provider, task.status].some((field) => field.toLowerCase().includes(q));
}

/** Filters and orders the switcher's rows; archived tasks stay out of the switcher. */
export function switcherRows(tasks: readonly SwitcherTask[], query: string, limit = 50): SwitcherTask[] {
  return tasks
    .filter((t) => t.task.status !== "archived" && matches(t.task, query.trim()))
    .sort(compareSwitcherTasks)
    .slice(0, limit);
}

/**
 * The next selection after moving from `index` in `direction` over `count` rows, wrapping.
 * `-1` (nothing selected) moves to the first (or last) row.
 */
export function moveSelection(index: number, count: number, direction: -1 | 1): number {
  if (count <= 0) return -1;
  if (index < 0) return direction > 0 ? 0 : count - 1;
  return (index + direction + count) % count;
}

/** Dedupes tasks by id; the first occurrence (the local one) wins. */
export function dedupeTasks(tasks: readonly AgentTask[]): AgentTask[] {
  const seen = new Set<string>();
  return tasks.filter((task) => {
    if (seen.has(task.id)) return false;
    seen.add(task.id);
    return true;
  });
}
