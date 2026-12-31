/**
 * Symbol links in agent replies: the names a reply shows are looked up in the symbol index
 * in one batch, and each name only once per task folder until the index changes.
 */
import { call, commands, isTauri, onIdeEvent, type SymbolMatch } from "@/platform/ipc";
import type { RootFolder } from "@/platform/languageSettings";
import { ipcPath, isAbsolutePath } from "@/platform/paths";
import type { SymbolRef } from "./conversation";
import type { ConversationContext } from "./symbolContext";

/** Index answers by the folder they were asked in, then by name. */
const answers = new Map<string, Map<string, Promise<SymbolMatch[]>>>();
const NAMES_PER_FOLDER = 2000;
const MAX_FOLDERS = 16;
let answersSubscribed = false;

/** Linked Git worktree paths per source repository root, cached for fallback remap filtering. */
const worktreesCache = new Map<string, Promise<LinkedWorktreesResult>>();
const MAX_WORKTREE_CACHES = 8;
let worktreesSubscribed = false;

export interface LinkedWorktreesResult {
  /** False only when `vcsWorktrees` rejected, distinguishing enumeration failure from an empty list. */
  ok: boolean;
  worktrees: string[];
}

/** Discovered VCS roots per open window root, invalidated on root/repo topology changes. */
const repoRootsCache = new Map<string, Promise<string[]>>();
const MAX_REPO_ROOT_CACHES = 8;
let repoRootsSubscribed = false;

/** Maximum active nested repositories queried individually before falling back to `plan.within`. */
const MAX_SCOPED_REPOS = 3;

/** Conventional folders excluded from indexing for agent worktrees (`AGENT_WORKTREE_DIRS` in `ide-host`). */
const AGENT_WORKTREE_DIRS = [".worktrees", ".claude/worktrees"] as const;

const isWindowsPath = (path: string) => /^[A-Za-z]:\//.test(path) || path.startsWith("//");

function normalizeFolder(path: string): string {
  const normalized = ipcPath(path);
  if (!normalized) return "";
  if (/^\/+$/.test(normalized)) return "/";
  if (/^[A-Za-z]:\/+$/.test(normalized)) return `${normalized.slice(0, 2)}/`;
  return normalized.replace(/\/+$/, "");
}

function compareKey(path: string): string {
  return isWindowsPath(path) ? path.toLowerCase() : path;
}

function sameFolder(a: string, b: string): boolean {
  const na = normalizeFolder(a);
  const nb = normalizeFolder(b);
  return !!na && compareKey(na) === compareKey(nb);
}

function under(folder: string, path: string): boolean {
  const nf = normalizeFolder(folder);
  const np = ipcPath(path);
  if (!nf || !np) return false;
  const prefix = nf.endsWith("/") ? nf : `${nf}/`;
  return compareKey(np).startsWith(compareKey(prefix));
}

function relativeUnder(folder: string, path: string): string | null {
  const nf = normalizeFolder(folder);
  const np = ipcPath(path);
  if (!nf || !np) return null;
  const prefix = nf.endsWith("/") ? nf : `${nf}/`;
  if (!compareKey(np).startsWith(compareKey(prefix))) return null;
  return np.slice(prefix.length);
}

function joinFolder(folder: string, rel: string): string {
  const nf = normalizeFolder(folder);
  const cleanRel = rel.replace(/^\/+/, "");
  if (!nf) return cleanRel;
  if (!cleanRel) return nf;
  return nf.endsWith("/") ? `${nf}${cleanRel}` : `${nf}/${cleanRel}`;
}

function matchesPath(symbolPath: string, mentionedPath: string): boolean {
  const symPath = ipcPath(symbolPath);
  const rawPath = ipcPath(mentionedPath);
  if (!symPath || !rawPath) return false;
  const fold = isWindowsPath(symPath);
  const sym = fold ? symPath.toLowerCase() : symPath;
  const raw = fold ? rawPath.replace(/\\/g, "/").toLowerCase() : rawPath;
  if (sym === raw) return true;
  const tail = raw.replace(/^(?:\/|\.\/)+/, "");
  return !!tail && sym.endsWith(`/${tail}`);
}

