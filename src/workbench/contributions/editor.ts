import type { EditorState } from "@codemirror/state";
import { createContext, useContext, useEffect, useRef, type ComponentType, type ReactNode } from "react";
import { PaneShownProvider, usePaneShown } from "@/ui/paneShown";
import type { Location, SymbolKind } from "@/bindings";
import type { DragData } from "@/ui/pointerDrag";
import { call, commands, type FileProbe } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { create } from "zustand";

export interface EditorInput {
  kind: string; // "file" for text documents
  /** Stable key; tabs with equal keys are the same tab. */
  key: string;
  /** A temporary input whose owner goes away on close cannot be reopened from tab history. */
  skipReopen?: boolean;
  path?: string;
  data?: unknown;
}

/** A logical path for the active editor in place of its file system path. */
export interface EditorNavigationSegment {
  label: string;
  icon?: string;
  run(): void;
}
export const useEditorNavigation = create<{ trail: { inputKey: string; segments: EditorNavigationSegment[] } | null }>(
  () => ({ trail: null }),
);

/** Editor tab types other than text files: diff viewer, settings, welcome… */
export interface EditorKindContribution {
  kind: string;
  component: ComponentType<{ input: EditorInput }>;
  title: (input: EditorInput) => string;
  /**
   * The tab's name can be edited in place (agent session tabs). `title` is already
   * trimmed; an empty string restores the automatic title.
   */
  rename?(input: EditorInput, title: string): void | Promise<void>;
  /**
   * Initial text for the inline tab rename field when it differs from the formatted tab
   * `title` (for example a Model Comparison tab displays `"Compare: <name>"` while editing `<name>`).
   */
  renameInitial?(input: EditorInput): string;
  icon?: (input: EditorInput) => string;
  /** Small marker rendered in the tab's trailing slot (a status dot for live state). */
  trailing?: (input: EditorInput) => ReactNode;
  /**
   * CSS colour tinting the tab, for kinds that are not files and so have no path for
   * `setFileDecorations` to hang a decoration on (a table shows its data source's colour).
   */
  tabTint?: (input: EditorInput) => string | undefined;
  /**
   * Its tabs are saved with the editor session and reopened with the project (their
   * `data` must be plain JSON). The editor closes tabs whose target is gone itself.
   */
  restorable?: boolean;
  /** Its open tabs are listed in Recent Files (⌘E) next to the files, e.g. agent sessions. */
  listedInRecent?: boolean;
  /** Can remain visible in a window without a project (for example, an external Git log). */
  standalone?: boolean;
  /**
   * Its recently used tabs stay mounted, hidden, while another tab is active: switching back
   * shows them as they were instead of building them again (long agent conversations). A hidden
   * tab keeps running; `usePaneShown` tells it whether it is the one shown.
   */
  keepAlive?: boolean;
  /**
   * Its input owns one live view (e.g. a terminal session's DOM + PTY) and cannot appear in
   * two panes at once: splitting or "Open in Opposite Group" opens a fresh input from
   * `splitInput`, or moves the tab instead.
   */
  singleton?: boolean;
  /**
   * A preview tab its opener asks for is granted even with Opening Policy › Enable preview tab
   * off, so stepping through a change set's diffs reuses one tab. Pinned or kept tabs stay.
   */
  reusesPreviewTab?: boolean;
  /** Fresh input opened when splitting a `singleton` tab (e.g. a new shell in the same cwd). */
  splitInput?(input: EditorInput): EditorInput | Promise<EditorInput | null> | null;
  /** Last tab showing this input closed (including split tabs and tab-limit eviction). */
  onClose?(input: EditorInput): void;
  /** The input that shows this tab where it is now when Back returns to it, e.g. a diff at its caret. */
  navigationInput?(input: EditorInput): EditorInput;
  /**
   * Whether Back/Forward can still navigate to this input (`open`: a tab with its key is open).
   * Defaults to true; return false to skip deleted tasks or closed ephemeral sessions.
   */
  canNavigate?(input: EditorInput, open: boolean): boolean;
  /**
   * "Open in New Window" on its tabs: moves the tab to a lightweight window of this project
   * (`EditorService.openInWindow`) with whatever state it carries. False when it stayed here.
   */
  openInWindow?(input: EditorInput): Promise<boolean>;
  /** Loads and validates a lightweight window's input before it reports a successful handoff. */
  prepareWindowInput?(input: EditorInput): Promise<EditorInput>;
  /** Any tab of this kind closed (`tabId` is the closed `Tab.id`, even when split siblings remain). */
  onTabClose?(tabId: string, input: EditorInput): void;
  /**
   * Whether the tab is busy (a process is running, like a terminal session's):
   * closing its last tab asks first, and tab-limit eviction skips it. May be
   * async; both the close confirmation and the eviction await the answer.
   */
  isBusy?(input: EditorInput): boolean | Promise<boolean>;
  /** Use the editor's own confirmation when closing a busy input would discard work rather than end a process. */
  confirmBusyClose?(input: EditorInput): Promise<boolean>;
  /**
   * The editor owns a document with unsaved state (a notebook): it takes part in
   * the dirty mark, Save All, autosave and the close prompts. Tabs with equal
   * `input.key` (splits) share one document.
   */
  document?: EditorDocumentLifecycle | ((input: EditorInput) => EditorDocumentLifecycle | undefined);
}

