/**
 * Which of the Git feature's actions other version control systems share. A Subversion
 * working copy uses the same Commit window, log, annotate and branch widget through the same
 * action ids; what only Git has is disabled and left out of menus for it.
 *
 * Actions of the selected repository go by the `vcsKind` context key; actions over every
 * repository of the project (Stash, Worktrees) by `vcsAnyGit`. The Shelf is Git's and
 * Subversion's.
 */
import type { VcsKind } from "@/bindings";
import type { Action } from "@/platform/actions";

// Written as "not another system": a context without the keys (before the first status, a
// window without a project) is Git's, as it was before other systems existed.
const GIT = "vcsKind != subversion && vcsKind != perforce";
const ANY_GIT = "vcsAnyGit != false";
/** The shelf keeps patches of Git repositories and Subversion working copies. */
const SHELF = "vcsKind != perforce";
const ANY_SHELF = "(vcsAnyGit != false || vcsKind == subversion)";
export const SUBVERSION = "vcsKind == subversion";
/** The project has a Subversion working copy, whichever root is selected (Git + SVN projects). */
export const ANY_SUBVERSION = "vcsAnySvn == true";

/** Git concepts: remotes, the index, rewriting history, tags, submodules, LFS. */
const GIT_ONLY = new Set([
  "vcs.push",
  "vcs.push.fetchAndReview",
  "vcs.pushTag",
  "vcs.pull",
  "vcs.pullRemoteBranch",
  "vcs.fetch",
  "vcs.unshallow",
  "vcs.lfsPull",
  "vcs.syncCommits",
  "vcs.commitAndPush",
  "vcs.toggleAmend",
  "vcs.selectAmendTarget",
  "vcs.keepAmendCommit",
  "vcs.stageAll",
  "vcs.stageAllTracked",
  "vcs.stageWithoutContent",
  // Stashes the files it is given: Git's files only.
  "vcs.stashSelected",
  "vcs.stageGutterChange",
  "vcs.unstageGutterChange",
  "vcs.toggleStagedRepositories",
  "vcs.toggleCommitAllWhenNothingStaged",
  "vcs.rollbackUnstaged",
  "vcs.merge",
  "vcs.merge.abort",
  "vcs.mergeTag",
  "vcs.rebase",
  "vcs.rebaseOntoBranch",
  "vcs.checkoutAndRebase",
  "vcs.rebase.continue",
  "vcs.rebase.abort",
  "vcs.rebase.skip",
  "vcs.cherryPick.continue",
  "vcs.cherryPick.abort",
  "vcs.revert.continue",
  "vcs.revert.abort",
  "vcs.revertResolved",
  "vcs.newTag",
  "vcs.deleteTag",
  "vcs.checkoutRevision",
  "vcs.resetHead",
  "vcs.manageRemotes",
  "vcs.defineRemote",
  "vcs.initSubmodules",
  "vcs.syncSubmodules",
  "vcs.ignoreShared",
  "vcs.ignoreLocal",
  "vcs.openOnRemote",
  "vcs.copyRemoteLink",
  "vcs.log.cherryPick",
  "vcs.log.interactiveRebase",
  "vcs.log.rebaseOntoCommit",
  "vcs.log.pushUpToHere",
  "vcs.log.resetToHere",
  "vcs.log.revert",
  "vcs.log.undoCommit",
  "vcs.log.dropCommit",
  "vcs.log.editMessage",
  "vcs.log.fixup",
  "vcs.log.squashCommits",
  "vcs.log.squashInto",
  "vcs.log.newTag",
  "vcs.log.newBranch",
  "vcs.log.checkoutRevision",
  "vcs.log.checkoutBranch",
  "vcs.log.compareBranches",
  "vcs.log.compareBranchTrees",
  "vcs.log.highlightNotCherryPicked",
  "vcs.log.branches.delete",
  "vcs.log.branches.new",
  "vcs.log.branches.update",
  "vcs.log.changes.drop",
  "vcs.log.changes.extract",
  "vcs.log.changes.revert",
  "vcs.log.changes.showHistoryUpToHere",
  // Git patches and Git's branches; `git log -L` (Subversion has no history of a selection yet).
  "vcs.createPatch",
  "vcs.copyPatch",
  "vcs.applyPatch",
  "vcs.applyPatchFromClipboard",
  "vcs.log.createPatch",
  "vcs.log.changes.createPatch",
  "vcs.log.changes.copyPatch",
  "vcs.log.changes.apply",
  "vcs.compareWithBranch",
  "vcs.compareWithLatest",
  "vcs.showHistoryForSelection",
]);

/** Shelve the selected root's files; Unshelve and Show Shelf over the project's shelf. */
const SHELF_ACTIONS = new Set(["vcs.shelve", "vcs.shelveSilently"]);
const ANY_SHELF_ACTIONS = new Set(["vcs.unshelve", "vcs.showShelf"]);

/** Git features that span the project's repositories. */
const ANY_GIT_ONLY = new Set([
  "vcs.stash",
  "vcs.stashSilently",
  "vcs.stash.showChanges",
  "vcs.stash.showDiff",
  "vcs.stash.compareWithLocal",
  "vcs.showStashes",
  "vcs.clearStashes",
  "vcs.unstash",
  "vcs.unstashAs",
  "vcs.newWorktree",
  "vcs.worktrees",
  "vcs.worktree.openReview",
]);

function and(when: string | undefined, condition: string): string {
  return when ? `(${when}) && ${condition}` : condition;
}

/** `actions` with what only Git has gated on the root's version control system. */
export function gateByVcsKind(actions: Action[]): Action[] {
  return actions.map((a) => {
    const condition = GIT_ONLY.has(a.id)
      ? GIT
      : ANY_GIT_ONLY.has(a.id)
        ? ANY_GIT
        : SHELF_ACTIONS.has(a.id)
          ? SHELF
          : ANY_SHELF_ACTIONS.has(a.id)
            ? ANY_SHELF
            : null;
    return condition ? { ...a, when: and(a.when, condition), visibleWhen: and(a.visibleWhen, condition) } : a;
  });
}

/**
 * How a root's version control system shows itself. A Subversion root has its own icon (a
 * central repository with two working copies) wherever the system is shown: the branch
 * widget, repository lists, Directory Mappings; Git keeps its icons. The tool window stripe
 * has the version control icon for every system, as IntelliJ's.
 */
export function vcsIcon(kind: VcsKind): "subversion" | null {
  return kind === "subversion" ? "subversion" : null;
}

/**
 * The version control tool window's title: "SVN" for a Subversion root, "Git" otherwise. In
 * a project with Git and Subversion roots it follows the selected root, as the actions do.
 */
export function vcsToolWindowTitle(kind: VcsKind): string {
  return kind === "subversion" ? "SVN" : "Git";
}

export function showCommitInLogLabel(kind: VcsKind): string {
  return kind === "subversion" ? "Show Revision in SVN Log" : "Show Commit in Git Log";
}

/** The tool window's stripe icon: the version control one for every system, as IntelliJ's. */
export function vcsToolWindowIcon(_kind: VcsKind): string {
  return "toolwindow-git";
}
