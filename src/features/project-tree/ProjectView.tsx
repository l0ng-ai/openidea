/**
 * The Project tool window: a virtualized, lazily loaded file tree with VCS
 * colours (file decorations), inline create / rename, drag & drop moves,
 * OS file drops and keyboard file operations.
 */
import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent as ReactClipboardEvent,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import type { FileEntry } from "@/bindings";
import {
  isLibraryPath,
  libraryNavigationOrigin,
  markLibraryFile,
  revealRange,
  takeCodeNavigationTarget,
  useEditorRegistry,
} from "@/editor/api";
import { useDocMeta } from "@/editor/core/model/docMeta";
import { closeFilePreview, openPopup } from "@/editor/lsp/popupStore";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { formatDateTime } from "@/platform/dateFormat";
import { tx, useTxTemplate } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { canDragOut, canDragOutRemote, dragOut, dragOutRemote, isDraggingOut } from "@/platform/dragOut";
import { nativeDropPoint } from "@/platform/nativeDrop";
import { rootFor, validateProjectStructure, type RootFolder } from "@/platform/languageSettings";
import { useBuildPresentation } from "@/platform/projectPresentation";
import { useDetectedRoots, useEffectiveRoots, useProjectRoots } from "@/platform/projectRoots";
import { isMacHost, macStroke, shortcutLabel, strokeOf } from "@/platform/keymap";
import {
  OWNS_FILE_DROP,
  getFileDecoration,
  maybeEditorService,
  opensExternally,
  menuGroupItems,
  prepareMenuGroups,
  usePaneShown,
  documentLabel,
  useDocumentLabels,
  useFileDecoration,
  useFileDecorations,
  useFileIconThumbnail,
  type DecorationSegment,
} from "@/workbench/contributions";
import { useFileColors } from "@/workbench/fileColors";
import {
  FILES_DRAG,
  REMOTE_FILES_DRAG,
  HighlightedText,
  Icon,
  Popup,
  beginDrag,
  dragSession,
  registerDropTarget,
  watchWindowLeave,
  Tree,
  acquirePopup,
  fileIconName,
  hasIcon,
  useFileIconRevision,
  folderIconName,
  themedFolderIconName,
  showContextMenu,
  SymbolBadge,
  T,
  type DragSession,
  type IconName,
  type MenuItem,
  type TreeHandle,
  type TreeRowState,
  type WindowLeaveWatch,
} from "@/ui";
import { badgeKind } from "@/ui/symbolKind";
import { projectScopeForPath } from "@/ui/folderPresentation";
import { isConfiguredLibraryDirectory, prepareLibraryTargets } from "./addLibrary";
import { contextMenuItems, newMenuItems, prepareNewMenu, projectViewMenuGroupContext } from "./contextMenu";
import { openNewPopup } from "./newPopupModel";
import {
  applyOutline,
  findNestedSymbol,
  findOuterSymbol,
  isNestedClassEntry,
  nestedClasses,
  nestedClassTree,
  type NestedClass,
} from "./classNesting";
import { lspRequest, withDocument } from "@/features/code-insight/ipc";
import { isArchivePath } from "@/platform/paths";
import { isVirtualUri } from "@/platform/virtualDocs";
import { isClassFile } from "@/platform/classFiles";
import { classKindIcon, presentationBadge, presentationIcon, useJvmPresentation } from "@/ui/filePresentation";
import { useClassKind } from "@/ui/classKinds";
import {
  isModuleFolder,
  moduleFolderIcon,
  useProjectPresentation,
  type BuildPresentation,
} from "@/platform/projectPresentation";
import { projectLocation, useRemote } from "@/platform/remote";
import { relativePath, useProject } from "@/platform/project";
import { folderKind } from "./folderKind";
import { PROJECT_TYPES, projectTypeFolderBadge } from "@/ui/projectType";
import { useHomeDir } from "./home";
import {
  archiveRoot,
  compareNames,
  isArchiveNode,
  keyLike,
  fileMemberNodes,
  memberNodes,
  nodeKeyFor,
  pathOfKey,
  PLACEHOLDER_SUFFIX,
  visibleInfo,
  type ProjectNode,
} from "./model";
import { jdkSourceCoordinates, resolveJdkSource } from "./jdkSource";
import {
  cancelEditing,
  checkEditingName,
  commitEditing,
  dropPaths,
  importExternal,
  leadNode,
  openFile,
  refreshOsClipboard,
  targetFolder,
  undoLastFileOperation,
} from "./operations";
import {
  isInside,
  isSameOrInside,
  isJavaIdentifier,
  nameOf,
  parentOf,
  relativeTo,
  splitExtension,
  tildify,
} from "./paths";
import {
  VIEW_MODES,
  autoExpand,
  clearRevealRequest,
  explainHiddenPath,
  isPathUnavailable,
  isReadOnlyPath,
  isUnavailablePath,
  loadDir,
  loadVisibleDirs,
  loadOutline,
  previewTabEnabled,
  reloadLoadedDirs,
  revealPath,
  segmentTarget,
  selectModel,
  setDropTarget,
  setExpanded,
  toggleExpanded,
  setSelection,
  useProjectTree,
  type Editing,
} from "./store";
import { ancestorsInTree } from "./projectViewProjection";
import { UnityNotice } from "./UnityNotice";
import styles from "./ProjectView.module.css";
import { webResourceRoots } from "@/platform/projectFacets";

function onClipboard(e: ReactClipboardEvent<HTMLDivElement>, action: string) {
  // Inline editors (rename, new file) keep native clipboard behaviour.
  if ((e.target as HTMLElement).closest("input, textarea")) return;
  e.preventDefault();
  void executeAction(action);
}

/**
 * Jumps a nested library class row to its declaration: resolve the outer class
 * to the source the server actually holds (a real file or a `jdt://` document),
 * find the nested type by name in that document's outline, and reveal it there.
 * Falls back to opening the inner class file when either step is unavailable.
 */
export async function revealNestedClass(
  node: ProjectNode,
  options: { preview?: boolean; focus?: boolean } = {},
): Promise<void> {
  if (node.classChild && node.classOuterPath && node.member) {
    try {
      const target = await call(commands.lspResolveClassFile(node.classOuterPath));
      const outline = await withDocument(target, (doc) => lspRequest(() => commands.docOutline(doc)));
      const symbol = findNestedSymbol(outline, node.classChain ?? [node.member.name]);
      if (symbol) {
        // A resolved source can be a real file on disk; keep it read-only like its class.
        if (isLibraryPath(node.classOuterPath) && !isVirtualUri(target)) markLibraryFile(target);
        await revealRange(target, { start: symbol.selection_range.start }, options);
        return;
      }
    } catch {
      // No resolved source / outline: fall through to the class file below.
    }
  }
  if (node.member) await revealRange(node.path, { start: node.member.selection_range.start }, options);
  else await openFile(node.path, options);
}

/**
 * Opens a project-tree row. A library class (including the outer file of a
 * nested row) lands on its own declaration: without an explicit selection the
 * editor keeps the caret from a previously opened nested row in the same tab.
 */
export async function openClassRow(
  node: ProjectNode,
  options: { preview?: boolean; focus?: boolean } = {},
): Promise<void> {
  if (node.classChild) return revealNestedClass(node, options);
  if (!node.member && isClassFile(node.path) && (node.readOnly || isReadOnlyPath(node.key))) {
    try {
      const target = await call(commands.lspResolveClassFile(node.path));
      const outline = await withDocument(target, (doc) => lspRequest(() => commands.docOutline(doc)));
      const symbol = findOuterSymbol(outline, nameOf(node.path).replace(/\.class$/i, ""));
      if (isLibraryPath(node.path) && !isVirtualUri(target)) markLibraryFile(target);
      await revealRange(target, { start: symbol?.selection_range.start ?? { line: 0, col: 0 } }, options);
      return;
    } catch {
      // Resolution may be unavailable; still reset the caret below.
    }
    await revealRange(node.path, { start: { line: 0, col: 0 } }, options);
    return;
  }
  // A JDK source row is a `src.zip!` virtual path with no language server attached. Resolve it
  // to the document the Java server indexes so Go to Definition works across the whole JDK.
  // First reuse the class-file resolution that already makes Maven library classes navigable:
  // java-analyzer indexes JDK src.zip sources and answers `classFile` with a materialized
  // source document. jdtls may reject a `.java` entry, so fall back to workspace symbols.
  if (!node.member && jdkSourceCoordinates(node.path)) {
    try {
      const target = await call(commands.lspResolveClassFile(node.path));
      const outline = await withDocument(target, (doc) => lspRequest(() => commands.docOutline(doc)));
      const symbol = findOuterSymbol(outline, jdkSourceCoordinates(node.path)!.simple);
      if (!isVirtualUri(target)) markLibraryFile(target);
      await revealRange(target, { start: symbol?.selection_range.start ?? { line: 0, col: 0 } }, options);
      return;
    } catch {
      // No class-file resolution (e.g. jdtls on a `.java` entry, or no server): try symbols.
    }
    const target = await resolveJdkSource(node.path);
    if (target && target.path !== node.path) {
      if (!isVirtualUri(target.path)) markLibraryFile(target.path);
      await revealRange(target.path, { start: { line: target.line, col: target.col } }, options);
      return;
    }
  }
  if (node.member) await revealRange(node.path, { start: node.member.selection_range.start }, options);
  else await openFile(node.path, options);
}

