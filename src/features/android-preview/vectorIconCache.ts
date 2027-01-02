import { onEditorEvent } from "@/editor/api";
import { call, commands, isTauri, type ParsedImageVector } from "@/platform/ipc";
import type { FileIconThumbnailProvider } from "@/workbench/contributions";
import { isAndroidDrawableXmlPath, isKotlinSourcePath } from "./paths";

const MAX_CACHE_ENTRIES = 512;
const MAX_IN_FLIGHT = 4;

interface CacheEntry {
  mtimeKey: string;
  icons: ParsedImageVector[];
  thumbDataUri: string | null;
}

const cache = new Map<string, CacheEntry>();
const listeners = new Map<string, Set<() => void>>();
const queue: Array<() => void> = [];
let inFlight = 0;
let saveListenerRegistered = false;

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

function toDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function notify(norm: string): void {
  const set = listeners.get(norm);
  if (!set) return;
  for (const fn of set) fn();
}

function drainQueue(): void {
  while (inFlight < MAX_IN_FLIGHT && queue.length > 0) {
    const task = queue.shift();
    if (task) task();
  }
}

function ensureSaveListener(): void {
  if (saveListenerRegistered) return;
  saveListenerRegistered = true;
  onEditorEvent((ev) => {
    if (ev.type === "docSaved" && ev.path) {
      const norm = normalizePath(ev.path);
      if (cache.delete(norm)) {
        notify(norm);
      }
    }
  });
}

function isVectorCandidatePath(path: string): boolean {
  return isKotlinSourcePath(path) || isAndroidDrawableXmlPath(path);
}

/**
 * Fetches parsed `ImageVector` / `<vector>` SVG previews for `path` (cached by `path` + `mtimeMs`).
 */
export function fetchVectorIcons(path: string, mtimeMs?: number): Promise<ParsedImageVector[]> {
  if (!isTauri() || !path || !isVectorCandidatePath(path)) {
    return Promise.resolve([]);
  }
  ensureSaveListener();
  const norm = normalizePath(path);
  const mtimeKey = mtimeMs !== undefined ? String(mtimeMs) : "0";
  const hit = cache.get(norm);
  if (hit && hit.mtimeKey === mtimeKey) {
    return Promise.resolve(hit.icons);
  }

  return new Promise((resolve) => {
    const run = () => {
      inFlight += 1;
      call(commands.androidPreviewImageVectors(path))
        .then((icons) => {
          const thumbDataUri = icons.length > 0 ? toDataUri(icons[0]!.svg) : null;
          if (cache.size >= MAX_CACHE_ENTRIES) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
          }
          cache.set(norm, { mtimeKey, icons, thumbDataUri });
          notify(norm);
          resolve(icons);
        })
        .catch(() => {
          cache.set(norm, { mtimeKey, icons: [], thumbDataUri: null });
          resolve([]);
        })
        .finally(() => {
          inFlight -= 1;
          drainQueue();
        });
    };
    queue.push(run);
    drainQueue();
  });
}

export function invalidateVectorIcons(path: string): void {
  const norm = normalizePath(path);
  if (cache.delete(norm)) {
    notify(norm);
  }
}

/**
 * Project Tree file-icon thumbnail provider for Kotlin `ImageVector` and Android `<vector>` XML files.
 */
export const vectorFileIconThumbnailProvider: FileIconThumbnailProvider = {
  id: "android.preview.vectorThumbnails",
  matches: (path) => isTauri() && isVectorCandidatePath(path),
  get: (path, mtimeMs) => {
    if (!path || !isTauri() || !isVectorCandidatePath(path)) return null;
    const hit = cache.get(normalizePath(path));
    const mtimeKey = mtimeMs !== undefined ? String(mtimeMs) : "0";
    return hit && hit.mtimeKey === mtimeKey ? hit.thumbDataUri : null;
  },
  subscribe: (path, mtimeMs, onChange) => {
    if (!path || !isTauri() || !isVectorCandidatePath(path)) return () => {};
    ensureSaveListener();
    const norm = normalizePath(path);
    const mtimeKey = mtimeMs !== undefined ? String(mtimeMs) : "0";
    let set = listeners.get(norm);
    if (!set) {
      set = new Set();
      listeners.set(norm, set);
    }
    set.add(onChange);

    const hit = cache.get(norm);
    if (!hit || hit.mtimeKey !== mtimeKey) {
      void fetchVectorIcons(path, mtimeMs);
    }

    return () => {
      const s = listeners.get(norm);
      if (s) {
        s.delete(onChange);
        if (s.size === 0) listeners.delete(norm);
      }
    };
  },
};
