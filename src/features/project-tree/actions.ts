/** Actions of the project view (Find Action, keymap, other features via `executeAction`). */
import { activeEditor, focusedCellEditor, isLibraryPath, libraryNavigationOrigin } from "@/editor/api";
import { executeAction, getAction, registerActions, type Action } from "@/platform/actions";
import { getContext } from "@/platform/context";
import { call, commands } from "@/platform/ipc";
import { FILE_COLOR_NAMES } from "@/platform/fileColors";
import { archiveContainerPath, canRevealInFileManager, revealInFileManagerLabel } from "@/platform/fileManager";
import { dirname, useProject } from "@/platform/project";
import { isArchivePath } from "@/platform/paths";
import { isUntitledUri, isVirtualUri } from "@/platform/virtualDocs";
import { showContextMenu, type MenuItem } from "@/ui";
import {
  maybeEditorService,
  menuGroupItems,
  projectViewContextLead,
  toolWindowService,
  useProjectViewLead,
} from "@/workbench/contributions";
import {
  projectViewPanes,
  selectInProjectView as selectInNamedProjectView,
  useProjectViewPanes,
} from "@/workbench/projectViewPanes";
import { OPTION_LABELS, SORT_LABELS, flipToggle, isToggled } from "./HeaderActions";
import { canAddAsLibrary, openAddAsLibraryDialog } from "./addLibrary";
import { compareTarget, isModuleNode, newMenuItems, revealLabel } from "./contextMenu";
import { LABELS, setFileColor } from "./fileColor";
import { openNewPopup } from "./newPopupModel";
import { MEMBER_PREFIX, type ProjectNode } from "./model";
import {
  beginNew,
  beginRename,
  copyPaths,
  copyReferences,
  copySelection,
  delegate,
  deleteSelection,
  findFileUsages,
  folderOf,
  leadNode,
  openCopyDialog,
  openMoveDialog,
  openRenameDialog,
  openSelection,
  openSelectionInRightSplit,
  paste,
  reformatNodes,
  reloadFromDisk,
  openWithAssociatedApp,
  revealInFinder,
  selectedFiles,
  selectedNodes,
  type PathKind,
} from "./operations";
import { nameOf, parentOf } from "./paths";
import { showFilePathPopup } from "./filePath";
import { canDownload, downloadTo } from "./download";
import { showNewPopup, showQuickPreview, treeHandle } from "./ProjectView";
import { lastFileRefactoring, undoFileRefactoring } from "./fileRefactor";
import {
  VIEW_MODES,
  activeSelectedKey,
  canRevealInProjectTree,
  collapseAll,
  currentModel,
  expandAll,
  expandSelected,
  hasVisibleSelection,
  isReadOnlyPath,
  isUnavailablePath,
  modeAvailable,
  modeShows,
  reloadProjectFromDisk,
  revealPath,
  setViewMode,
  setViewOption,
  segmentTarget,
  showIndividualFolders,
  useProjectTree,
} from "./store";
import { tx, txPart } from "@/platform/i18n";

const FOCUS = "projectViewFocus";
const OPEN = "projectOpen";
/** File operations wait while the tree shows the remote tree cache (#8677). */
const LIVE = "!projectTreeCached";

/** Nodes for an action: paths passed as the argument, else the tree selection. */
function nodesFrom(arg: unknown): ProjectNode[] {
  const paths = typeof arg === "string" ? [arg] : Array.isArray(arg) ? arg.filter((p) => typeof p === "string") : null;
  if (!paths) return selectedNodes();
  const model = currentModel();
  const state = useProjectTree.getState();
  return paths.map((p) => {
    const key = model.keyOfPath.get(p);
    const n = key ? model.byKey.get(key) : undefined;
    if (n && !n.group && (n.path === p || n.chain.includes(p))) return segmentTarget(n, p);
    const isRoot = (!!state.root && p === state.root) || !!state.members?.includes(p);
    const dir = state.listings.has(p) || isRoot;
    return {
      key: p,
      path: p,
      chain: [p],
      label: nameOf(p),
      dir,
      root: isRoot,
      entry: null,
      ignored: false,
      excluded: false,
      symlink: false,
      ...(isReadOnlyPath(p) && { readOnly: true }),
    };
  });
}

