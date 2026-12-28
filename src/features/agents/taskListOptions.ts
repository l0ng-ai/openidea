/** Agents task list view options, persisted across sessions. */
import { create } from "zustand";

export type TaskSortBy = "created" | "updated";

export interface TaskListOptions {
  /** With several projects in the window, tasks are listed under their project instead of their status. */
  groupByProject: boolean;
  /** Order of active tasks within each group: creation time (default, stable across turns) or last update. */
  sortBy: TaskSortBy;
}

const KEY = "openidea.agents.taskList.v1";

export function loadTaskListOptions(): TaskListOptions {
  try {
    const raw = localStorage.getItem(KEY);
    const o = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    return {
      groupByProject: o.groupByProject === true,
      sortBy: o.sortBy === "updated" ? "updated" : "created",
    };
  } catch {
    return { groupByProject: false, sortBy: "created" };
  }
}

export const useTaskListOptions = create<TaskListOptions>(() => loadTaskListOptions());

/** Updates the options and persists them. */
export function setTaskListOptions(patch: Partial<TaskListOptions>) {
  useTaskListOptions.setState(patch);
  try {
    localStorage.setItem(KEY, JSON.stringify(useTaskListOptions.getState()));
  } catch {
    // Storage unavailable: the options last for this session.
  }
}
