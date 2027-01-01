/**
 * Repository state shared by all VCS views: working tree status, HEAD /
 * upstream info, branches and stashes. Refreshed (debounced) on `vcsChanged`
 * and `fsChanged` events, when the editor saves a file and after every operation.
 *
 * A project may hold several repositories (IDEA's VCS roots: nested clones,
 * submodules). Status covers all of them; branch info, branches and stashes are
 * those of the selected repository (`repo`), which branch / log / remote
 * operations act on.
 */
import { onWorkflowSettingsChange, workflowSettings } from "@/platform/workflowSettings";
import { create } from "zustand";
import type { Branch, BranchInfo, FileStatus, Stash, TrackedTip, UnfetchedBranch, VcsKind } from "@/bindings";
import { onEditorEvent } from "@/editor/api";
import { call, commands, isErrorKind, isTauri, onIdeEvent } from "@/platform/ipc";
import { setContext } from "@/platform/context";
import { setOtherVcsRoots } from "@/platform/gitEnabled";
import { useProject } from "@/platform/project";
import { setFileDecorations } from "@/workbench/contributions";
import { renamedFromPath } from "./changes";
import {
  baseName,
  effectiveKind,
  KIND_COLOR,
  repoLabel,
  rootOf,
  setIndexless,
  statusDecorations,
  stripSlash,
} from "./model";

/** Keep consumers of the ref list idle while fresh IPC results describe the same branches. */
export function sameBranches(previous: Branch[] | undefined, branches: Branch[]): boolean {
  return (
    previous === branches ||
    (previous?.length === branches.length && JSON.stringify(previous) === JSON.stringify(branches))
  );
}

export interface RepoHead {
  head: string | null;
  headCommit: string | null;
  shallow?: boolean;
  interactiveRebase?: boolean;
  /** The root `.gitattributes` tracks files with Git LFS. */
  lfs?: boolean;
  /** Submodules (repository-relative) whose checkout was never initialized. */
  uninitializedSubmodules?: string[];
}

export interface VcsState {
  /** The open project is a git repository. */
  available: boolean;
  root: string | null;
  /** Repository roots, the project's own repository first. */
  roots: string[];
  /** Repository roots whose worktree or git directory is currently missing / unmounted. */
  unavailableRoots: string[];
  /** Those of `unavailableRoots` that are worktrees someone deleted: no warning is shown for them. */
  deletedRoots: string[];
  /** Whether any repository has a configured remote, or null until known. */
  hasRemotes: boolean | null;
  unfetched: ReadonlyMap<string, ReadonlyMap<string, UnfetchedBranch>>;
  branchRoots: Record<string, string>;
  /** Root → merge / rebase / cherry-pick / revert in progress there. */
  operations: Record<string, string>;
  /** Root → its current branch (`head` null when detached) and HEAD commit. */
  heads: Record<string, RepoHead>;
  /** Root → the version control system holding it (Git unless a non-Git backend found it). */
  kinds: Record<string, VcsKind>;
  /** Roots opened read-only through an external log (agent worktrees), not project repositories. */
  externalRoots: ReadonlySet<string>;
  /** The selected repository's root (branch widget, log, push…). */
  repo: string | null;
  status: FileStatus[];
  /** Files whose Git conflict stages can be restored during the current operation. */
  resolvedConflicts: ReadonlySet<string>;
  /** `status` reflects the repository (false until the first refresh). */
  statusLoaded: boolean;
  /**
   * Why the last read of the changes failed: `status` is older than that read and unverified, so
   * nothing may be committed from it. Unlike `error`, a failed branch or stash lookup leaves it null.
   */
  statusError: string | null;
  /**
   * `status` covers every repository of the project: the search for nested ones has ended and none
   * joined or left since the refresh before.
   */
  rootsSettled: boolean;
  /** Absolute path (no trailing slash) → status. */
  byPath: Map<string, FileStatus>;
  branch: BranchInfo | null;
  /** Repository that supplied `branch`; selection can change while a refresh is in flight. */
  branchRoot: string | null;
  branches: Branch[];
  branchesLoaded: boolean;
  stashes: Stash[];
  stashesLoaded: boolean;
  /** Bumped after each refresh; gutters re-query hunks when it changes. */
  version: number;
  /** Git metadata changed, or the user requested fresh Log refs. */
  refsVersion: number;
  /** Per-repository ref version: advances only for repositories whose refs changed (or on manual refresh). */
  repoRefsVersion: Record<string, number>;
  /** Last server refs token (`refsVersion:head:headCommit`) per Git repository, when reported by `vcsRoots`. */
  serverRefsKeys: Record<string, string>;
  /** Whether each Git repository has any tags, when reported by `vcsRoots`. */
  repoHasTags: Record<string, boolean>;
  loading: boolean;
  error: string | null;
  /** A network operation (fetch / pull / push) is running. */
  remoteBusy: string | null;
}

const initial: VcsState = {
  available: false,
  root: null,
  roots: [],
  unavailableRoots: [],
  deletedRoots: [],
  hasRemotes: null,
  unfetched: new Map(),
  branchRoots: {},
  operations: {},
  heads: {},
  kinds: {},
  externalRoots: new Set(),
  repo: null,
  status: [],
  resolvedConflicts: new Set(),
  statusLoaded: false,
  statusError: null,
  rootsSettled: false,
  byPath: new Map(),
  branch: null,
  branchRoot: null,
  branches: [],
  branchesLoaded: false,
  stashes: [],
  stashesLoaded: false,
  version: 0,
  refsVersion: 0,
  repoRefsVersion: {},
  serverRefsKeys: {},
  repoHasTags: {},
  loading: false,
  error: null,
  remoteBusy: null,
};

export const useVcs = create<VcsState>(() => ({ ...initial }));

// Clear cached Git ref lists whenever server ref tokens are cleared (project switch, disconnect, or store reset).
useVcs.subscribe((s, prev) => {
  if (!Object.keys(s.serverRefsKeys).length && Object.keys(prev.serverRefsKeys).length) {
    clearGitRefCaches();
  }
});

// A file of another system's working copy has no index (its added files show as added).
setIndexless((path) => {
  const { roots, kinds } = useVcs.getState();
  const root = rootOf(path, roots);
  return !!root && (kinds[root] ?? "git") !== "git";
});

/** Root of the selected repository; `null` = the project's primary one. */
export function currentRepo(): string | null {
  return useVcs.getState().repo;
}

/** Commits for a list that draws no graph, read without waiting for a Git Log that is loading. */
export const logOf = (branch: string, limit: number, range: string | null = null, repo = currentRepo()) =>
  call(commands.vcsLog(repo, { branch, path: null, author: null, text: null, range, skip: 0, limit, listOnly: true }));

/**
 * Hook: the version control system of `root`, or of the selected repository (the `vcsKind`
 * context key). Actions of the selected repository go by it; actions over every repository
 * (Stash, Worktrees) by the `vcsAnyGit` key.
 */
export function useVcsKind(root?: string | null): VcsKind {
  return useVcs((s) => kindOf(s, root ?? s.repo ?? s.roots[0]));
}

/** Hook: the project has a Git repository (or no repository yet): Stash and Worktrees apply. */
export function useAnyGit(): boolean {
  return useVcs((s) => !s.roots.length || s.roots.some((root) => kindOf(s, root) === "git"));
}

