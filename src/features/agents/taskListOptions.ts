/** Agents task list view options, persisted across sessions. */
import { create } from "zustand";

export interface TaskListOptions {
  /** With several projects in the window, tasks are listed under their project instead of their status. */
  groupByProject: boolean;
}

const KEY = "openidea.agents.taskList.v1";

function load(): TaskListOptions {
  try {
    const raw = localStorage.getItem(KEY);
    const o = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    return { groupByProject: o.groupByProject === true };
  } catch {
    return { groupByProject: false };
  }
}

export const useTaskListOptions = create<TaskListOptions>(() => load());

/** Updates the options and persists them. */
export function setTaskListOptions(patch: Partial<TaskListOptions>) {
  useTaskListOptions.setState(patch);
  try {
    localStorage.setItem(KEY, JSON.stringify(useTaskListOptions.getState()));
  } catch {
    // Storage unavailable: the options last for this session.
  }
}