/**
 * Document lifecycle of a custom editor kind, keyed by its tabs' input. The
 * workbench calls it whatever React has mounted: hidden tabs keep their
 * document. Call `notifyEditorDocumentChanged` whenever `isDirty` may change.
 */
export interface EditorDocumentLifecycle {
  /** A clean document can use the preview slot. Any edit promotes its tabs. */
  allowPreview?: boolean;
  /** Unsaved changes, pending edits not committed yet included. */
  isDirty(input: EditorInput): boolean;
  /** Commits pending edits; rejects when they can't be. */
  flush(input: EditorInput): Promise<void>;
  /** Flushes and saves; rejects on failure (the document stays dirty and open). */
  save(input: EditorInput): Promise<void>;
  /**
   * Before a close decision: stops admitting edits and runs, flushes, and
   * interrupts and drains execution, so `isDirty` holds until `cancelClose`.
   */
  prepareClose(input: EditorInput): Promise<void>;
  /** The close didn't happen (Cancel, a failed save, a tab of it opened again): edits and runs resume. */
  cancelClose(input: EditorInput): void;
  /** Don't Save: drops unsaved changes without saving them. */
  discard(input: EditorInput): Promise<void>;
  /** Releases the document (and its kernel…) once no tab shows it any more. Called once per open. */
  close(input: EditorInput): Promise<void>;
  /** Edit › Undo / Redo while the editor has focus. */
  handlesHistory?(input: EditorInput): boolean;
  undo?(input: EditorInput): Promise<void>;
  redo?(input: EditorInput): Promise<void>;
}

/** Bumped by `notifyTabTitlesChanged`; tab labels whose `title(input)` changed re-render. */
export const useEditorTabTitles = create<{ revision: number }>(() => ({ revision: 0 }));

/** An editor kind's tab title may have changed outside the tab state (e.g. a renamed agent task). */
export function notifyTabTitlesChanged() {
  useEditorTabTitles.setState((s) => ({ revision: s.revision + 1 }));
}

/**
 * Bumped by `notifyTabTintsChanged`; tabs whose kind supplies `tabTint` re-render. The tint
 * lives in the kind's own store (a data source's colour), not in the contributions state, so
 * nothing else would tell the tab row it changed.
 */
export const useEditorTabTints = create<{ revision: number }>(() => ({ revision: 0 }));

/** A `tabTint` kind's colour may have changed (a data source's colour was edited). */
export function notifyTabTintsChanged() {
  useEditorTabTints.setState((s) => ({ revision: s.revision + 1 }));
}

/** Bumped by `notifyEditorDocumentChanged`; selectors reading `isDirty` re-run on it. */
export const useEditorDocuments = create<{ revision: number }>(() => ({ revision: 0 }));
export const useStandaloneEditor = create<{ title: string | null }>(() => ({ title: null }));

/** A custom editor document's dirty state (or pending edits) may have changed: tab marks and counts refresh. */
export function notifyEditorDocumentChanged() {
  useEditorDocuments.setState((s) => ({ revision: s.revision + 1 }));
}

/** Changes with every `notifyEditorDocumentChanged`, for components that read `isDirty`. */
export function useEditorDocumentRevision(): number {
  return useEditorDocuments((s) => s.revision);
}

export const EditorShownProvider = PaneShownProvider;
export const ToolWindowShownProvider = PaneShownProvider;
export { usePaneShown };

const EditorTabId = createContext<string | null>(null);
export const EditorTabIdProvider = EditorTabId.Provider;
/** Unique `Tab.id` of the enclosing custom editor tab, or `null` outside an editor pane. */
export const useEditorTabId = () => useContext(EditorTabId);

export interface EditorOutlineNode {
  id: string;
  label: string;
  detail?: string;
  children: EditorOutlineNode[];
}

export interface EditorOutline {
  nodes: EditorOutlineNode[];
  /** Shows `id`; `focus` is false while selecting to autoscroll, true (the default) on explicit activation. */
  navigate: (id: string, focus?: boolean) => void;
}

export const useEditorOutlines = create<{ byTab: ReadonlyMap<string, EditorOutline> }>(() => ({ byTab: new Map() }));

export function setEditorOutline(tabId: string, outline: EditorOutline | null) {
  useEditorOutlines.setState(({ byTab }) => {
    const next = new Map(byTab);
    if (outline) next.set(tabId, outline);
    else next.delete(tabId);
    return { byTab: next };
  });
}

// Split panes can share the same input, while each tab has its own view state.
const viewTitles = new Map<string, { input: EditorInput; title: string }>();

export function editorTabViewTitle(tabId: string, input: EditorInput): string | undefined {
  const entry = viewTitles.get(tabId);
  return entry?.input === input ? entry.title : undefined;
}

/** Override this tab's label while its current view supplies a title. */
export function registerEditorTabViewTitle(tabId: string, input: EditorInput, title: string) {
  const entry = { input, title };
  viewTitles.set(tabId, entry);
  notifyTabTitlesChanged();
  return () => {
    if (viewTitles.get(tabId) !== entry) return;
    viewTitles.delete(tabId);
    notifyTabTitlesChanged();
  };
}