/** The version control system of `root`, or of the selected repository. */
export function vcsKindOf(root?: string | null): VcsKind {
  const s = useVcs.getState();
  return kindOf(s, root ?? s.repo ?? s.roots[0]);
}

/**
 * `repo` when it is a root of `kind`, else the project's first root of that kind (else `repo`):
 * Git's dialogs start on a Git repository and Subversion's on a working copy, whichever root
 * is selected, as their repository pickers list only roots of their own system.
 */
export function rootOfKind(repo: string | null, kind: VcsKind = "git"): string | null {
  if (vcsKindOf(repo) === kind) return repo;
  return useVcs.getState().roots.find((root) => vcsKindOf(root) === kind) ?? repo;
}

/** The Annotate item for `path`: blame is Git's word, other systems annotate. */
export function annotateLabel(path: string | null | undefined): string {
  return vcsKindOf(path ? repoOf(path) : null) === "git" ? "Annotate with Git Blame" : "Annotate";
}

/** Keeps [`setOtherVcsRoots`] in step with the project's roots (Enable Git integration leaves them). */
export function trackOtherVcsRoots(): () => void {
  const sync = (s: VcsState) => {
    const kinds = new Set(s.roots.map((root) => kindOf(s, root)));
    const [only] = kinds;
    const menu = kinds.size > 1 ? "vcs" : only === "subversion" ? "svn" : only === "perforce" ? "vcs" : "git";
    setOtherVcsRoots(
      [...kinds].some((kind) => kind !== "git"),
      menu,
    );
  };
  sync(useVcs.getState());
  const off = useVcs.subscribe(sync);
  return () => {
    off();
    setOtherVcsRoots(false);
  };
}

/** The unavailable repositories to warn about. */
export function lostRoots(s: Pick<VcsState, "unavailableRoots" | "deletedRoots">): string[] {
  return s.unavailableRoots.filter((r) => !s.deletedRoots.includes(r));
}

function kindOf(s: Pick<VcsState, "kinds">, root: string | null | undefined): VcsKind {
  return (root && s.kinds[root]) || "git";
}

/** Hook: the selected repository is a Perforce workspace. */
export function usePerforce(): boolean {
  return useVcsKind() === "perforce";
}

/** Root of the selected repository, which its log's and diffs' repository-relative paths are relative to. */
export function currentRepoRoot(): string | null {
  const s = useVcs.getState();
  return s.repo ?? s.roots[0] ?? (s.unavailableRoots.length > 0 ? null : s.root);
}

/** An observation stops applying as soon as the tracking configuration or local ref changes. */
export function unfetchedBranch(
  observations: VcsState["unfetched"],
  repo: string | null,
  branch: string | null | undefined,
  tip: TrackedTip | null | undefined,
): UnfetchedBranch | undefined {
  if (!repo || !branch || !tip) return undefined;
  const pending = observations.get(repo)?.get(branch);
  if (
    pending?.trackedTip.commit === tip.commit &&
    pending.trackedTip.tracking.remote === tip.tracking.remote &&
    pending.trackedTip.tracking.branch === tip.tracking.branch
  )
    return pending;
}

/** Root of the innermost repository containing `path`. */
export function repoOf(path: string, roots: readonly string[] = useVcs.getState().roots): string | null {
  return rootOf(path, roots);
}

/** Repository name for display. */
export function repoName(root: string): string {
  return repoLabel(root, useVcs.getState().root);
}

/**
 * A repository that just stopped in a merge / rebase / cherry-pick / revert (e.g. on
 * conflicts after Update Project) while `shown` has none in progress: it is selected so
 * the banner, the branch widget and Continue / Abort act on it.
 */
export function attentionRepo(
  shown: string | null,
  before: Record<string, string>,
  now: Record<string, string>,
): string | null {
  if (shown && now[shown]) return null;
  return Object.keys(now).find((root) => !before[root]) ?? null;
}

let gitWork = 0;
const gitWorkListeners = new Set<(active: boolean) => void>();

/** Called when IDE-initiated Git work starts and when the last such operation ends. */
export function onGitWorkChange(listener: (active: boolean) => void): () => void {
  gitWorkListeners.add(listener);
  return () => gitWorkListeners.delete(listener);
}

function notifyGitWork(active: boolean) {
  for (const listener of gitWorkListeners) {
    try {
      listener(active);
    } catch (error) {
      console.warn("Git work listener failed", error);
    }
  }
}

/** Marks a git command as running until the returned function is called. */
export function beginGitWork(): () => void {
  if (gitWork === 0) notifyGitWork(true);
  gitWork++;
  let ended = false;
  return () => {
    if (!ended) {
      gitWork--;
      if (gitWork === 0) notifyGitWork(false);
    }
    ended = true;
  };
}

/**
 * A git command is running or an operation is stopped in some repository: local
 * changes may be put aside for the time being (merge, rebase, update), so files that
 * look unchanged now may come back.
 */
export function localChangesMayBeAside(): boolean {
  const s = useVcs.getState();
  return gitWork > 0 || !!s.remoteBusy || Object.keys(s.operations).length > 0 || !!s.branch?.operation;
}

/** Selects the repository branch / log / remote operations act on. */
export function selectRepo(root: string): Promise<void> {
  if (useVcs.getState().repo === root) return Promise.resolve();
  useVcs.setState({ repo: root, branches: [], branchesLoaded: false, stashes: [], stashesLoaded: false });
  setContext("vcsKind", kindOf(useVcs.getState(), root));
  return refreshNow();
}

/** Selects `root` and loads its branches, so branch operations act on it. */
export async function focusRepo(root: string): Promise<void> {
  await selectRepo(root);
  if (!useVcs.getState().branchesLoaded) await loadBranches();
}

/** Whether the changed file still exists in the working tree (not deleted there). */
export const existsOnDisk = (f: FileStatus) => f.unstaged !== "deleted" && !(f.staged === "deleted" && !f.unstaged);

export function conflictedFiles(status: readonly FileStatus[] = useVcs.getState().status): FileStatus[] {
  return status.filter((f) => effectiveKind(f) === "conflicted");
}

// Reopening the same root starts a new lifetime.
let projectGeneration = 0;

let timer: ReturnType<typeof setTimeout> | undefined;
/** A full refresh is queued; it answers for every path an incremental one would. */
let pendingFull = false;
let pendingRefs = false;
/** Paths of watcher batches waiting for an incremental refresh. */
const pendingPaths = new Set<string>();
/** Repository roots queued by repo-scoped `vcsChanged` events. */
const pendingRepoRoots = new Set<string>();
/** Above this many paths one full read is cheaper than a pathspec that big. */
const PATH_BATCH_LIMIT = 200;
let inflight: Promise<void> | null = null;
/** The refresh queued behind `inflight` (it may have started before the caller's change). */
let followUp: Promise<void> | null = null;
let conflictListener: ((files: FileStatus[]) => void) | null = null;
let conflictsClearedListener: ((files: FileStatus[]) => void) | null = null;

/** Called when a changed set of conflicted files remains non-empty. */
export function onConflictsChanged(fn: (files: FileStatus[]) => void) {
  conflictListener = fn;
}

