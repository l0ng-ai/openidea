/**
 * Where committing happens: the Commit tool window (non-modal commit interface) or
 * the Commit dialog with the local changes in the Git tool window (modal one,
 * Settings › Version Control › Commit). Also the push that follows Commit and Push….
 */
import { lazyFunction } from "@/platform/lazyFunction";
import type { ActionContext } from "@/platform/actions";
import { workflowSettings, type GitSettingsValid } from "@/platform/workflowSettings";
import { call, commands } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";
import { projectSession } from "@/platform/projectSession";
import { toolWindowService } from "@/workbench/contributions";
import { useCommit, type CommitTab } from "./commitStore";
import type { FileStatus } from "@/bindings";
import { commitsStagedPart, groupOf, type CheckState } from "./changes";
import { stashTabOf } from "./gitTabs";
import { selectGitTab } from "./logStore";
import { isProtectedBranch } from "./branches";
import { stripSlash } from "./model";
import { inspectPushTargets, selectedPushOperation } from "./pushInspection";
import { runRemoteRound } from "./ops";
import type { CommittedRepository } from "./changeOps";
import { listOf, relOf, useChangelists } from "./changelists";
import { repoName, useVcs, vcsKindOf } from "./store";

const remoteUi = () => import("./remoteUi");
const pushTargets = lazyFunction(remoteUi, "pushTargets");
const showPushDialog = lazyFunction(remoteUi, "showPushDialog");

export const isModalCommit = () => !workflowSettings().vcs.commit.nonModal;

/** Shows the local changes, Shelf or Stash tab wherever the commit interface puts them. */
export function showLocalChanges(tab: CommitTab = "changes", focus = true) {
  const target = stashTabOf(tab, workflowSettings().vcs.git.combineStashAndShelf);
  if (isModalCommit()) {
    selectGitTab(target);
    toolWindowService().show("git", focus);
    return;
  }
  useCommit.setState({ tab: target });
  toolWindowService().show("commit", focus);
}

/** Commit… (⌘K): focuses the commit message of the Commit window, or opens the Commit dialog. */
export async function openCommit(preferredList: string | null = null) {
  if (!isModalCommit()) {
    useCommit.setState((s) => ({ messageFocus: true, focusTick: s.focusTick + 1 }));
    return showLocalChanges("changes");
  }
  const session = projectSession();
  const { showCommitDialog } = await import("./CommitDialog");
  if (session === projectSession()) showCommitDialog(preferredList);
}

/**
 * Commit… (⌘K) as an action. An explicit path from the Project view scopes the inclusion
 * for either commit interface; otherwise the modal dialog keeps its Local Changes rule.
 */
export function commitFromContext({ arg }: Pick<ActionContext, "arg"> = {}) {
  const explicit = parsePathArgs(arg);
  const fromLocalChanges = !!(document.activeElement as HTMLElement | null)?.closest?.('[data-changes-tree="local"]');
  const selection = (explicit ?? (fromLocalChanges ? useCommit.getState().selection : [])).map(stripSlash);
  const { status } = useVcs.getState();
  const modal = isModalCommit();
  // With the dialog already open, Commit… only focuses its message: its checkboxes are the user's choice.
  if (modal && explicit === null && !selection.length && useCommit.getState().dialogList !== null) {
    useCommit.setState((s) => ({ focusTick: s.focusTick + 1 }));
    return;
  }
  if (explicit !== null || modal)
    useCommit.setState({ checks: explicit !== null || selection.length ? includeOnly(status, selection) : new Map() });
  const first = modal ? firstSelectedChange(status, selection) : undefined;
  openCommit(first ? listOf(useChangelists.getState().state, relOf(first.path)) : null);
}

/**
 * Explicit paths from the Project view or a plugin (`host::execute_command("vcs.commit", arg)`).
 * Plugins pass a single string, so a JSON array string (`["a.rs","b.rs"]`) is parsed into an exact
 * list of paths (including `[]` to uncheck all changes); non-JSON strings stay a single path.
 * Returns `null` when no explicit scope was supplied.
 */
export function parsePathArgs(arg: unknown): string[] | null {
  if (Array.isArray(arg)) {
    const paths = arg.filter((path): path is string => typeof path === "string" && path.length > 0);
    return paths.length ? paths : null;
  }
  if (typeof arg !== "string" || arg.length === 0) return null;
  const trimmed = arg.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((p) => typeof p === "string")) {
        return parsed.filter((path) => path.length > 0);
      }
    } catch {
      // Not a JSON array; treat as a literal path below.
    }
  }
  return [arg];
}

