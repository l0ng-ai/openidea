/** Git log tool window state: filters, paged commits, graph, selection. */
import { commitKey, commitRepo, mergeRepoLogs, type RepoCommit } from "./multiRoot";
import { create } from "zustand";
import { useContext } from "react";
import { LogIdContext } from "./logContext";
import { setContext } from "@/platform/context";
import { maybeEditorService, notifications } from "@/workbench/contributions";
import { useFormFactor } from "@/platform/formFactor";
import { tx } from "@/platform/i18n";
import type { Branch, BranchInfo, Commit, LogQuery } from "@/bindings";
import { call, commands, nextRequestId, onIdeEvent, type RequestId } from "@/platform/ipc";
import { workflowSettings } from "@/platform/workflowSettings";
import {
  logOptions,
  parseLogOptions,
  setActiveLogOptions,
  setLogOptions,
  useLogOptions,
  withApplicationLogOptions,
  type LogOptions,
} from "./logOptions";
import { clearConsole, errorMessage } from "./ops";
import {
  branchLines,
  cachedGitBranches,
  cachedGitTags,
  currentRepo,
  currentRepoRoot,
  knownGitBranches,
  repoName,
  repoOf,
  tagLines,
  useVcs,
  vcsKindOf,
} from "./store";
import { chooseLogCommit } from "./CommitChooser";
import { presentLogGraph } from "./logPresentation";
import { toggleBookmark, updateBookmarks, useBookmarks } from "@/features/search/bookmarks/store";
import { commitBookmarkPath, parseCommitBookmark } from "./logBookmarks";
import { authorLabel, baseName, stripSlash } from "./model";
import { chooseRepositoryRevision } from "./RevisionChooser";
import { expandLogAuthors, fetchLogUsers, forgetLogUsers } from "./log/logUsers";

/** Date filter: commits made (committer time) after / before the given times (epoch ms). */
export interface LogDateFilter {
  after: number | null;
  before: number | null;
  label: string;
}

/** User filter entry standing for the current Git user (`user.name` / `user.email`). */
export const ME = "me";

interface LogBranchTarget {
  ref: string;
  repo?: string;
  /** Unambiguous full ref (e.g. `refs/heads/release`) when tags have not been loaded yet. */
  fullRef?: string;
}

export interface LogFilters {
  /** Branches / revisions to show; empty = all. */
  branches: string[];
  /** Refs activated in the Branches pane; a missing repo targets all repositories. */
  branchTargets?: LogBranchTarget[];
  repositories?: string[];
  /** Author names or emails (any matches); `ME` = the current user. */
  authors: string[];
  text: string;
  /** `text` is a regular expression / matches case-sensitively. */
  regex: boolean;
  matchCase: boolean;
  /** Absolute path (file or directory). */
  path: string | null;
  paths?: string[];
  range?: string | null;
  /** Revision ranges per repository root, instead of `range` (Update Info: what an update brought in). */
  repoRanges?: Record<string, string>;
  date: LogDateFilter | null;
}

interface LogState {
  filters: LogFilters;
  commits: RepoCommit[];
  loading: boolean;
  done: boolean;
  error: string | null;
  /** Lead selection. */
  selected: string | null;
  /** Every selected commit id (includes `selected`), in selection order. */
  selection: string[];
  /** Content tab of the Git tool window (a `GitTab`, or the id of a log tab). */
  tab: string;
  /** Closable log tabs (History: file, Log: branch) next to the main Log. */
  logTabs: LogTab[];
  /** The log tab whose commits / filters / selection the store holds ("log" or a `logTabs` id). */
  shownLog: string;
  /** Repository whose branch filter is settled (default or chosen); null until then. */
  branchScope: string | null;
  /** Bumped to ask the list to scroll the selection into view. */
  revealTick: number;
  /**
   * One-shot: a navigation (blame click) that selected `id` also wants the changes browser to
   * preselect `path` (the annotated file, absolute) once that commit's files load.
   */
  revealFile: { id: string; path: string } | null;
  /** The current user (`user.email`, else `user.name`), for View Options › Highlight › My Commits. */
  user: string | null;
  generation: number;
  viewsVersion: number;
  seek: { repo: string | null; id: string } | null;
  bookmarks: Record<string, string>;
  fragments: LogFragments;
  cherryHighlight: {
    source: string;
    unmatched: ReadonlyMap<string | null, ReadonlySet<string>> | null;
  } | null;
}

interface LogFragments {
  expanded: ReadonlySet<string>;
  collapsed: ReadonlySet<string>;
  merges: ReadonlySet<string>;
}

const emptyFragments = (): LogFragments => ({ expanded: new Set(), collapsed: new Set(), merges: new Set() });

function parseFragments(value: unknown): LogFragments {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const ids = (value: unknown) =>
    new Set((Array.isArray(value) ? (value as unknown[]) : []).filter((id): id is string => typeof id === "string"));
  return { expanded: ids(raw.expanded), collapsed: ids(raw.collapsed), merges: ids(raw.merges) };
}

/** A log tab of its own (IDEA's "History: file" / "Log: branch" tabs): its own filters and view. */
export interface LogTab {
  id: string;
  kind: "history" | "folders" | "branch" | "log" | "external" | "update";
  /** What it shows (the file path, the folders' names or the branch); opening the same again selects the tab. */
  target: string;
  /** The commit a "history" tab ends at (History Up to Here), while its Branch filter is that commit. */
  revision?: string;
  repo?: string | null;
  repositories?: string[];
  /**
   * The repository a branch tab was opened for, when the tab covers every repository with the
   * Paths filter preset to it: opening that branch again selects the tab.
   */
  branchRepo?: string;
  location?: "toolWindow" | "editor";
  readOnly?: boolean;
  comparison?: { from: string; to: string };
}

export const PAGE = 300;
/** A phone shows a dozen rows and loads them over its link: a page is what a flick scrolls past. */
export const PHONE_PAGE = 50;
const onPhone = () => useFormFactor.getState().formFactor === "phone";
const pageSize = () => (onPhone() ? PHONE_PAGE : PAGE);
/** How many rows before the end the next page is requested: on a phone, not before the user scrolls. */
export const prefetchRows = () => (onPhone() ? PHONE_PAGE / 2 : PAGE);

export const emptyFilters = (): LogFilters => ({
  branches: [],
  authors: [],
  text: "",
  regex: false,
  matchCase: false,
  path: null,
  date: null,
});

/** The Repository filter after clicking `repo`: added when unchecked, removed when checked (none = all). */
export function toggleRepository(selected: readonly string[] | undefined, repo: string): string[] {
  const cur = selected ?? [];
  return cur.includes(repo) ? cur.filter((r) => r !== repo) : [...cur, repo];
}

export function logPathRepository(path: string, roots: readonly string[]): string | null {
  const normalized = stripSlash(path);
  return roots.includes(normalized) ? normalized : repoOf(normalized, roots);
}

export function scopedLogRepositories<T extends string | null>(
  repositories: readonly T[],
  filters: Pick<LogFilters, "path" | "paths" | "repositories">,
  ownerRoots: readonly string[],
): T[] {
  const paths = filters.path ? [filters.path] : filters.paths;
  const pathRoots = paths?.length ? new Set(paths.map((path) => logPathRepository(path, ownerRoots))) : null;
  return repositories.filter(
    (repo) =>
      (!pathRoots || pathRoots.has(repo)) &&
      (!filters.repositories?.length || (repo !== null && filters.repositories.includes(repo))),
  );
}

/** Any filter other than the text field's toggles is set. */
export function hasFilters(f: LogFilters): boolean {
  return !!(
    f.repositories?.length ||
    f.branches.length ||
    f.authors.length ||
    f.text ||
    f.path ||
    f.paths?.length ||
    f.range ||
    f.date
  );
}

/** `ME` replaced by the current user's email (or name); duplicates and blanks dropped. */
export function resolveAuthors(authors: readonly string[], me: string | null): string[] {
  const out = authors.map((a) => (a === ME ? (me ?? "") : a).trim()).filter(Boolean);
  return [...new Set(out)];
}

/** The commit's time falls inside the date filter. */
export function inDateRange(timeMs: number, d: LogDateFilter | null): boolean {
  if (!d) return true;
  return (d.after == null || timeMs >= d.after) && (d.before == null || timeMs < d.before);
}

/** Label of a custom date range: `after 2024-01-01`, `until …`, or `a – b` (`before` is exclusive). */
export function dateRangeLabel(after: number | null, before: number | null): string {
  const day = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const lastDay = (ms: number) => day(new Date(ms).setDate(new Date(ms).getDate() - 1));
  if (after != null && before != null) return `${day(after)} – ${lastDay(before)}`;
  if (after != null) return `after ${day(after)}`;
  if (before != null) return `until ${lastDay(before)}`;
  return "";
}

let me: { repo: string | null; value: Promise<string | null> } | null = null;

/** The current Git user for the "me" filter: `user.email`, else `user.name`. */
function currentUser(): Promise<string | null> {
  const repo = currentRepo();
  if (me?.repo !== repo) {
    const get = (key: string) => call(commands.vcsConfigGet(repo, key)).catch(() => null);
    me = { repo, value: get("user.email").then(async (email) => email || (await get("user.name"))) };
  }
  return me.value;
}

const initialLog = (): Omit<LogState, "generation" | "viewsVersion"> => ({
  filters: emptyFilters(),
  seek: null,
  commits: [],
  loading: false,
  done: false,
  error: null,
  selected: null,
  selection: [],
  tab: "log",
  logTabs: [],
  shownLog: "log",
  branchScope: null,
  revealTick: 0,
  revealFile: null,
  user: null,
  bookmarks: {},
  fragments: emptyFragments(),
  cherryHighlight: null,
});

export const useRootGitLog = create<LogState>(() => ({ ...initialLog(), generation: 0, viewsVersion: 0 }));
export const useGitLog = Object.assign(function useScopedGitLog<T>(selector: (state: LogState) => T): T {
  const id = useContext(LogIdContext);
  return useRootGitLog((state) => selector(id && state.shownLog !== id ? { ...state, ...parked.get(id) } : state));
}, useRootGitLog);

/**
 * The refs the log shows: the remembered ones that still exist, else `HEAD` (the
 * current branch, followed across checkouts). An empty list is a real choice: all branches.
 */
export function resolveLogBranches(remembered: readonly string[] | undefined, branches: readonly string[]): string[] {
  if (remembered === undefined) return ["HEAD"];
  if (!remembered.length) return [];
  const valid = remembered.filter((ref) => ref === "HEAD" || branches.includes(ref));
  return valid.length ? valid : ["HEAD"];
}

const branchMemoryKey = (repo: string) => `openidea.vcs.logBranches:${repo}`;

/** The main Log's branch filter last chosen for `repo`; undefined when none was. */
export function rememberedLogBranches(repo: string): string[] | undefined {
  try {
    const raw = localStorage.getItem(branchMemoryKey(repo));
    const v: unknown = raw ? JSON.parse(raw) : undefined;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
  } catch {
    return undefined;
  }
}

function rememberLogBranches(repo: string, branches: readonly string[]) {
  try {
    localStorage.setItem(branchMemoryKey(repo), JSON.stringify(branches));
  } catch {
    // Storage unavailable: the choice lasts for the session only.
  }
}