/** Reports the last unresolved files when all conflicts are resolved or the operation ends. */
export function onConflictsCleared(fn: (files: FileStatus[]) => void) {
  conflictsClearedListener = fn;
}

/**
 * A file rewritten every few hundred ms makes the watcher send a batch that often; restarting the
 * delay on each one would hold every queued refresh until the writes stop. Like the backend
 * watcher's MAX_DELAY, a queued refresh waits at most this long after the first request.
 */
const MAX_REFRESH_WAIT = 1000;
let refreshDue = 0;
/** When the armed timer fires. */
let timerDue = 0;

function armTimer(delay: number) {
  const now = Date.now();
  if (timer === undefined) refreshDue = now + MAX_REFRESH_WAIT;
  clearTimeout(timer);
  timerDue = Math.max(now, Math.min(now + delay, refreshDue));
  timer = setTimeout(() => {
    timer = undefined;
    void runScheduled();
  }, timerDue - now);
}

export function scheduleRefresh(delay = 200, checkRefs = true) {
  if (!useVcs.getState().available) return;
  pendingFull = true;
  pendingRefs ||= checkRefs;
  pendingPaths.clear();
  pendingRepoRoots.clear();
  armTimer(delay);
}

/**
 * Queues a single repository root for refresh after a repo-scoped `vcsChanged` event so
 * multi-repo workspaces avoid re-walking every unchanged repository. Falls back to a full
 * refresh when the root is unknown (e.g. an umbrella project root), only one repository is
 * registered, or status has not loaded yet.
 */
export function scheduleRepoRefresh(root: string, delay = 200) {
  const s = useVcs.getState();
  if (!s.available) return;
  if (pendingFull) {
    pendingRefs = true;
    return;
  }
  const norm = stripSlash(root);
  const matched = s.roots.find((r) => stripSlash(r) === norm);
  if (matched && s.statusLoaded && s.roots.length > 1 && !lostRoots(s).length) {
    pendingRepoRoots.add(matched);
    pendingRefs = true;
    if (pendingRepoRoots.size >= s.roots.length) {
      scheduleRefresh(delay, true);
      return;
    }
    armTimer(delay);
    return;
  }
  scheduleRefresh(delay, true);
}

/**
 * Queues `paths` for an incremental refresh: a watcher batch names a few files, and asking git
 * about those only keeps the work proportional to the batch. Nothing is queued behind a full
 * refresh, which answers for them anyway.
 */
export function schedulePathsRefresh(paths: readonly string[], delay = 250) {
  if (!useVcs.getState().available || pendingFull) return;
  for (const path of paths) pendingPaths.add(path);
  armTimer(delay);
}

/** What the watcher counts as an ignore-rule change (`EventFilter::batch_with_folders` in ide-vfs). */
const isIgnoreRules = (path: string) =>
  [".gitignore", ".ignore"].includes(baseName(path)) || path.endsWith("/.git/info/exclude");

function scheduleFilesRefresh(paths: readonly string[], ignoreRules: boolean, delay: number) {
  // Ignore-rule changes re-filter every path: only a full status answers for them.
  if (ignoreRules) return scheduleRefresh(delay, false);
  // `.git/**` internals show up through other watchers too; refreshing status
  // on those alone rewrites `.git/index` and re-triggers the `fsChanged` handler.
  const changed = paths.filter((path) => !/(^|[/\\])\.git([/\\]|$)/.test(path));
  if (changed.length) schedulePathsRefresh(changed, delay);
}

/** Long enough for the watcher to report the same save first, so both end in one status read. */
const SAVE_REFRESH_DELAY = 500;

function scheduleSavedRefresh(path: string) {
  const { statusLoaded, roots, unavailableRoots } = useVcs.getState();
  // Before the first read the roots are unknown; an unavailable one may be back.
  if (statusLoaded && !repoOf(path, [...roots, ...unavailableRoots])) return;
  // Joins a refresh that is already queued, without putting it off.
  const delay = timer === undefined ? SAVE_REFRESH_DELAY : Math.min(SAVE_REFRESH_DELAY, timerDue - Date.now());
  scheduleFilesRefresh([path], isIgnoreRules(path), delay);
}

/** A save must reach the status without the watcher, which can miss a change or report it late. */
async function refreshSaved(path: string, signal: AbortSignal) {
  if (!useVcs.getState().available) return;
  scheduleSavedRefresh(path);
  // Git lists a file opened through a linked folder under its real path.
  const generation = projectGeneration;
  const real = await call(commands.fsCanonicalize(path)).catch(() => path);
  if (real !== path && !signal.aborted && generation === projectGeneration) scheduleSavedRefresh(real);
}

let frozen = 0;
let heldWhileFrozen = false;

/**
 * Holds the background (watcher-driven) status refreshes while an update shelves the local
 * changes and brings them back, so the Changes view keeps listing them instead of emptying for
 * a moment; one refresh follows. IDEA freezes its change list the same way during Git operations.
 */
export function freezeLocalChanges(): () => void {
  frozen++;
  let thawed = false;
  return () => {
    if (thawed) return;
    thawed = true;
    frozen--;
    if (frozen === 0 && heldWhileFrozen) {
      heldWhileFrozen = false;
      scheduleRefresh(0);
    }
  };
}

async function runScheduled(): Promise<void> {
  // A follow-up run takes what the armed timer was waiting for; left armed, the timer would find
  // an empty queue, which reads as a full refresh.
  clearTimeout(timer);
  timer = undefined;
  if (frozen > 0) {
    heldWhileFrozen = true;
    pendingPaths.clear();
    return;
  }
  const full = pendingFull;
  pendingFull = false;
  if (full || (pendingPaths.size === 0 && pendingRepoRoots.size === 0)) {
    pendingRepoRoots.clear();
    pendingPaths.clear();
    return refreshStatus(pendingRefs);
  }
  if (pendingRepoRoots.size > 0) {
    const repos = [...pendingRepoRoots];
    pendingRepoRoots.clear();
    if (pendingPaths.size > 0) {
      const roots = useVcs.getState().roots;
      for (const p of pendingPaths) {
        const owner = repoOf(p, roots);
        if (owner && !repos.includes(owner)) repos.push(owner);
      }
      pendingPaths.clear();
    }
    const s = useVcs.getState();
    // Git answers for both the nested repository and the entry its parent owns. Other
    // backends may answer only for the enclosing working copy.
    const needsFull = repos.some((root) => {
      const owner = repoOf(root, s.roots);
      return !owner || (owner !== root && (s.kinds[root] !== "git" || s.kinds[owner] !== "git"));
    });
    if (
      !s.statusLoaded ||
      s.statusError !== null ||
      lostRoots(s).length > 0 ||
      repos.length >= s.roots.length ||
      needsFull
    ) {
      return refreshStatus(pendingRefs);
    }
    return refreshStatus(pendingRefs, repos);
  }
  const paths = [...pendingPaths];
  pendingPaths.clear();
  return refreshPathsNow(paths);
}

/**
 * Refreshes status + branch info now. Concurrent calls coalesce; the returned
 * promise always settles after a refresh that started after this call, so callers
 * that await it read the state their operation produced.
 */