/** The mounted tree, for actions that move focus into it. */
export const treeHandle: { current: TreeHandle | null } = { current: null };

/** ⌘N in the project view: IDEA's "New" popup under the selected row. */
export function showNewPopup(): boolean {
  const folder = targetFolder();
  const node = leadNode();
  if (!folder || isReadOnlyPath(folder) || node?.readOnly || node?.group) return false;
  const lead = treeHandle.current?.leadKey();
  const row = lead ? document.querySelector<HTMLElement>(`[data-project-key="${CSS.escape(lead)}"]`) : null;
  const rect = (
    row ?? document.querySelector<HTMLElement>('[data-project-view] [role="tree"]')
  )?.getBoundingClientRect();
  if (!rect) return false;
  openNewPopup({ x: rect.left + 24, y: rect.bottom }, newMenuItems(folder));
  return true;
}

/** Space in the Project tree: read one selected file without opening an editor tab. */
export function showQuickPreview(path?: string): boolean {
  const state = useProjectTree.getState();
  const model = selectModel(state);
  const key = path ? model.keyOfPath.get(path) : state.lead;
  const node = key ? model.byKey.get(key) : path ? null : leadNode();
  if (!node || node.dir || node.placeholder || node.member || (!path && state.selected.size !== 1)) return false;
  const row = [...document.querySelectorAll<HTMLElement>("[data-project-view] [data-project-key]")].find(
    (el) => el.dataset.projectKey === node.key,
  );
  const rect = (
    row ?? document.querySelector<HTMLElement>('[data-project-view] [role="tree"]')
  )?.getBoundingClientRect();
  if (!rect) return false;
  openPopup({ kind: "filePreview", path: node.path, anchor: { x: rect.right + 4, y: rect.top } });
  return true;
}

const getKey = (n: ProjectNode) => n.key;
const decoratedLabel = (n: ProjectNode, fallback = n.label) =>
  n.placeholder || n.member || n.virtualFolder ? n.label : (getFileDecoration(n.path)?.label ?? fallback);

function iconFor(
  node: ProjectNode,
  roots: readonly RootFolder[],
  root: string | null,
  build: BuildPresentation,
  detected: readonly RootFolder[],
  expanded: boolean,
  holdsOpen: boolean,
  libraryDir: boolean,
  webRoots: readonly string[],
): string {
  if (node.placeholder) return node.placeholder === "dir" ? "folder" : "file";
  if (node.virtualFolder)
    return node.icon && hasIcon(node.icon)
      ? node.icon
      : (themedFolderIconName(node.label, expanded, false) ?? "folder");
  if (node.icon) return node.icon;
  if (node.dir) {
    // A folder with a role keeps the role icon unless the icon theme names it for that role.
    const named = (role: IconName) =>
      themedFolderIconName(nameOf(node.path), expanded, holdsOpen, node.path, role) ?? role;
    const kind = folderKind(node, roots, root, build, detected, webRoots);
    if (kind !== "plain") return named(folderIconName(kind));
    const rel = root ? (node.path === root ? "" : relativePath(root, node.path)) : null;
    // Modules outside the project are keyed by their absolute folder.
    const key = rel !== null && build.modules.has(rel) ? rel : node.path;
    const module = root ? moduleFolderIcon(key, node.root, build.modules) : null;
    if (module) return named(module as IconName);
    if (libraryDir) return "folder-library";
    return node.root ? "module" : (themedFolderIconName(node.label, expanded, holdsOpen, node.path) ?? "folder");
  }
  return fileIconName(node.label, node.path);
}

// ---------------------------------------------------------------------------
// Inline editor (new file / folder, rename)

