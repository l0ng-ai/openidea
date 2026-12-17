import type { Stash } from "@/bindings";
import { commitRepo } from "./multiRoot";
/** VCS actions (ids match keymaps/intellij-macos.ts where bound). */
import { executeAction, registerActions, useRunningActions, type Action } from "@/platform/actions";
import { getContext, type ContextKeys } from "@/platform/context";
import { lazyFunction } from "@/platform/lazyFunction";
import { loadSettings, useProject } from "@/platform/project";
import { projectSession } from "@/platform/projectSession";
import { call, commands } from "@/platform/ipc";
import { workflowSettings } from "@/platform/workflowSettings";
import { whileVcsEnabled } from "@/platform/gitEnabled";
import { EditorView } from "@codemirror/view";
import { activeEditor, editorsFor } from "@/editor/api";
import { hideContextMenu, Menu, useContextMenuStore, type MenuItem } from "@/ui";
import { topPopupElement } from "@/ui/popupState";
import {
  editorService,
  maybeEditorService,
  notifications,
  projectViewContextLead,
  projectViewFolders,
  projectViewSelection,
  toolWindowService,
  type WorktreeReview,
} from "@/workbench/contributions";
import { annotationsShown, toggleAnnotations } from "./blame";
import { showBranchesPopup } from "./branchesPopupState";
import { rebaseOntoBranch, type BranchRebaseTarget } from "./branchRebase";
import {
  canCheckoutRevision,
  checkoutAndRebase,
  checkoutRevision,
  deleteTag,
  mergeIntoCurrent,
  newBranch,
  newBranchInRepos,
  pullRemoteBranch,
  pushTag,
  type CheckoutRebaseTarget,
  type CheckoutRevisionScope,
  type RemoteBranchPull,
} from "./branchOps";
import { addToVcsTargets, hasSelectedApplyOperation, KEEP_AMEND_COMMIT, rollbackCandidates } from "./changeTargets";
import { setAmend, showsIgnoredFiles, showsUnversionedSeparately, toggleIgnoredFiles, useCommit } from "./commitStore";
import { reformatActiveCommitMessage } from "./commitMessageReformat";
import { commitDialogRollbackSelection, commitDialogTreeSelection } from "./commitDialogSelection";
import { amendPreviewNode } from "./amendPreview";
import { SELECT_AMEND_TARGET, type EarlierAmend } from "./amendTargets";
import { TOGGLE_IGNORED_FILES } from "./ignoredFiles";
import { commitTargetsGit, currentPlan } from "./commitSelection";
import { canRevertResolved, gotoConflict, resolveAtCaret, revertResolved, showConflictsDialog } from "./conflictsUi";
import { focusedDiffNavigator } from "./diffNavigator";
import { diffBlamePane, toggleDiffBlame } from "./diffBlame";
import { showDiffWindow } from "./DiffWindow";
import type { DiffWindowMove } from "./diffPlacement";
import { closeOpenDiffDialog } from "./diffFront";
import {
  taggedDiff,
  changeNodeDiffData,
  groupDiffData,
  isReviewDiff,
  openDiff,
  openVcsDiff,
  stagingGutterDiffData,
  targetsDiffData,
  withChain,
  type DiffData,
} from "./diffInput";
import { buildChangeTree, changeFileNodes, selectedChangeNodes, type ChangeNode } from "./changes";
import { currentChangeModules } from "./changeModules";
import { inDialogList, useChangelists } from "./changelists";
import { openDialog } from "./dialogs";
import {
  editableHunk,
  equivalentStagingHunk,
  gotoChange,
  hasLinkedHistory,
  hunkAtCaret,
  hunksInSelection,
  rollbackSelectedLines,
  showChangeAtCaret,
  updateStagedLines,
  type GutterChangeTarget,
} from "./gutter";
import { openLocalHistory } from "./localHistoryKind";
import { showSelectionHistory } from "./selectionHistoryKind";
import {
  closeLogTab,
  logPathRepository,
  openFoldersHistory,
  openLogTab,
  revealCommit,
  selectGitTab,
  useGitLog,
} from "./logStore";
import { commitFromContext, isModalCommit, openCommit, pushAfterCommit, showLocalChanges } from "./commitUi";
import { errorMessage, gitRepos, runRemote, saveAll } from "./ops";
import type { PushReviewTarget, PushTarget, UpdateTarget } from "./remoteUi";
import { comparePathsWithRevision, showDirectoryWorkingDiff } from "./comparePaths";
import { createRepository } from "./createRepository";
import type { DefineRemoteTarget } from "./gitMenuDialogs";
import { OPEN_WORKTREE_REVIEW } from "./worktreeReviews";
import {
  currentRepo,
  currentRepoRoot,
  hasNoCommits,
  refreshNow,
  repoName,
  repoOf,
  rootOfKind,
  selectRepo,
  statusOf,
  useVcs,
  vcsKindOf,
} from "./store";
import {
  bulkStagePaths,
  canRestoreUnstaged,
  hasIndex,
  ROLLBACK_UNSTAGED,
  STAGE_ALL_TRACKED,
  STAGE_WITHOUT_CONTENT,
  STASH_SILENTLY,
  TOGGLE_STAGED_REPOSITORIES,
  stashableRoots,
  stagedRepositoryScope,
  stagingAreaOn,
} from "./staging";
import { stagingRange } from "./stagingRange";
import { showStashDiff, type StashDiffRequest } from "./stashDiff";
import { focusedDiffSource, type DiffSource } from "./diffSource";
import { displayPath } from "./compareData";
import type { StashEntry } from "./StashChanges";
import { showSyncCommitsForCurrent } from "./syncCommitsState";
import { tx } from "@/platform/i18n";

import { addToIgnore } from "./ignore";
import { ANY_SUBVERSION, gateByVcsKind, SUBVERSION } from "./vcsKind";
import { commitArg } from "./historyActions";
import { hasFileHistory, showCurrentRevision, trackFileHistory } from "./fileRevisions";

// Dialogs and Subversion operations load when one of their actions first runs.
const changeOps = () => import("./changeOps");
const addToVcs = lazyFunction(changeOps, "addToVcs");
const checkCommitChanges = lazyFunction(changeOps, "checkCommitChanges");
const clearStashes = lazyFunction(changeOps, "clearStashes");
const commitChanges = lazyFunction(changeOps, "commitChanges");
const keepPreparedAmend = lazyFunction(changeOps, "keepPreparedAmend");
const showRollbackDialog = lazyFunction(changeOps, "showRollbackDialog");
const stageAllChanges = lazyFunction(changeOps, "stageAllChanges");
const stageWithoutContent = lazyFunction(changeOps, "stageWithoutContent");
const stashChanges = lazyFunction(changeOps, "stashChanges");
const stashSilently = lazyFunction(changeOps, "stashSilently");
const showUnstashAsDialog = lazyFunction(changeOps, "showUnstashAsDialog");
const showUnstashDialog = lazyFunction(changeOps, "showUnstashDialog");
const remoteUi = () => import("./remoteUi");
const fetchAndReviewPush = lazyFunction(remoteUi, "fetchAndReviewPush");
const showPushDialog = lazyFunction(remoteUi, "showPushDialog");
const showUpdateDialog = lazyFunction(remoteUi, "showUpdateDialog");
const gitMenuDialogs = () => import("./gitMenuDialogs");
const showDefineRemote = lazyFunction(gitMenuDialogs, "showDefineRemote");
const showManageRemotes = lazyFunction(gitMenuDialogs, "showManageRemotes");
const showMergeDialog = lazyFunction(gitMenuDialogs, "showMergeDialog");
const showPullDialog = lazyFunction(gitMenuDialogs, "showPullDialog");
const showRebaseDialog = lazyFunction(gitMenuDialogs, "showRebaseDialog");
const showNewWorktree = lazyFunction(() => import("./NewWorktreeDialog"), "showNewWorktree");
const showStashChanges = lazyFunction(() => import("./StashChanges"), "showStashChanges");
const showCloneDialog = lazyFunction(() => import("./clone"), "showCloneDialog");
const svnRevertRevision = lazyFunction(() => import("./svnMerge"), "svnRevertRevision");
const startSvnMergeFrom = lazyFunction(() => import("./svnMergeFrom"), "startSvnMergeFrom");
const svn = () => import("./svn");
const showSvnProperties = lazyFunction(svn, "showSvnProperties");
const svnCleanup = lazyFunction(svn, "svnCleanup");
const svnLock = lazyFunction(svn, "svnLock");
const svnRelocate = lazyFunction(svn, "svnRelocate");
const svnUnlock = lazyFunction(svn, "svnUnlock");
const svnUpdateFiles = lazyFunction(svn, "svnUpdateFiles");
const svnPanels = () => import("./svnPanels");
const openSvnCompareWithBranchDialog = lazyFunction(svnPanels, "openSvnCompareWithBranchDialog");
const openSvnConfigureBranchesDialog = lazyFunction(svnPanels, "openSvnConfigureBranchesDialog");
const openSvnSwitchUrlDialog = lazyFunction(svnPanels, "openSvnSwitchUrlDialog");
const svnBrowser = () => import("./svnBrowser");
const openSvnExportDialog = lazyFunction(svnBrowser, "openSvnExportDialog");
const openSvnRepositoryBrowser = lazyFunction(svnBrowser, "openSvnRepositoryBrowser");
const svnWcOps = () => import("./svnWcOps");
const openSvnUpdateOptionsDialog = lazyFunction(svnWcOps, "openSvnUpdateOptionsDialog");
const svnCopyUrl = lazyFunction(svnWcOps, "svnCopyUrl");
const svnIgnoreNames = lazyFunction(svnWcOps, "svnIgnoreNames");
const svnIgnoreSharedExtension = lazyFunction(svnWcOps, "svnIgnoreSharedExtension");
const showWorktreeComparison = lazyFunction(() => import("./compareTool"), "showWorktreeComparison");