export function refreshNow(): Promise<void> {
  // A file confirmation can request status immediately after an operation queued a refresh.
  // Consume that timer and its watcher paths in the same full read.
  if (timer !== undefined && frozen === 0) {
    pendingFull = pendingRefs = true;
    return runScheduled();
  }
  return refreshStatus(true);
}

function refreshStatus(checkRefs: boolean, scopedRepos?: readonly string[]): Promise<void> {
  if (!useVcs.getState().available) return Promise.resolve();
  pendingRefs ||= checkRefs;
  if (inflight) {
    // A full refresh answers for every path: queue it as one, drained after the running read, so a
    // pending batch of paths cannot swallow it (and the caller still reads the state it produced).
    if (scopedRepos?.length && !pendingFull) {
      for (const r of scopedRepos) pendingRepoRoots.add(r);
    } else {
      pendingFull = true;
    }
    followUp ??= inflight.then(() => {
      followUp = null;
      return runScheduled();
    });
    return followUp;
  }
  const generation = projectGeneration;
  const refreshRefs = pendingRefs;
  pendingRefs = false;
  const scopedList = scopedRepos?.length ? [...scopedRepos] : null;
  let bumpRefsVersion = false;
  let changedRefRepos: string[] = [];
  let published = false;
  let readAgain = false;
  const run = (async () => {
    useVcs.setState({ loading: true });
    try {
      const s = useVcs.getState();
      const scoped = Promise.all([
        call(commands.vcsBranchInfo(s.repo)),
        s.stashesLoaded ? call(commands.vcsStashes(s.repo)) : null,
      ]).then(
        (values) => ({ values }),
        (error: unknown) => ({ error }),
      );
      const [vcsRoots, status, selected] = await Promise.all([
        call(commands.vcsRoots()),
        call(scopedList ? commands.vcsStatusPaths(scopedList) : commands.vcsStatus()).then(
          (files) => ({ files }),
          (error: unknown) => ({ error }),
        ),
        scoped,
      ]);
      if (generation !== projectGeneration) return;
      if (!vcsRoots.length) {
        useVcs.setState({ ...initial, root: s.root, version: s.version });
        setContext("vcsAvailable", false);
        setContext("vcsKind", "git");
        setContext("vcsAnyGit", true);
        setContext("vcsAnySvn", false);
        setContext("vcsShallowRepositories", "");
        setContext("vcsLfsRepositories", false);
        setContext("vcsUninitializedSubmodules", false);
        setFileDecorations("vcs", new Map());
        return;
      }
      const activeRoots = vcsRoots.filter((r) => !r.unavailable);
      const unavailableRoots = vcsRoots.filter((r) => r.unavailable).map((r) => r.root);
      const roots = activeRoots.map((r) => r.root);
      const sameRoots = roots.join("\n") === s.roots.join("\n");
      const sameUnavailable = unavailableRoots.join("\n") === s.unavailableRoots.join("\n");
      const nextUnavailable = sameUnavailable ? s.unavailableRoots : unavailableRoots;
      const deleted = vcsRoots.filter((r) => r.deleted).map((r) => r.root);
      const deletedRoots = deleted.join("\n") === s.deletedRoots.join("\n") ? s.deletedRoots : deleted;
      if (!roots.length) {
        useVcs.setState({
          roots: s.roots.length ? [] : s.roots,
          rootsSettled: false,
          unavailableRoots: nextUnavailable,
          deletedRoots,
          repo: null,
          hasRemotes: null,
          operations: Object.keys(s.operations).length ? {} : s.operations,
          heads: Object.keys(s.heads).length ? {} : s.heads,
          resolvedConflicts: s.resolvedConflicts.size ? new Set() : s.resolvedConflicts,
          branchRoots: Object.keys(s.branchRoots).length ? {} : s.branchRoots,
          serverRefsKeys: Object.keys(s.serverRefsKeys).length ? {} : s.serverRefsKeys,
          repoHasTags: Object.keys(s.repoHasTags).length ? {} : s.repoHasTags,
          branches: s.branches.length ? [] : s.branches,
          branchesLoaded: false,
          stashes: s.stashes.length ? [] : s.stashes,
          stashesLoaded: false,
          statusError: null,
          error: null,
        });
        setContext("vcsAvailable", true);
        setContext("vcsShallowRepositories", "");
        setContext("vcsLfsRepositories", false);
        setContext("vcsUninitializedSubmodules", false);
        applyStatus([], null, null);
        return;
      }
      const queriedRepo = s.repo ?? vcsRoots[0]?.root ?? null;
      if (queriedRepo && !roots.includes(queriedRepo)) {
        // Keep the loaded flags so the retry also reads the new repository's branch and stash lists.
        useVcs.setState({
          roots: sameRoots ? s.roots : roots,
          unavailableRoots: nextUnavailable,
          deletedRoots,
          repo: roots[0]!,
          branchRoot: null,
          branch: null,
          branches: [],
          stashes: [],
        });
        readAgain = true;
        return;
      }
      if ("error" in status) throw status.error;
      const hasRemotes = activeRoots.some((r) => r.hasRemotes === true)
        ? true
        : activeRoots.every((r) => r.hasRemotes === false)
          ? false
          : null;
      useVcs.setState({ hasRemotes });
      const currentState = useVcs.getState();
      if (scopedList && (!sameRoots || !currentState.statusLoaded)) {
        readAgain = true;
        return;
      }
      published = true;
      const nextStatus = scopedList
        ? mergeRepoStatus(currentState.status, roots, scopedList, status.files)
        : status.files;
      const branchRoots = Object.fromEntries(activeRoots.map((r) => [r.root, r.branchRoot]));
      const sameBranchRoots = sameRoots && roots.every((root) => branchRoots[root] === s.branchRoots[root]);
      const kinds = Object.fromEntries(vcsRoots.map((r) => [r.root, r.kind]));
      const nextServerRefsKeys: Record<string, string> = {};
      const nextRepoHasTags: Record<string, boolean> = {};
      let unknownServerRefs = false;
      const changedSet = new Set<string>();
      for (const r of activeRoots) {
        if (r.kind === "git" && r.refsVersion != null) {
          const key = `${r.refsVersion}:${r.head ?? ""}:${r.headCommit ?? ""}`;
          nextServerRefsKeys[r.root] = key;
          const prevKey = currentState.serverRefsKeys[r.root];
          if (prevKey !== undefined && prevKey !== key) changedSet.add(r.root);
        } else if (r.kind === "git") {
          unknownServerRefs = true;
          if (refreshRefs) changedSet.add(r.root);
        }
        if (r.kind === "git" && r.hasTags != null) {
          nextRepoHasTags[r.root] = r.hasTags;
        }
      }
      changedRefRepos = [...changedSet];
      bumpRefsVersion =
        changedRefRepos.length > 0 || (refreshRefs && (unknownServerRefs || activeRoots.some((r) => r.kind !== "git")));
      const sameServerKeys =
        Object.keys(nextServerRefsKeys).length === Object.keys(currentState.serverRefsKeys).length &&
        Object.entries(nextServerRefsKeys).every(([k, v]) => currentState.serverRefsKeys[k] === v);
      const sameHasTags =
        Object.keys(nextRepoHasTags).length === Object.keys(currentState.repoHasTags).length &&
        Object.entries(nextRepoHasTags).every(([k, v]) => currentState.repoHasTags[k] === v);
      const nextRepoRefsVersion =
        changedRefRepos.length > 0
          ? {
              ...currentState.repoRefsVersion,
              ...Object.fromEntries(changedRefRepos.map((r) => [r, (currentState.repoRefsVersion[r] ?? 0) + 1])),
            }
          : currentState.repoRefsVersion;
      const ownership = {
        statusError: null,
        rootsSettled: sameRoots && !vcsRoots.some((r) => r.searching),
        unavailableRoots: nextUnavailable,
        deletedRoots,
        kinds:
          Object.keys(s.kinds).length === vcsRoots.length && vcsRoots.every((r) => s.kinds[r.root] === r.kind)
            ? s.kinds
            : kinds,
        branchRoots: sameBranchRoots ? s.branchRoots : branchRoots,
        ...(sameServerKeys ? {} : { serverRefsKeys: nextServerRefsKeys }),
        ...(sameHasTags ? {} : { repoHasTags: nextRepoHasTags }),
        ...(changedRefRepos.length > 0 ? { repoRefsVersion: nextRepoRefsVersion } : {}),
      };
      if ("error" in selected) {
        // Publish the successful worktree scan with its repository ownership while keeping the selection.
        useVcs.setState({ ...ownership, roots: sameRoots ? s.roots : roots });
        applyStatus(nextStatus, currentState.branch, currentState.branchRoot);
        throw selected.error;
      }
      const [branch, stashes] = selected.values;
      const operations = Object.fromEntries(activeRoots.filter((r) => r.operation).map((r) => [r.root, r.operation!]));
      // `null` (before the first refresh) is the primary repository, listed first.
      const shown = currentState.repo && roots.includes(currentState.repo) ? currentState.repo : roots[0]!;
      const repo = attentionRepo(shown, s.operations, operations) ?? shown;
      const heads = Object.fromEntries(
        activeRoots.map((r) => [
          r.root,
          {
            head: r.head,
            headCommit: r.headCommit,
            shallow: !!r.shallow,
            interactiveRebase: r.interactiveRebase,
            lfs: r.lfs,
            uninitializedSubmodules: r.uninitializedSubmodules,
          },
        ]),
      );
      const resolvedConflicts = new Set(activeRoots.flatMap((r) => r.resolvedConflicts ?? []));
      const externalRoots = new Set(vcsRoots.filter((r) => r.external === true).map((r) => r.root));
      useVcs.setState({
        ...ownership,
        ...(!sameRoots && { roots }),
        operations,
        heads,
        kinds:
          Object.keys(s.kinds).length === vcsRoots.length && vcsRoots.every((r) => s.kinds[r.root] === r.kind)
            ? s.kinds
            : kinds,
        externalRoots,
        resolvedConflicts,
      });
      // A new operation can switch repositories just like a selection in the branch popup.
      if (repo !== shown) void selectRepo(repo);
      else if (repo !== currentState.repo) useVcs.setState({ repo });
      // The root selected now: another may have been selected while this refresh ran.
      setContext("vcsKind", kindOf({ kinds }, useVcs.getState().repo ?? repo));
      setContext(
        "vcsAnyGit",
        vcsRoots.some((r) => r.kind === "git"),
      );
      setContext(
        "vcsAnySvn",
        activeRoots.some((r) => r.kind === "subversion"),
      );
      setContext(
        "vcsLfsRepositories",
        activeRoots.some((r) => r.lfs),
      );
      setContext(
        "vcsUninitializedSubmodules",
        activeRoots.some((r) => r.uninitializedSubmodules?.length),
      );
      setContext(
        "vcsShallowRepositories",
        activeRoots
          .filter((r) => r.shallow)
          .map((r) => r.root)
          .join("\n"),
      );
      applyStatus(nextStatus, branch, s.repo ?? roots[0] ?? null);
      const liveState = useVcs.getState();
      const selectedRepo = liveState.repo ?? roots[0] ?? null;
      // Git's branches are local refs. Another system's lines are on its server: they are read
      // when the branches popup opens (`loadBranches`), never in a background refresh, so an
      // offline server or a login prompt cannot hold up the Changes view.
      const needBranches =
        liveState.branchesLoaded &&
        selectedRepo !== null &&
        kindOf(liveState, selectedRepo) === "git" &&
        // Without a refs token, don't repeat a lookup first made during this scan.
        (nextServerRefsKeys[selectedRepo] === undefined
          ? selectedRepo === queriedRepo && s.branchesLoaded
          : changedSet.has(selectedRepo) || cachedGitBranches(selectedRepo) === undefined);
      const branches = needBranches ? await branchLines(selectedRepo, false) : null;
      if (generation !== projectGeneration) return;
      // Stashes were requested before the status scan, branches after it. Each needs its own root check.
      const current = currentRepoRoot();
      useVcs.setState((state) => ({
        ...(current === selectedRepo &&
          branches && { branches: sameBranches(state.branches, branches) ? state.branches : branches }),
        ...(current === queriedRepo && stashes && { stashes }),
        error: null,
      }));
    } catch (e) {
      if (generation === projectGeneration) {
        const error = e instanceof Error ? e.message : String(e);
        useVcs.setState(published ? { error } : { error, statusError: error });
      }
    } finally {
      if (generation === projectGeneration) {
        useVcs.setState((st) => ({
          loading: false,
          version: st.version + 1,
          refsVersion: bumpRefsVersion ? st.refsVersion + 1 : st.refsVersion,
        }));
      }
    }
  })();
  // Callers act on what this read found, so they also wait for the read that replaces it.
  inflight = run.then(() => {
    inflight = null;
    return readAgain ? refreshNow() : undefined;
  });
  return inflight;
}

