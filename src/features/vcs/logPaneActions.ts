/**
 * Actions of the Git Log's inner panes: the Branches pane toolbar, Graph Options'
 * linear-branch actions and the changed-files pane (toolbar and context menu).
 */
import { create } from "zustand";
import { gateByVcsKind } from "./vcsKind";
import type { Branch, Commit } from "@/bindings";
import { executeAction, registerActions, type Action } from "@/platform/actions";
import { notifications, toolWindowService } from "@/workbench/contributions";
import {
  branchRef,
  deleteBranches,
  favoriteBranches,
  newBranch,
  newBranchInRepos,
  setFavoriteBranch,
  updateBranches,
} from "./branchOps";
import { isFavoriteBranch } from "./branches";
import {
  applySelectedChanges,
  canCreatePatchFromLogChanges,
  canOpenRepositoryVersion,
  changesArg,
  compareChangesWithLocal,
  getFromRevision,
  historyFileChanges,
  historyUpToHere,
  openChangeSource,
  revertSelectedChanges,
  showChangesDiff,
  useLogChanges,
  type LogChange,
} from "./logChanges";
import { logOptions } from "./logOptions";
import { goToRef, openLogTab, selectedCommits, toggleCherryHighlight, updateLogOptions, useGitLog } from "./logStore";
import { commitKey } from "./multiRoot";
import { openRevisionFile } from "./revisionInput";
import { currentRepoRoot, focusRepo } from "./store";
import { showCompareBranches, type BranchComparisonTarget, type BranchComparisonData } from "./CompareBranches";
import { showCompareRevisions } from "./operations";
import { lazyFunction } from "@/platform/lazyFunction";

const rebaseModule = () => import("./rebase");
const dropSelectedChanges = lazyFunction(rebaseModule, "dropSelectedChanges");
const extractSelectedChanges = lazyFunction(rebaseModule, "extractSelectedChanges");

const patchesModule = () => import("./patches");
const copyLogChangesAsPatch = lazyFunction(patchesModule, "copyLogChangesAsPatch");
const showCreatePatchForLogChanges = lazyFunction(patchesModule, "showCreatePatchForLogChanges");

const VCS = "vcsAvailable";
const LOG = "vcsAvailable || projectOpen || vcsLogFocus";

function editSelectedFiles(arg: unknown, edit: (commit: Commit, changes: LogChange[]) => Promise<void>) {
  const selection = arg as { commit?: Commit; changes?: unknown } | undefined;
  if (selection?.commit) void edit(selection.commit, changesArg(selection.changes));
}

function showFocusedHistoryDiff() {
  const selected = selectedCommits();
  if (selected.length === 2) {
    void executeAction("vcs.log.compareVersions");
    return;
  }
  if (selected.length !== 1) return;

  const state = useGitLog.getState();
  const tab = state.logTabs.find((item) => item.id === state.shownLog);
  if (tab?.kind !== "history") return;

  const commit = selected[0]!;
  const changes = useLogChanges.getState();
  // The details pane loads asynchronously after a row selection. Never diff a stale pane.
  if (changes.commits.length !== 1 || commitKey(changes.commits[0]!) !== commitKey(commit)) {
    notifications().notify({ group: "vcs", level: "info", title: "Revision changes are still loading" });
    return;
  }

  const relevant = historyFileChanges(commit, tab.target, changes.all);
  if (relevant.length) void showChangesDiff(relevant, false, relevant);
}

/** A ref selected in the Branches pane. */
export interface BranchTarget {
  ref: string;
  repo?: string;
  branch?: Branch;
}

/** The Branches pane's selected refs (what its toolbar acts on without an argument). */
export const useBranchesPane = create<{ selected: BranchTarget[] }>(() => ({ selected: [] }));

function branchArg(arg: unknown): BranchTarget | null {
  if (arg && typeof arg === "object" && "ref" in arg) return arg as BranchTarget;
  return useBranchesPane.getState().selected[0] ?? null;
}

