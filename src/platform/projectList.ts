import type { OpenProject, RecentProject } from "./ipc";
import { remoteLocation } from "./remote";

/** Open projects can outlive the recent history. Keep their metadata when it is available. */
export function groupProjects(recent: readonly RecentProject[], windows: readonly OpenProject[]) {
  const remaining = new Map(recent.map((p) => [p.path, p]));
  const open = new Map<string, RecentProject>();
  for (const p of windows) {
    const path = p.remote ? remoteLocation(p.remote, p.root) : p.root;
    if (open.has(path)) continue;
    open.set(path, remaining.get(path) ?? { path, name: p.name, openedAtMs: null, branch: null });
    remaining.delete(path);
  }
  return { open: [...open.values()], recent: [...remaining.values()] };
}
