/**
 * File operations behind the project view's actions: new / rename / delete,
 * internal copy-cut-paste, drag & drop moves and OS file imports.
 */
import { readClipboardPlainText, writeClipboardText } from "@/platform/clipboard";
import { createElement, Fragment } from "react";
import { executeAction, getAction } from "@/platform/actions";
import { assetMetadata } from "@/platform/assetMetadata";
import {
  archiveContainerPath,
  canRevealInFileManager,
  fileManagerName,
  fileManagerPath,
  openWithSystemApp,
  revealInFileManager,
} from "@/platform/fileManager";
import { maybeEditorService, notifications } from "@/workbench/contributions";
import { ask, confirm, confirmChecked } from "@/workbench/messages";
import { deleteNotice, deleteToTrash, overwriteNotice } from "@/workbench/trashDelete";
import { hostTrash, type TrashSupport } from "@/platform/trash";
import { osClipboard } from "./clipboard";
import { lastFileRefactoring, nextFileOperation, runFileRefactoring, undoFileRefactoring } from "./fileRefactor";
import { openFileRefactorDialog, rememberedOptions } from "./fileRefactorState";
import { beginCopy, beginDelete, beginLocalImport, projectFs } from "./fs";
import { javaPackageAt } from "./javaPackage";
import { currentRoots } from "@/platform/projectRoots";
import { notifyFileOperation } from "@/platform/fileOps";
import { ipcPath } from "@/platform/paths";
import { IpcError, isCancelled } from "@/platform/ipc";
import { lazyFunction } from "@/platform/lazyFunction";
import { MEMBER_PREFIX, unityAssetsRoot, type ProjectNode } from "./model";
import {
  isInside,
  isSameOrInside,
  joinPath,
  nameOf,
  outermostPaths,
  packageSegments,
  parentOf,
  uniqueName,
  validateName,
  type PackageKind,
} from "./paths";
import {
  currentModel,
  type Editing,
  isFilteredMode,
  isReadOnlyPath,
  isUnavailablePath,
  loadDir,
  reloadLoadedDirs,
  revealPath,
  segmentTarget,
  setClipboard,
  setExpanded,
  setViewMode,
  startEditing,
  useProjectTree,
} from "./store";
import { tx, txPart } from "@/platform/i18n";
import { hostOs, isRemoteWindow } from "@/platform/remote";
import { usePlatform } from "@/platform/platformInfo";
import { pathToCopy, type PathKind } from "@/platform/copyPath";
import { projectFolder, relativePath, useProject } from "@/platform/project";
export type { PathKind } from "@/platform/copyPath";

const renameJavaType = lazyFunction(() => import("./javaCopy"), "renameCopiedJavaType");
/** Only a Java file has a type to rename: other copies don't load the parser. */
const renameCopiedJavaType = async (from: string, to: string) => {
  if (from.endsWith(".java") && to.endsWith(".java")) await renameJavaType(from, to);
};

/** Nodes that may be renamed, moved or deleted (not roots, groups, library sources or unavailable paths). */
const mutable = (n: ProjectNode) =>
  !n.root &&
  !n.placeholder &&
  !n.group &&
  !n.virtualFolder &&
  !n.member &&
  !n.readOnly &&
  !isReadOnlyPath(n.path) &&
  !isUnavailablePath(n.path);

const get = () => useProjectTree.getState();
const caseInsensitiveOs = (os: string) => os === "windows" || os === "macos";

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** `text`, and `line` under it when there is one. */
function withLine(text: string, line: string | null) {
  return line ? createElement(Fragment, null, text, createElement("br"), line) : text;
}

function fail(title: string, e: unknown) {
  notifications().notify({ level: "error", title, body: errorMessage(e) });
}

// ---------------------------------------------------------------------------
// Selection helpers

/** Selected nodes in tree order for the native selection actions. */
export function selectedNodes(): ProjectNode[] {
  const { selected } = get();
  const model = currentModel();
  const out: ProjectNode[] = [];
  for (const key of selected) {
    const n = model.byKey.get(key);
    if (n && !n.placeholder && !n.virtualFolder) out.push(segmentTarget(n));
  }
  return out;
}

export function leadNode(): ProjectNode | null {
  const { lead } = get();
  const model = currentModel();
  const n = lead ? model.byKey.get(lead) : undefined;
  if (n && !n.placeholder) return segmentTarget(n);
  return selectedNodes()[0] ?? null;
}

/** Selected paths without entries nested in other selected folders. */
export function topLevelPaths(nodes: ProjectNode[] = selectedNodes()): string[] {
  return outermostPaths(assetPaths(nodes.map((n) => n.path)));
}

/** A visible sidecar is already included by the backend asset operation. */
function assetPaths(paths: string[]): string[] {
  const metadata = assetMetadata(get());
  if (!metadata) return paths;
  const selected = new Set(paths);
  return paths.filter(
    (p) =>
      !(
        isInside(p, metadata.assets) &&
        p.endsWith(metadata.suffix) &&
        selected.has(p.slice(0, -metadata.suffix.length))
      ),
  );
}

/** Folder that receives new / pasted items: the selected folder or the selected file's parent. */
export function targetFolder(node: ProjectNode | null = leadNode()): string | null {
  if (node?.virtualFolder) return null;
  if (!node && get().lead?.startsWith(MEMBER_PREFIX)) return null;
  const { root, members, mode, unity } = get();
  if (!root) return null;
  if (!node) {
    if (mode === "cocos") return currentModel().roots[0]?.path ?? null;
    if (members) return members[0] ?? null;
    return mode === "unity" && unity ? unityAssetsRoot(root) : root;
  }
  return node.dir ? node.path : parentOf(node.path);
}

function siblingsOf(dir: string): string[] {
  return (get().listings.get(dir) ?? []).map((e) => e.name);
}

function expandFolder(path: string) {
  const model = currentModel();
  const key = model.keyOfPath.get(path) ?? path;
  const { expanded } = get();
  if (expanded.has(key) && expanded.has(path)) return;
  setExpanded(new Set(expanded).add(key).add(path));
}

// ---------------------------------------------------------------------------
// Open

export async function openFile(
  path: string,
  opts: { preview?: boolean; focus?: boolean; external?: boolean; side?: boolean } = {},
) {
  if (isUnavailablePath(path) && !get().openFiles.includes(path)) {
    notifications().notify({
      level: "warning",
      title: tx`Cannot open ${nameOf(path)}`,
      body: tx("The project directory is currently unavailable."),
      key: "project.unavailable",
    });
    return;
  }
  const editor = maybeEditorService();
  if (!editor) {
    notifications().notify({ level: "warning", title: "No editor available", body: path, key: "project.noEditor" });
    return;
  }
  try {
    await editor.openFile(path, {
      preview: opts.preview,
      focus: opts.focus ?? true,
      external: opts.external,
      ...(opts.side && { side: true }),
    });
  } catch (e) {
    fail(`Cannot open ${nameOf(path)}`, e);
  }
}

