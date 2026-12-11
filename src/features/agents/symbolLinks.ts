/**
 * Symbol links in agent replies: the names a reply shows are looked up in the symbol index
 * in one batch, and each name only once per task folder.
 */
import { call, commands, type SymbolMatch } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import type { SymbolRef } from "./conversation";

/** Index answers by the folder they were asked in, then by name. */
const answers = new Map<string, Map<string, Promise<SymbolMatch[]>>>();
const NAMES_PER_FOLDER = 2000;
const MAX_FOLDERS = 16;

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
  const sym = compareKey(ipcPath(symbolPath));
  const raw = compareKey(ipcPath(mentionedPath));
  if (!sym || !raw) return false;
  if (sym === raw) return true;
  const tail = raw.replace(/^(?:\/|\.\/)+/, "");
  return !!tail && sym.endsWith(`/${tail}`);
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
}

export interface SymbolLookupPlan {
  /** Folder passed as `within` to `find_symbols_named` (empty when no folder is known). */
  within: string;
  /** Indexed root that returned symbols belong to, used to remap into a worktree `cwd`. */
  sourceRoot: string;
}

/**
 * Decides which indexed folder to query and which source root to remap from for an agent session:
 * - Worktree tasks (`isolation === "worktree"`) query their owning `taskProjectRoot` (or window root)
 *   so excluded/external worktrees resolve against their own repo without picking up sibling worktrees.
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
    return { within: sourceRoot, sourceRoot };
  }
  if (scope.isolation === "worktree") {
    const sourceRoot = taskRoot || memberForCwd || windowRoot || cwd;
    return { within: sourceRoot, sourceRoot };
  }
  if (memberForCwd) {
    return { within: cwd, sourceRoot: memberForCwd };
  }
  const sourceRoot = taskRoot || windowRoot || cwd;
  if (sourceRoot && (sameFolder(sourceRoot, cwd) || under(sourceRoot, cwd))) {
    return { within: cwd, sourceRoot };
  }
  return { within: sourceRoot, sourceRoot };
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
  if (isolation !== "worktree" && under(from, to)) return symbol;
  const rel = relativeUnder(from, symbol.path) ?? symbol.relPath.replace(/^\/+/, "");
  return { ...symbol, path: joinFolder(to, rel), relPath: rel };
}
