import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { ipcPath, isSameOrInside } from "@/platform/paths";

export interface GitVcsRoot {
  root: string;
  head?: string | null;
}

const origins = new Map<string, Promise<string | null>>();
const gitRoots = new Map<string, Promise<GitVcsRoot[] | null>>();
let subscribed = false;

function normalizeDir(path: string): string {
  const p = ipcPath(path.trim());
  if (!p || /^\/+$/.test(p) || /^[A-Za-z]:\/+$/.test(p)) return p;
  return p.replace(/\/+$/, "");
}

/** Innermost repository root in `repoRoots` equal to or enclosing `dir`, or `null`. */
export function ownerRepoRoot(dir: string | null | undefined, repoRoots: readonly string[]): string | null {
  if (!dir || !repoRoots.length) return null;
  const target = normalizeDir(dir);
  if (!target) return null;
  let best: string | null = null;
  for (const root of repoRoots) {
    const norm = normalizeDir(root);
    if (norm && isSameOrInside(target, norm) && (!best || norm.length > best.length)) best = root;
  }
  return best;
}

function ensureSubscribed() {
  if (subscribed || typeof onIdeEvent !== "function") return;
  try {
    onIdeEvent("projectRootsChanged", () => {
      gitRoots.clear();
      origins.clear();
    });
    onIdeEvent("vcsChanged", () => {
      gitRoots.clear();
      origins.clear();
    });
    subscribed = true;
  } catch {
    // Ignore under mocked IPC without Tauri event metadata.
  }
}

export function resetOriginRemoteCacheForTests() {
  origins.clear();
  gitRoots.clear();
}

/**
 * Available Git repository roots of the window, cached per window root.
 * Returns `null` when `vcsRoots` is unavailable or fails so callers can distinguish
 * an unavailable lookup from a known empty list.
 */
export function knownGitVcsRoots(windowRoot: string | null): Promise<GitVcsRoot[] | null> {
  if (!isTauri() || typeof commands.vcsRoots !== "function") return Promise.resolve(null);
  ensureSubscribed();
  const key = normalizeDir(windowRoot ?? "");
  let req = gitRoots.get(key);
  if (!req) {
    try {
      req = call(commands.vcsRoots()).then(
        (roots) => {
          if (!Array.isArray(roots)) {
            gitRoots.delete(key);
            return null;
          }
          return roots
            .filter((r) => r && !r.unavailable && (!r.kind || r.kind === "git") && typeof r.root === "string")
            .map((r) => {
              const root = normalizeDir(r.root);
              return r.head !== undefined ? { root, head: r.head } : { root };
            })
            .filter((r) => !!r.root);
        },
        () => {
          gitRoots.delete(key);
          return null;
        },
      );
    } catch {
      return Promise.resolve(null);
    }
    gitRoots.set(key, req);
  }
  return req;
}

/**
 * The `origin` URL of `repoRoot` (any `~/.ssh/config` host alias resolved), read once per
 * repository: every session header and reply of an agent asks for it.
 */
export function originRemoteUrl(repoRoot: string | null): Promise<string | null> {
  ensureSubscribed();
  const key = repoRoot ? normalizeDir(repoRoot) : "";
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