function InlineEditor({ editing, initial, onDone }: { editing: Editing; initial: string; onDone: () => void }) {
  const [value, setValue] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  const check = useMemo(() => checkEditingName(value), [value]);
  const showError = check.error && (submitted || value !== initial) && !(editing.kind === "new" && !value);

  useLayoutEffect(() => {
    const input = ref.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    // IDEA selects the name without its extension on rename.
    const [stem] = editing.kind === "rename" ? splitExtension(initial) : [initial];
    input.setSelectionRange(0, stem.length);
  }, [editing.kind, initial]);

  // Escape must cancel the edit instead of moving focus to the editor.
  useEffect(() => acquirePopup(), []);

  const finish = async (commit: boolean) => {
    if (finished.current) return;
    if (!commit) {
      finished.current = true;
      cancelEditing();
      onDone();
      return;
    }
    setSubmitted(true);
    if (checkEditingName(value).error) return;
    finished.current = true;
    const ok = await commitEditing(value);
    if (!ok) finished.current = false;
  };

  return (
    <>
      <input
        ref={ref}
        className={clsx(styles.inlineInput, showError && styles.inlineInvalid)}
        value={value}
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        aria-label={
          editing.kind === "rename"
            ? "New name"
            : editing.pkg
              ? "New package name"
              : editing.nodeKind === "dir"
                ? "New folder name"
                : "New file name"
        }
        aria-invalid={showError ? true : undefined}
        onChange={(e) => setValue(e.target.value)}
        onMouseDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") {
            e.preventDefault();
            void finish(true);
          } else if (e.key === "Escape") {
            e.preventDefault();
            void finish(false);
          }
        }}
        onBlur={() => {
          // Like IDEA's New File popup, clicking elsewhere cancels creating; a rename commits.
          if (editing.kind === "new") return void finish(false);
          const valid = !checkEditingName(value).error && !!value.trim();
          void finish(valid && value !== initial);
        }}
      />
      {showError && (
        <Popup
          open
          anchor={ref}
          placement="bottom-start"
          offset={2}
          role="alert"
          autoFocus={false}
          restoreFocus={false}
          closeOnOutsideClick={false}
          onClose={() => void finish(false)}
          className={styles.inlineError}
        >
          {check.error}
        </Popup>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Rows

const FILE_SIZE_UNITS = ["B", "KB", "MB", "GB", "TB"];

function formatFileSize(bytes: number): string {
  let value = bytes;
  let unit = 0;
  // Promote values that round to 1024 so the next unit starts cleanly.
  while (unit < FILE_SIZE_UNITS.length - 1 && Number(value.toFixed(1)) >= 1024) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : Number(value.toFixed(1))} ${FILE_SIZE_UNITS[unit]}`;
}

/** IDEA's File Details: modification date and time, then size; zero means the backend has no modification time. */
export function formatFileDetails(entry: Pick<FileEntry, "size" | "mtimeMs"> | null): string | null {
  if (!entry) return null;
  const size = formatFileSize(entry.size);
  const modified = entry.mtimeMs ? formatDateTime(new Date(entry.mtimeMs)) : null;
  return modified ? `${modified}, ${size}` : size;
}

interface RowProps {
  node: ProjectNode;
  roots: readonly RootFolder[];
  webRoots: readonly string[];
  label: string;
  matches: number[] | null;
  editing: Editing | null;
  cut: boolean;
  dropTarget: boolean;
  detail: string | null;
  note?: string;
  /** Tooltip when no decoration gives one (a root's path while it is not shown beside it). */
  hint?: string | null;
  onEditDone: () => void;
  onClick: (node: ProjectNode, e: ReactMouseEvent) => void;
  onDoubleClick: (node: ProjectNode, e: ReactMouseEvent) => void;
  onPointerDown: (node: ProjectNode, e: ReactPointerEvent) => void;
}

const holdsOpenFile = (dir: string, files: readonly string[]) =>
  files.some((f) => f.length > dir.length && f.startsWith(dir) && (f[dir.length] === "/" || f[dir.length] === "\\"));

function clickedSegment(target: EventTarget | null): string | undefined {
  return target instanceof HTMLElement
    ? target.closest<HTMLElement>("[data-project-segment]")?.dataset.projectSegment
    : undefined;
}

function CompactedLabel({
  node,
  matches,
  selected,
}: {
  node: ProjectNode;
  matches: TreeRowState["matches"];
  selected?: string;
}) {
  const separator = node.label[nameOf(node.chain[0]!).length];
  let offset = 0;
  return node.chain.map((path, i) => {
    const name = nameOf(path);
    const start = offset;
    offset += name.length + 1;
    return (
      <span key={path}>
        {i > 0 && separator}
        <span data-project-segment={path} className={clsx(path === selected && styles.selectedSegment)}>
          <HighlightedText
            text={name}
            indices={matches
              ?.filter((index) => index >= start && index < start + name.length)
              .map((index) => index - start)}
            tone="accent"
          />
        </span>
      </span>
    );
  });
}

const Row = memo(function Row({
  node,
  roots,
  webRoots,
  label,
  matches,
  editing,
  cut,
  dropTarget,
  detail,
  note,
  hint,
  onEditDone,
  onClick,
  onDoubleClick,
  onPointerDown,
}: RowProps) {
  // Memoised: redraw this row itself when the file icon theme changes.
  useFileIconRevision();
  const selectedSegment = useProjectTree((s) =>
    s.selected.has(node.key) ? s.selectedSegments.get(node.key) : undefined,
  );
  const decoration = useFileDecoration(node.virtualFolder ? "" : node.path);
  const deco = node.virtualFolder ? {} : decoration;
  const root = useProjectTree((s) => s.root);
  const detected = useDetectedRoots();
  const build = useProjectPresentation();
  const projectType = useProjectTree((s) =>
    s.members && node.root && !node.icon ? s.projectTypes.get(node.path) : undefined,
  );
  const file = useJvmPresentation(node.dir || node.placeholder ? "" : node.path, node.entry?.mtimeMs);
  const libraryClass = !node.dir && !node.placeholder && !node.icon && node.readOnly && /\.class$/i.test(node.path);
  const classKind = useClassKind(libraryClass ? node.path : "");
  const expanded = useProjectTree((s) => node.dir && s.expanded.has(node.key));
  const holdsOpen = useProjectTree((s) => node.dir && holdsOpenFile(node.path, s.openFiles));
  const libraryDir = useProject((s) =>
    node.dir && !node.placeholder && !node.root && !node.icon && root
      ? isConfiguredLibraryDirectory(node.path, root, validateProjectStructure(s.settings?.projectStructure).libraries)
      : false,
  );
  const typeBadge = !deco.icon && projectType ? projectTypeFolderBadge(projectType) : undefined;
  const fileRow = !node.dir && !node.placeholder && !node.icon;
  const iconThumb = useFileIconThumbnail(!deco.icon && fileRow ? node.path : "", node.entry?.mtimeMs ?? undefined);
  const codeBadge = !deco.icon && !iconThumb && fileRow ? presentationBadge(node.path, file, roots, root) : null;
  const icon =
    deco.icon ??
    (projectType && !typeBadge
      ? projectType === "maven"
        ? "module"
        : PROJECT_TYPES[projectType].icon
      : node.dir || node.placeholder || node.icon
        ? iconFor(node, roots, root, build, detected, expanded, holdsOpen, libraryDir, webRoots)
        : (classKindIcon(classKind) ?? presentationIcon(node.path, file, roots, root, build.spring)));
  const moduleFolder =
    node.dir && !node.placeholder && !!root && isModuleFolder(relativePath(root, node.path), node.root, build.modules);
  const isEditing =
    !!editing && (node.placeholder ? editing.kind === "new" : editing.kind === "rename" && editing.key === node.key);
  const unavailable = useProjectTree(
    (s) => !node.placeholder && s.unavailableRoots.size > 0 && isPathUnavailable(node.path, s.unavailableRoots),
  );
  const faded = node.ignored || deco.faded || unavailable;
  // IDEA dims the icon of excluded folders only; git-ignored ones just get the ignored colour.
  const dimIcon = node.excluded || unavailable;
  const showUnavailableDetail = unavailable && node.root && !node.icon;
  const fullDetail = detail && note ? `${detail} · ${note}` : detail;
  const detailTitle = showUnavailableDetail
    ? fullDetail
      ? `${fullDetail} · ${tx("unavailable")}`
      : tx("unavailable")
    : (fullDetail ?? undefined);
  return (
    <span
      className={clsx(styles.content, cut && styles.cut, dropTarget && styles.dropTarget)}
      data-project-path={node.placeholder || node.virtualFolder ? undefined : node.path}
      data-project-key={node.key}
      data-project-icon={icon}
      data-project-type-badge={typeBadge}
      data-project-code-badge={codeBadge ?? undefined}
      data-dir={node.dir || undefined}
      data-unavailable={unavailable || undefined}
      title={deco.tooltip ?? hint ?? undefined}
      onClick={(e) => onClick(node, e)}
      onDoubleClick={(e) => onDoubleClick(node, e)}
      onPointerDown={(e) => onPointerDown(node, e)}
    >
      <span className={styles.iconStack}>
        {iconThumb ? (
          <img
            src={iconThumb}
            alt=""
            width={16}
            height={16}
            className={clsx(styles.icon, dimIcon && styles.faded)}
            style={{ objectFit: "contain" }}
          />
        ) : (
          <Icon name={icon} size={16} className={clsx(styles.icon, dimIcon && styles.faded)} />
        )}
        {typeBadge && projectType && (
          <Icon
            name={typeBadge}
            size={8}
            className={clsx(styles.typeBadge, dimIcon && styles.faded)}
            style={{ width: 8, height: 8 }}
            label={PROJECT_TYPES[projectType].name}
          />
        )}
        {/* The theme's file icon stands in for the code element icon: keep the kind visible. */}
        {codeBadge && (
          <Icon
            name={codeBadge}
            size={8}
            className={clsx(styles.typeBadge, dimIcon && styles.faded)}
            style={{ width: 8, height: 8 }}
          />
        )}
        {/* IDEA's symlink arrow, on file and folder links (the entry kind comes with the listing). */}
        {node.symlink && <Icon name="symlink-mark" size={16} className={styles.overlay} label="Symbolic link" />}
        {!!file?.runnable && icon !== "spring-boot" && icon !== "jvm-test" && (
          <Icon name="runnable-mark" size={16} className={styles.overlay} />
        )}
        {/* Only a real readonly file carries the lock: groups, jar containers and package
            directories inherit `readOnly` too, but IDEA never badges those. */}
        {node.readOnly && !node.dir && !node.placeholder && !node.group && !node.virtualFolder && (
          <Icon
            name="lock"
            size={8}
            className={clsx(styles.readOnlyBadge, dimIcon && styles.faded)}
            style={{ width: 8, height: 8 }}
            label={tx("Read-only")}
          />
        )}
      </span>
      {isEditing && editing ? (
        <InlineEditor
          editing={editing}
          initial={editing.kind === "rename" ? nameOf(editing.path) : ""}
          onDone={onEditDone}
        />
      ) : (
        <>
          <span className={styles.labelGroup}>
            <span
              className={clsx(
                styles.label,
                // Project and module roots use semibold labels.
                node.root && !node.icon && styles.rootLabel,
                moduleFolder && styles.moduleLabel,
                (unavailable || (faded && !deco.color)) && styles.excluded,
                file?.deprecated && styles.deprecated,
                deco.error && styles.error,
              )}
              style={!unavailable && deco.color ? { color: deco.color } : undefined}
            >
              {node.chain.length > 1 && !deco.label ? (
                <CompactedLabel node={node} matches={matches} selected={selectedSegment} />
              ) : (
                <HighlightedText text={deco.label ?? label} indices={matches} tone="accent" />
              )}
            </span>
            {!deco.label &&
              node.label.startsWith(label + ".") &&
              node.label !== label + ".java" &&
              node.label !== label + ".class" && (
                <span title={node.label}>
                  <Icon name="lock" size={12} label={node.label} />
                </span>
              )}
            {deco.suffix && <DecorationSuffix segments={deco.suffix} color={deco.suffixColor} />}
            {(detail || showUnavailableDetail) && (
              <span className={styles.detail} title={detailTitle}>
                {detail}
                {detail && note ? ` · ${note}` : null}
                {detail && showUnavailableDetail ? " · " : null}
                {showUnavailableDetail && <T>unavailable</T>}
              </span>
            )}
          </span>
          {deco.badge && <span className={styles.badge}>{deco.badge}</span>}
        </>
      )}
    </span>
  );
});

interface DecorationSuffixProps {
  segments: readonly DecorationSegment[];
  color?: string;
}

function DecorationSuffix({ segments, color }: DecorationSuffixProps) {
  return (
    <span className={styles.suffix} style={color ? { color } : undefined}>
      {segments.map((s, i) => {
        const text = s.strike ? <s>{s.text}</s> : s.text;
        const style: CSSProperties | undefined =
          s.color || s.fontWeight || s.fontStyle || s.textDecoration
            ? {
                ...(s.color ? { color: s.color } : null),
                ...(s.fontWeight ? { fontWeight: s.fontWeight } : null),
                ...(s.fontStyle ? { fontStyle: s.fontStyle } : null),
                // WebKit takes a decoration with a style or colour only through the prefixed property.
                ...(s.textDecoration
                  ? ({ textDecoration: s.textDecoration, WebkitTextDecoration: s.textDecoration } as CSSProperties)
                  : null),
                ...(s.textDecorationThickness ? { textDecorationThickness: s.textDecorationThickness } : null),
              }
            : undefined;
        return (
          <span
            // oxlint-disable-next-line react/no-array-index-key -- decoration segments can repeat; position is the identity
            key={i}
            className={styles.suffixSegment}
            role={s.label ? "img" : undefined}
            aria-label={s.label}
            title={s.label}
            style={style}
          >
            {text}
            {s.icon && <Icon name={s.icon} size={12} />}
          </span>
        );
      })}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Member rows ("Show Members")

/** A declaration of the file above: navigates to the symbol, no file operations. */
const MemberRow = memo(function MemberRow({
  node,
  matches,
  onClick,
  onPointerDown,
}: Pick<RowProps, "node" | "matches" | "onClick" | "onPointerDown">) {
  const item = node.member!;
  return (
    <span
      className={styles.content}
      data-project-key={node.key}
      onClick={(e) => onClick(node, e)}
      onPointerDown={(e) => onPointerDown(node, e)}
    >
      <SymbolBadge kind={badgeKind(item.kind, node.path, item.flavor)} className={styles.icon} />
      <span className={styles.labelGroup}>
        <HighlightedText className={styles.label} text={item.name} indices={matches} tone="accent" />
        {item.detail && (
          <span className={styles.detail} title={item.detail}>
            {item.detail}
          </span>
        )}
      </span>
    </span>
  );
});

/** A nested class of a library class file: the file's own icon plus a read-only badge. */
const ClassRow = memo(function ClassRow({
  node,
  matches,
  onClick,
  onPointerDown,
}: Pick<RowProps, "node" | "matches" | "onClick" | "onPointerDown">) {
  // Read the declared type from the class file's access flags, exactly like a top-level
  // library class row. The outline kind is only a fallback while the batch is in flight.
  const bytecodeKind = useClassKind(node.classFilePath ?? "");
  const icon = classKindIcon(bytecodeKind ?? node.classKind ?? null) ?? fileIconName(node.label, node.path);
  return (
    <span
      className={styles.content}
      data-project-key={node.key}
      data-project-path={node.path}
      data-project-icon={icon}
      data-project-readonly
      onClick={(e) => onClick(node, e)}
      onPointerDown={(e) => onPointerDown(node, e)}
    >
      <span className={styles.iconStack}>
        <Icon name={icon} size={16} className={styles.icon} />
        <Icon
          name="lock"
          size={8}
          className={styles.readOnlyBadge}
          style={{ width: 8, height: 8 }}
          label={tx("Read-only")}
        />
      </span>
      <span className={styles.labelGroup}>
        <HighlightedText className={styles.label} text={node.label} indices={matches} tone="accent" />
      </span>
    </span>
  );
});

// ---------------------------------------------------------------------------
// Drag & drop

interface DragState {
  paths: string[];
  label: string;
  x: number;
  y: number;
  copy: boolean;
}

const DRAG_THRESHOLD = 4;
/** IDEA's "excluded" look: excluded folders and what is under them get a muted band. */
const EXCLUDED_TINT = "var(--vcs-ignored)";

interface FolderDropTarget {
  key: string;
  path: string;
  hoverKey: string;
}

/**
 * Drag auto-scroll step for a pointer near the top or bottom edge of the scroller.
 * The top zone starts below the sticky folders, which cover the first rows.
 *
 * @param pointerY - Pointer position in viewport coordinates.
 * @param rect - Vertical bounds of the scroller.
 * @param stickyHeight - Height of the sticky folder stack, 0 when none.
 * @returns -8 to scroll up, 8 to scroll down, 0 outside both zones.
 */
export function edgeScrollDelta(pointerY: number, rect: { top: number; bottom: number }, stickyHeight: number): number {
  const topZoneStart = rect.top + stickyHeight;
  if (pointerY >= topZoneStart && pointerY < topZoneStart + 24) {
    return -8;
  }
  if (pointerY > rect.bottom - 24) {
    return 8;
  }
  return 0;
}

/** The hovered row and the folder it drops into. */
function folderAt(container: HTMLElement | null, x: number, y: number): FolderDropTarget | null {
  if (!container) return null;
  const el = document.elementFromPoint(x, y);
  if (!el || !container.contains(el)) return null;
  // A pinned (sticky) row resolves to its folder: dropping into it is meaningful, unlike reordering onto its copy.
  const row = el.closest("[data-row]");
  const content =
    (row ?? el).querySelector<HTMLElement>("[data-project-path]") ?? el.closest<HTMLElement>("[data-project-path]");
  if (!content) return null;
  const path = clickedSegment(el) ?? content.dataset.projectPath!;
  const hoverKey = content.dataset.projectKey!;
  if (content.dataset.dir) return { key: hoverKey, path, hoverKey };
  const parent = parentOf(path);
  if (isArchivePath(path) || isArchivePath(parent)) return null;
  const model = selectModel(useProjectTree.getState());
  const key = model.keyOfPath.get(parent);
  return key ? { key, path: model.byKey.get(key)?.path ?? parent, hoverKey } : null;
}

/** A point over `container` but on no row (below the last one): OS folders dropped there attach to the workspace. */
function blankAt(container: HTMLElement | null, x: number, y: number): boolean {
  const el = container && document.elementFromPoint(x, y);
  return !!el && container.contains(el) && !el.closest("[data-row]");
}

const ATTACH_DROPPED = "project.attachDroppedFolders";

function canAttachDropped(): boolean {
  const action = getAction(ATTACH_DROPPED);
  return !!action && isActionEnabled(action);
}

/** Whether every dragged path is a folder (a mix of files and folders does not attach). */
async function allFolders(paths: readonly string[]): Promise<boolean> {
  if (!paths.length) return false;
  const kinds = await Promise.all(paths.map((p) => call(commands.fsEntryKind(p)).catch(() => null)));
  return kinds.every((k) => k === "dir");
}

// ---------------------------------------------------------------------------

const activeTabPath = () => maybeEditorService()?.activeInput?.()?.path ?? null;
const subscribeActiveTab = (fn: () => void) => maybeEditorService()?.onActiveInputChange?.(fn) ?? (() => {});

export function ProjectView() {
  const txTemplate = useTxTemplate();
  // Rows compute their file icons while rendering: redraw when the icon theme changes.
  useFileIconRevision();
  // Decoration labels (data source names for console folders) also decide sibling order.
  const labelRevision = useFileDecorations((s) => s.labelRevision);
  const hasLabelDecorations = useFileDecorations((s) => s.labels.size > 0);
  const root = useProjectTree((s) => s.root);
  const roots = useEffectiveRoots();
  // Flatten Packages reads the build modules to tell source roots.
  useBuildPresentation((s) => s.modules);
  const attached = useProjectRoots((s) => (s.root === root ? s.attached : undefined));
  const facets = useProject((s) => s.settings?.projectStructure?.facets);
  const webRoots = useMemo(
    () => [
      ...(root && facets ? webResourceRoots(root, facets) : []),
      ...(attached ?? []).flatMap((p) => webResourceRoots(p.root, p.structure.facets)),
    ],
    [root, facets, attached],
  );
  const model = useProjectTree(selectModel);
  const fileColors = useFileColors("projectView");
  const expanded = useProjectTree((s) => s.expanded);
  const slowListings = useProjectTree((s) => s.slowListings);
  const selected = useProjectTree((s) => s.selected);
  const selectedSegments = useProjectTree((s) => s.selectedSegments);
  const lead = useProjectTree((s) => s.lead);
  const editing = useProjectTree((s) => s.editing);
  const clipboard = useProjectTree((s) => s.clipboard);
  const dropTarget = useProjectTree((s) => s.dropTarget);
  const revealRequest = useProjectTree((s) => s.revealRequest);
  const options = useProjectTree((s) => s.options);
  const home = useHomeDir((s) => s.home);
  const handle = useRef<TreeHandle | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [blankDrop, setBlankDrop] = useState(false);
  const revealing = useRef(false);
  const passiveReveal = useRef(false);

  const labelProviders = useDocumentLabels((s) => s.providers);
  const pluginSettings = useProject((s) => s.settings?.plugins);
  const fileLabel = useCallback(
    (node: ProjectNode) => {
      if (node.dir || node.group || node.member || node.placeholder || node.virtualFolder) return node.label;
      if (!/\.(java|class)$/.test(node.label))
        return documentLabel(node.path, node.label, labelProviders, pluginSettings);
      const [stem] = splitExtension(node.label);
      if (!isJavaIdentifier(stem)) return node.label;
      // A library's sources and compiled classes, like the project's own.
      if (node.path.includes("!/") || isLibraryPath(node.path)) return stem;
      if (!node.label.endsWith(".java")) return node.label;
      const { ownerRoot, ownerRoots } = projectScopeForPath(node.path, root, roots, undefined, attached);
      if (!ownerRoot || !isInside(node.path, ownerRoot)) return node.label;
      const kind = rootFor(ownerRoots, relativeTo(ownerRoot, parentOf(node.path)))?.kind;
      return kind === "source" || kind === "test" ? stem : node.label;
    },
    [root, roots, attached, labelProviders, pluginSettings],
  );

  const getLabel = useCallback((node: ProjectNode) => decoratedLabel(node, fileLabel(node)), [fileLabel]);

  const info = useMemo(() => visibleInfo(model, expanded), [model, expanded]);
  const mode = useProjectTree((s) => s.mode);
  const unity = useProjectTree((s) => s.unity);
  const unityLocation = useRemote(() => unity && projectLocation(root));
  const outlines = useProjectTree((s) => s.outlines);
  const listings = useProjectTree((s) => s.listings);
  const showMembers = options.showMembers;

  // Member rows per file, rebuilt only when an outline loads or drops.
  const outlineRows = useMemo(() => {
    const map = new Map<string, ProjectNode[]>();
    for (const [p, items] of outlines) map.set(p, fileMemberNodes(p, items));
    return map;
  }, [outlines]);

  // Nested classes of read-only library class files. The tree comes from file
  // names immediately; a loaded outline replaces each row's fallback location.
  const { classChildren, hiddenClasses } = useMemo(() => {
    const map = new Map<string, ProjectNode[]>();
    const hidden = new Set<string>();
    const collect = (list: readonly NestedClass[]) => {
      for (const n of list) {
        hidden.add(n.path);
        collect(n.children);
      }
    };
    for (const node of model.byKey.values()) {
      if (node.dir || node.group || node.member || node.classChild || !/\.class$/i.test(node.path)) continue;
      if (!isReadOnlyPath(node.key)) continue;
      const listing = listings.get(parentOf(node.path));
      if (!listing) continue;
      const roots = nestedClasses(node.path, listing);
      for (const entry of listing) if (isNestedClassEntry(entry, node.path)) hidden.add(entry.path);
      if (!roots.length) continue;
      collect(roots);
      applyOutline(roots, outlines.get(node.path), node.path);
      for (const [key, rows] of nestedClassTree(roots, node.key)) map.set(key, rows);
    }
    return { classChildren: map, hiddenClasses: hidden };
  }, [model, listings, outlines]);

  // Open Files / All Changed Files: show new files' folders expanded.
  useEffect(() => autoExpand(model), [model]);

  // Quick Preview belongs to this selection and project only; also releases it when the view unmounts.
  useEffect(() => () => closeFilePreview(), [root, selected, lead]);

  // Load folders that are expanded (restored state, reveal, chains) but not read yet.
  useEffect(() => {
    loadVisibleDirs(info.pending);
  }, [info.pending]);

  // Restored file expansion and enabling Show Members also need outlines.
  useEffect(() => {
    if (!showMembers) return;
    for (const key of expanded) {
      const node = model.byKey.get(key);
      if (node && !node.dir && !node.placeholder && !node.group && !isArchiveNode(node) && !outlines.has(node.path))
        void loadOutline(node.path);
    }
  }, [showMembers, expanded, model, outlines]);

  const setTreeHandle = useCallback((h: TreeHandle | null) => {
    handle.current = h;
    treeHandle.current = h;
  }, []);

  // Select a revealed path once its row exists.
  useEffect(() => {
    if (!revealRequest || revealRequest.projectionPending) return;
    const { path, focus, seq, explain, center } = revealRequest;
    const exact = model.keyOfPath.get(path) ?? (model.byKey.has(path) ? path : undefined);
    const waitPath = pathOfKey(path);
    const loadingAncestors = info.pending.some((p) => p === waitPath || isInside(waitPath, p));
    if (!exact && loadingAncestors) return;
    const key = exact ?? nodeKeyFor(model, path);
    if (!key) {
      clearRevealRequest(seq);
      return;
    }
    if (!info.visible.has(key)) {
      const current = useProjectTree.getState().expanded;
      const hidden = ancestorsInTree(model)(key).filter((a) => !current.has(a));
      if (hidden.length) {
        setExpanded(new Set([...current, ...hidden]));
        return;
      }
      clearRevealRequest(seq);
      return;
    }
    clearRevealRequest(seq);
    revealing.current = true;
    passiveReveal.current = !focus;
    handle.current?.reveal(key, { center });
    passiveReveal.current = false;
    revealing.current = false;
    if (focus) handle.current?.focus();
    const shown = model.byKey.get(key)?.path;
    if (explain && !exact && shown) explainHiddenPath(path, shown);
  }, [revealRequest, model, info]);

  // Rows outside the virtual window are not mounted: scroll the inline editor's row in so its input exists.
  useEffect(() => {
    if (editing)
      handle.current?.scrollIntoView(editing.kind === "new" ? editing.parent + PLACEHOLDER_SUFFIX : editing.key);
  }, [editing]);

  // Autoscroll from source: follow the active editor, under its tab's own spelling of the path
  // (a file opened through a symlink).
  const editorPath = useEditorRegistry((s) => s.active?.ctx.path);
  const editorDoc = useEditorRegistry((s) => s.active?.ctx.doc);
  const tabPath = useSyncExternalStore(subscribeActiveTab, activeTabPath);
  const tabDoc = useDocMeta((s) => (tabPath ? s[tabPath]?.doc : undefined));
  const activePath = tabDoc != null && tabDoc === editorDoc ? tabPath : editorPath;
  const paneShown = usePaneShown();
  // An explicit navigation may itself open Project. Finishing it must not trigger another reveal.
  const hasExplicitTarget = useEffectEvent(() => editing || revealRequest?.focus || revealRequest?.explain);
  useEffect(() => {
    // Consume the navigation mark on every active-file change, even when the tree skips the reveal.
    const navigated = activePath ? takeCodeNavigationTarget(activePath) : false;
    if (!paneShown || !options.autoscrollFromSource || !activePath || hasExplicitTarget()) return;
    const center = navigated && options.centerOnGoToDefinition;
    const tree = useProjectTree.getState();
    const parent = parentOf(activePath);
    const entries = tree.listings.get(parent);
    // Save As can switch the tab before the watcher reports the new file. Refresh a stale
    // listing once, before reveal falls back to the closest visible ancestor.
    if (
      entries &&
      !selectModel(tree).keyOfPath.has(activePath) &&
      !entries.some((entry) => entry.path === activePath)
    ) {
      let cancelled = false;
      void reloadLoadedDirs([parent]).then(() => {
        if (!cancelled) revealPath(activePath, false, { from: libraryNavigationOrigin(activePath), center });
      });
      return () => {
        cancelled = true;
      };
    }
    revealPath(activePath, false, { from: libraryNavigationOrigin(activePath), center });
  }, [activePath, options.autoscrollFromSource, options.centerOnGoToDefinition, paneShown]);

  const isExpandable = useCallback(
    (n: ProjectNode) =>
      n.dir
        ? // A folder read and found empty has nothing to expand; one not read yet may.
          !n.placeholder && (n.root || model.children.get(n.key)?.length !== 0)
        : n.member
          ? n.member.children.length > 0 || classChildren.has(n.key)
          : isArchiveNode(n) ||
            // A file whose outline came back empty (unsupported or no members) has nothing to show.
            (!n.placeholder &&
              !n.group &&
              (model.children.has(n.key) ||
                classChildren.has(n.key) ||
                (showMembers && (outlines.get(n.path)?.length ?? 1) > 0))),
    [model.children, classChildren, showMembers, outlines],
  );

  const loadChildren = useCallback(
    (n: ProjectNode) =>
      n.member || n.virtualFolder
        ? Promise.resolve()
        : n.dir
          ? loadDir(n.path)
          : isArchiveNode(n)
            ? loadDir(archiveRoot(n.path))
            : loadOutline(n.path),
    [],
  );
  const showLoadingRow = useCallback(
    (node: ProjectNode) =>
      !node.dir ||
      slowListings.has(node.path) ||
      !!model.unreadPackages?.get(node.key)?.some((path) => slowListings.has(path)),
    [slowListings, model.unreadPackages],
  );

  const getChildren = useCallback(
    (n: ProjectNode) => {
      const nested = classChildren.get(n.key);
      if (nested) return nested;
      if (n.member) return memberNodes(n.path, n.member.children);
      const listing = model.children.get(n.key);
      const children = hiddenClasses.size ? listing?.filter((c) => !hiddenClasses.has(c.path)) : listing;
      const rows = showMembers && !n.dir && !n.group ? outlineRows.get(n.path) : undefined;
      const extra = nested ?? rows;
      if (!children) return extra;
      const merged = extra ? [...children, ...extra] : children;
      if (
        model.projectedDirectories?.has(n.key) ||
        !hasLabelDecorations ||
        options.sortBy !== "name" ||
        !children.some((child) => decoratedLabel(child) !== child.label)
      )
        return merged;
      const labels = new Map(children.map((child) => [child, decoratedLabel(child)]));
      const sorted = [...children].sort((a, b) => {
        if (!!a.placeholder !== !!b.placeholder) return a.placeholder ? -1 : 1;
        if (!!a.group !== !!b.group) return a.group ? -1 : 1;
        if (options.foldersFirst && a.dir !== b.dir) return a.dir ? -1 : 1;
        return compareNames(labels.get(a)!, labels.get(b)!);
      });
      return extra ? [...sorted, ...extra] : sorted;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- labelRevision re-sorts siblings when a label changes
    [
      labelRevision,
      hasLabelDecorations,
      model,
      options.foldersFirst,
      options.sortBy,
      outlineRows,
      classChildren,
      hiddenClasses,
      showMembers,
    ],
  );

  const onExpandedChange = useCallback((next: Set<string>, node: ProjectNode, open: boolean) => {
    // Expanding a compacted chain opens every folder in it, so it stays open if the chain breaks.
    if (open) for (const p of node.chain) next.add(keyLike(node.key, p));
    setExpanded(next);
  }, []);

  // Avoid opening the same file twice when mouseDown changes selection and click follows.
  const openedOnSelection = useRef<string | null>(null);

  const onSelectionChange = useCallback((next: Set<string>, lead: ProjectNode | null, reason?: "contextMenu") => {
    setSelection(next, lead?.key ?? null, undefined, { passive: passiveReveal.current });
    const { options: o } = useProjectTree.getState();
    const preview = previewTabEnabled();
    if (
      reason === "contextMenu" ||
      revealing.current ||
      (!o.singleClickOpen && !preview) ||
      !lead ||
      lead.dir ||
      isArchiveNode(lead) ||
      lead.group ||
      lead.placeholder ||
      next.size !== 1
    )
      return;
    if (opensExternally(lead.path)) return;
    openedOnSelection.current = lead.key;
    const opts = { preview, focus: false, external: false };
    void openClassRow(lead, opts);
  }, []);

  const onActivate = useCallback((node: ProjectNode) => {
    if (node.target) revealPath(node.target, true);
    else if (!node.dir && !node.placeholder && !node.group) void openClassRow(node, { focus: true });
  }, []);

  const onContextMenu = useCallback((node: ProjectNode | null, sel: Set<string>, e: ReactMouseEvent) => {
    const state = useProjectTree.getState();
    const m = selectModel(state);
    if (!node) {
      const rootNode = m.roots[0];
      if (!rootNode) return;
      setSelection(new Set([rootNode.key]), rootNode.key);
      showContextMenu(e, contextMenuItems([rootNode], { x: e.clientX, y: e.clientY }));
      return;
    }
    if (node.chain.length > 1) setSelection(sel, node.key, clickedSegment(e.target));
    const nodes = [...sel]
      .map((k) => m.byKey.get(k))
      .filter((n): n is ProjectNode => !!n && !n.placeholder)
      .map((n) => segmentTarget(n));
    const target = nodes.length ? nodes : [segmentTarget(node)];
    const group = target.length === 1 && target[0]!.group ? target[0]! : undefined;
    if (group?.menuItems?.length) {
      showContextMenu(e, group.menuItems);
      return;
    }
    const menuPath = group?.menuPath;
    if (menuPath) {
      // A solution group: Jump to Source opens the `.sln`, then the contributed items of its `.sln`
      // (Build, Add Existing Project…).
      const jump: MenuItem = {
        id: "jumpToSource",
        label: "Jump to Source",
        icon: "edit",
        shortcut: shortcutLabel("project.open", "F4"),
        run: () => void openFile(menuPath),
      };
      const contributed = menuGroupItems("projectView", { paths: [menuPath], dirs: [false] });
      showContextMenu(e, contributed.length ? [jump, { kind: "separator" }, ...contributed] : [jump]);
      return;
    }
    if (target.every((n) => n.group && !n.virtualFolder) || target.some((n) => n.member)) return;
    // Contributed groups and collapsed library folders may read the filesystem first (bounded wait).
    const at = { x: e.clientX, y: e.clientY };
    // The same context reaches the contributions' preparation and their items.
    const contributionContext = projectViewMenuGroupContext(target);
    void Promise.all([
      prepareMenuGroups("projectView", contributionContext),
      prepareLibraryTargets(target.filter((n) => !n.virtualFolder)),
      prepareNewMenu(target),
    ]).then(() => {
      if (useProjectTree.getState().mode !== state.mode) return;
      const items = contextMenuItems(target, at, { contributionContext });
      if (items.length) showContextMenu(at, items);
    });
  }, []);

  const focusTree = useCallback(() => requestAnimationFrame(() => handle.current?.focus()), []);

  // A pointer drag that ends on the row it started from still clicks it.
  const dragged = useRef(false);

  const onRowClick = useCallback((node: ProjectNode, e: ReactMouseEvent) => {
    const { selected, editing: ed } = useProjectTree.getState();
    const segment = clickedSegment(e.target);
    if (e.button === 0 && segment && !ed && !dragged.current && selected.has(node.key)) {
      setSelection(selected, node.key, segment);
    }
    if (e.button !== 0 || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
    if (node.placeholder || (node.group && !node.virtualFolder) || dragged.current) return;
    const { options: o } = useProjectTree.getState();
    if (ed) return;
    // An archive is browsed like a folder, not opened.
    const folder = node.dir || isArchiveNode(node);
    if (e.detail > 1 && !(folder && o.singleClickExpand && e.detail % 2 === 1)) return;
    if (folder) {
      if (o.singleClickExpand) toggleExpanded(node);
      return;
    }
    if (opensExternally(node.path)) return;
    if (openedOnSelection.current === node.key) {
      openedOnSelection.current = null;
      return;
    }
    const preview = previewTabEnabled();
    if (!o.singleClickOpen && !preview) return;
    const opts = { preview, focus: false };
    void openClassRow(node, opts);
  }, []);

  // Pointer-driven drag & drop (HTML5 DnD is unreliable inside the Tauri webview).
  // The single click already toggled the folder; double-click must not toggle it back.
  const onRowDoubleClick = useCallback((node: ProjectNode, e: ReactMouseEvent) => {
    if ((node.dir || isArchiveNode(node)) && !node.placeholder && useProjectTree.getState().options.singleClickExpand)
      e.stopPropagation();
  }, []);

  const onRowPointerDown = useCallback((node: ProjectNode, e: ReactPointerEvent) => {
    if (e.button === 0) {
      dragged.current = false;
      openedOnSelection.current = null;
    }
    if (
      e.button !== 0 ||
      (e.pointerType === "touch" && e.currentTarget.closest("[data-mobile-shell]")) ||
      node.member ||
      node.placeholder ||
      node.readOnly ||
      isUnavailablePath(node.path) ||
      useProjectTree.getState().editing
    )
      return;
    const { selected: before, lead, selectedSegments } = useProjectTree.getState();
    const segment = clickedSegment(e.target);
    const startX = e.clientX,
      startY = e.clientY;
    let active = false;
    // The rows the drag started on, roots included: they name the drag and fill its payload.
    let nodes: ProjectNode[] = [];
    let paths: string[] = [];
    // What an OS drag out of the window carries: groups ("External Libraries") have no folder.
    let outNodes: ProjectNode[] = [];
    // Files and folders can be dropped on the agent composer as references; an
    // editor opens only files, so folders carry the trailing slash `findDirs`
    // uses and the editor leaves them out.
    let files: DragSession | null = null;
    let windowLeave: WindowLeaveWatch | null = null;
    let endDrag: (() => void) | null = null;
    // While dragging, the tree scrolls only when the pointer is near its top or bottom edge
    // (IDEA's DnD autoscroll). Leaving the tree toward a drop target elsewhere (the terminal,
    // an editor) keeps it where it is: WebKit's own autoscroll of the pressed scroll container
    // would otherwise keep scrolling it toward the pointer. It never scrolls sideways: a pointer
    // right of the tree would scroll its long rows out of view, and the same autoscroll would
    // jump the horizontal overlay thumb back and forth as keep() snapped scrollLeft back.
    const scroller = containerRef.current?.querySelector<HTMLElement>('[role="tree"]') ?? null;
    let held = scroller?.scrollTop ?? 0;
    const heldLeft = scroller?.scrollLeft ?? 0;
    let overflowLocked = false;
    const setOverflowX = (value: string) => {
      if (!scroller) return;
      const left = scroller.scrollLeft;
      scroller.style.overflowX = value;
      scroller.scrollLeft = left;
    };
    let pointer: { x: number; y: number } | null = null;
    let frame = 0;
    const inside = (p: { x: number; y: number }) => {
      const r = scroller?.getBoundingClientRect();
      return !!r && p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
    };
    const keep = () => {
      if (!scroller) return;
      if (pointer && !inside(pointer)) scroller.scrollTop = held;
      else held = scroller.scrollTop;
      if (scroller.scrollLeft !== heldLeft) scroller.scrollLeft = heldLeft;
    };
    const canDropHere = (target: FolderDropTarget) =>
      paths.length > 0 &&
      !nodes.some((node) => node.key === target.hoverKey) &&
      !isReadOnlyPath(target.path) &&
      !paths.some((path) => isSameOrInside(target.path, path));

    const edgeScroll = () => {
      frame = 0;
      if (!scroller || !pointer || !inside(pointer)) return;
      const r = scroller.getBoundingClientRect();
      // The stack, not its zero-height host; hidden (0) while nothing is pinned.
      const stickyHeight = scroller.querySelector<HTMLElement>("[data-tree-sticky-stack]")?.offsetHeight ?? 0;
      const delta = edgeScrollDelta(pointer.y, r, stickyHeight);
      const before = scroller.scrollTop;
      scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, before + delta));
      held = scroller.scrollTop;
      if (held !== before) {
        const target = folderAt(containerRef.current, pointer.x, pointer.y);
        setDropTarget(target && canDropHere(target) ? target.hoverKey : null);
        frame = requestAnimationFrame(edgeScroll);
      }
    };
    const handOverToOsDrag = () => {
      cleanup();
      if (canDragOut()) void dragOut(outNodes.map((n) => n.path));
      else
        void dragOutRemote(
          { kind: "remoteProject" },
          outNodes.map((n) => ({ path: n.path, name: nameOf(n.path), isDir: n.dir })),
        );
    };
    const move = (ev: PointerEvent) => {
      // A press with no button held is a reordered macOS tap, not a drag (see pointerDrag.ts).
      if (!(ev.buttons & 1)) {
        if (!active) cleanup();
        return;
      }
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD) return;
        active = true;
        dragged.current = true;
        endDrag = beginDrag("default");
        const m = selectModel(useProjectTree.getState());
        const keys = before.has(node.key) ? [...before] : [node.key];
        if (before.has(node.key))
          setSelection(before, lead, lead === node.key ? segment : selectedSegments.get(lead ?? ""));
        nodes = keys
          .map((k) => m.byKey.get(k))
          .filter((n): n is ProjectNode => !!n && !n.placeholder && !n.virtualFolder)
          .map((n) => segmentTarget(n, n.key === node.key ? (segment ?? n.path) : selectedSegments.get(n.key)));
        // A project root is a folder to a target outside the tree (the terminal, an editor, an
        // agent composer), and PyCharm drags it the same way; moving one inside the tree is not a
        // move we make, so it stays out of what an in-tree drop moves and out of an OS drag.
        paths = nodes.filter((n) => !n.root && !n.group).map((n) => n.path);
        outNodes = nodes.filter((n) => !n.group && !n.root);
        if (!nodes.length) return cleanup();
        const dragPaths = nodes.map((n) => (n.dir ? `${n.path}/` : n.path));
        files = dragSession({
          type: FILES_DRAG,
          payload: dragPaths.join("\n"),
          paths: dragPaths,
        });
        // WebKit will not autoscroll a hidden axis, so the overlay thumb stays put
        // instead of tracking the autoscroll/keep() fight (#7155).
        if (!overflowLocked) {
          overflowLocked = true;
          setOverflowX("hidden");
        }
        if (outNodes.length && (canDragOut() || canDragOutRemote("remoteProject")))
          windowLeave = watchWindowLeave(handOverToOsDrag);
      }
      if (windowLeave?.move(ev.clientX, ev.clientY)) return;
      if (!pointer) scroller?.addEventListener("scroll", keep, { passive: true });
      pointer = { x: ev.clientX, y: ev.clientY };
      keep();
      if (!frame) frame = requestAnimationFrame(edgeScroll);
      const target = folderAt(containerRef.current, ev.clientX, ev.clientY);
      setDropTarget(target && canDropHere(target) ? target.hoverKey : null);
      if (target) files?.cancel();
      else files?.move(ev.clientX, ev.clientY);
      setDrag({
        paths,
        label: nodes.length === 1 ? nameOf(nodes[0]!.path) : tx`${nodes.length} items`,
        x: ev.clientX,
        y: ev.clientY,
        copy: ev.altKey,
      });
    };
    const up = (ev: PointerEvent) => {
      const target = active ? folderAt(containerRef.current, ev.clientX, ev.clientY) : null;
      const valid = target && canDropHere(target);
      const session = files;
      files = null;
      cleanup();
      if (active && valid) void dropPaths(paths, target.path, ev.altKey);
      else if (active && !target) session?.drop(ev.clientX, ev.clientY);
    };
    const key = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && active) {
        ev.preventDefault();
        ev.stopPropagation();
        cleanup();
      }
    };
    const cleanup = () => {
      windowLeave?.stop();
      scroller?.removeEventListener("scroll", keep);
      cancelAnimationFrame(frame);
      frame = 0;
      pointer = null;
      if (overflowLocked) {
        overflowLocked = false;
        setOverflowX("");
      }
      window.removeEventListener("pointerdown", cleanup, true);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cleanup);
      window.removeEventListener("keydown", key, true);
      files?.cancel();
      endDrag?.();
      setDropTarget(null);
      setDrag(null);
    };
    // WebKit can leave a compatibility mouse press after a tap. Never carry it into the next gesture.
    window.addEventListener("pointerdown", cleanup, true);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cleanup);
    window.addEventListener("keydown", key, true);
  }, []);

  // Files dropped from the OS (Tauri drag-drop events carry real paths).
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    // Set on `enter`: the drag can attach (local project, folders only) once the kinds are known.
    let folders = false;
    let drag = 0;
    void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) =>
      getCurrentWebview()
        .onDragDropEvent((event) => {
          if (isDraggingOut()) return;
          const p = event.payload;
          if (p.type === "leave") {
            setBlankDrop(false);
            return setDropTarget(null);
          }
          if (p.type === "enter") {
            const id = ++drag;
            folders = false;
            if (canAttachDropped())
              void allFolders(p.paths).then((all) => {
                if (id === drag) folders = all;
              });
          }
          const { x, y } = nativeDropPoint(p.position);
          const target = folderAt(containerRef.current, x, y);
          const into = target && !isReadOnlyPath(target.path) ? target : null;
          const blank = canAttachDropped() && blankAt(containerRef.current, x, y);
          if (p.type === "drop") {
            setDropTarget(null);
            setBlankDrop(false);
            if (!p.paths.length) return;
            // Only folders attach; anything else keeps going where it went before (the first root).
            if (blank)
              void allFolders(p.paths).then((all) => {
                if (all) void executeAction(ATTACH_DROPPED, p.paths);
                else if (into) void importExternal(p.paths, into.path);
              });
            else if (into) void importExternal(p.paths, into.path);
          } else {
            const attach = blank && folders;
            setDropTarget(into && !attach ? into.key : null);
            setBlankDrop(attach);
          }
        })
        .then((u) => {
          if (disposed) u();
          else unlisten = u;
        }),
    );
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Files and folders dragged from Remote Host download into the folder they are dropped on.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    return registerDropTarget(el, {
      accepts: (type) => type === REMOTE_FILES_DRAG,
      over: (_, x, y) => {
        const target = folderAt(el, x, y);
        setDropTarget(target && !isReadOnlyPath(target.path) ? target.key : null);
      },
      leave: () => setDropTarget(null),
      drop: (data, x, y) => {
        setDropTarget(null);
        const target = folderAt(el, x, y);
        if (!target || isReadOnlyPath(target.path)) return;
        const { server, paths } = JSON.parse(data.payload) as { server: string; paths: string[] };
        void executeAction("deployment.downloadRemoteInto", { server, paths, target: target.path });
      },
    });
  }, []);

  // Reconcile external files and expired Copy/Cut state when returning from another app.
  useEffect(() => {
    void refreshOsClipboard();
    const refresh = () => void refreshOsClipboard();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);

  // The keymap owns the action keys (Delete, Shift+F6, F6, F4, Space Quick Preview,
  // copy/paste, New …): the global dispatcher runs them from the presets in the
  // capture phase, so a cleared binding stays cleared and a rebound one follows
  // the user (issue #2801). Only the strokes no preset binds stay local: ⌘Z
  // undoing the last file refactoring (`project.undoMove` is unbound) and ⌃Enter's
  // New popup on macOS.
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).tagName === "INPUT") return;
    const stroke = strokeOf(e.nativeEvent);
    let handled = true;
    switch (stroke && macStroke(stroke)) {
      case "Meta+Z":
        handled = undoLastFileOperation();
        break;
      case "Ctrl+Enter":
        showNewPopup();
        break;
      default:
        handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const cutPaths = useMemo(() => new Set(clipboard?.cut ? clipboard.paths : []), [clipboard]);
  // A project root's location, shown beside its name (Project View › Show Root Paths) or on hover.
  const rootPath = useCallback(
    (node: ProjectNode) => (node.root && !node.icon ? tildify(node.path, home) : null),
    [home],
  );

  const renderNode = useCallback(
    (node: ProjectNode, state: TreeRowState) =>
      node.classChild ? (
        <ClassRow node={node} matches={state.matches} onClick={onRowClick} onPointerDown={onRowPointerDown} />
      ) : node.member ? (
        <MemberRow node={node} matches={state.matches} onClick={onRowClick} onPointerDown={onRowPointerDown} />
      ) : (
        <Row
          node={node}
          roots={roots}
          webRoots={webRoots}
          label={fileLabel(node)}
          matches={state.matches}
          editing={state.sticky ? null : editing}
          cut={cutPaths.has(node.path)}
          dropTarget={dropTarget === node.key}
          note={node.note}
          detail={
            node.detail ??
            (rootPath(node) && options.showRootPaths ? rootPath(node) : null) ??
            (options.showFileDetails && !node.dir ? formatFileDetails(node.entry) : null)
          }
          hint={rootPath(node)}
          onEditDone={focusTree}
          onClick={onRowClick}
          onDoubleClick={onRowDoubleClick}
          onPointerDown={onRowPointerDown}
        />
      ),
    [
      roots,
      webRoots,
      fileLabel,
      editing,
      cutPaths,
      dropTarget,
      options.showRootPaths,
      options.showFileDetails,
      rootPath,
      focusTree,
      onRowClick,
      onRowDoubleClick,
      onRowPointerDown,
    ],
  );

  if (!root) return null;

  return (
    <div
      ref={containerRef}
      className={clsx(styles.view, blankDrop && styles.viewDropTarget)}
      data-project-view=""
      {...OWNS_FILE_DROP}
      onKeyDown={onKeyDown}
      onBlur={(e) => {
        const next = e.relatedTarget;
        if (
          (e.target as HTMLElement).getAttribute("role") === "tree" &&
          !(next instanceof Element && next.closest('[role="dialog"]'))
        )
          closeFilePreview();
      }}
      // The native Edit menu may take ⌘C/⌘X/⌘V before the keymap sees them; it then sends DOM clipboard events.
      onCopy={(e) => onClipboard(e, "project.copy")}
      onCut={(e) => onClipboard(e, "project.cut")}
      onPaste={(e) => onClipboard(e, "project.paste")}
    >
      {mode === "unity" && unity && unityLocation && (
        <UnityNotice key={unityLocation} location={unityLocation} unity={unity} onDone={focusTree} />
      )}
      {!model.roots.length && (
        <div className={styles.empty}>
          {txTemplate(`Nothing to show in ${VIEW_MODES.find(([id]) => id === mode)?.[1] ?? "this view"}`)}
        </div>
      )}
      <Tree<ProjectNode>
        stickyScroll
        horizontalScroll={options.horizontalScroll}
        // Windows and Linux keep the native horizontal scrollbar, visible while the tree overflows.
        overlayHorizontalScrollbar={isMacHost()}
        speedSearchAbove
        aria-label="Project"
        focusContext="projectViewFocus"
        jumpToSourceAction="project.open"
        handleRef={setTreeHandle}
        roots={model.roots}
        getKey={getKey}
        getLabel={getLabel}
        getDirectory={(node) =>
          node.group || node.placeholder ? null : targetFolder(segmentTarget(node, selectedSegments.get(node.key)))
        }
        getChildren={getChildren}
        isExpandable={isExpandable}
        // A file, a class or a member expands with its chevron; double-click and Enter open it.
        activateExpandable={(node) =>
          !!node.classChild || (!node.dir && !isArchiveNode(node) && (!node.group || model.children.has(node.key)))
        }
        loadChildren={loadChildren}
        showLoadingRow={showLoadingRow}
        renderNode={renderNode}
        rowTint={(n) =>
          n.excluded ? EXCLUDED_TINT : n.group || n.placeholder ? undefined : fileColors?.(n.path, n.dir)
        }
        expanded={expanded}
        onExpandedChange={onExpandedChange}
        selected={selected}
        onSelectionChange={onSelectionChange}
        onActivate={onActivate}
        onContextMenu={onContextMenu}
      />
      {drag &&
        createPortal(
          <div className={styles.dragGhost} style={{ left: drag.x + 12, top: drag.y + 8 }} aria-hidden>
            <Icon name={drag.paths.length > 1 ? "list" : fileIconName(drag.label)} size={14} />
            <span>{drag.label}</span>
            {drag.copy && <Icon name="plus" size={12} />}
          </div>,
          document.body,
        )}
    </div>
  );
}