/**
 * The target of an action invoked without one: the Project view's selection while it has focus,
 * otherwise the active editor's file (a shortcut pressed in the editor acts on the edited file).
 */
function contextTarget(arg: unknown): unknown {
  if (arg !== undefined && arg !== null) return arg;
  if (getContext().projectViewFocus) return arg;
  return maybeEditorService()?.activePath() ?? arg;
}

function folderFrom(arg: unknown): string | null {
  if (typeof arg === "string") {
    const node = nodesFrom(arg)[0];
    return node?.dir ? node.path : parentOf(arg);
  }
  return folderOf(leadNode());
}

function showProjectView(focus: boolean) {
  try {
    toolWindowService().show("project", focus);
  } catch {
    /* tool window service not available (tests) */
  }
}

/** The active tab's own spelling of its file's path: a file opened through a symlink is revealed there. */
function activeTabPath(): string | null {
  const editor = maybeEditorService();
  return editor?.activeInput?.()?.path ?? editor?.activePath() ?? null;
}

/** The panes Select Opened File may switch to, in the order it tries them. */
const PANES = ["project", "solution", "scratches"] as const;

/** Selects `path` (default: the active editor's file) in the project view. */
export function selectInProjectView(path?: string | null, focus = true, expand = false) {
  const target = path ?? activeTabPath();
  if (!target) return false;
  // Hidden from the Project pane (Show Scratches and Consoles off), a scratch shows in its own pane;
  // a decompiled type of a .NET project shows under a project's Dependencies in the Solution pane.
  if (!modeShows(target)) setViewMode(PANES.find((mode) => modeShows(target, mode)) ?? "project");
  showProjectView(focus);
  return revealPath(target, focus, { explain: true, expand, from: libraryNavigationOrigin(target) });
}

const NESTED_CLASS_MARKER = "\u0000class:";

function owningProjectViewContext(ctx: Record<string, unknown>): boolean {
  return !ctx.toolWindowFocus || ctx.activeToolWindow === "project";
}

/**
 * `contextTarget` for the copy actions. They also keep the tree's selection while the navigation bar
 * still shows it, e.g. when Search Everywhere was opened from the tree with its toolbar button.
 */
function copyTarget(arg: unknown): unknown {
  return owningProjectViewContext(getContext()) && projectViewContextLead() ? arg : contextTarget(arg);
}

/** Filesystem target of a selected Project view key for Select In (excludes placeholders, virtual folders and bare groups). */
function projectViewTargetForKey(key: string): { path: string; dir: boolean; anchorKey: string } | null {
  const raw = currentModel().byKey.get(key);
  if (raw) {
    const node = segmentTarget(raw);
    if (node.placeholder || node.virtualFolder) return null;
    if (node.group) {
      const path = node.menuPath ?? node.target;
      return path ? { path, dir: false, anchorKey: key } : null;
    }
    return node.path ? { path: node.path, dir: node.dir, anchorKey: key } : null;
  }
  if (key.startsWith(MEMBER_PREFIX)) {
    const file = key.slice(MEMBER_PREFIX.length).split("\u0000")[0];
    return file ? { path: file, dir: false, anchorKey: key } : null;
  }
  const nestedIdx = key.indexOf(NESTED_CLASS_MARKER);
  if (nestedIdx > 0) return { path: key.slice(0, nestedIdx), dir: false, anchorKey: key };
  return null;
}

/** Real filesystem directory for opening a terminal, or null for archive/virtual/unavailable targets. */
function terminalDirectory(path: string, isDir: boolean): string | null {
  if (!path || archiveContainerPath(path) || isVirtualUri(path) || isUnavailablePath(path)) return null;
  return isDir ? path : parentOf(path);
}

/**
 * Select In (⌥F1): a chooser of the places that can show `path` (the Project
 * view's selected file/folder while it owns the context, else the active
 * editor's file): the project view, contributed targets (`selectIn` menu
 * groups), the navigation bar, Finder / Explorer and the terminal.
 */