// ---------------------------------------------------------------------------
// File editors: `openFile` asks providers whether a path opens in another
// editor kind (images, hex view) before the text editor. A provider may probe
// the file (size, binary content); the first non-null answer wins.

/** Resources acquired while resolving belong to the request until its tab is admitted. */
export interface FileEditorResolutionContext {
  /** Commit is synchronous: no close/project transition may interleave with tab insertion. */
  onAdmission(commit: () => void, rollback: () => Promise<void>): void;
  /**
   * Probes `path` once per resolution (and shares an in-flight probe across concurrent opens
   * without caching settled results across subsequent opens).
   */
  probe(): Promise<FileProbe>;
}

export interface FileEditorResolution {
  input: EditorInput;
  admit(): void;
  rollback(): Promise<void>;
}

export interface FileEditorProvider {
  id: string;
  /** Lower asks first. Default 100. */
  order?: number;
  /** Synchronous path filter before any probe or resource acquisition. */
  matches?(path: string): boolean;
  resolve(path: string, context: FileEditorResolutionContext): EditorInput | null | Promise<EditorInput | null>;
}

const fileEditorProviders = new Map<string, FileEditorProvider>();

export function registerFileEditorProvider(p: FileEditorProvider): () => void {
  fileEditorProviders.set(p.id, p);
  return () => {
    if (fileEditorProviders.get(p.id) === p) fileEditorProviders.delete(p.id);
  };
}

/**
 * Opens locations under a URI scheme a feature owns (a notebook cell's
 * `vscode-notebook-cell:` URI): the editor hands them over instead of opening
 * them as a server-provided virtual document.
 */
export interface UriOpener {
  scheme: string;
  open(uri: string, options: OpenOptions): Promise<void>;
}

const uriOpeners = new Map<string, UriOpener>();

export function registerUriOpener(o: UriOpener): () => void {
  uriOpeners.set(o.scheme, o);
  return () => {
    if (uriOpeners.get(o.scheme) === o) uriOpeners.delete(o.scheme);
  };
}

export function uriOpenerFor(uri: string): UriOpener | undefined {
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]+):/.exec(uri)?.[1];
  return scheme ? uriOpeners.get(scheme.toLowerCase()) : undefined;
}

function* fileEditorCandidates(path: string) {
  const providers = [...fileEditorProviders.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  for (const provider of providers) {
    try {
      if (!provider.matches || provider.matches(path)) yield provider;
    } catch (error) {
      console.warn(`file editor provider ${provider.id} failed`, error);
    }
  }
}

/** First provider that might claim a file, without opening it or probing its contents. */
export function firstFileEditorCandidate(path: string): string | undefined {
  return fileEditorCandidates(path).next().value?.id;
}

/** First provider with an explicit path matcher claiming `path` (excludes catch-all content probers). */
export function firstMatchedFileEditorCandidate(path: string): string | undefined {
  for (const provider of fileEditorCandidates(path)) {
    if (provider.matches) return provider.id;
  }
  return undefined;
}

const inFlightFileProbes = new Map<string, Promise<FileProbe>>();

function sharedFileProbe(path: string): Promise<FileProbe> {
  let pending = inFlightFileProbes.get(path);
  if (!pending) {
    pending = call(commands.fsProbe(path)).finally(() => {
      if (inFlightFileProbes.get(path) === pending) inFlightFileProbes.delete(path);
    });
    inFlightFileProbes.set(path, pending);
  }
  return pending;
}

/** The non-text editor input for `path`, or null for the text editor. Provider failures fall through. */
export async function resolveFileEditor(path: string): Promise<FileEditorResolution | null> {
  const providers = fileEditorCandidates(path);
  let resolvedProbe: Promise<FileProbe> | undefined;
  const probe = () => (resolvedProbe ??= sharedFileProbe(path));
  for (const p of providers) {
    const acquisitions: Array<{ commit: () => void; rollback: () => Promise<void> }> = [];
    let admitted = false;
    const rollback = async () => {
      if (admitted) return;
      const results = await Promise.allSettled(acquisitions.splice(0).map((a) => Promise.resolve().then(a.rollback)));
      const errors = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (errors.length)
        throw new AggregateError(
          errors.map((r) => r.reason),
          "File editor acquisition cleanup failed",
        );
    };
    try {
      // oxlint-disable-next-line no-await-in-loop -- providers are asked in order; the first to resolve wins and acquires resources
      const input = await p.resolve(path, {
        onAdmission: (commit, release) => acquisitions.push({ commit, rollback: release }),
        probe,
      });
      if (input)
        return {
          input,
          admit: () => {
            for (const acquisition of acquisitions) acquisition.commit();
            admitted = true;
            acquisitions.length = 0;
          },
          rollback,
        };
    } catch (e) {
      console.warn(`file editor provider ${p.id} failed`, e);
    }
    // oxlint-disable-next-line no-await-in-loop -- a failed provider's acquisitions must be rolled back before the next one runs
    await rollback();
  }
  return null;
}

// ---------------------------------------------------------------------------
// Files opened with another application (IDEA's "Files opened in associated
// applications"): asked before the file editors above, so an explicit
// association wins over the built-in viewers.

/** Hands a file to another application instead of opening an editor tab. */
export interface ExternalFileOpenHandler {
  id: string;
  /** Lower asks first. Default 100. */
  order?: number;
  /** Whether `path` goes to another application. */
  matches(path: string): boolean;
  /** Opens `path` outside the IDE; true when it was handed over. */
  open(path: string): boolean | Promise<boolean>;
}

const externalFileOpenHandlers = new Map<string, ExternalFileOpenHandler>();

export function registerExternalFileOpenHandler(handler: ExternalFileOpenHandler): () => void {
  externalFileOpenHandlers.set(handler.id, handler);
  return () => {
    if (externalFileOpenHandlers.get(handler.id) === handler) externalFileOpenHandlers.delete(handler.id);
  };
}

/** Default custom editors that should open in the IDE instead of an associated app. */
const externalOpenSuppressions = new Map<string, (path: string) => boolean>();

/** Skip associated-application open for paths a default custom editor claims. */
export function registerExternalOpenSuppression(id: string, matches: (path: string) => boolean): () => void {
  externalOpenSuppressions.set(id, matches);
  return () => {
    if (externalOpenSuppressions.get(id) === matches) externalOpenSuppressions.delete(id);
  };
}

function externalOpenSuppressed(path: string): boolean {
  return [...externalOpenSuppressions.values()].some((matches) => matches(path));
}

/** Whether opening `path` would hand it to another application. */
export function opensExternally(path: string): boolean {
  if (externalOpenSuppressed(path)) return false;
  return [...externalFileOpenHandlers.values()].some((h) => h.matches(path));
}

/** Opens `path` with another application; false when no handler took it. Handler failures fall through. */
export async function openFileExternally(path: string): Promise<boolean> {
  if (externalOpenSuppressed(path)) return false;
  const handlers = [...externalFileOpenHandlers.values()].sort(
    (a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id),
  );
  for (const handler of handlers) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- handlers are asked in order; the first one to take the file wins
      if (handler.matches(path) && (await handler.open(path))) return true;
    } catch (e) {
      console.warn(`external file opener ${handler.id} failed`, e);
    }
  }
  return false;
}

