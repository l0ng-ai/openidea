/**
 * Editor session per project (IDEA's workspace.xml editor state): open file
 * tabs with pinned / preview flags and the active tab of every pane, the split
 * layout, the active pane and caret / scroll position per file. Tabs of editor
 * kinds that ask for it (`EditorKindContribution.restorable`, like IDEA's
 * FileEditorProvider state) are saved too, as their whole input. Serialised to
 * plain JSON (localStorage, keyed by project root) and rebuilt into a fresh
 * TabsState with new ids.
 */
import { ipcPath } from "@/platform/paths";
import { parseRemoteLocation } from "@/platform/remote";
import type { EditorInput } from "@/workbench/contributions";
import { initialTabsState, paneIds, type LayoutNode, type Pane, type Tab, type TabsState } from "./tabs";

/** A file tab (`path`), or a tab of a restorable editor kind (`input`, with JSON `data`). */
export interface SessionTab {
  path?: string;
  input?: EditorInput;
  pinned?: boolean;
  preview?: boolean;
  /** A library source (read-only), e.g. an SDK interface code navigation opened outside the project. */
  library?: boolean;
}

export type SessionLayout =
  | { kind: "pane"; tabs: SessionTab[]; active: number }
  | { kind: "split"; dir: "row" | "column"; children: SessionLayout[] };

export interface FileViewState {
  anchor: number;
  head: number;
  /** 0-based first visible line. */
  topLine?: number;
}

export interface EditorSession {
  version: 1;
  layout: SessionLayout;
  /** Index of the active pane in visual (depth-first) order. */
  activePane: number;
  files: Record<string, FileViewState>;
  /**
   * Last caret / scroll of files whose tab is no longer open, applied once when
   * the file opens again (like IDEA's editor history). Older sessions omit it.
   */
  closed?: Record<string, FileViewState>;
}

const STORAGE_PREFIX = "openidea.editorSession.v1:";

const isFileTab = (t: Tab) => t.input.kind === "file" && !!t.input.path;

/**
 * `restorable`: whether a non-file tab is saved (its kind asked for it). `library`: whether a
 * file tab shows a library source, so it opens read-only again.
 */
export function serializeSession(
  s: TabsState,
  files: Record<string, FileViewState>,
  restorable: (input: EditorInput) => boolean = () => false,
  library: (path: string) => boolean = () => false,
): EditorSession | null {
  const saved = (t: Tab) => isFileTab(t) || (t.input.kind !== "file" && !t.input.skipReopen && restorable(t.input));
  const walk = (n: LayoutNode): SessionLayout | null => {
    if (n.kind === "pane") {
      const pane = s.panes[n.paneId];
      if (!pane) return null;
      const kept = pane.tabs.filter(saved);
      if (!kept.length) return null;
      const active = Math.max(
        0,
        kept.findIndex((t) => t.id === pane.active),
      );
      return {
        kind: "pane",
        tabs: kept.map((t) => ({
          ...(isFileTab(t) ? { path: t.input.path! } : { input: { ...t.input } }),
          ...(t.pinned ? { pinned: true } : {}),
          ...(t.preview ? { preview: true } : {}),
          ...(isFileTab(t) && library(t.input.path!) ? { library: true } : {}),
        })),
        active,
      };
    }
    const children = n.children.map(walk).filter((c): c is SessionLayout => !!c);
    if (!children.length) return null;
    return children.length === 1 ? children[0]! : { kind: "split", dir: n.dir, children };
  };
  const layout = walk(s.layout);
  if (!layout) return null;
  // Active pane index among panes that survived serialisation.
  const kept = paneIds(s).filter((id) => s.panes[id]?.tabs.some(saved));
  const activePane = Math.max(0, kept.indexOf(s.activePane));
  const paths = new Set<string>();
  const collect = (l: SessionLayout) =>
    l.kind === "pane" ? l.tabs.forEach((t) => t.path && paths.add(t.path)) : l.children.forEach(collect);
  collect(layout);
  const keptFiles: Record<string, FileViewState> = {};
  const closedFiles: Record<string, FileViewState> = {};
  for (const [p, v] of Object.entries(files)) {
    // An open tab always wins: only files without a saved tab keep their state.
    if (paths.has(p)) keptFiles[p] = v;
    else closedFiles[p] = v;
  }
  return {
    version: 1,
    layout,
    activePane,
    files: keptFiles,
    ...(Object.keys(closedFiles).length ? { closed: closedFiles } : {}),
  };
}

/**
 * Windows paths saved before the backend sent `/`-separated paths: `C:\a\b`
 * and `\\?\C:\a\b` become `C:/a/b`. Other paths are returned as is.
 */
export function slashPath(p: string): string {
  return ipcPath(p);
}

function isSessionTab(v: unknown): v is SessionTab {
  if (!v || typeof v !== "object") return false;
  const t = v as SessionTab;
  if (typeof t.path === "string") return !!t.path;
  const i = t.input as Partial<EditorInput> | undefined;
  return !!i && typeof i.kind === "string" && i.kind !== "file" && typeof i.key === "string" && !!i.key;
}

