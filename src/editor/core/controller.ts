/**
 * Editor controller: tabs/splits store, editor slots, focus + context keys,
 * status, navigation history, autosave. The React views and actions talk to
 * this singleton; other features use the EditorService and editor/api.
 */
import { saveOnBlur } from "./saveOnBlur";
import type { ReactNode } from "react";
import { create } from "zustand";
import { setContext } from "@/platform/context";
import { insideAnyOf, ipcPath, isSameOrInside } from "@/platform/paths";
import { movedPath, onFilesMoved, pendingFileMoves } from "@/platform/fileOps";
import { basename, dirname, provideProjectDraftFlush, useProject } from "@/platform/project";
import { editorPrefs } from "@/platform/editorSettings";
import {
  _emitEditorEvent,
  _setEditorSwitching,
  _provideNavigationHistory,
  _provideOpenEditorPaths,
  _setActiveEditor,
  focusedCellEditor,
  isLibraryPath,
  markLibraryFile,
  shownLine,
  type DocumentAttachmentOptions,
  type NavigationLocation,
} from "@/editor/api";
import {
  clearProjectViewLead,
  clearTextEditorWrapperOverrides,
  defaultTextEditorWrapperFor,
  getFileDecoration,
  moveTextEditorWrapperOverrides,
  notifications,
  openFileExternally,
  opensExternally,
  pruneClosedOptionWrapperOverrides,
  registerEditorKind,
  resolveFileEditor,
  uriOpenerFor,
  useContributions,
  useEditorDocuments,
  useStandaloneEditor,
  useTextEditorWrappers,
  type EditorCloseSession,
  type EditorInput,
  type EditorKindContribution,
  type OpenOptions,
  type FileEditorResolution,
  type OpenEditorTab,
  type TextEditorWrapperContribution,
} from "@/workbench/contributions";
import { useDistractionFree } from "@/workbench/distractionFree";
import { featuresReady, featuresReadyNow } from "@/platform/startupReadiness";
import { useLineNumberOptions } from "./cm/lineNumberOptions";
import { restoreMaximizedToolWindow } from "@/workbench/toolwindows/store";
import { ask, confirm } from "@/workbench/messages";
import { t, tx } from "@/platform/i18n";
import { call, commands, isErrorKind, isTauri, type Range } from "@/platform/ipc";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { handOff } from "./embeddedDocuments";
import { openLightweightEditor } from "./openLightweightEditor";
import { windowBackgroundHex } from "@/workbench/theme";
import { chooseSavePath } from "@/platform/choosePath";
import type { DialogFilter as SaveDialogFilter } from "@/platform/dialog";
import { effectivePomOf, isUntitledUri, untitledTitle } from "@/platform/virtualDocs";
import { isRemoteWindow, projectLocation, takeTransportSwitchSource } from "@/platform/remote";
import { auxiliaryWindow } from "@/platform/auxWindow";
import { fileIconName, type MenuItem } from "@/ui";
import { FileLoading } from "./view/FileLoading";
import {
  activateTab,
  adjacentPane,
  changeSplitOrientation,
  closeAll,
  closeKey,
  closeOthers,
  closeTab,
  closeToLeft,
  closeToRight,
  closeUnmodified,
  cycleTab,
  enforceTabLimit,
  findTab,
  initialTabsState,
  mergeSessionTabs,
  movePaneToEdge,
  moveTab,
  moveTabToNewSplit,
  neighbourPane,
  openKeys,
  openTab,
  paneIds,
  paneOf,
  promoteTab,
  removePane,
  reopenClosed,
  rotateSplit,
  setActivePane,
  spatialAdjacentPane,
  splitAtEdge,
  sortTabs,
  splitPane,
  replaceTab,
  swapPane,
  tabOptions,
  togglePin,
  unsplitAll,
  type SplitEdge,
  type Tab,
  type TabsState,
} from "./model/tabs";
import { DocumentManager, useDocMeta } from "./model/document";
import { attachDocument } from "./model/attachment";
import { installDiskSync } from "./diskSync";
import {
  closedDocuments,
  combinedError,
  customDocuments,
  documentDirty,
  documentLifecycle,
  failures,
  inputBusy,
  inputDirty,
  type CustomDocument,
} from "./model/customDocuments";
import { EditorSlot, type SlotHost } from "./model/slot";
import { NavigationHistory } from "./model/navHistory";
import { EditHistory } from "./model/editHistory";
import {
  beginSessionRestoreGuard,
  clearSessionRestoreGuard,
  loadSession,
  restoreTabsState,
  serializeSession,
  sessionLibraryFiles,
  storeSession,
  type FileViewState,
} from "./model/session";
import { confirmOpenLongLineFile } from "./longLinePrompt";
import { docBackend, type DocBackend } from "./backend";
import { isClassFile, isLibraryJavaSource } from "@/platform/classFiles";
import { isVirtualUri, virtualDocument } from "@/platform/virtualDocs";
import type { DocId, VirtualDocument } from "@/platform/ipc";
import { frameScheduler, type Scheduler } from "./sync/DocSync";
import { clearBreadcrumbOverrides, pruneBreadcrumbOverrides } from "./breadcrumbs";
import {
  equalizeSplits,
  maximizeSplitAxis,
  resizeSplit,
  snapshotSplitLayouts,
  toggleMaximizedInSplit,
} from "./splitSizes";
import { buildTabContextMenu, showEditorContextMenu } from "./contextMenus";

// A native Windows spelling of the same file must not mint a second tab: the UI's canonical
// paths are `/`-separated, so use that form for tab identity as well.
export const fileKey = (path: string) => `file:${ipcPath(path)}`;
export const fileInput = (path: string): EditorInput => ({ kind: "file", key: fileKey(path), path });

/** A file's tab while the IDE asks which editor shows it, when that takes a moment (a busy remote host). */
export const FILE_LOADING_KIND = "file-loading";
const loadingKey = (path: string) => `${FILE_LOADING_KIND}:${ipcPath(path)}`;
const loadingInput = (path: string): EditorInput => ({ kind: FILE_LOADING_KIND, key: loadingKey(path), path });
/** How long the editor choice may take before the file gets a loading tab. */
const LOADING_TAB_AFTER_MS = 150;

/** `data` of a `virtual` editor input: what the tab and its notice show. */
export interface VirtualInputData {
  title: string;
  description: string | null;
  decompiled: boolean;
}

export const virtualKey = (uri: string) => `virtual:${uri}`;
/**
 * A read-only virtual document (library class from a language server). Its
 * `path` is the URI, which also identifies its document model.
 */
export const virtualInput = (
  vd: Pick<VirtualDocument, "uri" | "title" | "description" | "decompiled">,
): EditorInput => ({
  kind: "virtual",
  key: virtualKey(vd.uri),
  path: vd.uri,
  data: { title: vd.title, description: vd.description, decompiled: vd.decompiled } satisfies VirtualInputData,
});

/**
 * An editable new-file buffer (File › New File). Its `path` is the minted
 * `untitled:` URI, which identifies its document model; Save asks for a real
 * path and turns the tab into a file one.
 */
export const untitledInput = (uri: string): EditorInput => ({ kind: "untitled", key: uri, path: uri });

/** Inputs shown in the text editor: files, virtual documents and untitled buffers. */
export function isTextInput(input: EditorInput): input is EditorInput & { path: string } {
  return (input.kind === "file" || input.kind === "virtual" || input.kind === "untitled") && !!input.path;
}

export const useTabs = create<TabsState>(() => initialTabsState());

/** Session key of the LightEdit window: its tabs reopen the next time a window switches to LightEdit. */
export const LIGHT_EDIT_SESSION = "<lightEdit>";

export interface EditorStatus {
  path: string;
  doc: number;
  /** 0-based */
  line: number;
  col: number;
  offset: number;
  selectedChars: number;
  selectedLines: number;
  carets: number;
}

export const useEditorStatus = create<{ status: EditorStatus | null }>(() => ({ status: null }));
/** Per-tab open errors (file missing, too large…). */
export const useTabErrors = create<Record<string, string>>(() => ({}));
/** Per-tab find bar state (open / replace mode), like IDEA's per-editor search session. */
export const useFindBars = create<Record<string, { replace: boolean; seq: number } | undefined>>(() => ({}));
/** Text file entry shown first in the save dialog's type dropdown. */
const TXT_FILTER = { name: "Text files (*.txt)", extensions: ["txt"] };

/**
 * The save dialog's type dropdown: every registered language (its name and
 * extensions), plus plain text and an all-files escape hatch. Picking a type
 * makes the OS append that extension; the backend re-detects from the path.
 */
let cachedLanguageFilters: SaveDialogFilter[] | null = null;
async function languageFilters(): Promise<SaveDialogFilter[]> {
  cachedLanguageFilters ??= await commands
    .languages()
    .catch(() => [] as { name: string; extensions: string[] }[])
    .then((languages) => [
      TXT_FILTER,
      ...languages
        .filter((l) => l.extensions.length > 0)
        .map((l) => ({ name: `${l.name} (${l.extensions.map((e) => `*.${e}`).join(", ")})`, extensions: l.extensions }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      { name: "All files (*.*)", extensions: ["*"] },
    ]);
  return cachedLanguageFilters ?? [];
}

export const useGotoLine = create<{ open: boolean }>(() => ({ open: false }));

/** Paths of open file tabs, all panes in visual order, unique. */
export function openFilePaths(s: TabsState): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of paneIds(s))
    for (const t of s.panes[id]?.tabs ?? [])
      if (t.input.kind === "file" && t.input.path && !seen.has(t.input.path)) {
        seen.add(t.input.path);
        out.push(t.input.path);
      }
  return out;
}

/** Editor Tabs › Sort tabs alphabetically: by file name. */
function tabSortKey(input: EditorInput): string {
  return basename(untitledTitle(input.path ?? input.key));
}

function isTextTab(tab: Tab | null | undefined): tab is Tab & { input: { path: string } } {
  return !!tab && isTextInput(tab.input);
}

/** How long (ms) opening a library source waits for the Java server before it shows the archive's own file. */
const LIBRARY_SOURCE_WAIT = 2000;

/**
 * The document a server answered for the class or source `path`, as editors name it. The file a
 * server keeps for a library class (an entry of an archive) is read-only.
 */
function libraryTarget(path: string, target: string): string {
  if (isVirtualUri(target)) return target;
  const file = ipcPath(target);
  if (path.includes("!/")) markLibraryFile(file);
  return file;
}

/** Remembered view states of closed files, least-recently-used evicted past this. */
const CLOSED_VIEWS_CAP = 200;

/** Keys of untitled buffers whose last tab the transition `before` → `after` closes. */
function closedUntitledKeys(before: TabsState, after: TabsState): string[] {
  const open = openKeys(after);
  const out = new Set<string>();
  for (const pane of Object.values(before.panes))
    for (const tab of pane.tabs) if (tab.input.kind === "untitled" && !open.has(tab.input.key)) out.add(tab.input.key);
  return [...out];
}

type EditorKinds = ReturnType<typeof useContributions.getState>["editorKinds"];

interface OpenRequest {
  project: number;
  admission: number;
  sequence: number;
  activation: number;
  pane: string;
}

/** A tab asked to rename itself in place. `nonce` restarts an edit that is already open. */
export const useTabRename = create<{ target: { paneId: string; tabId: string; nonce: number } | null }>(() => ({
  target: null,
}));

export function requestTabRename(paneId: string, tabId: string) {
  useTabRename.setState((s) => ({ target: { paneId, tabId, nonce: (s.target?.nonce ?? 0) + 1 } }));
}

/** Tab title of an editor input: the file name, or what its editor kind calls it. */
export function tabTitle(input: EditorInput, kinds: EditorKinds): string {
  if (input.kind === "file") return basename(input.path ?? input.key);
  if (input.kind === "untitled") return untitledTitle(input.path ?? input.key);
  if (input.kind === "virtual")
    return (input.data as VirtualInputData | undefined)?.title ?? basename(input.path ?? input.key);
  const kind = kinds.get(input.kind);
  try {
    return kind?.title(input) ?? input.key;
  } catch {
    return input.key;
  }
}

export function tabIcon(input: EditorInput, kinds: EditorKinds): string {
  if (input.kind === "file") return fileIconName(basename(input.path ?? ""), input.path ?? null);
  if (input.kind === "untitled") return fileIconName(untitledTitle(input.path ?? ""));
  if (input.kind === "virtual") {
    const uri = input.path ?? input.key;
    // Effective POM's title is "Effective POM (<module>)", so name-based lookup would fall back to file-text.
    if (effectivePomOf(uri)) return "file-maven";
    return fileIconName(tabTitle(input, kinds));
  }
  const kind = kinds.get(input.kind);
  try {
    return kind?.icon?.(input) ?? "file";
  } catch {
    return "file";
  }
}

/** A kind's trailing marker (status dot …); `null` when it has none. */
export function tabTrailing(input: EditorInput, kinds: EditorKinds): ReactNode {
  const kind = kinds.get(input.kind);
  try {
    return kind?.trailing?.(input) ?? null;
  } catch {
    return null;
  }
}

/** A kind's tab tint; `undefined` when it has none (the tab falls back to file colours). */
export function tabTint(input: EditorInput, kinds: EditorKinds): string | undefined {
  const kind = kinds.get(input.kind);
  try {
    return kind?.tabTint?.(input);
  } catch {
    return undefined;
  }
}

/** Unsaved changes or a VCS status: what Close Unmodified Tabs and the tab limit's policy keep. */
function tabModified(tab: Tab): boolean {
  return (
    (inputDirty(tab.input, useContributions.getState().editorKinds) ?? false) ||
    !!(tab.input.path && (useDocMeta.getState()[tab.input.path]?.dirty || getFileDecoration(tab.input.path)?.color))
  );
}

/** Whether `input` opens in the preview tab when asked: always for kinds that reuse one, else per the setting. */
function previewTabsFor(input: EditorInput, kinds: ReadonlyMap<string, EditorKindContribution>): boolean {
  return editorPrefs().tabs.previewTab || !!kinds.get(input.kind)?.reusesPreviewTab;
}

export class EditorController implements SlotHost {
  manager: DocumentManager;
  readonly slots = new Map<string, EditorSlot>();
  private pending = new Map<string, Promise<EditorSlot | null>>();
  readonly nav = new NavigationHistory();
  private readonly vimNav = new NavigationHistory(Date.now, true);
  readonly edits = new EditHistory();
  private navSuppress = 0;
  /** Caret explicitly placed by a user click/navigation, protected from passive `shownLine` scroll overwrites. */
  private pinnedNavCaret: { slot: EditorSlot; line: number } | null = null;
  activeSlot: EditorSlot | null = null;
  private lastTextTabId: string | null = null;
  private previousPane: string | null = null;
  private pendingStatus: { cancel?: () => void } | null = null;
  private disposers: Array<() => void> = [];
  /** Project root (or {@link LIGHT_EDIT_SESSION}) whose editor session is being tracked (null while switching). */
  private sessionRoot: string | null = null;
  /** Session keys a window close dropped. Restoring one starts empty, and saves stay empty until then. */
  private forgottenSessions = new Set<string>();
  private sessionTimer: ReturnType<typeof setTimeout> | undefined;
  /** Restored caret / scroll per path, applied when the file's first slot is created. */
  private restoredViews = new Map<string, FileViewState>();
  /** Library sources being looked up in the Java server. */
  private librarySources = new Map<string, Promise<string | null>>();
  /** The project that was told its Java server uses another JDK. */
  private otherJavaNoticed: number | null = null;
  /** Last caret / scroll of files whose tab is no longer open (LRU-bounded), restored once on reopen. */
  private closedViews = new Map<string, FileViewState>();
  /** Tabs created by session restore; dropped silently if their file is gone. */
  private restoredTabs = new Set<string>();
  /** When each input key was last the active tab (a counter, across panes). */
  private lastActive = new Map<string, number>();
  private activeClock = 0;
  /** Serializes close decisions without retaining a stale tabs snapshot. */
  private removalTail: Promise<unknown> = Promise.resolve();
  private closingDocuments = new Map<string, Promise<void>>();
  private preparedDocuments = new Map<string, CustomDocument>();
  private closeSession: EditorCloseSession | null = null;
  private closeCommitted = false;
  private projectGeneration = 0;
  private restoreRequest = 0;
  private replacingProject = false;
  private admissionGeneration = 0;
  private openSequence = 0;
  private selectionRequests = new Map<string, number>();
  private activationGeneration = 0;
  private navGeneration = 0;
  /** The disk conflict each path's notification reports, until its document is clean again. */
  private diskConflicts = new Map<string, { doc: DocId }>();
  private admitting = false;
  private readonly reselectListeners = new Set<(input: EditorInput | null) => void>();
  /** Tabs restored from a saved session: not a user's activation, so a pending open still activates its tab. */
  private restoring = false;
  private closeRequests = 0;
  private projectTransition: Promise<void> = Promise.resolve();
  /** Pending crash-loop guard for the active file restored on startup, cleared once mounted stably. */
  private restoreGuard: { root: string; path: string; timer?: ReturnType<typeof setTimeout> } | null = null;
  /** Files with extremely long lines the user already approved opening in this session. */
  private longLineApproved = new Set<string>();