/**
 * The file a project view node stands for, when Jump to Source or its row opens it: a file's own
 * path, the project or solution file of a generated root (`menuPath`), or the file of a leaf node
 * (a project reference's `.csproj`).
 */
export function jumpFile(node: ProjectNode): string | null {
  if (node.placeholder || node.virtualFolder) return null;
  if (node.menuPath) return node.menuPath;
  if (node.target) return node.target;
  return node.dir || node.group ? null : node.path;
}

export function openSelection() {
  for (const n of selectedNodes()) {
    const file = jumpFile(n);
    if (file) void openFile(file);
  }
}

/** Files among the selected nodes, for actions that open them. */
export function selectedFiles(): ProjectNode[] {
  return selectedNodes().filter((n) => !n.dir && !n.placeholder && !n.member);
}

/** Open in Right Split (⇧Enter): the selected files in the pane right of the current editor. */
export async function openSelectionInRightSplit(nodes = selectedFiles()) {
  for (const [i, n] of nodes.entries())
    // oxlint-disable-next-line no-await-in-loop -- files open into the same split in order; the last one takes focus
    await openFile(n.path, { side: true, focus: i === nodes.length - 1 });
}

// ---------------------------------------------------------------------------
// New / rename

export async function beginNew(nodeKind: "file" | "dir", parent = targetFolder(), pkg?: PackageKind) {
  if (!parent || isReadOnlyPath(parent)) return;
  // The inline editor needs the folder's listing: the filtered panes show none.
  if (isFilteredMode(get().mode)) setViewMode("project");
  expandFolder(parent);
  await loadDir(parent);
  startEditing(pkg ? { kind: "new", parent, nodeKind: "dir", pkg } : { kind: "new", parent, nodeKind });
}

/** New › Package / Python Package: a dotted name creates nested folders. */
export function beginNewPackage(kind: PackageKind, parent = targetFolder()) {
  return beginNew("dir", parent, kind);
}

/** Folder path (below the parent) the inline editor's text creates. */
function newRelPath(editing: Extract<Editing, { kind: "new" }>, name: string): string | null {
  if (!editing.pkg) return name;
  return packageSegments(name, editing.pkg).segments?.join("/") ?? null;
}

export function beginRename(node: ProjectNode | null = leadNode()) {
  if (!node || !mutable(node)) return;
  startEditing({ kind: "rename", key: node.key, path: node.path });
}

/** Rename… (⇧F6): IDEA's Rename dialog, updating references. */
export async function openRenameDialog(node: ProjectNode | null = leadNode()) {
  if (!node || !mutable(node)) return;
  const parent = parentOf(node.path);
  await loadDir(parent);
  openFileRefactorDialog({
    kind: "rename",
    path: node.path,
    dir: node.dir,
    siblings: siblingsOf(parent),
    onDone: async (moves) => {
      await refreshMovedFolders(moves);
      const first = moves[0];
      if (first) {
        expandFolder(parentOf(first.to));
        revealPath(first.to, true);
      }
    },
  });
}

/** Move… (F6): IDEA's Move dialog for the selection, defaulting to `target` or the current folder. */
export function openMoveDialog(nodes: ProjectNode[] = selectedNodes(), target?: string) {
  const movable = nodes.filter(mutable);
  const paths = topLevelPaths(movable);
  openMoveDialogFor(paths, target, paths.length === 1 && movable.some((n) => n.path === paths[0] && n.dir));
}

/** Copy… (F5): IDEA's Copy dialog for the selection, into the folder it is in. */
export function openCopyDialog(nodes: ProjectNode[] = selectedNodes(), options: { forceOpenInEditor?: boolean } = {}) {
  const copyable = nodes.filter(
    (n) => !n.root && !n.group && !n.placeholder && !n.virtualFolder && !n.member && !isUnavailablePath(n.path),
  );
  const paths = topLevelPaths(copyable);
  if (!paths.length) return;
  const single = paths.length === 1 && copyable.some((n) => n.path === paths[0] && n.dir);
  const parent = parentOf(paths[0]!);
  const fallback = get().root;
  const target = isReadOnlyPath(parent) && fallback && !isReadOnlyPath(fallback) ? fallback : parent;
  openCopyDialogFor(paths, target, single, options);
}

function openMoveDialogFor(paths: string[], target?: string, dir?: boolean, done?: () => void) {
  if (!paths.length) return;
  openFileRefactorDialog({
    kind: "move",
    paths,
    dir,
    target: target ?? parentOf(paths[0]!),
    onDone: (moves) => {
      done?.();
      void refreshMovedFolders(moves);
      if (rememberedOptions("move").openInEditor)
        for (const m of moves) if (!get().listings.has(m.to)) void openFile(m.to, { focus: false });
    },
  });
}

async function refreshMovedFolders(moves: { from: string; to: string }[]) {
  const dirs = new Set(moves.flatMap((m) => [parentOf(m.from), parentOf(m.to)]));
  await Promise.all([...dirs].map((d) => loadDir(d, true)));
}

export function cancelEditing() {
  startEditing(null);
}

/** Validates the inline editor's text against the target folder. */
export function checkEditingName(name: string) {
  const { editing } = get();
  if (!editing) return { error: null };
  const os = hostOs();
  const isWindows = os === "windows";
  const caseInsensitive = caseInsensitiveOs(os);
  if (editing.kind === "new" && editing.pkg) {
    const { segments, error } = packageSegments(name, editing.pkg);
    if (!segments) return { error };
    return validateName(segments.join("/"), {
      siblings: siblingsOf(editing.parent),
      allowNested: true,
      caseInsensitive,
      windows: isWindows,
    });
  }
  if (editing.kind === "new")
    return validateName(name, {
      siblings: siblingsOf(editing.parent),
      allowNested: true,
      caseInsensitive,
      windows: isWindows,
    });
  return validateName(name, {
    siblings: siblingsOf(parentOf(editing.path)),
    current: nameOf(editing.path),
    caseInsensitive,
    windows: isWindows,
  });
}

