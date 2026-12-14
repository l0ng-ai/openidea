import type { OpenProject, RecentProject } from "./ipc";
import { remoteLocation } from "./remote";

/** Comparison key for local paths: fold Windows separators and the drive-letter case. POSIX paths stay case-sensitive. */
function historyKey(path: string): string {
  if (!/^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(path)) return path;
  const folded = path.replaceAll("\\", "/");
  return /^[A-Za-z]:\//.test(folded) ? folded.charAt(0).toLowerCase() + folded.slice(1) : folded;
}

/** Open projects can outlive the recent history. Keep their metadata when it is available. */
export function groupProjects(recent: readonly RecentProject[], windows: readonly OpenProject[]) {
  const remaining = new Map<string, RecentProject>();
  for (const p of recent) {
    const key = historyKey(p.path);
    const current = remaining.get(key);
    if (!current || (p.openedAtMs ?? -Infinity) >= (current.openedAtMs ?? -Infinity)) {
      remaining.set(key, p);
    }
  }
  const open = new Map<string, RecentProject>();
  for (const p of windows) {
    const path = p.remote ? remoteLocation(p.remote, p.root) : p.root;
    const key = historyKey(path);
    if (open.has(key)) continue;
    open.set(key, remaining.get(key) ?? { path, name: p.name, openedAtMs: null, branch: null });
    remaining.delete(key);
  }
  return { open: [...open.values()], recent: [...remaining.values()] };
}
