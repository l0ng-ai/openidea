/**
 * The Task Switcher's open state and task collection (D1): every agent task across the
 * open project windows, this window's tasks first. `agentAllTasks` (all projects) arrives
 * with the shared-store backend; until then the switcher lists this window's tasks only.
 */
import { create } from "zustand";
import type { AgentTask } from "@/bindings";
import { call, commands, isTauri } from "@/platform/ipc";

export const useTaskSwitcher = create<{ open: boolean }>(() => ({
  open: false,
}));

export const showTaskSwitcher = () => useTaskSwitcher.setState({ open: true });
export const closeTaskSwitcher = () => useTaskSwitcher.setState({ open: false });

/** `agentAllTasks` when the backend has it, else an empty list (the backend is still landing). */
export async function allAgentTasks(): Promise<AgentTask[]> {
  const allTasks = (commands as { agentAllTasks?: () => Promise<unknown> }).agentAllTasks;
  if (typeof allTasks !== "function" || !isTauri()) return [];
  try {
    return (await call(allTasks() as never)) as AgentTask[];
  } catch {
    return [];
  }
}