/** The action's branches: an array argument as a whole, otherwise the single one or the pane's selection. */
function branchTargets(arg: unknown): BranchTarget[] {
  if (Array.isArray(arg)) return arg.filter((t): t is BranchTarget => !!t && typeof t === "object" && "ref" in t);
  if (arg && typeof arg === "object" && "ref" in arg) return [arg as BranchTarget];
  return useBranchesPane.getState().selected;
}

/** The menu's own target; for a shortcut the one selected branch, which a merged row has in several repositories. */
function comparisonTarget(arg: unknown): BranchComparisonTarget | undefined {
  if (arg !== undefined) {
    const target = arg as BranchComparisonTarget | null;
    return typeof target?.rev === "string" ? target : undefined;
  }

  const { selected } = useBranchesPane.getState();
  const branch = selected[0]?.branch;
  if (!branch || selected.some(({ branch: other }) => other?.name !== branch.name || other.remote !== branch.remote)) {
    return;
  }
  const targets = selected.filter((target) => !target.branch?.current);
  if (!targets.length) return;
  const repositories = targets.flatMap(({ repo }) => (repo ? [repo] : []));
  return {
    name: branch.name,
    rev: branchRef(branch.name, branch.remote),
    repositories: repositories.length ? repositories : undefined,
  };
}

/** The first target's branch in each repository it was picked in: a favorite when it is one in any, then set in all (IDEA). */
async function toggleFavoriteTargets(targets: readonly BranchTarget[]) {
  const picked = targets.filter((t) => t.branch && t.ref === targets[0]?.ref);
  const favorite = picked.some((t) => isFavoriteBranch(t.branch!, favoriteBranches(t.repo)));
  if (picked[0]?.repo) await focusRepo(picked[0].repo);
  return Promise.all(picked.map((t) => setFavoriteBranch(t.branch!, !favorite, t.repo)));
}

export function canUpdateBranch(t: BranchTarget | null): boolean {
  return !!t?.branch && !t.branch.remote && !!t.branch.upstream;
}

export function registerLogPaneActions(): () => void {
  return registerActions(gateByVcsKind(logPaneActions()));
}