/**
 * Refreshes the status of `paths` only and merges it into the loaded one. Anything that makes a
 * scoped answer unreliable — nothing loaded yet, a large batch, a full refresh in flight — falls
 * back to the full refresh, which is always correct.
 */
export function refreshPathsNow(paths: readonly string[]): Promise<void> {
  const state = useVcs.getState();
  if (
    !state.available ||
    !state.statusLoaded ||
    // The answer for a few paths cannot verify the other rows.
    state.statusError !== null ||
    paths.length === 0 ||
    paths.length > PATH_BATCH_LIMIT ||
    lostRoots(state).length > 0 ||
    // It may be back.
    paths.some((path) => repoOf(path, state.deletedRoots))
  ) {
    return refreshStatus(false);
  }
  if (inflight) {
    // Coalesce with the running refresh: the queued run drains every path that arrived meanwhile,
    // so a second batch is not answered with the first one's list.
    for (const path of paths) pendingPaths.add(path);
    followUp ??= inflight.then(() => {
      followUp = null;
      return runScheduled();
    });
    return followUp;
  }
  const generation = projectGeneration;
  const run = (async () => {
    try {
      const fresh = await call(commands.vcsStatusPaths([...paths]));
      if (generation !== projectGeneration) return false;
      const current = useVcs.getState();
      // The rename check already finds the rows outside the batch; the merge reuses them.
      const merged = current.statusLoaded ? mergeScoped(current.status, paths, fresh) : null;
      if (!merged) return false;
      applyStatus(merged, current.branch);
      useVcs.setState((st) => ({ version: st.version + 1 }));
      return true;
    } catch {
      return false;
    }
  })();
  const done = run.then((ok) => {
    inflight = null;
    return ok || generation !== projectGeneration ? undefined : refreshStatus(false);
  });
  inflight = done;
  return done;
}