/** Commits the inline editor. Resolves false when the name was rejected (editor stays open). */
export async function commitEditing(name: string): Promise<boolean> {
  const { editing, root } = get();
  if (!editing || !root) return true;
  const check = checkEditingName(name);
  if (check.error) return false;
  const fs = projectFs(root);
  if (editing.kind === "new") {
    const path = joinPath(editing.parent, newRelPath(editing, name) ?? name);
    startEditing(null);
    try {
      if (editing.nodeKind === "file") {
        if (/\.ipynb$/i.test(path)) {
          const notebook = {
            cells: [],
            metadata: {},
            nbformat: 4,
            nbformat_minor: 5,
          };

          await fs.createFileBytes(path, new TextEncoder().encode(`${JSON.stringify(notebook, null, 2)}\n`));
        } else {
          await fs.createFile(path);
        }
      } else {
        await fs.createDir(path);
      }
      // Every folder of a Python package gets an `__init__.py`, as in PyCharm.
      if (editing.pkg === "python") {
        const dirs: string[] = [];
        for (let dir = path; isInside(dir, editing.parent) && dir !== editing.parent; dir = parentOf(dir))
          dirs.push(dir);
        // Each folder is a distinct path and existing files are left alone, so the writes can run together.
        await Promise.all(dirs.map((dir) => fs.createFile(joinPath(dir, "__init__.py")).catch(() => {})));
      }
    } catch (e) {
      fail(editing.nodeKind === "file" ? tx("Cannot create file") : tx("Cannot create folder"), e);
      return true;
    }
    await refreshAfterCreate(editing.parent, path);
    revealPath(path, true);
    if (editing.nodeKind === "file") void openFile(path, { focus: true });
    return true;
  }
  const to = joinPath(parentOf(editing.path), name);
  startEditing(null);
  if (to === editing.path) return true;
  const status = await runFileRefactoring([{ from: editing.path, to }], rememberedOptions("rename"), "Rename");
  if (status !== "done") return true;
  await loadDir(parentOf(to), true);
  revealPath(to, true);
  return true;
}

/** Reloads the folders a (possibly nested `a/b/c`) creation touched. */
async function refreshAfterCreate(parent: string, path: string) {
  const dirs = [parent];
  for (let p = parentOf(path); isInside(p, parent); p = parentOf(p)) dirs.push(p);
  // oxlint-disable-next-line no-await-in-loop -- reloads mutate shared listings/selection; each folder must settle before the next
  for (const d of dirs) await loadDir(d, true);
}

// ---------------------------------------------------------------------------
// Delete

/** The Delete dialog's question, e.g. "Delete 'src' and its contents?". */
function deleteQuestion(paths: string[], folders: boolean): string {
  if (paths.length === 1) {
    const name = nameOf(paths[0]!);
    return folders ? tx`Delete '${name}' and its contents?` : tx`Delete '${name}'?`;
  }
  const count = paths.length;
  return folders ? tx`Delete ${count} items (including folder contents)?` : tx`Delete ${count} items?`;
}

/** Visible rows in display order (roots, then children of expanded folders). */
function visibleNodes(): ProjectNode[] {
  const model = currentModel();
  const { expanded } = get();
  const out: ProjectNode[] = [];
  const walk = (list: readonly ProjectNode[]) => {
    for (const n of list) {
      out.push(n);
      if (n.dir && expanded.has(n.key)) walk(model.children.get(n.key) ?? []);
    }
  };
  walk(model.roots);
  return out;
}

/** IDEA keeps a selection after Delete: the next surviving row, else the previous one. */
export function selectionAfterDelete(rows: readonly ProjectNode[], deleted: readonly string[]): string | null {
  const gone = (n: ProjectNode) => n.placeholder || deleted.some((d) => isSameOrInside(n.path, d));
  let last = -1;
  rows.forEach((n, i) => {
    if (deleted.includes(n.path)) last = i;
  });
  if (last < 0) return null;
  for (let i = last + 1; i < rows.length; i++) if (!gone(rows[i]!)) return rows[i]!.path;
  for (let i = last - 1; i >= 0; i--) if (!gone(rows[i]!)) return rows[i]!.path;
  return null;
}

/** Safe delete searches at most this many files, for at most this long. */
const SAFE_DELETE_MAX_FILES = 20;
const SAFE_DELETE_TIMEOUT_MS = 15_000;
const SAFE_DELETE_PROGRESS_DELAY_MS = 400;
const SAFE_DELETE_KEY = "openidea.projectTree.safeDelete";

function safeDeleteEnabled(): boolean {
  try {
    return localStorage.getItem(SAFE_DELETE_KEY) !== "false";
  } catch {
    return true;
  }
}

/**
 * IDEA's safe delete for files: usages of their top-level symbols from other
 * files (where the language server can tell) → "Usages Detected". True to go
 * on deleting; without usage support the plain confirmation stands.
 */
export async function safeToDelete(files: string[]): Promise<boolean> {
  if (files.length > SAFE_DELETE_MAX_FILES) return true;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), SAFE_DELETE_TIMEOUT_MS);
  // A search that takes a while shows progress the user can skip (delete anyway) or cancel.
  const progress = new AbortController();
  const user: { choice: "skip" | "cancel" | null } = { choice: null };
  const shown = setTimeout(() => {
    void ask({
      title: "Delete",
      body: "Looking for usages…",
      icon: "info",
      buttons: [{ id: "skip", label: "Delete Without Search" }],
      signal: progress.signal,
    }).then((r) => {
      if (r.button === "dismissed") return;
      user.choice = r.button === "skip" ? "skip" : "cancel";
      abort.abort();
    });
  }, SAFE_DELETE_PROGRESS_DELAY_MS);
  let result;
  try {
    const { fileUsages } = await import("@/editor/refactor");
    result = await fileUsages(files, abort.signal);
  } catch {
    if (user.choice) return user.choice === "skip";
    notifications().notify({
      level: "warning",
      title: "Usage search did not finish; nothing was deleted",
      key: "project.safeDelete",
    });
    return false;
  } finally {
    clearTimeout(timer);
    clearTimeout(shown);
    progress.abort();
  }
  if (user.choice) return user.choice === "skip";
  if (result.status !== "ok" || !result.usages.length) return true;
  const name = files.length === 1 ? nameOf(files[0]!) : `${files.length} files`;
  const subject = files.length === 1 ? tx`File '${name}'` : tx`The ${files.length} files`;
  const { askUsagesDetected, viewUsages } = await import("@/editor/refactor");
  const answer = await askUsagesDetected(subject, result.usages, files.length > 1);
  if (answer === "view") viewUsages(name, result.usages);
  return answer === "delete";
}

/** Find Usages (⌥F7) on a file: its imports and usages of its top-level symbols from other files. */
export function findFileUsages(path: string) {
  return import("@/editor/refactor").then((m) => m.showFileUsages(path));
}

