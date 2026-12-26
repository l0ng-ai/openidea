/**
 * Staging area (Settings › Version Control › Git › Enable staging area): the Commit tool
 * window works on the index instead of inclusion checkboxes and change lists. The commit
 * takes what is staged; with nothing staged, Commit All takes every tracked change.
 */
import type { ChangelistState, FileStatus } from "@/bindings";
import { useMemo } from "react";
import { onWorkflowSettingsChange, useWorkflowSettings, workflowSettings } from "@/platform/workflowSettings";
import {
  addedThenDeleted,
  checkOf,
  filesOf,
  groupOf,
  renamedFromPath,
  type ChangeNode,
  type CheckState,
} from "./changes";
import { withListDefaults } from "./changelists";
import { rootOf, stripSlash } from "./model";
import { useCommit } from "./commitStore";
import { useVcs } from "./store";

export const STAGE_WITHOUT_CONTENT = "vcs.stageWithoutContent";
export const STAGE_ALL_TRACKED = "vcs.stageAllTracked";
export const STASH_SILENTLY = "vcs.stashSilently";
export const TOGGLE_STAGED_REPOSITORIES = "vcs.toggleStagedRepositories";
export const ROLLBACK_UNSTAGED = "vcs.rollbackUnstaged";

const enabled = (vcs: { git: { stagingArea: boolean }; commit: { nonModal: boolean } }) =>
  vcs.git.stagingArea && vcs.commit.nonModal;

/**
 * Whether the Commit tool window works on the index: only with the non-modal commit interface,
 * and for the project's Git repositories. A root of another system (a Subversion working copy,
 * also an external or a checkout nested in a Git project) has no index: its files keep their
 * checkboxes ([`hasIndex`]), and neither changes how the other commits.
 */
export const stagingAreaOn = () => enabled(workflowSettings().vcs) && anyGit(useVcs.getState());

export const useStagingArea = () => {
  const git = useVcs(anyGit);
  return useWorkflowSettings((s) => enabled(s.vcs)) && git;
};

type Kinds = { roots: readonly string[]; kinds: Readonly<Record<string, string>> };

function anyGit(s: Kinds): boolean {
  return !s.roots.length || s.roots.some((root) => (s.kinds[root] ?? "git") === "git");
}

/** Whether `path` is in a Git repository, whose index the staging area shows. */
export function hasIndex(path: string, s: Kinds = useVcs.getState()): boolean {
  const root = rootOf(path, s.roots);
  return !root || (s.kinds[root] ?? "git") === "git";
}
export const onStagingAreaChange = (listener: () => void) => onWorkflowSettingsChange((s) => enabled(s.vcs), listener);

export const isIntentToAdd = (file: FileStatus) => file.staged === null && file.unstaged === "added";

export function canRestoreUnstaged(file: FileStatus): boolean {
  return (
    !isIntentToAdd(file) &&
    !["deleted", "conflicted", "ignored"].includes(file.staged ?? "") &&
    !!file.unstaged &&
    !["untracked", "conflicted", "ignored"].includes(file.unstaged)
  );
}

export function unstagedSelection(nodes: readonly ChangeNode[]): FileStatus[] {
  return filesOf(nodes.filter((node) => node.group === "unstaged")).filter(canRestoreUnstaged);
}

/**
 * The files whose working side alone Rollback restores without the staging area: Group By Staging
 * State still tells the rows under Unstaged Changes apart, and only they are selected (#11265).
 */
export function unstagedOnlySelection(nodes: readonly ChangeNode[]): FileStatus[] {
  return nodes.every((node) => node.group === "unstaged") ? unstagedSelection(nodes) : [];
}

/**
 * Rollback of selected rows with the staging area on: Git's unstaged side of them, else the
 * rows of a working copy without an index (listed under Changes), which roll back whole.
 */
export function rollbackOfSelection(nodes: readonly ChangeNode[]): { action: string; paths: string[] } {
  const unstaged = unstagedSelection(nodes).map((file) => file.path);
  if (unstaged.length) return { action: ROLLBACK_UNSTAGED, paths: unstaged };
  const others = filesOf(nodes.filter((node) => node.group === "changes")).filter((file) => !hasIndex(file.path));
  return { action: "vcs.rollback", paths: others.map((file) => file.path) };
}

