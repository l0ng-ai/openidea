/** Local tasks whose edited files the user is done with: the composer hides them until the next turn. */
import { create } from "zustand";
import type { AgentEntry } from "@/bindings";
import { load, save } from "./storePersistence";

const KEY = "openidea.agents.hiddenEdits.v1";

/** Task id → how many messages the conversation held when its edits were hidden. */
const useHiddenEdits = create<{ turns: Record<string, number> }>(() => {
  const saved = load<Record<string, number>>(KEY, {});
  return { turns: typeof saved === "object" && !Array.isArray(saved) ? saved : {} };
});

const messages = (entries: readonly AgentEntry[]) => entries.reduce((n, e) => (e.type === "user" ? n + 1 : n), 0);

/** Whether the task's edits are hidden; until its conversation is loaded, they are when they were left hidden. */
export function useEditsHidden(taskId: string, entries: readonly AgentEntry[] | null): boolean {
  const hiddenAt = useHiddenEdits((s) => s.turns[taskId]);
  return hiddenAt !== undefined && (entries === null || messages(entries) === hiddenAt);
}

export function hideEdits(taskId: string, entries: readonly AgentEntry[]) {
  const turns = { ...useHiddenEdits.getState().turns, [taskId]: messages(entries) };
  useHiddenEdits.setState({ turns });
  save(KEY, turns);
}

/** Forgets a deleted task. */
export function forgetHiddenEdits(taskId: string) {
  const { [taskId]: hidden, ...turns } = useHiddenEdits.getState().turns;
  if (hidden === undefined) return;
  useHiddenEdits.setState({ turns });
  save(KEY, turns);
}
