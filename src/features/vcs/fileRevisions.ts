import { activeEditor, editorsFor } from "@/editor/api";
import { getContext, setContext, useContextKeys } from "@/platform/context";
import { useFormFactor } from "@/platform/formFactor";
import { call, commands } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { editorService, notifications, toolWindowService } from "@/workbench/contributions";
import { isUncommitted } from "./blame";
import { committedPath } from "./changes";
import { revealCommit } from "./logStore";
import { repoOf, statusOf, useVcs } from "./store";
import { repositoryPath } from "./repositoryPaths";

/** Max per-repo cached HEAD directories; each entry holds one directory's filenames. */
const MAX_CACHED_DIRS = 256;

interface RepoHistoryCache {
  head: string | null;
  /** `relDir` ("" for repo root) -> set of full file paths in HEAD, or in-flight promise. */
  dirs: Map<string, Set<string> | Promise<Set<string>>>;
}

const historyDirs = new Map<string, RepoHistoryCache>();
let availabilityVersion = 0;
let trackingGeneration = 0;

function relativeParentDir(repo: string, fullPath: string): string | null {
  const base = ipcPath(repo).replace(/\/$/, "");
  const norm = ipcPath(fullPath);
  if (norm === base || !norm.startsWith(`${base}/`)) return null;
  const rel = norm.slice(base.length + 1);
  const slash = rel.lastIndexOf("/");
  return slash < 0 ? "" : rel.slice(0, slash);
}

function repoCache(repo: string): RepoHistoryCache | null {
  const { roots, heads, statusLoaded, kinds } = useVcs.getState();
  if (!statusLoaded || !roots.includes(repo) || (kinds[repo] ?? "git") !== "git") return null;
  const head = heads[repo]?.headCommit ?? null;
  const existing = historyDirs.get(repo);
  if (existing && existing.head === head) return existing;
  const fresh: RepoHistoryCache = { head, dirs: new Map() };
  historyDirs.set(repo, fresh);
  return fresh;
}

function loadDir(repo: string, relDir: string): Set<string> | Promise<Set<string>> | null {
  const entry = repoCache(repo);
  if (!entry) return null;
  const cached = entry.dirs.get(relDir);
  if (cached) return cached;
  if (trackingGeneration === 0) return null;
  const gen = trackingGeneration;
  if (entry.dirs.size >= MAX_CACHED_DIRS) {
    const oldest = entry.dirs.keys().next().value;
    if (oldest !== undefined) entry.dirs.delete(oldest);
  }
  const pending = call(commands.vcsRevisionChildren(repo, entry.head ?? "HEAD", relDir))
    .then(
      (children) => new Set(children.filter((c) => !c.endsWith("/")).map((c) => repositoryPath(repo, c))),
      () => new Set<string>(),
    )
    .then((files) => {
      if (trackingGeneration === gen && historyDirs.get(repo) === entry) {
        entry.dirs.set(relDir, files);
        setContext("vcsFileHistoryVersion", ++availabilityVersion);
      }
      return files;
    });
  entry.dirs.set(relDir, pending);
  return pending;
}

function ensureDirLoaded(repo: string, relDir: string): Set<string> | null {
  const res = loadDir(repo, relDir);
  return res instanceof Set ? res : null;
}

async function checkFileHistory(path: string | null | undefined): Promise<boolean> {
  if (!path || !useVcs.getState().statusLoaded) return false;
  const repo = repoOf(path);
  if (!repo) return false;
  const git = (useVcs.getState().kinds[repo] ?? "git") === "git";
  const status = statusOf(path);
  if (git && !phoneHistory()) {
    const committed = committedPath(status, path);
    const relDir = relativeParentDir(repo, committed);
    if (relDir === null) return false;
    const loaded = await loadDir(repo, relDir);
    if (!loaded?.has(committed)) return false;
  }
  return ![status?.staged, status?.unstaged].some(
    (kind) => kind === "untracked" || kind === "ignored" || kind === "added" || kind === "deleted",
  );
}

