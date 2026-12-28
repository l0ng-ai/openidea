/**
 * Version control (Git) feature: status decorations, title bar branch widget,
 * editor change markers / annotations, Commit and Git tool windows, diff,
 * merge and Local History editors, remote operations.
 */
import { auxiliaryWindow } from "@/platform/auxWindow";
import { installInclusionSync } from "./inclusionSync";
import { onWorkflowSettingsChange, workflowSettings } from "@/platform/workflowSettings";
import { installBackendChangelists } from "./backendChangelists";
import { gateByVcsKind } from "./vcsKind";
import { registerVcsToolWindow } from "./vcsToolWindow";
import { installVcsArgContext } from "./vcsArgContext";
import { installGitEnabledContext, whileVcsEnabled } from "@/platform/gitEnabled";
import { useTodoSettings } from "@/platform/todo";
import { registerEditorContribution } from "@/editor/api";
import {
  notifications,
  onMergeResolved,
  provideChangesViewSelection,
  registerEditorKind,
  registerMenuGroup,
  registerOverlay,
  registerStatusItem,
  registerTitleItem,
  registerToolWindow,
} from "@/workbench/contributions";
import { provideRevisionComparisonService } from "@/workbench/gitActions";
import { executeAction, getAction, isActionEnabled, registerActions } from "@/platform/actions";
import { lazyWhen, lazyComponent } from "@/ui";
import { commitWindowFocused, registerVcsActions } from "./actions";
import { listedGroup } from "./changes";
import { installChangelists } from "./changelists";
import { registerHistoryActions, trackOperationContext } from "./historyActions";
import { registerLogPaneActions } from "./logPaneActions";
import {
  BRANCH_COMPARISON_KIND,
  branchComparisonTitle,
  comparisonPaneIds,
  type BranchComparisonData,
} from "./CompareBranches";
import { registerPerforce } from "./perforce";
import { useStagingArea } from "./staging";
import {
  controlLabel,
  controlOperation,
  inProgress,
  installOperationNoticeExpiry,
  openGitRevisionComparison,
} from "./operations";
import { annotationsShown, blameSlot } from "./blame";
import { activateRevisionAnnotations } from "./annotateRevisionProvider";
import { inlineBlame } from "./inlineBlame";
import { BranchWidget, StatusBranchWidget } from "./BranchWidget";
import { STATUS_BRANCH_WIDGET, useBranchesPopup } from "./branchesPopupState";
import { clearUnstashConflictNotices, mergeResolved, showConflictsDialog } from "./conflictsUi";
import { registerCompareActions } from "./compare";
import { activateDiffViewer } from "./diffViewer";
import { installDiffEditorHost } from "./DiffWindow";
import { VcsDialogHost } from "./dialogs";
import { installCloneFinishedEvents, installCloneHandoff } from "./cloneHandoff";
import { changeMarkers, hasLinkedHistory } from "./gutter";
import { installHunkPopup } from "./hunkPopupLoader";
import { LOCAL_HISTORY_KIND, LOCAL_SELECTION_HISTORY_KIND } from "./localHistoryKind";
import { DIRECTORY_COMPARE_KIND, directoryCompareTitle, type DirectoryCompareData } from "./directoryCompareKind";
import { SELECTION_HISTORY_KIND, type SelectionHistoryData } from "./selectionHistoryKind";
import { registerLocalHistoryActions } from "./localHistoryActions";
import { MERGE_KIND, type MergeData } from "./mergeKind";
import { installMergeTabSync } from "./mergeSync";
import { registerMergeActions } from "./mergeActions";
import { baseName, stripSlash } from "./model";
import { installCommitChecks } from "./commitChecks";
import { installDiagnosticsTracking } from "./commitAnalysis";
import { installPostCommitChecks } from "./postCommitChecks";
import { installCommitMessages, useCommit } from "./commitStore";
import { installDraftRevision, provideCommit } from "./commitSelection";
import { activate as activateConflictBanner } from "./conflictBanner";
import { registerWorktreeIncludeEditor } from "./worktreeInclude";
import { activate as activateConflictMarkers } from "./conflictMarkers";
import { activate as activateShallowBanner } from "./shallowBanner";
import { MergeRebaseWidget } from "./MergeRebaseWidget";
import { installFileConfirmations } from "./confirmations";
import { installIgnoredAdditions } from "./ignoredAdditions";
import { installIncomingCheck } from "./incoming";
import { closeLogTab, installGitLog, selectGitTab, useGitLog } from "./logStore";
import { installSvnToolWindow } from "./svnDetection";
import {
  currentRepoRoot,
  annotateLabel,
  existsOnDisk,
  installVcsStore,
  lostRoots,
  trackOtherVcsRoots,
  onConflictsChanged,
  onConflictsCleared,
  refreshNow,
  repoName,
  repoOf,
  selectRepo,
  useVcs,
} from "./store";
import { installRootSync } from "./rootSync";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { useProject } from "@/platform/project";
import { projectSession } from "@/platform/projectSession";
import { openOnRemoteActions, registerOpenOnRemote } from "./openOnRemote";
import { copyBranchNameActions } from "./copyBranchName";
import { copyRepositoryPathActions, registerCopyRepositoryPath } from "./copyRepositoryPath";
import { activateSettingsPages } from "./settingsPages";
import { registerStagedEditor } from "./StagedEditor";
import { useSyncCommits } from "./syncCommitsState";

