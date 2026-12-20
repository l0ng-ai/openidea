/**
 * The remote tree cache (#8677): the Project view of a remote window as it was last shown, kept
 * on this desktop. Reopening the project draws it while the connection starts, then the live
 * tree replaces it in place. File names only; the desktop commands keep the files.
 */
import { create } from "zustand";
import {
  commands,
  REMOTE_TREE_CACHE_MAX_FOLDERS,
  REMOTE_TREE_CACHE_VERSION,
  type FileEntry,
  type RemoteTreeCache,
  type RemoteTreeEntry,
} from "@/bindings";
import { call, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { parseRemoteLocation, remoteLocation, useRemote } from "@/platform/remote";
import { isSameOrInside } from "./paths";
import { openFile } from "./operations";
import { showCachedListings, useProjectTree } from "./store";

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
  // Expanded folders without a listing are left out too: nothing would show them.
  const keep = (p: string) => listings.has(p) && isSameOrInside(p, root) && !p.includes("!");
  const order = new Set<string>();
  if (keep(root)) order.add(root);
  for (const key of expanded) if (keep(key)) order.add(key);
  for (const path of listings.keys()) if (keep(path)) order.add(path);
  const paths = [...order].slice(0, REMOTE_TREE_CACHE_MAX_FOLDERS);
  return {
    version: REMOTE_TREE_CACHE_VERSION,
    location,
    root,
    savedAtMs: now,
    expanded: [...expanded].filter(keep).slice(0, REMOTE_TREE_CACHE_MAX_FOLDERS),
    listings: paths.map((path) => ({ path, entries: listings.get(path)!.map(fromEntry) })),
  };
}

/** The location this window's remote project is saved under (the Recent Projects key). */
function sessionLocation(): string | null {
  const session = useRemote.getState().session;
  return session ? remoteLocation(session.target, session.root) : null;
}

interface PendingSave {
  location: string;
  root: string;
  listings: ReadonlyMap<string, readonly FileEntry[]>;
  expanded: ReadonlySet<string>;
}

/**
 * The tree to save, or null when there is none. `treeLocation` is the remote location the tree
 * was loaded for: while the window switches to another host the tree may still be the old one,
 * even with the same root path, and must not be saved under the new location.
 */
export function currentSave(treeLocation: string | null): PendingSave | null {
  const { root, listings, expanded, cached } = useProjectTree.getState();
  if (!treeLocation || cached || !root || listings.size === 0) return null;
  if (sessionLocation() !== treeLocation || useRemote.getState().session?.root !== root) return null;
  return { location: treeLocation, root, listings, expanded };
}

/**
 * Follows which remote location the tree's listings belong to: the session's when the first
 * listing comes in after the tree was reset (a new project resets it to none).
 */
export function trackTreeLocation(): { current: () => string | null; dispose: () => void } {
  let location: string | null = null;
  const dispose = useProjectTree.subscribe((s, prev) => {
    if (s.listings.size === 0) location = null;
    else if (prev.listings.size === 0)
      location = s.root && useRemote.getState().session?.root === s.root ? sessionLocation() : null;
  });
  return { current: () => location, dispose };
}

/**
 * Debounced saves of the tree. What to save is taken when a change comes in, not when the timer
 * fires: closing the project clears the remote session and the tree first, and the last change
 * would otherwise be lost.
 */
export function remoteTreeSaver(write: (cache: RemoteTreeCache) => void, delayMs = PERSIST_DELAY_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: PendingSave | null = null;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const save = pending;
    pending = null;
    if (save) write(snapshot(save.location, save.root, save.listings, save.expanded));
  };
  return {
    /** Saves `save` after the delay, replacing a save still waiting. */
    soon(save: PendingSave | null) {
      if (!save) return;
      pending = save;
      clearTimeout(timer);
      timer = setTimeout(flush, delayMs);
    },
    /** Saves `save` now, or the save still waiting when there is none. */
    now(save: PendingSave | null = null) {
      if (save) pending = save;
      flush();
    },
  };
}

export function startRemoteTreeCache(): () => void {
  if (!isTauri()) return () => {};
  const saver = remoteTreeSaver((cache) => void call(commands.remoteTreeCacheWrite(cache)).catch(() => {}));
  // Subscribed before the saves below, so a change is saved under the location it belongs to.
  const tree = trackTreeLocation();

  // Read the cache of the remote location this window starts opening.
  const unsubOpening = useProject.subscribe((s, prev) => {
    if (s.openingPath === prev.openingPath) return;
    const location = s.openingPath;
    if (!location || !parseRemoteLocation(location)) {
      // The attach below already consumed it when the project opened; otherwise the opening failed
      // or was cancelled, and a file queued in its preview must not open in a later project.
      useOpeningCache.setState({ location: null, cache: null, queuedOpen: null });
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
    void showCachedListings(cache.root, cachedListings(cache), new Set(cache.expanded), cache.savedAtMs).then(() =>
      saver.now(currentSave(tree.current())),
    );
  });

  // Save again as the user expands folders and files come and go.
  const unsubTree = useProjectTree.subscribe((s, prev) => {
    if (s.cached) return;
    if (s.listings !== prev.listings || s.expanded !== prev.expanded || (prev.cached && !s.cached)) {
      saver.soon(currentSave(tree.current()));
    }
  });

  const onHide = () => saver.now();
  window.addEventListener("pagehide", onHide);

  return () => {
    window.removeEventListener("pagehide", onHide);
    saver.now();
    unsubOpening();
    unsubAttach();
    unsubTree();
    tree.dispose();
  };
}