/** The Log pane's actions; what only Git has is gated by `gateByVcsKind`. */
function logPaneActions(): Action[] {
  return [
    {
      id: "vcs.log.highlightNotCherryPicked",
      title: "Not Cherry-Picked Commits",
      description: "Highlight commits that have not been cherry-picked to the current branch",
      category: "Git Log",
      when: LOG,
      toggled: () => !!useGitLog.getState().cherryHighlight,
      run: toggleCherryHighlight,
    },
    {
      id: "vcs.log.compareBranches",
      title: "Compare with Current",
      category: "Git Log",
      when: LOG,
      hidden: true,
      keymap: true,
      keyWhen: "vcsLogBranchesFocus",
      enabled: ({ arg }) => !!comparisonTarget(arg),
      run: ({ arg }) => {
        const target = comparisonTarget(arg);
        if (target) return showCompareBranches(target);
      },
    },
    {
      id: "vcs.log.compareBranchTrees",
      title: "Show Branch Diff",
      category: "Git Log",
      when: LOG,
      hidden: true,
      enabled: ({ arg }) => typeof (arg as { repo?: string } | undefined)?.repo === "string",
      run: ({ arg }) => {
        const { branch, current, repo } = arg as BranchComparisonData & { repo: string };
        showCompareRevisions(branch.rev, current.rev, branch.name, current.name, repo);
      },
    },
    {
      id: "vcs.log.showBranches",
      title: "Show Branches",
      category: "Git Log",
      when: LOG,
      toggled: () => logOptions().showBranches,
      run: () => {
        updateLogOptions({ showBranches: !logOptions().showBranches });
        toolWindowService().show("git", true);
      },
    },
    {
      id: "vcs.log.collapseLinear",
      title: "Collapse Linear Branches",
      category: "Git Log",
      icon: "collapse-all",
      when: LOG,
      run: () => updateLogOptions({ collapseLinear: true }),
    },
    {
      id: "vcs.log.expandLinear",
      title: "Expand Linear Branches",
      category: "Git Log",
      icon: "expand-all",
      when: LOG,
      run: () => updateLogOptions({ collapseLinear: false }),
    },

    // --- Branches pane ---
    {
      id: "vcs.log.branches.new",
      title: "New Branch…",
      category: "Git Log",
      icon: "plus",
      when: VCS,
      hidden: true,
      run: ({ arg }) => {
        const targets = branchTargets(arg);
        const target = targets[0];
        const source = target?.branch ?? (target && target.ref !== "HEAD" ? { tag: target.ref } : undefined);
        const roots = [
          ...new Set(
            targets.flatMap(({ ref, repo, branch }) =>
              repo && ref === target?.ref && branch?.remote === target.branch?.remote ? [repo] : [],
            ),
          ),
        ];
        if (roots.length) void newBranchInRepos(roots, source);
        else void newBranch(source);
      },
    },
    {
      id: "vcs.log.branches.update",
      title: "Update Selected",
      category: "Git Log",
      icon: "git-pull",
      when: VCS,
      hidden: true,
      run: ({ arg }) => updateBranches(branchTargets(arg)),
    },
    {
      id: "vcs.log.branches.delete",
      title: "Delete Branch",
      category: "Git Log",
      icon: "trash",
      when: VCS,
      hidden: true,
      run: ({ arg }) => deleteBranches(branchTargets(arg)),
    },
    {
      id: "vcs.log.branches.toggleFavorite",
      title: "Mark/Unmark As Favorite",
      category: "Git Log",
      icon: "star",
      when: VCS,
      hidden: true,
      run: ({ arg }) => toggleFavoriteTargets(branchTargets(arg)),
    },
    {
      id: "vcs.log.branches.navigate",
      title: "Navigate Log to Selected Branch",
      category: "Git Log",
      icon: "locate",
      when: LOG,
      hidden: true,
      run: async ({ arg }) => {
        const t = branchArg(arg);
        if (t && !(await goToRef(t.ref, t.repo)))
          notifications().notify({ group: "vcs", level: "warning", title: `'${t.ref}' was not found in the log` });
      },
    },

    // --- changed files ---
    {
      id: "vcs.log.changes.showDiff",
      title: "Show Diff",
      category: "Git Log",
      icon: "diff",
      when: LOG,
      hidden: true,
      keyWhen: "vcsLogChangesFocus || vcsLogRevisionFocus",
      run: ({ arg, ctx }) => {
        const selection = arg as { changes?: LogChange[]; chain?: LogChange[] } | undefined;
        if (selection?.changes && selection.chain) {
          void showChangesDiff(selection.changes, false, selection.chain);
          return;
        }
        if (ctx.vcsLogRevisionFocus) {
          showFocusedHistoryDiff();
          return;
        }
        void showChangesDiff(changesArg(arg));
      },
    },
    {
      id: "vcs.log.changes.compareWithLocal",
      title: "Compare with Local",
      category: "Git Log",
      when: LOG,
      hidden: true,
      run: ({ arg }) => void compareChangesWithLocal(changesArg(arg), "after"),
    },
    {
      id: "vcs.log.changes.compareBeforeWithLocal",
      title: "Compare Before with Local",
      category: "Git Log",
      when: LOG,
      hidden: true,
      run: ({ arg }) => void compareChangesWithLocal(changesArg(arg), "before"),
    },
    {
      id: "vcs.log.changes.jumpToSource",
      title: "Jump to Source",
      category: "Git Log",
      icon: "edit",
      when: LOG,
      hidden: true,
      run: ({ arg }) => {
        for (const c of changesArg(arg)) if (c.after) void openChangeSource(c);
      },
    },
    {
      id: "vcs.log.changes.openRepositoryVersion",
      title: "Open Repository Version",
      description: "Open the selected files as they exist after the change",
      category: "Git Log",
      when: LOG,
      hidden: true,
      keyWhen: "vcsLogChangesFocus",
      enabled: ({ arg }) => canOpenRepositoryVersion(changesArg(arg)),
      run: ({ arg }) => {
        for (const change of changesArg(arg)) {
          if (!change.after || change.link === "dir") continue;
          const repo = change.repo ?? currentRepoRoot();
          if (repo) openRevisionFile(repo, change.after, change.path);
        }
      },
    },
    {
      id: "vcs.log.changes.createPatch",
      title: "Create Patch…",
      category: "Git Log",
      icon: "patch",
      when: LOG,
      hidden: true,
      keyWhen: "vcsLogChangesFocus",
      enabled: ({ arg }) => canCreatePatchFromLogChanges(changesArg(arg)),
      run: ({ arg }) => showCreatePatchForLogChanges(changesArg(arg), useLogChanges.getState().commits),
    },
    {
      id: "vcs.log.changes.copyPatch",
      title: "Copy as Patch to Clipboard",
      category: "Git Log",
      icon: "copy",
      when: LOG,
      hidden: true,
      keyWhen: "vcsLogChangesFocus",
      enabled: ({ arg }) => canCreatePatchFromLogChanges(changesArg(arg)),
      run: ({ arg }) => copyLogChangesAsPatch(changesArg(arg)),
    },
    {
      id: "vcs.log.changes.getFromRevision",
      title: "Get from Revision",
      category: "Git Log",
      when: VCS,
      hidden: true,
      run: ({ arg }) => void getFromRevision(changesArg(arg)),
    },
    {
      id: "vcs.log.changes.apply",
      title: "Apply Selected Changes",
      category: "Git Log",
      icon: "check",
      when: VCS,
      hidden: true,
      run: ({ arg }) => void applySelectedChanges(changesArg(arg)),
    },
    {
      id: "vcs.log.changes.extract",
      title: "Extract Selected Changes",
      category: "Git Log",
      when: VCS,
      hidden: true,
      run: ({ arg }) => editSelectedFiles(arg, extractSelectedChanges),
    },
    {
      id: "vcs.log.changes.drop",
      title: "Drop Selected Changes",
      category: "Git Log",
      when: VCS,
      hidden: true,
      run: ({ arg }) => editSelectedFiles(arg, dropSelectedChanges),
    },
    {
      id: "vcs.log.changes.revert",
      title: "Revert Selected Changes",
      category: "Git Log",
      icon: "revert",
      when: VCS,
      hidden: true,
      run: ({ arg }) => void revertSelectedChanges(changesArg(arg), useLogChanges.getState().commits),
    },
    {
      id: "vcs.log.changes.showHistoryUpToHere",
      title: "History Up to Here",
      description: "Show the history of the selected file up to the selected commit",
      category: "Git Log",
      when: LOG,
      hidden: true,
      keymap: true,
      keyWhen: "vcsLogChangesFocus",
      enabled: ({ arg }) => !!historyUpToHere(changesArg(arg)),
      run: ({ arg }) => {
        const file = historyUpToHere(changesArg(arg));
        if (!file) return;
        openLogTab("history", file.path, "toolWindow", undefined, undefined, file.revision);
        toolWindowService().show("git", true);
      },
    },
    {
      id: "vcs.log.changes.groupByDirectory",
      title: "Group by Directory",
      category: "Git Log",
      when: LOG,
      toggled: () => logOptions().groupByDirectory,
      run: () => updateLogOptions({ groupByDirectory: !logOptions().groupByDirectory }),
    },
    {
      id: "vcs.log.changes.showOnlyAffected",
      title: "Show Only Affected Changes",
      category: "Git Log",
      when: LOG,
      hidden: true,
      toggled: () => logOptions().showOnlyAffected,
      run: () => updateLogOptions({ showOnlyAffected: !logOptions().showOnlyAffected }),
    },
    {
      id: "vcs.log.changes.diffPreview",
      title: "Show Diff Preview",
      category: "Git Log",
      description: "Selecting a changed file shows its diff in the editor's preview tab",
      when: LOG,
      toggled: () => logOptions().diffPreview,
      run: () => updateLogOptions({ diffPreview: !logOptions().diffPreview }),
    },
  ];
}
