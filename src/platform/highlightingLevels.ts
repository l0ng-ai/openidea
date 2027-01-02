/** Personal file overrides, independent of the editor session's bounded history of closed tabs. */
export type HighlightingLevel = "inspections" | "syntax" | "none";
type Override = Exclude<HighlightingLevel, "inspections">;

const PREFIX = "openidea.highlightingLevels.v1:";
let storageKey: string | null = null;
let levels = new Map<string, Override>();
const listeners = new Set<(path: string) => void>();

export function fileHighlightingLevel(path: string): HighlightingLevel {
  return levels.get(path) ?? "inspections";
}

export function onHighlightingLevelChanged(listener: (path: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function replace(next: Map<string, Override>) {
  const previous = levels;
  levels = next;
  for (const path of new Set([...previous.keys(), ...next.keys()])) {
    if (previous.get(path) !== next.get(path)) listeners.forEach((listener) => listener(path));
  }
}

/** The saved overrides; null when storage is unavailable or unreadable. */
function stored(): Map<string, Override> | null {
  if (!storageKey) return null;
  const next = new Map<string, Override>();
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [path, level] of Object.entries(value)) {
        if (level === "syntax" || level === "none") next.set(path, level);
      }
    }
  } catch {
    return null;
  }
  return next;
}

export function loadHighlightingLevels(scope: string | null) {
  storageKey = scope && PREFIX + scope;
  replace(stored() ?? new Map());
}

/** Follows the project's other windows; `apply` gets each path whose level one of them changed. */
export function installHighlightingLevelsSync(apply: (path: string, level: HighlightingLevel) => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (!storageKey || (event.key !== null && event.key !== storageKey)) return;
    const off = onHighlightingLevelChanged((path) => apply(path, fileHighlightingLevel(path)));
    replace(stored() ?? levels);
    off();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

function save() {
  if (!storageKey) return;
  try {
    if (levels.size) localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(levels)));
    else localStorage.removeItem(storageKey);
  } catch {
    // Storage unavailable: retain the overrides for this session.
  }
}

export function setFileHighlightingLevel(path: string, level: HighlightingLevel) {
  // Another window of the project may have saved its own changes since.
  replace(stored() ?? levels);
  if (fileHighlightingLevel(path) === level) return;
  if (level === "inspections") levels.delete(path);
  else levels.set(path, level);
  save();
  listeners.forEach((listener) => listener(path));
}

export function moveHighlightingLevels(moved: (path: string) => string) {
  replace(stored() ?? levels);
  const changes: [string, string, Override][] = [];
  for (const [path, level] of levels) {
    const to = moved(path);
    if (path !== to) changes.push([path, to, level]);
  }
  if (!changes.length) return;
  const next = new Map(levels);
  for (const [from] of changes) next.delete(from);
  for (const [, to, level] of changes) next.set(to, level);
  replace(next);
  save();
}