const tabKey = (t: SessionTab) => (t.path !== undefined ? `file:${t.path}` : `input:${t.input!.key}`);

/** Validates untrusted JSON; returns null when unusable. */
export function parseSession(raw: unknown): EditorSession | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<EditorSession>;
  if (r.version !== 1) return null;
  const check = (l: unknown, depth: number): SessionLayout | null => {
    if (!l || typeof l !== "object" || depth > 16) return null;
    const n = l as SessionLayout;
    if (n.kind === "pane") {
      const tabs = Array.isArray(n.tabs)
        ? n.tabs.filter(isSessionTab).map((t) => (t.path !== undefined ? { ...t, path: slashPath(t.path) } : t))
        : [];
      if (!tabs.length) return null;
      const active = typeof n.active === "number" && n.active >= 0 && n.active < tabs.length ? Math.floor(n.active) : 0;
      return { kind: "pane", tabs, active };
    }
    if (n.kind === "split" && (n.dir === "row" || n.dir === "column") && Array.isArray(n.children)) {
      const children = n.children.map((c) => check(c, depth + 1)).filter((c): c is SessionLayout => !!c);
      if (!children.length) return null;
      return children.length === 1 ? children[0]! : { kind: "split", dir: n.dir, children };
    }
    return null;
  };
  const layout = check(r.layout, 0);
  if (!layout) return null;
  const readViews = (record: unknown): Record<string, FileViewState> => {
    const out: Record<string, FileViewState> = {};
    if (!record || typeof record !== "object") return out;
    for (const [path, v] of Object.entries(record)) {
      const f = v as Partial<FileViewState> | null;
      if (f && Number.isInteger(f.anchor) && Number.isInteger(f.head) && f.anchor! >= 0 && f.head! >= 0)
        out[slashPath(path)] = {
          anchor: f.anchor!,
          head: f.head!,
          ...(Number.isInteger(f.topLine) && f.topLine! >= 0 ? { topLine: f.topLine } : {}),
        };
    }
    return out;
  };
  const files = readViews(r.files);
  const closed = readViews(r.closed);
  return {
    version: 1,
    layout,
    activePane: typeof r.activePane === "number" ? Math.max(0, Math.floor(r.activePane)) : 0,
    files,
    ...(Object.keys(closed).length ? { closed } : {}),
  };
}

/** Paths of the file tabs saved as library sources. */
export function sessionLibraryFiles(session: EditorSession): string[] {
  const out: string[] = [];
  const walk = (l: SessionLayout) =>
    l.kind === "pane"
      ? l.tabs.forEach((t) => t.library === true && t.path && out.push(t.path))
      : l.children.forEach(walk);
  walk(session.layout);
  return out;
}

let seq = 0;
const id = (p: string) => `${p}r${++seq}`;

/** Rebuilds a TabsState (fresh ids) from a session. */
export function restoreTabsState(session: EditorSession, fileKey: (path: string) => string): TabsState {
  const panes: Record<string, Pane> = {};
  const order: string[] = [];
  const build = (l: SessionLayout): LayoutNode => {
    if (l.kind === "pane") {
      const paneId = id("pane");
      const seen = new Set<string>();
      const tabs: Tab[] = [];
      let preview = false;
      const byKey = new Map<string, Tab>();
      for (const t of l.tabs) {
        const key = tabKey(t);
        if (seen.has(key)) continue;
        seen.add(key);
        // At most one preview tab per pane; pinned tabs first.
        const isPreview: boolean = !!t.preview && !t.pinned && !preview;
        preview ||= isPreview;
        const input: EditorInput =
          t.path !== undefined ? { kind: "file", key: fileKey(t.path), path: t.path } : { ...t.input! };
        const tab: Tab = { id: id("tab"), input, pinned: !!t.pinned, preview: isPreview };
        byKey.set(key, tab);
        tabs.push(tab);
      }
      tabs.sort((a, b) => Number(b.pinned) - Number(a.pinned));
      const activeTab = l.tabs[l.active];
      const active = (activeTab && byKey.get(tabKey(activeTab))) ?? tabs[0]!;
      panes[paneId] = {
        id: paneId,
        tabs,
        active: active.id,
        mru: [active.id, ...tabs.filter((t) => t !== active).map((t) => t.id)],
      };
      order.push(paneId);
      return { kind: "pane", paneId };
    }
    return { kind: "split", id: id("split"), dir: l.dir, children: l.children.map(build) };
  };
  const layout = build(session.layout);
  if (!order.length) return initialTabsState();
  return { layout, panes, activePane: order[Math.min(session.activePane, order.length - 1)]!, closed: [] };
}