function firstSelectedChange(status: readonly FileStatus[], paths: readonly string[]): FileStatus | undefined {
  for (const path of paths) {
    const change = status.find((file) => {
      const group = groupOf(file);
      return (group === "changes" || group === "conflicts") && isSameOrInside(stripSlash(file.path), path);
    });
    if (change) return change;
  }
}

/** Inclusion that commits only changes at or below `paths`; conflicts are left out. */
export function includeOnly(status: readonly FileStatus[], paths: readonly string[]): Map<string, CheckState> {
  const checks = new Map<string, CheckState>();
  for (const fs of status) {
    const group = groupOf(fs);
    if (!group || group === "conflicts") continue;
    const selected = paths.some((path) => isSameOrInside(stripSlash(fs.path), path));
    checks.set(fs.path, !selected ? "none" : commitsStagedPart(fs) ? "staged" : "all");
  }
  return checks;
}

/**
 * Commit and Push…: whether the Push dialog comes up after the commit (Settings › Git ›
 * "Show Push dialog for Commit and Push", optionally only for protected branches) or
 * the branch is pushed right away. `target` is the remote branch to push to, if known.
 */
export function pushDialogNeeded(
  git: Pick<GitSettingsValid, "showPushDialog" | "pushDialogOnlyProtected" | "protectedBranches">,
  target: string | null,
): boolean {
  if (!target) return true;
  if (!git.showPushDialog) return false;
  return !git.pushDialogOnlyProtected || isProtectedBranch(target, git.protectedBranches);
}

/** Commit and Push checks the selected histories before skipping the Push dialog. */
export async function pushAfterCommit(all: readonly CommittedRepository[]) {
  // A commit to another system is already on its server: only Git's commits are pushed.
  const committed = all.filter(({ repo }) => vcsKindOf(repo) === "git");
  if (!committed.length) return;
  const git = workflowSettings().vcs.git;
  const review = () => showPushDialog({ selected: committed.map(({ repo }) => repo) });
  if (git.showPushDialog && !git.pushDialogOnlyProtected) return review();
  const session = projectSession();

  const planned = (
    await Promise.all(
      committed.map(async ({ repo, id }) => {
        const target = await call(commands.vcsDefaultPushTarget(repo, null)).catch(() => null);
        return target ? { repo, id, ...target } : null;
      }),
    )
  ).filter((target) => target !== null);
  if (session !== projectSession()) return;
  if (planned.length !== committed.length || planned.some(({ selection }) => pushDialogNeeded(git, selection.target)))
    return review();

  let inspected = await inspectPushTargets(planned);
  if (session !== projectSession()) return;
  if (!inspected || inspected.some((result, i) => !result.remoteChecked || result.localTip !== planned[i]!.id))
    return review();
  const missing = planned.filter((_, i) => inspected![i]!.state === "fetchRequired");
  if (missing.length) {
    const failures = await runRemoteRound(
      missing.map(({ repo, selection }) => ({
        repo,
        op: { op: "fetchPushTarget" as const, selection },
      })),
    );
    if (session !== projectSession()) return;
    if (!failures || failures.length) return review();
    inspected = await inspectPushTargets(planned);
    if (session !== projectSession()) return;
  }
  if (
    !inspected ||
    inspected.some((result, i) => {
      const { id, selection } = planned[i]!;
      return (
        !result.remoteChecked ||
        result.state !== "ready" ||
        result.localTip !== id ||
        (selection.branch === null && result.remoteTip !== "")
      );
    })
  )
    return review();

  await pushTargets(
    planned.map(({ repo, selection, setUpstream }, i) => ({
      repo,
      detail: `${repo ? `${repoName(repo)}: ` : ""}${selection.branch ?? selection.revision?.slice(0, 8)} → ${selection.remote}/${selection.target}`,
      op: selectedPushOperation(
        { repo, selection },
        {
          setUpstream: setUpstream && inspected![i]!.remoteTip === "",
          forceWithLease: false,
          tags: null,
          noVerify: false,
        },
        inspected![i],
      ),
    })),
  );
}
