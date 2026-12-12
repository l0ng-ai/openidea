/**
 * Symbol links in agent replies: the names a reply shows are looked up in the symbol index
 * in one batch, and each name only once per task folder.
 */
import { call, commands, isTauri, onIdeEvent, type SymbolMatch } from "@/platform/ipc";
import type { RootFolder } from "@/platform/languageSettings";
import { ipcPath } from "@/platform/paths";
import type { SymbolRef } from "./conversation";

/** Index answers by the folder they were asked in, then by name. */
const answers = new Map<string, Map<string, Promise<SymbolMatch[]>>>();
const NAMES_PER_FOLDER = 2000;
const MAX_FOLDERS = 16;

/** Linked Git worktree paths per source repository root, cached for fallback remap filtering. */
const worktreesCache = new Map<string, Promise<LinkedWorktreesResult>>();
const MAX_WORKTREE_CACHES = 8;
let worktreesSubscribed = false;

export interface LinkedWorktreesResult {
  /** False only when `vcsWorktrees` rejected, distinguishing enumeration failure from an empty list. */
  ok: boolean;
  worktrees: string[];
}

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

/** The index's symbols named exactly each of `names` inside `within`; one request for the names not asked before. */
export function lookupSymbols(within: string, names: Iterable<string>): Map<string, Promise<SymbolMatch[]>> {
  const key = normalizeFolder(within);
  const wanted = new Set(names);
  if (!key) {
    return new Map([...wanted].map((name) => [name, Promise.resolve([])]));
  }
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
    const found = call(commands.findSymbolsNamed(missing, key)).catch(() => []);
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

/**
 * The definitions `ref` names among `symbols` (same name, kind, container and file), the
 * ones in a file the reply names first, then the ones in the task's folder `cwd`.
 */
export function symbolTargets(
  ref: SymbolRef,
  symbols: readonly SymbolMatch[],
  mentioned: readonly string[],
  cwd: string,
): SymbolMatch[] {
  const exact = symbols.filter(
    (symbol) =>
      symbol.name === ref.name &&
      ref.kinds.includes(symbol.kind) &&
      (!ref.container || symbol.container?.split(/\.|::/).pop() === ref.container) &&
      (!ref.file || matchesPath(symbol.path, ref.file)),
  );
  return preferred(
    exact,
    (symbol) => mentioned.some((path) => matchesPath(symbol.path, path)),
    (symbol) => under(cwd, symbol.path),
  );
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