/**
 * Settles the main Log's branch filter for the selected repository: its last
 * choice, else the current branch. False when it was already settled or when a
 * remembered non-HEAD branch still waits for the branch list to confirm it exists.
 */
export function initLogBranchFilter(): boolean {
  const s = useGitLog.getState();
  const vcs = useVcs.getState();
  if (vcs.roots.length !== 1) return false;
  const repo = currentRepoRoot();
  if (s.shownLog !== "log" || !repo || s.branchScope === repo) return false;
  const remembered = rememberedLogBranches(repo);
  const currentHead = vcs.heads[repo]?.head ?? vcs.branch?.head ?? null;
  if (!vcs.branchesLoaded) {
    // Settle immediately when the branch list cannot change the answer (default HEAD,
    // explicit All, HEAD-only, or the already-known current branch).
    if (
      remembered !== undefined &&
      remembered.length > 0 &&
      !remembered.every((r) => r === "HEAD" || r === currentHead)
    ) {
      return false;
    }
    const next = remembered === undefined ? ["HEAD"] : remembered;
    useGitLog.setState({ filters: { ...s.filters, branches: next, branchTargets: undefined }, branchScope: repo });
    return true;
  }
  const names = vcs.branches.filter((b) => !b.name.endsWith("/HEAD")).map((b) => b.name);
  const next = resolveLogBranches(remembered, names);
  useGitLog.setState({ filters: { ...s.filters, branches: next, branchTargets: undefined }, branchScope: repo });
  return true;
}

/** Whether the main Log's remembered branches still wait for the branch list ({@link initLogBranchFilter}). */
export function logBranchFilterPending(): boolean {
  const s = useGitLog.getState();
  const vcs = useVcs.getState();
  const repo = currentRepoRoot();
  return vcs.roots.length === 1 && !vcs.branchesLoaded && s.shownLog === "log" && !!repo && s.branchScope !== repo;
}

/** The Branch filter's setter: a choice in the main Log is remembered for the repository. */
export function setLogBranches(branches: readonly string[]) {
  const state = useGitLog.getState();
  if (state.logTabs.find((tab) => tab.id === state.shownLog)?.comparison) return;
  useGitLog.setState({ seek: null });
  const ranges = branches.filter((b) => b.includes(".."));
  const s = useGitLog.getState();
  rememberRecentFilters(s.filters);
  const repo = s.shownLog === "log" ? currentRepoRoot() : null;
  useGitLog.setState({
    ...filterPatch(s, {
      ...s.filters,
      branches: branches.filter((b) => !b.includes("..")),
      branchTargets: undefined,
      range: ranges.length ? ranges.join("\n") : null,
    }),
    ...(repo ? { branchScope: repo } : {}),
  });
  if (repo) rememberLogBranches(repo, branches);
  void reloadLog();
}

/**
 * Follows a branch rename in `repo`: the Branch filter of every open view, the choice
 * remembered for the repository and "Log: branch" tabs keep tracking the branch
 * under its new name instead of filtering an unknown revision. A view or tab scoped to
 * other repositories keeps its branch of the same name.
 */
export function renameBranchInLogFilters(repo: string, from: string, to: string) {
  // git's longer names for the branch where another ref shares its name (the Branches pane's filter).
  const forms = (name: string) => [name, `heads/${name}`, `refs/heads/${name}`];
  const rename = (branches: readonly string[]) => branches.map((b) => forms(to)[forms(from).indexOf(b)] ?? b);
  const remembered = rememberedLogBranches(repo);
  if (remembered?.includes(from)) rememberLogBranches(repo, rename(remembered));
  // Linked worktrees share their main repository's branches. A repository the project does not
  // list (an external log) may be one of them, so only a listed one counts as another repository.
  const { roots: listed, branchRoots } = useVcs.getState();
  const group = (root: string) => branchRoots[root] ?? root;
  const owns = (root: string) => group(root) === group(repo);
  const isListed = (root: string) => listed.includes(root) || root in branchRoots;
  // A repository no longer listed (its mapping removed meanwhile) can't be told apart: as before.
  const other = (root: string) => isListed(repo) && isListed(root) && !owns(root);
  const tabRoots = (tab: LogTab | undefined) =>
    tab?.repositories?.length ? tab.repositories : tab?.repo ? [tab.repo] : [];
  const renamed = (filters: LogFilters, tab: LogTab | undefined): LogFilters | null => {
    if (!filters.branches.some((b) => forms(from).includes(b))) return null;
    // The repositories the view queries, as logRepositoryScope picks them.
    const roots = tabRoots(tab).length ? tabRoots(tab) : (filters.repositories ?? []);
    const queried = filters.repositories?.length ? roots.filter((r) => filters.repositories!.includes(r)) : roots;
    if (queried.length && queried.every(other)) return null;
    const renameOne = (name: string) => forms(to)[forms(from).indexOf(name)] ?? name;
    return {
      ...filters,
      branches: rename(filters.branches),
      ...(filters.branchTargets
        ? {
            branchTargets: filters.branchTargets.map((target) =>
              target.repo && other(target.repo)
                ? target
                : {
                    ...target,
                    ref: renameOne(target.ref),
                    ...(target.fullRef ? { fullRef: renameOne(target.fullRef) } : {}),
                  },
            ),
          }
        : {}),
    };
  };
  const s = useGitLog.getState();
  const tabOf = (id: string) => s.logTabs.find((t) => t.id === id);
  const shown = renamed(s.filters, tabOf(s.shownLog));
  if (shown) useGitLog.setState({ filters: shown });
  for (const [id, view] of parked) {
    const next = renamed(view.filters, tabOf(id));
    if (next) setViewState(id, { filters: next });
  }
  const follows = (t: LogTab) =>
    t.kind === "branch" &&
    t.target === from &&
    !(t.branchRepo ? other(t.branchRepo) : tabRoots(t).length && tabRoots(t).every(other));
  if (s.logTabs.some(follows))
    useGitLog.setState((l) => ({ logTabs: l.logTabs.map((t) => (follows(t) ? { ...t, target: to } : t)) }));
  if (shown) void reloadLog();
}

const loadPromises = new Map<string, Promise<void>>();
const pageRequests = new Map<string, Set<RequestId>>();
const cherryRequests = new Map<string, { repo: string | null; request: RequestId }[]>();
let generationSequence = 0;
const nextGeneration = () => (generationSequence = Math.max(generationSequence, useGitLog.getState().generation) + 1);

function cancelLogRequests(id?: string) {
  for (const view of cherryRequests.keys()) {
    if (!id || view === id) cancelCherryRequest(view);
  }
  for (const [view, requests] of pageRequests) {
    if (id && view !== id) continue;
    for (const request of requests) void commands.cancelRequest(request).catch(() => undefined);
    requests.clear();
    loadPromises.delete(view);
  }
}

/** What a log tab shows: the store fields swapped in and out when another log tab is selected. */
type LogView = Pick<
  LogState,
  | "filters"
  | "seek"
  | "commits"
  | "loading"
  | "done"
  | "error"
  | "selected"
  | "selection"
  | "revealTick"
  | "fragments"
  | "generation"
  | "cherryHighlight"
  | "user"
> & { options: LogOptions };

function freshView(filters: LogFilters): LogView {
  const { commits, loading, done, error, selected, selection, revealTick, fragments, user } = initialLog();
  return {
    filters,
    seek: null,
    commits,
    loading,
    done,
    error,
    selected,
    selection,
    revealTick,
    fragments,
    cherryHighlight: null,
    user,
    options: logOptions(),
    generation: nextGeneration(),
  };
}

/** Views of the log tabs not shown now. */
const parked = new Map<string, LogView>();
/** Log views whose loaded rows carry authors of an old mailmap: their next reload can't reuse them. */
const staleAuthors = new Set<string>();
/** HEAD state last loaded per log view + repository, so single-branch linear refreshes keep `onCurrentBranch` sound. */
const loadedHead = new Map<string, { head: string | null; headCommit: string | null }>();
/** False once an older `openidea-server` reports that `vcs_commit_refs` is unsupported for this session. */
let commitRefsSupported = true;
useVcs.subscribe?.((s, prev) => {
  if (!Object.keys(s.serverRefsKeys).length && Object.keys(prev.serverRefsKeys).length) {
    commitRefsSupported = true;
  }
});
let switchingLogView = false;

function currentView(): LogView {
  const {
    filters,
    commits,
    done,
    error,
    selected,
    selection,
    revealTick,
    fragments,
    loading,
    generation,
    seek,
    cherryHighlight,
    user,
  } = useGitLog.getState();
  return {
    filters,
    commits,
    loading,
    seek,
    generation,
    done,
    error,
    selected,
    selection,
    revealTick,
    fragments,
    cherryHighlight,
    user,
    options: logOptions(),
  };
}

export const isLogTab = (id: string, tabs: readonly LogTab[] = useGitLog.getState().logTabs) =>
  id === "log" || tabs.some((t) => t.id === id);

export function logState(id = useGitLog.getState().shownLog): LogState {
  const state = useGitLog.getState();
  return id === state.shownLog ? state : { ...state, ...parked.get(id), shownLog: id };
}

function setViewState(id: string, patch: Partial<LogState> | ((state: LogState) => Partial<LogState>)) {
  const update = typeof patch === "function" ? patch(logState(id)) : patch;
  if (id === useGitLog.getState().shownLog) useGitLog.setState(update);
  else if (parked.has(id)) {
    parked.set(id, { ...parked.get(id)!, ...update });
    useGitLog.setState((s) => ({ viewsVersion: s.viewsVersion + 1 }));
  }
}

/** Puts the view of log tab `id` into the store, parking the one shown. */
function showLogView(id: string) {
  const s = useGitLog.getState();
  if (s.shownLog === id) return;
  switchingLogView = true;
  try {
    parked.set(s.shownLog, currentView());
    const view = parked.get(id) ?? freshView(emptyFilters());
    parked.delete(id);
    const { options, ...state } = view;
    useGitLog.setState({ ...state, shownLog: id });
    setActiveLogOptions(options);
  } finally {
    switchingLogView = false;
  }
  saveLogSession(useVcs.getState().root);
  const view = logState(id);
  if (!view.commits.length && !view.done && !view.loading) void reloadLog();
}

export const focusLogView = (id: string) => showLogView(id);
export const parkedLogOptions = (id: string): LogOptions | undefined => parked.get(id)?.options;

export function ensureEditorLog(id: string, label: string, config?: Pick<LogTab, "comparison" | "repositories">) {
  if (useGitLog.getState().logTabs.some((t) => t.id === id)) return;
  const tab: LogTab = { id, kind: "log", target: label, location: "editor", ...config };
  const view = freshView(comparisonFilters(emptyFilters(), tab));
  parked.set(id, view);
  useGitLog.setState((s) => ({ logTabs: [...s.logTabs, tab] }));
}

function comparisonFilters(filters: LogFilters, tab: LogTab | undefined): LogFilters {
  const range = tab?.comparison;
  return range
    ? { ...filters, branches: [], branchTargets: undefined, range: `${range.from}..${range.to}`, repoRanges: undefined }
    : filters;
}