/**
 * Text editor wrappers: render around the text editor of matching files, e.g.
 * Markdown's "Editor and Preview" split. The wrapper must render `children`
 * (the editor) at all times, hiding it with CSS when needed, so the document
 * view stays alive.
 */
export interface TextEditorWrapperContribution {
  keepAlive?: boolean;
  id: string;
  /** Human-readable name shown in "Open With" when multiple wrappers or custom editors match a file. */
  title?: string;
  /** True when `title` is already a verbatim display name (e.g. a plugin title) rather than a catalog key. */
  verbatimTitle?: boolean;
  /** Yields to any other wrapper matching the file (e.g. built-in previews yielding to plugin custom editors). */
  fallback?: boolean;
  /** Active only when explicitly selected via "Open With" (e.g. `priority = "option"` split/preview custom editors). */
  optionOnly?: boolean;
  matches(path: string): boolean;
  /** Narrower path filter for listing this fallback wrapper in "Open With" (defaults to `matches`). */
  matchesOpenWith?(path: string): boolean;
  matchesVirtual?(uri: string): boolean;
  component: ComponentType<{ path: string; tabId: string; children: ReactNode; actionsInTabs?: boolean }>;
  /** Layout controls in the tab strip; the wrapper supplies a floating fallback when tabs are hidden. */
  tabActions?: ComponentType<{ path: string; tabId: string }>;
  /** Hook: true while the wrapper hides the source editor of `tabId` (a preview-only layout), which drops its code breadcrumbs. */
  useSourceHidden?: (tabId: string) => boolean;
  findBarInSource?: boolean;
  /** Called after the user explicitly chooses this wrapper via "Open With" and its tab is open/focused. */
  onSelected?(path: string): void;
}

export const useTextEditorWrappers = create<{
  wrappers: Map<string, TextEditorWrapperContribution>;
  /** Per-path wrapper override chosen via "Open With" (keyed by `ipcPath(path)`). */
  overrides: Record<string, string>;
}>(() => ({
  wrappers: new Map(),
  overrides: {},
}));

export function registerTextEditorWrapper(w: TextEditorWrapperContribution): () => void {
  useTextEditorWrappers.setState((s) => ({ wrappers: new Map(s.wrappers).set(w.id, w) }));
  return () =>
    useTextEditorWrappers.setState((s) => {
      if (s.wrappers.get(w.id) !== w) return s;
      const wrappers = new Map(s.wrappers);
      wrappers.delete(w.id);
      return { wrappers };
    });
}

export function setTextEditorWrapperOverride(path: string, wrapperId: string | null): void {
  const key = ipcPath(path);
  useTextEditorWrappers.setState((s) => {
    if (wrapperId === null) {
      if (!(key in s.overrides)) return s;
      const overrides = { ...s.overrides };
      delete overrides[key];
      return { overrides };
    }
    if (s.overrides[key] === wrapperId) return s;
    return { overrides: { ...s.overrides, [key]: wrapperId } };
  });
}

export function clearTextEditorWrapperOverrides(): void {
  useTextEditorWrappers.setState((s) => (Object.keys(s.overrides).length ? { overrides: {} } : s));
}