/**
 * Reload from Disk: re-reads the selected folders (and the folders of selected files) and their open documents,
 * and reports what changed below them without the file watcher seeing it, as IDEA's Synchronize does.
 */
export async function reloadFromDisk(nodes: ProjectNode[] = selectedNodes()) {
  const targets = nodes.filter((n) => !n.placeholder);
  if (!targets.length) return;
  const { listings, unavailableRoots } = get();
  const dirs = new Set(targets.map((n) => (n.dir ? n.path : parentOf(n.path))));
  const loaded = [...listings.keys()].filter((p) => [...dirs].some((d) => isSameOrInside(p, d)));
  const missingRoots =
    unavailableRoots.size > 0
      ? [...unavailableRoots].filter((r) => [...dirs].some((d) => isSameOrInside(d, r)) && !listings.has(r))
      : [];
  if (missingRoots.length) await Promise.all(missingRoots.map((r) => loadDir(r, true)));
  const available = targets.filter((n) => !isUnavailablePath(n.path)).map((n) => n.path);
  await Promise.all([reloadLoadedDirs([...loaded, ...dirs]), projectFs(get().root ?? "/").refresh(available)]);
  const files = targets.filter((n) => !n.dir && !isUnavailablePath(n.path)).map((n) => n.path);
  if (files.length) delegate("file.reloadFromDisk", files);
}

export async function deleteSelection(nodes: ProjectNode[] = selectedNodes()) {
  const { root } = get();
  const paths = topLevelPaths(nodes.filter(mutable));
  if (!root || !paths.length) return;
  // Invoked from the tree (or its context menu): give the tree its focus back afterwards.
  const refocus = typeof document !== "undefined" && !!document.activeElement?.closest('[role="tree"], [role="menu"]');
  const top = new Set(paths);
  const folders = nodes.filter((n) => n.dir && top.has(n.path)).length;
  const files = nodes.filter((n) => !n.dir && top.has(n.path)).map((n) => n.path);
  const subpackages = nodes.some((n) => n.subpackages && top.has(n.path));
  // IDEA's Delete dialog: "Safe delete (with usage search)", remembered.
  const searchable = files.length > 0 && files.length <= SAFE_DELETE_MAX_FILES;
  const trash = await hostTrash();
  const permanently = trash === "none";
  const answer = await confirmChecked({
    title: "Delete",
    ok: "Delete",
    // On macOS Cancel has the focus and Delete stays the default; elsewhere Delete has it.
    focusCancel: usePlatform.getState().os === "macos",
    presentation: searchable ? "form" : undefined,
    checkbox: searchable ? "Safe delete (with usage search)" : undefined,
    checked: searchable && safeDeleteEnabled(),
    message: createElement(
      Fragment,
      null,
      deleteQuestion(paths, folders > 0),
      ...[
        // Flattened, the subpackages are rows of their own.
        ...(subpackages ? [tx`Subpackages are deleted too.`] : []),
        ...deleteNotice(trash),
      ].flatMap((line) => [createElement("br"), line]),
    ),
  });
  if (!answer) return;
  if (searchable) {
    try {
      localStorage.setItem(SAFE_DELETE_KEY, String(answer.checked));
    } catch {
      /* storage unavailable */
    }
  }
  if (searchable && answer.checked && !(await safeToDelete(files))) return;
  const rows = visibleNodes();
  const fs = projectFs(root);
  // Snapshots and errors keep path order for Undo.
  const task = beginDelete(paths.length);
  const result = await deleteToTrash(
    paths,
    (p, permanent) => {
      task.start(p);
      return fs.delete(p, permanent);
    },
    permanently,
  ).finally(() => task.finish());
  const deleted = result.deleted.map(({ path, value }) => ({ path, restore: value }));
  const parents = new Set(deleted.map(({ path }) => parentOf(path)));
  const errors = result.failed.map(({ path, error }) => `${nameOf(path)}: ${errorMessage(error)}`);
  if (deleted.length && get().root === root) lastDelete = { root, items: deleted, seq: nextFileOperation() };
  if (errors.length)
    notifications().notify({ level: "error", title: "Some items could not be deleted", body: errors.join("\n") });
  await Promise.all([...parents].map((d) => loadDir(d, true)));
  // Items kept (the permanent delete declined) keep the selection and focus where they were.
  const next = deleted.length
    ? selectionAfterDelete(
        rows,
        deleted.map(({ path }) => path),
      )
    : null;
  if (next) revealPath(next, refocus);
}

/** The last Delete in the Project view and the exact snapshots from that operation. */
let lastDelete: { root: string; items: Array<{ path: string; restore: () => Promise<string[]> }>; seq: number } | null =
  null;

/** Undo in the Project view: reverts the latest delete or move / rename; false when there is none. */
export function undoLastFileOperation(): boolean {
  const move = lastFileRefactoring();
  if (lastDelete && lastDelete.root === get().root && (!move || lastDelete.seq > move.seq)) {
    void undoDelete();
    return true;
  }
  if (!move) return false;
  void undoFileRefactoring();
  return true;
}

/** Restores only entries captured before this Delete. */
export async function undoDelete(): Promise<boolean> {
  const op = lastDelete;
  if (!op || get().root !== op.root) return false;
  lastDelete = null;
  const failed = new Set<string>();
  const parents = new Set<string>();
  let restored: string | undefined;
  for (const { path, restore } of op.items) {
    if (get().root !== op.root) break;
    try {
      // oxlint-disable-next-line no-await-in-loop -- restores run in order and stop as soon as the project changes
      const skipped = await restore();
      for (const skippedPath of skipped) failed.add(skippedPath);
      if (!restored && !skipped.includes(path)) restored = path;
    } catch {
      failed.add(path);
    }
    parents.add(parentOf(path));
  }
  if (get().root !== op.root) return false;
  await Promise.all([...parents].map((d) => loadDir(d, true)));
  if (restored) revealPath(restored, true);
  const names = [...failed].join("\n");
  if (failed.size)
    notifications().notify({
      level: "warning",
      title: "Some items could not be restored",
      body: tx`Check the system Trash for these items. ${names}`,
      key: "project.undoDelete",
    });
  return !failed.size;
}

// ---------------------------------------------------------------------------
// Clipboard / move / copy

export function copySelection(cut: boolean, nodes?: ProjectNode[]) {
  const paths = topLevelPaths(
    (nodes ?? selectedNodes()).filter((n) => (cut ? mutable(n) : !n.root && !n.group && !isUnavailablePath(n.path))),
  );
  if (!paths.length) return;
  // Remote paths are useful as text, but do not name files on the client.
  const remote = isRemoteWindow();
  const osWrite = (async () => {
    if (!remote) return osClipboard().setFiles(paths);
    await writeClipboardText(paths.join("\n"));
    return true;
  })().catch(() => false);
  setClipboard({ paths, cut, remote, osWrite });
}