/**
 * `base` with the entries owned by any repository in `changedRepos` replaced by `fresh`.
 * Ownership is determined by innermost root (`repoOf`), so refreshing an enclosing repository
 * preserves entries belonging to nested repositories while still updating any path in `fresh`.
 */
export function mergeRepoStatus(
  base: readonly FileStatus[],
  roots: readonly string[],
  changedRepos: readonly string[],
  fresh: readonly FileStatus[],
): FileStatus[] {
  const changed = new Set(changedRepos.map(stripSlash));
  // A submodule's gitlink belongs to its parent, but a read of the submodule root
  // answers for the gitlink too. A clean gitlink has no row in fresh.
  const answered = new Set(changed);
  for (const f of fresh) answered.add(stripSlash(f.path));
  const keep = (f: FileStatus) => {
    const owner = repoOf(f.path, roots);
    return (!owner || !changed.has(stripSlash(owner))) && !answered.has(stripSlash(f.path));
  };
  return [...base.filter(keep), ...fresh].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

/**
 * `base` with the entries of `changed` replaced by `fresh`: a path that is no longer changed drops
 * out of the list, a directory that went away drops everything below it, and new entries land in
 * path order. Only whole path segments match, so `src/a.txt` never absorbs `src/a.txt.bak`.
 */
export function mergeStatus(
  base: readonly FileStatus[],
  changed: readonly string[],
  fresh: readonly FileStatus[],
): FileStatus[] {
  const inBatch = coveredBy(changed);
  return withFresh(
    base.filter((f) => !inBatch(f.path)),
    fresh,
  );
}

/** `mergeStatus` for a scoped read, or null when the read may have split a rename (`pairsRenames`). */
export function mergeScoped(
  base: readonly FileStatus[],
  changed: readonly string[],
  fresh: readonly FileStatus[],
): FileStatus[] | null {
  const outside = outsideUnlessRenamed(base, changed, fresh);
  return outside && withFresh(outside, fresh);
}

/** `outside`, the rows the batch does not cover, with `fresh` added and sorted. */
function withFresh(outside: readonly FileStatus[], fresh: readonly FileStatus[]): FileStatus[] {
  // A path the read answered for replaces its old entry even when the batch did not name it.
  const answered = new Set(fresh.map((f) => stripSlash(f.path)));
  // Byte order, as the backend sorts a full status: a locale-aware compare would reorder it.
  return [...outside.filter((f) => !answered.has(stripSlash(f.path))), ...fresh].sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
  );
}

/** Whether `path` is one of `changed` or lies below one of them (whole segments only). */
function coveredBy(changed: readonly string[]): (path: string) => boolean {
  const exact = new Set(changed.map(stripSlash));
  const dirs = [...exact].map((path) => `${path}/`);
  return (path) => {
    const p = stripSlash(path);
    return exact.has(p) || dirs.some((dir) => p.startsWith(dir));
  };
}

/**
 * Whether a scoped read of `changed` may have split or missed a rename. Git pairs a deletion with an
 * addition across the whole index, and a pathspec read sees only one side: a staged `a → b` read for
 * `b` alone comes back as "added b" with the deletion of `a` gone. Such a batch takes the full status.
 */
export function pairsRenames(
  base: readonly FileStatus[],
  changed: readonly string[],
  fresh: readonly FileStatus[],
): boolean {
  return outsideUnlessRenamed(base, changed, fresh) === null;
}

/** The rows of `base` outside the batch, or null when `pairsRenames`. */
function outsideUnlessRenamed(
  base: readonly FileStatus[],
  changed: readonly string[],
  fresh: readonly FileStatus[],
): FileStatus[] | null {
  if (fresh.some((f) => f.renamedFrom)) return null;
  const inBatch = coveredBy(changed);
  if (base.some((f) => f.renamedFrom && (inBatch(f.path) || inBatch(renamedFromPath(f) ?? "")))) return null;
  // An addition and a deletion on either side of the batch may now pair up into a rename.
  const outside = base.filter((f) => !inBatch(f.path));
  const has = (list: readonly FileStatus[], kind: "added" | "deleted") =>
    list.some((f) => f.staged === kind || f.unstaged === kind);
  const pairs = (has(fresh, "added") && has(outside, "deleted")) || (has(fresh, "deleted") && has(outside, "added"));
  return pairs ? null : outside;
}

// Only remember links confirmed by the editor in this project. They are decorations,
// never Commit entries. While a document is open its buffer owns the result.
const linkedFiles = new Map<string, { changed: boolean; closed: boolean }>();
const pendingLinks = new Set<string>();
let refreshingLinks = false;

function decorateLinks() {
  const propagate = workflowSettings().vcs.showDirtyDirectories;
  const decoration = { color: KIND_COLOR.modified, propagate };
  const entries = new Map<string, typeof decoration>();
  for (const [path, link] of linkedFiles) if (link.changed) entries.set(path, decoration);
  setFileDecorations("vcs-linked", entries);
}

export function setLinkedFileChanged(path: string, changed: boolean | null) {
  const previous = linkedFiles.get(path);
  if (changed === null) linkedFiles.delete(path);
  else linkedFiles.set(path, { changed, closed: false });
  if (!!previous?.changed !== !!changed) decorateLinks();
}

// A close can beat the editor's debounced diff. Read the file on disk, then recheck
// on focus because a commit in the external repository need not send a VCS event.
async function refreshClosedLinks(paths: Iterable<string>) {
  for (const path of paths) if (linkedFiles.get(path)?.closed) pendingLinks.add(path);
  if (refreshingLinks) return;
  refreshingLinks = true;
  try {
    for (const path of pendingLinks) {
      pendingLinks.delete(path);
      // oxlint-disable-next-line no-await-in-loop -- bound external Git work across all closed tabs.
      await refreshClosedLink(path);
    }
  } finally {
    refreshingLinks = false;
  }
}

export async function linkedFileHasHistory(path: string) {
  const linked = await call(commands.vcsLinkedFileHasHistory(path));
  if (!linked && linkedFiles.get(path)?.changed) {
    // The history probe also returns false when it cannot resolve the target.
    // A missing file is definitive; a temporary access failure is not.
    try {
      await call(commands.fsEntryKind(path));
    } catch (error) {
      if (!isErrorKind(error, "notFound") && !isErrorKind(error, "invalidInput")) throw error;
    }
  }
  return linked;
}

async function refreshClosedLink(path: string) {
  const link = linkedFiles.get(path);
  if (!link?.closed) return;
  const current = () => linkedFiles.get(path) === link && link.closed && !pendingLinks.has(path);
  let changed: boolean;
  try {
    const linked = await linkedFileHasHistory(path);
    if (!current()) return;
    changed = linked && (await call(commands.vcsLineHunks(path))).length > 0;
  } catch {
    // A failed read says nothing about whether the last known change was reverted.
    return;
  }
  if (!current() || link.changed === changed) return;
  link.changed = changed;
  decorateLinks();
}