const BranchesPopupHost = lazyWhen(
  () => useBranchesPopup((s) => s.open),
  () => import("./BranchesPopup").then((m) => m.BranchesPopupHost),
);

const SyncCommitsPopupHost = lazyWhen(
  () => useSyncCommits((s) => s.source !== null),
  () => import("./SyncCommitsPopup").then((m) => m.SyncCommitsPopupHost),
);

/** The Resolve/Continue/Abort buttons exist in the title bar only while there is something to resolve. */
function trackMergeRebaseItem(): () => void {
  let dispose: (() => void) | null = null;
  const sync = () => {
    const s = useVcs.getState();
    const needed =
      s.available && (!!inProgress(s.branch?.operation) || s.status.some((f) => f.unstaged === "conflicted"));
    if (needed && !dispose) {
      dispose = registerTitleItem({
        id: "vcs.mergeRebase",
        title: "Merge/Rebase Widget",
        icon: "git-merge",
        align: "left",
        priority: 11,
        component: MergeRebaseWidget,
      });
    } else if (!needed && dispose) {
      dispose();
      dispose = null;
    }
  };
  sync();
  const unsub = useVcs.subscribe(sync);
  return () => {
    unsub();
    dispose?.();
  };
}

function trackTitleItem(): () => void {
  let dispose: (() => void) | null = null;
  const sync = (available: boolean) => {
    if (available && !dispose) {
      const disposers = [
        registerTitleItem({
          id: "vcs.branch",
          title: "VCS Widget",
          icon: "branch",
          align: "left",
          priority: 10,
          component: BranchWidget,
        }),
        registerStatusItem({ ...STATUS_BRANCH_WIDGET, align: "right", priority: 60, component: StatusBranchWidget }),
      ];
      dispose = () => disposers.forEach((d) => d());
    } else if (!available && dispose) {
      dispose();
      dispose = null;
      useBranchesPopup.setState({ open: false });
    }
  };
  sync(useVcs.getState().available);
  const unsub = useVcs.subscribe((s, p) => {
    if (s.available !== p.available) sync(s.available);
  });
  return () => {
    unsub();
    dispose?.();
  };
}

/**
 * The Commit tool window exists with the non-modal commit interface only; with the
 * modal one its tabs move to the Git tool window (and Commit… opens a dialog).
 */
export function trackCommitWindow(): () => void {
  let dispose: (() => void) | null = null;
  const sync = (nonModal: boolean) => {
    if (nonModal && !dispose) {
      dispose = registerToolWindow({
        id: "commit",
        title: "Commit",
        icon: "toolwindow-commit",
        anchor: "left",
        order: 1,
        component: lazyComponent(() => import("./CommitView").then((m) => m.CommitToolWindow)),
        headerContent: lazyComponent(() => import("./CommitView").then((m) => m.CommitTabs)),
        tabsReplaceTitle: true,
        useBadge: () => {
          const staging = useStagingArea();
          // A file added to the index, then deleted from disk is no change to list, except as staged.
          return useVcs((s) => s.status.filter((f) => listedGroup(f, staging)).length || null);
        },
      });
      // The Git window's Local Changes / Shelf / Stash tabs are gone: back to its Log.
      if (["changes", "shelf", "stashes"].includes(useGitLog.getState().tab)) selectGitTab("log");
    } else if (!nonModal && dispose) {
      dispose();
      dispose = null;
    }
  };
  sync(workflowSettings().vcs.commit.nonModal);
  const unsub = onWorkflowSettingsChange((w) => w.vcs.commit.nonModal, sync);
  return () => {
    unsub();
    dispose?.();
  };
}

function conflictsBody(names: string[]): string {
  const list = names.slice(0, 3).join(", ") + (names.length > 3 ? "…" : "");
  return names.length === 1
    ? tx`${names.length} file has conflicts: ${list}`
    : tx`${names.length} files have conflicts: ${list}`;
}