export function selectInTargets(path: string, dir?: boolean): MenuItem[] {
  const state = useProjectTree.getState();
  const isDir = dir ?? nodesFrom(path)[0]?.dir ?? false;
  const terminalDir = terminalDirectory(path, isDir);
  const navBarPath = useProjectViewLead.getState().lead?.path ?? activeTabPath();
  const views: MenuItem[] = VIEW_MODES.filter(([mode]) => modeAvailable(state, mode)).map(([mode, label]) => ({
    label,
    disabled: !modeShows(path, mode),
    run: () => {
      setViewMode(mode);
      selectInProjectView(path);
    },
  }));
  for (const pane of projectViewPanes())
    views.push({
      label: pane.title,
      verbatim: true,
      disabled: !modeShows(path, pane.id),
      run: () => void selectInNamedProjectView(pane.id, path),
    });
  return [
    { kind: "header", label: "Select In", asTitle: true },
    {
      label: "Project View",
      icon: "toolwindow-project",
      run: () => void selectInProjectView(path),
      submenu: views,
      performOnSelect: true,
    },
    ...menuGroupItems("selectIn", { paths: [path], dirs: [isDir] }),
    ...(getAction("navigate.navigationBar") && navBarPath === path
      ? [{ kind: "action" as const, action: "navigate.navigationBar", label: "Navigation Bar" }]
      : []),
    ...(canRevealInFileManager() ? [{ label: revealLabel(), run: () => void revealInFinder(nodesFrom(path)) }] : []),
    ...(getAction("terminal.openAt") && terminalDir
      ? [{ label: "Terminal", icon: "terminal", run: () => void delegate("terminal.openAt", terminalDir) }]
      : []),
  ];
}

/**
 * The New popup for the active editor's directory, at the caret (centred near
 * the top without one); `orRoot` falls back to the project root without a file.
 */
export function showNewPopupForEditor(orRoot = false): boolean {
  const editor = activeEditor();
  const path = editor && !editor.ctx.virtual ? editor.ctx.path : null;
  if (path && (isLibraryPath(path) || isArchivePath(path) || isReadOnlyPath(path))) return false;
  const directory = path ? dirname(path) : orRoot ? (useProject.getState().project?.root ?? null) : null;
  if (!directory || isReadOnlyPath(directory)) return false;
  const coords = path ? editor!.view.coordsAtPos(editor!.view.state.selection.main.head) : null;
  const at = coords
    ? { x: coords.left, y: coords.bottom + 2 }
    : { x: window.innerWidth / 2 - 140, y: window.innerHeight / 5 };
  openNewPopup(at, newMenuItems(directory, { outsideTree: true }));
  return true;
}

function projectRowAnchor(key: string): { x: number; y: number } | null {
  const tree = document.querySelector<HTMLElement>('[data-project-view] [role="tree"]');
  const treeRect = tree?.getBoundingClientRect();
  const treeVisible = !!treeRect && (treeRect.width > 0 || treeRect.height > 0);
  const row = [...document.querySelectorAll<HTMLElement>("[data-project-view] [data-project-key]")].find(
    (el) => el.dataset.projectKey === key,
  );
  const rowRect = row?.getBoundingClientRect();
  const rowVisible =
    !!rowRect &&
    (rowRect.width > 0 || rowRect.height > 0) &&
    (!treeVisible || (rowRect.bottom > treeRect.top && rowRect.top < treeRect.bottom));
  if (rowVisible) return { x: rowRect.left + 24, y: rowRect.bottom + 2 };
  return treeVisible ? { x: treeRect.left + 24, y: treeRect.top + 8 } : null;
}

function showSelectIn(path: string, { dir, anchorKey = null }: { dir?: boolean; anchorKey?: string | null } = {}) {
  const view = anchorKey ? null : activeEditor()?.view;
  const coords = view && activeEditor()?.ctx.path === path ? view.coordsAtPos(view.state.selection.main.head) : null;
  const at = anchorKey
    ? (projectRowAnchor(anchorKey) ?? { x: window.innerWidth / 2 - 100, y: 80 })
    : coords
      ? { x: coords.left, y: coords.bottom + 2 }
      : { x: window.innerWidth / 2 - 100, y: 80 };
  showContextMenu(at, selectInTargets(path, dir), { numbers: true });
}

