/**
 * Commit tool window: change list with inclusion checkboxes, message, stashes. Its
 * parts also make the Git window's Local Changes / Stash tabs and the Commit dialog.
 */
import { writeClipboardText } from "@/platform/clipboard";
import { formatDateTime } from "@/platform/dateFormat";
import { canOpenWithSystemApp } from "@/platform/fileManager";
import { isImeKey } from "@/platform/ime";
import { useWorkflowSettings, workflowSettings } from "@/platform/workflowSettings";
import { formatBinding, hostBinding, macStroke, normalizeBinding, shortcutLabel, strokeOf } from "@/platform/keymap";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from "react";
import { tx, txPart, txTemplate } from "@/platform/i18n";
import clsx from "clsx";
import { useFormFactor } from "@/platform/formFactor";
import { deleteBracketPair } from "@codemirror/autocomplete";
import { EditorSelection } from "@codemirror/state";
import { TextField, fieldEcho, type TextFieldHandle } from "@/editor/TextField";
import { useCommitMessageCompletion } from "./CommitMessageCompletion";
import {
  findLineBreak,
  reformatActiveCommitMessage,
  registerCommitMessageField,
  setCommitMessageFocus,
} from "./commitMessageReformat";
import { executeAction } from "@/platform/actions";
import { fontWeightOf } from "@/platform/editorSettings";
import { resolveMonoFont } from "@/platform/fonts";
import { basename, dirname, useProject } from "@/platform/project";
import { useProjectPresentation } from "@/platform/projectPresentation";
import { useRemote } from "@/platform/remote";
import {
  isTestFile,
  useDetectedRoots,
  useEffectiveRoots,
  useProjectRoots,
  type AttachedProject,
} from "@/platform/projectRoots";
import {
  Button,
  CHANGES_DRAG,
  Checkbox,
  EmptyState,
  HighlightedText,
  Icon,
  IconButton,
  MenuList,
  Popup,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tabs,
  Tree,
  fileIconName,
  registerDropTarget,
  showContextMenu,
  startPointerDrag,
  tooltipAttrs,
  useFileIconRevision,
  type DragData,
  type MenuItem,
  type TreeHandle,
  T,
} from "@/ui";
import { useFilePresentation } from "@/ui/filePresentation";
import { directoryIconName } from "@/ui/folderPresentation";
import {
  editorService,
  gitMenuItems,
  maybeEditorService,
  menuGroupItems,
  vcsMenuLabel,
  type EditorInput,
  useMenuSlotItems,
} from "@/workbench/contributions";
import { evaluateWhen, useContextKeys } from "@/platform/context";
import { useToolWindowPanelAnchor } from "@/workbench/toolwindows/store";
import {
  aggregateCheck,
  buildChangeTree,
  changeFileNodes,
  checkOf,
  filesOf,
  groupOf,
  ignoreTargets,
  commitsStagedPart,
  planCommit,
  selectedChangeNodes,
  stagingPatchEntries,
  toggledCheck,
  type ChangeNode,
} from "./changes";
import { amendPreviewNode } from "./amendPreview";
import { AmendTargetMenu } from "./AmendTargetMenu";
import { useChangeModules } from "./changeModules";
import { changeTreeKey, loadCollapsed, saveCollapsed } from "./changeTreeState";
import { commitChanges, deleteFiles } from "./changeOps";
import { deleteShortcut, isDeleteStroke } from "./deleteKey";
import { CommitOptionsPopup } from "./CommitOptions";
import { CommitCheckSummary } from "./CommitCheckSummary";
import { DEFAULT_LIST_NAME, dialogListChecks, inDialogList, useChangelists, withListDefaults } from "./changelists";
import {
  bulkStagePaths,
  inclusionChecks,
  commitsAll,
  ROLLBACK_UNSTAGED,
  rollbackOfSelection,
  STAGE_ALL_TRACKED,
  STAGE_WITHOUT_CONTENT,
  STASH_SILENTLY,
  TOGGLE_STAGED_REPOSITORIES,
  hasIndex,
  stagingAreaOn,
  stagingDropPlan,
  stashableRoots,
  statusForCommit,
  unstagedOnlySelection,
  unstagedSelection,
  unstagingPaths,
  useStagingArea,
  useStagedRepositoryScope,
  type StagingDropSide,
} from "./staging";
import { SHOW_THREE_SIDE_DIFF } from "./stagingVersions";
import { addToChangelist, commitFiles } from "./changelistsUi";
import { acceptConflictSide, canRevertResolved } from "./conflictsUi";
import { setCommitDialogSelection } from "./commitDialogSelection";
import {
  messageHistory,
  pendingFixup,
  setAmend,
  setCommitDiffPreview,
  setDialogDiffPreview,
  setDiffPreview,
  setGroupByDir,
  setGroupByModule,
  setGroupByRepo,
  setGroupByStaging,
  setShowUnversionedSeparately,
  showsUnversionedSeparately,
  showsIgnoredFiles,
  useCommit,
  type CommitTab,
} from "./commitStore";
import { pushAfterCommit } from "./commitUi";
import { rebaseAfterFixup } from "./rebase";
import { DiffEditor } from "./DiffEditor";
import { stashTabOf, stashTabs } from "./gitTabs";
import {
  DIFF_KIND,
  changeNodeDiff,
  changeNodeDiffData,
  changeTreeDiffData,
  diffInput,
  openDiff,
  openVcsDiff,
  opensDiffOnActivate,
  targetsDiffData,
  type DiffData,
} from "./diffInput";
import {
  type PreviewTree,
  previewDiffData,
  publishPreviewFiles,
  selectPreviewFile,
  useChangesPreview,
} from "./changesPreview";
import { KIND_COLOR, KIND_LABEL, effectiveKind, fileCount, rootOf, stripSlash } from "./model";
import { call, commands } from "@/platform/ipc";
import type { FileStatus } from "@/bindings";
import { OperationBanner } from "./operations";
import { UnavailableReposBanner } from "./UnavailableReposBanner";
import { StatusErrorBanner } from "./StatusErrorBanner";
import { refreshChanges, runOp } from "./ops";
import { ShelfPanel } from "./shelf";
import { tabItems, useStashTabCounts } from "./contentTabs";
import {
  annotateLabel,
  existsOnDisk,
  localChangesMayBeAside,
  refreshNow,
  repoOf,
  useAnyGit,
  usePerforce,
  useVcs,
  vcsKindOf,
} from "./store";
import { svnIgnoreSubmenuItems } from "./svnWcOps";
import { useCommitTargetsGit } from "./commitSelection";
import { RepoColor } from "./RepoColor";
import { StashesPanel } from "./StashesPanel";
import { saveVcsSetting } from "./settingsUi";
import { TOGGLE_IGNORED_FILES, useIgnoredFiles } from "./ignoredFiles";
import { commitLegend, type LegendChunk } from "./commitLegend";
import toolbarStyles from "@/ui/Toolbar.module.css";
import styles from "./CommitView.module.css";

const EMPTY_ATTACHED: AttachedProject[] = [];

/** Shown text of a node: group names are translated, except the names of user change lists. */
function nodeText(n: ChangeNode): string {
  if (n.group === "amend" && n.historicalFileCount !== undefined) return n.label;
  return n.type === "group" && (!n.changelist || n.label === DEFAULT_LIST_NAME) ? tx(n.label) : n.label;
}

/** "Commit" / "Shelf" / "Stash" content tabs; they stand in for the tool window title. */
export function CommitTabs() {
  const available = useVcs((s) => s.available);
  const anyGit = useAnyGit();
  // Stash is Git's: without a Git repository the Shelf tab stands alone.
  const combine = useWorkflowSettings((s) => s.vcs.git.combineStashAndShelf) && anyGit;
  const tab = useCommit((s) => s.tab);
  const counts = useStashTabCounts(available);
  return (
    <Tabs
      variant="compact"
      className={styles.tabs}
      activeId={stashTabOf(tab, combine)}
      onSelect={(id) => useCommit.setState({ tab: id as CommitTab })}
      aria-label="Commit"
      items={tabItems([
        { id: "changes", label: "Commit" },
        ...(available ? stashTabs({ combine, tab, ...counts, noGit: !anyGit }) : []),
      ])}
    />
  );
}

export function CommitToolWindow() {
  const available = useVcs((s) => s.available);
  const anyGit = useAnyGit();
  const combine = useWorkflowSettings((s) => s.vcs.git.combineStashAndShelf) && anyGit;
  const tab = stashTabOf(
    useCommit((s) => s.tab),
    combine,
  );
  if (!available)
    return (
      <EmptyState icon="commit" title="Version control is not configured">
        <T>Open a Git repository to commit changes.</T>
      </EmptyState>
    );
  return <div className={styles.root}>{tab === "changes" ? <ChangesPanel /> : <StashContent tab={tab} />}</div>;
}

/** The Shelf, Stash or combined "Stashes and Shelves" tab. */
export function StashContent({ tab, toolWindow = "commit" }: { tab: CommitTab; toolWindow?: "commit" | "git" }) {
  const anyGit = useAnyGit();
  const combine = useWorkflowSettings((s) => s.vcs.git.combineStashAndShelf) && anyGit;
  const anchor = useToolWindowPanelAnchor(toolWindow, toolWindow === "git" ? "bottom" : "left");
  const orientation = anchor === "bottom" ? "horizontal" : "vertical";
  if (combine)
    return (
      <SplitGroup orientation="vertical" className={styles.split} storageKey="openidea.vcs.stashShelfSplit">
        <SplitPanel id="stashes" defaultSize="50%" minSize="80px">
          <StashesPanel orientation={orientation} />
        </SplitPanel>
        <SplitHandle />
        <SplitPanel id="shelf" defaultSize="50%" minSize="80px">
          <ShelfPanel />
        </SplitPanel>
      </SplitGroup>
    );
  return tab === "shelf" ? <ShelfPanel /> : <StashesPanel orientation={orientation} />;
}

// ---------------------------------------------------------------------------

const bottomLeft = (el: HTMLElement) => {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.bottom + 2 };
};

/**
 * Activates a change (Enter, double-click, Show Diff); F7 continues through the other
 * files of its group, in tree order (Enter and double-click: of the whole tree, on into the
 * unversioned files, as IDEA's Commit diff preview). Enter and double-click follow IDEA's Show on
 * Double-Click (opensDiffOnActivate): the source file, or the diff where the commit
 * interface puts it (openVcsDiff: a preview editor tab, or under the modal interface the
 * front diff window, behind the modal Commit dialog, #1863). `forceDiff` is Show Diff and
 * the Commit dialog's own activation, which always show the diff in front.
 */
function openNode(n: ChangeNode, roots: readonly ChangeNode[], forceDiff = false) {
  if (n.type !== "file" || !n.path) return;
  if (n.group === "ignored" || (!forceDiff && !n.historicalDiff && !opensDiffOnActivate())) {
    jumpToChangeSource(n);
    return;
  }
  void openVcsDiff((forceDiff || n.historicalDiff ? changeNodeDiffData : changeTreeDiffData)(roots, n), {
    preview: true,
  });
}

const ignoredDirectory = (node: ChangeNode) =>
  node.group === "ignored" && node.type === "file" && node.files[0]?.relPath.endsWith("/");

function ignoredFileCount(files: readonly FileStatus[]): string {
  const folders = files.filter((file) => file.relPath.endsWith("/")).length;
  const count = files.length - folders;
  const entries = count ? [fileCount(count)] : [];
  if (folders) entries.push(folders === 1 ? tx`${folders} folder` : tx`${folders} folders`);
  return entries.join(" · ");
}