/** Drops `optionOnly` or unregistered overrides for file paths that just closed their last text tab. */
export function pruneClosedOptionWrapperOverrides(closedFilePaths: ReadonlySet<string>): void {
  if (!closedFilePaths.size) return;
  useTextEditorWrappers.setState((s) => {
    const entries = Object.entries(s.overrides);
    if (!entries.length) return s;
    let changed = false;
    const overrides: Record<string, string> = {};
    for (const [key, wrapperId] of entries) {
      const wrapper = s.wrappers.get(wrapperId);
      if (closedFilePaths.has(key) && (!wrapper || wrapper.optionOnly)) {
        changed = true;
      } else {
        overrides[key] = wrapperId;
      }
    }
    return changed ? { overrides } : s;
  });
}

export function moveTextEditorWrapperOverrides(move: (path: string) => string | null): void {
  useTextEditorWrappers.setState((s) => {
    const entries = Object.entries(s.overrides);
    if (!entries.length) return s;
    let changed = false;
    const overrides: Record<string, string> = {};
    for (const [key, wrapperId] of entries) {
      const next = move(key);
      if (next && ipcPath(next) !== key) {
        overrides[ipcPath(next)] = wrapperId;
        changed = true;
      } else {
        overrides[key] = wrapperId;
      }
    }
    return changed ? { overrides } : s;
  });
}

/** The wrapper chosen automatically for `path`, ignoring any per-file "Open With" override. */
export function defaultTextEditorWrapperFor(
  wrappers: ReadonlyMap<string, TextEditorWrapperContribution>,
  path: string,
  virtual = false,
): TextEditorWrapperContribution | undefined {
  let fallback: TextEditorWrapperContribution | undefined;
  for (const w of wrappers.values()) {
    if (w.optionOnly || !(virtual ? w.matchesVirtual?.(path) : w.matches(path))) continue;
    if (!w.fallback) return w;
    fallback ??= w;
  }
  return fallback;
}

export function textEditorWrapperFor(
  wrappers: ReadonlyMap<string, TextEditorWrapperContribution>,
  path: string,
  virtual = false,
  overrides: Readonly<Record<string, string>> = useTextEditorWrappers.getState().overrides,
): TextEditorWrapperContribution | undefined {
  const overrideId = overrides[ipcPath(path)];
  if (overrideId) {
    const chosen = wrappers.get(overrideId);
    if (chosen && (virtual ? chosen.matchesVirtual?.(path) : chosen.matches(path))) return chosen;
  }
  return defaultTextEditorWrapperFor(wrappers, path, virtual);
}

/**
 * Panels at the right edge of every editor group (a plugin's minimap). Each group mounts one
 * instance and keeps it while it switches tabs (a frame inside would reload if it moved);
 * `tabId` is the group's text editor tab, or null while it shows anything else (the panel is
 * hidden then, still mounted).
 */
export interface EditorGroupPanelContribution {
  id: string;
  /** Pixels. */
  width: number;
  component: ComponentType<{ paneId: string; tabId: string | null }>;
}

export const useEditorGroupPanels = create<{ panels: Map<string, EditorGroupPanelContribution> }>(() => ({
  panels: new Map(),
}));

export function registerEditorGroupPanel(p: EditorGroupPanelContribution): () => void {
  useEditorGroupPanels.setState((s) => ({ panels: new Map(s.panels).set(p.id, p) }));
  return () =>
    useEditorGroupPanels.setState((s) => {
      if (s.panels.get(p.id) !== p) return s;
      const panels = new Map(s.panels);
      panels.delete(p.id);
      return { panels };
    });
}

/**
 * Spread on an element that handles files dropped from the OS itself (copy into
 * a folder, attach to a prompt); the window-wide drop (open in the editor)
 * leaves drops over it alone.
 */
export const OWNS_FILE_DROP = { "data-owns-file-drop": "" } as const;

// ---------------------------------------------------------------------------
// Services implemented by one feature and consumed by others. The provider
// calls `provide*` during activation; consumers call through the accessor.

export type EditorDropEdge = "left" | "right" | "top" | "bottom";

export interface EditorDropTarget {
  paneId: string;
  zone: EditorDropEdge | "center";
  index?: number;
  pinned?: boolean;
  /** Client coordinates of the drop site, when the drop site knows them (insertion positions). */
  x?: number;
  y?: number;
}

export interface OpenOptions {
  /** Select / reveal this range (0-based line, UTF-16 col). */
  selection?: { line: number; col: number; endLine?: number; endCol?: number };
  /** Restore a selection after a move only if the reopened text still matches this snapshot. */
  selectionDoc?: EditorState["doc"];
  /** How `selection` is scrolled to: centred (default), or `"visible"` — left where it is when already on screen. */
  scroll?: "center" | "visible";
  /** Preview tab (replaced by the next preview), like IDEA's preview tab. */
  preview?: boolean;
  /** Open to the side (split right). */
  side?: boolean;
  /** Split `pane` (or the active pane) at this edge and open in the new group. */
  edge?: EditorDropEdge;
  /**
   * Open in the tab group spatially adjacent in this direction (`"left"`, `"right"`, or
   * `"bottom"`), reusing that existing group when present and splitting off a new group on that
   * edge only when none exists.
   */
  beside?: "left" | "right" | "bottom";
  /**
   * Opt in to singleton lookup/relocation across all panes for this open call even when the
   * editor kind does not set `singleton: true` globally (used by `beside-*` web-tab placements).
   */
  singleton?: boolean;
  /**
   * When reusing an already-open singleton tab, replace its stored `input.data`
   * with the incoming `input.data` (including explicit `null` fields) while keeping
   * the existing tab ID and pane. Omit for focus-only callers passing partial data.
   */
  refreshData?: boolean;
  /** Open in this editor pane, in a tab of its own even when another pane shows the file. */
  pane?: string;
  /** 0-based insertion index in the target pane's tab strip. */
  index?: number;
  /** Open as a pinned tab (e.g. dropped onto the pinned tabs row). */
  pinned?: boolean;
  focus?: boolean;
  /** Open in the text editor even when a file editor provider claims the file (SVG as text). */
  asText?: boolean;
  /** False: leave files that go to another application unopened (autoscroll must not launch apps). */
  external?: boolean;
}