export function registerPluginPaneActions(): () => void {
  let removeActions = () => {};
  const update = () => {
    removeActions();
    removeActions = registerActions(
      projectViewPanes().map((pane) => ({
        id: `project.viewMode.${pane.id}`,
        title: tx`Project View: Show ${pane.title}`,
        category: "View",
        when: OPEN,
        keywords: ["project", "pane", "scope", "view as"],
        run: () => {
          setViewMode(pane.id);
          showProjectView(false);
        },
      })),
    );
  };
  update();
  const unsubscribe = useProjectViewPanes.subscribe(update);
  return () => {
    unsubscribe();
    removeActions();
  };
}

export function registerProjectActions(): () => void {
  const copyPath = (kind: PathKind, id: string, title: string): Action => ({
    id,
    title,
    category: "Project View",
    when: "projectOpen || textEditorActive",
    keyWhen: FOCUS,
    keywords: ["path", "clipboard"],
    run: ({ arg }) => copyPaths(kind, nodesFrom(copyTarget(arg))),
  });

  const toggles: Action[] = OPTION_LABELS.map(([key, label]) => ({
    id: `project.option.${key}`,
    title: tx`Project View: ${txPart(label)}`,
    category: "View",
    ...(key === "showUnityMetaWarnings" ? { when: "unity.project", visibleWhen: "unity.project" } : {}),
    // Only the Solution pane has files its projects leave out.
    ...(key === "showAllFiles" ? { enabled: () => useProjectTree.getState().mode === "solution" } : {}),
    // IDEA's former names of Always Select Opened File and Open Files with Single Click.
    keywords: [
      "project",
      "tree",
      "toggle",
      ...(key === "autoscrollFromSource" ? ["autoscroll from source"] : []),
      ...(key === "singleClickOpen" ? ["autoscroll to source"] : []),
    ],
    toggled: () => isToggled(key),
    run: () => flipToggle(key),
  }));

  const modes: Action[] = VIEW_MODES.map(([mode, label]) => ({
    id: `project.viewMode.${mode}`,
    title: tx`Project View: Show ${txPart(label)}`,
    category: "View",
    when: OPEN,
    keywords: ["project", "pane", "scope", "view as"],
    run: () => {
      setViewMode(mode);
      showProjectView(false);
    },
  }));

  const sorts: Action[] = SORT_LABELS.map(([sortBy, label]) => ({
    id: `project.sortBy.${sortBy}`,
    title: tx`Project View: ${txPart(label)}`,
    category: "View",
    keywords: ["project", "tree", "sort", "order"],
    toggled: () => useProjectTree.getState().options.sortBy === sortBy,
    run: () => setViewOption("sortBy", sortBy),
  }));

  return registerActions([
    {
      // A path argument (links, breadcrumbs, Open In › Project View) selects it in the project view.
      id: "navigate.selectIn",
      title: "Select In…",
      category: "Navigate",
      when: OPEN,
      keywords: ["locate", "reveal", "show in"],
      run: ({ arg, ctx }) => {
        const path = typeof arg === "string" ? arg : (arg as { path?: string } | undefined)?.path;
        const opts =
          typeof arg === "object" && arg ? (arg as { expand?: boolean; revealOutside?: boolean }) : undefined;
        if (path) {
          if (opts?.revealOutside && !canRevealInProjectTree(path)) return revealInFinder(nodesFrom(path));
          return void selectInProjectView(path, true, !!opts?.expand);
        }
        const selectedKey = activeSelectedKey();
        const projectTarget = selectedKey ? projectViewTargetForKey(selectedKey) : null;
        const contextLead = owningProjectViewContext(ctx) ? projectViewContextLead() : null;
        const active = activeTabPath();
        const activeTarget = active ? { path: active, dir: false } : null;
        if (ctx[FOCUS]) {
          const target = selectedKey ? projectTarget : activeTarget;
          if (target)
            showSelectIn(target.path, {
              dir: target.dir,
              anchorKey: selectedKey ? (projectTarget?.anchorKey ?? null) : null,
            });
          return;
        }
        const target = contextLead
          ? {
              path: contextLead.path,
              dir: contextLead.dir,
              anchorKey: projectTarget?.path === contextLead.path ? selectedKey : contextLead.path,
            }
          : activeTarget
            ? { ...activeTarget, anchorKey: null }
            : projectTarget;
        if (target) showSelectIn(target.path, { dir: target.dir, anchorKey: target.anchorKey });
      },
    },
    {
      id: "navigate.selectInProjectView",
      title: "Select in Project View",
      category: "Navigate",
      icon: "locate",
      when: OPEN,
      keywords: ["locate", "reveal", "scroll from source", "select opened file"],
      run: ({ arg }) => void selectInProjectView(typeof arg === "string" ? arg : null),
    },
    {
      // IDEA's SelectOpenedFileInProjectView: the Project view toolbar's locate button.
      id: "project.selectOpenedFile",
      title: "Select Opened File",
      category: "Project View",
      icon: "locate",
      when: OPEN,
      keywords: ["locate", "reveal", "scroll from source", "select in project view"],
      run: () => void selectInProjectView(null),
    },
    {
      id: "project.reveal",
      title: "Reveal in Project View",
      category: "Project View",
      hidden: true,
      when: OPEN,
      run: ({ arg }) => void selectInProjectView(typeof arg === "string" ? arg : null, false),
    },
    {
      id: "project.newFile",
      title: "New File",
      category: "File",
      icon: "file",
      when: `${OPEN} && ${LIVE}`,
      keywords: ["create"],
      run: ({ arg, ctx }) => {
        // ⌘N inside the project view opens the New popup (File, Directory, templates);
        // in an editor (where Generate does not apply) it opens for the file's directory.
        if (arg === undefined && ctx[FOCUS] && showNewPopup()) return;
        if (arg === undefined && ctx.editorFocus && showNewPopupForEditor()) return;
        const folder = folderFrom(arg);
        if (!folder || isReadOnlyPath(folder)) return;
        // No focus request: the inline editor takes focus itself.
        showProjectView(false);
        return beginNew("file", folder);
      },
    },
    {
      // IDEA's NewElementSamePlace: the New popup for the current file's directory, wherever the focus is.
      id: "project.newInThisDirectory",
      title: "New in This Directory…",
      category: "File",
      icon: "plus",
      when: `${OPEN} && ${LIVE}`,
      keywords: ["create", "file", "same place", "current directory"],
      run: ({ ctx }) => {
        if (ctx[FOCUS] && showNewPopup()) return;
        showNewPopupForEditor(true);
      },
    },
    {
      // File › New (native menu, VS Code preset): same as New File at the selection.
      id: "file.new",
      title: "New…",
      category: "File",
      hidden: true,
      when: OPEN,
      run: ({ arg }) => {
        const folder = folderFrom(arg);
        if (!folder || isReadOnlyPath(folder)) return;
        showProjectView(false);
        return beginNew("file", folder);
      },
    },
    {
      id: "project.newFolder",
      title: "New Directory",
      category: "File",
      icon: "folder",
      when: `${OPEN} && ${LIVE}`,
      keywords: ["create", "folder", "directory"],
      run: ({ arg }) => {
        const folder = folderFrom(arg);
        if (!folder || isReadOnlyPath(folder)) return;
        // No focus request: the inline editor takes focus itself.
        showProjectView(false);
        return beginNew("dir", folder);
      },
    },
    {
      id: "project.open",
      title: "Jump to Source",
      category: "Project View",
      when: FOCUS,
      run: () => {
        // F4 / ⌘↓ on a module folder opens its settings instead.
        const nodes = selectedNodes();
        const only = nodes.length === 1 ? nodes[0]! : null;
        if (only && isModuleNode(only) && !only.menuPath) void executeAction("project.openModuleSettings", only.path);
        else openSelection();
      },
    },
    {
      id: "project.quickPreview",
      title: "Quick Preview",
      category: "Project View",
      icon: "eye",
      when: FOCUS,
      keyWhen: "!popupOpen",
      keywords: ["preview", "read", "peek", "space"],
      enabled: ({ arg }) =>
        typeof arg === "string" ? !!nodesFrom(arg).find((n) => !n.dir && !n.member) : selectedFiles().length === 1,
      run: ({ arg }) => {
        showQuickPreview(typeof arg === "string" ? arg : undefined);
      },
    },
    {
      id: "project.openInRightSplit",
      title: "Open in Right Split",
      category: "Project View",
      icon: "split",
      when: FOCUS,
      // Folders keep Enter's expand / collapse.
      enabled: () => selectedFiles().length > 0,
      run: () => openSelectionInRightSplit(),
    },
    {
      id: "project.rename",
      title: "Rename File…",
      category: "Project View",
      // Also from editor tabs and Find Action (the active file); ⇧F6 only in the project view.
      when: `${OPEN} && ${LIVE}`,
      keyWhen: FOCUS,
      keywords: ["refactor"],
      run: ({ arg, ctx }) => {
        if (arg !== undefined) return openRenameDialog(nodesFrom(arg)[0] ?? null);
        const active = ctx[FOCUS] ? null : (maybeEditorService()?.activePath() ?? null);
        return openRenameDialog(active ? (nodesFrom(active)[0] ?? null) : leadNode());
      },
    },
    {
      id: "project.renameInline",
      title: "Rename File Inline",
      category: "Project View",
      hidden: true,
      when: `${FOCUS} && ${LIVE}`,
      run: () => beginRename(),
    },
    {
      id: "project.move",
      title: "Move File…",
      category: "Project View",
      when: `${FOCUS} && ${LIVE}`,
      keywords: ["refactor", "package"],
      run: ({ arg }) => openMoveDialog(nodesFrom(arg)),
    },
    {
      id: "project.undoMove",
      title: "Undo Move / Rename",
      category: "Project View",
      when: `${OPEN} && ${LIVE}`,
      keywords: ["refactor", "undo"],
      description: "Reverts the last file move or rename and its reference updates",
      run: () => {
        if (lastFileRefactoring()) void undoFileRefactoring();
      },
    },
    {
      id: "project.delete",
      title: "Delete…",
      category: "Project View",
      icon: "trash",
      when: `${FOCUS} && ${LIVE}`,
      // Not while speed search (a popup) owns ⌫.
      keyWhen: "!popupOpen",
      keywords: ["remove", "trash"],
      run: ({ arg }) => deleteSelection(nodesFrom(arg)),
    },
    {
      // Delete… of another view's files (Subversion Update Info): the paths given, whatever has the
      // focus, never the tree's selection. A folder the tree has not listed is still a folder.
      id: "project.deletePaths",
      title: "Delete…",
      category: "Project View",
      icon: "trash",
      when: OPEN,
      hidden: true,
      run: async ({ arg }) => {
        if (!Array.isArray(arg) || !arg.length) return;
        const nodes = await Promise.all(
          nodesFrom(arg).map(async (n) =>
            n.dir
              ? n
              : {
                  ...n,
                  dir: await call(commands.fsEntryKind(n.path)).then(
                    (k) => k === "dir",
                    () => false,
                  ),
                },
          ),
        );
        await deleteSelection(nodes);
      },
    },
    {
      // F5 (CopyElement): the Copy dialog for the selection, or for the file in the editor.
      id: "project.copyElement",
      title: "Copy…",
      category: "Project View",
      icon: "copy",
      when: OPEN,
      keyWhen: `${FOCUS} || editorFocus`,
      keywords: ["copy file", "duplicate file", "clone"],
      run: ({ arg, ctx }) => {
        if (arg !== undefined || ctx.projectViewFocus) return openCopyDialog(nodesFrom(arg));
        const path = activeEditor()?.ctx.path;
        if (path) openCopyDialog(nodesFrom(path));
      },
    },
    {
      id: "file.saveAs",
      title: "Save As…",
      category: "File",
      keywords: ["save", "copy file"],
      when: "textEditorActive",
      enabled: () => {
        const editor = activeEditor();
        return !!editor && !editor.ctx.virtual && !isUntitledUri(editor.ctx.path) && !focusedCellEditor();
      },
      run: () => {
        const path = activeEditor()?.ctx.path;
        if (path) openCopyDialog(nodesFrom(path), { forceOpenInEditor: true });
      },
    },
    {
      id: "navigate.showFilePath",
      title: "File Path",
      category: "Navigate",
      when: OPEN,
      keywords: ["reveal in finder", "show in explorer", "path popup"],
      run: ({ arg, ctx }) => {
        const node = typeof arg === "string" || ctx.projectViewFocus ? nodesFrom(arg)[0] : undefined;
        const path = node?.path ?? activeEditor()?.ctx.path;
        if (path) showFilePathPopup(path, node?.dir ?? false);
      },
    },
    { id: "project.copy", title: "Copy", category: "Project View", when: FOCUS, run: () => copySelection(false) },
    {
      id: "project.cut",
      title: "Cut",
      category: "Project View",
      when: `${FOCUS} && ${LIVE}`,
      run: () => copySelection(true),
    },
    { id: "project.paste", title: "Paste", category: "Project View", when: `${FOCUS} && ${LIVE}`, run: () => paste() },
    {
      id: "project.copyPath",
      title: "Copy Path",
      category: "Project View",
      when: OPEN,
      hidden: true,
      run: ({ arg }) => {
        const a = (arg ?? {}) as { kind?: PathKind; paths?: string[] };
        return copyPaths(a.kind ?? "absolute", nodesFrom(a.paths));
      },
    },
    copyPath("absolute", "project.copyAbsolutePath", "Copy Absolute Path"),
    copyPath("relative", "project.copyRelativePath", "Copy Path From Content Root"),
    copyPath("name", "project.copyFileName", "Copy File Name"),
    copyPath("source", "project.copySourceRootPath", "Copy Path From Source Root"),
    {
      id: "project.copyReference",
      title: "Copy Reference",
      category: "Project View",
      when: OPEN,
      keyWhen: FOCUS,
      keywords: ["fqn", "qualified name", "clipboard"],
      run: ({ arg }) => copyReferences(nodesFrom(copyTarget(arg))),
    },
    {
      id: "project.revealInFinder",
      title: revealInFileManagerLabel(),
      category: "Project View",
      when: OPEN,
      keywords: ["show in explorer", "open in finder"],
      run: ({ arg }) => revealInFinder(nodesFrom(contextTarget(arg))),
    },
    {
      id: "project.downloadTo",
      title: "Download to…",
      category: "Project View",
      icon: "download",
      when: OPEN,
      enabled: () => canDownload(),
      description: "Copy the selected files and folders of a remote project to a folder on this computer",
      keywords: ["save to local", "copy to local", "scp", "remote"],
      run: ({ arg }) => downloadTo(nodesFrom(contextTarget(arg)).map((n) => n.path)),
    },
    {
      id: "project.openWithAssociatedApp",
      title: "Open in Associated Application",
      category: "Project View",
      when: OPEN,
      keywords: ["open with", "default application", "system application", "external"],
      run: ({ arg }) => void openWithAssociatedApp(nodesFrom(contextTarget(arg))),
    },
    {
      id: "project.openInTerminal",
      title: "Open in Terminal",
      category: "Project View",
      icon: "terminal",
      when: OPEN,
      run: ({ arg }) => {
        const dir = folderFrom(contextTarget(arg));
        if (dir) delegate("terminal.openAt", dir);
      },
    },
    {
      id: "project.findInFolder",
      title: "Find in Folder…",
      category: "Project View",
      when: OPEN,
      run: ({ arg }) => {
        const dir = folderFrom(arg);
        if (dir) delegate("find.inPath", { directory: dir });
      },
    },
    {
      id: "project.showHistory",
      title: "Local History: Show History",
      category: "Project View",
      icon: "history",
      when: OPEN,
      run: ({ arg }) => {
        const node = nodesFrom(arg)[0];
        if (node) delegate("vcs.localHistory", node.path);
      },
    },
    {
      id: "project.findUsages",
      title: "Find Usages of File",
      category: "Project View",
      when: FOCUS,
      keywords: ["references", "imports"],
      run: ({ arg }) => {
        const node = nodesFrom(arg)[0];
        if (node && !node.dir) void findFileUsages(node.path);
      },
    },
    {
      id: "project.reformatCode",
      title: "Reformat Code",
      icon: "reformat-code",
      category: "Project View",
      hidden: true,
      when: FOCUS,
      run: ({ arg }) => void reformatNodes(nodesFrom(arg)),
    },
    {
      id: "project.optimizeImports",
      title: "Optimize Imports in File",
      category: "Project View",
      hidden: true,
      when: FOCUS,
      run: ({ arg }) => {
        const node = nodesFrom(arg)[0];
        if (node && !node.dir && !node.readOnly && !isReadOnlyPath(node.path))
          delegate("code.optimizeImportsFile", { path: node.path });
      },
    },
    {
      id: "project.compareWith",
      title: "Compare With…",
      category: "Project View",
      hidden: true,
      when: FOCUS,
      // Show Diff claims ⌘D outside text editors by keyWhen; this claim keeps it in the project view.
      keyWhen: FOCUS,
      run: ({ arg }) => {
        const target = compareTarget(nodesFrom(arg));
        if (target) delegate(target.action, target.arg);
      },
    },
    {
      id: "project.addAsLibrary",
      title: "Add as Library…",
      category: "Project View",
      icon: "library",
      when: OPEN,
      keywords: ["jar", "dependency", "classpath", "project structure", "lib"],
      enabled: ({ arg }) => canAddAsLibrary(nodesFrom(arg)),
      run: ({ arg }) => {
        const nodes = nodesFrom(arg);
        if (canAddAsLibrary(nodes)) openAddAsLibraryDialog(nodes);
      },
    },
    {
      id: "project.reloadFromDisk",
      title: "Reload from Disk",
      category: "Project View",
      icon: "refresh",
      when: OPEN,
      keyWhen: FOCUS,
      keywords: ["synchronize", "refresh"],
      run: ({ arg }) => reloadFromDisk(nodesFrom(arg)),
    },
    {
      id: "project.expandAll",
      title: "Expand All",
      category: "Project View",
      icon: "expand-all",
      when: OPEN,
      keyWhen: FOCUS,
      run: () => {
        const lead = leadNode();
        return expandAll(lead?.dir && !lead.root ? lead.key : undefined);
      },
    },
    {
      id: "project.expandSelected",
      title: "Expand Selected",
      category: "Project View",
      icon: "expand-all",
      when: OPEN,
      keyWhen: FOCUS,
      enabled: () => hasVisibleSelection(),
      run: expandSelected,
    },
    {
      id: "project.showIndividualFolders",
      title: "Show Individual Folders",
      category: "Project View",
      when: OPEN,
      keyWhen: FOCUS,
      enabled: ({ arg }) => {
        const [node, ...others] = nodesFrom(arg);
        return !!node && !others.length && !node.readOnly && node.chain.length > 1;
      },
      run: ({ arg }) => {
        const [node] = nodesFrom(arg);
        if (node && node.chain.length > 1) {
          showIndividualFolders(node);
          treeHandle.current?.focus();
        }
      },
    },
    {
      id: "project.collapseAll",
      title: "Collapse All",
      category: "Project View",
      icon: "collapse-all",
      when: OPEN,
      keyWhen: FOCUS,
      run: () => {
        collapseAll();
        treeHandle.current?.focus();
      },
    },
    {
      id: "project.refresh",
      title: "Reload Project Tree from Disk",
      category: "File",
      icon: "refresh",
      when: OPEN,
      keywords: ["synchronize", "refresh"],
      run: reloadProjectFromDisk,
    },
    ...toggles,
    ...modes,
    ...sorts,
    // File Color of a single path (the project view's submenu; the editor tab menu references
    // these ids with a path argument instead of importing this feature).
    ...FILE_COLOR_NAMES.map((name): Action => ({
      id: `file.${name}`,
      title: LABELS[name],
      category: "Project View",
      hidden: true,
      run: ({ arg }) => void setFileColor(String(arg), false, name),
    })),
    {
      id: "file.clearColor",
      title: "Clear File Color",
      category: "Project View",
      hidden: true,
      run: ({ arg }) => void setFileColor(String(arg), false, null),
    },
    {
      id: "file.editColors",
      title: "Edit File Colors…",
      category: "Project View",
      hidden: true,
      run: () => void executeAction("file.settings", "fileColors"),
    },
  ]);
}
