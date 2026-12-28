import { isBusy } from "../model";
import { useAgents } from "../storeState";

/**
 * Whether an agent is at work in the local checkout, its background commands included:
 * one could write a file back from the copy it read before an Undo.
 */
export function agentWorking(tasks = useAgents.getState().tasks): boolean {
  return [...tasks.values()].some(
    (t) => t.isolation === "local" && (isBusy(t.status) || (t.background?.length ?? 0) > 0),
  );
}