/** Paste availability is cached while menus render. Only Paste parses text as Java. */
let osCanPaste = false;

let refreshing: Promise<void> | null = null;

/**
 * Keeps Paste enabled for what Explorer copied; called when the window gains focus. A focus
 * while a refresh is still reading (restoring a window fires several) joins that refresh.
 */
export function refreshOsClipboard(): Promise<void> {
  refreshing ??= readOsClipboard("focus")
    .then(() => undefined)
    // A busy clipboard is not evidence that the user's copy has changed.
    .catch(() => undefined)
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

async function readOsClipboard(reason: "focus" | "paste"): Promise<string[] | null> {
  const { clipboard } = get();
  const handedOff = await clipboard?.osWrite;
  // Requesting data can block on another app. Focus needs only the advertised
  // types unless we must compare file URLs with a successful Copy/Cut.
  const os = osClipboard();
  const needPaths = reason === "paste" || handedOff;
  const [external, files, image, text] = await Promise.all([
    needPaths ? os.files() : [],
    !needPaths && os.hasFiles(),
    os.hasImage(),
    os.hasText(),
  ]);
  // A newer Copy/Cut owns the state if this read (or its hand-off) was delayed.
  if (get().clipboard !== clipboard) return null;
  osCanPaste = external.length > 0 || files || image || text;
  // Our remote text write removes file URLs, so any files were copied later.
  // A failed write leaves ownership uncertain; retain the remote copy then.
  if (handedOff && (clipboard?.remote ? external.length > 0 : !sameFiles(external, clipboard?.paths)))
    setClipboard(null);
  return external;
}

export function canPaste(): boolean {
  return !!get().clipboard?.paths.length || osCanPaste;
}

/**
 * Paste: cut items go through the Move dialog, copied ones through the Copy
 * dialog (IDEA). Files copied in Explorer paste as copies; an image (a
 * screenshot) is saved as `img.png`.
 */
export async function paste(target = targetFolder()) {
  if (!target || isReadOnlyPath(target)) return;
  let external: string[] = [];
  try {
    const files = await readOsClipboard("paste");
    if (files === null) return;
    external = files;
  } catch (e) {
    if (!get().clipboard?.paths.length) {
      fail(tx("Cannot access the clipboard"), e);
      return;
    }
  }
  const { clipboard } = get();
  // The last copy is the one the user expects to paste, so another app's files
  // win over ours — unless they are the copy we handed to the OS ourselves.
  if (!clipboard?.remote && external.length && !sameFiles(external, clipboard?.paths))
    return pasteFromOsClipboard(external, target);
  if (!clipboard?.paths.length) {
    if (await pasteImage(target)) return;
    if (await pasteJavaCode(target)) return;
    notifications().notify({ level: "info", title: "No files on the clipboard" });
    return;
  }
  const isDir = (p: string) =>
    get().listings.has(p) || currentModel().byKey.get(currentModel().keyOfPath.get(p) ?? p)?.dir === true;
  const single = clipboard.paths.length === 1 && isDir(clipboard.paths[0]!);
  if (!clipboard.cut) return openCopyDialogFor(clipboard.paths, target, single);
  const paths = clipboard.paths.filter((p) => parentOf(p) !== target);
  if (!paths.length) return;
  openMoveDialogFor(paths, target, single, () => {
    if (get().clipboard === clipboard) setClipboard(null);
  });
}

/**
 * Java code on the clipboard becomes `<Class>.java` in `target`, declaring the folder's package
 * inside a source root, and opens (IDEA's Java file paste). Asks before replacing a file of that
 * name. False when the clipboard holds no Java type.
 */
async function pasteJavaCode(target: string): Promise<boolean> {
  const raw = await readClipboardPlainText().catch(() => "");
  if (raw.length > 1_000_000) return false;
  const text = raw.replace(/\r\n?/g, "\n");
  const { pastedJavaClass, withJavaPackage } = await import("./javaPaste");
  const className = pastedJavaClass(text);
  if (!className) return false;
  const name = `${className}.java`;
  const root = get().root ?? target;
  const pkg = javaPackageAt(target === root ? "" : relativePath(root, target), currentRoots());
  const path = joinPath(target, name);
  await loadDir(target);
  const exists = (get().listings.get(target) ?? []).some((e) => e.name === name);
  const trash = exists ? await hostTrash() : "trash";
  if (
    exists &&
    !(await confirm({
      title: tx("Paste"),
      message: withLine(tx`File '${name}' already exists. Do you want to overwrite it?`, overwriteNotice(trash)),
      ok: "Overwrite",
    }))
  )
    return true;
  const fs = projectFs(root);
  const create = async () => {
    await fs.createFileBytes(path, new TextEncoder().encode(pkg === null ? text : withJavaPackage(text, pkg)));
    return [];
  };
  try {
    if ((await (exists ? replaceFile(path, create, trash) : create())) === null) return true;
  } catch (e) {
    fail(tx`Cannot paste ${name}`, e);
    return true;
  }
  await loadDir(target, true);
  revealPath(path, true);
  await maybeEditorService()?.openFile(path, { focus: true });
  return true;
}

/**
 * Saves the clipboard's image in `target` as `img.png`, or `img_1.png`, `img_2.png`
 * … when taken, and selects it. False when the clipboard holds no image.
 */
async function pasteImage(target: string): Promise<boolean> {
  let png: Uint8Array | null;
  try {
    png = await osClipboard().image();
  } catch (e) {
    fail(tx("Cannot access the clipboard"), e);
    return true;
  }
  if (!png) return false;
  await loadDir(target);
  const taken = new Set((get().listings.get(target) ?? []).map((e) => e.name));
  for (let i = 0; ; i++) {
    const name = i ? `img_${i}.png` : "img.png";
    if (taken.has(name)) continue;
    const path = joinPath(target, name);
    try {
      // oxlint-disable-next-line no-await-in-loop -- names are tried one at a time; alreadyExists selects the next name
      await projectFs(get().root ?? target).createFileBytes(path, png);
    } catch (e) {
      // Created since the listing was read: take the next name.
      if (e instanceof IpcError && e.kind === "alreadyExists") continue;
      fail(tx`Cannot paste the image into ${name}`, e);
      return true;
    }
    // oxlint-disable-next-line no-await-in-loop -- the listing is refreshed before revealing the successfully saved image
    await loadDir(target, true);
    revealPath(path, true);
    return true;
  }
}

/** Pasting from Explorer copies, whatever the source: never a move or a refactoring. */
async function pasteFromOsClipboard(paths: string[], target: string) {
  await transfer(paths, target, "copy", undefined, "clipboard");
}

/** The same files, as the clipboard keeps them (`/`-separated, any order). */
function sameFiles(files: string[], paths: string[] | undefined): boolean {
  if (!paths || files.length !== paths.length) return false;
  const caseInsensitive = caseInsensitiveOs(usePlatform.getState().os);
  const key = (list: string[]) =>
    list
      .map((p) => (caseInsensitive ? p.toLowerCase() : p))
      .sort()
      .join("\n");
  return key(files) === key(paths);
}

function openCopyDialogFor(
  paths: string[],
  target: string,
  dir?: boolean,
  options: { forceOpenInEditor?: boolean; localCopyName?: string } = {},
) {
  if (!paths.length) return;
  void loadDir(target);
  openFileRefactorDialog({
    kind: "copy",
    paths,
    target,
    dir,
    forceOpenInEditor: options.forceOpenInEditor ?? false,
    initialName: options.localCopyName,
    copy: async (to, name, openInEditor) => {
      // A file pasted from the OS still comes from disk, even if an editor has unsaved changes.
      const first = options.localCopyName
        ? await transfer(paths, to, "copy", name ?? undefined, "local")
        : await copyDialogPaths(paths, to, name, dir);
      if (typeof first === "string" && openInEditor) void openFile(first, { focus: true });
      return !!first;
    },
  });
}

/** A single open file is copied from its document buffer; closed files keep the filesystem copy path. */
async function copyDialogPaths(
  paths: string[],
  target: string,
  name: string | null,
  dir?: boolean,
): Promise<string | boolean> {
  const source = !dir && paths.length === 1 ? paths[0]! : null;
  if (!source) return transfer(paths, target, "copy", name ?? undefined);
  const to = joinPath(target, name ?? nameOf(source));
  try {
    const copied = await maybeEditorService()?.copyAs?.(source, to);
    if (copied === undefined || copied === null) return transfer(paths, target, "copy", name ?? undefined);
    if (!copied) return false;
    notifyFileOperation({ kind: "created", paths: [to] });
    // Preserve the Copy dialog's Java class rename for buffer-backed copies too.
    await renameCopiedJavaType(source, to).catch(() => undefined);
    await loadDir(target, true);
    expandFolder(target);
    revealPath(to, false);
    return to;
  } catch (e) {
    fail("Some items could not be copied", e);
    return false;
  }
}

/**
 * Replaces the file at `path` with what `write` puts there. The old file goes to the Trash and Local
 * History, like any delete, and comes back when `write` fails or reports what it skipped. A host
 * without a Trash (the Overwrite question said so) deletes it permanently; when the Trash refuses it,
 * the user decides, and `null` means the old file was kept.
 */
async function replaceFile(
  path: string,
  write: () => Promise<string[]>,
  trash: TrashSupport,
): Promise<string[] | null> {
  const fs = projectFs(get().root ?? "/");
  const { deleted, failed } = await deleteToTrash(
    [path],
    (p, permanently) => fs.delete(p, permanently),
    trash === "none",
  );
  if (failed[0]) throw failed[0].error;
  const restore = deleted[0]?.value;
  if (!restore) return null;
  let written = false;
  try {
    const skipped = await write();
    written = !skipped.length;
    return skipped;
  } finally {
    const lost = written ? [] : await restore().catch(() => [path]);
    if (lost.length) {
      const names = lost.join("\n");
      notifications().notify({
        level: "warning",
        title: "Some items could not be restored",
        body: tx`Check the system Trash for these items. ${names}`,
      });
    }
  }
}

type ConflictChoice = "overwrite" | "skip" | "copy";

/**
 * A file dropped or pasted from outside the project whose name is taken in `target`: replace
 * the existing one, skip it, or keep both under a new name (`Foo copy.kt`). A folder can't
 * be overwritten. `null` cancels the rest of the import.
 */
async function askNameConflict(
  name: string,
  target: string,
  dir: boolean,
  more: boolean,
  trash: TrashSupport,
): Promise<{ choice: ConflictChoice; all: boolean } | null> {
  const folder = nameOf(target) || target;
  const r = await ask({
    title: dir ? "Folder Already Exists" : "File Already Exists",
    body: withLine(tx`${name} already exists in ${folder}.`, dir ? null : overwriteNotice(trash)),
    icon: "warning",
    buttons: [
      ...(dir ? [] : [{ id: "overwrite", label: "Overwrite" }]),
      { id: "skip", label: "Skip" },
      { id: "copy", label: "Create Copy", primary: true },
    ],
    checkbox: more ? "Do this for the other conflicts" : undefined,
  });
  return r.button === "overwrite" || r.button === "skip" || r.button === "copy"
    ? { choice: r.button, all: r.checked }
    : null;
}

/**
 * Moves or copies `paths` into `target`. Copies take `name` (a single item) or
 * get a non-conflicting name (`Foo copy.kt`); moves refuse to overwrite. Files
 * from outside the project (`local`) whose name is taken ask first: overwrite,
 * skip or keep both. Pasting a single item back into its folder opens Copy.
 * Returns whether anything changed (for copies: the first copy's path).
 */
export async function transfer(
  paths: string[],
  target: string,
  mode: "move" | "copy",
  name?: string,
  source: "project" | "local" | "clipboard" = "project",
): Promise<string | boolean> {
  if (isReadOnlyPath(target)) return false;
  paths = assetPaths(paths);
  if (mode === "move") return moveInto(paths, target);
  const { root } = get();
  if (!root) return false;
  const fs = projectFs(root);
  await loadDir(target);
  const caseInsensitive = caseInsensitiveOs(hostOs());
  const taken = new Set(siblingsOf(target).map((n) => (caseInsensitive ? n.toLowerCase() : n)));
  const hasName = (n: string) => taken.has(caseInsensitive ? n.toLowerCase() : n);
  const metadata = assetMetadata(get());
  const suffix = metadata && isSameOrInside(target, metadata.assets) ? metadata.suffix : null;
  const isTaken = (n: string) => hasName(n) || (!!suffix && hasName(n + suffix));
  const touched = new Set<string>([target]);
  const errors: string[] = [];
  let first: string | null = null;
  const newName = name;
  const local = source !== "project";
  const upload = local && isRemoteWindow();
  const ask = local && !(paths.length === 1 && newName);
  const conflicts = ask ? paths.filter((p) => isTaken(nameOf(p))) : [];
  const own = new Set<string>();
  // A client path that reads like a remote project's names another machine's file.
  if (!upload)
    await Promise.all(
      conflicts.map(async (p) => {
        if (await fs.sameFile(p, joinPath(target, nameOf(p))).catch(() => false)) own.add(p);
      }),
    );
  // An OS path may be an alias or outside the tree. Use the entry in the destination.
  const existing = (name: string) =>
    get()
      .listings.get(target)
      ?.find((e) => (caseInsensitive ? e.name.toLowerCase() === name.toLowerCase() : e.name === name));
  if (source === "clipboard" && paths.length === 1 && own.has(paths[0]!)) {
    const name = nameOf(paths[0]!);
    const dir = existing(name)?.kind === "dir";
    openCopyDialogFor(paths, target, dir, { localCopyName: uniqueName(name, isTaken, dir) });
    return false;
  }
  let conflictsLeft = conflicts.length - own.size;
  const trash: TrashSupport = conflictsLeft > 0 ? await hostTrash() : "trash";
  let forAll: ConflictChoice | null = null;
  const copies: { from: string; to: string; dir: boolean }[] = [];
  const task = upload ? beginLocalImport() : beginCopy(paths.length);
  try {
    for (const src of paths) {
      if (task.cancelled) break;
      const name = nameOf(src);
      if (!upload && isSameOrInside(target, src) && target !== parentOf(src) && src !== target) {
        errors.push(`${name}: cannot copy a folder into itself`);
        continue;
      }
      const srcIsDir =
        get().listings.has(src) || currentModel().byKey.get(currentModel().keyOfPath.get(src) ?? src)?.dir === true;
      let finalName = paths.length === 1 && newName ? newName : uniqueName(name, isTaken, srcIsDir);
      let replace = false;
      if (ask && isTaken(name) && !own.has(src)) {
        conflictsLeft--;
        const folder = existing(name)?.kind !== "file";
        let choice: ConflictChoice | null = forAll;
        if (!choice) {
          // oxlint-disable-next-line no-await-in-loop -- one question per conflicting file, in order
          const answer = await askNameConflict(name, target, folder, conflictsLeft > 0, trash);
          if (!answer) break;
          choice = answer.choice;
          if (answer.all) forAll = choice;
        }
        if (choice === "skip") continue;
        // A folder is never overwritten: "for all" keeps both instead.
        replace = choice === "overwrite" && !folder;
        if (replace) finalName = name;
      }
      const to = joinPath(target, finalName);
      try {
        if (local) {
          const write = () => fs.importLocal(src, to, task);
          // oxlint-disable-next-line no-await-in-loop -- cancellation is checked per source; each import feeds the taken-name set
          const skipped = await (replace ? replaceFile(to, write, trash) : write());
          // Kept when asked to delete it permanently.
          if (skipped === null) continue;
          errors.push(...skipped);
          if (replace && skipped.length) continue;
        } else {
          copies.push({ from: src, to, dir: srcIsDir });
        }
        taken.add(caseInsensitive ? finalName.toLowerCase() : finalName);
        if (local) first ??= to;
      } catch (e) {
        if (isCancelled(e)) break;
        errors.push(`${name}: ${errorMessage(e)}`);
      }
    }
    if (copies.length && !task.cancelled) {
      const failed = await fs.copyAll(
        copies.map(({ from, to }) => ({ from, to })),
        task,
      );
      for (const [i, { from, to, dir }] of copies.entries()) {
        const error = failed[i];
        if (error) {
          if (error.kind !== "cancelled") errors.push(`${nameOf(from)}: ${error.message}`);
          continue;
        }
        // oxlint-disable-next-line no-await-in-loop -- one copied type is renamed at a time
        if (!dir) await renameCopiedJavaType(from, to).catch(() => undefined);
        first ??= to;
      }
    }
  } catch (e) {
    if (!isCancelled(e)) errors.push(errorMessage(e));
  } finally {
    task.finish();
  }
  if (errors.length)
    notifications().notify({ level: "error", title: "Some items could not be copied", body: errors.join("\n") });
  await Promise.all([...touched].map((d) => loadDir(d, true)));
  if (first) {
    expandFolder(target);
    revealPath(first, false);
  }
  return first ?? false;
}

/**
 * Moves `paths` into `target` as one Move refactoring (references updated with
 * the options last used in the Move dialog). Refuses to overwrite.
 */
async function moveInto(paths: string[], target: string): Promise<boolean> {
  if (isReadOnlyPath(target)) return false;
  paths = assetPaths(paths).filter((p) => !isReadOnlyPath(p));
  if (!paths.length) return false;
  await loadDir(target);
  const caseInsensitive = caseInsensitiveOs(hostOs());
  const taken = new Set(siblingsOf(target).map((n) => (caseInsensitive ? n.toLowerCase() : n)));
  const errors: string[] = [];
  const moves: { from: string; to: string }[] = [];
  for (const src of paths) {
    const name = nameOf(src);
    if (parentOf(src) === target) continue;
    if (isSameOrInside(target, src)) errors.push(`${name}: cannot move a folder into itself`);
    else if (taken.has(caseInsensitive ? name.toLowerCase() : name))
      errors.push(`${name}: already exists in ${nameOf(target) || target}`);
    else moves.push({ from: src, to: joinPath(target, name) });
  }
  if (errors.length)
    notifications().notify({ level: "error", title: "Some items could not be moved", body: errors.join("\n") });
  if (!moves.length) return false;
  const status = await runFileRefactoring(moves, rememberedOptions("move"), "Move");
  if (status !== "done") return false;
  await refreshMovedFolders(moves);
  return true;
}

/** Drag & drop inside the tree: the Move dialog (or a confirmed copy with ⌥). */
export async function dropPaths(paths: string[], target: string, copy: boolean) {
  if (isReadOnlyPath(target)) return;
  const movable = topLevelPaths(
    paths
      .map((p) => currentModel().byKey.get(currentModel().keyOfPath.get(p) ?? p))
      .filter(
        (n): n is ProjectNode =>
          !!n &&
          !n.root &&
          !n.group &&
          !n.placeholder &&
          !n.virtualFolder &&
          !n.member &&
          !isUnavailablePath(n.path) &&
          (copy || (!n.readOnly && !isReadOnlyPath(n.path))),
      ),
  ).filter((p) => copy || parentOf(p) !== target);
  if (!movable.length) return;
  // IDEA opens the Move refactoring dialog for drops inside the project.
  if (!copy) {
    const node =
      movable.length === 1 ? currentModel().byKey.get(currentModel().keyOfPath.get(movable[0]!) ?? "") : undefined;
    return openMoveDialogFor(movable, target, node?.dir);
  }
  const node =
    movable.length === 1 ? currentModel().byKey.get(currentModel().keyOfPath.get(movable[0]!) ?? "") : undefined;
  openCopyDialogFor(movable, target, node?.dir);
}

/** Files dropped from the OS: copied into `target` (never moved). */
export async function importExternal(paths: string[], target: string) {
  const { root } = get();
  if (!root || !paths.length || isReadOnlyPath(target)) return;
  // The OS reports Windows paths as `E:\\dir\\file`; entries are named from `/`-separated paths.
  paths = paths.map(ipcPath);
  if (isRemoteWindow()) return void (await transfer(paths, target, "copy", undefined, "local"));
  const inside = paths.filter((p) => isSameOrInside(p, root));
  const outside = paths.filter((p) => !isSameOrInside(p, root));
  if (inside.length) await dropPaths(inside, target, false);
  if (outside.length) await transfer(outside, target, "copy", undefined, "local");
}

// ---------------------------------------------------------------------------
// Paths / external

export function pathsFor(kind: PathKind, nodes: ProjectNode[] = selectedNodes()): string[] {
  const { root } = get();
  const project = useProject.getState().project;
  return nodes
    .map((n) => pathToCopy(kind, n.path, project ? (projectFolder(project, n.path)?.root ?? null) : root))
    .filter((p): p is string => p !== null);
}

export async function copyPaths(kind: PathKind, nodes: ProjectNode[] = selectedNodes()) {
  await copyText(pathsFor(kind, nodes).join("\n"));
}

/** IDEA's Reference of each node: `com.example.App` for `App.java`, the package for a folder. */
export function referencesFor(nodes: ProjectNode[] = selectedNodes()): string[] {
  const root = useProject.getState().project?.root;
  const roots = currentRoots();
  return nodes
    .map((n) =>
      root && n.path !== root && isSameOrInside(n.path, root)
        ? javaReference(relativePath(root, n.path), n.dir, roots)
        : null,
    )
    .filter((r): r is string => r !== null);
}

export async function copyReferences(nodes: ProjectNode[] = selectedNodes()) {
  await copyText(referencesFor(nodes).join("\n"));
}

function javaReference(rel: string, dir: boolean, roots: ReturnType<typeof currentRoots>): string | null {
  if (!dir && !rel.endsWith(".java")) return null;
  const name = javaPackageAt(dir ? rel : rel.slice(0, -".java".length), roots);
  // Every segment a Java identifier: leaves out `package-info.java` and folders like `my-app`.
  return name && /^[\p{L}_$][\p{L}\p{N}_$]*(\.[\p{L}_$][\p{L}\p{N}_$]*)*$/u.test(name) ? name : null;
}

async function copyText(text: string) {
  if (!text) return;
  try {
    await writeClipboardText(text);
    void executeAction("editor.showHint", { text: tx`Copied ${text}` });
  } catch (e) {
    fail(tx("Cannot access the clipboard"), e);
  }
}

/**
 * The path the local OS's file manager can open: library entries are replaced
 * by their archive, and in a WSL session the node paths are inside the distro
 * (`/home/…`), which `revealItemInDir` reads as local paths — translate them
 * to `\\wsl.localhost\<distro>\…` UNC shares.
 */
export function revealablePath(path: string): string {
  return fileManagerPath(archiveContainerPath(path) ?? path);
}

/** For a reveal invoked where the menus hide it (shortcut, Search Everywhere) in an SSH or dev-container window. */
export function notifyRevealUnavailable() {
  const fileManager = txPart(fileManagerName());
  notifications().notify({ level: "warning", title: tx`Remote project files cannot be shown in ${fileManager}` });
}

/**
 * Reveal targets of a selection, split by origin: real files/folders first,
 * then the archives behind External Libraries entries. A path selected both
 * as a jar and as a class inside it counts once, and belongs to the library
 * group. Groups are revealed separately so a mixed selection never hands the
 * OS a virtual entry alongside real files.
 */
export function revealTargets(nodes: readonly ProjectNode[]): string[][] {
  const archiveByPath = new Map<string, boolean>();
  for (const node of nodes) {
    const container = archiveContainerPath(node.path);
    const target = container ?? node.path;
    archiveByPath.set(target, (archiveByPath.get(target) ?? false) || container !== null);
  }
  const real: string[] = [];
  const library: string[] = [];
  for (const [path, fromArchive] of archiveByPath) (fromArchive ? library : real).push(path);
  return [real, library].filter((group) => group.length > 0);
}

export async function revealInFinder(nodes: ProjectNode[] = selectedNodes()) {
  if (!canRevealInFileManager()) return notifyRevealUnavailable();
  let failed = false;
  let failure: unknown;
  for (const group of revealTargets(nodes)) {
    try {
      // Each group has already been mapped to real paths; the platform layer
      // repeats the mapping for direct callers and applies OS path syntax.
      // oxlint-disable-next-line no-await-in-loop -- reveal real files before library archives
      await revealInFileManager(group);
    } catch (e) {
      if (!failed) {
        failed = true;
        failure = e;
      }
    }
  }
  if (failed) {
    const fileManager = txPart(fileManagerName());
    fail(tx`Cannot reveal in ${fileManager}`, failure);
  }
}

/** Opens each selected file with the application the OS associates with it. */
export async function openWithAssociatedApp(nodes: ProjectNode[] = selectedNodes()) {
  for (const file of nodes.filter((n) => !n.dir && !n.placeholder)) {
    // oxlint-disable-next-line no-await-in-loop -- stop at the first file the OS cannot open
    if (!(await openWithSystemApp(file.path))) {
      notifications().notify({ level: "error", title: tx`Cannot open ${nameOf(file.path)} with its application` });
      return;
    }
  }
}

export function folderOf(node: ProjectNode | null = leadNode()): string | null {
  return targetFolder(node);
}

/** Runs another feature's action if it is registered; returns whether it exists. */
export function delegate(id: string, arg: unknown): boolean {
  if (!getAction(id)) return false;
  void executeAction(id, arg);
  return true;
}

/**
 * Reformat Code (⌥⌘L) for project view nodes: a single file is reformatted at once,
 * a directory or several nodes open the Reformat Code dialog. False when nothing applies.
 */
export function reformatNodes(nodes: readonly ProjectNode[]): boolean {
  const targets = nodes.filter((n) => !n.group && !n.readOnly && !isReadOnlyPath(n.path) && !isUnavailablePath(n.path));
  if (!targets.length) return false;
  if (targets.length === 1 && !targets[0]!.dir) return delegate("code.reformatFile", { path: targets[0]!.path });
  return delegate("code.reformatFiles", {
    files: targets.filter((n) => !n.dir).map((n) => n.path),
    directories: targets.filter((n) => n.dir).map((n) => n.path),
  });
}
