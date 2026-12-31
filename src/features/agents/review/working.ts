import { isBusy } from "../model";
import { useAgents } from "../storeState";

/** Whether a local agent or one of its background commands is at work in this checkout. */
export function agentWorking(tasks = useAgents.getState().tasks): boolean {
  return [...tasks.values()].some(
    (t) => t.isolation === "local" && (isBusy(t.status) || (t.background?.length ?? 0) > 0),
  );
}