function clearChangedLinks() {
  pendingLinks.clear();
  if (!linkedFiles.size) return;
  linkedFiles.clear();
  decorateLinks();
}

export function applyStatus(
  status: FileStatus[],
  branch: BranchInfo | null,
  branchRoot = useVcs.getState().branchRoot,
) {
  const before = conflictedFiles();
  const byPath = new Map(status.map((f) => [stripSlash(f.path), f]));
  useVcs.setState({ status, byPath, branch, branchRoot, statusLoaded: true });
  setFileDecorations("vcs", statusDecorations(status, workflowSettings().vcs.showDirtyDirectories));
  const conflicts = conflictedFiles(status);
  if (conflicts.length === 0) {
    if (before.length > 0) conflictsClearedListener?.(before);
  } else if (before.length !== conflicts.length || before.some((f, i) => f.path !== conflicts[i]?.path)) {
    conflictListener?.(conflicts);
  }
}

/**
 * Takes `paths` out of the conflicted files once their conflicts are resolved. The refresh that
 * follows reads the whole repository, which can take a while, and corrects their kind.
 */
export function markConflictsResolved(paths: readonly string[]) {
  const s = useVcs.getState();
  const done = new Set(paths.map(stripSlash));
  const resolved = conflictedFiles(s.status).filter((f) => done.has(stripSlash(f.path)));
  if (!resolved.length) return;
  // Git keeps what is needed to reopen a conflict only during an operation such as a merge.
  const reopenable = resolved.filter((f) => s.operations[repoOf(f.path, s.roots) ?? ""]);
  if (reopenable.length)
    useVcs.setState({
      resolvedConflicts: new Set([...s.resolvedConflicts, ...reopenable.map((f) => stripSlash(f.path))]),
    });
  const rows = new Set(resolved);
  applyStatus(
    s.status.map((f) => (rows.has(f) ? { ...f, staged: "modified" as const, unstaged: null } : f)),
    s.branch,
  );
}

/**
 * The lines of development of working copies of other systems (Subversion), as last read: they
 * are on the server, so lists refreshed with the status (the log's filters, the branch popup's
 * repositories) reuse them instead of asking the server, and its login, again. Read anew when
 * the user opens a branch list ([`loadBranches`]).
 */
export const otherSystemLines = new Map<string, Promise<Branch[]>>();

const gitBranchesCache = new Map<string, { key: string; branches: Branch[] }>();
/** Most recently fetched branches per repo for UI enrichment (context menu / remote ref colouring), even without `refsVersion`. */
const latestGitBranches = new Map<string, Branch[]>();
const gitBranchesInflight = new Map<string, Promise<Branch[]>>();
const gitTagsCache = new Map<string, { key: string; tags: string[] }>();
const gitTagsInflight = new Map<string, Promise<string[]>>();

function cacheRepoKey(repo: string | null): string | null {
  return repo ?? currentRepoRoot();
}

/** Cache token for `repo` when the server reports `refsVersion` on `vcsRoots`; undefined otherwise. */
export function refCacheKey(repo: string | null, s = useVcs.getState()): string | undefined {
  const resolved = cacheRepoKey(repo);
  if (!resolved) return undefined;
  const serverKey = s.serverRefsKeys[resolved];
  if (serverKey === undefined) return undefined;
  return `${serverKey}#${s.repoRefsVersion[resolved] ?? 0}`;
}

/** Synchronously returns cached Git branches for `repo` if valid for the current ref state. */
export function cachedGitBranches(repo: string | null): Branch[] | undefined {
  const resolved = cacheRepoKey(repo);
  if (!resolved) return undefined;
  const key = refCacheKey(resolved);
  if (key !== undefined) {
    const cached = gitBranchesCache.get(resolved);
    return cached?.key === key ? cached.branches : undefined;
  }
  const s = useVcs.getState();
  if (s.branchesLoaded && resolved === (s.repo ?? s.roots[0] ?? null)) return s.branches;
  return undefined;
}

/**
 * Synchronously returns cached Git tags for `repo` if valid for the current ref state. Tags are
 * kept apart from branches so a stale branch name can be told from a tag of the same shape.
 */
export function cachedGitTags(repo: string | null): string[] | undefined {
  const resolved = cacheRepoKey(repo);
  if (!resolved) return undefined;
  const key = refCacheKey(resolved);
  if (key === undefined) return undefined;
  const cached = gitTagsCache.get(resolved);
  return cached?.key === key ? cached.tags : undefined;
}

/** Most recently known branches for `repo`, used for non-blocking UI enrichment (menus, ref labels). */
export function knownGitBranches(repo: string | null): Branch[] | undefined {
  const exact = cachedGitBranches(repo);
  if (exact) return exact;
  const resolved = cacheRepoKey(repo);
  return resolved ? latestGitBranches.get(resolved) : undefined;
}

/** Drops cached Git branch and tag lists (called on manual refresh or project switch). */
export function clearGitRefCaches() {
  gitBranchesCache.clear();
  latestGitBranches.clear();
  gitBranchesInflight.clear();
  gitTagsCache.clear();
  gitTagsInflight.clear();
}

/** Shares a branch lookup across background refreshes, including while it waits for authentication. */
export function branchLines(repo: string | null, refresh = false): Promise<Branch[]> {
  if (!repo || vcsKindOf(repo) === "git") {
    const resolved = cacheRepoKey(repo);
    const key = resolved ? refCacheKey(resolved) : undefined;
    if (!refresh && resolved && key !== undefined) {
      const cached = gitBranchesCache.get(resolved);
      if (cached?.key === key) return Promise.resolve(cached.branches);
    }
    const flightKey = resolved ? `${resolved}\0${key ?? ""}` : null;
    if (!refresh && flightKey) {
      const pending = gitBranchesInflight.get(flightKey);
      if (pending) return pending;
    }
    const request = call(commands.vcsBranches(repo)).then((branches) => {
      if (resolved) {
        latestGitBranches.set(resolved, branches);
        if (key !== undefined && refCacheKey(resolved) === key) {
          gitBranchesCache.set(resolved, { key, branches });
        }
      }
      return branches;
    });
    if (flightKey) {
      gitBranchesInflight.set(flightKey, request);
      const clear = () => {
        if (gitBranchesInflight.get(flightKey) === request) gitBranchesInflight.delete(flightKey);
      };
      void request.then(clear, clear);
    }
    return request;
  }
  const cached = otherSystemLines.get(repo);
  if (!refresh && cached) return cached;
  const request = call(commands.vcsBranches(repo));
  otherSystemLines.set(
    repo,
    request.catch(() => []),
  );
  return request;
}

/** Shares a Git tag list across refreshes while the repository's refs token is unchanged. */
export function tagLines(repo: string | null, refresh = false): Promise<string[]> {
  const resolved = cacheRepoKey(repo);
  const key = resolved ? refCacheKey(resolved) : undefined;
  if (!refresh && resolved && key !== undefined) {
    const cached = gitTagsCache.get(resolved);
    if (cached?.key === key) return Promise.resolve(cached.tags);
  }
  const flightKey = resolved ? `${resolved}\0${key ?? ""}` : null;
  if (!refresh && flightKey) {
    const pending = gitTagsInflight.get(flightKey);
    if (pending) return pending;
  }
  const request = call(commands.vcsTags(repo)).then((tags) => {
    if (resolved && key !== undefined && refCacheKey(resolved) === key) {
      gitTagsCache.set(resolved, { key, tags });
    }
    return tags;
  });
  if (flightKey) {
    gitTagsInflight.set(flightKey, request);
    const clear = () => {
      if (gitTagsInflight.get(flightKey) === request) gitTagsInflight.delete(flightKey);
    };
    void request.then(clear, clear);
  }
  return request;
}