  constructor(backend: DocBackend = docBackend(), scheduler?: Scheduler) {
    this.manager = new DocumentManager(
      backend,
      {
        settings: () => useProject.getState().settings ?? useProject.getState().project?.settings,
        notify: (n) => notifications().notify(n),
        saveAs: (model) => this.saveUntitled(model),
      },
      scheduler,
    );
  }

  start() {
    this.manager.start();
    this.disposers.push(
      registerEditorKind({
        kind: FILE_LOADING_KIND,
        component: FileLoading,
        title: (input) => basename(input.path ?? ""),
        icon: (input) => fileIconName(input.path ?? ""),
        canNavigate: () => false,
      }),
    );
    this.disposers.push(provideProjectDraftFlush(() => this.flushUntitledDrafts()));
    _provideNavigationHistory(() => this.nav.snapshot());
    _provideOpenEditorPaths(() => openFilePaths(useTabs.getState()));
    let prevTabs = useTabs.getState();
    this.disposers.push(
      useTabs.subscribe((s, previous) => {
        const open = openKeys(s);
        const live = new Set<string>();
        for (const pane of Object.values(s.panes)) for (const tab of pane.tabs) live.add(tab.id);
        const closed = new Map<string, EditorInput>();
        const closedTabs: Tab[] = [];
        for (const pane of Object.values(previous.panes))
          for (const tab of pane.tabs) {
            if (!live.has(tab.id)) closedTabs.push(tab);
            if (!open.has(tab.input.key)) closed.set(tab.input.key, tab.input);
          }
        if (!this.replacingProject) {
          const kinds = useContributions.getState().editorKinds;
          for (const tab of closedTabs) kinds.get(tab.input.kind)?.onTabClose?.(tab.id, tab.input);
          for (const input of closed.values()) kinds.get(input.kind)?.onClose?.(input);
        }
        const prev = prevTabs;
        prevTabs = s;
        if (s.activePane !== prev.activePane && s.panes[prev.activePane]) this.previousPane = prev.activePane;
        if (
          !this.admitting &&
          !this.restoring &&
          (s.activePane !== prev.activePane || s.panes[s.activePane]?.active !== prev.panes[prev.activePane]?.active)
        )
          ++this.activationGeneration;
        this.stampActive(s);
        this.onTabsChanged(prev, s);
        const kinds = useContributions.getState().editorKinds;
        const standalone = Object.values(s.panes)
          .flatMap((pane) => pane.tabs)
          .find((tab) => kinds.get(tab.input.kind)?.standalone);
        useStandaloneEditor.setState({ title: standalone ? tabTitle(standalone.input, kinds) : null });
      }),
      useEditorDocuments.subscribe(() => {
        const current = useTabs.getState();
        const kinds = useContributions.getState().editorKinds;
        let next = current;
        for (const [paneId, pane] of Object.entries(current.panes)) {
          for (const tab of pane.tabs) {
            if (tab.preview && inputDirty(tab.input, kinds)) next = promoteTab(next, paneId, tab.id);
          }
        }
        if (next !== current) useTabs.setState(next, true);
      }),
    );
    tabOptions.activateOnClose = editorPrefs().tabs.activateOnClose as typeof tabOptions.activateOnClose;
    let prevSettings = useProject.getState().settings;
    let prevScope = projectLocation(useProject.getState().project?.root);
    let prevLight = useProject.getState().lightEdit;
    this.disposers.push(
      useProject.subscribe((s, previous) => {
        if (s.settings !== prevSettings) {
          prevSettings = s.settings;
          tabOptions.activateOnClose = editorPrefs(s.settings).tabs
            .activateOnClose as typeof tabOptions.activateOnClose;
          this.manager.applySettings();
        }
        const scope = projectLocation(s.project?.root);
        // Entering or leaving LightEdit replaces the backend's documents too.
        if (scope !== prevScope || s.lightEdit !== prevLight || (s.opening && s.project !== previous.project)) {
          const oldScope = prevScope;
          prevScope = scope;
          prevLight = s.lightEdit;
          this.saveSession();
          const carriedFrom = takeTransportSwitchSource();
          if (carriedFrom && scope && carriedFrom === oldScope) {
            const carried = loadSession(carriedFrom);
            if (carried) storeSession(scope, carried);
          }
          this.sessionRoot = null;
          const generation = ++this.projectGeneration;
          const documents = customDocuments(useTabs.getState(), useContributions.getState().editorKinds);
          // The destination registry may assign a different key to a carried draft.
          // A missing entry means the source project kept the draft.
          const paths = s.lightEdit ? s.lightEditCarriedUntitled : s.project?.carriedUntitled;
          const oldPaths = previous.lightEdit ? previous.lightEditCarriedUntitled : previous.project?.carriedUntitled;
          const carriedPaths = paths === oldPaths ? undefined : paths;
          const unopenedDrafts = new Set(Object.values(carriedPaths ?? {}));
          const carriedUntitled: Tab[] = [];
          let carriedActive: string | null = null;
          const cs = useTabs.getState();
          for (const pane of scope || s.lightEdit ? Object.values(cs.panes) : []) {
            for (const tab of pane.tabs) {
              const path = tab.input.path;
              if (!path || !isUntitledUri(path)) continue;
              const next = carriedPaths ? carriedPaths[path] : path;
              if (!next) continue;
              unopenedDrafts.delete(next);
              carriedUntitled.push({ ...tab, input: untitledInput(next) });
              if (pane.id === cs.activePane && pane.active === tab.id) carriedActive = tab.id;
            }
          }
          // The guard decided already. Disposal must never prompt or autosave
          // custom documents after the backend has replaced their project.
          this.replacingProject = true;
          _setEditorSwitching(true);
          const restoredDrafts = new Set<string>();
          try {
            useTabs.setState(initialTabsState(), true);
            this.manager.releaseProjectDocuments(!carriedPaths && (!!scope || s.lightEdit));
            if (carriedUntitled.length || unopenedDrafts.size) {
              let st = useTabs.getState();
              const firstPane = paneIds(st)[0]!;
              let active: string | null = null;
              for (const tab of carriedUntitled) {
                const opened = openTab(st, firstPane, tab.input, { activate: false, pinned: tab.pinned });
                st = opened.state;
                restoredDrafts.add(opened.tabId);
                if (tab.id === carriedActive) active = opened.tabId;
              }
              for (const path of unopenedDrafts) {
                const opened = openTab(st, firstPane, untitledInput(path), { activate: false });
                st = opened.state;
                restoredDrafts.add(opened.tabId);
              }
              if (active) st = activateTab(st, firstPane, active);
              useTabs.setState(st, true);
            }
          } finally {
            this.replacingProject = false;
            _setEditorSwitching(false);
          }
          this.closeSession = null;
          this.closeCommitted = false;
          this.preparedDocuments.clear();
          this.nav.clear();
          this.vimNav.clear();
          this.pinnedNavCaret = null;
          this.edits.clear();
          this.restoredTabs.clear();
          this.restoredViews.clear();
          this.closedViews.clear();
          clearTextEditorWrapperOverrides();
          this.projectTransition = Promise.all([
            this.releaseDocuments(documents.values()).catch((e) => this.documentError(e)),
            ...Array.from(restoredDrafts, (id) => this.ensureSlot(id)),
          ]).then(() => {
            if (generation !== this.projectGeneration) return;
            if (scope) return this.restoreSession(scope);
            else if (s.lightEdit) return this.restoreSession(LIGHT_EDIT_SESSION);
          });
        } else if (previous.opening && !s.opening && this.closeCommitted) {
          // A failed project open returns to the same project.
          this.closeSession?.cancel();
        }
      }),
    );
    // Gutter, centred column and sticky lines follow Distraction Free Mode.
    this.disposers.push(useDistractionFree.subscribe(() => this.manager.applySettings()));
    // Vim's `number` / `relativenumber` change every editor's line numbers.
    this.disposers.push(useLineNumberOptions.subscribe(() => this.manager.applySettings()));
    this.disposers.push(
      useTextEditorWrappers.subscribe(({ wrappers }) => {
        this.upgradeWrappedImageTabs(wrappers);
      }),
    );
    if (prevScope) this.projectTransition = this.restoreSession(prevScope);
    if (this.manager.backend.onFsChanged)
      this.disposers.push(this.manager.backend.onFsChanged((e) => this.onFilesRemoved(e.removed)));
    if (this.manager.backend.onExcludedDirsChanged)
      this.disposers.push(this.manager.backend.onExcludedDirsChanged((e) => void this.onExcludedDirsChanged(e.dirs)));
    // Back / Forward and Last Edit Location keep the places in a renamed or moved file, as in IDEA.
    this.disposers.push(
      onFilesMoved((moves) => {
        const moved = (path: string) => movedPath(path, moves);
        this.nav.movePaths(moved);
        this.vimNav.movePaths(moved);
        this.edits.movePaths(moved);
        moveTextEditorWrapperOverrides(moved);
      }),
    );
    if (this.manager.backend.onDiskConflict)
      this.disposers.push(this.manager.backend.onDiskConflict((e) => this.onDiskConflict(e.doc, e.path, e.deleted)));
    // A save (from any window), a reload or closing the document ends the conflict.
    this.disposers.push(
      this.manager.backend.onDirty((e) => {
        if (e.dirty) return;
        for (const [path, conflict] of this.diskConflicts)
          if (conflict.doc === e.doc) {
            this.diskConflicts.delete(path);
            notifications().expire?.(`disk-conflict:${path}`);
          }
      }),
    );
    const onWindowBlur = () => {
      if (this.autoSave() && !this.closeSession) {
        void this.manager.saveAll("auto");
        void this.saveCustomDocuments(true).catch((e) => this.documentError(e));
      }
    };
    if (this.manager.backend.onApplicationDeactivated)
      this.disposers.push(this.manager.backend.onApplicationDeactivated(onWindowBlur));
    const onPageHide = () => this.saveSession();
    if (typeof window !== "undefined") {
      if (this.manager.backend.syncFromDisk)
        this.disposers.push(
          installDiskSync(
            () => this.manager.backend.syncFromDisk!(),
            () => !this.closeSession,
          ),
        );
      window.addEventListener("blur", onWindowBlur);
      window.addEventListener("pagehide", onPageHide);
      window.addEventListener("beforeunload", onPageHide);
      this.disposers.push(() => {
        window.removeEventListener("blur", onWindowBlur);
        window.removeEventListener("pagehide", onPageHide);
        window.removeEventListener("beforeunload", onPageHide);
      });
    }
    this.publishContext();
  }

  stop() {
    this.pendingStatus?.cancel?.();
    this.pendingStatus = null;
    this.saveSession();
    this.sessionRoot = null;
    ++this.projectGeneration;
    clearTimeout(this.sessionTimer);
    if (this.restoreGuard) {
      clearTimeout(this.restoreGuard.timer);
      clearSessionRestoreGuard(this.restoreGuard.root);
      this.restoreGuard = null;
    }
    const documents = customDocuments(useTabs.getState(), useContributions.getState().editorKinds);
    this.disposers.splice(0).forEach((d) => d());
    this.closeSession = null;
    this.closeCommitted = false;
    this.preparedDocuments.clear();
    this.pinnedNavCaret = null;
    for (const slot of this.slots.values()) slot.dispose();
    this.slots.clear();
    this.lastTextTabId = null;
    clearBreadcrumbOverrides();
    clearTextEditorWrapperOverrides();
    this.selectionRequests.clear();
    this.longLineApproved.clear();
    this.manager.stop();
    useTabs.setState(initialTabsState(), true);
    useStandaloneEditor.setState({ title: null });
    void this.releaseDocuments(documents.values()).catch((e) => this.documentError(e));
  }

  private autoSaveHolds = 0;

  suspendAutoSave(): () => void {
    ++this.autoSaveHolds;
    return () => {
      --this.autoSaveHolds;
    };
  }

  autoSave(): boolean {
    return this.autoSaveHolds === 0 && this.manager.settings()?.files?.autoSave !== false;
  }

  // --- tab store reactions -------------------------------------------------

  private onTabsChanged(prev: TabsState, next: TabsState) {
    const live = new Set<string>();
    const nextFilePaths = new Set<string>();
    for (const p of Object.values(next.panes)) {
      for (const t of p.tabs) {
        live.add(t.id);
        if (t.input.kind === "file" && t.input.path) nextFilePaths.add(ipcPath(t.input.path));
      }
    }
    const closedFilePaths = new Set<string>();
    for (const p of Object.values(prev.panes)) {
      for (const t of p.tabs) {
        if (t.input.kind === "file" && t.input.path) {
          const key = ipcPath(t.input.path);
          if (!nextFilePaths.has(key)) closedFilePaths.add(key);
        }
      }
    }
    pruneBreadcrumbOverrides(live);
    pruneClosedOptionWrapperOverrides(closedFilePaths);
    for (const id of this.selectionRequests.keys()) if (!live.has(id)) this.selectionRequests.delete(id);

    for (const [id, slot] of this.slots) {
      if (!live.has(id)) {
        this.slots.delete(id);
        if (this.lastTextTabId === id) this.lastTextTabId = null;
        if (this.activeSlot === slot) this.setActiveSlot(null);
        // Remember the view state of a file that loses its last tab, so
        // reopening it can come back where it was (IDEA's editor history).
        const path = slot.model.path;
        if (path && !isUntitledUri(path)) {
          const state = slot.viewState();
          this.closedViews.delete(path);
          this.closedViews.set(path, state);
          while (this.closedViews.size > CLOSED_VIEWS_CAP) {
            const oldest = this.closedViews.keys().next().value;
            if (oldest === undefined) break;
            this.closedViews.delete(oldest);
          }
        }
        slot.dispose();
      }
    }
    const bars = Object.entries(useFindBars.getState()).filter(([id, bar]) => bar && !live.has(id));
    if (bars.length) useFindBars.setState(Object.fromEntries(bars.map(([id]) => [id, undefined])));
    for (const id of Object.keys(useTabErrors.getState()))
      if (!live.has(id))
        useTabErrors.setState((s) => {
          const n = { ...s };
          delete n[id];
          return n;
        }, true);

    // Save only a document that remains open. A discarded/closing document must
    // never be saved by the tab removal that follows its close decision.
    if (this.autoSave() && !this.closeSession) {
      const saved = new Set<string>();
      const open = openKeys(next);
      for (const [paneId, pane] of Object.entries(prev.panes)) {
        const now = next.panes[paneId];
        if (pane.active && now && now.active !== pane.active) {
          const slot = this.slots.get(pane.active);
          if (slot) void slot.model.save("auto").catch(() => {});
          const input = pane.tabs.find((t) => t.id === pane.active)?.input;
          if (input && open.has(input.key) && !saved.has(input.key) && !this.preparedDocuments.has(input.key)) {
            saved.add(input.key);
            const lifecycle = documentLifecycle(input, useContributions.getState().editorKinds);
            if (lifecycle && documentDirty({ input, lifecycle }))
              void lifecycle.save(input).catch((e) => this.documentError(e));
          }
        }
      }
    }

    // Active editor follows the active pane's active tab.
    const tab = this.activeTabOf(next);
    if (prev.activePane !== next.activePane || this.activeTabOf(prev)?.id !== tab?.id) clearProjectViewLead();
    const slot = tab && isTextTab(tab) ? (this.slots.get(tab.id) ?? null) : null;
    if (slot !== this.activeSlot) this.setActiveSlot(slot, tab);
    this.publishContext();
    for (const id of this.restoredTabs) if (!live.has(id)) this.restoredTabs.delete(id);
    this.scheduleSessionSave();
  }