function isDetectedWorktree(root: RootFolder): boolean {
  if (root.kind !== "excluded" || !root.detectedFrom) return false;
  const from = root.detectedFrom.replace(/\\/g, "/");
  return from === ".git" || from.endsWith("/.git");
}

function innermostRoot(roots: readonly RootFolder[], rel: string, foldCase: boolean): RootFolder | null {
  const target = foldCase ? rel.toLowerCase() : rel;
  let best: RootFolder | null = null;
  for (const root of roots) {
    const raw = root.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!raw) continue;
    const candidate = foldCase ? raw.toLowerCase() : raw;
    if ((target === candidate || target.startsWith(`${candidate}/`)) && (!best || raw.length > best.path.length)) {
      best = { ...root, path: raw };
    }
  }
  return best;
}

/**
 * Checks whether `cwd` under `sourceRoot` lies inside an excluded folder or excluded worktree
 * (`.worktrees/*`, `.claude/worktrees/*`, or a detected/configured excluded root).
 */
function excludedTarget(
  sourceRoot: string,
  cwd: string,
  roots: readonly RootFolder[] | null | undefined,
  rootsBase: string | null | undefined,
): { excluded: boolean; worktreeRoot: string | null } {
  const rel = relativeUnder(sourceRoot, cwd);
  if (rel) {
    const fold = isWindowsPath(sourceRoot);
    const relKey = fold ? rel.toLowerCase() : rel;
    for (const container of AGENT_WORKTREE_DIRS) {
      if (relKey === container) return { excluded: true, worktreeRoot: null };
      if (relKey.startsWith(`${container}/`)) {
        const slug = rel.slice(container.length + 1).split("/")[0];
        if (slug) return { excluded: true, worktreeRoot: joinFolder(sourceRoot, `${container}/${slug}`) };
      }
    }
  }
  const base = normalizeFolder(rootsBase ?? "") || sourceRoot;
  const relFromBase = roots?.length ? relativeUnder(base, cwd) : null;
  if (relFromBase && roots?.length) {
    const best = innermostRoot(roots, relFromBase, isWindowsPath(base));
    if (best?.kind === "excluded") {
      return {
        excluded: true,
        worktreeRoot: isDetectedWorktree(best) ? joinFolder(base, best.path) : null,
      };
    }
  }
  return { excluded: false, worktreeRoot: null };
}

export interface SymbolLookupScope {
  /** Session working directory (`task.cwd`). */
  cwd: string;
  /** Owning project root recorded on the task (`task.projectRoot`), if any. */
  taskProjectRoot?: string | null;
  /** Task isolation mode (`task.isolation`). */
  isolation?: "local" | "worktree";
  /** Open window's project root (`project.root`), if any. */
  windowRoot?: string | null;
  /** Member roots when the open window is a multi-project workspace. */
  workspaceProjects?: readonly string[] | null;
  /** Effective project roots for `rootsBase`, used to recognize excluded folders and linked worktrees. */
  roots?: readonly RootFolder[] | null;
  /** Raw auto-detected roots for `rootsBase` (retains linked worktrees even when unmarked). */
  detectedRoots?: readonly RootFolder[] | null;
  /** Root folder that `roots` paths are relative to (defaults to `windowRoot` or `sourceRoot`). */
  rootsBase?: string | null;
}

export interface SymbolLookupPlan {
  /** Folder passed as `within` to `find_symbols_named` (empty when no folder is known). */
  within: string;
  /** Indexed root that returned symbols belong to, used to remap into a worktree folder. */
  sourceRoot: string;
  /** Target worktree root to remap `sourceRoot`-relative symbol paths into, or `null` when no remap applies. */
  remapTo: string | null;
  /** Other detected worktree roots under `sourceRoot` to skip before fallback remapping. */
  excludeFromRemap?: readonly string[];
}