const VCS = "vcsAvailable";
const IN_COMMIT_WINDOW = "vcsAvailable && activeToolWindow == commit";

/** Repository selected before the first external follow; restored by the last unfollow. */
let savedRepo: string | null | undefined = undefined;

function canStageAll(includeUntracked: boolean): boolean {
  const { running } = useRunningActions.getState();
  return (
    stagingAreaOn() &&
    !useCommit.getState().operation &&
    !running.has(STAGE_ALL_TRACKED) &&
    !running.has("vcs.stageAll") &&
    !useVcs.getState().externalRoots.has(useVcs.getState().repo ?? "") &&
    bulkStagePaths(useVcs.getState().status, includeUntracked).length > 0
  );
}

function argPath(arg: unknown): string | undefined {
  if (typeof arg === "string") return arg;
  if (arg && typeof arg === "object" && "path" in arg && typeof (arg as { path: unknown }).path === "string")
    return (arg as { path: string }).path;
  return undefined;
}

function argPaths(arg: unknown): string[] | undefined {
  if (Array.isArray(arg)) return arg.filter((x): x is string => typeof x === "string");
  const p = argPath(arg);
  return p ? [p] : undefined;
}

/** The change tree is focused: the Commit window, or the Git window's Local Changes tab. */
export const commitWindowFocused = () => {
  const active = getContext().activeToolWindow;
  return active === "commit" || (active === "git" && useGitLog.getState().tab === "changes");
};

/** The same grouping the Changes tree uses, for actions invoked outside its row menu. */
export function currentChangeTree(): ChangeNode[] {
  const state = useVcs.getState();
  const commit = useCommit.getState();
  const staging = stagingAreaOn();
  return buildChangeTree(
    state.status,
    state.root ?? "",
    commit.groupByDir,
    staging ? undefined : useChangelists.getState().state,
    state.roots,
    commit.groupByStaging || staging,
    undefined,
    commit.groupByRepo,
    showsUnversionedSeparately(commit, staging),
    [],
    currentChangeModules(),
    commit.groupByModule,
    // A working copy without an index lists its rows under Changes, as the Commit window does.
    (path) => hasIndex(path),
  );
}

/**
 * Show Diff's files as tree nodes where the side of the index is known: the changes
 * tree's selected file nodes, else the nodes of `paths` the tree lists once. A
 * partially staged file listed under both staging groups stays a path: its whole
 * working diff.
 */
function showDiffTargets(tree: readonly ChangeNode[], paths: readonly string[], fromTree: boolean) {
  const files = changeFileNodes(tree);
  if (fromTree) {
    const keys = new Set(useCommit.getState().selectionKeys);
    const selected = files.filter((n) => keys.has(n.key));
    if (selected.length && selected.length === keys.size) return selected;
  }
  return paths.map((path): ChangeNode | string => {
    const nodes = files.filter((n) => n.path === path);
    return nodes.length === 1 ? nodes[0]! : path;
  });
}

/** The action's own paths, or the changes tree's selection while the tree has focus. */
function changedPaths(arg: unknown): string[] {
  const explicit = argPaths(arg);
  if (explicit?.length) return explicit;
  const dialog = commitDialogTreeSelection();
  if (dialog) return dialog.paths;
  const sel = useCommit.getState().selection;
  return commitWindowFocused() ? sel : [];
}

function unstagedRollbackFiles(arg: unknown) {
  const explicit = argPaths(arg);
  // Unstaged Changes rows exist under View Options › Group By Staging State without the
  // staging area, and their menu action names its paths (#11265).
  if (!stagingAreaOn() && !(useCommit.getState().groupByStaging && explicit?.length)) return [];
  const paths = explicit ?? (commitWindowFocused() ? useCommit.getState().unstagedSelection : []);
  return [...new Set(paths)].flatMap((path) => {
    const file = statusOf(path);
    return file && canRestoreUnstaged(file) ? [file] : [];
  });
}

function gutterSelection(arg: unknown): GutterChangeTarget | undefined {
  if (arg && typeof arg === "object" && "view" in arg && "hunks" in arg && "path" in arg) {
    return arg as GutterChangeTarget;
  }
  const editor = activeEditor();
  if (editor)
    return {
      view: editor.view,
      path: editor.ctx.path,
      hunks: hunksInSelection(editor.view.state),
    };
}

function gutterTarget(arg: unknown, flag: "staged" | "unstaged"): GutterChangeTarget | undefined {
  const target = gutterSelection(arg);
  if (!target) return;
  const { view, path } = target;
  // Read-only external roots (workspace follow) refuse the gutter's staging.
  const repo = repoOf(path);
  if (repo && useVcs.getState().externalRoots.has(repo)) return;
  const hunks = target.hunks.flatMap((hunk) => {
    const live = equivalentStagingHunk(view, hunk);
    return live?.staging?.[flag] && editableHunk(view, live) ? [live] : [];
  });
  return hunks.length ? { view, path, hunks } : undefined;
}

/** Files the current context refers to: argument, commit view selection, or the active file. */
function contextPaths(arg: unknown): string[] {
  const changed = changedPaths(arg);
  // The Commit dialog tree's selection is final, even when it is empty.
  if (changed.length || commitDialogTreeSelection()) return changed;
  const active = maybeEditorService()?.activePath();
  return active ? [active] : [];
}

/**
 * Paths a selection-based action targets: the argument, else the changes tree's selection,
 * else the Project view's — it keeps its selection while another view has focus — else the
 * active file.
 */
function selectedPaths(arg: unknown, project = projectViewSelection()): string[] {
  const changed = changedPaths(arg);
  if (changed.length) return changed;
  // The Commit dialog tree's selection is final, even when it is empty.
  if (commitDialogTreeSelection()) return [];
  if (commitWindowFocused() && useCommit.getState().selectionKeys.some((key) => key.startsWith("amend:"))) return [];
  if (commitWindowFocused() && stagingAreaOn() && showsIgnoredFiles(useVcs.getState().root ?? "")) {
    const { selectionKeys } = useCommit.getState();
    if (selectionKeys.length && selectionKeys.every((key) => key === "group:ignored" || key.startsWith("ignored:")))
      return [];
  }
  return project.length ? project : contextPaths(arg);
}

function notifySelectChangedFile() {
  notifications().notify({
    group: "vcs",
    level: "info",
    title: "Select a changed file to show its diff",
  });
}

/**
 * A file the diff actions guessed (the Project view's or the editor's) that has no local
 * changes: say so rather than open an empty diff against HEAD.
 */
function notifyNoLocalChanges(path: string) {
  notifications().notify({
    group: "vcs",
    level: "info",
    title: tx`No local changes in ${displayPath(path)}`,
  });
}

/** Show Diff in the focused view: its own way, else its selection's diff in the editor. */
async function showSourceDiff(source: DiffSource) {
  if (source.show) return source.show();
  const data = await source.diff?.();
  if (data) await openVcsDiff(data, { preview: true });
  else notifySelectChangedFile();
}

/** Show Diff in New Window in the focused view; a view without a plain diff shows its own.
 * A diff dialog still open in front (the modal commit interface) closes: the diff moved. */
async function showSourceDiffInNewWindow(source: DiffSource) {
  const data = await source.diff?.();
  if (data) await movedToDiffWindow(data);
  else if (source.show) await source.show({ newWindow: true });
  else notifySelectChangedFile();
}

function windowDiff(arg: unknown) {
  return arg && typeof arg === "object" && "left" in arg && "right" in arg
    ? (arg as DiffData)
    : focusedDiffNavigator()?.viewer?.()?.data;
}

/** Dismiss the original dialog or tab only once its replacement window opens. */
async function movedToDiffWindow(data: DiffData, onWindowOpened = closeOpenDiffDialog) {
  if (await showDiffWindow(data, () => void openDiff(data, { preview: true }))) onWindowOpened();
}
/**
 * Like {@link selectedPaths}, but the Project view's selection counts only while the tree has
 * focus or owns the context: over the editor the active file wins.
 */
function focusedSelection(arg: unknown, ctx: { projectViewFocus?: unknown }): string[] {
  return selectedPaths(arg, ctx.projectViewFocus || projectViewContextLead() ? projectViewSelection() : []);
}

/**
 * The 0-based line where the diff of `paths` starts: the one `arg` names, or the active editor's caret when
 * the action came from the editor (toolbar button, shortcut), not from a tree or list of changes.
 */