  // --- session (open tabs, splits, carets per project) ---------------------------

  private upgradeWrappedImageTabs(wrappers: ReadonlyMap<string, TextEditorWrapperContribution>) {
    const s = useTabs.getState();
    let changed = false;
    const panes: TabsState["panes"] = {};
    const toEnsure: string[] = [];
    for (const [paneId, pane] of Object.entries(s.panes)) {
      let paneChanged = false;
      const tabs = pane.tabs.map((tab) => {
        const path = tab.input.path;
        if (
          tab.input.kind === "image" &&
          path &&
          defaultTextEditorWrapperFor(wrappers, path) &&
          !pane.tabs.some((other) => other.id !== tab.id && other.input.key === fileKey(path))
        ) {
          paneChanged = true;
          changed = true;
          if (pane.active === tab.id) toEnsure.push(tab.id);
          return { ...tab, input: fileInput(path) };
        }
        return tab;
      });
      panes[paneId] = paneChanged ? { ...pane, tabs } : pane;
    }
    if (!changed) return;
    useTabs.setState({ ...s, panes }, true);
    for (const tabId of toEnsure) void this.ensureSlot(tabId);
  }

  private scheduleSessionSave() {
    if (!this.sessionRoot) return;
    clearTimeout(this.sessionTimer);
    if (this.restoreGuard) {
      clearTimeout(this.restoreGuard.timer);
      clearSessionRestoreGuard(this.restoreGuard.root);
      this.restoreGuard = null;
    }
    this.sessionTimer = setTimeout(() => this.saveSession(), 400);
  }

  /** Writes the editor session of the tracked project now. */
  saveSession() {
    clearTimeout(this.sessionTimer);
    if (this.restoreGuard) {
      clearTimeout(this.restoreGuard.timer);
      clearSessionRestoreGuard(this.restoreGuard.root);
      this.restoreGuard = null;
    }
    const root = this.sessionRoot;
    if (!root) return;
    // Editor kinds register with their features; a save before they are all in would drop their tabs.
    if (!featuresReadyNow()) {
      void featuresReady().then(() => {
        if (this.sessionRoot === root) this.saveSession();
      });
      return;
    }
    if (this.forgottenSessions.has(root)) {
      storeSession(root, null);
      return;
    }
    const files: Record<string, FileViewState> = Object.fromEntries(this.restoredViews);
    for (const slot of this.slots.values()) {
      if (slot.disposed) continue;
      const path = slot.model.path;
      // Untitled buffers have no file to restore a caret for (and are not saved as tabs).
      if (isUntitledUri(path)) continue;
      // The last focused slot of a document wins over other split copies.
      if (files[path] && slot.model.lastFocused !== slot && !this.restoredViews.has(path)) continue;
      files[path] = slot.viewState();
    }
    // Files without an open tab: their last state is remembered, but an open
    // tab's live view state wins (serializeSession splits `files` by layout).
    for (const [path, state] of this.closedViews) if (!files[path]) files[path] = state;
    const kinds = useContributions.getState().editorKinds;
    storeSession(
      root,
      serializeSession(useTabs.getState(), files, (input) => !!kinds.get(input.kind)?.restorable, isLibraryPath),
    );
  }

  /** Drops this window's saved tabs. Later saves keep them dropped until the close is undone. */
  forgetSavedTabs() {
    const root = this.sessionRoot ?? this.openSessionKey();
    if (!root) return;
    this.forgottenSessions.add(root);
    if (this.sessionRoot === root) this.saveSession();
    else storeSession(root, null);
  }

  /** Writes the open tabs again after {@link forgetSavedTabs}, when the close did not happen. */
  keepSavedTabs() {
    const root = this.sessionRoot;
    if (!root || !this.forgottenSessions.delete(root)) return;
    this.saveSession();
  }

  private openSessionKey(): string | null {
    const s = useProject.getState();
    const scope = projectLocation(s.project?.root);
    if (scope) return scope;
    if (s.lightEdit) return LIGHT_EDIT_SESSION;
    return null;
  }

  /** Reopens the tabs, splits and carets saved for `root` (after the project opened). */
  async restoreSession(root: string) {
    // The project window owns the saved layout; a lightweight window shows what it was opened for.
    if (auxiliaryWindow()) return;
    const request = ++this.restoreRequest;
    const generation = this.projectGeneration;
    // Tabs of every editor kind restore, so wait until the deferred features registered them.
    if (!featuresReadyNow()) {
      await featuresReady();
      if (request !== this.restoreRequest || generation !== this.projectGeneration) return;
    }
    this.sessionRoot = root;
    // A window close dropped this session: the next open starts from the tabs opened now.
    if (this.forgottenSessions.delete(root)) return;
    const loaded = loadSession(root);
    if (!loaded) return;
    const guarded = beginSessionRestoreGuard(root, loaded);
    if (guarded.skippedPath) {
      const skippedPath = guarded.skippedPath;
      storeSession(root, guarded.session);
      notifications().notify({
        level: "warning",
        title: "Skipped tab after repeated crashes",
        body: tx`Closed ${skippedPath} while restoring the session so the editor could recover.`,
        group: "system",
      });
    }
    const session = guarded.session;
    if (!session) return;
    if (this.restoreGuard) clearTimeout(this.restoreGuard.timer);
    this.restoreGuard = guarded.guardedPath ? { root, path: guarded.guardedPath } : null;
    // Before the documents open: a library source opens read-only.
    for (const path of sessionLibraryFiles(session)) markLibraryFile(path);
    const state = restoreTabsState(session, fileKey);
    const kinds = useContributions.getState().editorKinds;
    for (const pane of Object.values(state.panes))
      pane.tabs = pane.tabs.map((tab) => {
        const lifecycle = documentLifecycle(tab.input, kinds);
        return lifecycle && !lifecycle.allowPreview ? { ...tab, preview: false } : tab;
      });
    const current = useTabs.getState();
    const liveKeys = openKeys(current);
    this.restoredViews = new Map(Object.entries(session.files).filter(([path]) => !liveKeys.has(fileKey(path))));
    this.closedViews = new Map(Object.entries(session.closed ?? {}).filter(([path]) => !liveKeys.has(fileKey(path))));
    this.restoredTabs = new Set(Object.values(state.panes).flatMap((p) => p.tabs.map((t) => t.id)));
    this.restoring = true;
    try {
      // A restore landing after tabs were already opened (e.g. a launched file
      // admitted while the transition was still in flight) must not wipe them.
      useTabs.setState(mergeSessionTabs(current, state), true);
    } finally {
      this.restoring = false;
    }
    if (liveKeys.size)
      // oxlint-disable-next-line no-await-in-loop -- enforcing a limit mutates tabs and can evict them; each pane must see the previous pane's result
      for (const paneId of paneIds(useTabs.getState())) await this.enforcePaneTabLimit(paneId, undefined, liveKeys);
    const next = useTabs.getState();
    for (const pane of Object.values(next.panes)) if (pane.active) void this.ensureSlot(pane.active);
    if (liveKeys.size) {
      const active = this.activeTabOf(next);
      if (active) {
        await this.ensureSlot(active.id);
        if (this.activeTabOf()?.id === active.id) this.focus();
      }
    }
  }

  private activeTabOf(s: TabsState = useTabs.getState()): Tab | null {
    const pane = s.panes[s.activePane];
    return pane?.tabs.find((t) => t.id === pane.active) ?? null;
  }

  // --- slots -------------------------------------------------------------------

  locateTab(tabId: string): { paneId: string; tab: Tab } | null {
    const s = useTabs.getState();
    for (const [paneId, p] of Object.entries(s.panes)) {
      const tab = p.tabs.find((t) => t.id === tabId);
      if (tab) return { paneId, tab };
    }
    return null;
  }

  slotFor(tabId: string): EditorSlot | null {
    return this.slots.get(tabId) ?? null;
  }

  /** Attach to a file for an edit without selecting its tab or creating a new one. */
  async attachDocument(path: string, options?: DocumentAttachmentOptions) {
    const doc = await attachDocument(this.manager, path, options);
    if (options?.preserveTabHistory) {
      const existing = findTab(useTabs.getState(), fileKey(path));
      if (existing) {
        try {
          await this.ensureSlot(existing.tab.id);
        } catch (e) {
          doc.release();
          throw e;
        }
      }
    }
    return doc;
  }

  /** Creates the slot of a file tab (opening its document) if needed. */
  ensureSlot(tabId: string, init?: { from?: EditorSlot }): Promise<EditorSlot | null> {
    const existing = this.slots.get(tabId);
    if (existing) return Promise.resolve(existing);
    const pending = this.pending.get(tabId);
    if (pending) return pending;
    const loc = this.locateTab(tabId);
    if (!loc || !isTextTab(loc.tab)) return Promise.resolve(null);
    const path = loc.tab.input.path;
    const model = this.manager.get(path);
    if (model) return Promise.resolve(this.createSlot(tabId, model, init));
    const p = this.manager
      .acquire(path)
      .then((m) => {
        if (!this.locateTab(tabId)) {
          this.manager.release(m);
          return null;
        }
        return this.slots.get(tabId) ?? this.createSlot(tabId, m, init);
      })
      .catch((e: unknown) => {
        if (!this.locateTab(tabId)) return null;
        if (this.restoredTabs.has(tabId) && isErrorKind(e, "notFound")) {
          // A file from the saved session no longer exists: drop its tab quietly.
          this.restoredTabs.delete(tabId);
          this.restoredViews.delete(path);
          this.closedViews.delete(path);
          const loc = this.locateTab(tabId);
          if (loc) this.apply((st) => (st.panes[loc.paneId] ? closeTab(st, loc.paneId, tabId) : st));
          return null;
        }
        const message = e instanceof Error ? e.message : String(e);
        useTabErrors.setState({ [tabId]: message });
        return null;
      })
      .finally(() => this.pending.delete(tabId));
    this.pending.set(tabId, p);
    return p;
  }

  private createSlot(tabId: string, model: import("./model/document").DocModel, init?: { from?: EditorSlot }) {
    // Copy caret/scroll from another slot of the same document when splitting.
    const from = init?.from ?? undefined;
    const slot = new EditorSlot(model, tabId, this, { from });
    this.slots.set(tabId, slot);
    const restored = this.restoredViews.get(model.path);
    if (restored && !from) {
      this.restoredViews.delete(model.path);
      slot.restoreView(restored);
    } else if (!from) {
      // A file that lost its tab comes back where it was, every time it reopens
      // (like IDEA's per-file editor history); closing refreshes the record.
      const closed = this.closedViews.get(model.path);
      if (closed) slot.restoreView(closed);
    }
    this.restoredTabs.delete(tabId);
    const active = this.activeTabOf();
    if (active?.id === tabId) this.setActiveSlot(slot);
    if (isLibraryJavaSource(model.path)) void this.upgradeLibrarySource(tabId, model.path).catch(() => {});
    return slot;
  }

  /** Called by the view host after mounting. */
  onMounted(slot: EditorSlot) {
    const active = this.activeTabOf();
    if (active?.id === slot.tabId) this.setActiveSlot(slot);
    if (this.restoreGuard && this.restoreGuard.path === slot.model.path && !this.restoreGuard.timer) {
      const guard = this.restoreGuard;
      // Wait for an animation frame plus a short settle window before disarming so a WebView
      // OOM during initial layout still trips the circuit breaker on reload.
      requestAnimationFrame(() => {
        if (this.restoreGuard !== guard) return;
        guard.timer = setTimeout(() => {
          if (this.restoreGuard !== guard) return;
          clearSessionRestoreGuard(guard.root);
          this.restoreGuard = null;
        }, 1500);
      });
    }
    if (slot.wantsFocus) {
      // Don't take focus back from a field the user entered while the frame was pending.
      const origin = document.activeElement && new WeakRef(document.activeElement);
      slot.focusAfterMount(() => {
        const current = document.activeElement;
        return (
          this.activeTabOf()?.id === slot.tabId &&
          (!current || current === document.body || current === origin?.deref())
        );
      });
    }
  }

  private setActiveSlot(slot: EditorSlot | null, nonTextTab: Tab | null = null) {
    const changed = slot !== this.activeSlot;
    if (changed) this.pinnedNavCaret = null;
    this.activeSlot = slot;
    if (slot) this.lastTextTabId = slot.tabId;
    _setActiveEditor(slot?.handle ?? null);
    if (changed) {
      _emitEditorEvent({
        type: "activeEditorChanged",
        path: slot?.model.path ?? nonTextTab?.input.path ?? null,
        doc: slot?.model.doc ?? null,
      });
      if (slot) {
        // The editor is the context again: the navigation bar leaves the project view's node.
        clearProjectViewLead();
        this.recordNav(slot, true);
      }
    }
    this.scheduleStatus();
  }

  // --- SlotHost ------------------------------------------------------------------

  onFocus(slot: EditorSlot) {
    slot.model.lastFocused = slot;
    clearProjectViewLead();
    const loc = this.locateTab(slot.tabId);
    if (loc) {
      const s = useTabs.getState();
      const next = activateTab(setActivePane(s, loc.paneId), loc.paneId, slot.tabId);
      if (next !== s) {
        this.recordLeaving();
        useTabs.setState(next, true);
      }
    }
    if (this.activeSlot !== slot) this.setActiveSlot(slot);
    else _setActiveEditor(slot.handle);
    setContext("editorTextFocus", true);
    setContext("editorFocus", true);
    this.publishContext();
  }

  onBlur(slot: EditorSlot) {
    setContext("editorTextFocus", false);
    if (!this.autoSave() || this.closeSession || this.closeRequests) return;
    saveOnBlur(
      () => !!slot.view?.hasFocus,
      () => {
        // A close prompt may have taken focus while this blur was queued.
        if (this.autoSave() && !this.closeSession && !this.closeRequests) void slot.model.save("auto").catch(() => {});
      },
    );
  }

  onSelection(slot: EditorSlot, navigatedFrom?: { line: number; col: number }, vimOnlyJump = false) {
    if (slot !== this.activeSlot) return;
    if (navigatedFrom && this.navSuppress === 0 && !slot.disposed) {
      // The place left behind is where the caret was right before the navigation.
      const paneId = this.locateTab(slot.tabId)?.paneId;
      const origin = { path: slot.model.path, ...navigatedFrom, ...(paneId ? { paneId } : {}) };
      this.pinnedNavCaret = { slot, line: slot.caret().line };
      const destination = this.slotLocation(slot, true);
      this.vimNav.update(origin);
      this.vimNav.update(destination, true);
      if (!vimOnlyJump) {
        this.nav.update(origin);
        this.nav.update(destination, true);
      }
    }
    // The status bar reflects the view state synchronously (programmatic and
    // synthetic selection changes included); events / history are throttled.
    this.publishStatus(slot);
    this.scheduleStatus();
    this.scheduleSessionSave();
  }

  onUserEdit(slot: EditorSlot) {
    if (!slot.model.virtual) {
      const c = slot.caret();
      this.edits.record({ path: slot.model.path, line: c.line, col: c.col });
    }
    const loc = this.locateTab(slot.tabId);
    if (loc?.tab.preview) useTabs.setState((s) => promoteTab(s, loc.paneId, slot.tabId), true);
  }

  onEscape(slot: EditorSlot): boolean {
    if (useFindBars.getState()[slot.tabId]) {
      useFindBars.setState({ [slot.tabId]: undefined });
      return true;
    }
    return false;
  }

  onContextMenu(slot: EditorSlot, e: MouseEvent) {
    showEditorContextMenu(slot, e);
  }

  // --- status / context ------------------------------------------------------------

  private scheduleStatus() {
    if (this.pendingStatus) return;
    const pending: { cancel?: () => void } = {};
    this.pendingStatus = pending;
    pending.cancel = frameScheduler(() => {
      this.pendingStatus = null;
      this.updateStatus();
    }, 100);
  }

  private updateStatus() {
    const slot = this.activeSlot;
    if (!slot || slot.disposed) {
      useEditorStatus.setState({ status: null });
      this.publishContext();
      return;
    }
    const status = this.publishStatus(slot);
    _emitEditorEvent({
      type: "caretMoved",
      doc: status.doc,
      path: status.path,
      line: status.line,
      col: status.col,
      offset: status.offset,
    });
    if (this.navSuppress === 0) {
      this.refreshCurrentPlace(this.nav);
      this.refreshCurrentPlace(this.vimNav);
    }
    this.publishContext();
  }

