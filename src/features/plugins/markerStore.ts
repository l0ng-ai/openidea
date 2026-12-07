/** Gutter markers of document indexers for the files open in editors: bounded IPC, no file reads. */
import { create } from "zustand";
import { call, commands, isTauri, type FileMarkers } from "@/platform/ipc";
import { navigationEpoch, onNavigationProvidersChanged } from "@/editor/api";

export const usePluginMarkers = create<{ entries: ReadonlyMap<string, FileMarkers> }>(() => ({
  entries: new Map(),
}));
const visible = new Map<string, number>();
let timer: ReturnType<typeof setTimeout> | undefined;
let running = false;
let session = 0;
let again = false;
let off: (() => void) | undefined;
/** Paths whose markers are kept, mapped through edits, until their reindex settles. */
const stale = new Set<string>();
function schedule() {
  again = true;
  if (!timer && !running)
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, 200);
}
async function refresh() {
  if (!isTauri() || running) return;
  running = true;
  again = false;
  const epoch = navigationEpoch();
  const current = session;
  const paths = [...visible.keys()];
  const entries = new Map<string, FileMarkers>();
  try {
    for (let i = 0; i < paths.length; i += 64) {
      const results = await call(commands.pluginNavigationMarkers(paths.slice(i, i + 64)));
      if (epoch !== navigationEpoch() || current !== session) return;
      for (const result of results) {
        if (!visible.has(result.path)) continue;
        stale.delete(result.path);
        const previous = entries.get(result.path);
        entries.set(
          result.path,
          previous ? { ...previous, markers: [...previous.markers, ...result.markers] } : result,
        );
      }
    }
    // A changed file has no markers until it is indexed again: keep showing the ones it had,
    // so the icon area doesn't collapse and shift the code after every edit (#7422).
    const shown = usePluginMarkers.getState().entries;
    for (const path of stale) {
      const kept = shown.get(path);
      if (kept && visible.has(path) && !entries.has(path)) entries.set(path, kept);
    }
    if (epoch === navigationEpoch() && current === session) usePluginMarkers.setState({ entries });
  } catch {
    // Plugin navigation may be unavailable during project close or reload.
    if (epoch === navigationEpoch() && current === session) usePluginMarkers.setState({ entries: new Map() });
  } finally {
    running = false;
    if (again) schedule();
  }
}
export function watchPluginMarkers(path: string): () => void {
  if (!path || !isTauri()) return () => {};
  if (!visible.size)
    off = onNavigationProvidersChanged(() => {
      schedule();
    });
  visible.set(path, (visible.get(path) ?? 0) + 1);
  schedule();
  return () => {
    const n = (visible.get(path) ?? 1) - 1;
    if (n) visible.set(path, n);
    else visible.delete(path);
    if (!visible.size) {
      session++;
      off?.();
      off = undefined;
      clearTimeout(timer);
      timer = undefined;
      again = false;
      stale.clear();
      usePluginMarkers.setState({ entries: new Map() });
    }
  };
}
/**
 * Changed `paths` are being indexed again: their markers, and markers targeting them, stay until
 * the next results replace them or {@link settlePluginMarkers} drops them. No `paths`: the
 * providers changed, so every marker goes now.
 */
export function invalidatePluginMarkers(paths?: readonly string[]) {
  const entries = usePluginMarkers.getState().entries;
  if (!paths) {
    stale.clear();
    if (entries.size) usePluginMarkers.setState({ entries: new Map() });
    return;
  }
  for (const [path, entry] of entries) {
    if (paths.includes(path) || entry.markers.some((m) => m.targets.some((t) => paths.includes(t.path))))
      stale.add(path);
  }
}

/** The reindex of `paths` finished (or failed): the next results say which of their markers remain. */
export function settlePluginMarkers(paths: readonly string[]) {
  const entries = usePluginMarkers.getState().entries;
  for (const path of [...stale]) {
    const entry = entries.get(path);
    if (paths.includes(path) || !entry || entry.markers.some((m) => m.targets.some((t) => paths.includes(t.path))))
      stale.delete(path);
  }
}