function siblingRemapExcludes(
  sourceRoot: string,
  remapTo: string | null,
  scope: SymbolLookupScope,
  rootsBase: string,
): string[] {
  if (!remapTo) return [];
  const base = normalizeFolder(rootsBase) || sourceRoot;
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    const norm = normalizeFolder(candidate);
    if (!norm || !under(sourceRoot, norm)) return;
    if (sameFolder(norm, remapTo) || under(norm, remapTo)) return;
    const key = compareKey(norm);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(norm);
  };
  for (const root of scope.detectedRoots ?? scope.roots ?? []) {
    if (isDetectedWorktree(root)) add(joinFolder(base, root.path));
  }
  return out;
}

function makePlan(
  within: string,
  sourceRoot: string,
  remapTo: string | null,
  scope: SymbolLookupScope,
  rootsBase: string,
): SymbolLookupPlan {
  const excludeFromRemap = siblingRemapExcludes(sourceRoot, remapTo, scope, rootsBase);
  return excludeFromRemap.length ? { within, sourceRoot, remapTo, excludeFromRemap } : { within, sourceRoot, remapTo };
}

/**
 * Decides which indexed folder to query and which source root to remap from for an agent session:
 * - Worktree tasks (`isolation === "worktree"`) query their owning `taskProjectRoot` (or window root)
 *   so excluded/external worktrees resolve against their own repo without picking up sibling worktrees.
 * - Local tasks inside an excluded worktree folder (e.g. imported sessions under `.worktrees/*` or a
 *   detected linked worktree) query their owning root and remap results into that worktree root.
 * - Local tasks inside an indexed workspace member or subfolder query `cwd` directly so sibling
 *   worktrees under a parent folder are never returned.
 * - Sessions whose `cwd` lies outside the indexed source root query `sourceRoot` and remap into `cwd`.
 */
export function symbolLookupPlan(scope: SymbolLookupScope): SymbolLookupPlan {
  const cwd = normalizeFolder(scope.cwd);
  const taskRoot = normalizeFolder(scope.taskProjectRoot ?? "");
  const windowRoot = normalizeFolder(scope.windowRoot ?? "");
  const members = (scope.workspaceProjects ?? []).map(normalizeFolder).filter(Boolean);
  const memberForCwd = cwd
    ? (members
        .filter((member) => sameFolder(member, cwd) || under(member, cwd))
        .sort((a, b) => b.length - a.length)[0] ?? "")
    : "";

  if (!cwd) {
    const sourceRoot = taskRoot || windowRoot;
    return { within: sourceRoot, sourceRoot, remapTo: null };
  }
  if (scope.isolation === "worktree") {
    const sourceRoot = taskRoot || memberForCwd || windowRoot || cwd;
    const remapTo = sameFolder(sourceRoot, cwd) ? null : cwd;
    return makePlan(sourceRoot, sourceRoot, remapTo, scope, scope.rootsBase ?? (memberForCwd || windowRoot));
  }
  if (memberForCwd) {
    const rootsBase = scope.rootsBase ?? memberForCwd;
    const excluded = excludedTarget(memberForCwd, cwd, scope.roots, rootsBase);
    if (excluded.excluded) {
      return makePlan(memberForCwd, memberForCwd, excluded.worktreeRoot, scope, rootsBase);
    }
    return { within: cwd, sourceRoot: memberForCwd, remapTo: null };
  }
  const sourceRoot = taskRoot || windowRoot || cwd;
  const rootsBase = scope.rootsBase ?? windowRoot;
  if (sourceRoot && (sameFolder(sourceRoot, cwd) || under(sourceRoot, cwd))) {
    const excluded = excludedTarget(sourceRoot, cwd, scope.roots, rootsBase);
    if (excluded.excluded) {
      return makePlan(sourceRoot, sourceRoot, excluded.worktreeRoot, scope, rootsBase);
    }
    return { within: cwd, sourceRoot, remapTo: null };
  }
  return makePlan(sourceRoot, sourceRoot, cwd, scope, rootsBase);
}

/** Clears symbol, VCS-root, and worktree lookup caches; for unit tests only. */
export function resetSymbolLinksForTests() {
  answers.clear();
  repoRootsCache.clear();
  worktreesCache.clear();
}