/** The folders a "folders" tab shows: those of its Paths filter, or whole repositories. */
function shownFolders({ path, paths, repositories }: Partial<LogFilters>): string[] {
  return path ? [path] : ((paths?.length ? paths : repositories) ?? []);
}

/** The history of a file or folders without its path is the log; several folders name their tab. */
function historyTab(tab: LogTab, filters: LogFilters): LogTab {
  if (tab.kind === "folders") {
    const shown = shownFolders(filters);
    const names = shown.length ? shown : useVcs.getState().roots;
    const target = names.map(baseName).join(", ");
    return shown.length && target === tab.target ? tab : { ...tab, kind: shown.length ? "folders" : "log", target };
  }
  if (tab.kind !== "history") return tab;
  if (!filters.path && !filters.paths?.length)
    return { ...tab, kind: "log", target: baseName(tab.repo ?? tab.target), revision: undefined };
  const upTo = filters.branches.length === 1 && !filters.range && !filters.repoRanges && filters.branches[0];
  return !tab.revision || upTo === tab.revision ? tab : { ...tab, revision: undefined };
}

/** New filters for the shown log, with its tab following them. */
function filterPatch(s: LogState, filters: LogFilters): Pick<LogState, "filters" | "logTabs"> {
  const tab = s.logTabs.find((t) => t.id === s.shownLog);
  const next = tab && historyTab(tab, filters);
  return { filters, logTabs: next === tab ? s.logTabs : s.logTabs.map((t) => (t === tab ? next! : t)) };
}

/** Selects a content tab of the Git tool window; a log tab brings its own filters and commits. */
export function selectGitTab(id: string) {
  if (isLogTab(id)) showLogView(id);
  useGitLog.setState({ tab: id });
}

let tabSeq = 0;

/**
 * The repository whose history Show History lists: a repository's own root (a submodule
 * folder included) is its own history, as in IDEA, not the folder's history in the
 * enclosing repository; any other path belongs to the innermost repository containing it.
 */
function historyRepo(target: string): string | null {
  return logPathRepository(target, useVcs.getState().roots);
}

export function openNewLogTab(location: LogTab["location"], source?: string | null) {
  const targets = new Set(useGitLog.getState().logTabs.map((tab) => tab.target));
  let number = 1;
  while (targets.has(String(number))) number++;
  if (source && isLogTab(source)) focusLogView(source);
  openLogTab("log", String(number), location);
}

/**
 * Opens (or selects) a log tab of its own, leaving the main Log and its filters as
 * they are: Show History for a file, Show Git Log for a branch. With `revision` a file's
 * history starts at that commit instead of covering every branch.
 */
export function openLogTab(
  kind: LogTab["kind"],
  target: string,
  location: LogTab["location"] = "toolWindow",
  repositories?: string[],
  initialFilters?: Partial<LogFilters>,
  revision?: string,
): string {
  const active = useGitLog.getState().logTabs.find((t) => t.id === useGitLog.getState().shownLog);
  repositories ??=
    (kind === "log" || kind === "branch") && active?.readOnly
      ? (active.repositories ?? (active.repo ? [active.repo] : undefined))
      : undefined;
  const repo =
    kind === "external"
      ? target
      : kind === "history"
        ? (historyRepo(target) ??
          active?.repositories?.find((repo) => target === repo || target.startsWith(`${repo}/`)) ??
          (active?.repo && target.startsWith(`${active.repo}/`) ? active.repo : null))
        : kind === "folders"
          ? null // each folder is looked up in the repository that owns it now
          : (active?.repo ?? (kind === "log" ? null : currentRepoRoot()));
  // In a project of several repositories a branch tab keeps all of them in the Paths filter,
  // preset to the branch's repository, so clearing filters shows the others.
  const branchRepo =
    kind === "branch" && !repositories?.length && !active?.readOnly && repo && useVcs.getState().roots.length > 1
      ? repo
      : undefined;
  const showsTarget = (id: string) => {
    const { path, paths } = logState(id).filters;
    const shown = path ? [path] : paths;
    return shown?.length === 1 && shown[0] === target;
  };
  const foldersKey = (filters: Partial<LogFilters>) => JSON.stringify(shownFolders(filters).toSorted());
  const reveal = (id: string) => {
    if (location === "editor" && maybeEditorService()) {
      showLogView(id);
      const label = kind === "log" ? tx`Log: ${target}` : target;
      void maybeEditorService()!.openInput({ kind: "git-log", key: `git-log:${id}`, data: { id, label } });
    } else selectGitTab(id);
  };
  const existing =
    kind !== "log" &&
    kind !== "update" &&
    useGitLog
      .getState()
      .logTabs.find(
        (t) =>
          t.kind === kind &&
          (t.location ?? "toolWindow") === location &&
          (kind !== "history" || (showsTarget(t.id) && t.revision === revision)) &&
          (kind === "folders"
            ? foldersKey(logState(t.id).filters) === foldersKey(initialFilters ?? {})
            : kind === "external" && repositories?.length
              ? JSON.stringify([...(t.repositories ?? (t.repo ? [t.repo] : []))].sort()) ===
                JSON.stringify([...repositories].sort())
              : t.target === target && (branchRepo ? t.branchRepo === branchRepo : !t.branchRepo && t.repo === repo)),
      );
  if (existing) {
    reveal(existing.id);
    return existing.id;
  }
  const id = `${kind}:${++tabSeq}`;
  const filters =
    kind === "log"
      ? { ...useGitLog.getState().filters, ...initialFilters }
      : {
          ...emptyFilters(),
          ...(kind === "history"
            ? { path: target, branches: revision ? [revision] : [] }
            : kind === "branch"
              ? { branches: [target], ...(branchRepo ? { repositories: [branchRepo] } : {}) }
              : {}),
          ...initialFilters,
        };
  const view = freshView(filters);
  if (kind === "history" || kind === "folders") view.options = { ...view.options, showOnlyAffected: true };
  parked.set(id, view);
  useGitLog.setState((s) => ({
    logTabs: [
      ...s.logTabs,
      {
        id,
        kind,
        target,
        ...(revision ? { revision } : {}),
        repo: repositories?.length || branchRepo ? null : repo,
        repositories,
        ...(branchRepo ? { branchRepo } : {}),
        location,
        readOnly: kind === "external" || (kind !== "folders" && active?.readOnly === true),
      },
    ],
  }));
  reveal(id);
  return id;
}

/** Show History of several folders, or of several repositories: a log filtered by them, as in IDEA. */
export function openFoldersHistory(paths: string[]): string {
  const { roots } = useVcs.getState();
  const filters = paths.every((path) => roots.includes(path)) ? { repositories: paths } : { paths };
  return openLogTab("folders", paths.map(baseName).join(", "), "toolWindow", undefined, filters);
}

/** Closes a log tab; when it was shown, the main Log comes back. */
export function closeLogTab(id: string) {
  const s = useGitLog.getState();
  if (!s.logTabs.some((t) => t.id === id)) return;
  if (s.shownLog === id) showLogView("log");
  cancelLogRequests(id);
  parked.delete(id);
  staleAuthors.delete(id);
  for (const key of loadedHead.keys()) {
    if (key.startsWith(`${id}\0`)) loadedHead.delete(key);
  }
  useGitLog.setState((l) => ({
    logTabs: l.logTabs.filter((t) => t.id !== id),
    tab: l.tab === id ? "log" : l.tab,
  }));
}

/**
 * Another project (the window switched projects): forget its commits, filters, selection
 * and console. Repository selection does not change the log or its history tabs.
 */
export function installGitLog(): () => void {
  const trackFocus = (event: FocusEvent) =>
    setContext("vcsLogFocus", event.target instanceof Element && !!event.target.closest("[data-git-log]"));
  document.addEventListener("focusin", trackFocus);
  restoreLogSession(useVcs.getState().root);
  const unsubscribeLog = useGitLog.subscribe(() => saveLogSession(useVcs.getState().root));
  const unsubscribeOptions = useLogOptions.subscribe(() => saveLogSession(useVcs.getState().root));
  const migratedBookmarks = new Set<string>();
  const syncBookmarks = () => {
    const root = useVcs.getState().root;
    if (useBookmarks.getState().scope !== root) return;
    if (root && !migratedBookmarks.has(root)) {
      migratedBookmarks.add(root);
      for (const [key, text] of Object.entries(useGitLog.getState().bookmarks)) {
        const split = key.lastIndexOf("\0");
        const repo = split < 0 ? root : key.slice(0, split),
          id = key.slice(split + 1);
        const path = `git-log:${encodeURIComponent(repo)}#${id}`;
        if (!useBookmarks.getState().items.some((b) => b.path === path))
          updateBookmarks((items) => toggleBookmark(items, path, 0, text));
      }
    }
    useGitLog.setState({
      bookmarks: Object.fromEntries(
        useBookmarks.getState().items.flatMap((b) => {
          const c = parseCommitBookmark(b.path);
          return c ? [[commitKey({ repo: c.repo, id: c.id }), b.description || b.text]] : [];
        }),
      ),
    });
  };
  syncBookmarks();
  const unsubscribeBookmarks = useBookmarks.subscribe(syncBookmarks);
  const unsubscribeVcs = useVcs.subscribe((s, prev) => {
    if (s.root !== prev.root) {
      saveLogSession(prev.root);
      restoring = true;
      cancelLogRequests();
      loadPromises.clear();
      parked.clear();
      staleAuthors.clear();
      loadedHead.clear();
      commitRefsSupported = true;
      useGitLog.setState((l) => ({
        ...initialLog(),
        bookmarks: {},
        tab: isLogTab(l.tab, l.logTabs) ? "log" : l.tab,
        generation: l.generation + 1,
      }));
      clearConsole();
      restoreLogSession(s.root);
      syncBookmarks();
      restoring = false;
    } else if (s.roots !== prev.roots) {
      const { logTabs, shownLog } = useGitLog.getState();
      const comparisons = new Set(logTabs.filter((tab) => tab.comparison).map((tab) => tab.id));
      for (const [id, view] of parked) {
        if (comparisons.has(id)) void reloadLog({ preserve: true }, id);
        else parked.set(id, { ...freshView(view.filters), options: withApplicationLogOptions(view.options) });
      }
      // A log nobody has looked at yet loads when it is shown.
      const { commits, loading, done, error } = useGitLog.getState();
      if (commits.length || loading || done || error !== null) void reloadLog({ preserve: comparisons.has(shownLog) });
    }
  });
  // Loaded rows show the authors of the old mapping, and the User filter matched by it.
  const offMailmap = onIdeEvent("mailmapChanged", (e) => {
    forgetLogUsers(e.root);
    // The picker uses the default repository until root discovery completes.
    forgetLogUsers(null);
    const ofRepo = (repo: string | null | undefined) => (repo ?? e.root) === e.root;
    for (const [id, view] of parked) {
      if (!logRepositoryScope(logState(id)).repositories.some(ofRepo)) continue;
      // A view never loaded loads when it is shown; one that matched nothing may match now.
      if (!(view.commits.length || view.loading || view.done || view.error !== null)) continue;
      staleAuthors.add(id);
      void reloadLog({ preserve: true }, id);
    }
    const state = useGitLog.getState();
    const { commits, loading, done, error } = state;
    if ((commits.length || loading || done || error !== null) && logRepositoryScope(state).repositories.some(ofRepo)) {
      staleAuthors.add(state.shownLog);
      void reloadLog({ preserve: true });
    }
  });
  // The MCP `set_git_log_filter` tool: one full value per filter, like the filter bar's chips.
  const offLogFilter = onIdeEvent("vcsLogFilterChanged", (e) => {
    if (e.root !== useVcs.getState().root) return;
    if (e.branches) setLogBranches(e.branches);
    // The Paths chip shows `paths` (with `path` as its single-path form); clear both.
    if (e.paths) setLogFilters({ paths: e.paths, path: null });
  });
  return () => {
    saveLogSession(useVcs.getState().root);
    cancelLogRequests();
    unsubscribeLog();
    unsubscribeOptions();
    unsubscribeBookmarks();
    unsubscribeVcs();
    offMailmap();
    offLogFilter();
    document.removeEventListener("focusin", trackFocus);
    setContext("vcsLogFocus", false);
  };
}

