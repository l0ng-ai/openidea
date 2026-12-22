import { projectLocation, remoteLocation, useRemote } from "./remote";

/** Installation reminders are a local choice, independent of whether the project uses Air. */
export function airPromptKey(root: string): string {
  const target = useRemote.getState().session?.target;
  return `openidea.run.skipAirInstall:${target ? remoteLocation(target, root) : projectLocation(root)}`;
}

export function airPromptEnabled(key: string): boolean {
  try {
    return localStorage.getItem(key) !== "1";
  } catch {
    return true;
  }
}

export function setAirPromptEnabled(key: string, enabled: boolean) {
  if (enabled) localStorage.removeItem(key);
  else localStorage.setItem(key, "1");
}