export function loadSession(root: string): EditorSession | null {
  try {
    const legacyRemote = parseRemoteLocation(root)?.path;
    // Sessions saved under the backslash spelling of a Windows root or bare remote path are picked up too.
    const raw =
      localStorage.getItem(STORAGE_PREFIX + root) ??
      (legacyRemote ? localStorage.getItem(STORAGE_PREFIX + legacyRemote) : null) ??
      legacyWindowsSession(root);
    return raw ? parseSession(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

function legacyWindowsSession(root: string): string | null {
  if (!/^[A-Za-z]:\//.test(root)) return null;
  const native = root.replace(/\//g, "\\");
  return localStorage.getItem(STORAGE_PREFIX + native) ?? localStorage.getItem(STORAGE_PREFIX + "\\\\?\\" + native);
}

export function storeSession(root: string, session: EditorSession | null) {
  try {
    if (session) localStorage.setItem(STORAGE_PREFIX + root, JSON.stringify(session));
    else localStorage.removeItem(STORAGE_PREFIX + root);
  } catch {
    /* storage unavailable */
  }
}

const RESTORE_GUARD_PREFIX = "openidea.sessionRestoreGuard.v1:";
const RESTORE_GUARD_WINDOW_MS = 30_000;
const RESTORE_GUARD_MAX_ATTEMPTS = 2;

interface RestoreGuardRecord {
  path: string;
  count: number;
  at: number;
}

/** Active file path of the session's active pane, or null when the active tab is not a file. */
export function activeSessionFilePath(session: EditorSession): string | null {
  const panes: Array<{ tabs: SessionTab[]; active: number }> = [];
  const collect = (l: SessionLayout) => {
    if (l.kind === "pane") panes.push(l);
    else l.children.forEach(collect);
  };
  collect(session.layout);
  const pane = panes[Math.min(session.activePane, Math.max(0, panes.length - 1))];
  if (!pane) return null;
  const tab = pane.tabs[pane.active] ?? pane.tabs[0];
  return tab?.path ?? null;
}

/** Returns a copy of `session` with every tab for `targetPath` removed, or null when empty. */
export function omitSessionPath(session: EditorSession, targetPath: string): EditorSession | null {
  const target = slashPath(targetPath);
  const keptPaneIndices: number[] = [];
  let paneIndex = 0;
  const prune = (l: SessionLayout): SessionLayout | null => {
    if (l.kind === "pane") {
      const idx = paneIndex++;
      const removedIndices: number[] = [];
      const tabs: SessionTab[] = [];
      for (let i = 0; i < l.tabs.length; i++) {
        const t = l.tabs[i]!;
        if (t.path !== undefined && slashPath(t.path) === target) removedIndices.push(i);
        else tabs.push(t);
      }
      if (!tabs.length) return null;
      keptPaneIndices.push(idx);
      const shift = removedIndices.filter((i) => i < l.active).length;
      const active = Math.max(0, Math.min(tabs.length - 1, l.active - shift));
      return { kind: "pane", tabs, active };
    }
    const children = l.children.map(prune).filter((c): c is SessionLayout => !!c);
    if (!children.length) return null;
    return children.length === 1 ? children[0]! : { kind: "split", dir: l.dir, children };
  };
  const layout = prune(session.layout);
  if (!layout) return null;
  const nextActivePane = Math.max(0, keptPaneIndices.indexOf(session.activePane));
  const files: Record<string, FileViewState> = {};
  for (const [p, v] of Object.entries(session.files)) {
    if (slashPath(p) !== target) files[p] = v;
  }
  return {
    version: 1,
    layout,
    activePane: nextActivePane,
    files,
    ...(session.closed ? { closed: session.closed } : {}),
  };
}

/**
 * Circuit breaker against WebView crash-reload loops during session restore:
 * records the active file path before opening it; if the same path failed to
 * settle `RESTORE_GUARD_MAX_ATTEMPTS` times within `RESTORE_GUARD_WINDOW_MS`,
 * removes that tab from the restored session so the workbench can recover.
 */
export function beginSessionRestoreGuard(
  root: string,
  session: EditorSession,
  now = Date.now(),
): { session: EditorSession | null; guardedPath: string | null; skippedPath: string | null } {
  const activePath = activeSessionFilePath(session);
  if (!activePath) {
    clearSessionRestoreGuard(root);
    return { session, guardedPath: null, skippedPath: null };
  }
  const key = RESTORE_GUARD_PREFIX + root;
  let prev: RestoreGuardRecord | null = null;
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<RestoreGuardRecord>;
      if (typeof parsed.path === "string" && typeof parsed.count === "number" && typeof parsed.at === "number") {
        prev = { path: parsed.path, count: parsed.count, at: parsed.at };
      }
    }
  } catch {
    prev = null;
  }
  const sameRecent = !!prev && prev.path === activePath && now - prev.at <= RESTORE_GUARD_WINDOW_MS;
  if (sameRecent && prev!.count >= RESTORE_GUARD_MAX_ATTEMPTS) {
    clearSessionRestoreGuard(root);
    return { session: omitSessionPath(session, activePath), guardedPath: null, skippedPath: activePath };
  }
  try {
    const next: RestoreGuardRecord = { path: activePath, count: sameRecent ? prev!.count + 1 : 1, at: now };
    localStorage.setItem(key, JSON.stringify(next));
  } catch {
    /* storage unavailable */
  }
  return { session, guardedPath: activePath, skippedPath: null };
}

export function clearSessionRestoreGuard(root: string): void {
  try {
    localStorage.removeItem(RESTORE_GUARD_PREFIX + root);
  } catch {
    /* storage unavailable */
  }
}