function ensureAnswersSubscription() {
  if (answersSubscribed || typeof onIdeEvent !== "function") return;
  try {
    // Reported once the index has taken in changed files, unlike `fsChanged`, which comes before.
    onIdeEvent("indexState", (event) => {
      if (!event.indexing) answers.clear();
    });
    answersSubscribed = true;
  } catch {
    // Ignore when running under mockIPC without Tauri window metadata.
  }
}

function ensureRepoRootsSubscription() {
  if (repoRootsSubscribed || typeof onIdeEvent !== "function") return;
  try {
    onIdeEvent("projectRootsChanged", () => repoRootsCache.clear());
    onIdeEvent("vcsChanged", (event) => {
      const changed = normalizeFolder(event.root);
      for (const key of repoRootsCache.keys()) {
        if (sameFolder(key, changed)) repoRootsCache.delete(key);
      }
    });
    repoRootsSubscribed = true;
  } catch {
    // Ignore when running under mockIPC without Tauri window metadata.
  }
}

/**
 * Known VCS repository / worktree roots for the open project, cached per window root.
 * Used when a session's `cwd` is a non-git parent directory containing sibling checkouts.
 */
export function lookupRepoRoots(windowRoot: string): Promise<string[]> {
  const key = normalizeFolder(windowRoot);
  if (!key || !isTauri() || typeof commands.vcsRoots !== "function") return Promise.resolve([]);
  ensureRepoRootsSubscription();
  const cached = repoRootsCache.get(key);
  if (cached) {
    repoRootsCache.delete(key);
    repoRootsCache.set(key, cached);
    return cached;
  }
  if (repoRootsCache.size >= MAX_REPO_ROOT_CACHES) repoRootsCache.delete(repoRootsCache.keys().next().value!);
  const req = call(commands.vcsRoots()).then(
    (roots) => {
      if (!Array.isArray(roots)) {
        repoRootsCache.delete(key);
        return [];
      }
      return roots
        .filter((r) => r && !r.unavailable && typeof r.root === "string")
        .map((r) => normalizeFolder(r.root))
        .filter(Boolean);
    },
    () => {
      repoRootsCache.delete(key);
      return [];
    },
  );
  repoRootsCache.set(key, req);
  return req;
}

/** Innermost repository root in `repoRoots` equal to or containing `path`, or `null`. */
function ownerRepo(path: string, repoRoots: readonly string[]): string | null {
  const normalized = normalizeFolder(path);
  if (!normalized || !repoRoots.length) return null;
  let best: string | null = null;
  for (const root of repoRoots) {
    if ((sameFolder(root, normalized) || under(root, normalized)) && (!best || root.length > best.length)) {
      best = root;
    }
  }
  return best;
}