function diffLine(arg: unknown, ctx: ContextKeys, paths: readonly string[]): number | undefined {
  if (arg && typeof arg === "object" && "line" in arg) return Number(arg.line);
  if (arg !== undefined || paths.length !== 1 || commitDialogTreeSelection()) return undefined;
  if (ctx.projectViewFocus || projectViewContextLead()) return undefined;
  if (ctx.activeToolWindow && ctx.activeToolWindow !== "editor") return undefined;
  const handle = activeEditor();
  if (!handle || handle.ctx.path !== paths[0]) return undefined;
  return handle.view.state.doc.lineAt(handle.view.state.selection.main.head).number - 1;
}

/** Uses the Project view's selection while the tree has focus or owns the context. */
function focusedPaths(arg: unknown, ctx: { projectViewFocus?: unknown }): string[] {
  const paths = ctx.projectViewFocus || projectViewContextLead() ? selectedPaths(arg) : contextPaths(arg);
  // Several members of a file (Show Members) are rows of one path.
  return [...new Set(paths)];
}

/**
 * Several paths have a history together only when all are folders in Git, and either all or none
 * are repository roots, as in IDEA (`FileHistoryUtil.createLogPathsFilter`).
 */
function haveHistory(paths: readonly string[]): boolean {
  if (paths.length < 2) return true;
  const folders = new Set(projectViewFolders());
  const { roots } = useVcs.getState();
  const repos = paths.map((path) => logPathRepository(path, roots));
  const rootCount = paths.filter((path, i) => path === repos[i]).length;
  return (
    repos.every((repo) => repo !== null && vcsKindOf(repo) === "git") &&
    (rootCount === paths.length || (rootCount === 0 && paths.every((path) => folders.has(path))))
  );
}

/** A Changes tree's context menu takes focus but still owns the Add to VCS targets. */
function changesMenuAddPaths(): string[] | undefined {
  const menu = useContextMenuStore.getState().menu;
  if (!menu?.owner?.matches("[data-changes-tree]")) return;
  const active = menu.document.activeElement;
  if (!active?.closest('[role="menu"]') || !topPopupElement()?.contains(active)) return;
  const add = menu.items.find((item) => item.kind === "action" && item.action === "vcs.addToVcs");
  return add?.kind === "action" ? (argPaths(add.arg) ?? []) : [];
}

/** The chosen repository, or every repository (only those with uninitialized submodules when `missing`). */
function submoduleRepos(arg: unknown, missing: boolean): string[] {
  const chosen = arg && typeof arg === "object" && "repo" in arg ? operationRepo(arg) : null;
  const { heads, roots } = useVcs.getState();
  return (chosen ? [chosen] : roots).filter((root) => !missing || !!heads[root]?.uninitializedSubmodules?.length);
}

/**
 * The repository a repository-wide dialog (Pull, Merge, Rebase) starts on: the one holding the
 * action's file, else the Project view's selection while it has focus, else the active editor's
 * file, else the selected repository.
 */
export function operationRepo(arg: unknown): string | null {
  const roots = useVcs.getState().roots;
  if (arg && typeof arg === "object" && "repo" in arg) return (arg as { repo: string | null }).repo;
  const inContext = (paths: readonly string[] | undefined) =>
    paths?.map((p) => repoOf(p, roots)).find((r) => r != null) ?? null;
  const fromProject = getContext().activeToolWindow === "project" ? projectViewSelection() : undefined;
  const active = maybeEditorService()?.activePath();
  return inContext(argPaths(arg)) ?? inContext(fromProject) ?? inContext(active ? [active] : []) ?? currentRepo();
}

function showGitWindow() {
  toolWindowService().show("git", true);
}

function annotationView(arg: unknown) {
  return arg && typeof arg === "object" && "view" in arg && arg.view instanceof EditorView ? arg.view : null;
}

async function annotate(arg: unknown) {
  const path = argPath(arg);
  const view = annotationView(arg);
  if (path && view) return toggleAnnotations(view, path);
  if (!path && getContext().diffEditorFocus) {
    const pane = focusedBlamePane();
    if (pane) await toggleDiffBlame(pane);
    return;
  }
  let handle = activeEditor();
  if (path && handle?.ctx.path !== path) {
    await editorService().openFile(path, { focus: true });
    handle = editorsFor(path)[0] ?? activeEditor();
  }
  if (!handle) {
    notifications().notify({
      group: "vcs",
      level: "info",
      title: "Open a file to annotate it",
    });
    return;
  }
  await toggleAnnotations(handle.view, handle.ctx.path);
}

function focusedBlamePane() {
  const viewer = focusedDiffNavigator()?.viewer?.();
  return viewer ? diffBlamePane(viewer, viewer.focusedPane()) : null;
}

/** VCS Operations popup: the change and file entries, then Git's own, then Local History. */
const OPERATIONS: MenuItem[] = [
  { kind: "header", label: "Git" },
  { kind: "action", action: "vcs.commit" },
  { kind: "action", action: "vcs.rollback" },
  { kind: "separator" },
  { kind: "action", action: "vcs.showHistory" },
  { kind: "action", action: "vcs.annotate" },
  { kind: "action", action: "vcs.showDiff" },
  { kind: "action", action: "vcs.compareWithBranch" },
  { kind: "separator" },
  { kind: "action", action: "vcs.branches" },
  { kind: "action", action: "vcs.copyBranchName" },
  { kind: "action", action: "vcs.push" },
  { kind: "action", action: "vcs.stash" },
  { kind: "action", action: "vcs.unstash" },
  { kind: "separator" },
  { kind: "action", action: "vcs.worktrees" },
  { kind: "action", action: "vcs.addToVcs" },
  { kind: "action", action: "vcs.resolveConflicts" },
  { kind: "action", action: "vcs.revertResolved" },
  { kind: "separator" },
  { kind: "action", action: "vcs.localHistory" },
];

const OPERATIONS_WITHOUT_VCS: MenuItem[] = [
  { kind: "action", action: "vcs.createRepository" },
  { kind: "separator" },
  { kind: "action", action: "vcs.localHistory" },
];

function showOperations() {
  const items = getContext().vcsAvailable ? OPERATIONS : OPERATIONS_WITHOUT_VCS;
  openDialog((close) => <Menu open onClose={close} anchor="center" items={items} title="VCS Operations" numbers />);
}

interface TagTarget {
  tag: string;
  repo: string | null;
}

/** Actions that do not run git, registered while Git integration is off too. */
const KEPT_WITHOUT_GIT = new Set(["vcs.localHistory"]);

