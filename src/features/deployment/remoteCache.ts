/**
 * The Remote Host tree cache (#8688): each Deployment server's tree as the window last showed it, kept on
 * this desktop with the #8677 cache commands, so the window draws it while the server connects.
 * File names only. Keyed by server and by the tree's `source` (connection, root path, mappings,
 * project), so another configuration never shows a stale tree.
 */
import {
  REMOTE_TREE_CACHE_MAX_FOLDERS,
  REMOTE_TREE_CACHE_VERSION,
  type RemoteTreeCache,
  type RemoteTreeEntry,
} from "@/bindings";
import { call, commands, isTauri, type RemoteEntry } from "@/platform/ipc";
import { workflowSettings } from "@/platform/workflowSettings";
import { deploymentCachePrefix } from "@/platform/remoteHostCache";
import { SSH_TARGET_PREFIX } from "./model";
import { useDeployment, type RemoteTreeState } from "./store";

/** Folders kept at most (the command enforces it too). */
export const MAX_CACHED_FOLDERS = REMOTE_TREE_CACHE_MAX_FOLDERS;
const PERSIST_DELAY_MS = 2000;

/** FNV-1a, 64 bits (as the cache files' names): a short, stable name for a `source` key. */
function hash(text: string): string {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i));
    h = BigInt.asUintN(64, h * 0x100000001b3n);
  }
  return h.toString(16).padStart(16, "0");
}

export const cacheLocation = (server: string, source: string) => `${deploymentCachePrefix(server)}${hash(source)}`;

export function toTreeEntry(e: RemoteEntry): RemoteTreeEntry {
  return {
    name: e.name,
    path: e.path,
    kind: e.isSymlink ? "symlink" : e.isDir ? "dir" : "file",
    size: e.size,
    mtimeMs: e.mtime == null ? null : e.mtime * 1000,
    ignored: false,
    excluded: false,
    hidden: false,
    targetKind: e.isSymlink ? (e.isDir ? "dir" : "file") : null,
    permissions: e.permissions,
  };
}

export function fromTreeEntry(e: RemoteTreeEntry): RemoteEntry {
  return {
    name: e.name,
    path: e.path,
    isDir: e.kind === "dir" || (e.kind === "symlink" && e.targetKind === "dir"),
    isSymlink: e.kind === "symlink",
    size: e.size ?? 0,
    mtime: e.mtimeMs == null ? null : e.mtimeMs / 1000,
    permissions: e.permissions ?? "",
  };
}

/** The tree state a cache shows: its root, listings and expanded folders, marked cached. */
export function cachedState(
  cache: RemoteTreeCache,
): Pick<RemoteTreeState, "root" | "listings" | "expanded" | "cached"> {
  return {
    root: cache.root,
    listings: Object.fromEntries(cache.listings.map((l) => [l.path, l.entries.map(fromTreeEntry)])),
    expanded: new Set(cache.expanded),
    cached: { savedAtMs: cache.savedAtMs ?? null },
  };
}

/** What to save of `tree`: the folders reachable from its root, nearest first, up to the cap. */
export function snapshot(server: string, tree: RemoteTreeState, now = Date.now()): RemoteTreeCache | null {
  if (!tree.root || !tree.source || !tree.listings[tree.root]) return null;
  const order: string[] = [];
  const queue = [tree.root];
  const seen = new Set(queue);
  for (let next = 0; next < queue.length && order.length < MAX_CACHED_FOLDERS; next++) {
    const path = queue[next]!;
    const listing = tree.listings[path];
    if (!listing) continue;
    order.push(path);
    for (const e of listing)
      if (e.isDir && !seen.has(e.path)) {
        seen.add(e.path);
        queue.push(e.path);
      }
  }
  return {
    version: REMOTE_TREE_CACHE_VERSION,
    location: cacheLocation(server, tree.source),
    root: tree.root,
    savedAtMs: now,
    expanded: [...tree.expanded].filter((p) => tree.listings[p]).slice(0, MAX_CACHED_FOLDERS),
    listings: order.map((path) => ({ path, entries: tree.listings[path]!.map(toTreeEntry) })),
  };
}

export async function readCache(server: string, source: string): Promise<RemoteTreeCache | null> {
  if (!isTauri()) return null;
  try {
    return await call(commands.remoteTreeCacheRead(cacheLocation(server, source)));
  } catch {
    return null; // unreadable or no cache: the tree loads live
  }
}

/** Saves each server's tree again, a moment after its folders or expansion change. */
export function startRemoteHostCache(): () => void {
  if (!isTauri()) return () => {};
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const persist = (server: string, tree = useDeployment.getState().trees[server]) => {
    timers.delete(server);
    if (!tree || tree.cached || tree.error) return;
    // A server deleted meanwhile: its caches were removed, so don't write one back.
    if (!workflowSettings().deployment.servers.some((s) => s.id === server)) return;
    const cache = snapshot(server, tree);
    if (cache) void call(commands.remoteTreeCacheWrite(cache)).catch(() => {});
  };
  const unsubscribe = useDeployment.subscribe((s, prev) => {
    if (s.trees === prev.trees) return;
    // A tree dropped with a save pending (another project opened): save what it showed.
    for (const [server, timer] of [...timers])
      if (!s.trees[server]) {
        clearTimeout(timer);
        persist(server, prev.trees[server]);
      }
    for (const [server, tree] of Object.entries(s.trees)) {
      const before = prev.trees[server];
      // Direct SSH targets are not cached: only Deployment servers are.
      if (tree.cached || server.startsWith(SSH_TARGET_PREFIX)) continue;
      // Save when folders or expansion change, and once the live tree has replaced a cached one.
      const wentLive = !!before?.cached;
      if (before && !wentLive && before.listings === tree.listings && before.expanded === tree.expanded) continue;
      clearTimeout(timers.get(server));
      timers.set(
        server,
        setTimeout(() => persist(server), PERSIST_DELAY_MS),
      );
    }
  });
  const flush = () => {
    for (const [server, timer] of [...timers]) {
      clearTimeout(timer);
      persist(server);
    }
  };
  window.addEventListener("pagehide", flush);
  return () => {
    window.removeEventListener("pagehide", flush);
    flush();
    unsubscribe();
  };
}