  /** Computes the status of `slot` from its current (view) state and stores it if changed. */
  private publishStatus(slot: EditorSlot): EditorStatus {
    const status = computeStatus(slot);
    const prev = useEditorStatus.getState().status;
    if (!prev || !sameStatus(prev, status)) useEditorStatus.setState({ status });
    return status;
  }

  publishContext() {
    const slot = this.activeSlot;
    const meta = slot?.model.getMeta();
    const s = useTabs.getState();
    // A focused notebook cell editor stands in for the active text editor (the notebook
    // publishes the editor context keys for it): republishing on tab churn keeps them on.
    const cell = focusedCellEditor();
    setContext("editorPath", slot?.model.path ?? null);
    setContext("editorLangId", meta?.language ?? null);
    setContext("editorReadOnly", !!meta?.readOnly);
    setContext("editorHasSelection", !!slot && slot.currentState().selection.ranges.some((r) => !r.empty));
    setContext(
      "editorTabsOpen",
      Object.values(s.panes).some((p) => p.tabs.length > 0),
    );
    setContext("editorSplit", paneIds(s).length > 1);
    setContext("editorTextFocus", cell ? cell.hasFocus : !!slot?.view?.hasFocus);
    setContext("textEditorActive", !!slot || !!cell);
  }

  // --- navigation history --------------------------------------------------------------

  private slotLocation(slot: EditorSlot, preferCaret = false): Omit<NavigationLocation, "time"> {
    const c = slot.caret();
    const pinned = this.pinnedNavCaret?.slot === slot && this.pinnedNavCaret.line === c.line;
    // A view standing in for the editor (Markdown Preview only) is where the reader is,
    // unless the user explicitly clicked/navigated the caret to a specific line.
    const shown = preferCaret || pinned ? null : shownLine(slot.model.path);
    const loc = shown === null || shown === c.line ? { line: c.line, col: c.col } : { line: shown, col: 0 };
    const paneId = this.locateTab(slot.tabId)?.paneId;
    return { path: slot.model.path, ...loc, ...(paneId ? { paneId } : {}) };
  }

  /** Records a click position in `slot` without moving its caret or focus (Markdown preview cross-file links). */
  recordClickedLine(slot: EditorSlot, line: number) {
    if (this.navSuppress > 0 || slot.disposed) return;
    const paneId = this.locateTab(slot.tabId)?.paneId;
    this.recordLocation({ path: slot.model.path, line, col: 0, ...(paneId ? { paneId } : {}) }, true);
  }

  /** `navigation`: the caret got here by a navigation (see NavigationHistory.update). */
  private recordNav(slot: EditorSlot, navigation = false, preferCaret = false) {
    if (this.navSuppress > 0 || slot.disposed) return;
    this.recordLocation(this.slotLocation(slot, preferCaret), navigation);
  }

  private recordLocation(loc: Omit<NavigationLocation, "time">, navigation: boolean) {
    this.nav.update(loc, navigation);
    this.vimNav.update(loc, navigation);
  }

  private activeNavigationLocation(preferCaret = false): Omit<NavigationLocation, "time"> | undefined {
    if (this.activeSlot && !this.activeSlot.disposed) return this.slotLocation(this.activeSlot, preferCaret);
    const input = this.activeInput();
    if (!input || isTextInput(input)) return;
    const kind = useContributions.getState().editorKinds.get(input.kind);
    const place = kind?.navigationInput?.(input) ?? input;
    return { path: input.path ?? "", line: 0, col: 0, input: place, paneId: useTabs.getState().activePane };
  }

  private recordActiveEditor(navigation = true, preferCaret = false) {
    if (this.navSuppress > 0) return;
    const loc = this.activeNavigationLocation(preferCaret);
    if (loc) this.recordLocation(loc, navigation);
  }

  /**
   * The place a navigation leaves: the text editor's caret, or a non-text editor tab
   * (diff, agent chat, terminal tab…) as a whole, so Back returns to it as IDEA does.
   */
  private recordLeaving() {
    this.recordActiveEditor(!this.activeSlot || this.activeSlot.disposed);
  }

  /** Whether the active editor tab and split pane already show this place. */
  private showsPlace(cur: NavigationLocation): boolean {
    const matchesTab = cur.input
      ? this.activeInput()?.key === cur.input.key
      : !!this.activeSlot && !this.activeSlot.disposed && this.activeSlot.model.path === cur.path;
    if (!matchesTab) return false;
    // If the recorded pane still holds this tab (a split copy), require that pane to be active;
    // if the tab moved out of that pane, showing it in its new pane still counts as the current place.
    const preferred = this.preferredPaneFor(cur);
    return !preferred || useTabs.getState().activePane === preferred;
  }

  private canNavigateTo(loc: NavigationLocation): boolean {
    if (loc.input) {
      const kind = useContributions.getState().editorKinds.get(loc.input.kind);
      if (kind?.canNavigate) return kind.canNavigate(loc.input, !!findTab(useTabs.getState(), loc.input.key));
    }
    return true;
  }

  private preferredPaneFor(loc: NavigationLocation): string | undefined {
    const id = loc.paneId;
    if (!id) return undefined;
    const s = useTabs.getState();
    const pane = s.panes[id];
    if (!pane) return undefined;
    const matches = (t: Tab) =>
      loc.input ? t.input.key === loc.input.key : isTextInput(t.input) && t.input.path === loc.path;
    if (pane.tabs.some(matches)) return id;
    const openElsewhere = Object.values(s.panes).some((p) => p.tabs.some(matches));
    return openElsewhere ? undefined : id;
  }

  private async navigateTo(loc: NavigationLocation | null, history: NavigationHistory) {
    if (!loc) return;
    const vimOrigin = history === this.nav ? this.activeNavigationLocation() : undefined;
    const gen = ++this.navGeneration;
    this.navSuppress++;
    try {
      const pane = this.preferredPaneFor(loc);
      // At the place recorded on leaving it (a diff at its caret): a background tab shows afresh.
      if (loc.input) await this.openInput(loc.input, { ...(pane ? { pane } : {}), focus: true });
      else
        await this.openFile(loc.path, {
          ...(pane ? { pane } : {}),
          selection: { line: loc.line, col: loc.col },
          focus: true,
        });
    } finally {
      this.navSuppress--;
      if (gen === this.navGeneration && this.showsPlace(loc)) {
        const slot = this.activeSlot;
        this.pinnedNavCaret = !loc.input && slot ? { slot, line: slot.caret().line } : null;
        const destination = this.activeNavigationLocation(!loc.input);
        if (destination) {
          history.update(destination);
          if (vimOrigin) {
            this.vimNav.update(vimOrigin);
            this.vimNav.update(destination, true);
          }
        }
      }
    }
  }

  private refreshCurrentPlace(history: NavigationHistory) {
    const cur = history.current;
    if (!cur || !this.showsPlace(cur)) return;
    const loc = this.activeNavigationLocation();
    if (loc) history.update({ ...loc, paneId: cur.paneId });
  }

  private walkNavigation(history: NavigationHistory, direction: "back" | "forward", count: number) {
    const current = history.current;
    let target: NavigationLocation | null = null;
    // If nothing shows the current place (e.g. its tab closed), go Back to it first.
    if (current && this.showsPlace(current)) this.refreshCurrentPlace(history);
    else if (direction === "back" && current && this.canNavigateTo(current)) target = current;
    for (let visited = target ? 1 : 0; visited < count; visited++) {
      const next = history[direction]((loc) => this.canNavigateTo(loc));
      if (!next) break;
      target = next;
    }
    return this.navigateTo(target, history);
  }

  back() {
    return this.walkNavigation(this.nav, "back", 1);
  }

  forward() {
    return this.walkNavigation(this.nav, "forward", 1);
  }

  walkVimJumps(direction: "back" | "forward", count: unknown) {
    const steps = typeof count === "number" && Number.isInteger(count) && count > 0 ? count : 1;
    return this.walkNavigation(this.vimNav, direction, steps);
  }

  private caretPlace() {
    const slot = this.activeSlot;
    return slot && !slot.disposed ? { path: slot.model.path, ...slot.caret() } : null;
  }

  /** Navigate › Last Edit Location (⇧⌘⌫): repeated, walks back through older edits. */
  lastEditLocation() {
    return this.goToEdit(this.edits.back(this.caretPlace()));
  }

  /** Navigate › Next Edit Location: back towards the newest edit. */
  nextEditLocation() {
    return this.goToEdit(this.edits.forward(this.caretPlace()));
  }

  private async goToEdit(loc: { path: string; line: number; col: number } | null) {
    if (!loc) return false;
    if (this.activeSlot) this.recordNav(this.activeSlot);
    await this.openFile(loc.path, { selection: { line: loc.line, col: loc.col }, focus: true });
    this.edits.arrived(this.caretPlace());
    return true;
  }

  // --- opening ---------------------------------------------------------------------------

  private openingGeneration(o: OpenOptions): OpenRequest {
    const s = useTabs.getState();
    const generation = {
      project: this.projectGeneration,
      admission: this.admissionGeneration,
      sequence: ++this.openSequence,
      activation: this.activationGeneration,
      pane: o.pane && s.panes[o.pane] ? o.pane : s.activePane,
    };
    this.checkOpening(generation);
    return generation;
  }

  /**
   * A decision to leave that was authorized, but whose project change or window close never
   * came (the window stayed with its project): released, so the window can open files and
   * be left again instead of refusing both until it is restarted.
   */
  private releaseStaleClose() {
    if (this.closeSession && this.closeCommitted && !useProject.getState().opening) this.closeSession.cancel();
  }

  private checkOpening(generation: { project: number; admission: number }) {
    if (generation.project !== this.projectGeneration) throw new Error("The project changed while opening the editor");
    this.releaseStaleClose();
    if (generation.admission !== this.admissionGeneration || this.closeSession || this.closeRequests)
      throw new Error("The project is closing");
  }

  private isCurrentOpening(generation: OpenRequest) {
    return (
      generation.project === this.projectGeneration &&
      generation.admission === this.admissionGeneration &&
      generation.sequence === this.openSequence &&
      generation.activation === this.activationGeneration
    );
  }

  /**
   * Takes a reference to a document a comparison window hands over with unsaved changes, as a
   * closed tab with unsaved changes keeps one, then shows it in a text tab without waiting for it.
   * An editor window's tab that moves back here comes with its `selection`.
   */
  async adoptDocument(path: string, doc: number, selection?: Range): Promise<number> {
    const generation = this.projectGeneration;
    // Already held here, perhaps under another spelling of its path (a symlink).
    const held = this.manager.byId.get(doc) ?? this.manager.get(path);
    const model = held ?? (await this.manager.acquire(path));
    if (generation !== this.projectGeneration) {
      // The old project's document: drop this reference, changes included, as for a moved tab.
      if (!held) {
        model.handoffRelease = true;
        this.manager.release(model);
      }
      throw new Error("The project changed while opening the editor");
    }
    if (selection || ![...model.paths].some((p) => findTab(useTabs.getState(), fileKey(p))))
      void this.openFile(model.path, {
        preview: false,
        external: false,
        asText: true,
        ...(selection && {
          focus: true,
          selection: {
            line: selection.start.line,
            col: selection.start.col,
            endLine: selection.end.line,
            endCol: selection.end.col,
          },
        }),
      }).catch(() => {});
    return model.doc;
  }

  async openFile(path: string, o: OpenOptions = {}): Promise<void> {
    // The place left behind, as it is now (a preview may have scrolled since it was recorded).
    this.recordLeaving();
    return this.openFileRequest(path, o, this.openingGeneration(o));
  }