export interface OpenEditorTab {
  input: EditorInput;
  title: string;
  icon: string;
  /** Activation order this session (higher is more recent); 0 if never active. */
  lastActive: number;
  /** Pinned in some pane. */
  pinned?: boolean;
}

/** MIME of a dragged editor tab: the payload is `{ paneId, tabId }` as JSON. */
export const EDITOR_TAB_MIME = "application/x-openidea-editor-tab";

export interface EditorService {
  openFile(path: string, options?: OpenOptions): Promise<void>;
  openInput(input: EditorInput, options?: OpenOptions): Promise<void>;
  /**
   * Shows `input` in a lightweight window of this project instead (its kind must be registered
   * there, see `editorWindowBoot`); resolves to the window's label once it is shown.
   */
  openInWindow?(input: EditorInput): Promise<string>;
  /** File › New File: an editable untitled buffer; Save asks for a path. */
  openUntitled?(options?: OpenOptions): Promise<void>;
  /** Path of the focused text editor, if any. */
  activePath(): string | null;
  /** Most recently active text tab in this window, while still open. */
  lastTextEditor?(): { path: string; state: EditorState } | null;
  /** Doc id + cursor of the focused text editor. */
  activeCursor(): { doc: number; path: string; line: number; col: number; offset: number } | null;
  /** Save all dirty documents; rejects with the failures once every save was tried. */
  saveAll(opts?: { skipUntitled?: boolean; written?: Set<string> }): Promise<void>;
  /** The encoding of an open document (as its status bar shows it); undefined when `path` is not open. */
  openEncoding?(path: string): string | undefined;
  /** Copies an open file's current buffer to `target`; null when `path` is not open in an editor. */
  copyAs?(path: string, target: string): Promise<boolean | null>;
  /** Doc ids of untitled buffers with unsaved changes (they follow the window, not a project). */
  untitledDirtyDocumentIds?(): number[];
  /** Includes local edits not yet acknowledged by the backend. */
  dirtyDocumentIds?(): number[];
  /** Open custom editor documents (e.g. notebooks) with unsaved changes; free of side effects. */
  dirtyCustomDocumentCount?(): number;
  /** Move keyboard focus to the active editor (used by Escape from tool windows). */
  focus?(): void;
  /** Paths of the documents open in editor tabs (all panes, tab order). */
  openPaths?(): string[];
  /** Observe tab changes, including open or closed background tabs. */
  onOpenTabsChange?(fn: () => void): () => void;
  /** Every open tab, files or not, most recently active first (Switcher). */
  openTabs?(): OpenEditorTab[];
  /** Input of the tab `tabId` in pane `paneId` (dragging tabs between views), null if there is none. */
  tabInput?(paneId: string, tabId: string): EditorInput | null;
  /** Input of the active tab, optionally restricted to the replaceable preview tab. */
  activeInput?(options?: { previewOnly?: boolean }): EditorInput | null;
  /** Restoring a saved active tab isn't a request to bring the editor to the foreground. */
  onActiveInputChange?(
    fn: (input: EditorInput | null, source?: "restore") => void,
    options?: { includeReselect?: boolean },
  ): () => void;
  /**
   * Closes every tab showing `path`. Tabs without a custom document close at
   * once; unsaved custom documents are asked about first. Resolves false when
   * the user kept them (Cancel, a failed save).
   */
  closePath?(path: string): Promise<boolean>;
  /** Closes the tab of the input with this `key` (e.g. a merge editor once applied), like `closePath`. */
  closeInput?(key: string): Promise<boolean>;
  /** Runs `run` without recording its tab switches in Back / Forward (editors reopening after a rename). */
  withoutNavigationHistory?<T>(run: () => Promise<T>): Promise<T>;
  /** Reloads clean open file buffers from disk (e.g. after a server replaces a stub in place). */
  reloadFromDisk?(paths: string[]): Promise<void>;
  /** Reformat Code on the whole open document at `path` (quietly); whether anything changed. */
  reformat?(path: string): Promise<boolean>;
  /** Pause automatic saves while preliminary close prompts take focus. */
  suspendAutoSave?(): () => void;
  /**
   * Window / project close: prepares every open custom editor document for the
   * Save / Don't Save / Cancel decision (see `EditorCloseSession`).
   */
  prepareClose?(): Promise<EditorCloseSession>;
  /** Backend project/window transition failed after authorization: resume its prepared documents. */
  cancelClose?(): void;
  /** Drops this window's saved editor tabs so the next open does not restore them. */
  forgetSavedTabs?(): void;
  /** Writes them again when a close is cancelled after {@link forgetSavedTabs}. */
  keepSavedTabs?(): void;
  /** Flushes the open editor tabs, splits and caret positions to storage immediately. */
  flushSession?(): void;
  /** Edit › Undo / Redo for a focused custom editor that has its own history; false when none takes it. */
  documentHistory?(command: "undo" | "redo"): boolean;
  /** Go to Declaration's chooser ("Choose Declaration of `name`") over `targets`, below `anchor`. */
  chooseDeclaration?(targets: DeclarationChoice[], name: string, anchor: { x: number; y: number }): Promise<void>;
  /** Captures current per-split panel percentages so they can be restored after maximizing an editor pane. */
  snapshotSplitLayouts?(): Record<string, Record<string, number>>;
  /** Whether the active editor pane sits in a split whose sibling panes can still be squeezed smaller. */
  canMaximizeActiveSplit?(): boolean;
  /** Whether the active editor pane is currently maximized inside its splits. */
  isActiveSplitMaximized?(): boolean;
  /** Squeezes sibling editor splits around the active pane to their minimum size. */
  maximizeActiveSplit?(): boolean;
  /** Restores saved editor split layouts, falling back to equal sizes when a split changed. */
  restoreSplitLayouts?(saved?: Record<string, Record<string, number>> | null): boolean;
  /** Releases cached detached views of hidden editor tabs while preserving their state. */
  releaseCaches?(): void;
}