/** The Git tool windows, actions, menus, editor markers and background checks. */
function registerGitContributions(): () => void {
  const disposers = [
    installIncomingCheck(),
    registerActions(gateByVcsKind(openOnRemoteActions)),
    registerOpenOnRemote(),
    registerActions(copyRepositoryPathActions),
    registerActions(copyBranchNameActions),
    registerCopyRepositoryPath(),
    registerHistoryActions(),
    registerLogPaneActions(),
    trackTitleItem(),
    trackMergeRebaseItem(),
    installHunkPopup(),
    installCloneHandoff(),
    installCloneFinishedEvents(),
    registerOverlay({ id: "vcs.branches", component: BranchesPopupHost }),
    registerOverlay({ id: "vcs.syncCommits", component: SyncCommitsPopupHost }),
    activateConflictBanner(),
    activateShallowBanner(),
    trackCommitWindow(),
    registerVcsToolWindow(),
    installVcsArgContext(),
    provideRevisionComparisonService(openGitRevisionComparison),
    registerEditorContribution({
      id: "vcs.changeMarkers",
      order: 60,
      extensions: (ctx) => [changeMarkers(ctx), blameSlot(), inlineBlame(ctx)],
      findPreviewGutter: blameSlot(),
    }),
    registerMenuGroup({
      id: "vcs.gutter",
      menus: ["editorGutter"],
      order: 10,
      items: (_menu, { paths: [path], gutterView: view }) => {
        const action = getAction("vcs.annotate");
        const target = { path, view };
        if (!path || !view || !action || !isActionEnabled(action, undefined, target)) return [];
        const label = hasLinkedHistory(view.state) ? "Annotate with Git Blame" : annotateLabel(path);
        return [
          {
            label: annotationsShown(view) ? "Close Annotations" : label,
            run: () => void executeAction("vcs.annotate", target),
          },
        ];
      },
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}

/** Once per repository and session, names the LFS files still checked out as pointer files. */
function installLfsNotice(): () => void {
  // A repository counts as checked once it answered; a failed check runs again on the next update.
  const checked = new Set<string>();
  const running = new Set<string>();
  return useVcs.subscribe(({ heads }) => {
    if (!useProject.getState().project?.trusted) return;
    for (const [root, head] of Object.entries(heads)) {
      if (!head.lfs || checked.has(root) || running.has(root)) continue;
      running.add(root);
      void call(commands.vcsLfsStatus(root, nextRequestId())).then(
        ({ installed, pointers }) => {
          running.delete(root);
          checked.add(root);
          if (!pointers.length) return;
          const name = repoName(root);
          const shown = pointers.slice(0, 10).join("\n") + (pointers.length > 10 ? "\n…" : "");
          notifications().notify({
            group: "vcs",
            level: "warning",
            key: `vcs.lfs:${root}`,
            title: tx`LFS files of ${name} are not downloaded`,
            body: installed ? shown : `${tx("Git LFS is not installed.")}\n${shown}`,
            actions: installed
              ? [{ label: "Pull LFS Objects", run: () => void executeAction("vcs.lfsPull", { repo: root }) }]
              : [{ label: "Install Git LFS…", run: () => void openExternalUrl("https://git-lfs.com") }],
          });
        },
        () => running.delete(root),
      );
    }
  });
}

/** Offers to initialize the submodules a repository records but never checked out, once per session. */
function installSubmoduleNotice(): () => void {
  const offered = new Set<string>();
  return useVcs.subscribe(({ heads }) => {
    if (!useProject.getState().project?.trusted) return;
    for (const [root, head] of Object.entries(heads)) {
      const missing = head.uninitializedSubmodules ?? [];
      const key = `vcs.submodules:${root}`;
      if (!missing.length) notifications().expire?.(key);
      if (!missing.length || offered.has(root)) continue;
      offered.add(root);
      const name = repoName(root);
      notifications().notify({
        group: "vcs",
        level: "info",
        key,
        title: tx`Submodules of ${name} are not initialized`,
        body: missing.join("\n"),
        actions: [{ label: "Initialize", run: () => void executeAction("vcs.initSubmodules", { repo: root }) }],
      });
    }
  });
}

/** Shows a sticky warning notification while any mapped repository is unreachable and expires it on recovery. */
export function installUnavailableReposNotice(): () => void {
  const notified = new Set<string>();
  const sync = (unavailableRoots: readonly string[]) => {
    const current = new Set(unavailableRoots);
    for (const root of [...notified]) {
      if (current.has(root)) continue;
      notifications().expire?.(`vcs.unavailable:${root}`);
      notified.delete(root);
    }
    for (const root of unavailableRoots) {
      if (notified.has(root)) continue;
      notified.add(root);
      const name = repoName(root);
      notifications().notify({
        group: "vcs",
        level: "warning",
        key: `vcs.unavailable:${root}`,
        title: tx`Repository ${name} is unavailable`,
        body: tx`The directory ${root} cannot be reached. Make sure it is accessible or update Directory Mappings.`,
        sticky: true,
        actions: [
          {
            label: tx("Retry"),
            run: () => {
              void refreshNow();
              // Drops worktrees Git removed; the backend's VcsChanged refreshes again when it does.
              void call(commands.vcsRefreshRoots()).catch(() => undefined);
              void executeAction("project.refresh");
            },
          },
          { label: tx("Directory Mappings…"), run: () => void executeAction("file.settings", "vcs.mappings") },
        ],
      });
    }
  };
  sync(lostRoots(useVcs.getState()));
  const unsub = useVcs.subscribe((s, prev) => {
    if (s.unavailableRoots !== prev.unavailableRoots || s.deletedRoots !== prev.deletedRoots) sync(lostRoots(s));
  });
  return () => {
    unsub();
    for (const root of notified) notifications().expire?.(`vcs.unavailable:${root}`);
    notified.clear();
  };
}

export function activate(): () => void {
  let resolvedNoticeRepo: string | null = null;
  onConflictsChanged((files) => {
    resolvedNoticeRepo = null;
    notifications().notify({
      group: "vcs",
      level: "warning",
      key: "vcs.conflicts",
      title: "Merge conflicts",
      body: conflictsBody(files.map((f) => baseName(f.path))),
      sticky: true,
      actions: [{ label: "Resolve…", run: showConflictsDialog }],
    });
  });

  onConflictsCleared((files) => {
    notifications().expire?.("vcs.conflicts");
    const { operations, resolvedConflicts } = useVcs.getState();
    const roots = files.map((file) => repoOf(file.path)).filter((root) => root && inProgress(operations[root] ?? null));
    const selected = currentRepoRoot();
    const repo = selected && roots.includes(selected) ? selected : (roots[0] ?? null);
    const op = repo && inProgress(operations[repo] ?? null);
    resolvedNoticeRepo = op ? repo : null;
    const session = projectSession();
    if (op && repo)
      notifications().notify({
        group: "vcs",
        level: "info",
        key: "vcs.conflicts",
        title: "All conflicts resolved",
        sticky: true,
        actions: [
          ...(resolvedConflicts.size ? [{ label: "Review Resolved Conflicts…", run: showConflictsDialog }] : []),
          op === "merge"
            ? {
                label: "Commit…",
                run: async () => {
                  if (session !== projectSession()) return;
                  await selectRepo(repo);
                  if (session === projectSession()) await executeAction("vcs.commit");
                },
              }
            : { label: controlLabel(op, "continue"), run: () => void controlOperation("continue", op, repo) },
          { label: controlLabel(op, "abort"), run: () => void controlOperation("abort", op, repo) },
        ],
      });
  });

  useCommit.setState({ signOff: workflowSettings().vcs.git.signOff });
  const disposers = [
    installGitEnabledContext(),
    installVcsStore(),
    trackOtherVcsRoots(),
    installLfsNotice(),
    installSubmoduleNotice(),
    installUnavailableReposNotice(),
    clearUnstashConflictNotices,
    onMergeResolved((path) => void mergeResolved(path)),
    installOperationNoticeExpiry(() => resolvedNoticeRepo),
    installMergeTabSync(),
    installRootSync(),
    installGitLog(),
    installSvnToolWindow(),
    installDiagnosticsTracking(),
    installCommitChecks(),
    useTodoSettings.subscribe(() => {
      if (workflowSettings().vcs.commit.checkTodo) useCommit.setState({ checkResult: null });
    }),
    installPostCommitChecks(),
    installCommitMessages(),
    installDraftRevision(),
    provideCommit(),
    // Deployment shortcuts (and similar) use this while Commit / Local Changes is focused.
    provideChangesViewSelection(() => {
      if (!commitWindowFocused()) return [];
      // As the context menu: deleted files have nothing to upload.
      const deleted = new Set(
        useVcs
          .getState()
          .status.filter((f) => !existsOnDisk(f))
          .map((f) => f.path),
      );
      return useCommit
        .getState()
        .selection.filter((p) => !deleted.has(p))
        .map(stripSlash);
    }),
    installFileConfirmations(),
    installIgnoredAdditions(),
    installDiffEditorHost(),
    auxiliaryWindow() === null ? installInclusionSync(null) : () => {},
    // Settings › Git › Sign-off commit: the default of Commit Options › Sign-off Commit.
    onWorkflowSettingsChange(
      (w) => w.vcs.git.signOff,
      (signOff) => useCommit.setState({ signOff }),
    ),
    registerVcsActions(),
    registerPerforce(),
    activateSettingsPages(),
    registerLocalHistoryActions(),
    installChangelists(),
    installBackendChangelists(),
    trackOperationContext(),
    registerCompareActions(),
    registerMergeActions(),
    registerOverlay({ id: "vcs.dialogs", component: VcsDialogHost }),
    registerWorktreeIncludeEditor(),
    activateConflictMarkers(),
    registerEditorKind({
      kind: "git-revision",
      standalone: true,
      component: lazyComponent(() => import("./RevisionBrowser").then((m) => m.GitRevisionEditor)),
      title: (input) => {
        const data = input.data as { path: string; revision: string };
        return `${baseName(data.path)} (${data.revision.slice(0, 8)})`;
      },
      icon: () => "file",
      restorable: true,
    }),
    registerEditorKind({
      kind: "git-log",
      standalone: true,
      component: lazyComponent(() => import("./LogScope").then((m) => m.GitLogEditor)),
      title: (input) => (input.data as { label: string }).label,
      icon: () => "toolwindow-git",
      restorable: true,
      onClose: (input) => closeLogTab((input.data as { id: string }).id),
    }),
    registerEditorKind({
      kind: BRANCH_COMPARISON_KIND,
      component: lazyComponent(() => import("./BranchComparisonEditor").then((m) => m.BranchComparisonEditor)),
      title: (input) => branchComparisonTitle(input.data as BranchComparisonData),
      icon: () => "diff",
      restorable: true,
      onClose: (input) => comparisonPaneIds(input.key).forEach(closeLogTab),
    }),
    registerEditorKind({
      kind: "git-merge-diff",
      standalone: true,
      reusesPreviewTab: true,
      component: lazyComponent(() => import("./GitMergeDiff").then((m) => m.GitMergeDiffTab)),
      title: (input) => (input.data as { path: string }).path,
      icon: () => "diff",
      restorable: true,
    }),
    activateDiffViewer(),
    registerStagedEditor(),
    activateRevisionAnnotations(),
    registerEditorKind({
      kind: MERGE_KIND,
      component: lazyComponent(() => import("./MergeEditor").then((m) => m.MergeEditor)),
      title: (input) => `Merge: ${baseName((input.data as MergeData).path)}`,
      icon: () => "branch",
    }),
    registerEditorKind({
      kind: DIRECTORY_COMPARE_KIND,
      component: lazyComponent(() => import("./DirectoryCompare").then((m) => m.DirectoryCompareEditor)),
      title: (input) => directoryCompareTitle(input.data as DirectoryCompareData),
      icon: () => "diff",
      restorable: true,
    }),
    registerEditorKind({
      kind: LOCAL_HISTORY_KIND,
      component: lazyComponent(() => import("./LocalHistory").then((m) => m.LocalHistoryEditor)),
      title: (input) => `Local History: ${baseName((input.data as { path: string }).path)}`,
      icon: () => "clock",
    }),
    registerEditorKind({
      kind: LOCAL_SELECTION_HISTORY_KIND,
      component: lazyComponent(() => import("./LocalSelectionHistory").then((m) => m.LocalSelectionHistoryEditor)),
      title: (input) => {
        const { path, lines } = input.data as SelectionHistoryData;
        return `Local History: ${baseName(path)}:${lines[0] + 1}-${lines[1] + 1}`;
      },
      icon: () => "clock",
    }),
    registerEditorKind({
      kind: SELECTION_HISTORY_KIND,
      component: lazyComponent(() => import("./SelectionHistory").then((m) => m.SelectionHistoryEditor)),
      title: (input) => {
        const { path, lines } = input.data as SelectionHistoryData;
        return `History: ${baseName(path)}:${lines[0] + 1}-${lines[1] + 1}`;
      },
      icon: () => "history",
    }),
    // Everything that shows or runs Git: registered only while Settings › Git › Enable Git integration
    // is on, or while the project has a working copy of another system (Git's own parts hidden by `vcsKind`).
    whileVcsEnabled(registerGitContributions),
  ];
  return () => {
    onConflictsChanged(() => undefined);
    disposers.reverse().forEach((d) => d());
  };
}
