/**
 * The remote tree cache (#8677): the Project view of a remote window as it was last shown, kept
 * on this desktop. Reopening the project draws it while the connection starts, then the live
 * tree replaces it in place. File names only; the desktop commands keep the files.
 */
import { create } from "zustand";
import { commands, type FileEntry, type RemoteTreeCache, type RemoteTreeEntry } from "@/bindings";
import { call, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { parseRemoteLocation, remoteLocation, useRemote } from "@/platform/remote";
import { isSameOrInside } from "./paths";
import { openFile } from "./operations";
import { showCachedListings, useProjectTree } from "./store";

/** Folders kept at most, like the persisted expansion (the command enforces it too). */
export const MAX_CACHED_FOLDERS = 3000;
const PERSIST_DELAY_MS = 2000;

interface OpeningCache {
  /** The remote location being opened, while its cache is read or shown. */
  location: string | null;
  cache: RemoteTreeCache | null;
  /** A file opened from the preview, opened for real once the project is. */
  queuedOpen: string | null;
}

export const useOpeningCache = create<OpeningCache>(() => ({ location: null, cache: null, queuedOpen: null }));

export function queueOpen(path: string) {
  useOpeningCache.setState({ queuedOpen: path });
}

function toEntry(e: RemoteTreeEntry): FileEntry {
  return {
    name: e.name,
    path: e.path,
    kind: e.kind,
    size: e.size ?? 0,
    mtimeMs: e.mtimeMs,
    ignored: e.ignored,
    excluded: e.excluded,
    hidden: e.hidden,
    targetKind: e.targetKind ?? null,
  };
}

function fromEntry(e: FileEntry): RemoteTreeEntry {
  return {
    name: e.name,
    path: e.path,
    kind: e.kind,
    size: e.size,
    mtimeMs: e.mtimeMs ?? null,
    ignored: e.ignored,
    excluded: e.excluded,
    hidden: e.hidden,
    targetKind: e.targetKind ?? null,
  };
}

export function cachedListings(cache: RemoteTreeCache): Map<string, FileEntry[]> {
  return new Map(cache.listings.map((l) => [l.path, l.entries.map(toEntry)]));
}

/**
 * What to save for `root`: the root's folders only (not attached or contributed roots, not
 * archives), the root and expanded folders first so the cap keeps what the user sees.
 */
export function snapshot(
  location: string,
  root: string,
  listings: ReadonlyMap<string, readonly FileEntry[]>,
  expanded: ReadonlySet<string>,
  now = Date.now(),
): RemoteTreeCache {
  const keep = (p: string) => listings.has(p) && isSameOrInside(p, root) && !p.includes("!");
  const order = new Set<string>();
  if (keep(root)) order.add(root);
  for (const key of expanded) if (keep(key)) order.add(key);
  for (const path of listings.keys()) if (keep(path)) order.add(path);
  const paths = [...order].slice(0, MAX_CACHED_FOLDERS);
  return {
    version: 1,
    location,
    root,
    savedAtMs: now,
    expanded: [...expanded].filter((k) => isSameOrInside(k, root)).slice(0, MAX_CACHED_FOLDERS),
    listings: paths.map((path) => ({ path, entries: listings.get(path)!.map(fromEntry) })),
  };
}

/** The location this window's remote project is saved under (the Recent Projects key). */
function sessionLocation(): string | null {
  const session = useRemote.getState().session;
  return session ? remoteLocation(session.target, session.root) : null;
}

export function startRemoteTreeCache(): () => void {
  if (!isTauri()) return () => {};
  let persistTimer: ReturnType<typeof setTimeout> | undefined;

  const persistNow = () => {
    clearTimeout(persistTimer);
    persistTimer = undefined;
    const location = sessionLocation();
    const { root, listings, expanded, cached } = useProjectTree.getState();
    if (!location || cached || !root || root !== useRemote.getState().session?.root || listings.size === 0) return;
    void call(commands.remoteTreeCacheWrite(snapshot(location, root, listings, expanded))).catch(() => {});
  };
  const persistSoon = () => {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persistNow, PERSIST_DELAY_MS);
  };

  // Read the cache of the remote location this window starts opening.
  const unsubOpening = useProject.subscribe((s, prev) => {
    if (s.openingPath === prev.openingPath) return;
    const location = s.openingPath;
    if (!location || !parseRemoteLocation(location)) {
      // The attach below consumed it, or the opening ended without a project (failed, cancelled).
      if (!s.project) useOpeningCache.setState({ location: null, cache: null, queuedOpen: null });
      return;
    }
    useOpeningCache.setState({ location, cache: null, queuedOpen: null });
    void call(commands.remoteTreeCacheRead(location))
      .catch(() => null)
      .then((cache) => {
        if (cache && useOpeningCache.getState().location === location) useOpeningCache.setState({ cache });
      });
  });

  // The remote project attached: show the cache in the Project view while it is read again.
  // Runs after the Project view's own subscription has set the new root.
  const unsubAttach = useProject.subscribe((s, prev) => {
    if (s.project === prev.project || s.project?.root === prev.project?.root) return;
    const { cache, queuedOpen } = useOpeningCache.getState();
    useOpeningCache.setState({ location: null, cache: null, queuedOpen: null });
    const session = useRemote.getState().session;
    if (!s.project || !session || s.project.root !== session.root) return;
    if (queuedOpen) void openFile(queuedOpen);
    if (!cache || cache.root !== session.root) return;
    void showCachedListings(cache.root, cachedListings(cache), new Set(cache.expanded), cache.savedAtMs ?? 0).then(
      persistNow,
    );
  });

  // Save again as the user expands folders and files come and go.
  const unsubTree = useProjectTree.subscribe((s, prev) => {
    if (s.cached) return;
    if (s.listings !== prev.listings || s.expanded !== prev.expanded || (prev.cached && !s.cached)) persistSoon();
  });

  const onHide = () => {
    if (persistTimer !== undefined) persistNow();
  };
  window.addEventListener("pagehide", onHide);

  return () => {
    window.removeEventListener("pagehide", onHide);
    if (persistTimer !== undefined) persistNow();
    unsubOpening();
    unsubAttach();
    unsubTree();
  };
}