/** A target of {@link EditorService.chooseDeclaration}: an index symbol's place, name and container. */
export interface DeclarationChoice extends Location {
  name: string;
  kind: SymbolKind;
  container: string | null;
}

/** Custom editor documents held still for a window / project close decision. */
export interface EditorCloseSession {
  /** Documents with unsaved changes. */
  dirty: number;
  /** Don't Save: drops their unsaved changes. */
  discard(): Promise<void>;
  /** The close didn't happen (Cancel, a failed save): the documents resume. */
  cancel(): void;
  /** The close goes ahead: they stay held until their tabs close (they resume if the project stays open). */
  commit(): void;
}

/**
 * Handles a pointer drag dropped on the editor area (a tab strip, a pane, or an edge split):
 * features register handlers for their own drag types (e.g. an agent task or a terminal tab
 * dragged from a tool window) without the editor depending on them.
 */
export interface EditorDropHandler {
  accepts(type: string, data?: DragData): boolean;
  /** Whether dropping near an editor pane's edge splits off a new group on that side. */
  allowSplit?: boolean;
  /** Hover feedback: the drag moves over an accepting drop site; show where the drop lands. */
  over?(data: DragData, target: EditorDropTarget): void;
  /** The pointer left the accepting drop site: hide any hover feedback. */
  leave?(): void;
  drop(data: DragData, target?: EditorDropTarget): void;
}

const editorDropHandlers: EditorDropHandler[] = [];

/** Registers a handler for drags dropped on editor content; returns the unregister. */
export function registerEditorDropHandler(handler: EditorDropHandler): () => void {
  editorDropHandlers.push(handler);
  return () => {
    const i = editorDropHandlers.indexOf(handler);
    if (i >= 0) editorDropHandlers.splice(i, 1);
  };
}

/** Whether any registered handler takes this drag. */
export function acceptsEditorDrop(type: string, data?: DragData): boolean {
  return editorDropHandlers.some((h) => h.accepts(type, data));
}

/** Whether the handler taking this drag supports edge-split drop zones. */
export function editorDropAllowsSplit(type: string, data?: DragData): boolean {
  return !!editorDropHandlers.find((h) => h.accepts(type, data))?.allowSplit;
}

/** Tells the handler taking this drag that the pointer hovers its drop site, with the drop's target. */
export function overEditorDrop(data: DragData, target: EditorDropTarget): void {
  editorDropHandlers.find((h) => h.accepts(data.type, data))?.over?.(data, target);
}

/** Tells every handler the pointer left their drop site; hides their hover feedback. */
export function leaveEditorDrop(): void {
  for (const h of editorDropHandlers) h.leave?.();
}

/** Hands a drag dropped on the editor to its registered handler, if any. */
export function dropOnEditor(data: DragData, target?: EditorDropTarget): boolean {
  const handler = editorDropHandlers.find((h) => h.accepts(data.type, data));
  if (!handler) return false;
  handler.drop(data, target);
  return true;
}

// ---------------------------------------------------------------------------
// Occurrence navigators: result views (Find, Usages, Problems, TODO…) let
// Next / Previous Occurrence step through their results from anywhere, the
// editor included. The actions ask the focused, else the last active tool
// window's navigator; the latest registration per tool window wins.

/** 1-based position of the occurrence navigated to, among `total`. */
export interface OccurrenceStep {
  index: number;
  total: number;
}

export interface OccurrenceNavigator {
  /**
   * Selects the next (1) / previous (-1) occurrence and opens it in the editor,
   * focusing the editor only when `focusEditor` (the action ran outside the tool
   * window). `null` when there is none in that direction.
   */
  go(dir: 1 | -1, focusEditor: boolean): OccurrenceStep | null;
}

const occurrenceNavigators = new Map<string, OccurrenceNavigator[]>();

