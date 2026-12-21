import type { AgentTask } from "@/bindings";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";

export interface GitVcsRoot {
  root: string;
  head?: string | null;
}

const MAX_VCS_ROOT_CACHES = 8;
const origins = new Map<string, Promise<string | null>>();
const gitRootsCache = new Map<string, Promise<GitVcsRoot[] | null>>();
let subscribed = false;

const isWindowsPath = (path: string) => /^[A-Za-z]:\//.test(path) || path.startsWith("//");

export function normalizeRepoDir(path: string): string {
  const normalized = ipcPath(path.trim());
  if (!normalized) return "";
  if (/^\/+$/.test(normalized)) return "/";
  if (/^[A-Za-z]:\/+$/.test(normalized)) return `${normalized.slice(0, 2)}/`;
  return normalized.replace(/\/+$/, "");
}

function compareKey(path: string): string {
  return isWindowsPath(path) ? path.toLowerCase() : path;
}

export function isSameOrUnderDir(ancestor: string, path: string): boolean {
  const base = normalizeRepoDir(ancestor);
  const target = normalizeRepoDir(path);
  if (!base || !target) return false;
  const a = compareKey(base);
  const b = compareKey(target);
  if (a === b) return true;
  const prefix = a.endsWith("/") ? a : `${a}/`;
  return b.startsWith(prefix);
}

/** Innermost repository root in `repoRoots` equal to or enclosing `dir`, or `null`. */
export function ownerRepoRoot(dir: string | null | undefined, repoRoots: readonly string[]): string | null {
  if (!dir || !repoRoots.length) return null;
  const target = normalizeRepoDir(dir);
  if (!target) return null;
  let best: string | null = null;
  let bestLen = -1;
  for (const raw of repoRoots) {
    const root = normalizeRepoDir(raw);
    if (!root) continue;
    if (isSameOrUnderDir(root, target) && root.length > bestLen) {
      best = raw;
      bestLen = root.length;
    }
  }
  return best;
}

/**
 * Owning Git repository root for `task` among `repoRoots`: matches `task.cwd` first, and
 * falls back to `task.projectRoot` only for worktree tasks whose checkout lives outside the
 * project's scanned roots. Returns `null` when the task runs in a non-git folder.
 */
export function taskOwnerRepoRoot(
  task: Pick<AgentTask, "cwd" | "projectRoot" | "isolation">,
  repoRoots: readonly string[],
): string | null {
  const fromCwd = ownerRepoRoot(task.cwd, repoRoots);
  if (fromCwd) return fromCwd;
  if (task.isolation === "worktree" && task.projectRoot) {
    return ownerRepoRoot(task.projectRoot, repoRoots);
  }
  return null;
}

function ensureSubscribed() {
  if (subscribed || typeof onIdeEvent !== "function") return;
  try {
    onIdeEvent("projectRootsChanged", () => {
      gitRootsCache.clear();
      origins.clear();
    });
    onIdeEvent("vcsChanged", (event) => {
      gitRootsCache.clear();
      const changed = normalizeRepoDir(event.root);
      if (changed) {
        for (const key of origins.keys()) {
          if (!key || compareKey(normalizeRepoDir(key)) === compareKey(changed)) origins.delete(key);
        }
      } else {
        origins.clear();
      }
    });
    subscribed = true;
  } catch {
    // Ignore when running under mocked IPC without Tauri event metadata.
  }
}

/** Clears cached VCS root and origin remote lookups; for unit tests only. */
export function resetOriginRemoteCacheForTests() {
  origins.clear();
  gitRootsCache.clear();
}

/**
 * Available Git repository roots for the open window, cached per window root.
 * Returns `null` when `vcsRoots` is unavailable or fails so callers can distinguish
 * an unavailable lookup from a known project with zero Git repositories.
 */
export function knownGitVcsRoots(windowRoot: string | null): Promise<GitVcsRoot[] | null> {
  if (!isTauri() || typeof commands.vcsRoots !== "function") return Promise.resolve(null);
  ensureSubscribed();
  const key = normalizeRepoDir(windowRoot ?? "");
  const cached = gitRootsCache.get(key);
  if (cached) {
    gitRootsCache.delete(key);
    gitRootsCache.set(key, cached);
    return cached;
  }
  if (gitRootsCache.size >= MAX_VCS_ROOT_CACHES) gitRootsCache.delete(gitRootsCache.keys().next().value!);
  let req: Promise<GitVcsRoot[] | null>;
  try {
    req = call(commands.vcsRoots()).then(
      (roots) => {
        if (!Array.isArray(roots)) {
          gitRootsCache.delete(key);
          return null;
        }
        const out: GitVcsRoot[] = [];
        for (const r of roots) {
          if (!r || r.unavailable || typeof r.root !== "string") continue;
          if (r.kind && r.kind !== "git") continue;
          const root = normalizeRepoDir(r.root);
          if (!root) continue;
          out.push(r.head !== undefined ? { root, head: r.head } : { root });
        }
        return out;
      },
      () => {
        gitRootsCache.delete(key);
        return null;
      },
    );
  } catch {
    return Promise.resolve(null);
  }
  gitRootsCache.set(key, req);
  return req;
}

/**
 * The `origin` URL of `repoRoot` (any `~/.ssh/config` host alias resolved), read once per
 * repository: every session header and reply of an agent asks for it.
 */
export function originRemoteUrl(repoRoot: string | null): Promise<string | null> {
  ensureSubscribed();
  const key = repoRoot ? normalizeRepoDir(repoRoot) : "";
  let origin = origins.get(key);
  if (!origin) {
    origin = call(commands.vcsRemotes(repoRoot)).then(
      (remotes) => {
        const remote = remotes.find((r) => r.name === "origin");
        return remote ? (remote.resolvedUrl ?? remote.url) : null;
      },
      () => {
        origins.delete(key);
        return null;
      },
    );
    origins.set(key, origin);
  }
  return origin;
}
