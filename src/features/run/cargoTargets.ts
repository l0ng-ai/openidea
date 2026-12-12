import { call, commands, isTauri, nextRequestId, type CargoTarget, type RequestId } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { isVirtualUri } from "@/platform/virtualDocs";

interface Entry {
  targets?: CargoTarget[];
  complete?: boolean;
  pending?: { id: RequestId; done: Promise<void> };
}

const entries = new Map<string, Entry>();
const watchers = new Map<string, Set<() => void>>();

function dropCargoTargets(path: string): void {
  const entry = entries.get(path);
  entries.delete(path);
  if (entry?.pending) void commands.cancelRequest(entry.pending.id).catch(() => {});
}

export function invalidateCargoTargets(): void {
  for (const path of entries.keys()) dropCargoTargets(path);
  for (const [path, listeners] of watchers) {
    if (!loadCargoTargets(path)) for (const refresh of listeners) refresh();
  }
}

export function watchCargoTargets(path: string, refresh: () => void): () => void {
  let listeners = watchers.get(path);
  if (!listeners) watchers.set(path, (listeners = new Set()));
  listeners.add(refresh);
  void loadCargoTargets(path);
  return () => {
    listeners.delete(refresh);
    if (listeners.size) return;
    watchers.delete(path);
    dropCargoTargets(path);
  };
}

export function cargoTargetsForFile(path: string): readonly CargoTarget[] | undefined {
  return entries.get(path)?.targets;
}

export function loadCargoTargets(path: string): Promise<void> | undefined {
  if (!path.endsWith(".rs") || isVirtualUri(path) || !isTauri() || !useProject.getState().project?.trusted) return;
  const existing = entries.get(path);
  if (existing?.complete || existing?.pending) return existing.pending?.done;
  const entry: Entry = { targets: existing?.targets };
  const id = nextRequestId();
  entries.set(path, entry);
  const done = Promise.resolve()
    .then(() => (entries.get(path) === entry ? call(commands.runCargoTargets(path, id)) : null))
    .then((lookup) => {
      if (!lookup) return;
      entry.targets = lookup.targets;
      entry.complete = lookup.complete;
    })
    .catch(() => {})
    .finally(() => {
      if (entries.get(path) !== entry) return;
      entry.pending = undefined;
      if (entry.targets === undefined) entries.delete(path);
      for (const refresh of watchers.get(path) ?? []) refresh();
    });
  entry.pending = { id, done };
  return done;
}