let restoring = false;
const sessionKey = (root: string) => `openidea.vcs.logSession.v1:${root}`;

function parseFilters(value: unknown): LogFilters {
  if (!value || typeof value !== "object") return emptyFilters();
  const raw = value as Record<string, unknown>;
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
  const branches = strings(raw.branches);
  const branchTargets = Array.isArray(raw.branchTargets)
    ? raw.branchTargets.filter(
        (target: unknown): target is LogBranchTarget =>
          !!target &&
          typeof target === "object" &&
          "ref" in target &&
          typeof target.ref === "string" &&
          branches.includes(target.ref) &&
          (!("repo" in target) || typeof target.repo === "string") &&
          (!("fullRef" in target) || typeof target.fullRef === "string"),
      )
    : [];
  const filters = {
    ...emptyFilters(),
    branches,
    ...(branchTargets.length ? { branchTargets } : {}),
    authors: strings(raw.authors),
    repositories: strings(raw.repositories),
    paths: strings(raw.paths),
    text: typeof raw.text === "string" ? raw.text : "",
    path: typeof raw.path === "string" ? raw.path : null,
    range: typeof raw.range === "string" ? raw.range : null,
    ...(raw.repoRanges && typeof raw.repoRanges === "object"
      ? {
          repoRanges: Object.fromEntries(
            Object.entries(raw.repoRanges).filter((e): e is [string, string] => typeof e[1] === "string"),
          ),
        }
      : {}),
    regex: raw.regex === true,
    matchCase: raw.matchCase === true,
  };
  if (raw.date && typeof raw.date === "object") {
    const date = raw.date as Record<string, unknown>;
    if (
      (date.after == null || (typeof date.after === "number" && Number.isFinite(date.after))) &&
      (date.before == null || (typeof date.before === "number" && Number.isFinite(date.before)))
    )
      filters.date = {
        after: (date.after as number | null) ?? null,
        before: (date.before as number | null) ?? null,
        label: typeof date.label === "string" ? date.label : "",
      };
  }
  return filters;
}

function saveLogSession(root: string | null) {
  if (!root || restoring || switchingLogView) return;
  const state = useGitLog.getState();
  const views = new Map(parked).set(state.shownLog, currentView());
  try {
    localStorage.setItem(
      sessionKey(root),
      JSON.stringify({
        version: 1,
        active: state.shownLog,
        tabs: state.logTabs,
        bookmarks: state.bookmarks,
        views: [...views].map(([id, view]) => ({
          id,
          filters: view.filters,
          options: view.options,
          fragments: Object.fromEntries(Object.entries(view.fragments).map(([key, ids]) => [key, [...ids]])),
          selected: view.selected,
          selection: view.selection,
        })),
      }),
    );
  } catch {
    /* A full or unavailable store leaves this session usable. */
  }
}

function restoreLogSession(root: string | null) {
  if (!root) return;
  restoring = true;
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(sessionKey(root)) ?? "null");
    if (!raw || typeof raw !== "object" || !("version" in raw) || raw.version !== 1) return;
    const value = raw as { tabs?: unknown; views?: unknown; active?: unknown; bookmarks?: unknown };
    const tabs = Array.isArray(value.tabs)
      ? value.tabs.filter(
          (tab): tab is LogTab =>
            !!tab &&
            typeof tab === "object" &&
            typeof tab.id === "string" &&
            typeof tab.target === "string" &&
            ["history", "folders", "branch", "log", "external", "update"].includes(tab.kind) &&
            (tab.repo == null || typeof tab.repo === "string") &&
            (tab.revision == null || typeof tab.revision === "string") &&
            (tab.comparison == null ||
              (typeof tab.comparison.from === "string" && typeof tab.comparison.to === "string")),
        )
      : [];
    for (const tab of tabs) tabSeq = Math.max(tabSeq, Number(tab.id.split(":").at(-1)) || 0);
    const ids = new Set(["log", ...tabs.map((t) => t.id)]);
    if (Array.isArray(value.views))
      for (const view of value.views) {
        if (view && typeof view === "object" && typeof view.id === "string" && ids.has(view.id))
          parked.set(view.id, {
            ...freshView(
              comparisonFilters(
                parseFilters(view.filters),
                tabs.find((tab) => tab.id === view.id),
              ),
            ),
            options: withApplicationLogOptions(parseLogOptions(view.options)),
            fragments: parseFragments(view.fragments),
            selected: typeof view.selected === "string" ? view.selected : null,
            selection: Array.isArray(view.selection)
              ? (view.selection as unknown[]).filter((id): id is string => typeof id === "string")
              : [],
          });
      }
    for (const tab of tabs) {
      if (tab.comparison && !parked.has(tab.id)) parked.set(tab.id, freshView(comparisonFilters(emptyFilters(), tab)));
    }
    const logTabs = tabs.map((tab) => historyTab(tab, parked.get(tab.id)?.filters ?? emptyFilters()));
    const id = typeof value.active === "string" && ids.has(value.active) ? value.active : "log";
    const view = parked.get(id) ?? freshView(emptyFilters());
    parked.delete(id);
    const { options, ...state } = view;
    setActiveLogOptions(options);
    const bookmarks =
      value.bookmarks && typeof value.bookmarks === "object"
        ? Object.fromEntries(
            Object.entries(value.bookmarks).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
          )
        : {};
    useGitLog.setState({ ...state, tab: id, shownLog: id, logTabs, branchScope: root, bookmarks });
  } catch {
    /* Invalid or newer state starts with a fresh log. */
  } finally {
    restoring = false;
  }
}

export function toggleCommitBookmark(commit: Commit) {
  updateBookmarks((items) => toggleBookmark(items, commitBookmarkPath(commit), 0, commit.summary));
  useGitLog.setState((state) => {
    const bookmarks = { ...state.bookmarks };
    const key = commitKey(commit);
    if (useBookmarks.getState().items.some((b) => b.path === commitBookmarkPath(commit)))
      bookmarks[key] = commit.summary;
    else delete bookmarks[key];
    return { bookmarks };
  });
}

/**
 * Identity of a remembered filter value (#2443). A date filter's rolling
 * `after`/`before` timestamps are recomputed on every selection, so two
 * selections of the same preset must compare equal by label — otherwise each
 * switch appends a "duplicate" that localStorage keeps across restarts.
 */
export function recentFilterKey(name: keyof LogFilters, value: unknown): string {
  if (name === "date" && value != null && typeof value === "object" && "label" in value) {
    const label = (value as { label: unknown }).label;
    if (typeof label === "string") return `date:${label}`;
  }
  return JSON.stringify(value);
}

/** Identity of a remembered whole-filter snapshot: same, with the date normalized to its label. */
function recentFiltersKey(value: LogFilters): string {
  return JSON.stringify(value.date ? { ...value, date: value.date.label } : value);
}