function resolveContextPaths(paths: readonly string[], cwd: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const normalized = isAbsolutePath(trimmed)
      ? normalizeFolder(trimmed)
      : joinFolder(cwd, trimmed.replace(/^(?:\.\/)+/, ""));
    const key = compareKey(normalized);
    if (!normalized || seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

/** True when `path` lies inside a subfolder below `cwd` (not a loose file directly in `cwd`). */
function inSubfolderUnder(cwd: string, path: string, knownRepos: readonly string[]): boolean {
  const rel = relativeUnder(cwd, path);
  if (!rel) return false;
  return rel.includes("/") || knownRepos.some((repo) => sameFolder(repo, path));
}

function inspectReposInPaths(
  paths: readonly string[],
  cwd: string,
  nestedRepos: readonly string[],
): { repos: string[]; hasUnlistedSubfolder: boolean; hasSubfolder: boolean } {
  const resolved = resolveContextPaths(paths, cwd);
  const repos: string[] = [];
  const seen = new Set<string>();
  let hasUnlistedSubfolder = false;
  let hasSubfolder = false;
  for (const path of resolved) {
    if (!under(cwd, path)) continue;
    const repo = ownerRepo(path, nestedRepos);
    if (repo) {
      hasSubfolder = true;
      if (!seen.has(repo)) {
        seen.add(repo);
        repos.push(repo);
      }
      continue;
    }
    if (inSubfolderUnder(cwd, path, nestedRepos)) {
      hasSubfolder = true;
      hasUnlistedSubfolder = true;
    }
  }
  return { repos, hasUnlistedSubfolder, hasSubfolder };
}

/** Repository roots strictly inside `cwd`, using OS-appropriate path normalization. */
export function nestedReposUnder(cwd: string, repoRoots: readonly string[]): string[] {
  const normCwd = normalizeFolder(cwd);
  if (!normCwd || !repoRoots.length) return [];
  return repoRoots.map(normalizeFolder).filter((repo) => !!repo && under(normCwd, repo));
}

/**
 * When a session's `cwd` is a non-git parent folder containing nested repositories/worktrees,
 * narrows the `find_symbols_named` lookup root(s) to the repository(ies) active in the current
 * reply/turn (or most recent prior turn). Avoids both sibling-worktree noise and the per-name
 * backend cap truncating the active checkout behind alphabetically earlier checkouts.
 */
export function contextLookupRoots(
  plan: SymbolLookupPlan,
  cwd: string,
  replyPaths: readonly string[],
  conversation: ConversationContext,
  repoRoots: readonly string[],
): string[] {
  if (!plan.within) return [];
  if (plan.remapTo || !repoRoots.length) return [plan.within];
  const normCwd = normalizeFolder(cwd);
  if (!normCwd || !sameFolder(plan.within, normCwd)) return [plan.within];
  const normalizedRepos = repoRoots.map(normalizeFolder).filter(Boolean);
  if (ownerRepo(normCwd, normalizedRepos)) return [plan.within];
  const nestedRepos = normalizedRepos.filter((repo) => under(normCwd, repo));
  if (!nestedRepos.length) return [plan.within];

  const currentPaths = [...replyPaths, ...conversation.currentTurn.flat()];
  const current = inspectReposInPaths(currentPaths, normCwd, nestedRepos);
  if (current.hasSubfolder) {
    if (!current.hasUnlistedSubfolder && current.repos.length >= 1 && current.repos.length <= MAX_SCOPED_REPOS) {
      return current.repos;
    }
    return [plan.within];
  }

  for (const tier of conversation.priorTurns) {
    const prior = inspectReposInPaths(tier, normCwd, nestedRepos);
    if (!prior.hasSubfolder) continue;
    if (!prior.hasUnlistedSubfolder && prior.repos.length >= 1 && prior.repos.length <= MAX_SCOPED_REPOS) {
      return prior.repos;
    }
    return [plan.within];
  }

  return [plan.within];
}

/** Runs `lookupSymbols` across one or more folders and merges unique matches per name. */
export function lookupSymbolsAcross(
  folders: readonly string[],
  names: Iterable<string>,
): Map<string, Promise<SymbolMatch[]>> {
  const uniqueFolders = [...new Set(folders.map(normalizeFolder).filter(Boolean))];
  const wanted = [...new Set(names)];
  if (!uniqueFolders.length) return new Map(wanted.map((name) => [name, Promise.resolve([])]));
  if (uniqueFolders.length === 1) return lookupSymbols(uniqueFolders[0]!, wanted);
  const perFolder = uniqueFolders.map((folder) => lookupSymbols(folder, wanted));
  const merged = new Map<string, Promise<SymbolMatch[]>>();
  for (const name of wanted) {
    merged.set(
      name,
      Promise.all(perFolder.map((map) => map.get(name)!)).then((groups) => {
        const out: SymbolMatch[] = [];
        const seen = new Set<string>();
        for (const group of groups) {
          for (const item of group) {
            const key = `${compareKey(ipcPath(item.path))}:${item.range.start.line}:${item.range.start.col}:${item.kind}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(item);
          }
        }
        return out;
      }),
    );
  }
  return merged;
}

/** The index's symbols named exactly each of `names` inside `within`; one request for the names not asked before. */
export function lookupSymbols(within: string, names: Iterable<string>): Map<string, Promise<SymbolMatch[]>> {
  const key = normalizeFolder(within);
  const wanted = new Set(names);
  if (!key) {
    return new Map([...wanted].map((name) => [name, Promise.resolve([])]));
  }
  ensureAnswersSubscription();
  let known = answers.get(key);
  if (known) {
    answers.delete(key);
  } else {
    if (answers.size >= MAX_FOLDERS) answers.delete(answers.keys().next().value!);
    known = new Map<string, Promise<SymbolMatch[]>>();
  }
  answers.set(key, known);
  const result = new Map<string, Promise<SymbolMatch[]>>();
  const missing: string[] = [];
  for (const name of wanted) {
    const hit = known.get(name);
    if (hit) result.set(name, hit);
    else missing.push(name);
  }
  if (missing.length) {
    const asked = known;
    const found = call(commands.findSymbolsNamed(missing, key)).catch(() => {
      // Asked again next time: a failed request says nothing about the names.
      for (const name of missing) if (asked.get(name) === result.get(name)) asked.delete(name);
      return [];
    });
    for (const name of missing) {
      const promise = found.then((symbols) => symbols.filter((symbol) => symbol.name === name));
      result.set(name, promise);
      if (known.size >= NAMES_PER_FOLDER) known.delete(known.keys().next().value!);
      known.set(name, promise);
    }
  }
  return result;
}

/** Narrows `symbols` by each preference in turn, skipping one that would leave nothing. */
function preferred(symbols: SymbolMatch[], ...preferences: Array<(symbol: SymbolMatch) => boolean>): SymbolMatch[] {
  return preferences.reduce((pool, prefers) => {
    const narrowed = pool.filter(prefers);
    return narrowed.length ? narrowed : pool;
  }, symbols);
}

export interface SymbolTargetContext {
  /** Paths (files or folders) mentioned in the current reply, resolved against `cwd`. */
  replyPaths?: readonly string[];
  /** Ordered context-path tiers from closest to farthest (current turn, then prior turns newest first). */
  tiers?: readonly (readonly string[])[];
  /** Known VCS repository / worktree roots from `vcsRoots()`. */
  repoRoots?: readonly string[];
}

/**
 * Infers each candidate's checkout root when sibling copies under `cwd` define the same symbol
 * at the same relative path of at least 2 segments (e.g. `.../src-tauri/src/remote_dev.rs`).
 * Handles hidden/unlisted worktrees (like `.dogfood-worktree` or `.local/wt-*`) that `vcsRoots` skips.
 */
function inferredCheckoutRoots(pool: readonly SymbolMatch[], cwd: string): Map<SymbolMatch, string> {
  const fold = isWindowsPath(cwd);
  const segKey = (seg: string) => (fold ? seg.toLowerCase() : seg);
  const entries = pool
    .map((symbol) => {
      const rel = relativeUnder(cwd, symbol.path);
      return rel ? { symbol, rel, segs: rel.split("/") } : null;
    })
    .filter((entry): entry is { symbol: SymbolMatch; rel: string; segs: string[] } => !!entry);

  const roots = new Map<SymbolMatch, string>();
  for (let i = 0; i < entries.length; i++) {
    const a = entries[i]!;
    let bestSuffix = 0;
    for (let j = 0; j < entries.length; j++) {
      if (i === j) continue;
      const b = entries[j]!;
      if (compareKey(a.rel) === compareKey(b.rel)) continue;
      let common = 0;
      while (
        common < a.segs.length - 1 &&
        common < b.segs.length - 1 &&
        segKey(a.segs[a.segs.length - 1 - common]!) === segKey(b.segs[b.segs.length - 1 - common]!)
      ) {
        common++;
      }
      if (common > bestSuffix) bestSuffix = common;
    }
    if (bestSuffix >= 2) {
      roots.set(a.symbol, joinFolder(cwd, a.segs.slice(0, a.segs.length - bestSuffix).join("/")));
    }
  }
  return roots;
}

/**
 * The definitions `ref` names among `symbols` (same name, kind, container and file), preferring:
 * 1. a file named in the reply,
 * 2. a file touched/mentioned in the current turn or recent prior turns,
 * 3. the active repository / worktree root (from `vcsRoots`, or duplicate-checkout prefix inference
 *    for unlisted worktrees in a parent folder),
 * 4. the task's folder `cwd`.
 */
export function symbolTargets(
  ref: SymbolRef,
  symbols: readonly SymbolMatch[],
  mentioned: readonly string[],
  cwd: string,
  context?: SymbolTargetContext,
): SymbolMatch[] {
  const exact = symbols.filter(
    (symbol) =>
      symbol.name === ref.name &&
      ref.kinds.includes(symbol.kind) &&
      (!ref.container || symbol.container?.split(/\.|::/).pop() === ref.container) &&
      (!ref.file || matchesPath(symbol.path, ref.file)),
  );
  if (exact.length <= 1) return exact;

  let pool = preferred(exact, (symbol) => mentioned.some((path) => matchesPath(symbol.path, path)));
  if (pool.length <= 1) return pool;

  const tiers = context?.tiers ?? [];
  for (const tier of tiers) {
    pool = preferred(pool, (symbol) => tier.some((path) => matchesPath(symbol.path, path)));
    if (pool.length <= 1) return pool;
  }

  const normCwd = normalizeFolder(cwd);
  const repoRoots = (context?.repoRoots ?? []).map(normalizeFolder).filter(Boolean);
  const enclosingRepo = normCwd ? ownerRepo(normCwd, repoRoots) : null;
  const nestedRepos = normCwd ? repoRoots.filter((repo) => under(normCwd, repo)) : [];
  const allTiers: readonly (readonly string[])[] = [
    ...(context?.replyPaths?.length ? [context.replyPaths] : mentioned.length ? [mentioned] : []),
    ...tiers,
  ];

  if (repoRoots.length && allTiers.length) {
    for (const tier of allTiers) {
      const resolved = resolveContextPaths(tier, normCwd);
      const tierRepos = new Set<string>();
      let hasUnlistedSubfolder = false;
      for (const path of resolved) {
        const repo = ownerRepo(path, repoRoots);
        if (repo) {
          tierRepos.add(repo);
        } else if (normCwd && inSubfolderUnder(normCwd, path, nestedRepos)) {
          hasUnlistedSubfolder = true;
        }
      }
      if (tierRepos.size > 0 && !hasUnlistedSubfolder) {
        const narrowed = pool.filter((symbol) => {
          const repo = ownerRepo(symbol.path, repoRoots);
          return !!repo && tierRepos.has(repo);
        });
        if (narrowed.length) {
          pool = narrowed;
          break;
        }
      } else if (hasUnlistedSubfolder) {
        break;
      }
    }
  }
  if (pool.length <= 1) return pool;

  if (!enclosingRepo && normCwd && allTiers.length) {
    const candidateRepos = new Set(pool.map((symbol) => ownerRepo(symbol.path, repoRoots)).filter(Boolean));
    const allInOneKnownRepo = candidateRepos.size === 1 && pool.every((symbol) => !!ownerRepo(symbol.path, repoRoots));
    if (!allInOneKnownRepo) {
      const checkoutRoots = inferredCheckoutRoots(pool, normCwd);
      const distinctRoots = new Set([...checkoutRoots.values()].map(compareKey));
      if (distinctRoots.size >= 2) {
        for (const tier of allTiers) {
          const inCwd = resolveContextPaths(tier, normCwd).filter((path) => under(normCwd, path));
          if (!inCwd.length) continue;
          const narrowed = pool.filter((symbol) => {
            const root = checkoutRoots.get(symbol);
            return !!root && inCwd.some((path) => sameFolder(root, path) || under(root, path));
          });
          if (narrowed.length) {
            pool = narrowed;
            break;
          }
        }
      }
    }
  }

  return preferred(pool, (symbol) => under(normCwd, symbol.path));
}

/**
 * `symbol` as the task sees it: a task in a worktree (outside `sourceRoot`, or inside it
 * with `isolation === "worktree"`) maps the same file under its own folder `cwd`.
 */
export function inTaskFolder(
  symbol: SymbolMatch,
  sourceRoot: string,
  cwd: string,
  isolation?: "local" | "worktree",
): SymbolMatch {
  const from = normalizeFolder(sourceRoot);
  const to = normalizeFolder(cwd);
  if (!from || !to || sameFolder(from, to)) return symbol;
  if (under(to, symbol.path)) return symbol;
  if (isolation !== "worktree" && under(from, to)) return symbol;
  const rel = relativeUnder(from, symbol.path) ?? symbol.relPath.replace(/^\/+/, "");
  return { ...symbol, path: joinFolder(to, rel), relPath: rel };
}

function ensureWorktreesSubscription() {
  if (worktreesSubscribed || typeof onIdeEvent !== "function") return;
  try {
    onIdeEvent("projectRootsChanged", () => worktreesCache.clear());
    onIdeEvent("vcsChanged", (event) => {
      const changed = normalizeFolder(event.root);
      for (const key of worktreesCache.keys()) {
        if (sameFolder(key, changed)) worktreesCache.delete(key);
      }
    });
    worktreesSubscribed = true;
  } catch {
    // Ignore when running under mockIPC without Tauri window metadata.
  }
}

/**
 * Linked Git worktree paths for `sourceRoot`, cached per repository root.
 * Lets fallback remapping skip attached sibling worktrees without excluding ordinary nested members,
 * while preserving failure status (`ok: false`) when `vcsWorktrees` rejects.
 */
export function lookupLinkedWorktrees(sourceRoot: string): Promise<LinkedWorktreesResult> {
  const key = normalizeFolder(sourceRoot);
  if (!key || !isTauri() || typeof commands.vcsWorktrees !== "function") {
    return Promise.resolve({ ok: true, worktrees: [] });
  }
  ensureWorktreesSubscription();
  const cached = worktreesCache.get(key);
  if (cached) {
    worktreesCache.delete(key);
    worktreesCache.set(key, cached);
    return cached;
  }
  if (worktreesCache.size >= MAX_WORKTREE_CACHES) worktreesCache.delete(worktreesCache.keys().next().value!);
  const req = call(commands.vcsWorktrees(key)).then(
    (trees) => {
      if (!Array.isArray(trees)) {
        worktreesCache.delete(key);
        return { ok: true, worktrees: [] };
      }
      return {
        ok: true,
        worktrees: trees
          .filter((tree) => tree && !tree.main && !tree.prunable && typeof tree.path === "string")
          .map((tree) => normalizeFolder(tree.path))
          .filter(Boolean),
      };
    },
    () => {
      worktreesCache.delete(key);
      return { ok: false, worktrees: [] };
    },
  );
  worktreesCache.set(key, req);
  return req;
}

/**
 * Maps indexed `symbols` into the task's folder according to `plan`.
 * When `plan.remapTo` itself contains indexed hits (for example an attached nested worktree),
 * those direct hits win over remapped hits from `plan.sourceRoot`. Hits from other known
 * linked worktrees under `plan.sourceRoot` are excluded before fallback remapping while ordinary
 * tracked subfolders/members stay eligible.
 */
export function symbolsForTask(
  symbols: readonly SymbolMatch[],
  plan: SymbolLookupPlan,
  linkedWorktrees: readonly string[] = [],
  unverifiedNestedMembers: readonly string[] = [],
): SymbolMatch[] {
  if (!plan.remapTo) return [...symbols];
  const direct = symbols.filter((symbol) => under(plan.remapTo!, symbol.path));
  if (direct.length) return direct;
  const excluded: string[] = [...(plan.excludeFromRemap ?? [])];
  for (const wt of [...linkedWorktrees, ...unverifiedNestedMembers]) {
    const norm = normalizeFolder(wt);
    if (!norm || !under(plan.sourceRoot, norm)) continue;
    if (sameFolder(norm, plan.remapTo) || under(norm, plan.remapTo)) continue;
    excluded.push(norm);
  }
  const filtered = symbols.filter((symbol) => {
    if (excluded.some((root) => under(root, symbol.path))) return false;
    const rel = relativeUnder(plan.sourceRoot, symbol.path);
    if (!rel) return true;
    const key = isWindowsPath(plan.sourceRoot) ? rel.toLowerCase() : rel;
    return !AGENT_WORKTREE_DIRS.some((dir) => key === dir || key.startsWith(`${dir}/`));
  });
  return filtered.map((symbol) => inTaskFolder(symbol, plan.sourceRoot, plan.remapTo!, "worktree"));
}
