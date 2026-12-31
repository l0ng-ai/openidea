import { useProject } from "./project";

/** System Settings › Block background network requests (`general.blockBackgroundRequests`). */
export function backgroundRequestsBlocked(settings = useProject.getState().settings): boolean {
  return settings?.general?.blockBackgroundRequests === true;
}

/** Calls `listener` when the setting is switched. */
export function onBackgroundRequestsChange(listener: () => void): () => void {
  return useProject.subscribe((s, prev) => {
    if (backgroundRequestsBlocked(s.settings) !== backgroundRequestsBlocked(prev.settings)) listener();
  });
}