export function registerOccurrenceNavigator(toolWindow: string, nav: OccurrenceNavigator): () => void {
  occurrenceNavigators.set(toolWindow, [...(occurrenceNavigators.get(toolWindow) ?? []), nav]);
  return () => {
    const rest = (occurrenceNavigators.get(toolWindow) ?? []).filter((n) => n !== nav);
    if (rest.length) occurrenceNavigators.set(toolWindow, rest);
    else occurrenceNavigators.delete(toolWindow);
  };
}

export function occurrenceNavigator(toolWindow: string): OccurrenceNavigator | null {
  return occurrenceNavigators.get(toolWindow)?.at(-1) ?? null;
}

// ---------------------------------------------------------------------------
// Edit › Undo / Redo outside text fields and editors

/** Undo / Redo for `focused` in a view with its own history (Project view file operations); true when handled. */
export type UndoHandler = (command: "undo" | "redo", focused: Element) => boolean;

const undoHandlers = new Set<UndoHandler>();

export function registerUndoHandler(handler: UndoHandler): () => void {
  undoHandlers.add(handler);
  return () => void undoHandlers.delete(handler);
}

/** Offers Undo / Redo to the registered views, latest first. */
export function runUndoHandlers(command: "undo" | "redo", focused: Element): boolean {
  return [...undoHandlers].reverse().some((h) => h(command, focused));
}

/** Registers `nav` (the latest render's) for `toolWindow` (none when `null`) while the calling view is mounted. */
export function useOccurrenceNavigator(toolWindow: string | null, nav: OccurrenceNavigator["go"]) {
  const latest = useRef(nav);
  useEffect(() => {
    latest.current = nav;
  });
  useEffect(
    () =>
      toolWindow
        ? registerOccurrenceNavigator(toolWindow, { go: (dir, focus) => latest.current(dir, focus) })
        : undefined,
    [toolWindow],
  );
}

// ---------------------------------------------------------------------------
// Editor notification banners (IDEA's EditorNotificationProvider): a feature
// answers, per file, with a banner shown above its text editor, or null.

export interface EditorBanner {
  text: string;
  level?: "info" | "warning" | "error";
  /** External text and action labels are displayed verbatim with their source. */
  source?: string;
  dismiss?: () => void;
  /** Icon name (`ui/icons`); defaults to the level's icon. */
  icon?: string;
  /** Links on the right ("Install", "Ignore"). */
  actions?: Array<{ id?: string; label: string; icon?: string; tooltip?: string; run: () => void }>;
}

export interface EditorBannerContribution {
  id: string;
  /** Lower first. */
  order?: number;
  /** A React hook (may read stores), called for each open text editor's file and tab. */
  useBanner(path: string, tabId?: string): EditorBanner | null;
}

export const useEditorBanners = create<{ banners: Map<string, EditorBannerContribution> }>(() => ({
  banners: new Map(),
}));

export function registerEditorBanner(banner: EditorBannerContribution): () => void {
  useEditorBanners.setState((s) => ({ banners: new Map(s.banners).set(banner.id, banner) }));
  return () =>
    useEditorBanners.setState((s) => {
      if (s.banners.get(banner.id) !== banner) return s;
      const banners = new Map(s.banners);
      banners.delete(banner.id);
      return { banners };
    });
}

// File templates contributed by plugins, consumed by the templates feature.
export const useContributedFileTemplates = create<{ templates: import("@/platform/fileTemplates").FileTemplate[] }>(
  () => ({ templates: [] }),
);

export function addContributedFileTemplate(t: import("@/platform/fileTemplates").FileTemplate): () => void {
  useContributedFileTemplates.setState((s) => ({ templates: [...s.templates.filter((x) => x.id !== t.id), t] }));
  return () => useContributedFileTemplates.setState((s) => ({ templates: s.templates.filter((x) => x !== t) }));
}

/**
 * Flush contributed document indexes before workspace usages or refactoring. A refactoring
 * refuses (throws) while an index is incomplete; usages go ahead and resolve `false`, so the
 * results can say they may be incomplete.
 */
export type DocumentIndexPurpose = "usages" | "refactor";
type DocumentIndexSync = (path: string, purpose: DocumentIndexPurpose) => Promise<boolean | void>;
const documentIndexSync = new Set<DocumentIndexSync>();
export function registerDocumentIndexSync(sync: DocumentIndexSync): () => void {
  documentIndexSync.add(sync);
  return () => {
    documentIndexSync.delete(sync);
  };
}
export async function synchronizeDocumentIndexes(path: string, purpose: DocumentIndexPurpose): Promise<boolean> {
  const complete = await Promise.all([...documentIndexSync].map((sync) => sync(path, purpose)));
  return complete.every((c) => c !== false);
}

/** Read-only named snippets supplied by plugins. */
export interface ContributedSnippet {
  id: string;
  pluginName: string;
  language: string;
  prefixes: string[];
  body: string;
  description: string;
}
export const useContributedSnippets = create<{ snippets: ContributedSnippet[] }>(() => ({ snippets: [] }));
export function addContributedSnippets(snippets: ContributedSnippet[]): () => void {
  useContributedSnippets.setState((s) => ({ snippets: [...s.snippets, ...snippets] }));
  return () => useContributedSnippets.setState((s) => ({ snippets: s.snippets.filter((x) => !snippets.includes(x)) }));
}