  private async openFileRequest(path: string, o: OpenOptions, generation: OpenRequest): Promise<void> {
    const opener = uriOpenerFor(path);
    if (opener) return opener.open(path, o);
    if (isVirtualUri(path)) return this.openVirtualRequest(path, o, generation);
    if (isClassFile(path)) {
      await this.projectTransition;
      this.checkOpening(generation);
      try {
        const target = libraryTarget(path, await call(commands.lspResolveClassFile(path)));
        this.checkOpening(generation);
        // A library class can resolve to a real file (a sources jar entry materialised on disk,
        // or a server-kept source copy) rather than a virtual URI. Those must stay read-only too:
        // mark the resolved path so isLibraryPath() keeps the document uneditable, just like the
        // decompiled `jdt://` target. A project's own class resolving to its source is untouched.
        if (isLibraryPath(path) && !isVirtualUri(target)) markLibraryFile(target);
        return this.openFileRequest(target, o, generation);
      } catch (e) {
        notifications().notify({ level: "warning", title: "Cannot open library class", body: String(e), group: "lsp" });
        return;
      }
    }
    if (isLibraryJavaSource(path)) {
      await this.projectTransition;
      this.checkOpening(generation);
      // A server still starting doesn't hold the file back: its tab is replaced later (createSlot).
      const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), LIBRARY_SOURCE_WAIT));
      const target = await Promise.race([this.librarySource(path), late]);
      this.checkOpening(generation);
      if (target) return this.openFileRequest(target, o, generation);
    }
    await this.projectTransition;
    this.checkOpening(generation);
    // Files opened with another application, then images/binary/huge files in a
    // contributed viewer, unless already open as text: in a tab, or kept without one for its
    // unsaved changes, which a viewer without its own document would hide while Save writes them.
    if (!o.asText && !findTab(useTabs.getState(), fileKey(path))) {
      const kept = this.manager.get(path)?.getMeta().dirty;
      if (!kept && (o.external === false ? opensExternally(path) : await openFileExternally(path))) return;
      const resolving = resolveFileEditor(path);
      // Opens into another pane or a new split place their tab themselves.
      const placed = o.edge || o.beside || o.side || o.pane;
      const loading = !kept && !placed && (await this.showLoadingTab(path, resolving, o, generation));
      let viewer: FileEditorResolution | null;
      try {
        viewer = await resolving;
      } catch (e) {
        if (loading) this.settleLoadingTab(path, null);
        throw e;
      }
      if (!viewer && !kept && !this.manager.get(path)) {
        const choice = await confirmOpenLongLineFile(path, this.longLineApproved);
        this.checkOpening(generation);
        if (choice !== "open") {
          if (loading) this.settleLoadingTab(path, null);
          return;
        }
      }
      if (loading) {
        // Superseded by another open: a text tab still takes the loading tab's place; a viewer,
        // which holds resources only an admitted open keeps, does not.
        const current = this.isCurrentOpening(generation);
        const target = viewer ? (current ? viewer.input : null) : fileInput(path);
        if (!this.settleLoadingTab(path, target) || !current) {
          await viewer?.rollback();
          return;
        }
      }
      if (viewer) {
        const hides = kept && !documentLifecycle(viewer.input, useContributions.getState().editorKinds);
        try {
          if (!hides) await this.admitInput(viewer.input, o, generation, viewer);
        } finally {
          await viewer.rollback();
        }
        if (!hides) return;
      }
    }
    await this.admitInput(fileInput(path), o, generation);
  }

  /**
   * Gives `path` a loading tab when choosing its editor takes longer than {@link LOADING_TAB_AFTER_MS}
   * (the server is busy): the click shows at once, and a second click on the file finds the tab.
   */
  private async showLoadingTab(
    path: string,
    resolving: Promise<FileEditorResolution | null>,
    o: OpenOptions,
    generation: OpenRequest,
  ): Promise<boolean> {
    const slow = await Promise.race([
      resolving.then(
        () => false,
        () => false,
      ),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), LOADING_TAB_AFTER_MS)),
    ]);
    if (!slow || !this.isCurrentOpening(generation)) return false;
    try {
      await this.admitInput(loadingInput(path), o, generation);
    } catch {
      return false;
    }
    return !!findTab(useTabs.getState(), loadingKey(path));
  }

  /**
   * Puts `input` in place of `path`'s loading tab, keeping its position, pin and preview state;
   * `null` closes it. False when the loading tab is gone: the user closed it, so the open stops.
   */
  private settleLoadingTab(path: string, input: EditorInput | null): boolean {
    const s = useTabs.getState();
    const found = findTab(s, loadingKey(path));
    if (!found) return false;
    useTabs.setState(
      input ? replaceTab(s, found.paneId, found.tab.id, input).state : closeTab(s, found.paneId, found.tab.id),
      true,
    );
    return true;
  }

  /** Says once per project that JDK classes open from another Java version than the one chosen in the tree. */
  private noticeOtherJava(version: number) {
    if (this.otherJavaNoticed === this.projectGeneration) return;
    this.otherJavaNoticed = this.projectGeneration;
    notifications().notify({
      level: "info",
      title: tx`JDK classes open from Java ${version}`,
      body: tx(
        "The Java language server uses another JDK than this library. Choose the project JDK in Project Structure.",
      ),
      group: "lsp",
    });
  }

  /** The Java server's document of a library source, or null when no server has it. */
  private librarySource(path: string): Promise<string | null> {
    let request = this.librarySources.get(path);
    if (!request) {
      request = call(commands.lspResolveLibrarySource(path))
        .then(({ uri, otherJava }) => {
          if (otherJava) this.noticeOtherJava(otherJava);
          return libraryTarget(path, uri);
        })
        // Without a server the source still opens, as a plain file.
        .catch(() => null)
        .finally(() => this.librarySources.delete(path));
      this.librarySources.set(path, request);
    }
    return request;
  }

  /**
   * Replaces the tab of a library source that opened as a plain archive entry (the Java server was
   * starting, or the tab is from a saved session) with the server's document, where it can be navigated.
   */
  private async upgradeLibrarySource(tabId: string, path: string) {
    const project = this.projectGeneration;
    const target = await this.librarySource(path);
    if (!target) return;
    const input = isVirtualUri(target) ? virtualInput(await virtualDocument(target)) : fileInput(target);
    const slot = this.slots.get(tabId);
    const at = this.locateTab(tabId);
    if (project !== this.projectGeneration || !slot || !at || at.tab.input.path !== path) return;
    const focused = !!slot.view && slot.view.contentDOM === document.activeElement;
    const s = useTabs.getState();
    if (!findTab(s, input.key)) this.restoredViews.set(target, slot.viewState());
    const replaced = replaceTab(s, at.paneId, tabId, input);
    useTabs.setState(replaced.state, true);
    if (replaced.state.panes[at.paneId]!.active !== replaced.tabId) return;
    await this.ensureSlot(replaced.tabId);
    if (focused && this.activeTabOf()?.id === replaced.tabId) this.focus();
  }

  /** Opens the library class (or other server-provided document) behind `uri` read-only. */
  async openVirtual(uri: string, o: OpenOptions = {}) {
    return this.openVirtualRequest(uri, o, this.openingGeneration(o));
  }

  private async openVirtualRequest(uri: string, o: OpenOptions, generation: OpenRequest) {
    await this.projectTransition;
    this.checkOpening(generation);
    let vd: VirtualDocument;
    try {
      vd = await virtualDocument(uri);
    } catch (e) {
      notifications().notify({
        level: "warning",
        title: "Cannot open library class",
        body: e instanceof Error ? e.message : String(e),
        group: "lsp",
      });
      return;
    }
    await this.admitInput(virtualInput(vd), o, generation);
  }

  async openInput(input: EditorInput, o: OpenOptions = {}) {
    const { kind, path } = input;
    if (path && (isClassFile(path) || (kind === "file" && isLibraryJavaSource(path)))) return this.openFile(path, o);
    this.recordLeaving();
    return this.admitInput(input, o, this.openingGeneration(o));
  }

  /** File › New File: an editable untitled buffer; Save asks for a path. */
  async openUntitled(o: OpenOptions = {}): Promise<void> {
    const generation = this.openingGeneration(o);
    await this.projectTransition;
    this.checkOpening(generation);
    const info = await this.manager.backend.openUntitled(null);
    this.checkOpening(generation);
    this.manager.adopt(info);
    await this.admitInput(untitledInput(info.path), o, generation);
  }

  /**
   * ManagerHost.saveAs: an untitled buffer's explicit save asks for a path
   * (Save As). The backend re-keys the buffer; the model is re-pointed and
   * every tab showing it becomes a file tab.
   */
  private async saveUntitled(model: import("./model/document").DocModel): Promise<boolean> {
    const path = await chooseSavePath({
      title: tx("Save As"),
      defaultPath: this.saveAsSuggestion(model),
      filters: await languageFilters(),
    });
    if (!path) return false;
    const untitled = model.path;
    try {
      if (!(await model.sync.flushDraft()) || model.closed || !model.sync.idle)
        throw new Error(tx("Untitled files were not saved"));
      const info = await this.manager.backend.saveAs(model.doc, path);
      this.manager.retarget(model, info);
      this.swapUntitledTabs(untitled, info.path);
      return true;
    } catch (e) {
      notifications().notify({
        level: "error",
        title: "Cannot save file",
        body: e instanceof Error ? e.message : String(e),
      });
      return false;
    }
  }

  /**
   * Where the save dialog opens for a new buffer: the project root, or, in a
   * LightEdit window, the folder of its most recently open real file. The file
   * type comes from the dialog's own type dropdown (see `languageFilters`).
   */
  private saveAsSuggestion(model: import("./model/document").DocModel): string {
    const root = useProject.getState().project?.root;
    const dir =
      root ??
      (() => {
        const s = useTabs.getState();
        for (const pane of Object.values(s.panes)) {
          for (const id of pane.mru) {
            const tab = pane.tabs.find((t) => t.id === id);
            if (tab?.input.kind === "file" && tab.input.path) return dirname(tab.input.path);
          }
        }
        return null;
      })();
    const name = untitledTitle(model.path);
    return dir ? `${dir}/${name}` : name;
  }

  /** Save As turned an untitled buffer into `path`: retarget every tab showing it. */
  private swapUntitledTabs(oldKey: string, path: string) {
    const s = useTabs.getState();
    let changed = false;
    const panes: TabsState["panes"] = {};
    for (const [paneId, pane] of Object.entries(s.panes)) {
      let paneChanged = false;
      const tabs = pane.tabs.map((tab) => {
        if (tab.input.key !== oldKey) return tab;
        paneChanged = true;
        return { ...tab, input: fileInput(path) };
      });
      panes[paneId] = paneChanged ? { ...pane, tabs } : pane;
      changed ||= paneChanged;
    }
    if (changed) useTabs.setState({ ...s, panes }, true);
  }

  private async admitInput(
    input: EditorInput,
    o: OpenOptions,
    generation: OpenRequest,
    resolution?: FileEditorResolution,
  ) {
    await this.projectTransition;
    this.checkOpening(generation);
    await this.closingDocuments.get(input.key);
    this.checkOpening(generation);
    // Replacing a preview bypasses close confirmation. Preserve busy inputs
    // (e.g. an unsent review comment) before reusing the slot.
    const previous = o.preview && useTabs.getState().panes[generation.pane]?.tabs.find((tab) => tab.preview);
    let keepPreviewId: string | undefined;
    if (previous && previous.input.key !== input.key) {
      const kinds = useContributions.getState().editorKinds;
      if (kinds.get(previous.input.kind)?.isBusy && (await inputBusy(previous.input, kinds)))
        keepPreviewId = previous.id;
      this.checkOpening(generation);
    }
    this.navSuppress++;
    try {
      const before = useTabs.getState();
      let s = before;
      const activate = this.isCurrentOpening(generation);
      const restored = activate ? restoreMaximizedToolWindow() : false;
      const kinds = useContributions.getState().editorKinds;
      const lifecycle = documentLifecycle(input, kinds);
      const canPreview = !lifecycle || (lifecycle.allowPreview && !documentDirty({ input, lifecycle }));
      const preview = !!o.preview && previewTabsFor(input, kinds) && canPreview;
      if (!activate && preview) return;
      const kind = kinds.get(input.kind);
      let paneId = s.panes[generation.pane] ? generation.pane : activate ? s.activePane : null;
      if (!paneId) return;
      const existingSingleton = o.singleton || kind?.singleton ? findTab(s, input.key, paneId) : null;
      let tabId: string;
      if (existingSingleton) {
        tabId = existingSingleton.tab.id;
        if (o.edge) {
          const moved = moveTabToNewSplit(s, existingSingleton.paneId, tabId, paneId, o.edge);
          if (moved) {
            s = moved.state;
            paneId = moved.paneId;
          } else {
            paneId = existingSingleton.paneId;
            if (activate) s = activateTab(setActivePane(s, paneId), paneId, tabId);
          }
        } else if (o.beside) {
          if (!activate) {
            paneId = existingSingleton.paneId;
          } else {
            const target = spatialAdjacentPane(s.layout, paneId, o.beside, snapshotSplitLayouts(s.layout));
            if (target) {
              if (
                existingSingleton.paneId === target ||
                (existingSingleton.paneId === paneId && s.panes[paneId]!.tabs.length === 1)
              ) {
                paneId = existingSingleton.paneId;
                s = activateTab(setActivePane(s, paneId), paneId, tabId);
              } else {
                s = moveTab(
                  s,
                  existingSingleton.paneId,
                  tabId,
                  target,
                  o.index ?? s.panes[target]?.tabs.length ?? 0,
                  o.pinned ?? existingSingleton.tab.pinned,
                );
                paneId = target;
                // If a restored session held a duplicate copy in `target`, `moveTab` keeps
                // the destination tab's id; resolve the surviving id before metadata/focus updates.
                tabId = s.panes[paneId]?.tabs.find((t) => t.input.key === input.key)?.id ?? tabId;
              }
            } else {
              const moved = moveTabToNewSplit(s, existingSingleton.paneId, tabId, paneId, o.beside);
              if (moved) {
                s = moved.state;
                paneId = moved.paneId;
              } else {
                paneId = existingSingleton.paneId;
                s = activateTab(setActivePane(s, paneId), paneId, tabId);
              }
            }
          }
        } else if ((o.pane || o.side) && existingSingleton.paneId !== paneId) {
          const target = o.side ? (neighbourPane(s, paneId) ?? paneId) : paneId;
          if (target !== existingSingleton.paneId) {
            s = moveTab(
              s,
              existingSingleton.paneId,
              tabId,
              target,
              o.index ?? s.panes[target]?.tabs.length ?? 0,
              o.pinned ?? existingSingleton.tab.pinned,
            );
            paneId = target;
            tabId = s.panes[paneId]?.tabs.find((t) => t.input.key === input.key)?.id ?? tabId;
          } else if (o.side) {
            const moved = moveTabToNewSplit(s, existingSingleton.paneId, tabId, paneId, "right");
            if (moved) {
              s = moved.state;
              paneId = moved.paneId;
            }
          }
        } else {
          paneId = existingSingleton.paneId;
          if (activate) s = activateTab(setActivePane(s, paneId), paneId, tabId);
        }
        const survivingTab = s.panes[paneId]?.tabs.find((t) => t.id === tabId);
        if (o.refreshData && input.data !== undefined && survivingTab && survivingTab.input.data !== input.data) {
          const pane = paneOf(s, paneId);
          s = {
            ...s,
            panes: {
              ...s.panes,
              [paneId]: {
                ...pane,
                tabs: pane.tabs.map((t) => (t.id === tabId ? { ...t, input: { ...t.input, ...input } } : t)),
              },
            },
          };
        }
        if (!o.preview || !canPreview) s = promoteTab(s, paneId, tabId);
      } else {
        if (o.edge) {
          const split = splitAtEdge(s, paneId, o.edge);
          s = split.state;
          paneId = split.paneId;
          if (!activate) s = { ...s, activePane: useTabs.getState().activePane };
        } else if (o.beside) {
          const target = spatialAdjacentPane(s.layout, paneId, o.beside, snapshotSplitLayouts(s.layout));
          if (target) paneId = target;
          else {
            const split = splitAtEdge(s, paneId, o.beside);
            s = split.state;
            paneId = split.paneId;
            if (!activate) s = { ...s, activePane: useTabs.getState().activePane };
          }
        } else if (o.side) {
          const right = neighbourPane(s, paneId);
          if (right) paneId = right;
          else {
            const split = splitPane(s, paneId, "row");
            s = split.state;
            paneId = split.paneId;
            // The new pane starts with only the requested input.
            const pane = s.panes[paneId]!;
            s = { ...s, panes: { ...s.panes, [paneId]: { ...pane, tabs: [], active: null, mru: [] } } };
            if (!activate) s = { ...s, activePane: useTabs.getState().activePane };
          }
        }
        const found = findTab(s, input.key, paneId);
        if (found && (!(o.side || o.pane || o.edge || o.beside) || found.paneId === paneId)) {
          paneId = found.paneId;
          if (activate) s = activateTab(setActivePane(s, paneId), paneId, found.tab.id);
          if (!o.preview || !canPreview) s = promoteTab(s, paneId, found.tab.id);
          tabId = found.tab.id;
          if (activate && found.tab.input.data !== input.data && input.data !== undefined)
            s = openTab(s, paneId, input, {
              preview: o.preview && canPreview,
              activate,
            }).state;
        } else {
          if (preview && keepPreviewId) s = promoteTab(s, paneId, keepPreviewId);
          const tabs = editorPrefs().tabs;
          const r = openTab(s, paneId, input, {
            preview,
            pinned: o.pinned,
            activate,
            preservePreview: !activate,
            keepPreview: (t) => !isTextInput(t.input),
            ...(o.index !== undefined
              ? { index: o.index }
              : tabs.openAtEnd
                ? { index: s.panes[paneId]?.tabs.length ?? 0 }
                : {}),
          });
          s = r.state;
          tabId = r.tabId;
          if (tabs.sortAlphabetically && o.index === undefined) s = sortTabs(s, paneId, (t) => tabSortKey(t.input));
        }
      }
      if (o.selection)
        this.selectionRequests.set(tabId, Math.max(generation.sequence, this.selectionRequests.get(tabId) ?? 0));
      this.admitting = true;
      try {
        resolution?.admit();
        useTabs.setState(s, true);
      } finally {
        this.admitting = false;
      }
      // The active editor can be behind a tool window on a phone, even when the tab stays the same.
      if (activate && this.reselectListeners.size && this.activeTabOf(before)?.input.key === input.key) {
        for (const listener of this.reselectListeners) listener(input);
      }
      const replaced = preview && closedDocuments(before, s, kinds);
      if (replaced && replaced.length) await this.releaseDocuments(replaced).catch((e) => this.documentError(e));
      const canFocus = () => this.isCurrentOpening(generation) && this.activeTabOf()?.id === tabId;
      await this.enforcePaneTabLimit(paneId, activate ? tabId : (useTabs.getState().panes[paneId]?.active ?? tabId));
      if (!isTextInput(input)) {
        if (o.focus !== false)
          requestAnimationFrame(() => {
            if (canFocus()) this.focus();
          });
        return;
      }
      const slot = await this.ensureSlot(tabId);
      if (!slot) return;
      if (
        o.selection &&
        this.selectionRequests.get(tabId) === generation.sequence &&
        (!o.selectionDoc || o.selectionDoc.eq(slot.currentState().doc)) &&
        generation.activation === this.activationGeneration
      ) {
        const state = slot.currentState();
        const toOffset = (line: number, col: number) => {
          const l = state.doc.line(Math.min(Math.max(1, line + 1), state.doc.lines));
          return l.from + Math.min(Math.max(0, col), l.length);
        };
        const anchor = toOffset(o.selection.line, o.selection.col);
        const head =
          o.selection.endLine !== undefined ? toOffset(o.selection.endLine, o.selection.endCol ?? 0) : anchor;
        // Selection runs anchor→head; place the caret at the start like IDEA's navigation.
        slot.reveal({ anchor: head, head: anchor, center: o.scroll === "visible" ? "ifHidden" : true });
      }
      if (o.focus !== false && canFocus()) {
        if (restored) {
          requestAnimationFrame(() => {
            if (canFocus()) this.focus();
          });
        } else if (slot.view) slot.focus();
        else slot.wantsFocus = true;
      }
    } finally {
      this.navSuppress--;
      if (this.navSuppress === 0 && this.isCurrentOpening(generation)) {
        this.pinnedNavCaret = null;
        this.recordActiveEditor(true, Boolean(o.selection));
      }
    }
  }

  /**
   * Tabs of kinds with an `isBusy` answer are never evicted (that would end a
   * running process unasked): their answers are resolved first, so the sync
   * and the async ones are protected alike.
   */
  private enforcePaneTabLimit(paneId: string, keep?: string, liveKeys?: ReadonlySet<string>) {
    const kinds = useContributions.getState().editorKinds;
    const busyCapable = (useTabs.getState().panes[paneId]?.tabs ?? []).filter((t) => kinds.get(t.input.kind)?.isBusy);
    const evict = (busy: ReadonlySet<string>) => {
      const prefs = editorPrefs().tabs;
      // A tab whose kind reports a running process is never evicted: that would end it unasked.
      const protect = (tab: Tab) =>
        busy.has(tab.input.key) || inputDirty(tab.input, kinds) === true || !!liveKeys?.has(tab.input.key);
      return this.removeGuarded(
        (current) =>
          current.panes[paneId]
            ? enforceTabLimit(
                current,
                paneId,
                prefs.tabLimit,
                prefs.closingPolicy,
                tabModified,
                keep ?? current.panes[paneId]?.active ?? undefined,
                protect,
              )
            : current,
        { protect },
      );
    };
    if (!busyCapable.length) return evict(new Set());
    return Promise.all(
      busyCapable.map(async (tab) => ((await inputBusy(tab.input, kinds)) ? tab.input.key : null)),
    ).then((keys) => evict(new Set(keys.filter((key): key is string => key !== null))));
  }

  /** Switches `activePane` when focus enters an inactive split pane (e.g. a non-text tab). */
  focusPane(paneId: string) {
    const s = useTabs.getState();
    if (!s.panes[paneId] || s.activePane === paneId) return;
    this.recordLeaving();
    useTabs.setState(setActivePane(s, paneId), true);
    const tab = this.activeTabOf();
    if (tab && !isTextTab(tab)) this.recordActiveEditor(true);
  }

  activate(paneId: string, tabId: string, focus = true) {
    const restored = restoreMaximizedToolWindow();
    this.recordLeaving();
    ++this.activationGeneration;
    useTabs.setState((s) => activateTab(setActivePane(s, paneId), paneId, tabId), true);
    const tab = this.activeTabOf();
    if (tab && !isTextTab(tab)) this.recordActiveEditor(true);
    if (focus) {
      if (restored) {
        requestAnimationFrame(() => this.focus());
        return;
      }
      const slot = this.slots.get(tabId);
      if (slot?.view) slot.focus();
      else if (slot) slot.wantsFocus = true;
      else
        void this.ensureSlot(tabId).then((sl) => {
          if (sl && this.activeTabOf()?.id === tabId) {
            if (sl.view) sl.focus();
            else sl.wantsFocus = true;
          }
        });
    }
  }

  /** Window › Editor Tabs › Goto Next / Previous Splitter: the active tab of the next split pane, wrapping. */
  focusSplitter(dir: 1 | -1, count = 1) {
    const s = useTabs.getState();
    const ids = paneIds(s).filter((id) => s.panes[id]?.active);
    if (ids.length < 2) return;
    const step = dir * Math.max(1, count);
    const idx = ids.indexOf(s.activePane);
    const next = ids[(((idx + step) % ids.length) + ids.length) % ids.length]!;
    if (next === s.activePane) return;
    this.previousPane = s.activePane;
    this.activate(next, s.panes[next]!.active!);
  }

  /** Moves focus `count` times to the adjacent split pane in `dir` (`<C-w>h/j/k/l`). */
  focusAdjacentSplitter(dir: SplitEdge, count = 1) {
    const s = useTabs.getState();
    let cur = s.activePane;
    for (let i = 0; i < Math.max(1, count); i++) {
      const next = adjacentPane(s.layout, cur, dir);
      if (!next) break;
      cur = next;
    }
    if (cur === s.activePane || !s.panes[cur]?.active) return;
    this.previousPane = s.activePane;
    this.activate(cur, s.panes[cur]!.active!);
  }

  /** Returns focus to the previously active split pane (`<C-w>p`). */
  focusPreviousSplitter() {
    const s = useTabs.getState();
    const target = this.previousPane;
    if (!target || target === s.activePane || !s.panes[target]?.active) return;
    this.previousPane = s.activePane;
    this.activate(target, s.panes[target]!.active!);
  }

  /** Moves focus to the first (top-left) or last (bottom-right) split pane (`<C-w>t` / `<C-w>b`). */
  focusEdgeSplitter(which: "first" | "last") {
    const s = useTabs.getState();
    const ids = paneIds(s).filter((id) => s.panes[id]?.active);
    if (ids.length < 2) return;
    const target = which === "first" ? ids[0]! : ids[ids.length - 1]!;
    if (target === s.activePane) return;
    this.previousPane = s.activePane;
    this.activate(target, s.panes[target]!.active!);
  }

  // --- tab commands -----------------------------------------------------------------------------

  private apply(f: (s: TabsState) => TabsState) {
    useTabs.setState((s) => f(s), true);
  }

  private documentError(error: unknown) {
    notifications().notify({
      level: "error",
      title: t("app.unsaved.saveFailed"),
      body: error instanceof Error ? error.message : String(error),
    });
  }

  private enqueueRemoval<T>(run: () => Promise<T>): Promise<T> {
    const result = this.removalTail.then(run);
    this.removalTail = result.catch(() => {});
    return result;
  }

  private releaseDocuments(documents: Iterable<CustomDocument>): Promise<void> {
    const pending = [...documents].map((d) => {
      const key = d.input.key;
      const previous = this.closingDocuments.get(key) ?? Promise.resolve();
      const close = previous.then(() => d.lifecycle.close(d.input));
      this.closingDocuments.set(key, close);
      return close.finally(() => {
        if (this.closingDocuments.get(key) === close) this.closingDocuments.delete(key);
      });
    });
    return Promise.allSettled(pending).then((results) => {
      const errors = failures(results);
      if (errors.length) throw combinedError(errors);
    });
  }

  /**
   * Inputs about to lose their last tab whose kind reports them busy
   * (`EditorKindContribution.isBusy`): asks before ending what runs in them,
   * like closing a busy terminal session. Resolves false to keep the tabs.
   */
  private async confirmBusyClose(
    removal: (s: TabsState) => TabsState,
    confirmed: Set<string> = new Set(),
  ): Promise<boolean> {
    const kinds = useContributions.getState().editorKinds;
    const current = useTabs.getState();
    const remaining = openKeys(removal(current));
    const closing = new Map<string, EditorInput>();
    for (const pane of Object.values(current.panes))
      for (const tab of pane.tabs)
        if (!remaining.has(tab.input.key) && kinds.get(tab.input.kind)?.isBusy) closing.set(tab.input.key, tab.input);
    // Tabs whose ending was confirmed earlier in this close aren't asked about again.
    const busy: EditorInput[] = [];
    for (const input of closing.values()) {
      // oxlint-disable-next-line no-await-in-loop -- check each input after the preceding close prompt
      if (confirmed.has(input.key) || !(await inputBusy(input, kinds))) continue;
      const askEditor = kinds.get(input.kind)?.confirmBusyClose;
      if (!askEditor) busy.push(input);
      else {
        // oxlint-disable-next-line no-await-in-loop -- present one close prompt at a time
        if (!(await askEditor(input))) return false;
        confirmed.add(input.key);
      }
    }
    if (!busy.length) return true;
    const name = busy.map((input) => tabTitle(input, kinds)).join(", ");
    const ok = await confirm({
      title: t("editor.closeBusy.title", { name }),
      message: t("editor.closeBusy.message", { name }),
      ok: t("editor.closeBusy.terminate"),
    });
    if (ok) for (const input of busy) confirmed.add(input.key);
    return ok;
  }

  /** Close exactly the originally selected tabs, evaluating references after every await. */
  private removeGuarded(
    select: (s: TabsState) => TabsState,
    options: { protect?: (tab: Tab) => boolean; clearHistory?: boolean; beforeRemove?: () => Promise<boolean> } = {},
  ): Promise<boolean> {
    const generation = this.projectGeneration;
    const initial = useTabs.getState();
    const planned = select(initial);
    const remainingIds = new Set(Object.values(planned.panes).flatMap((p) => p.tabs.map((t) => t.id)));
    const targets = new Set(
      Object.values(initial.panes).flatMap((p) => p.tabs.filter((t) => !remainingIds.has(t.id)).map((t) => t.id)),
    );
    const emptyPanes = paneIds(initial).filter((id) => !planned.panes[id] && !initial.panes[id]?.tabs.length);
    // Closing the active diff leaves it as a place, so Back reopens it.
    const active = this.activeInput();
    if (
      active &&
      !isTextInput(active) &&
      Object.values(initial.panes).some((p) => p.tabs.some((t) => targets.has(t.id) && t.input.key === active.key))
    )
      this.recordLeaving();
    return this.enqueueRemoval(async () => {
      if (generation !== this.projectGeneration || this.closeSession) return false;
      const prepared: CustomDocument[] = [];
      const currentRemoval = (s: TabsState) => {
        let next = s;
        for (const [paneId, pane] of Object.entries(s.panes))
          for (const tab of pane.tabs)
            if (targets.has(tab.id) && next.panes[paneId] && !options.protect?.(tab))
              next = closeTab(next, paneId, tab.id);
        for (const id of emptyPanes)
          if (next.panes[id]?.tabs.length === 0 && paneIds(next).length > 1) next = removePane(next, id);
        return next;
      };
      const stillLast = (d: CustomDocument) => {
        if (generation !== this.projectGeneration) return false;
        const current = useTabs.getState();
        return openKeys(current).has(d.input.key) && !openKeys(currentRemoval(current)).has(d.input.key);
      };
      try {
        const authorized = new Set<string>();
        const discards = new Map<string, CustomDocument>();
        const confirmedBusy = new Set<string>();
        let busyAsked = false;
        for (;;) {
          const current = useTabs.getState();
          const d = closedDocuments(current, currentRemoval(current), useContributions.getState().editorKinds).find(
            (document) => !authorized.has(document.input.key),
          );
          if (!d) {
            // A later Cancel/save failure must not discard earlier documents.
            const discard = [...discards.values()].find(stillLast);
            if (!discard) break;
            // Nor may a Cancel on ending a busy tab's session: ask before discarding anything.
            if (!busyAsked) {
              // oxlint-disable-next-line no-await-in-loop -- a Cancel here aborts the whole close; the answer decides whether to keep looping
              if (!(await this.confirmBusyClose(currentRemoval, confirmedBusy))) return false;
              if (generation !== this.projectGeneration) return false;
              busyAsked = true;
              continue;
            }
            discards.delete(discard.input.key);
            // oxlint-disable-next-line no-await-in-loop -- discarding changes which documents lose their last tab, so the loop re-checks afterwards
            await discard.lifecycle.discard(discard.input);
            // The await may have changed which documents lose their last tab.
            if (generation !== this.projectGeneration) return false;
            continue;
          }
          if (!prepared.some((document) => document.input.key === d.input.key)) {
            prepared.push(d);
            this.preparedDocuments.set(d.input.key, d);
            // oxlint-disable-next-line no-await-in-loop -- each prepare is checked for cancellation and project changes before the next one starts
            await d.lifecycle.prepareClose(d.input);
          }
          if (generation !== this.projectGeneration) return false;
          if (!stillLast(d)) continue;
          if (documentDirty(d)) {
            // oxlint-disable-next-line no-await-in-loop -- one modal decision per document; Cancel ends the close sequence
            const decision = await ask({
              title: t("app.unsaved.title"),
              body: t("app.unsaved.body", { count: 1, project: d.input.path ?? d.input.key }),
              buttons: [
                { id: "discard", label: t("app.unsaved.discard") },
                { id: "save", label: t("app.unsaved.save"), primary: true },
              ],
              icon: "warning",
            });
            if (!stillLast(d)) continue;
            // oxlint-disable-next-line no-await-in-loop -- saving is only for the document just confirmed, before the loop moves on
            if (decision.button === "save") await d.lifecycle.save(d.input);
            else if (decision.button === "discard") discards.set(d.input.key, d);
            else return false;
          }
          authorized.add(d.input.key);
        }
        // Dirty untitled buffers: autosave never writes them in place, so
        // closing their last tab asks (Save opens the Save As dialog).
        const untitledAuthorized = new Set<string>();
        for (;;) {
          const current = useTabs.getState();
          const key = closedUntitledKeys(current, currentRemoval(current)).find((k) => !untitledAuthorized.has(k));
          if (!key) break;
          const model = this.manager.get(key);
          if (!model || model.closed || !model.getMeta().dirty) {
            untitledAuthorized.add(key);
            continue;
          }
          // oxlint-disable-next-line no-await-in-loop -- one Save As decision at a time; a Cancel stops asking about the remaining buffers
          const decision = await ask({
            title: t("app.unsaved.title"),
            body: t("app.unsaved.fileBody", { name: untitledTitle(key) }),
            buttons: [
              { id: "discard", label: t("app.unsaved.discard") },
              { id: "save", label: t("app.unsaved.saveFile"), primary: true },
            ],
            icon: "warning",
          });
          if (decision.button === "save") {
            // oxlint-disable-next-line no-await-in-loop -- re-check dirtiness right after this save before asking about the next buffer
            await model.save("explicit");
            // Still dirty: the Save As dialog was cancelled or the save failed.
            if (model.getMeta().dirty) return false;
          } else if (decision.button !== "discard") {
            return false;
          }
          untitledAuthorized.add(key);
        }
        // Again after the discards: a tab may have become busy while they ran.
        if (!(await this.confirmBusyClose(currentRemoval, confirmedBusy))) return false;
        if (generation !== this.projectGeneration) return false;
        if (options.beforeRemove && !(await options.beforeRemove())) return false;
        // Commit only the original target ids against the latest tab state.
        if (generation !== this.projectGeneration) return false;
        const before = useTabs.getState();
        const next = currentRemoval(before);
        const closed = closedDocuments(before, next, useContributions.getState().editorKinds);
        const closedKeys = new Set(closed.map((d) => d.input.key));
        for (const d of prepared) if (!closedKeys.has(d.input.key)) d.lifecycle.cancelClose(d.input);
        // Remove frozen markers only after the tab reaction, to prevent autosave.
        useTabs.setState(options.clearHistory ? { ...next, closed: [] } : next, true);
        for (const d of prepared) this.preparedDocuments.delete(d.input.key);
        prepared.length = 0;
        await this.releaseDocuments(closed);
        return true;
      } catch (e) {
        this.documentError(e);
        return false;
      } finally {
        for (const d of prepared) {
          if (this.preparedDocuments.get(d.input.key) === d) this.preparedDocuments.delete(d.input.key);
          if (generation === this.projectGeneration) d.lifecycle.cancelClose(d.input);
        }
      }
    });
  }

  /** Non-text tabs have no slot view. Only the active tab owns the pane's editor surface. */
  private focusedTab(): Tab | null {
    const paneId = document.activeElement
      ?.closest<HTMLElement>("[data-editor-focus]")
      ?.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId;
    const pane = paneId && useTabs.getState().panes[paneId];
    return pane ? (pane.tabs.find((tab) => tab.id === pane.active) ?? null) : null;
  }

  async closeTab(paneId: string, tabId: string): Promise<boolean> {
    const hadFocus = this.slots.get(tabId)?.view?.hasFocus || this.focusedTab()?.id === tabId;
    const closed = await this.removeGuarded((s) => (s.panes[paneId] ? closeTab(s, paneId, tabId) : s));
    // The closed editor had the keyboard: hand it to the tab that took its place.
    if (closed && hadFocus) await this.focusActiveEditor();
    return closed;
  }

  private async focusActiveEditor() {
    const tab = this.activeTabOf();
    if (tab) await this.ensureSlot(tab.id);
    if (this.activeTabOf()?.id === tab?.id) this.focus();
  }
  closeOthers(paneId: string, tabId: string): Promise<boolean> {
    return this.removeGuarded((s) => (s.panes[paneId] ? closeOthers(s, paneId, tabId) : s), {
      protect: (tab) => tab.pinned,
    });
  }
  closeAll(paneId: string, keepPinned = false): Promise<boolean> {
    return this.removeGuarded((s) => (s.panes[paneId] ? closeAll(s, paneId, keepPinned) : s), {
      protect: (tab) => keepPinned && tab.pinned,
    });
  }
  closeToRight(paneId: string, tabId: string): Promise<boolean> {
    return this.removeGuarded((s) => (s.panes[paneId] ? closeToRight(s, paneId, tabId) : s), {
      protect: (tab) => tab.pinned,
    });
  }
  closeToLeft(paneId: string, tabId: string): Promise<boolean> {
    return this.removeGuarded((s) => (s.panes[paneId] ? closeToLeft(s, paneId, tabId) : s), {
      protect: (tab) => tab.pinned,
    });
  }
  /** Keeps tabs with unsaved changes or a VCS status (tabs shown as modified). */
  closeUnmodified(paneId: string): Promise<boolean> {
    return this.removeGuarded((s) => (s.panes[paneId] ? closeUnmodified(s, paneId, tabModified) : s), {
      protect: (tab) => tab.pinned || tabModified(tab),
    });
  }
  closeReadOnly(paneId: string): Promise<boolean> {
    const writable = (t: Tab) => !t.input.path || !useDocMeta.getState()[t.input.path]?.readOnly;
    return this.removeGuarded((s) => (s.panes[paneId] ? closeUnmodified(s, paneId, writable) : s), {
      protect: (tab) => tab.pinned || writable(tab),
    });
  }
  /** Reload from Disk: re-reads the open, unmodified documents of `paths`. */
  /**
   * A file changed on disk while its buffer had unsaved changes, or turned binary under a clean
   * one: the buffer keeps its text (autosave leaves the file alone) until the user loads the disk
   * version or saves over it. A deleted file has nothing to load: saving recreates it.
   */
  private onDiskConflict(doc: DocId, path: string, deleted: boolean) {
    const key = `disk-conflict:${path}`;
    const conflict = { doc };
    this.diskConflicts.set(path, conflict);
    if (deleted) {
      // Nothing on disk to load: saving recreates the file.
      notifications().notify({
        level: "warning",
        key,
        sticky: true,
        title: tx`${basename(path)} was deleted on disk`,
        body: tx(
          "The file was deleted while it has unsaved changes in the editor. Saving recreates it with the editor's version.",
        ),
        actions: [{ label: tx("Keep Editor Changes"), run: () => {} }],
      });
      return;
    }
    notifications().notify({
      level: "warning",
      key,
      sticky: true,
      title: tx`${basename(path)} changed on disk`,
      body: this.manager.get(path)?.getMeta().dirty
        ? tx(
            "The file was changed outside the IDE while it has unsaved changes in the editor. Saving keeps the editor's version and overwrites the file.",
          )
        : tx(
            "The file was replaced outside the IDE with content that can't be shown as text. Saving keeps the editor's version and overwrites the file.",
          ),
      actions: [
        {
          label: tx("Load Changes from Disk"),
          run: () => {
            // From the Notifications tool window after a save: the edits since are not the conflict's.
            if (this.diskConflicts.get(path) !== conflict) return;
            const doc = this.manager.get(path)?.getMeta().doc;
            if (doc === undefined || !this.manager.backend.reloadDiscarding) return;
            this.manager.backend.reloadDiscarding(doc).catch((e: unknown) =>
              notifications().notify({
                level: "error",
                title: tx("Cannot reload from disk"),
                body: e instanceof Error ? e.message : String(e),
              }),
            );
          },
        },
        { label: tx("Keep Editor Changes"), run: () => {} },
      ],
    });
  }
  async reloadFromDisk(paths: string[]) {
    for (const path of paths) {
      const model = this.manager.get(path);
      if (!model) continue;
      const meta = model.getMeta();
      if (meta.dirty) {
        notifications().notify({
          level: "warning",
          title: `${path.slice(path.lastIndexOf("/") + 1)} has unsaved changes`,
          body: "Save or roll back the changes before reloading it from disk.",
        });
        continue;
      }
      try {
        // oxlint-disable-next-line no-await-in-loop -- each reload emits document events and notifications; keep them in the requested file order
        const encoding = await this.manager.backend.setEncoding(meta.doc, meta.encoding, true);
        model.setMeta({ encoding: encoding.encoding, hasBom: encoding.hasBom });
      } catch (e) {
        notifications().notify({
          level: "error",
          title: "Cannot reload from disk",
          body: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }
  togglePin(paneId: string, tabId: string) {
    this.apply((s) => togglePin(s, paneId, tabId));
  }
  /** Turns a preview tab into a regular one (double-click on the tab). */
  keepTab(paneId: string, tabId: string) {
    this.apply((s) => (s.panes[paneId] ? promoteTab(s, paneId, tabId) : s));
  }
  private focusMovedTab(tabId: string) {
    const slot = this.slots.get(tabId);
    if (slot?.view) slot.focus();
    else if (slot) slot.wantsFocus = true;
    else
      requestAnimationFrame(() => {
        if (this.activeTabOf()?.id === tabId) this.focus();
      });
  }
  /** Drag & drop; the tab keeps its id (and slot) when moved within a pane. */
  moveTab(fromPane: string, tabId: string, toPane: string, index: number, pin?: boolean) {
    this.apply((s) => moveTab(s, fromPane, tabId, toPane, index, pin));
    this.focusMovedTab(tabId);
  }
  /** Drag & drop onto an editor edge: the tab moves into a new split on that side. */
  moveTabToSplit(fromPane: string, tabId: string, targetPane: string, edge: SplitEdge) {
    const r = moveTabToNewSplit(useTabs.getState(), fromPane, tabId, targetPane, edge);
    if (!r) return;
    useTabs.setState(r.state, true);
    this.focusMovedTab(tabId);
  }
  /** Files dropped on an editor: opened in that pane, or in a new split at `edge`. */
  async openFilesIn(paths: readonly string[], paneId: string, edge: SplitEdge | "center") {
    const s = useTabs.getState();
    if (!s.panes[paneId] || !paths.length) return;
    let target = paneId;
    if (edge !== "center") {
      const r = splitAtEdge(s, paneId, edge);
      useTabs.setState(r.state, true);
      target = r.paneId;
    }
    // oxlint-disable-next-line no-await-in-loop -- drop order determines tab order, tab-limit eviction and which of the dropped files gets focus
    for (const [i, path] of paths.entries()) await this.openFile(path, { pane: target, focus: i === paths.length - 1 });
    const pane = useTabs.getState().panes[target];
    if (pane && !pane.tabs.length) this.apply((st) => removePane(st, target));
  }
  /** IDEA "Move to Opposite Group"; without a split, "Split and Move Right". */
  moveToOpposite(paneId: string, tabId: string) {
    const target = neighbourPane(useTabs.getState(), paneId);
    if (!target) return this.moveTabToSplit(paneId, tabId, paneId, "right");
    this.apply((s) => moveTab(s, paneId, tabId, target, paneOf(s, target).tabs.length));
    this.focus();
  }
  cycle(delta: number) {
    this.recordLeaving();
    this.apply((s) => cycleTab(s, delta));
    const tab = this.activeTabOf();
    if (tab && !isTextTab(tab)) this.recordActiveEditor(true);
    this.focus();
  }
  async reopenClosed(): Promise<void> {
    const generation = this.projectGeneration;
    await this.projectTransition;
    await this.removalTail;
    if (generation !== this.projectGeneration || this.closeSession) return;
    const r = reopenClosed(useTabs.getState());
    if (!r) return;
    this.recordLeaving();
    useTabs.setState(r.state, true);
    const tab = this.activeTabOf();
    if (tab && !isTextTab(tab)) this.recordActiveEditor(true);
    void this.ensureSlot(r.tabId).then((slot) => slot && (slot.view ? slot.focus() : (slot.wantsFocus = true)));
  }

  split(paneId: string, dir: "row" | "column") {
    const s = useTabs.getState();
    const srcPane = s.panes[paneId];
    const active = srcPane?.tabs.find((t) => t.id === srcPane.active);
    const kind = active ? useContributions.getState().editorKinds.get(active.input.kind) : undefined;
    if (active && kind?.singleton) {
      if (kind.splitInput) {
        void Promise.resolve(kind.splitInput(active.input)).then((fresh) => {
          if (!fresh || !useTabs.getState().panes[paneId]) return;
          void this.openInput(fresh, { pane: paneId, edge: dir === "row" ? "right" : "bottom", focus: true });
        });
      } else if (srcPane && srcPane.tabs.length > 1) {
        this.moveTabToSplit(paneId, active.id, paneId, dir === "row" ? "right" : "bottom");
      }
      return;
    }
    const srcSlot = srcPane?.active ? this.slots.get(srcPane.active) : undefined;
    this.recordLeaving();
    const r = splitPane(s, paneId, dir);
    useTabs.setState(r.state, true);
    const tab = this.activeTabOf();
    if (tab && !isTextTab(tab)) this.recordActiveEditor(true);
    const newTab = r.state.panes[r.paneId]?.active;
    if (newTab) {
      void this.ensureSlot(newTab, { from: srcSlot }).then((slot) => {
        if (slot?.view) slot.focus();
        else if (slot) slot.wantsFocus = true;
      });
    }
  }

  unsplit(paneId: string): Promise<boolean> {
    return this.removeGuarded((s) => (s.panes[paneId] ? removePane(s, paneId) : s));
  }
  async unsplitAll(paneId: string): Promise<boolean> {
    const closed = await this.removeGuarded((s) => unsplitAll(s, paneId));
    if (closed) {
      this.apply((s) => setActivePane(s, paneId));
      this.focus();
    }
    return closed;
  }
  changeSplitOrientation(paneId: string) {
    this.apply((s) => changeSplitOrientation(s, paneId));
  }
  /** IDEA's Maximize Editor / Normalize Splits. */
  maximizeInSplit(paneId: string) {
    toggleMaximizedInSplit(useTabs.getState().layout, paneId);
  }
  equalizeSplits() {
    equalizeSplits(useTabs.getState().layout);
  }
  resizeSplit(axis: "row" | "column", deltaPercent: number) {
    const s = useTabs.getState();
    resizeSplit(s.layout, s.activePane, axis, deltaPercent);
  }
  maximizeSplitAxis(axis: "row" | "column") {
    const s = useTabs.getState();
    maximizeSplitAxis(s.layout, s.activePane, axis);
  }
  private refocusPane(paneId: string) {
    const tabId = useTabs.getState().panes[paneId]?.active;
    const slot = tabId ? this.slots.get(tabId) : undefined;
    if (slot) slot.wantsFocus = true;
    this.focus();
    requestAnimationFrame(() => {
      if (useTabs.getState().activePane === paneId) this.focus();
    });
  }
  swapSplit(paneId: string) {
    this.apply((s) => swapPane(s, paneId));
    this.refocusPane(paneId);
  }
  rotateSplit(paneId: string, dir: 1 | -1) {
    this.apply((s) => rotateSplit(s, paneId, dir));
    this.refocusPane(paneId);
  }
  movePaneToEdge(paneId: string, edge: SplitEdge) {
    this.apply((s) => movePaneToEdge(s, paneId, edge));
    this.refocusPane(paneId);
  }
  /** Open a lightweight aux editor (or a full window outside the project), then remove the original tab. */
  async detachTab(paneId: string, tabId: string): Promise<boolean> {
    const tab = useTabs.getState().panes[paneId]?.tabs.find((t) => t.id === tabId);
    const moves = tab && useContributions.getState().editorKinds.get(tab.input.kind)?.openInWindow;
    if (moves) return moves(tab.input);
    const path = tab?.input.path;
    if (
      !tab ||
      !path ||
      (tab.input.kind !== "file" && !documentLifecycle(tab.input, useContributions.getState().editorKinds))
    )
      return false;
    if (isRemoteWindow()) {
      notifications().notify({ level: "warning", title: t("app.window.desktopOnly") });
      return false;
    }
    const project = useProject.getState().project;
    const inProject =
      !!project && (project.workspace?.projects ?? [project.root]).some((root) => isSameOrInside(path, root));
    const light = inProject && isTextTab(tab) && isTauri();
    return this.removeGuarded((s) => (s.panes[paneId] ? closeTab(s, paneId, tabId) : s), {
      beforeRemove: async () => {
        if (!useTabs.getState().panes[paneId]?.tabs.some((t) => t.id === tabId)) return false;
        if (light) {
          const slot = await this.ensureSlot(tabId);
          if (!slot) return false;
          const state = slot.currentState();
          const main = state.selection.main;
          const from = state.doc.lineAt(main.from);
          const to = state.doc.lineAt(main.to);
          try {
            const shown = await openLightweightEditor(
              {
                path,
                line: from.number - 1,
                column: main.from - from.from,
                endLine: to.number - 1,
                endColumn: main.to - to.from,
              },
              windowBackgroundHex(),
            );
            // The path can lead to another document by now (a symlink retargeted since this tab
            // opened it): this one is then released like a closed tab, keeping its changes.
            slot.model.handoffRelease = shown.doc === slot.model.doc;
            return true;
          } catch (e) {
            notifications().notify({
              level: "error",
              title: t("app.window.openFailed", { name: basename(path) }),
              body: e instanceof Error ? e.message : String(e),
              key: `app.open:${path}`,
            });
            return false;
          }
        }
        if (isTextTab(tab)) {
          const slot = await this.ensureSlot(tabId);
          if (!slot) return false;
          const model = slot.model;
          // Moving the tab is no request to save over a file another program changed since it was
          // edited: the move stops, and the user decides (Load Changes from Disk, or save over it).
          if (!(await model.save("explicit", { keepDiskChanges: true }))) {
            notifications().notify({
              level: "warning",
              title: t("app.window.openFailed", { name: basename(path) }),
              body: tx(
                "The file was changed or deleted on disk after you edited it. Save it, or load the changes from disk, then try again.",
              ),
              key: `app.open:${path}`,
              userInitiated: true,
            });
            return false;
          }
        }
        try {
          await call(commands.windowOpenFileInNewWindow(inProject ? project.root : null, path));
          return true;
        } catch (e) {
          notifications().notify({
            level: "error",
            title: t("app.window.openFailed", { name: basename(path) }),
            body: e instanceof Error ? e.message : String(e),
            key: `app.open:${path}`,
          });
          return false;
        }
      },
    });
  }
  /** Whether a tab of this lightweight editor window can move back to its project window. */
  canReturnTab(tab: Tab): boolean {
    if (auxiliaryWindow()?.kind !== "editor") return false;
    return isTextTab(tab) || !!useContributions.getState().editorKinds.get(tab.input.kind)?.openInWindow;
  }

  /** The way back from `detachTab`: the project window shows the tab, unsaved changes included. */
  async returnTab(paneId: string, tabId: string): Promise<boolean> {
    const parent = auxiliaryWindow()?.parent;
    const tab = useTabs.getState().panes[paneId]?.tabs.find((t) => t.id === tabId);
    if (!parent || !tab || !this.canReturnTab(tab)) return false;
    // A kind that moves its own tabs takes one back when it closes here.
    if (!isTextTab(tab)) return this.closeTab(paneId, tabId);
    const moved = await this.removeGuarded((s) => (s.panes[paneId] ? closeTab(s, paneId, tabId) : s), {
      beforeRemove: async () => {
        const slot = await this.ensureSlot(tabId);
        if (!slot) return false;
        const { model } = slot;
        try {
          await model.sync.whenIdle();
          const { doc, selection } = slot.currentState();
          const pos = (offset: number) => {
            const line = doc.lineAt(offset);
            return { line: line.number - 1, col: offset - line.from };
          };
          await handOff(parent, [model], [{ start: pos(selection.main.from), end: pos(selection.main.to) }]);
          // Typed while the project window was opening it.
          await model.sync.whenIdle();
          model.handoffRelease = true;
          return true;
        } catch (e) {
          notifications().notify({
            level: "error",
            title: tx`Could not move ${basename(model.path)} to the main window`,
            body: e instanceof Error ? e.message : String(e),
            key: `app.open:${model.path}`,
          });
          return false;
        }
      },
    });
    if (!moved) return false;
    if (!this.openTabs().length) await getCurrentWindow().close();
    return true;
  }

  /** Shows `input` in a lightweight window of this project; resolves to the window's label once it is shown. */
  openInWindow(input: EditorInput): Promise<string> {
    if (!isTauri() || isRemoteWindow()) return Promise.reject(new Error(t("app.window.desktopOnly")));
    return openLightweightEditor({ input: JSON.stringify(input) }, windowBackgroundHex()).then((shown) => shown.label);
  }
  /** IDEA "Open in Opposite Group": the tab stays and a copy opens next door (or in a new split). */
  openInOpposite(paneId: string, tabId: string) {
    const s = useTabs.getState();
    const tab = s.panes[paneId]?.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const target = neighbourPane(s, paneId);
    if (!target) {
      this.activate(paneId, tabId, false);
      return this.split(paneId, "row");
    }
    const kind = useContributions.getState().editorKinds.get(tab.input.kind);
    if (kind?.singleton) {
      if (kind.splitInput) {
        void Promise.resolve(kind.splitInput(tab.input)).then((fresh) => {
          if (fresh && useTabs.getState().panes[target]) void this.openInput(fresh, { pane: target, focus: true });
        });
      } else {
        this.moveToOpposite(paneId, tabId);
      }
      return;
    }
    this.recordLeaving();
    const r = openTab(s, target, tab.input);
    useTabs.setState(r.state, true);
    const activeTab = this.activeTabOf();
    if (activeTab && !isTextTab(activeTab)) this.recordActiveEditor(true);
    void this.ensureSlot(r.tabId, { from: this.slots.get(tabId) }).then((slot) => {
      if (slot?.view) slot.focus();
      else if (slot) slot.wantsFocus = true;
    });
  }

  closeActiveTab(): Promise<boolean> {
    const s = useTabs.getState();
    const pane = s.panes[s.activePane];
    if (pane?.active) return this.closeTab(pane.id, pane.active);
    if (paneIds(s).length > 1) return this.unsplit(s.activePane);
    return Promise.resolve(true);
  }

  closeEverything(): Promise<boolean> {
    return this.removeGuarded(
      (s) => {
        let next = s;
        for (const id of paneIds(s)) if (next.panes[id]) next = closeAll(next, id);
        return next;
      },
      { clearHistory: true },
    );
  }

  /** Only the folders are reported, a build changes thousands of files in them: look for the open files there. */
  private async onExcludedDirsChanged(dirs: string[]) {
    const { isMissing } = this.manager.backend;
    if (!isMissing) return;
    const open = new Set<string>();
    for (const pane of Object.values(useTabs.getState().panes))
      for (const { input } of pane.tabs) {
        const { path } = input;
        // Not the entries of an archive (`lib.jar!/A.class`), which are no files on disk.
        if (path && !path.includes("!/") && dirs.some((dir) => path.startsWith(`${dir}/`))) open.add(path);
      }
    const missing = await Promise.all([...open].map(async (path) => ((await isMissing(path)) ? path : null)));
    this.onFilesRemoved(missing.filter((path) => path !== null));
  }

  private onFilesRemoved(removed: string[]) {
    if (!removed.length) return;
    const isRemoved = insideAnyOf(removed);
    // A deleted (or renamed-away) file has no state worth remembering.
    for (const path of [...this.closedViews.keys()]) if (isRemoved(path)) this.closedViews.delete(path);
    const kinds = useContributions.getState().editorKinds;
    const inputs = new Map<string, EditorInput>();
    for (const pane of Object.values(useTabs.getState().panes))
      for (const tab of pane.tabs) {
        const path = tab.input.path;
        if (path && isRemoved(path)) inputs.set(tab.input.key, tab.input);
      }
    const gone: string[] = [];
    for (const input of inputs.values()) {
      if (inputDirty(input, kinds) === true || (input.path && this.manager.get(input.path)?.getMeta().dirty)) continue;
      // A pending output/edit can make the document dirty before this queued
      // removal runs. Recheck then; external deletion never discards edits.
      void this.removeGuarded((s) => closeKey(s, input.key), {
        protect: (tab) =>
          inputDirty(tab.input, kinds) === true || !!(tab.input.path && useDocMeta.getState()[tab.input.path]?.dirty),
      });
      if (input.path) gone.push(input.path);
    }
    if (!gone.length) return;
    const forget = () => {
      for (const path of gone) {
        this.nav.removePath(path);
        this.vimNav.removePath(path);
        this.edits.removePath(path);
      }
    };
    // The watcher can report a move's old path before the move is published: the history follows it first.
    const pending = pendingFileMoves(useProject.getState().project?.root ?? null);
    if (pending) void pending.then(forget);
    else forget();
  }

  // --- service helpers ------------------------------------------------------------------

  focus() {
    if (restoreMaximizedToolWindow()) {
      requestAnimationFrame(() => this.focus());
      return;
    }
    const tab = this.activeTabOf();
    if (!tab) {
      document.querySelector<HTMLElement>("[data-editor-area]")?.focus({ preventScroll: true });
      return;
    }
    const slot = this.slots.get(tab.id);
    if (slot?.view) {
      slot.focus();
      return;
    }
    if (slot) {
      slot.wantsFocus = true;
      return;
    }
    const pane = document.querySelector<HTMLElement>(`[data-pane-id="${useTabs.getState().activePane}"]`);
    (pane?.querySelector<HTMLElement>("[data-editor-focus]") ?? pane?.querySelector<HTMLElement>(".cm-content"))?.focus(
      { preventScroll: true },
    );
  }

  private stampActive(s: TabsState) {
    const pane = s.panes[s.activePane];
    const key = pane?.tabs.find((t) => t.id === pane.active)?.input.key;
    if (key && this.lastActive.get(key) !== this.activeClock) this.lastActive.set(key, ++this.activeClock);
  }

  /** Every open tab once (all panes), most recently active first; tabs never active this session follow in tab order. */
  openTabs(): OpenEditorTab[] {
    const s = useTabs.getState();
    const kinds = useContributions.getState().editorKinds;
    const out = new Map<string, OpenEditorTab>();
    for (const id of paneIds(s))
      for (const t of s.panes[id]?.tabs ?? []) {
        const seen = out.get(t.input.key);
        if (seen) {
          if (t.pinned) seen.pinned = true;
          continue;
        }
        out.set(t.input.key, {
          input: t.input,
          title: tabTitle(t.input, kinds),
          icon: tabIcon(t.input, kinds),
          lastActive: this.lastActive.get(t.input.key) ?? 0,
          pinned: !!t.pinned,
        });
      }
    return [...out.values()].sort((a, b) => b.lastActive - a.lastActive);
  }

  openPaths(): string[] {
    const s = useTabs.getState();
    const out = new Set<string>();
    for (const id of paneIds(s)) for (const t of s.panes[id]?.tabs ?? []) if (t.input.path) out.add(t.input.path);
    return [...out];
  }

  /** Input of the tab `tabId` in pane `paneId` (dragging a tab between views), null if there is none. */
  tabInput(paneId: string, tabId: string): EditorInput | null {
    return useTabs.getState().panes[paneId]?.tabs.find((t) => t.id === tabId)?.input ?? null;
  }

  async withoutNavigationHistory<T>(run: () => Promise<T>): Promise<T> {
    this.navSuppress++;
    try {
      return await run();
    } finally {
      this.navSuppress--;
    }
  }

  closePath(path: string): Promise<boolean> {
    return this.removeGuarded((s) => {
      const keys = new Set<string>();
      for (const pane of Object.values(s.panes))
        for (const t of pane.tabs) if (t.input.path === path) keys.add(t.input.key);
      let next = s;
      for (const key of keys) next = closeKey(next, key);
      return next;
    });
  }

  async closeInput(key: string): Promise<boolean> {
    const hadFocus = this.focusedTab()?.input.key === key;
    const closed = await this.removeGuarded((s) => closeKey(s, key));
    // The closed input had the keyboard: hand it to the tab that took its place.
    if (closed && hadFocus) await this.focusActiveEditor();
    return closed;
  }

  activeInput(options?: { previewOnly?: boolean }): EditorInput | null {
    const tab = this.activeTabOf();
    const kinds = useContributions.getState().editorKinds;
    if (options?.previewOnly && (!tab?.preview || !previewTabsFor(tab.input, kinds))) return null;
    return tab?.input ?? null;
  }

  onActiveInputChange(
    fn: (input: EditorInput | null, source?: "restore") => void,
    options?: { includeReselect?: boolean },
  ): () => void {
    if (options?.includeReselect) this.reselectListeners.add(fn);
    let prev = this.activeInput()?.key;
    const unsubscribe = useTabs.subscribe(() => {
      const input = this.activeInput();
      if (input?.key === prev) return;
      prev = input?.key;
      if (this.restoring) fn(input, "restore");
      else fn(input);
    });
    return () => {
      unsubscribe();
      this.reselectListeners.delete(fn);
    };
  }

  activePath(): string | null {
    return this.activeSlot?.model.path ?? this.activeTabOf()?.input.path ?? null;
  }

  /** Copies an open file's current buffer without saving it; null when no editor document owns `path`. */
  async copyAs(path: string, target: string): Promise<boolean | null> {
    const model = this.manager.get(path);
    if (!model || model.closed || model.virtual || isUntitledUri(path)) return null;
    await model.sync.whenIdle();
    return this.manager.backend.copyAs(model.doc, target);
  }

  lastTextEditor() {
    const slot = this.lastTextTabId ? this.slots.get(this.lastTextTabId) : null;
    if (!slot) return null;
    const path = this.locateTab(slot.tabId)?.tab.input.path ?? slot.model.path;
    return { path, state: slot.currentState() };
  }

  activeCursor() {
    const slot = this.activeSlot;
    if (!slot) return null;
    return { doc: slot.model.doc, path: slot.model.path, ...slot.caret() };
  }

  private async saveCustomDocuments(auto = false, written?: Set<string>): Promise<void> {
    const documents = customDocuments(useTabs.getState(), useContributions.getState().editorKinds);
    const results = await Promise.allSettled(
      [...documents.values()]
        .filter((d) => (!auto || !this.preparedDocuments.has(d.input.key)) && documentDirty(d))
        .map(async (d) => {
          await d.lifecycle.save(d.input);
          // The document saved what its input points at; report it so a Git operation
          // started around this save knows what Commit wrote itself.
          if (written && d.input.path) written.add(d.input.path);
        }),
    );
    const errors = failures(results);
    if (errors.length) throw combinedError(errors);
  }

  async saveAll(opts?: { skipUntitled?: boolean; keepDiskChanges?: boolean; written?: Set<string> }): Promise<void> {
    const results = await Promise.allSettled([
      this.manager.saveAll(
        "explicit",
        opts?.skipUntitled,
        opts?.keepDiskChanges ? new Set() : undefined,
        opts?.written,
      ),
      this.saveCustomDocuments(false, opts?.written),
    ]);
    const errors = failures(results);
    if (errors.length) throw combinedError(errors);
  }

  /** Hold every open custom document still until the project/window decision. */
  prepareClose(): Promise<EditorCloseSession> {
    ++this.admissionGeneration;
    ++this.closeRequests;
    return this.enqueueRemoval(async () => {
      this.releaseStaleClose();
      if (this.closeSession) throw new Error("An editor close decision is already pending");
      const generation = this.projectGeneration;
      const documents = [...customDocuments(useTabs.getState(), useContributions.getState().editorKinds).values()];
      const prepared: CustomDocument[] = [];
      let settled = false;
      const session: EditorCloseSession = {
        dirty: 0,
        discard: async () => {
          if (settled || this.closeSession !== session || generation !== this.projectGeneration)
            throw new Error("The editor close decision is no longer current");
          const results = await Promise.allSettled(
            documents.filter(documentDirty).map((d) => Promise.resolve().then(() => d.lifecycle.discard(d.input))),
          );
          const errors = failures(results);
          if (errors.length) throw combinedError(errors);
        },
        cancel: () => {
          if (settled) return;
          settled = true;
          if (this.closeSession !== session || generation !== this.projectGeneration) return;
          this.closeSession = null;
          this.closeCommitted = false;
          for (const d of prepared) {
            this.preparedDocuments.delete(d.input.key);
            d.lifecycle.cancelClose(d.input);
          }
        },
        commit: () => {
          if (settled || this.closeSession !== session || generation !== this.projectGeneration)
            throw new Error("The editor close decision is no longer current");
          this.closeCommitted = true;
        },
      };
      this.closeSession = session;
      try {
        for (const d of documents) {
          prepared.push(d);
          this.preparedDocuments.set(d.input.key, d);
          // oxlint-disable-next-line no-await-in-loop -- cancellation is checked after each prepare, so later documents must not start in parallel
          await d.lifecycle.prepareClose(d.input);
          if (generation !== this.projectGeneration) throw new Error("The project changed during close");
          if (this.closeSession !== session) {
            d.lifecycle.cancelClose(d.input);
            throw new Error("The editor close decision was cancelled");
          }
        }
        session.dirty = documents.filter(documentDirty).length;
        return session;
      } catch (e) {
        session.cancel();
        throw e;
      }
    }).finally(() => {
      --this.closeRequests;
    });
  }

  private async flushUntitledDrafts() {
    const drafts = [...this.manager.byId.values()].filter((m) => isUntitledUri(m.path));
    const synced = await Promise.all(drafts.map((m) => m.sync.flushDraft()));
    if (synced.includes(false)) throw new Error(tx("Untitled files were not saved"));
  }

  cancelClose(): void {
    this.closeSession?.cancel();
  }

  documentHistory(command: "undo" | "redo"): boolean {
    const input = this.activeTabOf()?.input;
    if (!input) return false;
    const lifecycle = documentLifecycle(input, useContributions.getState().editorKinds);
    const run = lifecycle?.[command];
    if (!run || lifecycle.handlesHistory?.(input) === false) return false;
    void run.call(lifecycle, input).catch((e) => this.documentError(e));
    return true;
  }

  /** Context menu of a tab (IDEA's EditorTabPopupMenu). */
  tabMenu(paneId: string, tab: Tab): MenuItem[] {
    return buildTabContextMenu(
      {
        tabsState: () => useTabs.getState(),
        activate: (p, t, focus) => this.activate(p, t, focus),
        closeTab: (p, t) => this.closeTab(p, t),
        closeOthers: (p, t) => this.closeOthers(p, t),
        closeAll: (p, keepPinned) => this.closeAll(p, keepPinned),
        closeUnmodified: (p) => this.closeUnmodified(p),
        closeToLeft: (p, t) => this.closeToLeft(p, t),
        closeToRight: (p, t) => this.closeToRight(p, t),
        closeReadOnly: (p) => this.closeReadOnly(p),
        requestTabRename,
        split: (p, dir) => this.split(p, dir),
        moveTabToSplit: (fp, t, tp, edge) => this.moveTabToSplit(fp, t, tp, edge),
        moveToOpposite: (p, t) => this.moveToOpposite(p, t),
        openInOpposite: (p, t) => this.openInOpposite(p, t),
        changeSplitOrientation: (p) => this.changeSplitOrientation(p),
        maximizeInSplit: (p) => this.maximizeInSplit(p),
        unsplit: (p) => this.unsplit(p),
        unsplitAll: (p) => this.unsplitAll(p),
        togglePin: (p, t) => this.togglePin(p, t),
        keepTab: (p, t) => this.keepTab(p, t),
        detachTab: (p, t) => this.detachTab(p, t),
        canReturnTab: (t) => this.canReturnTab(t),
        returnTab: (p, t) => this.returnTab(p, t),
        tabText: (tabId) => this.slots.get(tabId)?.view?.state.doc.toString(),
      },
      paneId,
      tab,
    );
  }
}

function sameStatus(a: EditorStatus, b: EditorStatus): boolean {
  return (
    a.path === b.path &&
    a.doc === b.doc &&
    a.offset === b.offset &&
    a.line === b.line &&
    a.col === b.col &&
    a.selectedChars === b.selectedChars &&
    a.selectedLines === b.selectedLines &&
    a.carets === b.carets
  );
}

/** Status bar caret / selection info derived from the slot's latest state. */
export function computeStatus(slot: EditorSlot): EditorStatus {
  const state = slot.currentState();
  const main = state.selection.main;
  const line = state.doc.lineAt(main.head);
  let chars = 0;
  let lines = 0;
  for (const r of state.selection.ranges) {
    chars += r.to - r.from;
    if (!r.empty) lines += state.doc.lineAt(r.to).number - state.doc.lineAt(r.from).number;
  }
  const status: EditorStatus = {
    path: slot.model.path,
    doc: slot.model.doc,
    line: line.number - 1,
    col: main.head - line.from,
    offset: main.head,
    selectedChars: chars,
    selectedLines: lines,
    carets: state.selection.ranges.length,
  };
  return status;
}

let controller: EditorController | null = null;

export function editorController(): EditorController {
  return (controller ??= new EditorController());
}