/**
 * Staged Changes rows open their staged version only with the staging area on. View Options ›
 * Group By Staging State lists them without it, and there they open the working file.
 */
const opensStagedVersion = (node: ChangeNode) => node.group === "staged" && stagingAreaOn();

function jumpToChangeSource(node: ChangeNode) {
  if (!node.path || node.kind === "deleted") return;
  if (ignoredDirectory(node)) void executeAction("project.revealInFinder", node.path);
  else if (node.files[0]?.dir) return;
  else if (opensStagedVersion(node)) void executeAction("vcs.showStagedVersion", node.path);
  else if (node.files[0] && !onDisk(node.files[0])) return;
  else void editorService().openFile(node.path, { focus: true });
}

interface JumpTarget {
  path: string;
  staged: boolean;
}

/** On-disk source files under `nodes` (files, folders, repositories, or groups), deduplicated in tree order. */
export function jumpTargetsFor(nodes: readonly ChangeNode[]): JumpTarget[] {
  const seen = new Set<string>();
  const out: JumpTarget[] = [];
  const push = (path: string, staged: boolean) => {
    const key = `${staged ? "s" : "w"}:${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path, staged });
  };
  for (const node of nodes) {
    if (node.group === "ignored") continue;
    const staged = opensStagedVersion(node);
    if (node.type === "file") {
      const path = staged && node.kind !== "deleted" && !node.files[0]?.dir ? node.path : onDiskFilePath(node);
      if (path) push(path, staged);
    } else {
      for (const file of node.files) {
        if (onDisk(file) && !file.dir && !file.path.endsWith("/")) push(file.path, staged);
      }
    }
  }
  return out;
}

async function jumpToChangeSources(nodes: readonly ChangeNode[]) {
  const ignored = nodes.filter((n) => n.group === "ignored" && n.type === "file");
  for (const n of ignored) jumpToChangeSource(n);
  const targets = jumpTargetsFor(nodes);
  for (const [i, target] of targets.entries()) {
    if (target.staged) {
      // oxlint-disable-next-line no-await-in-loop -- open tabs in tree order
      await executeAction("vcs.showStagedVersion", target.path);
    } else {
      // oxlint-disable-next-line no-await-in-loop -- tabs open in tree order and only the last file takes focus
      await editorService().openFile(target.path, { focus: i === targets.length - 1 });
    }
  }
}

/** The setting behind Show on Double-Click (`None` follows the commit interface). */
export const DOUBLE_CLICK_KEY = "vcs.commit.doubleClickOpensDiff";

/**
 * IDEA's Show on Double-Click: the change lists' View Options items. An unset value
 * (Follow the Interface) is written as `null`, which removes the key from the settings.
 */
export function doubleClickMenu(value: boolean | null | undefined): MenuItem[] {
  const on = value ?? null;
  const set = (v: boolean | null) => () => void saveVcsSetting(DOUBLE_CLICK_KEY, v);
  return [
    { kind: "separator" },
    {
      label: tx("Show on Double-Click"),
      submenu: [
        { label: tx("Follow the Interface"), checked: on === null, run: set(null) },
        { kind: "separator" },
        { label: tx("Diff"), checked: on === true, run: set(true) },
        { label: tx("Source"), checked: on === false, run: set(false) },
      ],
    },
  ];
}

/** Items other features add (e.g. Deployment) for the files still in the working tree. */
function contributedItems(files: readonly FileStatus[]): MenuItem[] {
  const items = menuGroupItems("changes", { paths: files.filter(onDisk).map((f) => stripSlash(f.path)) });
  return items.length ? [{ kind: "separator" }, ...items] : [];
}

/** Context menu of a change list's header: the list's own actions, then the bulk ones on its files. */
export function listMenu(id: string, active: boolean, files: readonly FileStatus[]): MenuItem[] {
  const paths = files.map((f) => stripSlash(f.path));
  const unstage = unstagingPaths(files.filter((f) => f.staged));
  const count = paths.length;
  return [
    ...(count ? [{ kind: "action" as const, action: "vcs.changelist.commit", arg: id, label: "Commit…" }] : []),
    { kind: "separator" },
    { kind: "action", action: "vcs.changelist.new" },
    { kind: "action", action: "vcs.changelist.edit", arg: id },
    ...(active
      ? []
      : [
          { kind: "action" as const, action: "vcs.changelist.setActive", arg: id },
          { kind: "action" as const, action: "vcs.changelist.delete", arg: id },
        ]),
    { kind: "separator" },
    // The whole list's files, as IDEA offers on a change list's header and as file
    // and directory nodes below it already offer (issue #473).
    { kind: "action", action: "vcs.rollback", arg: paths, label: "Rollback…", disabled: !count },
    {
      label: "Stage",
      icon: "plus",
      disabled: !files.some((f) => f.unstaged),
      run: () => void runOp(tx`Stage ${count} files`, () => call(commands.vcsStage(paths))),
    },
    {
      label: "Unstage",
      icon: "minus",
      disabled: !unstage.length,
      run: () => void runOp(tx`Unstage ${count} files`, () => call(commands.vcsUnstage(unstage))),
    },
    { kind: "separator" },
    ...(count
      ? [
          { kind: "action" as const, action: "vcs.shelve", arg: paths },
          { kind: "action" as const, action: "vcs.createPatch", arg: paths },
        ]
      : []),
    { kind: "separator" },
    { label: vcsMenuLabel(paths), submenu: gitMenuItems({ paths, file: count === 1 }) },
    ...contributedItems(files),
  ];
}

/** Paths Delete… applies to: only when every selected file is unversioned (versioned ones are rolled back). */
/** The selected files that still exist in the working tree (Delete… removes them from disk). */
/** Whether the change leaves the file in the working tree. */
const onDisk = existsOnDisk;

/** The working-tree path of a file row that still exists on disk. */
function onDiskFilePath(node: ChangeNode): string | null {
  if (node.type !== "file" || ignoredDirectory(node) || node.files[0]?.dir || !node.path || node.kind === "deleted")
    return null;
  if (node.files[0] && !onDisk(node.files[0])) return null;
  return node.path;
}

function ChangeFileIcon({ path }: { path: string }) {
  const { icon } = useFilePresentation(path);
  return <Icon name={icon} size={16} className={styles.icon} />;
}

export function deletableFiles(nodes: ChangeNode[]): string[] {
  const files = filesOf(nodes);
  return files.length && files.every(onDisk) ? files.map((f) => f.path) : [];
}

/**
 * Copies the selected files' absolute paths (`absolute`) or just their names
 * (`name`) to the clipboard, one per line: Ctrl+C / Ctrl+Shift+C of the changes
 * tree and the context menu's Copy items (#1877).
 */
export function copyChangePaths(nodes: ChangeNode[], kind: "absolute" | "name") {
  const text = filesOf(nodes)
    .map((f) => (kind === "name" ? basename(f.path) : f.path))
    .join("\n");
  if (text) void writeClipboardText(text);
}

/** Not committed yet, so without a history. */
const isNew = (file: FileStatus) => ["untracked", "added"].includes(effectiveKind(file) ?? "");

export function nodeMenu(
  nodes: ChangeNode[],
  repos: readonly string[],
  opts?: { roots?: readonly ChangeNode[] },
): MenuItem[] {
  // Rows of a root without an index (under Changes) have the menu of the checkbox tree.
  const staging = stagingAreaOn() && !nodes.some((n) => n.group === "changes");
  const files = filesOf(nodes);
  const deletable = deletableFiles(nodes);
  const paths = files.map((f) => f.path);
  const patchSelection = staging ? { staging: stagingPatchEntries(nodes) } : paths;
  const canExportPatch = !("staging" in patchSelection) || patchSelection.staging.length > 0;
  const first = nodes.find((n) => n.type === "file");
  const singleFile = paths.length === 1 && !!first && !first.files[0]?.dir;
  if (nodes[0]?.group === "amend") {
    const file = first ?? changeFileNodes(nodes)[0];
    if (!file) return [];
    const data = opts?.roots ? changeNodeDiffData(opts.roots, file) : changeNodeDiff(file);
    return [
      { label: "Show Diff", icon: "diff", shortcut: shortcutLabel("vcs.showDiff"), run: () => openVcsDiff(data) },
      { kind: "action", action: "vcs.showDiffInNewWindow", arg: data },
    ];
  }
  // The menu holds the focus, so the diff actions could not read the selected folders themselves.
  const roots = opts?.roots;
  const below = first || !roots ? [] : changeFileNodes(selectedChangeNodes(roots, new Set(nodes.map((n) => n.key))));
  const folderDiff = roots && below.length ? targetsDiffData(roots, below) : undefined;
  const associatedPaths = [
    ...new Set(
      nodes
        .map(onDiskFilePath)
        .filter((path) => path !== null)
        .map(stripSlash),
    ),
  ];
  const openInAssociatedApp: MenuItem | null = canOpenWithSystemApp()
    ? {
        kind: "action",
        action: "project.openWithAssociatedApp",
        arg: associatedPaths,
        disabled: !associatedPaths.length,
      }
    : null;
  if (nodes.some((node) => node.group === "ignored")) {
    const items: MenuItem[] = [];
    if (first?.path) {
      if (ignoredDirectory(first)) {
        items.push({ kind: "action", action: "project.revealInFinder", arg: first.path });
      } else {
        items.push({ label: "Jump to Source", icon: "edit-source", run: () => jumpToChangeSource(first) });
      }
    }
    if (openInAssociatedApp && associatedPaths.length) items.push(openInAssociatedApp);
    if (deletable.length) {
      items.push({ label: "Delete…", icon: "trash", run: () => void deleteFiles(deletable) });
    }
    items.push(
      { label: "Copy Path", icon: "copy", run: () => copyChangePaths(nodes, "absolute") },
      { label: "Copy File Name", icon: "copy", run: () => copyChangePaths(nodes, "name") },
    );
    return items;
  }
  const untracked = files.filter((f) => f.unstaged === "untracked");
  const toIgnore = ignoreTargets(nodes, repos);
  const svnToIgnore = toIgnore.filter((p) => vcsKindOf(repoOf(p)) === "subversion");
  const gitToIgnore = toIgnore.filter((p) => vcsKindOf(repoOf(p)) !== "subversion");
  const conflicted = files.filter((f) => f.unstaged === "conflicted");
  const unstagedRollback = staging ? unstagedSelection(nodes) : unstagedOnlySelection(nodes);
  const rollsBackUnstaged = staging || unstagedRollback.length > 0;
  const rollbackPaths = rollsBackUnstaged ? unstagedRollback.map((file) => file.path) : paths;
  const rollbackAction = rollsBackUnstaged ? ROLLBACK_UNSTAGED : "vcs.rollback";
  const stageFiles = (
    staging ? filesOf(nodes.filter((node) => node.group === "unstaged" || node.group === "unversioned")) : files
  ).filter((file) => file.unstaged);
  const unstageFiles = (staging ? filesOf(nodes.filter((node) => node.group === "staged")) : files).filter(
    (file) => file.staged,
  );
  const rollback: MenuItem[] = rollbackPaths.length
    ? [
        {
          kind: "action",
          action: rollbackAction,
          arg: rollbackPaths,
          label: "Rollback…",
        },
      ]
    : [];
  const stash: MenuItem = { kind: "action", action: "vcs.stashSelected", arg: paths, disabled: !paths.length };
  const stageActions: MenuItem[] = [
    {
      label: "Stage",
      icon: "plus",
      // Under Staged Changes, a partially staged file only offers Unstage.
      disabled: !stageFiles.length || nodes.every((n) => n.group === "staged"),
      run: () =>
        void runOp(tx`Stage ${stageFiles.length} files`, () =>
          call(commands.vcsStage(stageFiles.map((file) => file.path))),
        ),
    },
    ...(staging && untracked.length
      ? [{ kind: "action" as const, action: STAGE_WITHOUT_CONTENT, arg: untracked.map((file) => file.path) }]
      : []),
    {
      label: "Unstage",
      icon: "minus",
      disabled: !unstageFiles.length || nodes.every((n) => n.group === "unstaged" || n.group === "unversioned"),
      run: () =>
        void runOp(tx`Unstage ${unstageFiles.length} files`, () =>
          call(commands.vcsUnstage(unstagingPaths(unstageFiles))),
        ),
    },
  ];
  const fileActions: MenuItem[] = [
    ...(untracked.length
      ? [{ kind: "action" as const, action: "vcs.addToVcs", arg: untracked.map((f) => f.path) }]
      : []),
    ...(deletable.length
      ? [
          {
            label: "Delete…",
            icon: "trash",
            // The project.delete binding; on macOS ⌫ (its delete key) when the keymap binds it.
            shortcut: deleteShortcut(),
            run: () => void deleteFiles(deletable),
          },
        ]
      : []),
    ...(gitToIgnore.length
      ? [
          {
            label: "Add to .gitignore",
            submenu: [
              { kind: "action" as const, action: "vcs.ignoreShared", arg: gitToIgnore, label: ".gitignore" },
              { kind: "action" as const, action: "vcs.ignoreLocal", arg: gitToIgnore, label: ".git/info/exclude" },
            ],
          },
        ]
      : []),
    ...(svnToIgnore.length
      ? [
          {
            label: "Ignore in Subversion (svn:ignore)",
            submenu: svnIgnoreSubmenuItems(svnToIgnore),
          },
        ]
      : []),
  ];
  // Group By Staging State hides the lists, but its files still belong to one (#6422).
  const inChangelist = !staging && nodes.some((n) => n.changelist || n.group === "staged" || n.group === "unstaged");
  // The staging menu operates on the index. A change list can commit or move individual files.
  const primary: MenuItem[] = staging
    ? [...stageActions, stash, ...rollback, ...fileActions]
    : [
        {
          label: "Commit File…",
          icon: "commit",
          disabled: !files.some((f) => groupOf(f) === "changes"),
          run: () => commitFiles(paths),
        },
        ...rollback,
        // Group By Staging State hides the lists, but its files still belong to one, as in IDEA (#6422).
        ...(inChangelist
          ? [
              {
                kind: "action" as const,
                action: "vcs.changelist.move",
                arg: paths,
                label: "Move to Another Changelist…",
              },
            ]
          : []),
      ];
  return [
    ...(canRevertResolved(paths) ? [{ kind: "action" as const, action: "vcs.revertResolved", arg: paths }] : []),
    ...(conflicted.length
      ? [
          { kind: "action" as const, action: "vcs.resolveConflicts", label: "Resolve Conflicts…" },
          {
            label: "Accept Theirs",
            run: () =>
              void acceptConflictSide(
                conflicted.map((file) => file.path),
                "theirs",
              ),
          },
          {
            label: "Accept Yours",
            run: () =>
              void acceptConflictSide(
                conflicted.map((file) => file.path),
                "ours",
              ),
          },
          { kind: "separator" as const },
        ]
      : []),
    ...primary,
    { kind: "separator" },
    // The node itself, like double-click: under Staged or Unstaged its side of the index.
    opts?.roots && (first || folderDiff)
      ? {
          label: "Show Diff",
          icon: "diff",
          shortcut: shortcutLabel("vcs.showDiff"),
          // An explicit Show Diff always opens the diff, whatever Show on Double-Click says.
          run: () => (first ? openNode(first, opts.roots!, true) : void openVcsDiff(folderDiff!, { preview: true })),
        }
      : { kind: "action", action: "vcs.showDiff", arg: first?.path },
    {
      kind: "action",
      action: "vcs.showDiffInNewWindow",
      arg: first?.path ? (opts?.roots ? changeNodeDiffData(opts.roots, first) : changeNodeDiff(first)) : folderDiff,
      disabled: !first?.path && !folderDiff,
    },
    ...(staging && files.some((file) => file.unstaged !== "ignored" && file.staged !== "ignored")
      ? [{ kind: "action" as const, action: SHOW_THREE_SIDE_DIFF, arg: paths }]
      : []),
    {
      label: "Jump to Source",
      icon: "edit-source",
      shortcut: "F4",
      disabled: jumpTargetsFor(nodes).length === 0,
      run: () => void jumpToChangeSources(nodes),
    },
    ...(openInAssociatedApp ? [openInAssociatedApp] : []),
    { label: "Copy Path", icon: "copy", run: () => copyChangePaths(nodes, "absolute") },
    { label: "Copy File Name", icon: "copy", run: () => copyChangePaths(nodes, "name") },
    ...(staging ? [] : [{ kind: "separator" as const }, ...fileActions, ...stageActions]),
    { kind: "separator" },
    ...(inChangelist ? [{ kind: "action" as const, action: "vcs.changelist.new" }] : []),
    ...(canExportPatch ? [{ kind: "action" as const, action: "vcs.createPatch", arg: patchSelection }] : []),
    ...(canExportPatch ? [{ kind: "action" as const, action: "vcs.copyPatch", arg: patchSelection }] : []),
    { kind: "action", action: "vcs.shelve", arg: paths },
    ...(staging ? [] : [stash]),
    { kind: "separator" },
    {
      kind: "action",
      action: "vcs.showHistory",
      arg: paths.map(stripSlash),
      disabled: !first?.path && files.every(isNew),
    },
    { kind: "action", action: "vcs.localHistory", arg: first?.path },
    { kind: "action", action: "vcs.annotate", arg: first?.path, label: annotateLabel(first?.path) },
    { kind: "separator" },
    { label: vcsMenuLabel(paths), submenu: gitMenuItems({ paths, file: singleFile }) },
    ...contributedItems(files),
  ];
}

/**
 * The staging operation of a node of the staging area's tree: Unstage under Staged, Stage
 * under Unstaged and Unversioned Files, applied to every file below the node.
 */
export function stageOperation(n: ChangeNode): { label: string; icon: "plus" | "minus"; paths: string[] } | null {
  const paths = n.files.map((f) => stripSlash(f.path));
  if (!paths.length) return null;
  if (n.group === "staged") return { label: "Unstage", icon: "minus", paths: unstagingPaths(n.files) };
  if (n.group === "unstaged" || n.group === "unversioned") return { label: "Stage", icon: "plus", paths };
  return null;
}

function StageButton({ node, leadSelected }: { node: ChangeNode; leadSelected: boolean }) {
  const op = stageOperation(node);
  const externalRoots = useVcs((s) => s.externalRoots);
  // An external repository (an agent task's worktree) is read-only here: no staging from the project window.
  const external = node.files.some((f) => rootOf(f.path, [...externalRoots]) !== null);
  if (!op) return null;
  const { label, icon, paths } = op;
  const count = node.files.length;
  return (
    <IconButton
      icon={icon}
      title={label}
      size="small"
      disabled={external}
      className={clsx(styles.stageButton, leadSelected && styles.stageButtonLead)}
      data-row-action=""
      data-tooltip-delay="full"
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        void runOp(icon === "plus" ? tx`Stage ${count} files` : tx`Unstage ${count} files`, () =>
          call(icon === "plus" ? commands.vcsStage(paths) : commands.vcsUnstage(paths)),
        ).then(() => refreshNow());
      }}
    />
  );
}

function CheckMark({
  checked,
  indeterminate,
  label,
  onToggle,
}: {
  checked: boolean;
  indeterminate: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <span
      role="checkbox"
      aria-checked={indeterminate ? "mixed" : checked}
      aria-label={label}
      className={clsx(styles.check, (checked || indeterminate) && styles.checkOn)}
      onMouseDown={(e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        onToggle();
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {indeterminate ? <Icon name="minus" size={10} /> : checked ? <Icon name="check" size={10} /> : null}
    </span>
  );
}

/** Inclusion state of every change (user overrides over the change list defaults). */
function useCommitChecks() {
  const status = useVcs((s) => s.status);
  const root = useVcs((s) => s.root) ?? "";
  const userChecks = useCommit((s) => s.checks);
  const dialogList = useCommit((s) => s.dialogList);
  const lists = useChangelists((s) => s.state);
  const staging = useStagingArea();
  const allowCommitAll = useWorkflowSettings((s) => s.vcs.commit.commitAllWhenNothingStaged);
  // Which roots have an index decides how their files are included.
  const includeByDefault = useWorkflowSettings((s) => s.vcs.commit.includeChangesByDefault);
  const kinds = useVcs((s) => s.kinds);
  return useMemo(
    () =>
      dialogList
        ? dialogListChecks(status, root, lists, userChecks, dialogList)
        : inclusionChecks(status, root, lists, userChecks, staging, allowCommitAll, includeByDefault),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- inclusionChecks reads the kinds from the store
    [status, root, lists, userChecks, staging, allowCommitAll, includeByDefault, kinds, dialogList],
  );
}

/** Number of changes the commit would include. */
export function useIncludedCount(): number {
  return useIncludedFiles().length;
}

/** The changes the commit would include. */
export function useIncludedFiles(): readonly FileStatus[] {
  const status = useVcs((s) => s.status);
  const roots = useVcs((s) => s.roots);
  const scope = useStagedRepositoryScope();
  const excluded = useCommit((s) => s.excludedStagedRepos);
  const checks = useCommitChecks();
  const includeByDefault = useWorkflowSettings((s) => s.vcs.commit.includeChangesByDefault);
  return useMemo(
    () => planCommit(statusForCommit(status, roots, scope, excluded), checks, includeByDefault).included,
    [status, roots, scope, excluded, checks, includeByDefault],
  );
}

/**
 * The embedded preview of `tree`'s selected working file. Past its last (first) difference
 * F7 (Shift+F7) goes on to the tree's next (previous) file and selects it there.
 */
function usePreviewDiff(tree: PreviewTree, path: string | null | undefined) {
  const files = useChangesPreview((s) => s.files[tree]);
  const status = useVcs((s) => s.status);
  const [moved, setMoved] = useState<DiffData | null>(null);
  const data = useMemo(() => {
    if (!path) return null;
    // A commit can leave the shared selection pointing at a file with no remaining changes.
    if (tree === "commit" && !status.some((file) => file.path === path)) return null;
    return previewDiffData(path, files, moved, status);
  }, [tree, path, files, moved, status]);
  const onNeighbour = useCallback(
    (next: DiffData) => {
      setMoved(next);
      selectPreviewFile(tree, next.path);
    },
    [tree],
  );
  return { data, onNeighbour };
}

/**
 * The Commit tool window's Commit tab: changes with inclusion checkboxes above the
 * message, with an optional embedded preview of the selected file's diff beside them
 * (issue #1599).
 */
function ChangesPanel() {
  const commit = useCommitRunner(useIncludedCount());
  // After Fixup… / Squash Into…, the second button is Commit and Rebase.
  const fixup = useCommit((s) => !!pendingFixup(s.message, s.fixupTarget));
  const runner = { ...commit, canPush: commit.canPush && !fixup };
  const preview = useCommit((s) => s.commitDiffPreview);
  const path = useCommit((s) => (s.selection.length === 1 ? s.selection[0] : null));
  const selectionKey = useCommit((s) => (s.selectionKeys.length === 1 ? s.selectionKeys[0] : null));
  const amend = useCommit((s) => (s.amend ? s.amendPreview : null));
  const groupByDir = useCommit((s) => s.groupByDir);
  const repos = useVcs((s) => s.roots);
  const headId = useVcs((s) => amend && s.heads[amend.root]?.headCommit);
  const amended = useMemo(() => amendPreviewNode(amend, groupByDir, repos, headId), [amend, groupByDir, repos, headId]);
  const historical =
    amended && selectionKey?.startsWith("amend:")
      ? changeFileNodes([amended]).find((node) => node.key === selectionKey)?.historicalDiff
      : undefined;
  const working = usePreviewDiff("commit", historical ? null : path);
  const data = historical ?? working.data;
  const hasChanges = useVcs((s) => s.status.length > 0) || !!amended?.historicalFileCount;
  return (
    <SplitGroup
      orientation="horizontal"
      className={styles.split}
      storageKey={preview ? "openidea.vcs.commitPreviewSplit" : undefined}
    >
      <SplitPanel id="commit" defaultSize="62%" minSize="20%" className={styles.commitPane}>
        <SplitGroup orientation="vertical" className={styles.commitSplit} storageKey="openidea.vcs.commitMessageSplit">
          <SplitPanel id="changes" defaultSize="62%" minSize="120px" className={styles.changesPanel}>
            <ChangesTree mode="commit" amended={amended} runner={runner} />
          </SplitPanel>
          <SplitHandle />
          <SplitPanel id="message" defaultSize="38%" minSize="120px">
            <CommitPanel runner={runner} />
          </SplitPanel>
        </SplitGroup>
      </SplitPanel>
      {preview && (
        <>
          <SplitHandle />
          <SplitPanel id="preview" defaultSize="38%" minSize="120px">
            {data ? (
              <DiffEditor input={diffInput(data)} onNeighbour={historical ? undefined : working.onNeighbour} />
            ) : (
              <EmptyState>
                <T>{hasChanges ? "Select a file to preview its changes" : "No changes to preview"}</T>
              </EmptyState>
            )}
          </SplitPanel>
        </>
      )}
    </SplitGroup>
  );
}

/**
 * The Commit dialog's diff of the selected file, below the changes and the message; `left` is a
 * selection made before another changelist was chosen.
 */
export function DialogDiffPreview({ left }: { left: readonly string[] | null }) {
  const picked = useCommit((s) => (s.selection !== left && s.selection.length === 1 ? s.selection[0] : null));
  const list = useCommit((s) => s.dialogList);
  const lists = useChangelists((s) => s.state);
  const file = useVcs((s) => s.status.find((f) => f.path === picked));
  const root = useVcs((s) => s.root) ?? "";
  // Local Changes may have selected a file of another changelist before the dialog opened.
  const path = file && list && !inDialogList(file, root, lists, list) ? null : picked;
  const preview = usePreviewDiff("dialog", path);
  return preview.data ? (
    <DiffEditor input={diffInput(preview.data)} onNeighbour={preview.onNeighbour} />
  ) : (
    <EmptyState>
      <T>Select a file to preview its changes</T>
    </EmptyState>
  );
}

/**
 * The Git window's Local Changes tab: a diff preview beside the tree when
 * bottom-docked, below it when side-docked (off via View Options › Show Diff Preview).
 */
export function LocalChangesView() {
  const preview = useCommit((s) => s.diffPreview);
  const path = useCommit((s) => (s.selection.length === 1 ? s.selection[0] : null));
  const working = usePreviewDiff("local", path);
  const anchor = useToolWindowPanelAnchor("git", "bottom");
  return (
    <SplitGroup
      orientation={anchor === "bottom" ? "horizontal" : "vertical"}
      className={styles.split}
      storageKey={
        preview ? `openidea.vcs.localChangesSplit.${anchor === "bottom" ? "horizontal" : "vertical"}` : undefined
      }
    >
      <SplitPanel id="changes" defaultSize="50%" minSize="20%" className={styles.changesPanel}>
        <ChangesTree mode="local" />
      </SplitPanel>
      {preview && (
        <>
          <SplitHandle />
          <SplitPanel id="preview" defaultSize="50%" minSize="120px">
            {working.data ? (
              <DiffEditor input={diffInput(working.data)} onNeighbour={working.onNeighbour} />
            ) : (
              <EmptyState>
                <T>Select a file to preview its changes</T>
              </EmptyState>
            )}
          </SplitPanel>
        </>
      )}
    </SplitGroup>
  );
}

/**
 * The change tree with its toolbar. `commit`: the Commit tool window's (inclusion
 * checkboxes); `local`: the Git tool window's Local Changes tab of the modal commit
 * interface (no checkboxes, a Commit… button); `dialog`: the Commit dialog's.
 */
export function ChangesTree(props: ChangesTreeProps) {
  const root = useProject((s) => s.project?.root ?? null);
  const target = useRemote((s) => s.session?.target ?? null);
  const storageKey = changeTreeKey(root, props.mode, target);
  return <ChangesTreeContent key={storageKey ?? props.mode} {...props} storageKey={storageKey} />;
}

/** Source tree nodes of an in-flight `CHANGES_DRAG` without altering the cross-feature `DragData` shape. */
const changeDragSources = new WeakMap<DragData, readonly ChangeNode[]>();

interface ChangesTreeProps {
  mode: "commit" | "local" | "dialog";
  amended?: ChangeNode | null;
  runner?: CommitRunner;
}

function ChangesTreeContent({ mode, amended, runner, storageKey }: ChangesTreeProps & { storageKey: string | null }) {
  useFileIconRevision();
  const status = useVcs((s) => s.status);
  const statusLoaded = useVcs((s) => s.statusLoaded);
  const root = useVcs((s) => s.root) ?? "";
  const groupByDir = useCommit((s) => s.groupByDir);
  // With the staging area the Commit tool window shows the index: Staged / Unstaged, no lists or checkboxes.
  const staging = useStagingArea() && mode === "commit";
  const stageScope = useStagedRepositoryScope();
  const excludedStagedRepos = useCommit((s) => s.excludedStagedRepos);
  const showIgnored = useCommit((s) => showsIgnoredFiles(root, s.ignoredVisibility));
  const ignored = useIgnoredFiles(root, staging && showIgnored);
  const groupByStaging = useCommit((s) => s.groupByStaging) || staging;
  const groupByRepo = useCommit((s) => s.groupByRepo);
  const groupByModule = useCommit((s) => s.groupByModule);
  const showUnversionedSeparately = useCommit((s) => showsUnversionedSeparately(s, staging));
  const diffPreview = useCommit((s) => s.diffPreview);
  const commitDiffPreview = useCommit((s) => (mode === "dialog" ? s.dialogDiffPreview : s.commitDiffPreview));
  const doubleClickOpensDiff = useWorkflowSettings((s) => s.vcs.commit.doubleClickOpensDiff);
  const changelists = useChangelists((s) => s.state);
  // The Commit Changes dialog shows the changelist chosen above it, and the unversioned files.
  const dialogList = useCommit((s) => (mode === "dialog" ? s.dialogList : null));
  const chosen = dialogList ? changelists.lists.find((l) => l.id === dialogList) : undefined;
  const lists = useMemo(
    () => (staging ? undefined : chosen ? { ...changelists, lists: [chosen], active: chosen.id } : changelists),
    [staging, chosen, changelists],
  );
  const shown = useMemo(
    () => (chosen ? status.filter((f) => inDialogList(f, root, changelists, chosen.id)) : status),
    [chosen, status, root, changelists],
  );
  const checks = useCommitChecks();
  const includeByDefault = useWorkflowSettings((s) => s.vcs.commit.includeChangesByDefault);
  const checkboxes = mode !== "local" && !staging;
  // With the staging area, files of a root without an index keep their checkboxes (Changes).
  const checkable = (n: ChangeNode) =>
    mode !== "local" && n.group !== "amend" && (checkboxes || (staging && n.group === "changes"));
  const kinds = useVcs((s) => s.kinds);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(() => new Set(loadCollapsed(storageKey)));
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  // Another changelist chosen in the dialog starts without a selection: lists share group rows.
  const [selectedIn, setSelectedIn] = useState(dialogList);
  if (selectedIn !== dialogList) {
    setSelectedIn(dialogList);
    setSelected(new Set());
  }
  const phone = useFormFactor((s) => s.formFactor === "phone");
  // A clipped row breaks out on hover to show its whole content, so long-hover tooltips get in the way.
  const expandOnHover = !phone;
  const treeRef = useRef<TreeHandle>(null);
  const viewRef = useRef<HTMLButtonElement>(null);
  const dialogMode = mode === "dialog";

  const repos = useVcs((s) => s.roots);
  const unavailableRoots = useVcs((s) => s.unavailableRoots);
  const unread = useVcs((s) => s.statusError !== null);
  const heads = useVcs((s) => s.heads);
  const projectRoot = useProject((s) => s.project?.root ?? null);
  // The groups and folders the user collapsed survive a restart (#8478).
  useEffect(() => {
    saveCollapsed(storageKey, collapsed);
  }, [collapsed, storageKey]);
  const projectRoots = useEffectiveRoots();
  const changeModules = useChangeModules();
  const detectedRoots = useDetectedRoots();
  const attachedProjects = useProjectRoots((s) => (s.root === projectRoot ? s.attached : EMPTY_ATTACHED));
  const buildPresentation = useProjectPresentation();
  const externalRoots = useVcs((s) => s.externalRoots);
  const roots = useMemo(() => {
    const changes = buildChangeTree(
      shown,
      root,
      groupByDir,
      lists,
      repos,
      groupByStaging,
      heads,
      groupByRepo,
      showUnversionedSeparately,
      ignored?.files,
      changeModules,
      groupByModule,
      (path) => hasIndex(path, { roots: repos, kinds }),
      externalRoots,
    );
    return amended ? [amended, ...changes] : changes;
  }, [
    shown,
    root,
    groupByDir,
    lists,
    repos,
    groupByStaging,
    heads,
    groupByRepo,
    showUnversionedSeparately,
    ignored,
    changeModules,
    groupByModule,
    amended,
    kinds,
    externalRoots,
  ]);
  const [byKey, parents] = useMemo(() => {
    const m = new Map<string, ChangeNode>();
    const up = new Map<string, string>();
    const walk = (ns: ChangeNode[], parent?: string) =>
      ns.forEach((n) => {
        m.set(n.key, n);
        if (parent) up.set(n.key, parent);
        if (n.children) walk(n.children, n.key);
      });
    walk(roots);
    return [m, up] as const;
  }, [roots]);

  const [nodeToReveal, setNodeToReveal] = useState<{ key: string } | null>(null);
  const revealNode = useCallback(
    (node: ChangeNode) => {
      const ancestors = new Set<string>();
      for (let key = parents.get(node.key); key; key = parents.get(key)) ancestors.add(key);
      setCollapsed((current) => new Set([...current].filter((key) => !ancestors.has(key))));
      setNodeToReveal({ key: node.key });
    },
    [parents],
  );

  // The embedded diff preview walks this tree's files and asks it to select the one it moved to.
  const previewTree: PreviewTree = mode;
  const previewFiles = useMemo(
    () => [...new Set(changeFileNodes(roots).flatMap((n) => (n.historicalDiff || !n.path ? [] : [n.path])))],
    [roots],
  );
  useEffect(() => {
    publishPreviewFiles(previewTree, previewFiles);
  }, [previewTree, previewFiles]);
  useEffect(() => () => publishPreviewFiles(previewTree, undefined), [previewTree]);
  useEffect(() => {
    return useChangesPreview.subscribe(({ moved }, prev) => {
      if (!moved || moved === prev.moved || moved.tree !== previewTree) return;
      const node = [...byKey.values()].find((n) => n.type === "file" && n.path === moved.path && !n.historicalDiff);
      if (node) revealNode(node);
    });
  }, [previewTree, byKey, revealNode]);

  const followedDiff = useRef<string | null>(null);
  useEffect(() => {
    const editor = maybeEditorService();
    const followDiff = (input: EditorInput | null) => {
      if (input?.kind !== DIFF_KIND) {
        followedDiff.current = null;
        return;
      }
      if (input.key === followedDiff.current) return;
      const node = [...byKey.values()].find((node) => {
        if (node.type !== "file" || node.path !== input.path) return false;
        return diffInput(changeNodeDiff(node)).key === input.key;
      });
      if (node) {
        followedDiff.current = input.key;
        revealNode(node);
      } else {
        followedDiff.current = null;
      }
    };
    followDiff(editor?.activeInput?.() ?? null);
    return editor?.onActiveInputChange?.(followDiff);
  }, [byKey, revealNode]);

  // While the active tab shows one of this tree's diffs, a single selected file replaces it,
  // keeping focus in the tree (a click or arrow key walks the changes).
  const followSelection = (nodes: readonly ChangeNode[]) => {
    const node = nodes.length === 1 ? nodes[0] : undefined;
    if (mode === "dialog" || node?.type !== "file" || node.group === "ignored" || !node.path) return;
    const active = maybeEditorService()?.activeInput?.();
    if (active?.kind !== DIFF_KIND || active.key !== followedDiff.current) return;
    if (diffInput(changeNodeDiff(node)).key === active.key) return;
    void openDiff((node.historicalDiff ? changeNodeDiffData : changeTreeDiffData)(roots, node), {
      preview: true,
      focus: false,
    });
  };

  // Reveal only after the ancestors have expanded, without moving keyboard focus.
  useLayoutEffect(() => {
    if (nodeToReveal) treeRef.current?.reveal(nodeToReveal.key);
  }, [nodeToReveal]);

  const selectOpened = () => {
    const path = editorService().activePath();
    const node = path ? [...byKey.values()].find((node) => node.type === "file" && node.path === path) : undefined;
    if (node) revealNode(node);
  };
  const expanded = useMemo(() => {
    const s = new Set<string>();
    for (const k of byKey.keys()) if (!collapsed.has(k)) s.add(k);
    return s;
  }, [byKey, collapsed]);

  // An update, merge or rebase puts the local changes aside and restores them afterwards
  // (`localChangesMayBeAside`): a status read meanwhile lists none of them, so the overrides
  // wait for a status with no operation running, or the files would come back checked.
  useEffect(() => {
    // Until the first refresh, `status` is empty: pruning then would forget the selection
    // restored from the previous session.
    if (!statusLoaded || localChangesMayBeAside()) return;
    const live = new Set(status.map((f) => f.path));
    const cur = useCommit.getState().checks;
    if ([...cur.keys()].some((k) => !live.has(k))) {
      useCommit.setState({ checks: new Map([...cur].filter(([k]) => live.has(k))) });
    }
  }, [status, statusLoaded]);

  const toggle = useCallback((nodes: ChangeNode[]) => {
    const files = filesOf(nodes);
    const { status: st, root: r } = useVcs.getState();
    const { checks: own, dialogList: chosen } = useCommit.getState();
    const lists = useChangelists.getState().state;
    // The list chosen in the Commit dialog is included by default, active or not.
    // Only its own files are written: another list chosen next starts from its own defaults.
    const next = chosen ? new Map(own) : withListDefaults(st, r ?? "", lists, own);
    const cur = chosen ? dialogListChecks(st, r ?? "", lists, own, chosen) : new Map(next);
    const includeByDefault = workflowSettings().vcs.commit.includeChangesByDefault;
    const agg = aggregateCheck(files, cur, includeByDefault);
    const target = agg.on === files.length && !agg.indeterminate ? "none" : "all";
    for (const f of files)
      next.set(f.path, files.length === 1 ? toggledCheck(checkOf(f, cur, includeByDefault)) : target);
    useCommit.setState({ checks: next });
  }, []);

  const selectedNodes = useCallback(
    () => [...selected].map((k) => byKey.get(k)).filter((n): n is ChangeNode => !!n),
    [selected, byKey],
  );
  // The modal dialog's tree publishes its own selection, as the current tree shows it; the shared
  // store may hold the Git window's Local Changes selection instead. Unmounted = null.
  useLayoutEffect(() => {
    if (!dialogMode) return;
    const nodes = selectedNodes();
    setCommitDialogSelection({
      paths: filesOf(nodes.filter((n) => n.group !== "ignored")).map((f) => f.path),
      keys: nodes.map((n) => n.key),
      unstagedPaths: unstagedOnlySelection(nodes).map((f) => f.path),
    });
    return () => setCommitDialogSelection(null);
  }, [dialogMode, selectedNodes]);
  const stagedRepository = (node: ChangeNode) =>
    staging && node.group === "staged" && node.repository && stageScope?.has(node.repository) ? node.repository : null;
  const selectedForRollback = selectedNodes();
  const unstagedGroupSelection = !staging && unstagedOnlySelection(selectedForRollback).length > 0;
  const rollbackOf = staging || unstagedGroupSelection ? rollbackOfSelection(selectedForRollback) : null;
  // The button takes the focus, and with it the dialog tree's selection from the action.
  const rollbackPaths =
    rollbackOf?.paths ??
    (dialogMode && selectedForRollback.length ? filesOf(selectedForRollback).map((file) => file.path) : undefined);

  return (
    <div className={styles.changes}>
      <div
        className={clsx(
          styles.toolbar,
          styles.changesToolbar,
          mode !== "dialog" && toolbarStyles.toolWindowToolbarTight,
        )}
        role="toolbar"
        aria-label={tx("Changes")}
      >
        <div className={styles.changesTools}>
          <IconButton icon="refresh" title="Refresh" size="small" onClick={() => void refreshChanges()} />
          {staging && (
            <IconButton
              icon="plus"
              action={STAGE_ALL_TRACKED}
              disabled={!bulkStagePaths(status, false).length}
              size="small"
            />
          )}
          {mode === "local" && <IconButton icon="commit" action="vcs.commit" size="small" />}
          <IconButton
            icon="undo"
            action={rollbackOf?.action ?? "vcs.rollback"}
            actionArg={rollbackPaths}
            disabled={rollbackPaths?.length === 0}
            size="small"
          />
          {mode === "local" && <IconButton icon="changelist" action="vcs.changelist.new" size="small" />}
          {mode !== "dialog" && <IconButton icon="shelve" action="vcs.shelveSilently" size="small" />}
          {mode !== "dialog" && staging && (
            <IconButton
              icon="stash"
              action={STASH_SILENTLY}
              disabled={!stashableRoots(status, repos).length}
              size="small"
            />
          )}
          {mode !== "dialog" && <IconButton icon="git-pull" action="vcs.update" size="small" />}
          <IconButton
            ref={viewRef}
            icon="eye"
            title="View Options"
            size="small"
            aria-haspopup="menu"
            onClick={() =>
              viewRef.current &&
              showContextMenu(bottomLeft(viewRef.current), [
                { kind: "header", label: "Group By" },
                { label: "Directory", checked: groupByDir, run: () => setGroupByDir(!groupByDir) },
                // IDEA offers it once the project has several repositories.
                ...(repos.length > 1
                  ? [{ label: "Repository", checked: groupByRepo, run: () => setGroupByRepo(!groupByRepo) }]
                  : []),
                ...(changeModules.length > 0
                  ? [{ label: "Module", checked: groupByModule, run: () => setGroupByModule(!groupByModule) }]
                  : []),
                ...(staging
                  ? []
                  : [
                      {
                        label: "Staging State",
                        checked: groupByStaging,
                        run: () => setGroupByStaging(!groupByStaging),
                      },
                    ]),
                { kind: "separator" },
                {
                  label: "Show Unversioned Files Separately",
                  checked: showUnversionedSeparately,
                  run: () => setShowUnversionedSeparately(!showUnversionedSeparately, staging),
                },
                ...(staging ? [{ kind: "action" as const, action: TOGGLE_IGNORED_FILES, checked: showIgnored }] : []),
                ...(mode === "local"
                  ? [
                      { kind: "separator" } as const,
                      { label: "Show Diff Preview", checked: diffPreview, run: () => setDiffPreview(!diffPreview) },
                    ]
                  : []),
                // Not in the Commit dialog, whose files always open as source.
                ...(mode === "dialog" ? [] : doubleClickMenu(doubleClickOpensDiff)),
              ])
            }
          />
          {/* WebStorm's Preview Diff: an embedded diff of the selection beside the changes (#1599). */}
          {mode !== "local" && (
            <IconButton
              icon="editor-preview"
              title="Preview Diff"
              size="small"
              pressed={commitDiffPreview}
              onClick={() =>
                mode === "dialog" ? setDialogDiffPreview(!commitDiffPreview) : setCommitDiffPreview(!commitDiffPreview)
              }
            />
          )}
        </div>
        <div className={styles.changesTools}>
          {mode !== "dialog" && (
            <IconButton icon="locate" title="Select Opened File" size="small" onClick={selectOpened} />
          )}
          <IconButton icon="expand-all" title="Expand All" size="small" onClick={() => setCollapsed(new Set())} />
          <IconButton
            icon="collapse-all"
            title="Collapse All"
            size="small"
            onClick={() =>
              setCollapsed(new Set([...byKey.values()].filter((n) => n.type !== "file").map((n) => n.key)))
            }
          />
        </div>
      </div>
      {mode !== "dialog" && <OperationBanner />}
      {mode !== "dialog" && <UnavailableReposBanner />}
      <StatusErrorBanner />
      {ignored?.failed && (
        <span role="status" className={styles.empty}>
          <T>Could not load ignored files</T>
        </span>
      )}
      <div
        className={styles.treeWrap}
        data-changes-tree={mode}
        onKeyDownCapture={(e) => {
          if (!runner || e.key !== "Enter" || e.defaultPrevented || isImeKey(e.nativeEvent)) return;
          const stroke = strokeOf(e.nativeEvent);
          const push = stroke === normalizeBinding(hostBinding("Alt+Meta+Enter"));
          if (!push && stroke !== hostBinding("Meta+Enter")) return;
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat && (push ? runner.canPush : runner.canCommit)) void runner.run(push);
        }}
        onKeyDown={(e) => {
          if (e.defaultPrevented) return;
          if (e.key === " " && !e.metaKey && !e.ctrlKey && selectedNodes().some(checkable)) {
            const nodes = selectedNodes().filter(checkable);
            if (!nodes.length) return;
            e.preventDefault();
            e.stopPropagation();
            toggle(nodes);
          } else if (
            staging &&
            stageScope &&
            e.key === " " &&
            !e.metaKey &&
            !e.ctrlKey &&
            selected.size &&
            !(e.target instanceof HTMLInputElement)
          ) {
            const repos = selectedNodes()
              .map(stagedRepository)
              .filter((repo) => repo !== null);
            if (!repos.length) return;
            e.preventDefault();
            e.stopPropagation();
            void executeAction(TOGGLE_STAGED_REPOSITORIES, repos);
          } else {
            // IDEA: Ctrl+C copies the file names, Ctrl+Shift+C the absolute paths (#1877).
            const stroke = strokeOf(e.nativeEvent);
            const copy = stroke && normalizeBinding(macStroke(stroke));
            if (copy === "Meta+C" || copy === "Shift+Meta+C") {
              e.preventDefault();
              e.stopPropagation();
              copyChangePaths(selectedNodes(), copy === "Meta+C" ? "name" : "absolute");
              return;
            }
            // Deleting is keymap-driven (project.delete). The default Windows/Linux
            // binding is Delete only; macOS also binds Backspace (its delete key).
            // When speed search is active the Tree consumes Backspace first (bubble
            // reaches us only if the Tree left it unhandled, e.g. empty query).
            const deleteHit = isDeleteStroke(e.nativeEvent);
            if (deleteHit) {
              const nodes = selectedNodes();
              const group = nodes.find((x) => x.type === "group" && x.changelist);
              const deletable = group ? [] : deletableFiles(nodes);
              if (group?.changelist) {
                e.preventDefault();
                e.stopPropagation();
                void executeAction("vcs.changelist.delete", group.changelist);
              } else if (deletable.length) {
                e.preventDefault();
                e.stopPropagation();
                void deleteFiles(deletable);
              }
            }
          }
        }}
      >
        <Tree<ChangeNode>
          handleRef={treeRef}
          horizontalScroll={expandOnHover}
          flushRows
          expandOnHover={expandOnHover}
          rowActionSelector="[data-row-action]"
          roots={roots}
          getKey={(n) => n.key}
          getLabel={nodeText}
          getDirectory={(n) => (n.path && n.type !== "group" ? (n.type === "dir" ? n.path : dirname(n.path)) : null)}
          getChildren={(n) => n.children}
          rowClassName={(n) =>
            n.type !== "group" && n.path && isTestFile(n.path, projectRoots) ? styles.testFile : undefined
          }
          isExpandable={(n) => n.type !== "file" && (n.group !== "amend" || !!n.children?.length)}
          expanded={expanded}
          onExpandedChange={(_next, node, open) =>
            setCollapsed((c) => {
              const s = new Set(c);
              if (open) s.delete(node.key);
              else s.add(node.key);
              return s;
            })
          }
          selected={selected}
          onSelectionChange={(sel) => {
            setSelected(sel);
            const nodes = [...sel].map((k) => byKey.get(k)).filter((n): n is ChangeNode => !!n);
            const paths = filesOf(nodes.filter((n) => n.group !== "ignored")).map((f) => f.path);
            useCommit.setState({
              selection: paths,
              selectionKeys: [...sel],
              unstagedSelection: unstagedSelection(nodes).map((file) => file.path),
              selectedList: nodes.find((n) => n.changelist)?.changelist ?? null,
            });
            followSelection(nodes);
          }}
          onActivate={(n) => openNode(n, roots, mode === "dialog")}
          onJumpToSource={async (n) => {
            const sel = selectedNodes();
            const targets = sel.some((x) => x.key === n.key) ? sel : [n];
            await jumpToChangeSources(targets);
          }}
          onContextMenu={(node, sel, e: MouseEvent) => {
            const owner = (e.target as Element).closest("[data-changes-tree]");
            if (!node) {
              // Below the rows; the staging area has no change lists.
              if (!staging) showContextMenu(e, [{ kind: "action", action: "vcs.changelist.new" }], { owner });
              return;
            }
            if (node.type === "group" && node.changelist) {
              showContextMenu(e, listMenu(node.changelist, !!node.active, node.files), { owner });
              return;
            }
            const nodes = [...sel]
              .map((k) => byKey.get(k))
              .filter((n): n is ChangeNode => !!n && (n.group === "amend") === (node.group === "amend"));
            showContextMenu(e, nodeMenu(nodes.length ? nodes : [node], repos, { roots }), { owner });
          }}
          aria-label="Changes"
          empty={
            <span className={styles.empty}>
              <T>
                {repos.length === 0 && unavailableRoots.length > 0
                  ? unavailableRoots.length > 1
                    ? "Repositories are unavailable"
                    : "Repository is unavailable"
                  : unread
                    ? "Could not load local changes"
                    : "No local changes"}
              </T>
            </span>
          }
          renderNode={(n, st) => {
            const repo = stagedRepository(n);
            const agg = aggregateCheck(n.files, checks, includeByDefault);
            const label = (
              <span
                className={clsx(
                  styles.label,
                  n.type === "group" && styles.groupLabel,
                  staging && n.type === "group" && styles.stageGroupLabel,
                  n.type === "group" && n.changelist && n.active && styles.activeList,
                )}
                style={n.type === "file" && n.kind ? { color: KIND_COLOR[n.kind] } : undefined}
                {...(!expandOnHover && n.type === "file" && n.kind && tooltipAttrs(KIND_LABEL[n.kind]))}
                {...(!expandOnHover && repo && tooltipAttrs(n.label, undefined, true))}
              >
                {/* Speed-search matches light up as you type (IDEA's speed search);
                    without a query the plain text keeps the row's original DOM. */}
                {st.matches?.length ? (
                  <HighlightedText text={nodeText(n)} indices={st.matches} tone="accent" />
                ) : (
                  nodeText(n)
                )}
              </span>
            );
            // Pointer-driven (HTML5 drag and drop never reaches the Tauri webview):
            // file, folder, change-list, staging-group and Unversioned Files rows drag
            // (unversioned ones onto a changelist, which adds them to Git); any
            // changelist takes dropped files into it, and Staged / Unstaged Changes
            // take compatible drops to stage or unstage them. Dragging a group header
            // moves all its files, as in PyCharm's Commit view. Dropped on an agent
            // composer, the files are `@` references.
            const list = n.changelist;
            const stageGroup: StagingDropSide | null = n.group === "staged" || n.group === "unstaged" ? n.group : null;
            const dropKey = list !== undefined ? `cl:${list}` : stageGroup ? `stage:${stageGroup}` : null;
            const dnd = {
              ...(list !== undefined && {
                ref: (el: HTMLSpanElement | null) =>
                  el
                    ? registerDropTarget(el, {
                        accepts: (type) => type === CHANGES_DRAG,
                        over: () => setDropTarget(`cl:${list}`),
                        leave: () => setDropTarget((cur) => (cur === `cl:${list}` ? null : cur)),
                        drop: (data) => {
                          setDropTarget(null);
                          void addToChangelist(data.payload.split("\n"), list);
                        },
                      })
                    : undefined,
              }),
              ...(list === undefined &&
                stageGroup !== null && {
                  ref: (el: HTMLSpanElement | null) =>
                    el
                      ? registerDropTarget(el, {
                          accepts: (type, data) => {
                            if (type !== CHANGES_DRAG) return false;
                            const nodes = changeDragSources.get(data);
                            return !!nodes && stagingDropPlan(nodes, stageGroup, useVcs.getState().status) !== null;
                          },
                          over: () => setDropTarget(`stage:${stageGroup}`),
                          leave: () => setDropTarget((cur) => (cur === `stage:${stageGroup}` ? null : cur)),
                          drop: (data) => {
                            setDropTarget(null);
                            const nodes = changeDragSources.get(data);
                            const plan = nodes ? stagingDropPlan(nodes, stageGroup, useVcs.getState().status) : null;
                            if (!plan) return;
                            void runOp(
                              plan.side === "staged" ? tx`Stage ${plan.count} files` : tx`Unstage ${plan.count} files`,
                              () =>
                                call(
                                  plan.side === "staged"
                                    ? commands.vcsStage(plan.paths)
                                    : commands.vcsUnstage(plan.paths),
                                ),
                            );
                          },
                        })
                      : undefined,
                }),
              ...((n.type !== "group" || list !== undefined || stageGroup !== null || n.group === "unversioned") &&
                n.group !== "ignored" &&
                n.files.length > 0 && {
                  onPointerDown: (e: PointerEvent<HTMLSpanElement>) => {
                    const dragNodes =
                      selected.has(n.key) && selected.size > 1
                        ? selectedNodes().filter((node) => node.group !== "ignored")
                        : [n];
                    const dragPaths = filesOf(dragNodes).map((f) => stripSlash(f.path));
                    const data: DragData = {
                      type: CHANGES_DRAG,
                      payload: dragPaths.join("\n"),
                      paths: dragPaths,
                    };
                    changeDragSources.set(data, dragNodes);
                    startPointerDrag(e, e.currentTarget, data);
                  },
                }),
            };
            const iconPath = onDiskFilePath(n);
            return (
              <span
                className={clsx(
                  styles.nodeRow,
                  n.type === "group" && dropKey !== null && dropTarget === dropKey && styles.dropTarget,
                )}
                {...dnd}
                {...tooltipAttrs(n.warning)}
                data-no-tooltip={expandOnHover ? "" : undefined}
                data-tooltip-clipped={!expandOnHover && n.type === "file" ? n.relPath : undefined}
              >
                {checkable(n) && (
                  <CheckMark
                    checked={agg.checked}
                    indeterminate={agg.indeterminate}
                    label={tx`Include ${n.type === "group" && (!n.changelist || n.label === DEFAULT_LIST_NAME) ? txPart(n.label) : n.label} in commit`}
                    onToggle={() => toggle(selected.has(n.key) && selected.size > 1 ? selectedNodes() : [n])}
                  />
                )}
                {repo && (
                  <span
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                    onMouseDown={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                  >
                    <Checkbox
                      tabIndex={-1}
                      aria-label={tx`Include ${n.label} in commit`}
                      checked={!excludedStagedRepos.has(repo)}
                      onChange={() => void executeAction(TOGGLE_STAGED_REPOSITORIES, repo)}
                    />
                  </span>
                )}
                {n.type === "group" ? (
                  n.group === "amend" &&
                  (n.historicalFileCount === undefined ? (
                    <Spinner size={14} />
                  ) : (
                    <Icon
                      name={n.warning ? "warning" : "commit"}
                      size={16}
                      label={n.warning ? tx(n.warning) : undefined}
                      className={clsx(styles.icon, n.warning && styles.committerWarning)}
                    />
                  ))
                ) : n.module ? (
                  <Icon name="module" size={16} className={styles.icon} />
                ) : n.repository ? (
                  <RepoColor
                    root={n.repository}
                    fallback={<Icon name={st.expanded ? "folder-open" : "folder"} size={16} className={styles.icon} />}
                  />
                ) : ignoredDirectory(n) ? (
                  <Icon name={st.expanded ? "folder-open" : "folder"} size={16} className={styles.icon} />
                ) : n.type === "dir" || n.files[0]?.dir ? (
                  <Icon
                    name={
                      n.path
                        ? directoryIconName({
                            path: n.path,
                            root: projectRoot,
                            roots: projectRoots,
                            detected: detectedRoots,
                            attached: attachedProjects,
                            build: buildPresentation,
                            expanded: n.type === "dir" && st.expanded,
                          })
                        : n.type === "dir" && st.expanded
                          ? "folder-open"
                          : "folder"
                    }
                    size={16}
                    className={styles.icon}
                  />
                ) : iconPath ? (
                  <ChangeFileIcon path={iconPath} />
                ) : (
                  <Icon name={fileIconName(n.label, n.path ?? null)} size={16} className={styles.icon} />
                )}
                {label}
                {n.origin && <span className={styles.origin}>{n.origin}</span>}
                {n.type !== "file" && (n.group !== "amend" || n.historicalFileCount !== undefined) && (
                  <span className={styles.nodeCount}>
                    {n.group === "ignored"
                      ? ignoredFileCount(n.files)
                      : fileCount(n.historicalFileCount ?? n.files.length)}
                  </span>
                )}
                {!staging &&
                  n.type === "file" &&
                  n.files[0] &&
                  // Local Changes has no checkboxes: Commit there starts from the default.
                  (mode === "local"
                    ? commitsStagedPart(n.files[0])
                    : checkOf(n.files[0], checks, includeByDefault) === "staged") && (
                    <span className={styles.partial} title={tx("Partially staged: only staged hunks are committed")}>
                      <T>partial</T>
                    </span>
                  )}
                {n.detail && n.detailIcon && <Icon name={n.detailIcon} size={14} className={styles.detailIcon} />}
                {n.detail && <span className={styles.detail}>{n.detail}</span>}
                {n.readOnly && <span className={styles.detail}>{tx("Read only")}</span>}
                {staging && <StageButton node={n} leadSelected={st.selected && st.lead} />}
              </span>
            );
          }}
        />
      </div>
    </div>
  );
}

const MISSING_BLANK_LINE = "Missing blank line between subject and body";

/** The quick fix for {@link MISSING_BLANK_LINE}: an empty line after the subject. */
export function addBlankLineAfterSubject(message: string): string {
  const end = message.indexOf("\n");
  return end < 0 ? message : `${message.slice(0, end)}\n${message.slice(end)}`;
}

/** One commit message inspection: `kind` picks its quick fix, `template` is shown via `txTemplate`. */
export interface MessageProblem {
  kind: "subjectTooLong" | "missingBlankLine" | "bodyLineTooLong";
  template: string;
}

/** Commit message inspections (Settings › Version Control › Commit). */
export function messageProblems(
  message: string,
  c: {
    blankLineAfterSubject: boolean;
    limitSubject: boolean;
    subjectLimit: number;
    limitBody: boolean;
    bodyLimit: number;
  },
): MessageProblem[] {
  const lines = message.split("\n");
  const out: MessageProblem[] = [];
  if (c.limitSubject && (lines[0]?.length ?? 0) > c.subjectLimit)
    out.push({ kind: "subjectTooLong", template: `Subject line is longer than ${c.subjectLimit} characters` });
  if (c.blankLineAfterSubject && lines.length > 1 && lines[1]!.trim() !== "")
    out.push({ kind: "missingBlankLine", template: MISSING_BLANK_LINE });
  if (c.limitBody) {
    const long = lines.slice(1).findIndex((l) => l.trimEnd().length > c.bodyLimit);
    if (long >= 0)
      out.push({ kind: "bodyLineTooLong", template: `Body line ${long + 2} is longer than ${c.bodyLimit} characters` });
  }
  return out;
}

/** The indentation and list or quote marker of a line, which stay with the text after them. */
const LINE_PREFIX_RE = /^\s*(?:(?:[-*+>]|\d+[.)])\s+)?/;

/** "Wrap when typing reaches right margin": breaks the caret line at the last good space before `limit`. */
export function wrapAtMargin(text: string, caret: number, limit: number): { text: string; caret: number } | null {
  const start = text.lastIndexOf("\n", caret - 1) + 1;
  const end = text.indexOf("\n", caret);
  const line = text.slice(start, end < 0 ? text.length : end);
  if (start === 0 || line.trimEnd().length <= limit) return null; // the subject line is never wrapped
  const textStart = LINE_PREFIX_RE.exec(line)![0].length;
  const breaks = [...line.matchAll(/ (?=\S)/g)].map((m) => m.index).filter((at) => at > textStart);
  const cut = findLineBreak(line, breaks, limit);
  if (cut === undefined) return null;
  const at = start + cut;
  return { text: `${text.slice(0, at)}\n${text.slice(at + 1)}`, caret };
}

export interface CommitRunner {
  /** Commit was asked for without a message: reported at the field. */
  emptyError: boolean;
  /** Whether the Commit buttons are enabled. */
  canCommit: boolean;
  /** Whether Commit and Push… is enabled. */
  canPush: boolean;
  run: (push: boolean, rebaseFixup?: boolean) => Promise<void>;
}

/**
 * Commit / Commit and Push… of the Commit tool window and the Commit dialog: the
 * shared pipeline (`commitChanges`), then the push. `onCommitted` runs after a commit.
 */
export function useCommitRunner(included: number, onCommitted?: () => void): CommitRunner {
  const amend = useCommit((s) => s.amend);
  const git = useCommitTargetsGit();
  const merging = useVcs((s) => s.branch?.operation === "merge");
  const remoteBusy = useVcs((s) => !!s.remoteBusy);
  const [emptyError, setEmptyError] = useState(false);
  // The message also changes outside the field: history, Amend, a finished commit.
  useEffect(
    () =>
      useCommit.subscribe((s, previous) => {
        if (s.message !== previous.message) setEmptyError(false);
      }),
    [],
  );
  const busy = useCommit((s) => !!s.operation);
  const loadingAmend = useCommit((s) => s.amend && (s.amendLoading || s.amendPreview?.status === "loading"));
  const scope = useStagedRepositoryScope();
  const excluded = useCommit((s) => s.excludedStagedRepos);
  const hasRepository = !scope || [...scope].some((repo) => !excluded.has(repo));
  const hasAvailableRepo = useVcs((s) => s.roots.length > 0 || s.unavailableRoots.length === 0);
  const statusUnread = useVcs((s) => s.statusError !== null);
  // An external repository (an agent task's worktree) cannot be committed from here: its files
  // are read-only, so a plan made only of them has nothing to commit.
  const externalRoots = useVcs((s) => s.externalRoots);
  const includedFiles = useIncludedFiles();
  const hasCommittable = includedFiles.some((f) => rootOf(f.path, [...externalRoots]) === null);
  const run = async (push: boolean, rebaseFixup = false) => {
    if (!hasAvailableRepo || useCommit.getState().operation) return;
    const fixup = rebaseFixup ? pendingFixup(useCommit.getState().message, useCommit.getState().fixupTarget) : null;
    const committed = await commitChanges(() => setEmptyError(true), { requireSyncChecks: push || rebaseFixup });
    if (!committed) return;
    onCommitted?.();
    if (fixup && !committed.some((entry) => entry.continuedApply)) void rebaseAfterFixup(fixup);
    else if (push) void pushAfterCommit(committed);
  };
  const canCommit =
    hasAvailableRepo &&
    !statusUnread &&
    hasRepository &&
    // A message-only amend or an empty-tree merge completion is a real commit even
    // with no included files; only those bypass the committable-repository check.
    (hasCommittable || amend || merging) &&
    (included > 0 || amend || merging) &&
    !busy &&
    !loadingAmend &&
    (!amend || git);
  // A Subversion commit already is on the server: there is nothing to push.
  return { emptyError, canCommit, canPush: canCommit && git && !remoteBusy, run };
}

/** Amend, message history and the message field with its inspections and failed checks. */
export function CommitMessageField({
  runner,
  chooseAmendTarget,
  onOpenToolWindow,
  focusOnRequest,
  legend,
}: {
  runner: CommitRunner;
  /** The Commit window's included-changes legend (the dialog has its own under the tree). */
  legend?: readonly LegendChunk[];
  chooseAmendTarget?: boolean;
  onOpenToolWindow?: () => void;
  /** Take the activation focus only when Commit… asked for the message (the Commit window focuses its tree). */
  focusOnRequest?: boolean;
}) {
  const git = useCommitTargetsGit();
  const message = useCommit((s) => s.message);
  const root = useVcs((s) => s.root);
  const messageChangelist = useCommit((s) => s.messageChangelist);
  const amend = useCommit((s) => s.amend);
  const focusTick = useCommit((s) => s.focusTick);
  const messageFocus = useCommit((s) => s.messageFocus);
  const field = useRef<TextFieldHandle>(null);
  const fieldAnchor = useRef<HTMLDivElement>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyTick = useCommit((s) => s.historyTick);
  const { emptyError } = runner;
  const amendRoot = useVcs((s) => (s.roots.length === 1 ? s.roots[0] : null));
  const hasAvailableRepo = useVcs((s) => s.roots.length > 0 || s.unavailableRoots.length === 0);

  useEffect(() => {
    if (focusTick) field.current?.focus();
  }, [focusTick]);

  const getFieldView = useCallback(() => field.current?.view() ?? null, []);
  useEffect(() => registerCommitMessageField(getFieldView), [getFieldView]);
  // Show Commit Message History (⌃M) asks through the store.
  const [seenHistoryTick, setSeenHistoryTick] = useState(historyTick);
  if (historyTick !== seenHistoryTick) {
    setSeenHistoryTick(historyTick);
    if (messageHistory().length) setHistoryOpen(true);
  }

  const cfg = useWorkflowSettings((s) => s.vcs.commit);
  const editor = useProject((s) => s.settings?.editor);
  const { family, size } = resolveMonoFont(undefined, editor);
  const messageFont = {
    fontFamily: family,
    fontSize: size,
    fontWeight: fontWeightOf(editor?.fontWeight, 400),
  };
  const first = message.split("\n")[0] ?? "";
  const tooLong = cfg.limitSubject && first.length > cfg.subjectLimit;
  const problems = messageProblems(message, cfg).filter((p) => p.kind !== "subjectTooLong");
  const margin = cfg.limitBody ? cfg.bodyLimit : cfg.subjectLimit;
  const showMargin = cfg.showRightMargin && (cfg.limitBody || cfg.limitSubject);
  const history = messageHistory();
  const completion = useCommitMessageCompletion({
    trailers: git,
    files: useIncludedFiles(),
    message,
    field,
    fieldAnchor,
    onApplied: (nextMessage) => useCommit.setState({ message: nextMessage }),
  });

  return (
    <>
      <div className={styles.commitBar}>
        {(git || amend) && (
          <Checkbox checked={amend} disabled={!hasAvailableRepo} onChange={(v) => void setAmend(v)} label="Amend" />
        )}
        {git && chooseAmendTarget && amendRoot && <AmendTargetMenu root={amendRoot} />}
        <IconButton
          icon="history"
          title="Commit Message History"
          size="small"
          disabled={!history.length}
          aria-haspopup="menu"
          aria-expanded={historyOpen}
          onClick={() => setHistoryOpen((o) => !o)}
        />
        <Popup
          open={historyOpen}
          onClose={() => setHistoryOpen(false)}
          anchor={fieldAnchor}
          placement="top-start"
          offset={3}
          role="presentation"
          autoFocus={false}
          className={styles.messageHistory}
          style={{ ...messageFont, ["--history-columns" as string]: `${cfg.subjectLimit}ch` }}
        >
          <MenuList
            onDone={() => setHistoryOpen(false)}
            iconColumn={false}
            aria-label={tx("Recent commit messages")}
            items={history.map((m, i) => ({
              id: `h${i}`,
              label: m.replace(/\r\n?|\n/g, " ⏎ "),
              verbatim: true,
              run: () => {
                useCommit.setState({ message: m });
                field.current?.focus();
              },
            }))}
          />
        </Popup>
        <CommitMessageActions />
        <span className={styles.grow} />
        {tooLong && (
          <span className={clsx(styles.lineLen, styles.lineLenWarn)} title={tx("Subject line length")}>
            {first.length}/{cfg.subjectLimit}
          </span>
        )}
        {legend && legend.length > 0 && (
          // IDEA's CommitStatusPanel: the included changes at the right of the message toolbar,
          // in the short form (`+2 *1`) when the row is too narrow for the full one.
          <span
            className={styles.legend}
            role="status"
            aria-label={tx("Included changes")}
            title={legend.map((c) => c.text).join(", ")}
          >
            {legend.map((c) => (
              <span key={c.kind} className={styles[`legend-${c.kind}`]}>
                <span className={styles.legendFull}>{c.text}</span>
                <span className={styles.legendCompact} aria-hidden>
                  {c.compact}
                </span>
              </span>
            ))}
          </span>
        )}
      </div>
      <TextField
        ref={field}
        hostRef={fieldAnchor}
        path="openidea://commit-message"
        className={clsx(styles.message, !showMargin && styles.noMargin, emptyError && styles.messageError)}
        invalid={emptyError}
        style={{
          ["--guide" as string]: `${margin}ch`,
          ...messageFont,
          lineHeight: editor?.lineHeight ? `${editor.lineHeight}px` : undefined,
        }}
        value={message}
        historyKey={JSON.stringify([root, messageChangelist])}
        placeholder={tx("Commit Message")}
        ariaLabel={tx("Commit message")}
        ariaControls={completion.listboxId}
        ariaActiveDescendant={completion.activeOptionId}
        spellCheck
        autoFocus={!focusOnRequest || messageFocus || false}
        onFocus={() => setCommitMessageFocus(getFieldView, true)}
        onBlur={() => {
          completion.onBlur();
          setCommitMessageFocus(getFieldView, false);
          if (useCommit.getState().messageFocus) useCommit.setState({ messageFocus: false });
        }}
        wrap
        onChange={(text, view, update) => {
          const isInput = update.transactions.some((tr) => tr.isUserEvent("input"));
          const wrapped =
            isInput && cfg.limitBody && cfg.wrapAtMargin
              ? wrapAtMargin(text, view.state.selection.main.head, cfg.bodyLimit)
              : null;
          useCommit.setState({ message: wrapped?.text ?? text });
          if (wrapped)
            view.dispatch({
              changes: { from: 0, to: view.state.doc.length, insert: wrapped.text },
              selection: EditorSelection.cursor(wrapped.caret),
              annotations: fieldEcho.of(true),
            });
          completion.onChange(
            wrapped?.text ?? text,
            view,
            update.transactions.some((tr) => tr.isUserEvent("input.type")),
          );
        }}
        onSelectionChange={completion.onSelectionChange}
        onKeyDownFirst={completion.onKeyDownFirst}
        onKeyDown={(e, view) => {
          if (
            e.key === "Backspace" &&
            !e.altKey &&
            !e.ctrlKey &&
            !e.metaKey &&
            !e.shiftKey &&
            !e.isComposing &&
            !view.composing &&
            editor?.smartKeys?.pairBrackets !== false
          ) {
            // Limit CodeMirror's pair deletion to brackets, leaving quotes in prose alone.
            const { head } = view.state.selection.main;
            return head > 0 && "([{".includes(view.state.sliceDoc(head - 1, head)) && deleteBracketPair(view);
          }
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            if (e.altKey ? runner.canPush : runner.canCommit) void runner.run(e.altKey);
            return true;
          }
          return false;
        }}
      />
      {completion.popup}
      {emptyError && (
        <div className={clsx(styles.inspections, styles.inspectionError)} role="alert">
          <T>Specify commit message</T>
        </div>
      )}
      {problems.length > 0 && (
        <div className={styles.inspections} role="status">
          {problems.map((p, i) => (
            <span key={p.kind}>
              {i > 0 && " · "}
              {txTemplate(p.template)}
              {p.kind === "missingBlankLine" && (
                <button
                  type="button"
                  className={styles.inspectionFix}
                  onClick={() => {
                    const view = field.current?.view();
                    const head = view?.state.selection.main.head ?? 0;
                    const caret = head + (head > first.length ? 1 : 0);
                    useCommit.setState({ message: addBlankLineAfterSubject(message) });
                    requestAnimationFrame(() => {
                      field.current?.focus();
                      const editor = field.current?.view();
                      editor?.dispatch({ selection: EditorSelection.cursor(Math.min(caret, editor.state.doc.length)) });
                    });
                  }}
                >
                  <T>Add blank line</T>
                </button>
              )}
              {p.kind === "bodyLineTooLong" && (
                <button
                  type="button"
                  className={styles.inspectionFix}
                  onClick={() => {
                    reformatActiveCommitMessage(field.current?.view());
                    field.current?.focus();
                  }}
                >
                  <T>Reformat</T>
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      <CommitCheckFeedback canRun={runner.canCommit} onOpenToolWindow={onOpenToolWindow} />
    </>
  );
}

function CommitCheckFeedback({ canRun, onOpenToolWindow }: { canRun: boolean; onOpenToolWindow?: () => void }) {
  const result = useCommit((s) => s.checkResult);
  const checking = useCommit((s) => s.operation === "check");
  if (checking)
    return (
      <div className={styles.checkProblems}>
        <Spinner label={tx("Running commit checks…")} />
        <span aria-hidden="true">
          <T>Running commit checks…</T>
        </span>
      </div>
    );
  if (!result) return null;
  return (
    <div className={styles.checkFeedback}>
      <CommitCheckSummary result={result} onOpenToolWindow={onOpenToolWindow} />
      <IconButton
        icon="refresh"
        title="Rerun Commit Checks"
        action="vcs.runCommitChecks"
        actionArg="current"
        size="small"
        disabled={!canRun}
      />
    </div>
  );
}

/** Actions contributed above the message (a plugin's `commit.message` menu items). */
function CommitMessageActions() {
  const items = useMenuSlotItems((s) => s.slots.commitMessage);
  useContextKeys();
  return (
    <>
      {(items ?? [])
        .filter((i) => evaluateWhen(i.when ?? undefined))
        .map((i) => (
          <IconButton key={i.action} icon={i.icon ?? "plugin"} action={i.action} actionArg={i.arg} size="small" />
        ))}
    </>
  );
}

/** Label of the Commit button. */
export function commitLabel(amend: boolean, problems: boolean, all = false, perforce = false): string {
  if (perforce) return problems ? "Submit Anyway" : "Submit";
  return problems ? "Commit Anyway" : amend ? "Amend Commit" : all ? "Commit All" : "Commit";
}

/** Label of the Commit and Push button. */
export const commitAndPushLabel = (amend: boolean) => (amend ? "Amend and Push…" : "Commit and Push…");

/** The message and the Commit buttons of the Commit tool window. */
function CommitPanel({ runner }: { runner: CommitRunner }) {
  const git = useCommitTargetsGit();
  const perforce = usePerforce();
  const amend = useCommit((s) => s.amend);
  const author = useCommit((s) => s.author.trim());
  const authorDate = useCommit((s) => s.authorDate);
  const blocked = useCommit((s) => !!s.checkResult?.blocked && !s.checkResult.stale);
  const optionsRef = useRef<HTMLButtonElement>(null);
  const authorRef = useRef<HTMLButtonElement>(null);
  const [optionsOpen, setOptionsOpen] = useState<"options" | "author" | null>(null);
  const legend = commitLegend(useIncludedFiles());
  const { canCommit } = runner;
  // After Fixup… / Squash Into…, the second button commits and autosquashes the target.
  const fixup = useCommit((s) => pendingFixup(s.message, s.fixupTarget));
  const staging = useStagingArea();
  const allowCommitAll = useWorkflowSettings((s) => s.vcs.commit.commitAllWhenNothingStaged);
  const status = useVcs((s) => s.status);
  const root = useVcs((s) => s.root);
  const checks = useCommit((s) => s.checks);
  const lists = useChangelists((s) => s.state);
  const includeByDefault = useWorkflowSettings((s) => s.vcs.commit.includeChangesByDefault);
  const kinds = useVcs((s) => s.kinds);
  // Git's Commit All: not when a working copy's file is what was chosen (a mixed project).
  const commitAll = useMemo(
    () => staging && allowCommitAll && commitsAll(status, root ?? "", lists, checks, allowCommitAll, includeByDefault),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- commitsAll reads the kinds from the store
    [staging, allowCommitAll, status, root, lists, checks, includeByDefault, kinds],
  );

  return (
    <div className={styles.commit}>
      <CommitMessageField runner={runner} chooseAmendTarget focusOnRequest legend={legend} />
      {(author || authorDate) && (
        <div className={styles.commitAuthor}>
          {author && (
            <>
              <T>By</T>
              <button
                type="button"
                ref={authorRef}
                className={clsx(styles.optLink, styles.authorLink)}
                aria-label={tx("Edit Commit Author")}
                aria-haspopup="dialog"
                aria-expanded={optionsOpen === "author"}
                {...tooltipAttrs(author, undefined, true)}
                onClick={() => setOptionsOpen((open) => (open === "author" ? null : "author"))}
              >
                {author.replace(/\s*<[^<>]*>$/, "") || author}
              </button>
            </>
          )}
          {authorDate && (
            <span className={styles.authorDate} {...tooltipAttrs(tx("Author date"), undefined, true)}>
              {formatDateTime(new Date(authorDate))}
            </span>
          )}
        </div>
      )}
      <div className={styles.commitActions}>
        <Button
          variant="primary"
          disabled={!canCommit}
          onClick={() => void runner.run(false)}
          title={formatBinding(hostBinding("Meta+Enter"))}
        >
          <T>{commitLabel(amend, blocked, commitAll, perforce)}</T>
        </Button>
        {fixup ? (
          <Button
            className={styles.pushButton}
            disabled={!canCommit}
            onClick={() => void runner.run(false, true)}
            title="Commit and Rebase"
          >
            <span>
              <T>Commit and Rebase</T>
            </span>
          </Button>
        ) : (
          // A Subversion commit already is on the server: there is nothing to push.
          git && (
            <Button
              className={styles.pushButton}
              disabled={!runner.canPush}
              onClick={() => void runner.run(true)}
              title={`${tx(commitAndPushLabel(amend))} (${formatBinding(hostBinding("Alt+Meta+Enter"))})`}
            >
              <span>
                <T>{commitAndPushLabel(amend)}</T>
              </span>
            </Button>
          )
        )}
        <span className={styles.grow} />
        <IconButton
          ref={optionsRef}
          icon="settings"
          title="Commit Options"
          size="small"
          aria-haspopup="dialog"
          aria-expanded={optionsOpen === "options"}
          onClick={() => setOptionsOpen((open) => (open === "options" ? null : "options"))}
        />
        {optionsOpen && (
          <CommitOptionsPopup
            key={optionsOpen}
            anchor={optionsOpen === "author" && author ? authorRef : optionsRef}
            focusAuthor={optionsOpen === "author"}
            onClose={() => setOptionsOpen(null)}
          />
        )}
      </div>
    </div>
  );
}