export function unstagingPaths(files: readonly FileStatus[]): string[] {
  return [
    ...new Set(
      files.flatMap((file) => {
        const from = file.staged === "renamed" ? renamedFromPath(file) : null;
        return from ? [stripSlash(file.path), from] : [stripSlash(file.path)];
      }),
    ),
  ];
}

export type StagingDropSide = "staged" | "unstaged";

export interface StagingDropPlan {
  side: StagingDropSide;
  /** Number of distinct files affected (for the operation title). */
  count: number;
  /** Absolute paths passed to `vcsStage` or `vcsUnstage` (includes rename origins). */
  paths: string[];
}

/**
 * Files of a drag from the Changes tree that dropping onto `Staged Changes` or
 * `Unstaged Changes` would stage or unstage, or `null` when the drop is a no-op
 * (for example, every dragged file already belongs to `target`, is conflicted,
 * or belongs to a repository without a Git index).
 */
export function stagingDropPlan(
  nodes: readonly ChangeNode[],
  target: StagingDropSide,
  status?: readonly FileStatus[],
  indexed: (path: string) => boolean = hasIndex,
): StagingDropPlan | null {
  const liveByPath = status ? new Map(status.map((file) => [stripSlash(file.path), file])) : null;
  const matchingNodes =
    target === "staged"
      ? nodes.filter((node) => node.group === "unstaged" || node.group === "unversioned")
      : nodes.filter((node) => node.group === "staged");
  const files: FileStatus[] = [];
  const seen = new Set<string>();
  for (const raw of filesOf(matchingNodes)) {
    const key = stripSlash(raw.path);
    if (seen.has(key)) continue;
    const file = liveByPath ? liveByPath.get(key) : raw;
    if (!file || !indexed(file.path)) continue;
    const side = target === "staged" ? file.unstaged : file.staged;
    if (!side || side === "conflicted" || side === "ignored") continue;
    seen.add(key);
    files.push(file);
  }
  if (!files.length) return null;
  if (target === "unstaged") {
    return { side: "unstaged", count: files.length, paths: unstagingPaths(files) };
  }
  const paths = new Set<string>();
  for (const file of files) {
    paths.add(stripSlash(file.path));
    const from = file.unstaged === "renamed" ? renamedFromPath(file) : null;
    if (from) paths.add(from);
  }
  return { side: "staged", count: files.length, paths: [...paths] };
}

export function bulkStagePaths(status: readonly FileStatus[], includeUntracked: boolean): string[] {
  const paths = new Set<string>();
  for (const file of status) {
    if (!file.unstaged || file.unstaged === "ignored" || groupOf(file) === "conflicts") continue;
    // Stage All is Git's: a working copy of another system has no index to put files in.
    if (!hasIndex(file.path)) continue;
    if (!includeUntracked && file.unstaged === "untracked") continue;
    paths.add(stripSlash(file.path));
    const from = file.unstaged === "renamed" ? renamedFromPath(file) : null;
    if (from) paths.add(from);
  }
  return [...paths];
}

export function stashableRoots(status: readonly FileStatus[], roots: readonly string[]): string[] {
  const changed = new Set<string>();
  // `git stash` refuses a repository with unmerged paths.
  const conflicted = new Set<string>();
  for (const file of status) {
    const kinds = [file.staged, file.unstaged];
    const root = rootOf(file.path, roots);
    if (!root) continue;
    if (kinds.includes("conflicted")) conflicted.add(root);
    else if (kinds.some((kind) => kind && kind !== "untracked" && kind !== "ignored")) changed.add(root);
  }
  // `git stash` is Git's: other systems' roots are never stashed.
  return roots.filter((root) => changed.has(root) && !conflicted.has(root) && hasIndex(root));
}

const staged = (f: FileStatus) => !!f.staged && f.staged !== "conflicted";

export function stagedRepositories(status: readonly FileStatus[], roots: readonly string[]): ReadonlySet<string> {
  const repositories = new Set<string>();
  for (const file of status) {
    if (!staged(file) || (groupOf(file) !== "changes" && !addedThenDeleted(file))) continue;
    const repo = rootOf(file.path, roots);
    if (repo) repositories.add(repo);
  }
  return repositories;
}

/** Repository inclusion is available when the staging tree shows more than one staged repository. */
export function stagedRepositoryScope(status: readonly FileStatus[], roots: readonly string[], groupByRepo: boolean) {
  if (!groupByRepo || roots.length < 2) return null;
  const staged = stagedRepositories(status, roots);
  return staged.size > 1 ? staged : null;
}