export function registerVcsActions(): () => void {
  const actions: Action[] = [
    {
      id: "vcs.operations",
      title: "VCS Operations…",
      category: "Git",
      icon: "branch",
      // Keys pressed in a text field, dialog or popup belong to it: Ctrl+V pastes there (#15220).
      when: "projectOpen && !suspendEditorKeys",
      keywords: ["git", "quick list"],
      run: showOperations,
    },
    {
      id: "vcs.commit",
      title: "Commit…",
      category: "Git",
      icon: "commit",
      when: VCS,
      run: commitFromContext,
    },
    {
      id: "vcs.runCommitChecks",
      title: "Run Commit Checks",
      category: "Git",
      icon: "check",
      when: VCS,
      enabled: () => !useCommit.getState().operation,
      run: async ({ arg }) => {
        if (arg !== "current") {
          // The dialog chooses the changelist to check.
          const session = projectSession();
          await openCommit();
          if (session !== projectSession()) return;
        }
        await checkCommitChanges();
      },
    },
    {
      id: "vcs.commitAndPush",
      title: "Commit and Push…",
      category: "Git",
      icon: "git-push",
      when: VCS,
      run: async () => {
        const { message, amend } = useCommit.getState();
        // Nothing to commit with yet (or the modal interface): IDEA shows where the message is typed.
        if (isModalCommit() || (!message.trim() && !amend && !hasSelectedApplyOperation())) return commitFromContext();
        const committed = await commitChanges(undefined, {
          requireSyncChecks: true,
        });
        if (committed) await pushAfterCommit(committed);
      },
    },
    {
      id: "vcs.toggleAmend",
      title: "Amend Commit",
      category: "Git",
      when: VCS,
      keyWhen: IN_COMMIT_WINDOW,
      toggled: () => useCommit.getState().amend,
      // Amend is Git's: with only a working copy's files checked there is no commit to amend.
      run: () => {
        const on = !useCommit.getState().amend;
        if (on && !commitTargetsGit()) return;
        void setAmend(on);
      },
    },
    {
      id: SELECT_AMEND_TARGET,
      title: "Choose Commit to Amend",
      category: "Git",
      enabled: () => useVcs.getState().roots.length === 1 && !useCommit.getState().operation,
      hidden: true,
      run: ({ arg }) => setAmend(true, arg ? (arg as EarlierAmend) : null),
    },
    {
      id: KEEP_AMEND_COMMIT,
      title: "Create Amend Commit Anyway",
      category: "Git",
      hidden: true,
      run: ({ arg }) => keepPreparedAmend(arg),
    },
    {
      id: "vcs.showMessageHistory",
      title: "Show Commit Message History",
      category: "Git",
      icon: "history",
      when: VCS,
      keyWhen: IN_COMMIT_WINDOW,
      run: () => useCommit.setState((s) => ({ historyTick: s.historyTick + 1 })),
    },
    {
      id: "vcs.reformatCommitMessage",
      title: "Reformat Commit Message",
      category: "Git",
      when: VCS,
      keyWhen: "commitMessageFocus",
      enabled: () => workflowSettings().vcs.commit.limitBody,
      keywords: ["wrap", "margin", "format", "body", "commit"],
      run: () => {
        reformatActiveCommitMessage();
      },
    },
    {
      id: "vcs.createRepository",
      title: "Create Git Repository…",
      category: "Git",
      icon: "branch",
      when: "projectOpen && projectLocal",
      keywords: ["init", "git", "enable version control"],
      run: () => createRepository(),
    },
    {
      id: "vcs.clone",
      title: "Get from Version Control…",
      category: "Git",
      icon: "git-pull",
      keywords: ["clone", "checkout", "git"],
      run: (c) => showCloneDialog(typeof c.arg === "string" ? c.arg : ""),
    },
    {
      // File › New › Project from Version Control: the same dialog, under the name the File menu uses.
      id: "vcs.cloneProject",
      title: "Project from Version Control…",
      category: "File",
      icon: "git-pull",
      keywords: ["clone", "checkout", "git", "new project"],
      run: () => showCloneDialog(""),
    },
    {
      id: "vcs.push",
      title: "Push…",
      category: "Git",
      icon: "git-push",
      when: VCS,
      run: ({ arg }) => void showPushDialog(arg && typeof arg === "object" ? (arg as PushTarget) : {}),
    },
    {
      id: "vcs.push.fetchAndReview",
      title: "Fetch and Review…",
      category: "Git",
      when: VCS,
      enabled: ({ arg }) => Array.isArray(arg) && arg.length > 0,
      run: ({ arg }) => fetchAndReviewPush(arg as PushReviewTarget[]),
    },
    {
      id: "vcs.update",
      title: "Update Project…",
      category: "Git",
      icon: "git-pull",
      when: VCS,
      keywords: ["pull"],
      run: ({ arg }) => showUpdateDialog(arg && typeof arg === "object" ? (arg as UpdateTarget) : {}),
    },
    {
      id: "vcs.pull",
      title: "Pull…",
      category: "Git",
      icon: "git-pull",
      when: VCS,
      run: ({ arg }) => showPullDialog(rootOfKind(operationRepo(arg))),
    },
    {
      id: "vcs.pullRemoteBranch",
      title: "Pull…",
      category: "Git",
      when: VCS,
      hidden: true,
      run: ({ arg }) => {
        const target = arg as RemoteBranchPull | undefined;
        if (target && typeof target.branch === "string" && typeof target.rebase === "boolean")
          return pullRemoteBranch(target);
      },
    },
    {
      id: "vcs.merge",
      title: "Merge…",
      category: "Git",
      icon: "git-merge",
      when: VCS,
      keywords: ["merge branch"],
      run: ({ arg }) => showMergeDialog(rootOfKind(operationRepo(arg))),
    },
    {
      id: "vcs.rebase",
      title: "Rebase…",
      category: "Git",
      when: VCS,
      keywords: ["rebase branch"],
      run: ({ arg }) => showRebaseDialog(rootOfKind(operationRepo(arg))),
    },
    {
      id: "vcs.manageRemotes",
      title: "Manage Remotes…",
      category: "Git",
      when: VCS,
      keywords: ["remote", "origin", "url"],
      run: showManageRemotes,
    },
    {
      id: "vcs.defineRemote",
      title: "Define Remote",
      category: "Git",
      when: VCS,
      run: ({ arg }) => showDefineRemote(arg as DefineRemoteTarget | undefined),
    },
    {
      id: "vcs.newWorktree",
      title: "New Worktree…",
      category: "Git",
      when: VCS,
      keywords: ["worktree"],
      run: ({ arg }) =>
        showNewWorktree({
          repo: rootOfKind(operationRepo(arg)),
          source:
            arg && typeof arg === "object" && "source" in arg && typeof arg.source === "string"
              ? arg.source
              : undefined,
        }),
    },
    {
      id: OPEN_WORKTREE_REVIEW,
      title: "Open Review",
      category: "Git",
      icon: "toolwindow-pull-requests",
      when: VCS,
      hidden: true,
      run: ({ arg }) => (arg as WorktreeReview | undefined)?.open?.(),
    },
    {
      id: "vcs.worktrees",
      title: "Worktrees…",
      category: "Git",
      when: VCS,
      keywords: ["worktree"],
      run: () => {
        selectGitTab("worktrees");
        showGitWindow();
      },
    },
    {
      id: "vcs.fetch",
      title: "Fetch",
      category: "Git",
      icon: "git-fetch",
      when: `${VCS} && !vcsFetchDisabled`,
      enabled: () => !useRunningActions.getState().running.has("vcs.fetch"),
      indicatesRunning: true,
      run: async ({ arg }) => {
        if (arg && typeof arg === "object" && "remote" in arg && typeof arg.remote === "string") {
          await runRemote({ op: "fetchRemote", remote: arg.remote }, arg.remote, [operationRepo(arg)]);
        } else {
          await runRemote({ op: "fetch" }, undefined, gitRepos());
        }
      },
    },
    {
      id: "vcs.unshallow",
      title: "Fetch Full History",
      category: "Git",
      icon: "git-fetch",
      when: "vcsAvailable && vcsShallowRepositories",
      keywords: ["shallow clone", "unshallow", "download history"],
      enabled: ({ arg }) => !!useVcs.getState().heads[operationRepo(arg) ?? currentRepoRoot() ?? ""]?.shallow,
      run: async ({ arg }) => {
        const repo = operationRepo(arg) ?? currentRepoRoot();
        if (repo) await runRemote({ op: "unshallow" }, repoName(repo), [repo]);
      },
    },
    {
      id: "vcs.lfsPull",
      title: "Pull LFS Objects",
      category: "Git",
      icon: "git-pull",
      when: "vcsAvailable && vcsLfsRepositories",
      keywords: ["git lfs pull", "large file storage"],
      run: async ({ arg }) => {
        const chosen = arg && typeof arg === "object" && "repo" in arg ? operationRepo(arg) : null;
        const { heads, roots } = useVcs.getState();
        const repos = chosen ? [chosen] : roots.filter((root) => heads[root]?.lfs);
        if (await runRemote({ op: "pullLfs" }, undefined, repos))
          for (const repo of repos) notifications().expire?.(`vcs.lfs:${repo}`);
      },
    },
    {
      id: "vcs.initSubmodules",
      title: "Initialize Submodules",
      category: "Git",
      when: "vcsAvailable && vcsUninitializedSubmodules",
      keywords: ["submodule update --init", "recurse submodules"],
      enabled: ({ arg }) => submoduleRepos(arg, true).length > 0,
      run: ({ arg }) => void runRemote({ op: "initSubmodules" }, undefined, submoduleRepos(arg, true)),
    },
    {
      id: "vcs.syncSubmodules",
      title: "Sync Submodule URLs",
      category: "Git",
      when: VCS,
      keywords: ["submodule sync", "gitmodules"],
      run: ({ arg }) => void runRemote({ op: "syncSubmodules" }, undefined, submoduleRepos(arg, false)),
    },
    {
      id: "vcs.refresh",
      title: "Refresh VCS Status",
      category: "Git",
      icon: "refresh",
      when: VCS,
      run: () => void refreshNow(),
    },
    // Workspace follow (agents) drives the Git views through these; they are cross-feature
    // services by definition, not user-invocable commands.
    {
      id: "vcs.selectRepo",
      title: "Select Repository",
      category: "Git",
      hidden: true,
      run: ({ arg }) => (typeof arg === "string" ? selectRepo(arg) : undefined),
    },
    {
      // Registers `root` read-only, waits for the refresh that must list it, then selects it;
      // a refresh that reset the selection in between is re-asserted once. Opens its log tab.
      // Also remembers the repo selected before the first follow of a chain; the last
      // unfollowExternalRoot restores it. Called per followed worktree by workspace follow.
      id: "vcs.followExternalRoot",
      title: "Follow External Repository",
      category: "Git",
      hidden: true,
      run: async ({ arg }) => {
        const root = typeof arg === "string" ? arg : null;
        if (!root) return;
        if (savedRepo === undefined) savedRepo = useVcs.getState().repo ?? null;
        try {
          await call(commands.vcsOpenExternalLog(root));
        } catch {
          return; // Not a Git repository: no selection, no log tab.
        }
        const reassert = useVcs.subscribe((s, prev) => {
          if (s.repo !== root && s.repo === s.roots[0] && prev.repo === root && s.roots.includes(root))
            void selectRepo(root);
        });
        try {
          await refreshNow();
          if (useVcs.getState().repo !== root) await selectRepo(root);
          openLogTab("external", root);
        } finally {
          reassert();
        }
      },
    },
    {
      // Closes the read-only log tab that still targets `root` (ours; the user's own tabs stay),
      // and restores the repo selection saved by the first follow once no follow is left. A
      // mid-chain unfollow passes `restore: false` to keep the saved selection for the next follow.
      id: "vcs.unfollowExternalRoot",
      title: "Unfollow External Repository",
      category: "Git",
      hidden: true,
      run: ({ arg }) => {
        const root = argPath(arg);
        if (!root) return;
        const restore = !(arg instanceof Object && (arg as { restore?: unknown }).restore === false);
        const tab = useGitLog
          .getState()
          .logTabs.find(
            (t) => t.kind === "external" && (t.repositories?.length ? t.repositories.includes(root) : t.repo === root),
          );
        if (tab) closeLogTab(tab.id);
        if (!restore) return;
        const saved = savedRepo;
        savedRepo = undefined;
        const { repo, roots } = useVcs.getState();
        if (saved && saved !== repo && roots.includes(saved)) void selectRepo(saved);
      },
    },
    {
      id: TOGGLE_IGNORED_FILES,
      title: "Show Ignored Files",
      category: "Git",
      when: VCS,
      enabled: () => stagingAreaOn() && !!useVcs.getState().root,
      toggled: () => showsIgnoredFiles(useVcs.getState().root ?? ""),
      run: () => {
        const root = useVcs.getState().root;
        if (root) toggleIgnoredFiles(root);
      },
    },
    {
      id: TOGGLE_STAGED_REPOSITORIES,
      title: "Toggle Repository Inclusion",
      category: "Git",
      when: VCS,
      hidden: true,
      run: ({ arg }) => {
        const { status, roots } = useVcs.getState();
        const { groupByRepo, excludedStagedRepos } = useCommit.getState();
        const scope = stagedRepositoryScope(status, roots, stagingAreaOn() && groupByRepo);
        if (!scope) return;
        const repos = (argPaths(arg) ?? []).filter((repo) => scope.has(repo));
        if (!repos.length) return;
        const include = repos.some((repo) => excludedStagedRepos.has(repo));
        const next = new Set(excludedStagedRepos);
        for (const repo of repos) {
          if (include) next.delete(repo);
          else next.add(repo);
        }
        useCommit.setState({ excludedStagedRepos: next });
      },
    },
    {
      id: STAGE_ALL_TRACKED,
      title: "Stage All Tracked",
      category: "Git",
      icon: "plus",
      when: VCS,
      indicatesRunning: true,
      enabled: () => canStageAll(false),
      run: () => stageAllChanges(false),
    },
    {
      id: "vcs.stageAll",
      title: "Stage All",
      category: "Git",
      icon: "plus",
      when: VCS,
      indicatesRunning: true,
      enabled: () => canStageAll(true),
      run: () => stageAllChanges(true),
    },
    {
      id: "vcs.toggleCommitAllWhenNothingStaged",
      title: "Commit All when Nothing Is Staged",
      category: "Git",
      when: VCS,
      indicatesRunning: true,
      enabled: () =>
        stagingAreaOn() && !useRunningActions.getState().running.has("vcs.toggleCommitAllWhenNothingStaged"),
      toggled: () => workflowSettings().vcs.commit.commitAllWhenNothingStaged,
      run: async () => {
        const value = !workflowSettings().vcs.commit.commitAllWhenNothingStaged;
        try {
          await call(commands.settingsSet("global", "vcs.commit.commitAllWhenNothingStaged", JSON.stringify(value)));
          await loadSettings();
        } catch (error) {
          notifications().notify({
            group: "vcs",
            level: "error",
            title: "Could not save settings",
            body: errorMessage(error),
          });
        }
      },
    },
    {
      id: STAGE_WITHOUT_CONTENT,
      title: "Stage Without Content",
      category: "Git",
      when: VCS,
      enabled: ({ arg }) => stagingAreaOn() && addToVcsTargets(changedPaths(arg), useVcs.getState().status).length > 0,
      run: ({ arg }) => stageWithoutContent(changedPaths(arg)),
    },
    {
      id: ROLLBACK_UNSTAGED,
      title: "Rollback Unstaged Changes",
      category: "Git",
      icon: "undo",
      when: VCS,
      enabled: ({ arg }) => unstagedRollbackFiles(arg).length > 0,
      run: ({ arg }) => {
        const files = unstagedRollbackFiles(arg);
        if (files.length) showRollbackDialog(files, undefined, "unstaged");
      },
    },
    {
      id: "vcs.rollback",
      title: "Rollback…",
      category: "Git",
      icon: "undo",
      when: VCS,
      keywords: ["revert", "discard"],
      run: ({ arg }) => {
        const explicit = argPaths(arg);
        // IDEA: in the editor, with the caret on changed lines, ⌥⌘Z is Rollback Lines.
        const ed = activeEditor();
        if (!explicit?.length && ed?.view.hasFocus) {
          if (rollbackSelectedLines(ed.view, ed.ctx.path) || stagingAreaOn()) return;
        }
        // An empty dialog selection is final and does not fall back to the checked changes.
        const dialog = commitDialogRollbackSelection();
        if (dialog && !explicit?.length) {
          if (dialog.unstagedPaths.length) {
            void executeAction(ROLLBACK_UNSTAGED, dialog.unstagedPaths);
          } else if (dialog.paths.length) {
            const files = rollbackCandidates(dialog.paths);
            if (files.length) showRollbackDialog(files);
          }
          return;
        }
        // The Commit window's subject is its tree selection; when the selection holds
        // nothing rollbackable (unversioned files, stale paths), the checked changes are
        // instead — as IDEA's toolbar Rollback acts on the checked changes there.
        const focused = commitWindowFocused();
        if (focused && !explicit?.length) {
          const { unstagedSelection, selection, groupByStaging } = useCommit.getState();
          if (stagingAreaOn()) {
            // A working copy's rows (no index, no unstaged side) roll back whole, as the toolbar's.
            const others = unstagedSelection.length ? [] : selection.filter((path) => !hasIndex(path));
            if (others.length) return showRollbackDialog(rollbackCandidates(others));
            void executeAction(ROLLBACK_UNSTAGED, unstagedSelection);
            return;
          }
          // Grouping by staging state without the staging area still tells an Unstaged Changes
          // row from a Staged Changes one: roll back only its working side (#11265).
          if (groupByStaging && unstagedSelection.length) {
            void executeAction(ROLLBACK_UNSTAGED, unstagedSelection);
            return;
          }
        }
        const sel = useCommit.getState().selection;
        const fromSel = focused && sel.length ? rollbackCandidates(sel) : null;
        const paths = explicit?.length
          ? explicit
          : fromSel?.length
            ? sel
            : focused
              ? currentPlan().included.map((f) => f.path)
              : undefined;
        if (paths?.length) return showRollbackDialog(rollbackCandidates(paths));
        const active = maybeEditorService()?.activePath();
        // From the Commit dialog, only changes of the changelist it shows.
        const { dialogList } = useCommit.getState();
        const { status, root } = useVcs.getState();
        const lists = useChangelists.getState().state;
        const shown = dialogList ? status.filter((f) => inDialogList(f, root ?? "", lists, dialogList)) : status;
        const activeChanged = active ? rollbackCandidates([active], shown) : [];
        showRollbackDialog(activeChanged.length ? activeChanged : rollbackCandidates(undefined, shown));
      },
    },
    {
      id: "vcs.showDiff",
      title: "Show Diff",
      category: "Git",
      icon: "diff",
      when: VCS,
      // ⌘D duplicates the line inside a text editor, a diff or a preview; Git › Show Diff still
      // works there, and so does a shortcut of the user's own. In the Git Log's changed files it
      // shows the commit's diff instead.
      keyWhen: "!vcsLogChangesFocus && !vcsLogRevisionFocus",
      sharedKeyWhen:
        "!editorTextFocus && !diffEditorFocus && !embeddedEditorFocus && !vcsLogChangesFocus && !vcsLogRevisionFocus",
      run: async ({ arg, ctx }) => {
        // A view with changes of its own (two revisions, a shelf, a stash) shows its selection.
        const source = arg === undefined ? focusedDiffSource() : null;
        if (source) return showSourceDiff(source);
        if (arg === undefined && getContext().activeToolWindow === "commit") {
          const { amend, amendPreview, groupByDir, selectionKeys } = useCommit.getState();
          if (amend && amendPreview && selectionKeys.some((key) => key.startsWith("amend:"))) {
            const { roots, heads } = useVcs.getState();
            const node = amendPreviewNode(amendPreview, groupByDir, roots, heads[amendPreview.root]?.headCommit);
            const file = node && changeFileNodes(selectedChangeNodes([node], new Set(selectionKeys)))[0];
            if (node && file)
              return openVcsDiff(changeNodeDiffData([node], file), {
                preview: true,
              });
          }
        }
        const paths = focusedSelection(arg, ctx);
        if (!paths.length) {
          notifications().notify({
            group: "vcs",
            level: "info",
            title: "Select a changed file to show its diff",
          });
          return;
        }
        const line = diffLine(arg, ctx, paths);
        if (await showDirectoryWorkingDiff(paths)) return;
        if (arg === undefined && !paths.some((path) => statusOf(path))) return notifyNoLocalChanges(paths[0]!);
        const tree = currentChangeTree();
        // The selected rows while the tree has focus: a file under Staged or Unstaged diffs that side.
        const targets = showDiffTargets(tree, paths, !argPaths(arg)?.length && commitWindowFocused());
        // The modal interface has one front diff window (#1863): a file with its group
        // as the F7 chain, or several selected files as the chain.
        if (isModalCommit()) {
          await openVcsDiff({ ...targetsDiffData(tree, targets), line });
          return;
        }
        // Several selected changed files (a changelist node) open as one diff chain,
        // as the modal interface does; a path that the tree lists once keeps its group.
        if (targets.length > 1 && targets.every((t) => typeof t !== "string")) {
          // Next File steps through the chain in a preview tab: start in that same slot
          // (#11358), like a single file's Show Diff below.
          await openVcsDiff(
            {
              ...withChain(
                targets.map((t) => taggedDiff(tree, t)),
                0,
              ),
              line,
            },
            { preview: true },
          );
          return;
        }
        for (const target of targets.slice(0, 5)) {
          const data = typeof target === "string" ? groupDiffData(tree, target) : changeNodeDiffData(tree, target);
          // oxlint-disable-next-line no-await-in-loop -- diff tabs open in selection order
          await openVcsDiff({ ...data, line }, { preview: targets.length === 1 });
        }
      },
    },
    {
      id: "vcs.showDiffInNewWindow",
      title: "Show Diff in New Window",
      category: "Git",
      icon: "diff",
      when: VCS,
      keyWhen: "!editorTextFocus",
      enabled: ({ arg }) => {
        if (arg && typeof arg === "object" && "moveDiff" in arg) return !isReviewDiff((arg as DiffWindowMove).moveDiff);
        const data = windowDiff(arg);
        return !data || !isReviewDiff(data);
      },
      run: ({ arg, ctx }) => {
        if (arg && typeof arg === "object" && "moveDiff" in arg) {
          const { moveDiff, onWindowOpened } = arg as DiffWindowMove;
          return movedToDiffWindow(moveDiff, onWindowOpened);
        }
        // A view with changes of its own (two revisions, a shelf, a stash) shows its selection.
        const source = arg === undefined ? focusedDiffSource() : null;
        if (source) return showSourceDiffInNewWindow(source);
        const viewed = windowDiff(arg);
        const paths = focusedSelection(arg, ctx);
        const path = paths[0];
        if (!viewed && arg === undefined && path && !statusOf(path)) return notifyNoLocalChanges(path);
        // As Show Diff: the window gets the files of the change set it was opened from.
        const tree = currentChangeTree();
        const fromTree = !argPaths(arg)?.length && commitWindowFocused();
        const data = viewed ?? (path ? targetsDiffData(tree, showDiffTargets(tree, paths, fromTree)) : null);
        if (!data) {
          notifications().notify({
            group: "vcs",
            level: "info",
            title: "Select a changed file to show its diff",
          });
          return;
        }
        return movedToDiffWindow(data);
      },
    },
    {
      id: "vcs.compareWithBranch",
      title: "Compare with Branch or Revision…",
      category: "Git",
      icon: "diff",
      when: VCS,
      run: async ({ arg, ctx }) => {
        const paths = focusedSelection(arg, ctx);
        if (!paths.length) {
          notifications().notify({
            group: "vcs",
            level: "info",
            title: "Open or select a file or folder to compare",
          });
          return;
        }
        await comparePathsWithRevision(paths);
      },
    },
    {
      id: "vcs.diffWithWorkingTree",
      title: "Show Diff with Working Tree",
      category: "Git",
      when: VCS,
      hidden: true,
      run: async ({ arg }) => {
        const target = arg as { rev?: string; label?: string; repositories?: readonly string[] } | undefined;
        if (!target?.rev) return;
        const project = useProject.getState().project;
        const repo = currentRepoRoot();
        const repositories = target.repositories ?? (repo ? [repo] : undefined);
        await saveAll();
        if (useProject.getState().project !== project) return;
        showWorktreeComparison(target.rev, target.label ?? target.rev, repositories);
      },
    },
    {
      id: "vcs.compareWithRevision",
      title: "Compare with Revision…",
      category: "Git",
      icon: "diff",
      when: VCS,
      enabled: ({ arg }) => hasFileHistory(argPath(arg) ?? maybeEditorService()?.activePath()),
      run: ({ arg, ctx }) => {
        const path = argPath(arg) ?? maybeEditorService()?.activePath();
        const line = diffLine(arg, ctx, path ? [path] : []);
        void import("./FileRevisionChooser").then((m) => m.compareWithFileRevision(path, line));
      },
    },
    {
      id: "vcs.compareWithLatest",
      title: "Compare with Latest Repository Version",
      category: "Git",
      icon: "diff",
      when: VCS,
      enabled: ({ arg }) => {
        const path = argPath(arg) ?? maybeEditorService()?.activePath();
        // `when` goes by the selected root, which may be Git while the active file is Subversion's.
        return hasFileHistory(path) && vcsKindOf(repoOf(path!)) === "git";
      },
      run: async ({ arg, ctx }) => {
        const path = argPath(arg) ?? maybeEditorService()?.activePath();
        const line = diffLine(arg, ctx, path ? [path] : []);
        const { compareWithLatestRevision } = await import("./latestRevision");
        await compareWithLatestRevision(path, line);
      },
    },
    {
      id: "vcs.nextChange",
      title: "Next Change",
      category: "Git",
      icon: "arrow-down",
      when: VCS,
      run: () => {
        const diff = focusedDiffNavigator();
        if (diff) return diff.next();
        const ed = activeEditor();
        if (ed) gotoChange(ed.view, 1);
      },
    },
    {
      id: "vcs.prevChange",
      title: "Previous Change",
      category: "Git",
      icon: "arrow-up",
      when: VCS,
      run: () => {
        const diff = focusedDiffNavigator();
        if (diff) return diff.prev();
        const ed = activeEditor();
        if (ed) gotoChange(ed.view, -1);
      },
    },
    {
      // The popup a click on the change marker opens, from the keyboard.
      id: "vcs.showCurrentChange",
      title: "Change Under Caret",
      category: "Git",
      // Linked files have changes outside a repository too; a focused diff is not the active editor.
      when: "(vcsAvailable || (projectOpen && !gitDisabled)) && !diffEditorFocus && !embeddedEditorFocus",
      keywords: ["show change", "gutter", "popup"],
      enabled: () => {
        const ed = activeEditor();
        return !!ed && !!hunkAtCaret(ed.view);
      },
      run: () => {
        const ed = activeEditor();
        if (ed) showChangeAtCaret(ed.view, ed.ctx.path);
      },
    },
    {
      id: "vcs.stageGutterChange",
      title: "Stage Change",
      category: "Git",
      icon: "plus",
      when: VCS,
      enabled: ({ arg }) => !!gutterTarget(arg, "unstaged"),
      run: ({ arg }) => {
        const target = gutterTarget(arg, "unstaged");
        if (target) return updateStagedLines(target, "stage");
      },
    },
    {
      id: "vcs.unstageGutterChange",
      title: "Unstage Change",
      category: "Git",
      icon: "minus",
      when: VCS,
      enabled: ({ arg }) => !!gutterTarget(arg, "staged"),
      run: ({ arg }) => {
        const target = gutterTarget(arg, "staged");
        if (target) return updateStagedLines(target, "unstage");
      },
    },
    {
      // The diff of the file at the changed lines under the caret or selection (the change marker popup's Show Diff).
      id: "vcs.showDiffForLines",
      title: "Show Diff for Lines",
      category: "Git",
      icon: "diff",
      when: VCS,
      enabled: ({ arg }) => !!gutterSelection(arg)?.hunks.length,
      run: async ({ arg }) => {
        const target = gutterSelection(arg);
        const hunk = target?.hunks[0];
        if (!target || !hunk) return;
        const { view, path } = target;
        const { state } = view;
        const head = state.selection.main.head;
        const line = hunk.from <= head && head <= hunk.to ? state.doc.lineAt(head).number - 1 : hunk.start;
        if (!hunk.staging) return executeAction("vcs.showDiff", { path, line });
        const live = equivalentStagingHunk(view, hunk);
        const range = live && editableHunk(view, live) && stagingRange(live, state.doc);
        if (!range) return;
        const { openDiffDialog } = await import("./diffDialog");
        openDiffDialog(stagingGutterDiffData(path, line, range));
      },
    },
    {
      id: "vcs.annotate",
      title: "Annotate with Git Blame",
      category: "Git",
      icon: "history",
      when: "vcsAvailable || (projectOpen && !gitDisabled)",
      keywords: ["blame", "annotations"],
      toggled: () => {
        if (getContext().diffEditorFocus) {
          const pane = focusedBlamePane();
          return !!pane && annotationsShown(pane.view);
        }
        const ed = activeEditor();
        return !!ed && annotationsShown(ed.view);
      },
      enabled: ({ arg, ctx }) => {
        const target = argPath(arg);
        if (!target && ctx.diffEditorFocus) return !!ctx.vcsAvailable && !!focusedBlamePane();
        const active = activeEditor();
        const path = target ?? active?.ctx.path;
        if (!path) return false;
        const view = annotationView(arg) ?? (active?.ctx.path === path ? active : editorsFor(path)[0])?.view;
        if (view && (annotationsShown(view) || (!ctx.gitDisabled && hasLinkedHistory(view.state)))) return true;
        return !!ctx.vcsAvailable && !!repoOf(path) && !hasNoCommits(statusOf(path));
      },
      run: ({ arg }) => annotate(arg),
    },
    {
      id: "vcs.localHistory",
      title: "Show Local History",
      category: "Git",
      when: "projectOpen",
      run: ({ arg }) => {
        const path = argPath(arg) ?? maybeEditorService()?.activePath();
        if (!path) {
          notifications().notify({
            group: "vcs",
            level: "info",
            title: "Open a file to show its local history",
          });
          return;
        }
        openLocalHistory(path);
      },
    },
    {
      id: "vcs.branches",
      title: "Branches…",
      category: "Git",
      icon: "branch",
      when: VCS,
      keywords: ["checkout", "git branches"],
      run: showBranchesPopup,
    },
    {
      id: "vcs.newBranch",
      title: "New Branch…",
      category: "Git",
      icon: "plus",
      when: VCS,
      // `{ repos }` (Branches popup with several repositories): in each of them.
      run: ({ arg }) => {
        const options = arg as
          | {
              repos?: string[];
              repo?: string | null;
              from?: { name: string; remote: boolean };
              suggestedName?: string;
              onCreated?: (name: string) => void;
            }
          | undefined;
        if (options?.from && options.suggestedName) {
          return newBranch(options.from, options.repo, {
            suggestedName: options.suggestedName,
            onCreated: options.onCreated,
          });
        }
        const repos = options?.repos;
        void (Array.isArray(repos) && repos.length ? newBranchInRepos(repos) : newBranch());
      },
    },
    {
      id: "vcs.rebaseOntoBranch",
      title: "Rebase Current Branch",
      category: "Git",
      when: VCS,
      hidden: true,
      enabled: ({ arg }) => !!(arg as BranchRebaseTarget | undefined)?.branch,
      run: ({ arg }) => rebaseOntoBranch(arg as BranchRebaseTarget),
    },
    {
      id: "vcs.checkoutAndRebase",
      title: "Checkout and Rebase",
      category: "Git",
      when: VCS,
      hidden: true,
      enabled: ({ arg }) => !!(arg as CheckoutRebaseTarget | undefined)?.branch,
      run: ({ arg }) => void checkoutAndRebase(arg as CheckoutRebaseTarget),
    },
    {
      id: "vcs.checkoutRevision",
      title: "Checkout Tag or Revision…",
      category: "Git",
      when: VCS,
      enabled: ({ arg }) => canCheckoutRevision(arg as CheckoutRevisionScope | undefined),
      run: ({ arg }) => checkoutRevision(arg as CheckoutRevisionScope | undefined),
    },
    {
      id: "vcs.mergeTag",
      title: "Merge Tag",
      category: "Git",
      when: VCS,
      hidden: true,
      enabled: ({ arg }) => typeof (arg as TagTarget | undefined)?.tag === "string",
      run: ({ arg }) => {
        const { tag, repo } = arg as TagTarget;
        return mergeIntoCurrent(tag, repo, `refs/tags/${tag}`);
      },
    },
    {
      id: "vcs.pushTag",
      title: "Push Tag",
      category: "Git",
      when: VCS,
      hidden: true,
      enabled: ({ arg }) => typeof (arg as { remote?: string } | undefined)?.remote === "string",
      run: ({ arg }) => {
        const { tag, repo, remote } = arg as TagTarget & { remote: string };
        return pushTag(tag, remote, repo);
      },
    },
    {
      id: "vcs.deleteTag",
      title: "Delete Tag",
      category: "Git",
      when: VCS,
      hidden: true,
      enabled: ({ arg }) => typeof (arg as TagTarget | undefined)?.tag === "string",
      run: ({ arg }) => {
        const { tag, repo } = arg as TagTarget;
        return deleteTag(tag, repo);
      },
    },
    {
      id: "vcs.showConsole",
      title: "Show Git Console",
      category: "Git",
      icon: "terminal",
      when: VCS,
      run: () => {
        selectGitTab("console");
        showGitWindow();
      },
    },
    {
      id: "vcs.showLog",
      title: "Show Git Log",
      category: "Git",
      icon: "branch",
      when: VCS,
      run: ({ arg }) => {
        const a = (arg ?? {}) as { branch?: string; path?: string };
        // A branch or a path gets a tab of its own; the main Log keeps its filters.
        if (a.path) openLogTab("history", a.path);
        else if (a.branch) openLogTab("branch", a.branch);
        else selectGitTab("log");
        showGitWindow();
      },
    },
    {
      id: "vcs.showHistory",
      title: "Show History",
      category: "Git",
      icon: "history",
      when: VCS,
      enabled: ({ arg, ctx }) => haveHistory(focusedPaths(arg, ctx)),
      run: ({ arg, ctx }) => {
        const paths = focusedPaths(arg, ctx);
        if (!paths.length) return;
        if (paths.length > 1) openFoldersHistory(paths);
        else openLogTab("history", paths[0]!);
        showGitWindow();
      },
    },
    {
      id: "vcs.showCurrentRevision",
      title: "Show Current Revision",
      category: "Git",
      icon: "commit",
      when: VCS,
      enabled: ({ arg }) => hasFileHistory(argPath(arg) ?? maybeEditorService()?.activePath()),
      run: ({ arg }) => showCurrentRevision(argPath(arg) ?? maybeEditorService()?.activePath()),
    },
    {
      id: "vcs.showHistoryForSelection",
      title: "Show History for Selection",
      category: "Git",
      icon: "history",
      when: `${VCS} && textEditorActive`,
      keywords: ["line history", "block history", "git log -L"],
      run: () => showSelectionHistory(),
    },
    {
      id: "vcs.showCommit",
      title: "Show Commit in Git Log",
      category: "Git",
      when: VCS,
      hidden: true,
      run: ({ arg }) => {
        const commit =
          arg && typeof arg === "object" && "id" in arg
            ? (arg as import("@/bindings").Commit & { file?: string })
            : null;
        const id = typeof arg === "string" ? arg : commit?.id;
        if (!id) return;
        const path = typeof arg === "object" ? argPath(arg) : undefined;
        const active = path ?? maybeEditorService()?.activePath();
        const repo = commit && !path ? commitRepo(commit) : ((active ? repoOf(active) : null) ?? currentRepo());
        showGitWindow();
        void revealCommit(id, repo, "log", commit?.file);
      },
    },
    {
      id: "vcs.syncCommits",
      title: "Show Incoming and Outgoing Commits",
      category: "Git",
      icon: "history",
      when: VCS,
      keywords: ["incoming", "outgoing", "ahead", "behind", "unpushed", "unpulled"],
      run: ({ arg }) => showSyncCommitsForCurrent(arg === "incoming" || arg === "outgoing" ? arg : undefined),
    },
    ...(["gitignore", "localExclude"] as const).map((destination): Action => ({
      id: destination === "gitignore" ? "vcs.ignoreShared" : "vcs.ignoreLocal",
      title: destination === "gitignore" ? "Add to .gitignore" : "Add to .git/info/exclude",
      category: "Git",
      when: VCS,
      keywords: ["ignore", "unversioned", "exclude"],
      run: ({ arg, ctx }) => addToIgnore(focusedPaths(arg, ctx), destination),
    })),
    {
      id: "svn.merge",
      title: "Merge From…",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn", "reintegrate", "eligible"],
      run: ({ arg }) => {
        const root = rootOfKind(operationRepo(arg), "subversion");
        if (root) void startSvnMergeFrom(root);
      },
    },
    {
      id: "svn.revertRevision",
      title: "Reverse Merge Revision",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn", "undo commit", "revert revision"],
      run: ({ arg }) => {
        const raw =
          arg && typeof arg === "object" && "kind" in arg && arg.kind === "file-history-commit" && "commit" in arg
            ? (arg as { commit: unknown }).commit
            : arg;
        const c = commitArg(raw);
        if (!c) return;
        const repo = rootOfKind(commitRepo(c) ?? operationRepo(arg), "subversion");
        void svnRevertRevision(repo, c.id);
      },
    },
    {
      id: "svn.updateFiles",
      title: "Update Files",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn update", "file", "directory", "folder"],
      run: ({ arg, ctx }) => svnUpdateFiles(focusedPaths(arg, ctx)),
    },
    {
      id: "svn.browseRepository",
      title: "Browse Subversion Repository…",
      category: "Subversion",
      keywords: ["svn", "repository", "browser", "remote"],
      run: ({ arg }) => {
        const root = rootOfKind(operationRepo(arg), "subversion");
        if (!root) {
          openSvnRepositoryBrowser();
          return;
        }
        void call(commands.svnRepositoryInfo(root))
          .then((info) => openSvnRepositoryBrowser(info.rootUrl || info.url))
          .catch(() => openSvnRepositoryBrowser());
      },
    },
    {
      id: "svn.export",
      title: "Export from Subversion…",
      category: "Subversion",
      keywords: ["svn", "export", "unversioned"],
      run: ({ arg }) => {
        const root = rootOfKind(operationRepo(arg), "subversion");
        openSvnExportDialog(root ?? undefined);
      },
    },
    {
      id: "svn.switchUrl",
      title: "Switch to URL…",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn", "switch", "branch", "url"],
      run: ({ arg }) => openSvnSwitchUrlDialog(rootOfKind(operationRepo(arg), "subversion")),
    },
    {
      id: "svn.compareWithBranch",
      title: "Compare with Branch…",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn", "compare", "diff", "branch"],
      run: ({ arg, ctx }) => {
        const targetPath = focusedPaths(arg, ctx)[0] ?? null;
        openSvnCompareWithBranchDialog(rootOfKind(operationRepo(arg), "subversion"), targetPath);
      },
    },
    {
      id: "svn.configureBranches",
      title: "Configure Branches…",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn", "branches", "trunk", "tags"],
      run: ({ arg }) => openSvnConfigureBranchesDialog(rootOfKind(operationRepo(arg), "subversion")),
    },
    {
      // Version Control › Show Tool Window Tab › Show Working Copies (`Svn.Show.Working.Copies`).
      id: "svn.showWorkingCopies",
      title: "Show Working Copies",
      category: "Subversion",
      when: `${VCS} && ${ANY_SUBVERSION}`,
      visibleWhen: ANY_SUBVERSION,
      keywords: ["svn", "working copies information"],
      run: () => {
        selectGitTab("svnInfo");
        showGitWindow();
      },
    },
    {
      id: "svn.cleanup",
      title: "Cleanup",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn", "working copy locked"],
      run: ({ arg }) => void svnCleanup(rootOfKind(operationRepo(arg), "subversion")),
    },
    {
      id: "svn.lock",
      title: "Lock…",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn", "needs-lock"],
      run: ({ arg, ctx }) => void svnLock(focusedPaths(arg, ctx)),
    },
    {
      id: "svn.unlock",
      title: "Unlock",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn"],
      run: ({ arg, ctx }) => void svnUnlock(focusedPaths(arg, ctx)),
    },
    {
      id: "svn.relocate",
      title: "Relocate…",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn", "repository url"],
      run: ({ arg }) => void svnRelocate(rootOfKind(operationRepo(arg), "subversion")),
    },
    {
      id: "svn.properties",
      title: "Properties…",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn", "svn:ignore", "svn:needs-lock", "propset"],
      run: ({ arg, ctx }) => {
        const [path] = focusedPaths(arg, ctx);
        if (path) showSvnProperties(path);
      },
    },
    {
      id: "svn.updateOptions",
      title: "Update Directory…",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn", "update", "depth", "revision"],
      run: ({ arg, ctx }) => {
        const paths = focusedPaths(arg, ctx);
        openSvnUpdateOptionsDialog(rootOfKind(operationRepo(arg), "subversion"), paths);
      },
    },
    {
      id: "svn.copyUrl",
      title: "Copy URL",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn", "url", "clipboard"],
      run: ({ arg, ctx }) => {
        const [path] = focusedPaths(arg, ctx);
        if (path) void svnCopyUrl(path);
      },
    },
    {
      id: "svn.ignoreName",
      title: "Ignore in svn:ignore",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn", "svn:ignore", "ignore"],
      run: ({ arg, ctx }) => {
        void svnIgnoreNames(focusedPaths(arg, ctx));
      },
    },
    {
      id: "svn.ignoreExtension",
      title: "Ignore Extension in svn:ignore",
      category: "Subversion",
      when: `${VCS} && ${SUBVERSION}`,
      visibleWhen: SUBVERSION,
      keywords: ["svn", "svn:ignore", "extension"],
      run: ({ arg, ctx }) => {
        void svnIgnoreSharedExtension(focusedPaths(arg, ctx));
      },
    },
    {
      id: "vcs.addToVcs",
      title: "Add to VCS",
      category: "Git",
      icon: "plus",
      when: VCS,
      keywords: ["git add", "stage"],
      run: ({ arg, ctx }) => {
        const paths = arg === undefined ? changesMenuAddPaths() : undefined;
        if (paths) hideContextMenu();
        return addToVcs(paths ?? focusedPaths(arg, ctx));
      },
    },
    {
      id: "vcs.stash",
      title: "Stash Changes…",
      category: "Git",
      icon: "stash",
      when: VCS,
      run: () => void stashChanges(),
    },
    {
      id: STASH_SILENTLY,
      title: "Stash Silently",
      category: "Git",
      icon: "stash",
      when: VCS,
      indicatesRunning: true,
      enabled: () => {
        const { status, roots } = useVcs.getState();
        return (
          stagingAreaOn() &&
          !useRunningActions.getState().running.has(STASH_SILENTLY) &&
          stashableRoots(status, roots).length > 0
        );
      },
      run: () => stashSilently(),
    },
    {
      id: "vcs.stashSelected",
      title: "Stash Selected Files…",
      category: "Git",
      icon: "stash",
      when: VCS,
      run: ({ arg }) => {
        const paths = changedPaths(arg);
        if (!paths.length) {
          notifications().notify({
            group: "vcs",
            level: "info",
            title: tx("Select the files to stash in the Commit view first"),
          });
          return;
        }
        void stashChanges(paths);
      },
    },
    {
      id: "vcs.stash.showChanges",
      title: "Show Changes",
      category: "Git",
      when: VCS,
      hidden: true,
      run: ({ arg }) => {
        if (arg) showStashChanges(arg as StashEntry);
      },
    },
    {
      id: "vcs.stash.showDiff",
      title: "Show Diff",
      category: "Git",
      icon: "diff",
      when: VCS,
      hidden: true,
      run: ({ arg }) => {
        if (arg) return showStashDiff(arg as StashDiffRequest, workflowSettings().vcs.git.stashDiffTarget);
      },
    },
    {
      id: "vcs.stash.compareWithLocal",
      title: "Compare with Local",
      category: "Git",
      when: VCS,
      hidden: true,
      run: ({ arg }) => {
        if (arg) return showStashDiff(arg as StashDiffRequest, "local");
      },
    },
    {
      id: "vcs.showStashes",
      title: "Show Stash",
      category: "Git",
      when: VCS,
      run: () => showLocalChanges("stashes"),
    },
    {
      id: "vcs.clearStashes",
      title: "Clear Stashes…",
      category: "Git",
      when: VCS,
      hidden: true,
      run: async ({ arg }) => {
        if (arg === null || typeof arg === "string") await clearStashes(arg);
      },
    },
    {
      id: "vcs.unstashAs",
      title: "Unstash As…",
      category: "Git",
      when: VCS,
      hidden: true,
      run: ({ arg }) => {
        const stash = arg as (Stash & { repo: string | null }) | undefined;
        if (stash?.id) showUnstashAsDialog(stash, stash.repo);
      },
    },
    {
      id: "vcs.unstash",
      title: "Unstash Changes…",
      category: "Git",
      when: VCS,
      run: () => showUnstashDialog(),
    },
    {
      id: "vcs.resolveConflicts",
      title: "Resolve Conflicts…",
      category: "Git",
      when: VCS,
      keywords: ["merge"],
      run: ({ arg }) => showConflictsDialog(arg),
    },
    {
      id: "vcs.revertResolved",
      title: "Revert Resolved",
      category: "Git",
      icon: "undo",
      when: VCS,
      enabled: ({ arg }) => canRevertResolved(selectedPaths(arg)),
      run: ({ arg }) => void revertResolved(selectedPaths(arg)),
    },
    {
      id: "vcs.acceptYours",
      title: "Accept Yours (Conflict at Caret)",
      category: "Git",
      when: "editorTextFocus",
      run: () => void resolveAtCaret("ours"),
    },
    {
      id: "vcs.acceptTheirs",
      title: "Accept Theirs (Conflict at Caret)",
      category: "Git",
      when: "editorTextFocus",
      run: () => void resolveAtCaret("theirs"),
    },
    {
      id: "vcs.acceptBoth",
      title: "Accept Both (Conflict at Caret)",
      category: "Git",
      when: "editorTextFocus",
      run: () => void resolveAtCaret("both"),
    },
    {
      id: "vcs.nextConflict",
      title: "Next Conflict Marker",
      category: "Git",
      when: "editorTextFocus",
      run: () => void gotoConflict(1),
    },
    {
      id: "vcs.prevConflict",
      title: "Previous Conflict Marker",
      category: "Git",
      when: "editorTextFocus",
      run: () => void gotoConflict(-1),
    },
  ];
  const stopTracking = trackFileHistory();
  // What only Git has is disabled and hidden for a root of another system (`vcsKind`).
  const gated = gateByVcsKind(actions);
  const unregister = registerActions(gated.filter((a) => KEPT_WITHOUT_GIT.has(a.id)));
  // Off with Git integration, unless the project has a working copy of another system (gated by `vcsKind`).
  const unregisterGit = whileVcsEnabled(() => registerActions(gated.filter((a) => !KEPT_WITHOUT_GIT.has(a.id))));
  return () => {
    unregisterGit();
    unregister();
    stopTracking();
  };
}