export async function loadBranches(refresh = true): Promise<Branch[]> {
  const { roots, unavailableRoots } = useVcs.getState();
  if (roots.length === 0 && unavailableRoots.length > 0) return [];
  const gen = projectGeneration;
  const repo = currentRepo();
  const branches = await branchLines(repo, refresh);
  if (gen === projectGeneration && repo === currentRepo() && useVcs.getState().roots.length > 0) {
    useVcs.setState((s) => ({
      branches: sameBranches(s.branches, branches) ? s.branches : branches,
      branchesLoaded: true,
    }));
  }
  return branches;
}

export async function loadStashes(): Promise<Stash[]> {
  const { roots, unavailableRoots } = useVcs.getState();
  if (roots.length === 0 && unavailableRoots.length > 0) return [];
  const gen = projectGeneration;
  const repo = currentRepo();
  const stashes = await call(commands.vcsStashes(repo));
  if (gen === projectGeneration && repo === currentRepo() && useVcs.getState().roots.length > 0) {
    useVcs.setState({ stashes, stashesLoaded: true });
  }
  return stashes;
}

export function statusOf(path: string): FileStatus | undefined {
  return useVcs.getState().byPath.get(stripSlash(path));
}

/** Whether the workspace's status says the path has no committed history. */
export function hasNoCommits(status: FileStatus | undefined): boolean {
  return (
    status?.staged === "added" ||
    // Subversion schedules an addition in the working copy (no staging area).
    status?.unstaged === "added" ||
    status?.unstaged === "untracked" ||
    status?.unstaged === "ignored" ||
    status?.staged === "ignored"
  );
}

/** Repositories found below a project that is not itself under git (scanned in the background). */
export async function discoverRoots() {
  if (!useVcs.getState().root || !isTauri()) return;
  const generation = projectGeneration;
  const roots = await call(commands.vcsRoots()).catch(() => []);
  if (!roots.length || generation !== projectGeneration || useVcs.getState().available) return;
  useVcs.setState({ available: true });
  setContext("vcsAvailable", true);
  void refreshNow();
}

export const useSvnPanelRefresh = create<{ incomingVersion: number; wcInfoVersion: number }>(() => ({
  incomingVersion: 0,
  wcInfoVersion: 0,
}));

/** Signals Subversion panels (Incoming & Working Copies) to reload after Update / Switch. */
export function notifySvnProjectUpdated() {
  useSvnPanelRefresh.setState((s) => ({
    incomingVersion: s.incomingVersion + 1,
    wcInfoVersion: s.wcInfoVersion + 1,
  }));
}

/** Signals the Subversion Working Copies Information tab to reload metadata. */
export function notifySvnWorkingCopiesChanged() {
  useSvnPanelRefresh.setState((s) => ({ wcInfoVersion: s.wcInfoVersion + 1 }));
}

/** Tracks the open project and backend events. Returns a disposer. */
export function installVcsStore(): () => void {
  const syncFetchContext = ({ hasRemotes, remoteBusy }: VcsState) =>
    setContext("vcsFetchDisabled", hasRemotes === false || !!remoteBusy);
  syncFetchContext(useVcs.getState());
  const offFetchContext = useVcs.subscribe((s, prev) => {
    if (s.hasRemotes !== prev.hasRemotes || s.remoteBusy !== prev.remoteBusy) syncFetchContext(s);
  });
  const onProject = () => {
    const project = useProject.getState().project;
    const available = !!project?.isGit;
    const root = project?.root ?? null;
    if (useVcs.getState().root === root && useVcs.getState().available === available) return;
    projectGeneration++;
    clearChangedLinks();
    pendingRefs = false;
    pendingFull = false;
    clearTimeout(timer);
    timer = undefined;
    pendingPaths.clear();
    pendingRepoRoots.clear();
    clearGitRefCaches();
    useVcs.setState({ ...initial, available, root, version: useVcs.getState().version + 1 });
    setContext("vcsAvailable", available);
    setContext("vcsKind", "git");
    setContext("vcsAnyGit", true);
    setContext("vcsAnySvn", false);
    setContext("vcsShallowRepositories", "");
    setContext("vcsLfsRepositories", false);
    setContext("vcsUninitializedSubmodules", false);
    setFileDecorations("vcs", new Map());
    if (available && isTauri()) void refreshNow();
    else if (project) void discoverRoots();
  };
  onProject();
  const unsubProject = useProject.subscribe((s, prev) => {
    if (s.project !== prev.project) onProject();
  });
  const offVcs = onIdeEvent("vcsChanged", (e) => {
    if (useVcs.getState().available) scheduleRepoRefresh(e.root, 200);
    else void discoverRoots();
  });
  const offFs = onIdeEvent("fsChanged", (e) => {
    const paths = [...e.created, ...e.modified, ...e.removed];
    if (linkedFiles.size && paths.length) void refreshClosedLinks([...linkedFiles.keys()].filter(coveredBy(paths)));
    scheduleFilesRefresh(paths, !!e.ignoreRules?.length, 250);
  });
  const saves = new AbortController();
  const offEditor = onEditorEvent((e) => {
    if (e.type === "docSaved") void refreshSaved(e.path, saves.signal);
    if (e.type !== "docOpened" && e.type !== "docClosed") return;
    const link = linkedFiles.get(e.path);
    if (!link) return;
    link.closed = e.type === "docClosed";
    if (link.closed) void refreshClosedLinks([e.path]);
  });
  const offLinks = onWorkflowSettingsChange((s) => [s.vcs.git.enabled, s.vcs.mappings], clearChangedLinks);
  const offSettings = onWorkflowSettingsChange(
    (s) => s.vcs.showDirtyDirectories,
    (show) => {
      if (linkedFiles.size) decorateLinks();
      if (useVcs.getState().available) setFileDecorations("vcs", statusDecorations(useVcs.getState().status, show));
    },
  );
  const onWindowFocus = () => {
    void refreshClosedLinks(linkedFiles.keys());
    const s = useVcs.getState();
    if (s.available && s.unavailableRoots.length > 0) scheduleRefresh(200);
  };
  if (typeof window !== "undefined") window.addEventListener("focus", onWindowFocus);
  return () => {
    offFetchContext();
    offSettings();
    if (typeof window !== "undefined") window.removeEventListener("focus", onWindowFocus);
    clearTimeout(timer);
    timer = undefined;
    unsubProject();
    offVcs();
    offFs();
    offEditor();
    offLinks();
    clearChangedLinks();
    saves.abort();
    setContext("vcsAvailable", false);
    setContext("vcsFetchDisabled", false);
    setContext("vcsShallowRepositories", "");
    setContext("vcsLfsRepositories", false);
    setContext("vcsUninitializedSubmodules", false);
    setFileDecorations("vcs", new Map());
  };
}