function warmPath(path: string | null | undefined) {
  if (!path || phoneHistory()) return;
  const repo = repoOf(path);
  if (!repo) return;
  const status = statusOf(path);
  const relDir = relativeParentDir(repo, committedPath(status, path));
  if (relDir !== null) ensureDirLoaded(repo, relDir);
}

/**
 * Tracks HEAD changes and warms the active file's directory on demand instead of fetching the
 * entire repository's HEAD tree (which is tens of megabytes in a 100k-file repo).
 */
export function trackFileHistory(): () => void {
  if (phoneHistory()) return () => {};
  const gen = ++trackingGeneration;
  const syncVcs = () => {
    const { roots, heads, statusLoaded, kinds } = useVcs.getState();
    for (const root of historyDirs.keys()) if (!roots.includes(root)) historyDirs.delete(root);
    if (!statusLoaded) return;
    let invalidated = false;
    for (const root of roots.filter((r) => (kinds[r] ?? "git") === "git")) {
      const head = heads[root]?.headCommit ?? null;
      const existing = historyDirs.get(root);
      if (existing && existing.head !== head) {
        historyDirs.delete(root);
        invalidated = true;
      }
    }
    if (invalidated) setContext("vcsFileHistoryVersion", ++availabilityVersion);
    warmPath(getContext().editorPath as string | null | undefined);
  };
  const unsubscribeVcs = useVcs.subscribe(syncVcs);
  const unsubscribeCtx = useContextKeys.subscribe((s, prev) => {
    if (s.editorPath !== prev.editorPath) warmPath(s.editorPath as string | null | undefined);
  });
  syncVcs();
  return () => {
    if (trackingGeneration === gen) trackingGeneration = 0;
    unsubscribeVcs();
    unsubscribeCtx();
    historyDirs.clear();
  };
}

const phoneHistory = () => useFormFactor.getState().formFactor === "phone";

export function hasFileHistory(path: string | null | undefined): boolean {
  if (!path || !useVcs.getState().statusLoaded) return false;
  const repo = repoOf(path);
  if (!repo) return false;
  // A working copy of another system lists every file it does not have as unversioned (or added):
  // the others have a committed revision.
  const git = (useVcs.getState().kinds[repo] ?? "git") === "git";
  const status = statusOf(path);
  if (git && !phoneHistory()) {
    const committed = committedPath(status, path);
    const relDir = relativeParentDir(repo, committed);
    if (relDir === null) return false;
    const files = ensureDirLoaded(repo, relDir);
    if (!files?.has(committed)) return false;
  }
  return ![status?.staged, status?.unstaged].some(
    (kind) => kind === "untracked" || kind === "ignored" || kind === "added" || kind === "deleted",
  );
}

export async function showCurrentRevision(path: string | null | undefined) {
  if (!path || !(await checkFileHistory(path))) return;
  let handle = activeEditor();
  if (handle?.ctx.path !== path) {
    await editorService().openFile(path, { focus: true });
    handle = editorsFor(path)[0] ?? null;
  }
  const cursor = handle ? null : editorService().activeCursor();
  if (!handle && cursor?.path !== path) return;
  const repo = repoOf(path);
  const state = handle?.view.state;
  const line = state ? state.doc.lineAt(state.selection.main.head).number - 1 : cursor!.line;
  let lines;
  try {
    const text = state ? state.doc.toString() : (await call(commands.docSnapshot(cursor!.doc))).text;
    lines = await call(commands.vcsBlame(path, text, null));
  } catch (e) {
    notifications().notify({
      group: "vcs",
      level: "error",
      title: "Cannot show current revision",
      body: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  if (repoOf(path) !== repo) return;
  const blame = lines[line];
  if (!blame || isUncommitted(blame)) {
    notifications().notify({ group: "vcs", level: "info", title: "The current line has no committed revision" });
    return;
  }
  toolWindowService().show("git", true);
  await revealCommit(blame.commit, repo);
}