function dedupeBy<K>(items: K[], key: (item: K) => string): K[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function recentFilterValues<K extends keyof LogFilters>(name: K): LogFilters[K][] {
  try {
    const raw: unknown = JSON.parse(
      localStorage.getItem(`openidea.vcs.logRecent.v1:${useVcs.getState().root}:${name}`) ?? "[]",
    );
    // Dedupe on read as well: state already corrupted before the fix heals itself.
    return Array.isArray(raw) ? dedupeBy(raw as LogFilters[K][], (v) => recentFilterKey(name, v)).slice(0, 10) : [];
  } catch {
    return [];
  }
}

export function recentLogFilters(): LogFilters[] {
  try {
    const raw: unknown = JSON.parse(
      localStorage.getItem(`openidea.vcs.logFilters.v1:${useVcs.getState().root}`) ?? "[]",
    );
    return Array.isArray(raw) ? dedupeBy(raw.slice(0, 10).map(parseFilters), recentFiltersKey).slice(0, 10) : [];
  } catch {
    return [];
  }
}

function rememberRecentFilters(before: LogFilters) {
  for (const name of Object.keys(before) as Array<keyof LogFilters>) {
    if (name === "branchTargets") continue;
    const value = before[name];
    if (value == null || value === "" || (Array.isArray(value) && !value.length)) continue;
    try {
      localStorage.setItem(
        `openidea.vcs.logRecent.v1:${useVcs.getState().root}:${name}`,
        JSON.stringify(
          [
            value,
            ...recentFilterValues(name).filter((v) => recentFilterKey(name, v) !== recentFilterKey(name, value)),
          ].slice(0, 10),
        ),
      );
    } catch {
      /* Storage can be unavailable. */
    }
  }
  if (hasFilters(before)) {
    try {
      const recent = [
        before,
        ...recentLogFilters().filter((f) => recentFiltersKey(f) !== recentFiltersKey(before)),
      ].slice(0, 10);
      localStorage.setItem(`openidea.vcs.logFilters.v1:${useVcs.getState().root}`, JSON.stringify(recent));
    } catch {
      /* Recent filters are optional session state. */
    }
  }
}

export function setLogFilters(patch: Partial<LogFilters>) {
  // The selected commit stays selected and in view when the new history still has it.
  const { selected, commits, shownLog } = useGitLog.getState();
  const kept = selected ? commits.find((c) => commitKey(c) === selected) : undefined;
  useGitLog.setState({ seek: kept ? { repo: commitRepo(kept) ?? currentRepo(), id: kept.id } : null });
  rememberRecentFilters(useGitLog.getState().filters);
  useGitLog.setState((s) =>
    filterPatch(
      s,
      comparisonFilters(
        { ...s.filters, ...("branches" in patch ? { range: null, branchTargets: undefined } : {}), ...patch },
        s.logTabs.find((tab) => tab.id === s.shownLog),
      ),
    ),
  );
  // History of a file in another repository: that repository's log.
  void reloadLog().then(() => {
    const s = useGitLog.getState();
    if (!kept || s.shownLog !== shownLog || s.selected !== selected) return;
    // Later reloads (a fetch, a new commit) start from the top again.
    if (s.seek?.id === kept.id) useGitLog.setState({ seek: null });
    if (s.commits.some((c) => commitKey(c) === selected)) useGitLog.setState({ revealTick: s.revealTick + 1 });
  });
}

function logRepositoryScope(state: LogState) {
  const f = state.filters;
  const tab = state.logTabs.find((t) => t.id === state.shownLog);
  const tabRoots = tab?.repositories?.length ? tab.repositories : tab?.repo ? [tab.repo] : [];
  const { roots: registeredRoots, unavailableRoots } = useVcs.getState();
  if (!tabRoots.length && !registeredRoots.length && unavailableRoots.length > 0) {
    return { repositories: [], ownerRoots: [] };
  }
  const projectRepo = currentRepoRoot();
  const projectRoots = registeredRoots.length ? registeredRoots : projectRepo ? [projectRepo] : [];
  const ownerRoots = tabRoots.length ? tabRoots : projectRoots;
  // A Paths filter can outlive a removed worktree. Intersect it with the live roots
  // below, so a removed path never becomes an external log request.
  const candidates = tabRoots.length
    ? tabRoots
    : registeredRoots.length
      ? registeredRoots
      : f.repositories?.length
        ? projectRoots
        : [f.path || f.paths?.length ? projectRepo : currentRepo()];
  const repositories = scopedLogRepositories(candidates, f, ownerRoots);
  const { branchTargets } = f;
  return {
    repositories: branchTargets?.length
      ? repositories.filter((repo) => branchTargets.some((target) => !target.repo || target.repo === repo))
      : repositories,
    ownerRoots,
  };
}

/** The source can already be specified by one branch or a single revision range. */
function cherryHighlightSource(f: LogFilters): string | undefined {
  if (f.repoRanges) return undefined;
  const branches = f.branches;
  if (branches.length === 1 && !f.range && branches[0] !== "HEAD") return branches[0];
  if (!branches.length) return f.range?.match(/^\S+?\.{2,3}([^\s.][^\s]*)$/)?.[1];
}

function cancelCherryRequest(id: string) {
  const requests = cherryRequests.get(id);
  if (!requests) return;
  cherryRequests.delete(id);
  for (const { request } of requests) void commands.cancelRequest(request).catch(() => undefined);
}

async function refreshCherryHighlight(id: string) {
  const state = logState(id);
  const highlight = state.cherryHighlight;
  if (!highlight) return;
  const { source } = highlight;
  const comparison = state.logTabs.find((tab) => tab.id === id)?.comparison;
  if (source !== (comparison?.to ?? cherryHighlightSource(state.filters))) {
    setViewState(id, { cherryHighlight: null });
    if (useGitLog.getState().shownLog === id) {
      notifications().notify({
        group: "vcs",
        level: "info",
        title: tx`Stopped highlighting unpicked commits from '${source}' after the branch filter changed`,
      });
    }
    return;
  }
  setViewState(id, { cherryHighlight: { source, unmatched: null } });
  const requests = logRepositoryScope(state).repositories.map((repo) => ({ repo, request: nextRequestId() }));
  cherryRequests.set(id, requests);
  try {
    const results = await Promise.all(
      requests.map(async ({ repo, request }) => {
        const ids = await call(commands.vcsNotCherryPicked(repo, source, comparison?.from ?? "HEAD", request));
        return ids === null ? [] : [[repo, new Set(ids)] as const];
      }),
    );
    if (cherryRequests.get(id) !== requests) return;
    const unmatched = new Map(results.flat());
    setViewState(id, { cherryHighlight: unmatched.size ? { source, unmatched } : null });
  } catch (e) {
    if (cherryRequests.get(id) !== requests) return;
    cancelCherryRequest(id);
    setViewState(id, { cherryHighlight: null });
    notifications().notify({
      group: "vcs",
      level: "error",
      title: tx`Could not compare with branch '${source}'`,
      body: errorMessage(e),
    });
  } finally {
    if (cherryRequests.get(id) === requests) cherryRequests.delete(id);
  }
}

export async function toggleCherryHighlight() {
  const state = useGitLog.getState();
  const id = state.shownLog;
  if (state.cherryHighlight) {
    cancelCherryRequest(id);
    setViewState(id, { cherryHighlight: null });
    return;
  }
  let source = state.logTabs.find((tab) => tab.id === id)?.comparison?.to ?? cherryHighlightSource(state.filters);
  if (!source) {
    const repositories = logRepositoryScope(state).repositories.filter((repo): repo is string => repo !== null);
    const chosen = await chooseRepositoryRevision("Select Source Branch", {
      repositories: repositories.length ? repositories : undefined,
      branchesOnly: true,
    });
    const current = useGitLog.getState();
    if (!chosen || current.shownLog !== id || current.filters !== state.filters) return;
    source = chosen.rev;
    setLogFilters({
      branches: [source],
      repoRanges: undefined,
      ...(chosen.repositories?.length ? { repositories: chosen.repositories } : {}),
    });
  }
  setViewState(id, { cherryHighlight: { source, unmatched: null } });
  await refreshCherryHighlight(id);
}

/** Reloads history, optionally keeping the current view until its replacement arrives. */
export function reloadLog(
  { preserve = false }: { preserve?: boolean } = {},
  id = useGitLog.getState().shownLog,
): Promise<void> {
  cancelLogRequests(id);
  const next = nextGeneration();
  setViewState(id, () => ({
    ...(preserve ? {} : { commits: [], done: false }),
    loading: true,
    error: null,
    generation: next,
  }));
  loadPromises.delete(id);
  void refreshCherryHighlight(id);
  const generation = logState(id).generation;
  void currentUser().then((user) => {
    if (logState(id).generation === generation) setViewState(id, { user });
  });
  return loadPage(true, id);
}

export function loadMore(id = useGitLog.getState().shownLog): Promise<void> {
  return loadPage(false, id);
}

export function loadNewer(id = useGitLog.getState().shownLog): Promise<void> {
  return loadPage(false, id, true);
}

/** Shows the newest commits of the current filters, without loading those before the loaded ones. */
export async function goToLogTop(id = useGitLog.getState().shownLog): Promise<void> {
  setViewState(id, { seek: null });
  await reloadLog({}, id);
  const first = logState(id).commits[0];
  if (first && useGitLog.getState().shownLog === id) selectCommit(commitKey(first), true);
}

/** A filter name that is a commit hash: git resolves (or rejects) it; the ref lists cannot tell. */
const isRevisionLike = (ref: string) => /^[0-9a-f]{7,64}$/i.test(ref);

/**
 * A filter entry naming one concrete branch. Everything else — HEAD, exclusions, ranges, hashes,
 * rev expressions and patterns (ide-vcs treats names no revision resolves that carry pattern
 * metacharacters as regexes) — is left for git/ide-vcs to resolve instead of judged against a
 * branch or tag list.
 */
export const isPlainBranchRef = (ref: string) =>
  ref !== "HEAD" &&
  !ref.startsWith("-") &&
  !ref.includes("..") &&
  !isRevisionLike(ref) &&
  !/[\s~^:?*+.[\]()|@$\\{}]/.test(ref);

/**
 * Whether `ref` names one of `names` — a short branch (`x`) or git's longer spelling
 * (`heads/x`, `refs/heads/x`, `remotes/x`). `tags` only matches the tag spellings.
 */
export function holdsName(names: ReadonlySet<string>, kind: "branches" | "tags", ref: string): boolean {
  if (names.has(ref)) return true;
  const form = /^(?:refs\/)?(heads|tags|remotes)\/(.+)$/.exec(ref);
  const name = form?.[2];
  if (!name) return false;
  return kind === "tags" ? form[1] === "tags" && names.has(name) : form[1] !== "tags" && names.has(name);
}

/**
 * Branch names `repo` has. Uses the shared ref cache when it is valid for the current refs;
 * otherwise reads it once when `load` is set, or asks git again when `refresh` is set (the cache
 * is updated in both cases). Null when the list is unavailable.
 */
async function repoBranches(
  repo: string | null,
  { load = false, refresh = false }: { load?: boolean; refresh?: boolean } = {},
): Promise<Set<string> | null> {
  if (!refresh) {
    const cached = cachedGitBranches(repo);
    if (cached) return new Set(cached.map((b) => b.name));
    if (!load) return null;
  }
  try {
    const list = await branchLines(repo, refresh);
    return new Set(list.map((b) => b.name));
  } catch {
    return null;
  }
}

/** Tag names `repo` has, from the shared ref cache or read once (or freshly when `refresh`). */
async function repoTags(repo: string | null, refresh = false): Promise<Set<string> | null> {
  if (!refresh) {
    const cached = cachedGitTags(repo);
    if (cached) return new Set(cached);
  }
  try {
    return new Set(await tagLines(repo, refresh));
  } catch {
    return null;
  }
}

/**
 * Fresh ref lists read by a failed load's recovery, used to route that Log's single retry without
 * touching the Branch filter: the filter stays what the UI shows, only the query parameters change.
 */
const retryRefLists = new Map<
  string,
  { branches: readonly string[]; lists: Map<string, { branches: Set<string>; tags: Set<string> }> }
>();

/** Consumes the fresh lists a recovered failure left for `id` when it still filters by `branches`. */
function takeRetryRefLists(
  id: string,
  branches: readonly string[],
): Map<string, { branches: Set<string>; tags: Set<string> }> | null {
  const pending = retryRefLists.get(id);
  if (!pending) return null;
  retryRefLists.delete(id);
  return pending.branches === branches ? pending.lists : null;
}

/**
 * Recovers from a failed load that named a Branch filter entry as `unknown revision`: git reports
 * only the first name it cannot resolve, so the selected repositories' branch and tag lists are
 * read again (bypassing stale cache and storing the fresh lists) and the Log reloads once using
 * those lists to route each repository's query. The Branch filter itself is left untouched (it
 * stays the state the picker shows), so a name no repository resolves is simply not sent to any
 * of them. Lists that cannot be read leave the load as it was.
 */
async function pruneStaleBranches(
  id: string,
  activeBranches: readonly string[],
  failures: readonly string[],
  scopeRoots: readonly (string | null)[],
  gen: number,
): Promise<void> {
  const named = activeBranches.filter(
    (ref) => isPlainBranchRef(ref) && failures.some((m) => m.includes(`unknown revision ${ref.trim()}:`)),
  );
  if (!named.length) return;
  const roots: string[] = [];
  for (const root of scopeRoots) {
    if (!root) return;
    if (!roots.includes(root)) roots.push(root);
  }
  if (!roots.length) return;
  const held = await Promise.all(
    roots.map(async (root) => {
      const branches = await repoBranches(root, { refresh: true });
      if (!branches) return null;
      const tags = await repoTags(root, true);
      return tags ? { branches, tags } : null;
    }),
  );
  // Nothing could be read, or a list failed: no fresh lists to route with, so no retry.
  if (held.some((h) => !h)) return;
  // The filter or the view moved on while the lists were read: this result belongs to the old load.
  const cur = logState(id);
  if (
    cur.generation !== gen ||
    cur.filters.branches !== activeBranches ||
    cur.filters.range ||
    cur.filters.branchTargets?.length ||
    id !== useGitLog.getState().shownLog
  )
    return;
  retryRefLists.set(id, {
    branches: activeBranches,
    lists: new Map(roots.map((root, i) => [root, held[i]!] as const)),
  });
  void reloadLog();
}

function loadPage(replace: boolean, id: string, before = false): Promise<void> {
  const s = logState(id);
  if (!replace && !before && s.done) return Promise.resolve();
  const existing = loadPromises.get(id);
  if (existing) return existing;
  const gen = s.generation;
  const f = s.filters;
  // Settings › Version Control › Limit history to N rows (file / folder history).
  const vcs = workflowSettings().vcs;
  const cap = (f.path || f.paths?.length) && vcs.limitHistory ? vcs.historyLimit : Infinity;
  const loaded = replace ? 0 : s.commits.length;
  if (loaded >= cap) {
    setViewState(id, { done: true, loading: false });
    return Promise.resolve();
  }
  setViewState(id, { loading: true });
  const p = (async () => {
    try {
      const o = id === useGitLog.getState().shownLog ? logOptions() : parked.get(id)!.options;
      const tab = s.logTabs.find((t) => t.id === s.shownLog);
      if (tab?.readOnly)
        for (const repo of tab.repositories ?? (tab.repo ? [tab.repo] : []))
          // oxlint-disable-next-line no-await-in-loop -- external log windows open in repository order, one at a time
          await call(commands.vcsOpenExternalLog(repo));
      const { repositories: roots, ownerRoots } = logRepositoryScope(s);
      if (!roots.length) {
        setViewState(id, { commits: [], done: true, loading: false, error: null });
        return;
      }
      const rows = pageSize();
      const limit = Math.min(replace ? Math.max(rows, s.commits.length) : rows, cap - loaded);
      const nonNullRoots = roots.filter((r): r is string => !!r);
      const refs: Record<string, Branch[]> = Object.fromEntries(
        nonNullRoots.flatMap((r) => {
          const cached = cachedGitBranches(r);
          return cached ? [[r, cached] as const] : [];
        }),
      );
      // Each repository's query is routed by its own branch list: a plain branch name it does
      // not have is not sent to it. This shapes query parameters only; the Branch filter stays
      // exactly what the UI shows. A repository without a valid list keeps the raw query and a
      // failure reads the lists afresh and retries once (pruneStaleBranches).
      const activeBranches = f.branches;
      const retryLists = takeRetryRefLists(id, activeBranches);
      // Plain names whose lists could not be read are kept as-is so git/ide-vcs still resolves
      // them (or reports `unknown revision`) instead of dropping them unconfirmed.
      const keptAsIs = new Set<string>();
      const branchSets = new Map<string, Set<string> | null>();
      const tagSets = new Map<string, Set<string>>();
      const cachedSets = new Set<string>();
      const routedByRepo = new Map<string, string[]>();
      if (!f.branchTargets?.length && !f.range) {
        await Promise.all(
          nonNullRoots.map(async (repo) => {
            const fresh = retryLists?.get(repo);
            if (fresh) {
              branchSets.set(repo, fresh.branches);
              return;
            }
            if (cachedGitBranches(repo)) cachedSets.add(repo);
            branchSets.set(repo, await repoBranches(repo));
          }),
        );
        const plain = activeBranches.filter(isPlainBranchRef);
        // Plain names no selected repository lists are either tags or names git cannot resolve;
        // only the tag lists tell the two apart. (A name another repository has is not a suspect:
        // it is sent to the repositories that list it and to none of the others.)
        const suspects =
          nonNullRoots.length > 0 && nonNullRoots.every((repo) => branchSets.get(repo))
            ? plain.filter((ref) => !nonNullRoots.some((repo) => holdsName(branchSets.get(repo)!, "branches", ref)))
            : [];
        if (suspects.length) {
          const tags = await Promise.all(
            nonNullRoots.map(async (repo) => {
              const fresh = retryLists?.get(repo);
              return [repo, fresh ? fresh.tags : await repoTags(repo)] as const;
            }),
          );
          if (tags.some(([, tagSet]) => !tagSet)) {
            for (const ref of suspects) keptAsIs.add(ref);
          } else {
            for (const [repo, tagSet] of tags) tagSets.set(repo, tagSet!);
            // A cached list can predate a branch created or renamed just now (the reload a rename
            // triggers races the refs refresh that invalidates the cache). A suspect that is no
            // repository's tag is confirmed against freshly read branch lists before it is
            // dropped, so only a name git itself lacks leaves the query.
            const untagged = suspects.some((ref) => [...tagSets.values()].every((set) => !holdsName(set, "tags", ref)));
            if (untagged && cachedSets.size) {
              await Promise.all(
                [...cachedSets].map(async (repo) => {
                  const fresh = await repoBranches(repo, { refresh: true });
                  if (fresh) branchSets.set(repo, fresh);
                }),
              );
            }
          }
        }
        for (const repo of nonNullRoots) {
          const set = branchSets.get(repo);
          if (!set) continue;
          const tags = tagSets.get(repo);
          routedByRepo.set(
            repo,
            activeBranches.filter((ref) => {
              if (!isPlainBranchRef(ref)) return true;
              if (keptAsIs.has(ref)) return true;
              if (holdsName(set, "branches", ref)) return true;
              return tags ? holdsName(tags, "tags", ref) : false;
            }),
          );
        }
      }
      let joined = false;
      const needsHydration = new Set<string>();
      const results = await Promise.allSettled(
        roots.map(async (repo) => {
          const branches: string[] = f.branchTargets?.length
            ? [
                ...new Set(
                  f.branchTargets
                    .filter((target) => !target.repo || target.repo === repo)
                    .map((target) => target.fullRef ?? target.ref),
                ),
              ]
            : [...(repo ? (routedByRepo.get(repo) ?? activeBranches) : activeBranches)];
          if (activeBranches.length && !branches.length) return [];
          const config = (key: string) => call(commands.vcsConfigGet(repo, key)).catch(() => null);
          const [userEmail, userName] = await Promise.all([config("user.email"), config("user.name")]);
          const user = userEmail || userName;
          // A person's older spellings and addresses: their commits show under the entry picked.
          const identities = f.authors.length
            ? [
                ...s.commits.filter((c) => commitRepo(c) === repo).map((c) => authorLabel(c.author, c.email)),
                ...(await fetchLogUsers(repo)),
              ]
            : [];
          const ownAuthors = expandLogAuthors(
            [
              ...new Set([
                ...resolveAuthors(f.authors, user),
                ...(f.authors.includes(ME) && userName ? [userName] : []),
              ]),
            ],
            identities,
          );
          if (f.authors.length && !ownAuthors.length) return [];
          if (logState(id).generation !== gen) return [];
          const previous = s.commits.filter((c) => commitRepo(c) === repo);
          const firstPosition = previous[0]?.logPosition ?? 0;
          if (before && !firstPosition) return [];
          const vcsState = useVcs.getState();
          const currentHead = repo ? (vcsState.heads[repo]?.head ?? null) : (vcsState.branch?.head ?? null);
          const currentHeadCommit = repo
            ? (vcsState.heads[repo]?.headCommit ?? null)
            : (vcsState.branch?.headCommit ?? null);
          const headKey = `${id}\0${repo ?? ""}`;
          const prevLoaded = loadedHead.get(headKey);
          const targetBranch = branches[0];
          const matchesHead =
            currentHead !== null && (targetBranch === currentHead || targetBranch === `refs/heads/${currentHead}`);
          const headUnchanged =
            !tab?.readOnly && currentHeadCommit !== null && prevLoaded?.headCommit === currentHeadCommit;
          const stayedOnHead = !tab?.readOnly && matchesHead && prevLoaded?.head === currentHead;
          const singleBranchSafe = branches.length === 1 && (targetBranch === "HEAD" || headUnchanged || stayedOnHead);
          const boundary =
            !staleAuthors.has(id) &&
            replace &&
            !s.seek &&
            !firstPosition &&
            roots.length === 1 &&
            previous.length &&
            singleBranchSafe &&
            !f.text &&
            !f.authors.length &&
            !f.path &&
            !f.paths?.length &&
            !f.range &&
            !f.repoRanges &&
            !f.date &&
            !o.noMerges &&
            !o.firstParent
              ? previous[0]!.id
              : null;
          const fetchPage = (stopAt: string | null) => {
            const request = nextRequestId();
            const requests = pageRequests.get(id) ?? new Set<RequestId>();
            pageRequests.set(id, requests);
            requests.add(request);
            const query: LogQuery = {
              branch: null,
              branches,
              authors: ownAuthors,
              authorsExact: true,
              path: f.path,
              paths: f.paths?.filter((path) => logPathRepository(path, ownerRoots) === repo),
              follow: tab?.kind === "history",
              author: null,
              text: f.text.trim() || null,
              textRegex: f.regex,
              textMatchCase: f.matchCase,
              range: null,
              ranges: ((repo && f.repoRanges?.[repo]) || f.range)?.split(/\s+/).filter(Boolean) ?? [],
              request,
              summaryOnly: true,
              stopAt,
              retainUntil: replace ? (previous.at(-1)?.id ?? null) : null,
              skip: before
                ? Math.max(0, firstPosition - rows)
                : replace
                  ? 0
                  : previous.at(-1)?.logPosition != null
                    ? previous.at(-1)!.logPosition! + 1
                    : previous.length,
              seek: replace ? (s.seek?.repo === repo ? s.seek.id : null) : null,
              limit: before ? Math.min(rows, firstPosition) : limit,
              order: o.sort,
              firstParent: o.firstParent,
              noMerges: o.noMerges,
              sinceMs: f.date?.after ?? null,
              untilMs: f.date?.before ?? null,
            };
            return call(commands.vcsLog(repo, query)).finally(() => requests.delete(request));
          };
          let page: RepoCommit[] = await fetchPage(boundary);
          if (boundary && page.at(-1)?.id === boundary) {
            const linear = page
              .slice(0, -1)
              .every((c, i) => c.parents.length === 1 && c.parents[0] === page[i + 1]!.id);
            if (linear) {
              let labels: Map<string, string[]> | null = null;
              if (commitRefsSupported && typeof commands.vcsCommitRefs === "function") {
                const byCommit = await call(
                  commands.vcsCommitRefs(
                    repo,
                    previous.map((c) => c.id),
                  ),
                ).catch((e: unknown) => {
                  const msg = e instanceof Error ? e.message : String(e);
                  if (/unknown command|method not found|not implemented|is not available/i.test(msg)) {
                    commitRefsSupported = false;
                  }
                  return null;
                });
                if (byCommit) labels = new Map(Object.entries(byCommit));
              }
              if (!labels) {
                const decorations = await call(commands.vcsLogRefs(repo)).catch(() => null);
                if (decorations) {
                  labels = new Map<string, string[]>();
                  for (const [name, commitId] of Object.entries(decorations))
                    if (commitId) labels.set(commitId, [...(labels.get(commitId) ?? []), name]);
                }
              }
              if (labels) {
                const added = page.length - 1;
                const total = page[0]?.logTotal;
                const old = previous.map((c) => {
                  const nextRefs = labels!.get(c.id) ?? [];
                  const sameRefs = nextRefs.length === c.refs.length && nextRefs.every((ref) => c.refs.includes(ref));
                  const nextPos = c.logPosition != null ? c.logPosition + added : c.logPosition;
                  const nextTotal = total ?? c.logTotal;
                  return sameRefs && nextPos === c.logPosition && nextTotal === c.logTotal
                    ? c
                    : {
                        ...c,
                        refs: nextRefs,
                        ...(nextPos != null ? { logPosition: nextPos } : {}),
                        ...(nextTotal != null ? { logTotal: nextTotal } : {}),
                      };
                });
                page = [...page.slice(0, -1), ...old];
                joined = true;
              } else page = await fetchPage(null);
            } else page = await fetchPage(null);
          }
          loadedHead.set(headKey, { head: currentHead, headCommit: currentHeadCommit });
          const exactBranches = repo ? (refs[repo] ?? cachedGitBranches(repo)) : undefined;
          if (repo && !exactBranches) needsHydration.add(repo);
          const provisionalBranches = exactBranches ?? (repo ? knownGitBranches(repo) : undefined);
          const remoteNames = provisionalBranches
            ? provisionalBranches.filter((b) => b.remote).map((b) => b.name)
            : undefined;
          const branchesByTip = new Map<string, Branch[]>();
          for (const branch of exactBranches ?? []) {
            if (!branch.commit) continue;
            const atTip = branchesByTip.get(branch.commit);
            if (atTip) atTip.push(branch);
            else branchesByTip.set(branch.commit, [branch]);
          }
          return page.map((c) => ({
            ...c,
            repo,
            user,
            userName,
            readOnly: tab?.readOnly === true,
            remoteNames,
            // Leave `refBranches` undefined while branches for the current refs token are still loading,
            // so `commitMenu` reads live `knownGitBranches` and background hydration fills them cleanly.
            refBranches: exactBranches
              ? branchesByTip.get(c.id)?.filter((branch) => c.refs.includes(branch.name))
              : undefined,
          }));
        }),
      );
      const streams = results.map((r, i) =>
        r.status === "fulfilled" ? r.value : replace ? s.commits.filter((c) => commitRepo(c) === roots[i]) : [],
      );
      const failures = results.flatMap((r, i) =>
        r.status === "rejected" ? [`${roots[i] ? repoName(roots[i]!) : "Git"}: ${errorMessage(r.reason)}`] : [],
      );
      const currentStreams = before ? roots.map((repo) => s.commits.filter((c) => commitRepo(c) === repo)) : [];
      const page = mergeRepoLogs(
        before ? streams.map((stream, i) => [...stream, ...(currentStreams[i] ?? [])]) : streams,
        before || joined || s.seek || (replace && s.commits.length) ? Number.MAX_SAFE_INTEGER : limit,
      );
      if (replace && roots.length > 1 && s.commits.length && !s.seek) {
        // Keep the loaded window through its last surviving commit. Older candidates
        // from each repository are fetched again when paging.
        const loadedKeys = new Set(s.commits.map(commitKey));
        const last = page.findLastIndex((c) => loadedKeys.has(commitKey(c)));
        page.length = Math.min(page.length, Math.max(limit, last + 1));
      }
      const cur = logState(id);
      if (cur.generation !== gen) return;
      // A failed query that names a Branch filter entry as `unknown revision` means the entry is
      // gone: read the ref lists afresh and retry once with the queries routed by them, without
      // touching the Branch filter the UI shows.
      if (
        failures.length &&
        activeBranches.length &&
        !f.branchTargets?.length &&
        !f.range &&
        !retryLists &&
        id === useGitLog.getState().shownLog
      )
        void pruneStaleBranches(id, activeBranches, failures, roots, gen);
      if (replace && results.length > 0 && failures.length === results.length && cur.commits.length) {
        setViewState(id, { error: failures.join("\n") });
        return;
      }
      const commits =
        replace || before
          ? page
          : mergeRepoLogs(
              roots.map((repo) => [
                ...cur.commits.filter((c) => commitRepo(c) === repo),
                ...page.filter((c) => commitRepo(c) === repo),
              ]),
              Number.MAX_SAFE_INTEGER,
            );
      setViewState(id, {
        commits,
        done: before
          ? cur.done
          : commits.length >= cap
            ? true
            : page.length && page.every((c) => c.logTotal != null)
              ? roots.every((repo, i) => {
                  const last = commits.findLast((c) => commitRepo(c) === repo);
                  return (
                    !streams[i]?.length || (last != null && last.logPosition! + 1 >= streams[i]!.at(-1)!.logTotal!)
                  );
                })
              : joined
                ? s.done
                : page.length < limit || loaded + page.length >= cap,
        error: failures.join("\n") || null,
      });
      // A repository that failed kept its old rows.
      if (replace && !failures.length) staleAuthors.delete(id);
      // Hydrate branch metadata in the background (never blocking the first log page) for every
      // repo whose branches were not yet cached when its log rows were built.
      // The whole branch list is larger than the page: a phone reads it when a row's menu needs it.
      const unhydrated = onPhone() ? [] : [...needsHydration];
      if (unhydrated.length) {
        void Promise.all(
          unhydrated.map(
            async (r) => [r, cachedGitBranches(r) ?? (await branchLines(r, false).catch(() => null))] as const,
          ),
        ).then((entries) => {
          if (logState(id).generation !== gen) return;
          const byRepo = new Map<string, { remoteNames: string[]; byTip: Map<string, Branch[]> }>();
          for (const [r, list] of entries) {
            if (!list) continue;
            const byTip = new Map<string, Branch[]>();
            for (const branch of list) {
              if (!branch.commit) continue;
              const atTip = byTip.get(branch.commit);
              if (atTip) atTip.push(branch);
              else byTip.set(branch.commit, [branch]);
            }
            byRepo.set(r, { remoteNames: list.filter((b) => b.remote).map((b) => b.name), byTip });
          }
          if (!byRepo.size) return;
          setViewState(id, (state) => {
            let changed = false;
            const enriched = state.commits.map((c) => {
              const info = c.repo ? byRepo.get(c.repo) : undefined;
              if (!info) return c;
              changed = true;
              return {
                ...c,
                remoteNames: info.remoteNames,
                refBranches: info.byTip.get(c.id)?.filter((branch) => c.refs.includes(branch.name)),
              };
            });
            return changed ? { commits: enriched } : {};
          });
        });
      }
    } catch (e) {
      if (logState(id).generation === gen)
        setViewState(id, { error: errorMessage(e), done: replace && s.commits.length ? s.done : true });
    } finally {
      if (logState(id).generation === gen) {
        setViewState(id, { loading: false });
        loadPromises.delete(id);
      }
    }
  })();
  loadPromises.set(id, p);
  return p;
}

/**
 * What the log shows depends on: HEAD and every branch tip. When this changes
 * (commit, undo, reset, rebase, fetch, branch created / deleted) the log is stale.
 */
export function refsSignature(head: BranchInfo | null, branches: readonly Branch[]): string {
  const tips = branches.map((b) => `${b.remote ? "r" : "l"}:${b.name}@${b.commit}`).sort();
  return [`HEAD:${head?.head ?? ""}@${head?.headCommit ?? ""}`, ...tips].join("\n");
}

export function selectCommit(id: string | null, reveal = false, file?: string) {
  useGitLog.setState((s) => ({
    selected: id,
    selection: id ? [id] : [],
    revealTick: reveal ? s.revealTick + 1 : s.revealTick,
    revealFile: id && file ? { id, path: file } : null,
  }));
}

/** Cmd/Ctrl-click: toggles `id` in the selection. */
export function toggleCommitSelection(id: string) {
  useGitLog.setState((s) => {
    const existing = s.selection;
    const on = existing.includes(id);
    const selection = on ? existing.filter((x) => x !== id) : [...existing, id];
    return { selection, selected: on ? (selection[selection.length - 1] ?? null) : id };
  });
}

/** Shift-click / Shift+arrows: selects the rows between the anchor (lead) and `id` within `visible`. */
export function extendCommitSelection(id: string, visible: readonly Commit[]) {
  useGitLog.setState((s) => {
    const anchor = s.selection[0] ?? s.selected;
    const a = anchor ? visible.findIndex((c) => commitKey(c) === anchor) : -1;
    const b = visible.findIndex((c) => commitKey(c) === id);
    if (a < 0 || b < 0) return { selected: id, selection: [id] };
    const [from, to] = a <= b ? [a, b] : [b, a];
    const range = visible.slice(from, to + 1).map(commitKey);
    // Keep the anchor first so further extensions pivot on it.
    return {
      selected: id,
      selection: range.includes(anchor!) ? [anchor!, ...range.filter((x) => x !== anchor)] : range,
    };
  });
}

/** Selected commits, newest first (log order). */
export function selectedCommits(): Commit[] {
  const { commits, selection } = useGitLog.getState();
  const ids = new Set(selection);
  return commits.filter((c) => ids.has(commitKey(c)));
}

/** Stop on completion, failure, or a superseding view; depth is never a limit. */
async function pageUntil(find: () => boolean) {
  const generation = useGitLog.getState().generation;
  while (!find() && !useGitLog.getState().done && useGitLog.getState().generation === generation) {
    const before = useGitLog.getState().commits.length;
    // oxlint-disable-next-line no-await-in-loop -- each page mutates shared log state; progress and cancellation decide whether to continue
    await loadMore();
    if (useGitLog.getState().commits.length <= before) break;
  }
}

/** Selects `id` in the log, seeking directly to it (and clearing filters only if needed). */
export async function revealCommit(id: string, repo = currentRepo(), tab = "log", file?: string) {
  if (useGitLog.getState().logTabs.find((t) => t.id === tab)?.location === "editor") showLogView(tab);
  else selectGitTab(tab);
  if (tab === "log") initLogBranchFilter();
  let { filters } = useGitLog.getState();
  const { selected } = useGitLog.getState();
  const root = useVcs.getState().root;
  const valid = () => {
    const state = useGitLog.getState();
    return (
      useVcs.getState().root === root &&
      state.shownLog === tab &&
      state.filters === filters &&
      state.selected === selected
    );
  };
  const allowPrefix = vcsKindOf(repo) !== "subversion";
  const find = () =>
    useGitLog
      .getState()
      .commits.find(
        (c) =>
          (!repo || !commitRepo(c) || commitRepo(c) === repo) && (c.id === id || (allowPrefix && c.id.startsWith(id))),
      );
  const waitReload = async () => {
    await reloadLog();
    // The log's first mount may replace this request with its own initial load.
    while (valid()) {
      const pending = loadPromises.get(tab);
      if (!pending) break;
      // oxlint-disable-next-line no-await-in-loop -- a pending load can queue the next one; settle them in order while validity is rechecked
      await pending;
    }
  };
  if (find() && !loadPromises.has(tab)) {
    const hit = find();
    if (hit) selectCommit(commitKey(hit), true, file);
    return;
  }
  useGitLog.setState({ seek: { repo, id } });
  await waitReload();
  if (!valid()) return;
  if (!find() && logState(tab).logTabs.find((t) => t.id === tab)?.comparison) return;
  if (!find() && hasFilters(useGitLog.getState().filters)) {
    filters = emptyFilters();
    useGitLog.setState((s) => ({ ...filterPatch(s, filters), seek: { repo, id } }));
    await waitReload();
    if (!valid()) return;
  }
  if (!find()) {
    const generation = useGitLog.getState().generation;
    await pageUntil(() => !!find());
    if (!valid() || useGitLog.getState().generation !== generation) return;
  }
  const hit = find();
  if (hit) selectCommit(commitKey(hit), true, file);
}

/** Navigate visible graph parents, offering a choice at a merge. */
export function displayedLogGraph() {
  const s = useGitLog.getState();
  const heads = useVcs.getState().heads;
  return presentLogGraph(
    s.commits,
    logOptions(),
    s.fragments,
    new Set([
      ...s.selection,
      ...Object.keys(s.bookmarks),
      ...s.commits
        .filter((c) => c.refs.includes("HEAD") || c.id === heads[commitRepo(c) ?? ""]?.headCommit)
        .map(commitKey),
    ]),
  );
}

export async function goToParent(c: Commit) {
  const generation = useGitLog.getState().generation;
  const find = () => {
    const { graph, unpruned, commits } = displayedLogGraph();
    const key = commitKey(c);
    const parents = graph.find((x) => x.id === key)?.parents ?? [];
    // A filtered connection below the loaded page is only decided once its target loads.
    const pending = unpruned.find((x) => x.id === key)?.parents ?? [];
    const loaded = new Set(commits.map(commitKey));
    return {
      parents,
      complete: pending.every((p) => loaded.has(p)),
      candidates: commits.filter((x) => parents.includes(commitKey(x))),
    };
  };
  if (!find().parents.length) return;
  await pageUntil(() => find().complete);
  if (useGitLog.getState().generation !== generation) return;
  const { candidates } = find();
  const chosen = candidates.length > 1 ? await chooseLogCommit(candidates, "Select Parent Commit") : candidates[0];
  if (chosen && useGitLog.getState().generation === generation) selectCommit(commitKey(chosen), true);
}

/** Go to Child Commit: the nearest newer loaded commit having `c` as a parent. */
export async function goToChild(c: Commit) {
  const { commits, generation } = useGitLog.getState();
  const children = new Set(
    displayedLogGraph()
      .graph.filter((x) => x.parents.includes(commitKey(c)))
      .map((x) => x.id),
  );
  const candidates = commits.filter((x) => children.has(commitKey(x)));
  const chosen = candidates.length > 1 ? await chooseLogCommit(candidates, "Select Child Commit") : candidates[0];
  if (chosen && useGitLog.getState().generation === generation) selectCommit(commitKey(chosen), true);
}

/** Graph / View Options change; options that change the query reload the log. */
export function updateLogOptions(patch: Partial<LogOptions>) {
  if ("collapseLinear" in patch && logOptions().linearizeMerges) {
    useGitLog.setState({ fragments: { ...emptyFragments(), merges: new Set(patch.collapseLinear ? [] : ["*"]) } });
    setLogOptions({ ...patch, collapseLinear: false });
    return;
  }
  if ("collapseLinear" in patch)
    useGitLog.setState({
      fragments: {
        ...emptyFragments(),
        merges: new Set(patch.collapseLinear ? [] : ["*"]),
      },
    });
  else if ("linearizeMerges" in patch) useGitLog.setState({ fragments: emptyFragments() });
  if (setLogOptions(patch)) void reloadLog();
}

/** Highlight › My Commits: authored by the current user. */
export function isMine(c: Commit, user: string | null): boolean {
  if ("user" in c) user = (c as RepoCommit).user ?? null;
  if (!user) return false;
  const normalize = (value: string) => value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const name = (c as RepoCommit).userName;
  return (
    c.email.toLowerCase() === user.toLowerCase() ||
    normalize(c.author) === normalize(name ?? user) ||
    normalize(c.email.split("@")[0]!) === normalize(user.split("@")[0]!)
  );
}

/** The repositories Go to Hash/Branch/Tag looks in: the shown log's, else the filtered ones, else every root. */
export function goToRefRepositories(state: LogState = useGitLog.getState()): (string | null)[] {
  const logTab = state.logTabs.find((t) => t.id === state.shownLog);
  if (logTab?.repositories?.length) return logTab.repositories;
  if (logTab?.repo) return [logTab.repo];
  if (state.filters.repositories?.length) return state.filters.repositories;
  const roots = useVcs.getState().roots;
  return roots.length ? roots : [currentRepo()];
}

/**
 * Go to Hash/Branch/Tag: selects the commit `rev` names, paging the log until it is
 * loaded (and clearing the filters when they hide it). False when there is no such commit.
 */
export async function goToRef(rev: string, repository?: string | null): Promise<boolean> {
  const state = useGitLog.getState();
  let generation = state.generation;
  const valid = () =>
    useGitLog.getState().generation === generation && useGitLog.getState().shownLog === state.shownLog;
  const reload = async () => {
    const load = reloadLog();
    generation = useGitLog.getState().generation;
    await load;
  };
  const logTab = state.logTabs.find((t) => t.id === state.shownLog);
  const repos = repository !== undefined ? [repository] : goToRefRepositories(state);
  if (repos.length > 1) {
    const candidates = (
      await Promise.all(
        repos.map(async (repo) => {
          try {
            const [commit] = await call(
              commands.vcsLog(repo, { branch: rev.trim(), path: null, author: null, text: null, skip: 0, limit: 1 }),
            );
            return commit ? [{ ...commit, repo }] : [];
          } catch {
            return [];
          }
        }),
      )
    ).flat();
    if (!valid()) return false;
    const chosen =
      candidates.length > 1
        ? await chooseLogCommit(
            candidates.map((c) => ({ ...c, summary: `${repoName(c.repo ?? "")} · ${c.summary}` })),
            "Select Repository Commit",
          )
        : candidates[0];
    return chosen && valid() ? goToRef(rev, commitRepo(chosen)) : false;
  }
  const repo = repos[0] ?? null;
  const target = rev.trim();
  if (!target) return false;
  let id: string | undefined;
  try {
    const [hit] = await call(
      commands.vcsLog(repo, {
        branch: target,
        path: null,
        author: null,
        text: null,
        range: null,
        skip: 0,
        limit: 1,
      }),
    );
    id = hit?.id;
  } catch {
    id = undefined;
  }
  if (!id || !valid()) return false;
  const tab = useGitLog.getState().shownLog;
  showLogView(isLogTab(tab) ? tab : "log");
  const find = () =>
    useGitLog.getState().commits.some((c) => c.id === id && (!commitRepo(c) || commitRepo(c) === repo));
  if (!useGitLog.getState().commits.length) await reload();
  if (!valid()) return false;
  if (!find()) {
    useGitLog.setState({ seek: { repo, id } });
    await reload();
  }
  if (!valid()) return false;
  if (!find() && logTab?.comparison) {
    useGitLog.setState({ seek: null });
    return false;
  }
  if (!find() && hasFilters(useGitLog.getState().filters)) {
    useGitLog.setState((s) => ({ ...filterPatch(s, emptyFilters()), seek: { repo, id } }));
    await reload();
    if (!valid()) return false;
  }
  if (!valid()) return false;
  if (!find() && !useGitLog.getState().error) {
    useGitLog.setState((s) => ({
      ...filterPatch(s, { ...emptyFilters(), branches: [id], ...(repo ? { repositories: [repo] } : {}) }),
      seek: null,
    }));
    await reload();
  }
  if (!valid()) return false;
  if (!find()) {
    useGitLog.setState({ seek: null });
    return false;
  }
  const hit = useGitLog.getState().commits.find((c) => c.id === id && (!commitRepo(c) || commitRepo(c) === repo));
  if (!hit) {
    useGitLog.setState({ seek: null });
    return false;
  }
  selectCommit(commitKey(hit), true);
  return true;
}

/**
 * Speed search beyond the loaded window: searches within the active log view's
 * filters and seeks to the first matching commit without clearing those filters.
 */
export async function speedSearchLog(
  query: string,
  searchFields: string[],
  id = useGitLog.getState().shownLog,
  isCurrent: () => boolean = () => true,
): Promise<boolean> {
  const s = logState(id);
  const f = s.filters;
  const o = id === useGitLog.getState().shownLog ? logOptions() : (parked.get(id)?.options ?? logOptions());
  const tab = s.logTabs.find((t) => t.id === id);
  const { repositories: roots, ownerRoots } = logRepositoryScope(s);
  if (!roots.length) return false;
  let generation = s.generation;
  const valid = () => isCurrent() && logState(id).generation === generation && useGitLog.getState().shownLog === id;
  const results = await Promise.allSettled(
    roots.map(async (repo) => {
      const branches: string[] = f.branchTargets?.length
        ? [
            ...new Set(
              f.branchTargets
                .filter((target) => !target.repo || target.repo === repo)
                .map((target) => target.fullRef ?? target.ref),
            ),
          ]
        : [...f.branches];
      if (f.branches.length && !branches.length) return null;
      const ownAuthors = f.authors.length
        ? await (async () => {
            const config = (key: string) => call(commands.vcsConfigGet(repo, key)).catch(() => null);
            const [userEmail, userName] = await Promise.all([config("user.email"), config("user.name")]);
            const user = userEmail || userName;
            const identities = [
              ...s.commits.filter((c) => commitRepo(c) === repo).map((c) => authorLabel(c.author, c.email)),
              ...(await fetchLogUsers(repo)),
            ];
            return expandLogAuthors(
              [
                ...new Set([
                  ...resolveAuthors(f.authors, user),
                  ...(f.authors.includes(ME) && userName ? [userName] : []),
                ]),
              ],
              identities,
            );
          })()
        : [];
      if (f.authors.length && !ownAuthors.length) return null;
      const [hit] = await call(
        commands.vcsLog(repo, {
          skip: 0,
          limit: 1,
          summaryOnly: true,
          speedSearch: query,
          searchFields,
          branch: null,
          branches,
          authors: ownAuthors,
          authorsExact: true,
          path: f.path,
          paths: f.paths?.filter((path) => logPathRepository(path, ownerRoots) === repo),
          follow: tab?.kind === "history",
          author: null,
          text: f.text.trim() || null,
          textRegex: f.regex,
          textMatchCase: f.matchCase,
          range: null,
          ranges: ((repo && f.repoRanges?.[repo]) || f.range)?.split(/\s+/).filter(Boolean) ?? [],
          order: o.sort,
          firstParent: o.firstParent,
          noMerges: o.noMerges,
          sinceMs: f.date?.after ?? null,
          untilMs: f.date?.before ?? null,
        }),
      );
      return hit ? { ...hit, repo } : null;
    }),
  );
  if (!valid()) return false;
  const hit = results.flatMap((r) => (r.status === "fulfilled" && r.value ? [r.value] : []))[0];
  if (!hit) return false;
  const repo = commitRepo(hit) ?? null;
  const find = () => logState(id).commits.find((c) => c.id === hit.id && (!commitRepo(c) || commitRepo(c) === repo));
  let found = find();
  if (!found) {
    setViewState(id, { seek: { repo, id: hit.id } });
    const load = reloadLog({}, id);
    generation = logState(id).generation;
    await load;
    if (!valid()) return false;
    found = find();
    if (!found) {
      setViewState(id, { seek: null });
      return false;
    }
  }
  selectCommit(commitKey(found), true);
  return true;
}