export function useStagedRepositoryScope() {
  const staging = useStagingArea();
  const status = useVcs((s) => s.status);
  const roots = useVcs((s) => s.roots);
  const groupByRepo = useCommit((s) => s.groupByRepo);
  return useMemo(
    () => stagedRepositoryScope(status, roots, staging && groupByRepo),
    [status, roots, staging, groupByRepo],
  );
}

/** An unchecked repository's index stays outside the commit plan. */
export function statusForCommit(
  status: readonly FileStatus[],
  roots: readonly string[],
  scope: ReadonlySet<string> | null,
  excluded: ReadonlySet<string>,
): readonly FileStatus[] {
  if (!scope) return status;
  return status.filter((file) => {
    // Files of another system have no index: their checkboxes decide, not the staged repositories.
    if (!hasIndex(file.path)) return true;
    const repo = rootOf(file.path, roots);
    return repo !== null && scope.has(repo) && !excluded.has(repo);
  });
}

/** Nothing is staged, but tracked files changed: Commit becomes Commit All. */
export function isCommitAll(status: readonly FileStatus[]): boolean {
  return !status.some(staged) && status.some((f) => groupOf(f) === "changes");
}

/**
 * The inclusion the index means: staged files with their staged content, nothing else;
 * with nothing staged (Commit All), every tracked change with its working-tree content.
 */
export function stagingChecks(status: readonly FileStatus[], allowCommitAll = true): Map<string, CheckState> {
  const all = allowCommitAll && isCommitAll(status);
  const out = new Map<string, CheckState>();
  for (const f of status) {
    // A staged addition deleted from disk is committed as staged (nothing against HEAD for Commit All).
    if (addedThenDeleted(f) && !all) out.set(f.path, "staged");
    if (groupOf(f) !== "changes") continue;
    out.set(f.path, all ? "all" : staged(f) ? "staged" : "none");
  }
  return out;
}

/** What the commit includes: the index in staging mode, else the checkboxes over the change list defaults. */
export function inclusionChecks(
  status: readonly FileStatus[],
  root: string,
  lists: ChangelistState,
  checks: ReadonlyMap<string, CheckState>,
  staging = stagingAreaOn(),
  allowCommitAll = workflowSettings().vcs.commit.commitAllWhenNothingStaged,
  includeByDefault = workflowSettings().vcs.commit.includeChangesByDefault,
): Map<string, CheckState> {
  if (!staging) return withListDefaults(status, root, lists, checks);
  const vcs = useVcs.getState();
  const indexed = status.filter((f) => hasIndex(f.path, vcs));
  if (indexed.length === status.length) return stagingChecks(status, allowCommitAll);
  // Files of a root without an index commit by their checkboxes (only theirs: a Git file's
  // checkbox state from before the staging area must not override the index).
  const others = status.filter((f) => !hasIndex(f.path, vcs));
  const own = withListDefaults(others, root, lists, checks);
  const otherPaths = new Set(others.map((f) => f.path));
  for (const path of own.keys()) if (!otherPaths.has(path)) own.delete(path);
  // Commit All is Git's when nothing is chosen: a working-copy file the commit takes (checked, or
  // included by default without a checkbox override) is a choice, so the Git repositories then
  // commit what is staged in them, nothing else.
  // An unversioned file checked counts too (the Changes group holds it when unversioned files are
  // not shown apart).
  const ownChosen = others.some((f) => groupOf(f) !== null && checkOf(f, own, includeByDefault) !== "none");
  return new Map([...stagingChecks(indexed, allowCommitAll && !ownChosen), ...own]);
}

/** Whether the commit is Git's Commit All (nothing staged, nothing else chosen): the button says so. */
export function commitsAll(
  status: readonly FileStatus[],
  root: string,
  lists: ChangelistState,
  checks: ReadonlyMap<string, CheckState>,
  allowCommitAll: boolean,
  includeByDefault = workflowSettings().vcs.commit.includeChangesByDefault,
): boolean {
  const vcs = useVcs.getState();
  const inclusion = inclusionChecks(status, root, lists, checks, true, allowCommitAll, includeByDefault);
  return status.some((f) => hasIndex(f.path, vcs) && inclusion.get(f.path) === "all");
}
