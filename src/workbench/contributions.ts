/**
 * Workbench extension points. Features contribute UI here instead of the
 * workbench importing features, so feature folders stay independent:
 *
 *   registerToolWindow({ id: "project", title: "Project", icon: "folder",
 *                        anchor: "left", component: ProjectView });
 *
 * The workbench renders whatever is registered; the action
 * `toolwindow.<id>` toggles it (registered automatically).
 */
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from "react";
import { PaneShownProvider, usePaneShown } from "@/ui/paneShown";
import type {
  BuildKind,
  CommitSelection,
  ConsoleLinkRule,
  ConsoleRule,
  DataSource,
  FileMatches,
  Location,
  RequestId,
  SearchQuery,
  RunConfig,
  RunId,
  SymbolKind,
} from "@/bindings";
import { getContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { argKeys, contextFor, getAction, isActionVisible } from "@/platform/actions";
import { notifyEach } from "@/platform/listeners";
import type { JavaBuildFollower } from "@/platform/javaLaunch";
import type { ProjectType } from "@/ui/projectType";
import type { MenuItem } from "@/ui/Menu";
import type { DragData } from "@/ui/pointerDrag";
import type { TreeReorder } from "@/ui/Tree";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

export type ToolWindowAnchor = "left" | "right" | "bottom";

export interface ToolWindowContribution {
  id: string;
  title: string;
  /** The title comes from outside the IDE (a plugin) and is shown as written. */
  verbatim?: boolean;
  /** Icon name from `ui/icons`. */
  icon: string;
  anchor: ToolWindowAnchor;
  /** Order within its stripe group; lower first. */
  order?: number;
  /**
   * Docks in the side's split area (IDEA `secondary` / `isSplit`): Left Bottom,
   * Bottom Right or Right Bottom, so it can show beside the primary window.
   */
  secondary?: boolean;
  component: ComponentType<{ id: string }>;
  /** Extra header controls, right-aligned (shown on hover like IDEA). */
  headerActions?: ComponentType<{ id: string }>;
  /**
   * Content tabs rendered right after the title (Terminal "Local × + ▾",
   * Run sessions…). The header then gets a bottom divider.
   */
  headerContent?: ComponentType<{ id: string }>;
  /** The content tabs name the window themselves (IDEA's Commit | Shelf | Stash): no title. */
  tabsReplaceTitle?: boolean;
  /**
   * Window-specific entries of the header's "⋮" options menu, shown above the
   * generic ones (Move to, Maximize, Hide). Either static items or a React
   * hook returning items (may read stores, e.g. for checked state). When
   * present the header title also gets a "▾" opening just these items.
   */
  headerMenu?: MenuItem[] | ((id: string) => MenuItem[]);
  /** `headerMenu` stays in "⋮" only: the title gets no "▾". */
  plainTitle?: boolean;
  /**
   * The title as a view switcher (IDEA's "Project ▾" panes): a React hook
   * returning the current view's label and the items the title opens instead
   * of `headerMenu`'s.
   */
  titleMenu?: (id: string) => { label: string; items: MenuItem[]; verbatim?: boolean };
  /** Badge (e.g. problem count) shown on the stripe button. */
  useBadge?: () => number | string | null;
  /** Only shown when a project is open (default true). */
  requiresProject?: boolean;
  /**
   * Whether the stripe has a button before the user decides (IDEA): "shown",
   * or "onUse" — listed under the stripe's "…" until first opened (Find, Run…).
   */
  stripe?: "shown" | "onUse";
  /**
   * Whether the open project uses it (a .NET or Android one): when not, it stays out of the
   * stripe's "…" and the phone's More (`toolwindows/availability`); actions still open it.
   */
  appliesToProject?: () => Promise<boolean>;
  /**
   * Its content lasts only while the project is open (run and debug sessions, search results),
   * so it isn't reopened with the project.
   */
  sessionContent?: boolean;
  /** Accepts pointer drags dropped onto this window's stripe button (even while hidden). */
  onStripeDrop?: {
    accepts(type: string, data: DragData): boolean;
    drop(data: DragData): void;
  };
}

export type StatusAlign = "left" | "right";

export interface StatusItemContribution {
  id: string;
  align: StatusAlign;
  /** Higher = further from the centre (closer to the window edge). */
  priority: number;
  component: ComponentType;
  /**
   * Name in the status bar context menu, where the user can hide or show the
   * widget (IDEA's "Status Bar Widgets"). Untitled items are always shown.
   */
  title?: string;
  /** Shown until the user decides otherwise (default true). */
  defaultVisible?: boolean;
  /** Also shown in a LightEdit window (editor tabs only), whose status bar has only such items. */
  lightEdit?: boolean;
}

/** Title bar widget (VCS branch, run configuration, run/debug buttons…). */
export interface TitleItemContribution {
  id: string;
  align: "left" | "right";
  /** Higher = further from the centre (closer to the window edge). */
  priority: number;
  component: ComponentType;
  /** Name in Customize Main Toolbar (defaults to the id). */
  title?: string;
  /** Icon beside the name in Customize Main Toolbar. */
  icon?: string;
}

/** Popups / dialogs rendered above the workbench (Search Everywhere, Settings…). */
export interface OverlayContribution {
  id: string;
  component: ComponentType;
}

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

/**
 * The newer version of each installed language server or debugger that has one, by tool name:
 * published by features/tools, shown where servers are listed (the status bar's Language Servers).
 */
export const useToolUpdates = create<{ latest: Readonly<Record<string, string>> }>(() => ({ latest: {} }));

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

/**
 * A view in the Services tool window (IDEA's Services: Docker, HTTP requests,
 * database consoles…), one header tab each.
 */
export interface ServiceViewContribution {
  id: string;
  title: string;
  icon: string;
  /** Tab order; lower first. */
  order?: number;
  component: ComponentType;
  /** Extra Services header controls while this view is selected. */
  headerActions?: ComponentType;
  /** Listed only once shown with `showServiceView` (a request ran…), like `stripe: "onUse"`. */
  onUse?: boolean;
}

/** A node of the Services tree; `key` is unique across providers (prefix it with the provider id). */
export interface ServiceTreeItem {
  key: string;
  label: string;
  icon: string;
  /** Grey text after the label (status, counts…). */
  detail?: string;
  /** Greyed label (stopped, not running). */
  dim?: boolean;
  /** Expanded the first time the node appears. */
  expanded?: boolean;
  /** Shows an expander before its children are known (the provider's `expand` loads them). */
  expandable?: boolean;
  /** Undefined for leaves. */
  children?: ServiceTreeItem[];
}

/** A toolbar button the Services tree shows for the selected node. */
export interface ServiceItemAction {
  id: string;
  title: string;
  icon: string;
  shortcut?: string;
  tone?: "default" | "danger";
  disabled?: boolean;
  run(): void;
}

/**
 * Top-level nodes of the Services tree (IDEA's ServiceViewContributor): Docker
 * connections, run configurations… Each provider owns its nodes' toolbar,
 * context menu and detail pane, and adds entries to the "Add Service" menu.
 */
export interface ServiceProviderContribution {
  id: string;
  /** Root order; lower first. */
  order?: number;
  /** React hook: this provider's root nodes (none: nothing shown). */
  useRoots(): ServiceTreeItem[];
  /** Keeps the provider's data live while the tree is shown; returns a disposer. */
  watch?(): () => void;
  /** Toolbar buttons for a selected node of this provider. */
  actions?(item: ServiceTreeItem): ServiceItemAction[];
  /** Inline quick-action buttons shown directly on a tree row. */
  rowActions?(item: ServiceTreeItem): ServiceItemAction[];
  menu?(item: ServiceTreeItem): MenuItem[];
  /** The service a node stands for, as other contributors see it (plugins' Services menus); null for groups. */
  context?(item: ServiceTreeItem): ServiceContext | null;
  /** Double click / Enter. */
  activate?(item: ServiceTreeItem): void;
  /** Jump to Source (F4 / ⌘↓); a provider without it activates the node instead. */
  jumpToSource?(item: ServiceTreeItem): void;
  /** A node of this provider became the lead selection. */
  select?(item: ServiceTreeItem): void;
  /** A node of this provider was expanded or collapsed. */
  expand?(item: ServiceTreeItem, expanded: boolean): void;
  /** Right pane for a selected node. */
  detail?: ComponentType<{ item: ServiceTreeItem }>;
  /** Status line above the tree (a long operation in progress…); renders null when idle. */
  banner?: ComponentType;
  /** Entries of the "Add Service" (+, ⌘N) menu. */
  addMenu?(): MenuItem[];
  /** Optional sibling display ordering; does not move services between groups. */
  reorder?: TreeReorder<ServiceTreeItem>;
}

/** A selected Services node as contributors outside its provider see it. */
export interface ServiceContext {
  /** The provider's id: `run`, `docker`. */
  provider: string;
  /** Stable within the provider: a run configuration's id, a container's id. */
  id: string;
  /** `spring-boot`, `application`, … (a run configuration's kind), `docker-container`. */
  kind: string;
  name: string;
  running: boolean;
  /** When a run configuration backs the service. */
  runConfigurationId?: string;
}

/**
 * Entries other features add to the Services tree's context menu and toolbar for the
 * selected services (all of which have a {@link ServiceContext}).
 */
export interface ServiceSelectionContribution {
  id: string;
  menu?(services: ServiceContext[]): MenuItem[];
  actions?(services: ServiceContext[]): ServiceItemAction[];
}

const serviceSelectionItems = new Map<string, ServiceSelectionContribution>();

export function registerServiceSelectionItems(c: ServiceSelectionContribution): () => void {
  serviceSelectionItems.set(c.id, c);
  return () => {
    if (serviceSelectionItems.get(c.id) === c) serviceSelectionItems.delete(c.id);
  };
}

export function serviceSelectionContributions(): ServiceSelectionContribution[] {
  return [...serviceSelectionItems.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export const useServiceProviders = create<{ providers: Map<string, ServiceProviderContribution> }>(() => ({
  providers: new Map(),
}));

export function registerServiceProvider(p: ServiceProviderContribution): () => void {
  useServiceProviders.setState((s) => ({ providers: new Map(s.providers).set(p.id, p) }));
  return () =>
    useServiceProviders.setState((s) => {
      if (s.providers.get(p.id) !== p) return s;
      const providers = new Map(s.providers);
      providers.delete(p.id);
      return { providers };
    });
}

export function serviceProviders(map = useServiceProviders.getState().providers): ServiceProviderContribution[] {
  return [...map.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
}

export interface EditorInput {
  kind: string; // "file" for text documents
  /** Stable key; tabs with equal keys are the same tab. */
  key: string;
  path?: string;
  data?: unknown;
}

export interface WorkbenchBannerContribution {
  id: string;
  component: ComponentType;
}

interface Contributions {
  workbenchBanners: Map<string, WorkbenchBannerContribution>;
  toolWindows: Map<string, ToolWindowContribution>;
  statusItems: Map<string, StatusItemContribution>;
  overlays: Map<string, OverlayContribution>;
  editorKinds: Map<string, EditorKindContribution>;
  titleItems: Map<string, TitleItemContribution>;
  serviceViews: Map<string, ServiceViewContribution>;
}

export const useContributions = create<Contributions>(() => ({
  workbenchBanners: new Map(),
  toolWindows: new Map(),
  statusItems: new Map(),
  overlays: new Map(),
  editorKinds: new Map(),
  titleItems: new Map(),
  serviceViews: new Map(),
}));

function register<K extends keyof Contributions>(
  key: K,
  id: string,
  value: Contributions[K] extends Map<string, infer V> ? V : never,
) {
  useContributions.setState(
    (s) => ({ [key]: new Map(s[key] as Map<string, unknown>).set(id, value) }) as Partial<Contributions>,
  );
  return () =>
    useContributions.setState((s) => {
      const current = s[key] as Map<string, unknown>;
      // A later registration with the same id replaced this one; leave it.
      if (current.get(id) !== value) return s;
      const next = new Map(current);
      next.delete(id);
      return { [key]: next } as Partial<Contributions>;
    });
}

export const registerWorkbenchBanner = (c: WorkbenchBannerContribution) => register("workbenchBanners", c.id, c);
export const registerToolWindow = (c: ToolWindowContribution) => register("toolWindows", c.id, c);
export const registerStatusItem = (c: StatusItemContribution) => register("statusItems", c.id, c);
export const registerOverlay = (c: OverlayContribution) => register("overlays", c.id, c);

type GitLogChecksCell = ComponentType<{ root: string; revision: string }>;
export const useGitLogChecks = create<{ cell: GitLogChecksCell | null }>(() => ({ cell: null }));

export function registerGitLogChecks(cell: GitLogChecksCell): () => void {
  useGitLogChecks.setState({ cell });
  return () => {
    if (useGitLogChecks.getState().cell === cell) useGitLogChecks.setState({ cell: null });
  };
}

export interface WorktreeReview {
  title: string;
  open: () => Promise<void>;
}

export interface WorktreeReviewQuery {
  root: string;
  paths: string[];
  branches: string[];
}

type WorktreeReviewProvider = (query: WorktreeReviewQuery) => Promise<ReadonlyMap<string, WorktreeReview>>;
export const useWorktreeReviewProvider = create<{ lookup: WorktreeReviewProvider | null }>(() => ({ lookup: null }));

export function registerWorktreeReviewProvider(lookup: WorktreeReviewProvider): () => void {
  useWorktreeReviewProvider.setState({ lookup });
  return () => {
    if (useWorktreeReviewProvider.getState().lookup === lookup) useWorktreeReviewProvider.setState({ lookup: null });
  };
}

type LaunchBuildFollowerFactory = (
  request: RequestId,
  title: string,
  report?: (text: string, kind?: "system" | "stderr") => void,
) => JavaBuildFollower;

let launchBuildFollower: LaunchBuildFollowerFactory | null = null;

export function registerLaunchBuildFollower(factory: LaunchBuildFollowerFactory): () => void {
  launchBuildFollower = factory;
  return () => {
    if (launchBuildFollower === factory) launchBuildFollower = null;
  };
}

export function followLaunchBuild(
  request: RequestId,
  title: string,
  report?: (text: string, kind?: "system" | "stderr") => void,
): JavaBuildFollower {
  return (
    launchBuildFollower?.(request, title, report) ?? {
      onEvent() {},
      finish() {},
    }
  );
}

export const EditorShownProvider = PaneShownProvider;
export const ToolWindowShownProvider = PaneShownProvider;
export { usePaneShown };

const EditorTabId = createContext<string | null>(null);
export const EditorTabIdProvider = EditorTabId.Provider;
/** Unique `Tab.id` of the enclosing custom editor tab, or `null` outside an editor pane. */
export const useEditorTabId = () => useContext(EditorTabId);

export const registerEditorKind = (c: EditorKindContribution) => register("editorKinds", c.kind, c);
export const registerTitleItem = (c: TitleItemContribution) => register("titleItems", c.id, c);
export const registerServiceView = (c: ServiceViewContribution) => register("serviceViews", c.id, c);

/** The Services tool window, which hosts the service views. */
export const SERVICES_WINDOW = "services";
export const useActiveServiceView = create<{ active: string | null; used: ReadonlySet<string> }>(() => ({
  active: null,
  used: new Set(),
}));

/** Selects a service view and opens the Services tool window. */
export function showServiceView(id: string, focus = false) {
  useActiveServiceView.setState((s) => ({ active: id, used: s.used.has(id) ? s.used : new Set(s.used).add(id) }));
  toolWindowService().show(SERVICES_WINDOW, focus);
}

// ---------------------------------------------------------------------------
// Workbench slots: single components owned by one feature.

interface WorkbenchSlots {
  /** Renders editor tabs + editors (the editor feature). */
  editorArea?: ComponentType;
  /** Shown instead of the workbench when no project is open (recent projects…). */
  welcome?: ComponentType;
  /** The title bar project widget's popup (open / recent projects). */
  projectPopup?: ComponentType<ProjectPopupProps>;
}

export interface ProjectPopupProps {
  anchor: RefObject<HTMLElement | null>;
  onClose: () => void;
}

export const useWorkbenchSlots = create<WorkbenchSlots>(() => ({}));

function provideSlot<K extends keyof WorkbenchSlots>(slot: K, component: NonNullable<WorkbenchSlots[K]>): () => void {
  useWorkbenchSlots.setState({ [slot]: component });
  return () => {
    if (useWorkbenchSlots.getState()[slot] === component) useWorkbenchSlots.setState({ [slot]: undefined });
  };
}

export const provideEditorArea = (component: ComponentType) => provideSlot("editorArea", component);
export const provideWelcomeView = (component: ComponentType) => provideSlot("welcome", component);
export const provideProjectPopup = (component: ComponentType<ProjectPopupProps>) =>
  provideSlot("projectPopup", component);

// ---------------------------------------------------------------------------
// File editors: `openFile` asks providers whether a path opens in another
// editor kind (images, hex view) before the text editor. A provider may probe
// the file (size, binary content); the first non-null answer wins.

/** Resources acquired while resolving belong to the request until its tab is admitted. */
export interface FileEditorResolutionContext {
  /** Commit is synchronous: no close/project transition may interleave with tab insertion. */
  onAdmission(commit: () => void, rollback: () => Promise<void>): void;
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

/** The non-text editor input for `path`, or null for the text editor. Provider failures fall through. */
export async function resolveFileEditor(path: string): Promise<FileEditorResolution | null> {
  const providers = fileEditorCandidates(path);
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
  /** Yields to any other wrapper matching the file (a plugin's editor for `*.diagram.svg`). */
  fallback?: boolean;
  matches(path: string): boolean;
  matchesVirtual?(uri: string): boolean;
  component: ComponentType<{ path: string; tabId: string; children: ReactNode; actionsInTabs?: boolean }>;
  /** Layout controls in the tab strip; the wrapper supplies a floating fallback when tabs are hidden. */
  tabActions?: ComponentType<{ path: string; tabId: string }>;
  /** Hook: true while the wrapper hides the source editor of `tabId` (a preview-only layout), which drops its code breadcrumbs. */
  useSourceHidden?: (tabId: string) => boolean;
  findBarInSource?: boolean;
}

export const useTextEditorWrappers = create<{ wrappers: Map<string, TextEditorWrapperContribution> }>(() => ({
  wrappers: new Map(),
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

export function textEditorWrapperFor(
  wrappers: ReadonlyMap<string, TextEditorWrapperContribution>,
  path: string,
  virtual = false,
): TextEditorWrapperContribution | undefined {
  let fallback: TextEditorWrapperContribution | undefined;
  for (const w of wrappers.values()) {
    if (!(virtual ? w.matchesVirtual?.(path) : w.matches(path))) continue;
    if (!w.fallback) return w;
    fallback ??= w;
  }
  return fallback;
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
}

export interface OpenOptions {
  /** Select / reveal this range (0-based line, UTF-16 col). */
  selection?: { line: number; col: number; endLine?: number; endCol?: number };
  /** How `selection` is scrolled to: centred (default), or `"visible"` — left where it is when already on screen. */
  scroll?: "center" | "visible";
  /** Preview tab (replaced by the next preview), like IDEA's preview tab. */
  preview?: boolean;
  /** Open to the side (split right). */
  side?: boolean;
  /** Split `pane` (or the active pane) at this edge and open in the new group. */
  edge?: EditorDropEdge;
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
  /** Doc id + cursor of the focused text editor. */
  activeCursor(): { doc: number; path: string; line: number; col: number; offset: number } | null;
  /** Save all dirty documents; rejects with the failures once every save was tried. */
  saveAll(opts?: { skipUntitled?: boolean }): Promise<void>;
  /** Copies an open file's current buffer to `target`; null when `path` is not open in an editor. */
  copyAs?(path: string, target: string): Promise<boolean | null>;
  /** Doc ids of untitled buffers with unsaved changes (they follow the window, not a project). */
  untitledDirtyDocumentIds?(): number[];
  /** Includes local edits not yet acknowledged by the backend. */
  dirtyDocumentIds?(): number[];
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
  /** Calls `fn` whenever the active tab changes; returns the unsubscribe. */
  onActiveInputChange?(fn: (input: EditorInput | null) => void): () => void;
  /**
   * Closes every tab showing `path`. Tabs without a custom document close at
   * once; unsaved custom documents are asked about first. Resolves false when
   * the user kept them (Cancel, a failed save).
   */
  closePath?(path: string): Promise<boolean>;
  /** Closes the tab of the input with this `key` (e.g. a merge editor once applied), like `closePath`. */
  closeInput?(key: string): Promise<boolean>;
  /** Reloads clean open file buffers from disk (e.g. after a server replaces a stub in place). */
  reloadFromDisk?(paths: string[]): Promise<void>;
  /** Reformat Code on the whole open document at `path` (quietly); whether anything changed. */
  reformat?(path: string): Promise<boolean>;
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

export interface ToolWindowService {
  show(id: string, focus?: boolean): void;
  /**
   * `removeFromStripe`: a window whose content is its tabs (Find, Run, Hierarchy…) lost its last
   * one: its stripe button goes too, until new content opens it again (IDEA).
   */
  hide(id: string, options?: { removeFromStripe?: boolean }): void;
  toggle(id: string): void;
  isVisible(id: string): boolean;
}

export interface NotificationService {
  notify(n: {
    level: "info" | "warning" | "error";
    title: string;
    body?: ReactNode;
    actions?: Array<{ label: string; run: () => void }>;
    /** Keep the balloon until dismissed (errors are sticky by default). */
    sticky?: boolean;
    /** Set to false when the notification provides its own dismissal preference. */
    suppressGroupAction?: boolean;
    /** Replaces an earlier notification with the same key. */
    key?: string;
    /** Title, body and action labels come from outside the IDE (a plugin) and are shown as written. */
    verbatim?: boolean;
    /**
     * Notification group (Settings › Notifications): `system` (default), `lsp`,
     * `vcs`, `run`, `tools`, `plugins`, `search`, `terminal`, `updates`.
     */
    group?: string;
    /**
     * The notification answers a command the user just ran (Check for Updates
     * and the install it offers). It pops up even when balloon notifications
     * are turned off or its group's popup type is "No popup": those settings
     * silence what the IDE reports on its own, not the answer to a request.
     */
    userInitiated?: boolean;
    /** Skip the chime even when "Play sound" is on (e.g. native OS sound already played). */
    silent?: boolean;
    /**
     * Set to false to keep it inside the IDE: no OS notification (or the dock badge that comes
     * with one) and no chime while OpenIDEA is in the background. For state the user only needs
     * on return, such as dependencies to install after a branch switch.
     */
    system?: boolean;
  }): void;
  /** Hides the balloon of the notification with `key` (it stays in the log), e.g. once its cause is gone. */
  expire?(key: string): void;
}

/** A terminal widget (xterm) embedded in another view, e.g. a Run console emulating a terminal. */
export interface EmbeddedTerminal {
  write(data: string): void;
  clear(): void;
  focus(): void;
  /** Re-measures the host element (after it was shown or resized). */
  fit(): void;
  dispose(): void;
}

export interface EmbeddedTerminalOptions {
  /** Keystrokes and pastes, as terminal input. */
  onData(data: string): void;
  onResize(cols: number, rows: number): void;
  /** Directory relative file links resolve against. */
  cwd?: string;
  "aria-label"?: string;
}

export type EmbeddedTerminalFactory = (
  host: HTMLElement,
  options: EmbeddedTerminalOptions,
) => Promise<EmbeddedTerminal>;

/**
 * The output of Run sessions, by process: lets the Debug console of a debugger
 * attached to a process the Run feature started (Maven, Gradle, Spring Boot…)
 * show that process's output. Provided by the run feature.
 */
export interface RunOutputService {
  /**
   * Calls `listener` with the output so far, then with each new chunk, until the
   * returned function is called. A process no Run session owns gets nothing.
   */
  subscribe(process: RunId, listener: (kind: "stdout" | "stderr" | "system", text: string) => void): () => void;
}

export interface RunConfigurationCheckResult {
  name: string;
  status: "notStarted" | "stopped" | "finished";
  exitCode?: number | null;
  failedTests?: number;
  review?: () => void;
}

export interface RunConfigurationCheckService {
  configurations(): readonly RunConfig[];
  subscribe(listener: () => void): () => void;
  run(id: string, signal: AbortSignal): Promise<RunConfigurationCheckResult[]>;
}

const services: {
  editor?: EditorService;
  toolWindows?: ToolWindowService;
  notifications?: NotificationService;
  embeddedTerminal?: EmbeddedTerminalFactory;
  runOutput?: RunOutputService;
  runConfigurationChecks?: RunConfigurationCheckService;
  hasRunConfiguration?: (kind: string, directory: string) => boolean;
} = {};

function need<T>(s: T | undefined, name: string): T {
  if (!s) throw new Error(`${name} service not provided yet`);
  return s;
}

export const provideEditorService = (s: EditorService | undefined) => void (services.editor = s);
export const provideToolWindowService = (s: ToolWindowService) => void (services.toolWindows = s);
export const provideNotificationService = (s: NotificationService) => void (services.notifications = s);
export const provideEmbeddedTerminal = (f: EmbeddedTerminalFactory | undefined) => void (services.embeddedTerminal = f);
export const provideRunOutput = (s: RunOutputService | undefined) => void (services.runOutput = s);
export const provideRunConfigurationChecks = (s: RunConfigurationCheckService | undefined) =>
  void (services.runConfigurationChecks = s);
export const runConfigurationChecks = () => services.runConfigurationChecks;
export const provideRunConfigurationLookup = (lookup: typeof services.hasRunConfiguration) =>
  void (services.hasRunConfiguration = lookup);
export const hasRunConfiguration = (kind: string, directory: string): boolean =>
  services.hasRunConfiguration?.(kind, directory) ?? false;

export const editorService = (): EditorService => need(services.editor, "editor");
export const toolWindowService = (): ToolWindowService => need(services.toolWindows, "toolWindows");
export const notifications = (): NotificationService =>
  services.notifications ?? { notify: (n) => console.info(`[${n.level}] ${n.title}`) };
/** The editor service if one has been provided (for optional integrations). */
export const maybeEditorService = (): EditorService | undefined => services.editor;
/** Creates terminal widgets; provided by the terminal feature. */
export const embeddedTerminal = (): EmbeddedTerminalFactory | undefined => services.embeddedTerminal;
/** The Project view's context menu for a file or folder at `at`; provided by the project view. */
export type ProjectItemMenu = (path: string, dir: boolean, at: { x: number; y: number }) => Promise<MenuItem[]>;
let projectItemMenuImpl: ProjectItemMenu | undefined;
export const provideProjectItemMenu = (f: ProjectItemMenu | undefined) => void (projectItemMenuImpl = f);
/** The navigation bar's right-click: the same menu as the item in the Project view. */
export const projectItemMenu = (): ProjectItemMenu | undefined => projectItemMenuImpl;
/** Run output by process; provided by the run feature. */
export const runOutput = (): RunOutputService | undefined => services.runOutput;

/**
 * The commit being prepared (the Commit tool window or dialog), for plugins:
 * provided by the vcs feature.
 */
export interface CommitService {
  /**
   * What Commit would commit now, per repository (unsaved editors saved first, as
   * Commit does); `null` without a repository.
   */
  selection(): Promise<CommitSelection | null>;
  /**
   * The included changes as a unified diff against HEAD (unsaved editors saved first);
   * `null` without a repository.
   */
  changes(): Promise<CommitChanges | null>;
  /** The draft's current revision: bumped whenever the message, Amend or the inclusion changes. */
  revision(): number;
  /** Replaces the message if the draft is still at `revision`; false when it changed. */
  setMessage(revision: number, message: string): boolean;
}

export interface CommitChanges {
  /** The draft's revision the diff was read at, for `CommitService.setMessage`. */
  revision: number;
  /** Repositories the commit goes to. */
  roots: string[];
  /** Untracked files included; empty when nothing is included. */
  patch: string;
}

/** Opening database views, provided by the Database feature (plugins' `database.open-*`). */
export interface DatabaseService {
  parseJetBrainsDataSources(
    xml: string | undefined,
    localXml?: string,
    home?: string,
  ): { sources: DataSource[]; skipped: number };
  openConsole(sourceId: string, schema?: string): Promise<void>;
  /** The console with `sql` filled in, not run. */
  openConsoleWith(sourceId: string, sql: string, schema?: string): Promise<void>;
  openTableData(sourceId: string, schema: string, table: string, catalog?: string): void;
}

let databaseServiceImpl: DatabaseService | undefined;
export const provideDatabaseService = (s: DatabaseService | undefined) => void (databaseServiceImpl = s);
export const maybeDatabaseService = (): DatabaseService | undefined => databaseServiceImpl;

/** Opening an agent task, provided by the Agents feature (plugins' `agents.start-task`). */
export interface AgentsService {
  /** The existing task's session with `prompt` in its message field, focused, not sent. */
  openTaskWithPrompt(taskId: string, prompt: string): void;
}

let agentsServiceImpl: AgentsService | undefined;
export const provideAgentsService = (s: AgentsService | undefined) => void (agentsServiceImpl = s);
export const maybeAgentsService = (): AgentsService | undefined => agentsServiceImpl;

export interface ServicesActionOptions {
  /** When true, returns false if no matching action is enabled (allowing global fallbacks). */
  onlyEnabled?: boolean;
}

/** Runs toolbar/context actions on the current Services tree selection, provided by the services feature. */
export interface ServicesActionService {
  trigger(ids: readonly string[], options?: ServicesActionOptions): boolean;
}

let servicesActionServiceImpl: ServicesActionService | undefined;
export const provideServicesActionService = (s: ServicesActionService | undefined) =>
  void (servicesActionServiceImpl = s);
export const maybeServicesActionService = (): ServicesActionService | undefined => servicesActionServiceImpl;

let commitServiceImpl: CommitService | undefined;
export const provideCommitService = (s: CommitService | undefined) => void (commitServiceImpl = s);
export const maybeCommitService = (): CommitService | undefined => commitServiceImpl;

/**
 * Context a feature offers the agent composer's `@` menu (`@problems`, `@terminal`): what
 * choosing it inserts, a ``` block (`info` names its kind: `problems`, `terminal <title>`)
 * or references to files.
 */
export type AgentContext = { kind: "block"; info: string; text: string } | { kind: "files"; paths: string[] };

export interface AgentContextSource {
  /** Typed after `@`. */
  id: string;
  /** English: shown through the text catalog. */
  title: string;
  description: string;
  icon: string;
  /** What to insert now; null when there is nothing (no problems, no terminal). */
  resolve(): Promise<AgentContext | null>;
}

const agentContextSources = new Map<string, AgentContextSource>();

export function registerAgentContextSource(source: AgentContextSource): () => void {
  agentContextSources.set(source.id, source);
  return () => {
    if (agentContextSources.get(source.id) === source) agentContextSources.delete(source.id);
  };
}

export const getAgentContextSources = (): AgentContextSource[] => [...agentContextSources.values()];

/** A before-commit check contributed by an extension (a plugin's `commitChecks`). */
export interface ContributedCommitCheck {
  /** Stable key (`<plugin id>/<check id>`), stored when the check is turned off. */
  key: string;
  title: string;
}

/** A problem a contributed check reported (or why the check could not run). */
export interface ContributedCommitProblem {
  title: string;
  message: string;
  path?: string;
  /** 0-based. */
  line?: number;
}

export interface CommitCheckProvider {
  checks(): ContributedCommitCheck[];
  /** Runs the checks `keys` on what `selection` commits. */
  run(selection: CommitSelection, keys: string[]): Promise<ContributedCommitProblem[]>;
}

export const useCommitCheckProviders = create<{ providers: CommitCheckProvider[] }>(() => ({ providers: [] }));

/** The non-secret identity of a table or view selected in the Database tool window. */
export interface DatabaseTableContext {
  sourceId: string;
  catalog: string | null;
  schema: string;
  table: string;
  kind: string;
  driver: string;
}

/** Contributed entries of a table's context menu in the Database tool window (plugins'). */
export type DatabaseTableMenuProvider = (tables: readonly DatabaseTableContext[]) => MenuItem[];

const databaseTableMenuProviders = new Set<DatabaseTableMenuProvider>();

export function registerDatabaseTableMenuProvider(provider: DatabaseTableMenuProvider): () => void {
  databaseTableMenuProviders.add(provider);
  return () => void databaseTableMenuProviders.delete(provider);
}

/** The contributed entries for the selected `tables`, in registration order. */
export function databaseTableMenuItems(tables: readonly DatabaseTableContext[]): MenuItem[] {
  return [...databaseTableMenuProviders].flatMap((provider) => provider(tables));
}

/** The non-secret identity of a data source selected in the Database tool window (API 1.21). */
export interface DatabaseSourceContext {
  sourceId: string;
  name: string;
  driver: string;
  readOnly: boolean;
}

export type DatabaseSourceMenuProvider = (sources: readonly DatabaseSourceContext[]) => MenuItem[];
const databaseSourceMenuProviders = new Set<DatabaseSourceMenuProvider>();

export function registerDatabaseSourceMenuProvider(provider: DatabaseSourceMenuProvider): () => void {
  databaseSourceMenuProviders.add(provider);
  return () => void databaseSourceMenuProviders.delete(provider);
}

export function databaseSourceMenuItems(sources: readonly DatabaseSourceContext[]): MenuItem[] {
  return [...databaseSourceMenuProviders].flatMap((provider) => provider(sources));
}

/** The non-secret identity of a database or schema node selected in the Database tool window (API 1.21). */
export interface DatabaseSchemaContext {
  sourceId: string;
  catalog: string | null;
  schema: string;
  kind: "database" | "schema";
  driver: string;
}

export type DatabaseSchemaMenuProvider = (schemas: readonly DatabaseSchemaContext[]) => MenuItem[];
const databaseSchemaMenuProviders = new Set<DatabaseSchemaMenuProvider>();

export function registerDatabaseSchemaMenuProvider(provider: DatabaseSchemaMenuProvider): () => void {
  databaseSchemaMenuProviders.add(provider);
  return () => void databaseSchemaMenuProviders.delete(provider);
}

export function databaseSchemaMenuItems(schemas: readonly DatabaseSchemaContext[]): MenuItem[] {
  return [...databaseSchemaMenuProviders].flatMap((provider) => provider(schemas));
}

/** The non-secret identity of a column node selected in the Database tool window (API 1.21). */
export interface DatabaseColumnContext {
  sourceId: string;
  catalog: string | null;
  schema: string;
  table: string;
  column: string;
  typeName: string;
  nullable: boolean;
  primaryKey: boolean;
  foreignKey: boolean;
  driver: string;
}

export type DatabaseColumnMenuProvider = (columns: readonly DatabaseColumnContext[]) => MenuItem[];
const databaseColumnMenuProviders = new Set<DatabaseColumnMenuProvider>();

export function registerDatabaseColumnMenuProvider(provider: DatabaseColumnMenuProvider): () => void {
  databaseColumnMenuProviders.add(provider);
  return () => void databaseColumnMenuProviders.delete(provider);
}

export function databaseColumnMenuItems(columns: readonly DatabaseColumnContext[]): MenuItem[] {
  return [...databaseColumnMenuProviders].flatMap((provider) => provider(columns));
}

export function registerCommitCheckProvider(p: CommitCheckProvider): () => void {
  useCommitCheckProviders.setState((s) => ({ providers: [...s.providers, p] }));
  return () => useCommitCheckProviders.setState((s) => ({ providers: s.providers.filter((x) => x !== p) }));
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

/** Hands a drag dropped on the editor to its registered handler, if any. */
export function dropOnEditor(data: DragData, target?: EditorDropTarget): boolean {
  const handler = editorDropHandlers.find((h) => h.accepts(data.type, data));
  if (!handler) return false;
  handler.drop(data, target);
  return true;
}

/** Editor-backed results, recomputed on rerun without reading files from disk. */
export interface FindResultsSource {
  title: string;
  query: SearchQuery;
  read(): FileMatches;
}

let findResultsOpener: ((source: FindResultsSource) => void) | undefined;

export function provideFindResults(opener: (source: FindResultsSource) => void): () => void {
  findResultsOpener = opener;
  return () => {
    if (findResultsOpener === opener) findResultsOpener = undefined;
  };
}

export function showFindResults(source: FindResultsSource) {
  findResultsOpener?.(source);
}

// ---------------------------------------------------------------------------
// Console highlight rules: plugins supply them, the Run and Debug consoles apply
// them to process output (`ui/consoleRules`).

export const useConsoleRules = create<{ providers: ReadonlyMap<string, readonly ConsoleRule[]> }>(() => ({
  providers: new Map(),
}));

/** Replaces the rules of one provider (a plugin id); an empty list removes them. */
export function setConsoleRules(provider: string, rules: readonly ConsoleRule[]) {
  useConsoleRules.setState((s) => {
    const providers = new Map(s.providers);
    if (rules.length) providers.set(provider, rules);
    else if (!providers.delete(provider)) return s;
    return { providers };
  });
}

export const useConsoleLinks = create<{ providers: ReadonlyMap<string, readonly ConsoleLinkRule[]> }>(() => ({
  providers: new Map(),
}));

/** Replaces the clickable link rules of one provider (a plugin id); an empty list removes them (API 1.21). */
export function setConsoleLinks(provider: string, rules: readonly ConsoleLinkRule[]) {
  useConsoleLinks.setState((s) => {
    const providers = new Map(s.providers);
    if (rules.length) providers.set(provider, rules);
    else if (!providers.delete(provider)) return s;
    return { providers };
  });
}

// ---------------------------------------------------------------------------
// File decorations: colour / badge / tooltip for a path, shown by the project
// tree, editor tabs, Search Everywhere, etc. Providers (VCS status, problems)
// push decorations into this store; consumers read with `useFileDecoration`.

export interface DecorationSegment {
  text: string;
  icon?: string;
  strike?: boolean;
  label?: string;
  /** CSS colour of this segment; falls back to the suffix colour. */
  color?: string;
  /** CSS values for the segment's font style / effect, e.g. scheme-driven bold or wavy underline. */
  fontWeight?: string;
  fontStyle?: string;
  textDecoration?: string;
}

export interface FileDecoration {
  /** CSS colour, normally a token like `var(--vcs-modified)`. */
  color?: string;
  suffix?: readonly DecorationSegment[];
  suffixColor?: string;
  /** CSS colour tinting the editor tab (a data source's colour on its console). */
  tint?: string;
  /** Display name and icon for a specialized file tab. The path still identifies the document. */
  tabTitle?: string;
  tabIcon?: string;
  /** Display name and icon for a Project view row. The path still identifies the file or folder. */
  label?: string;
  icon?: string;
  /** Short badge text, e.g. a problem count. */
  badge?: string;
  tooltip?: string;
  /** Wavy-underline style emphasis for files with errors (IDEA red underline). */
  error?: boolean;
  /** Dim the entry (ignored/excluded). */
  faded?: boolean;
  /** Also decorate ancestor folders (VCS changes, errors). */
  propagate?: boolean;
  /** The path is a folder whose whole content shares this decoration (untracked / ignored folder). */
  subtree?: boolean;
}

interface FileDecorationsState {
  /** provider id → (path → decoration). Later providers win per field. */
  providers: Map<string, Map<string, FileDecoration>>;
  /** Folder paths that contain decorated descendants, per provider. */
  folders: Map<string, Map<string, FileDecoration>>;
  /** `subtree` decorations per provider: folder → decoration for everything below it. */
  subtrees: Map<string, Map<string, FileDecoration>>;
}

export const useFileDecorations = create<FileDecorationsState>(() => ({
  providers: new Map(),
  folders: new Map(),
  subtrees: new Map(),
}));

const providerOrder = ["vcs", "problems"];

/** Replaces all decorations of one provider. */
export function setFileDecorations(provider: string, decorations: Map<string, FileDecoration>) {
  const folders = new Map<string, FileDecoration>();
  const subtrees = new Map<string, FileDecoration>();
  for (const [path, d] of decorations) {
    if (d.subtree) subtrees.set(path, { color: d.color, tooltip: d.tooltip, faded: d.faded, error: d.error });
    if (!d.propagate) continue;
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
      const dir = path.slice(0, i);
      const prev = folders.get(dir);
      folders.set(dir, { color: prev?.color ?? d.color, error: prev?.error || d.error });
    }
  }
  useFileDecorations.setState((s) => ({
    providers: new Map(s.providers).set(provider, decorations),
    folders: new Map(s.folders).set(provider, folders),
    subtrees: new Map(s.subtrees).set(provider, subtrees),
  }));
}

/** Nearest `subtree` decoration of an ancestor folder of `path`. */
function inherited(path: string, subtrees: Map<string, FileDecoration> | undefined): FileDecoration | undefined {
  if (!subtrees?.size) return undefined;
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const d = subtrees.get(path.slice(0, i));
    if (d) return d;
  }
  return undefined;
}

function merged(path: string, s: FileDecorationsState): FileDecoration | undefined {
  let out: FileDecoration | undefined;
  const ids = [...s.providers.keys()].sort((a, b) => providerOrder.indexOf(a) - providerOrder.indexOf(b));
  for (const id of ids) {
    const d = s.providers.get(id)?.get(path) ?? s.folders.get(id)?.get(path) ?? inherited(path, s.subtrees.get(id));
    if (d) out = { ...out, ...d };
  }
  return out;
}

export function getFileDecoration(path: string): FileDecoration | undefined {
  return merged(path, useFileDecorations.getState());
}

const NONE: FileDecoration = {};

/** Reactive decoration for `path` (empty object when undecorated). */
export function useFileDecoration(path: string): FileDecoration {
  return useFileDecorations(useShallow((s) => merged(path, s) ?? NONE));
}

// ---------------------------------------------------------------------------
// Settings pages, shown in the Settings dialog (⌘,) tree. Features contribute
// their own pages (e.g. Languages & Servers, Plugins); the settings feature
// renders the tree, search and the page host.

export interface SettingsPageContribution {
  /** Dotted path defines nesting, e.g. `languages.servers`. */
  id: string;
  title: string;
  /** Parent group title for top-level grouping, e.g. "Editor", "Tools". */
  group?: string;
  order?: number;
  /** Extra words matched by the settings search. */
  keywords?: string[];
  /** Omitted: the page lists links to its sub-pages. */
  component?: ComponentType;
  /** The page edits settings that a project can override (Global / This project switch). */
  projectScope?: boolean;
  /** The page fills the area under the header edge to edge, without the usual padding. */
  bleed?: boolean;
  /** The scope the switch starts on (default: global). */
  defaultScope?: "global" | "project";
}

/**
 * What a settings page edits through: values of the page's scope with the
 * edits not applied yet. Edits are written on Apply / OK and dropped on Cancel.
 */
export interface SettingsForm {
  /** Applies pending edits; false prevents an action from running after a failed save. */
  apply(): Promise<boolean>;
  scope: "global" | "project";
  /** Value of a dotted key (map entries too, e.g. `languageServers.ruff.args`). */
  useValue(key: string): unknown;
  /** Stages a value; `null` removes the key on Apply. */
  set(key: string, value: unknown): void;
  /** Stages a literal map entry with independent page/Reset ownership. */
  setMapEntry(key: string, path: string[], value: unknown): void;
  /** Values stored outside settings JSON; the writer runs on Apply / OK and returns the saved value. */
  useExternal<T>(
    key: string,
    base: T,
    apply: (value: T) => Promise<T>,
  ): {
    value: T;
    current: T;
    set(value: T): void;
    saving: boolean;
  };
}

/** What the settings page being shown was opened to select (`page#focus`), and how it takes it. */
export interface SettingsPageFocus {
  focus: string | null;
  /** Clears `focus`, so showing the page again does not select it again. */
  consume(): void;
}

export const SettingsPageFocusContext = createContext<SettingsPageFocus>({ focus: null, consume: () => {} });

/** The `page#focus` target of the settings page being shown (provided by the Settings dialog). */
export function useSettingsPageFocus(): SettingsPageFocus {
  return useContext(SettingsPageFocusContext);
}

/** Where a settings page may portal controls into the page header, beside its title. */
export const SettingsHeaderSlotContext = createContext<HTMLElement | null>(null);

/** The header slot of the settings page being shown; null outside the Settings dialog. */
export function useSettingsHeaderSlot(): HTMLElement | null {
  return useContext(SettingsHeaderSlotContext);
}

export const SettingsFormContext = createContext<SettingsForm | null>(null);

/** The form of the settings page being shown (provided by the Settings dialog). */
export function useSettingsForm(): SettingsForm {
  const form = useContext(SettingsFormContext);
  if (!form) throw new Error("useSettingsForm outside a settings page");
  return form;
}

export const useSettingsPages = create<{ pages: Map<string, SettingsPageContribution> }>(() => ({ pages: new Map() }));

export function registerSettingsPage(page: SettingsPageContribution): () => void {
  useSettingsPages.setState((s) => ({ pages: new Map(s.pages).set(page.id, page) }));
  return () =>
    useSettingsPages.setState((s) => {
      if (s.pages.get(page.id) !== page) return s;
      const pages = new Map(s.pages);
      pages.delete(page.id);
      return { pages };
    });
}

/** Registers a batch of settings pages in one store update; returns a batched disposer. */
export function registerSettingsPages(list: SettingsPageContribution[]): () => void {
  if (!list.length) return () => {};
  const owned = new Map<string, SettingsPageContribution>();
  for (const page of list) owned.set(page.id, page);
  useSettingsPages.setState((s) => {
    const pages = new Map(s.pages);
    for (const [id, page] of owned) pages.set(id, page);
    return { pages };
  });
  return () =>
    useSettingsPages.setState((s) => {
      let next: Map<string, SettingsPageContribution> | null = null;
      for (const [id, page] of owned) {
        if (s.pages.get(id) !== page) continue;
        next ??= new Map(s.pages);
        next.delete(id);
      }
      return next ? { pages: next } : s;
    });
}

/** A searchable settings entry: a page, or an option label on it (Search Everywhere's "Settings: …" items). */
export interface SettingsSearchEntry {
  pageId: string;
  /** Page title or option label. */
  title: string;
  /** Breadcrumb of the page ("Editor", "General"). */
  path: string[];
  /** Extra words that match this entry (page keywords). */
  keywords?: string[];
}

let settingsSearchIndex: (() => Promise<SettingsSearchEntry[]>) | null = null;

/** The settings feature provides its search index (pages load lazily, so it is async). */
export function provideSettingsSearchIndex(index: () => Promise<SettingsSearchEntry[]>): () => void {
  settingsSearchIndex = index;
  return () => {
    if (settingsSearchIndex === index) settingsSearchIndex = null;
  };
}

export function searchableSettings(): Promise<SettingsSearchEntry[]> {
  return settingsSearchIndex ? settingsSearchIndex() : Promise.resolve([]);
}

// ---------------------------------------------------------------------------
// Project view roots shown below the project ("External Libraries", "Scratches").

export interface ProjectViewRootEntry {
  /** Key of a child entry whose label is not unique among its siblings. */
  id?: string;
  label: string;
  /** Icon name from `ui/icons`. */
  icon: string;
  /** Folder whose contents the node lists (outside the project, or a `beforeProject` project folder); omitted for a group of `children`. */
  path?: string;
  /** `path` is a file: shown as a leaf (a solution item under a solution folder), not a folder listing. */
  file?: boolean;
  /** Child nodes of a group node (one per SDK, then its library folders), or leading virtual nodes of a folder entry (a project's Dependencies). */
  children?: readonly ProjectViewRootEntry[];
  /** Direct child names omitted from this folder's listing (case-insensitive, e.g. `bin` and `obj`). */
  excludeNames?: readonly string[];
  /** Grey text after the label ("library root"). */
  detail?: string;
  /** Untranslated text after `detail` (the parent folder of a same-named library root). */
  note?: string;
  /** A virtual row with no file or folder behind it (a package of a project's Dependencies). */
  leaf?: boolean;
  /** File whose Project view context-menu groups the node shows (a solution's `.sln`, or a project folder's `.csproj`). */
  menuPath?: string;
  /** Library sources: shown read-only (no new / rename / move / delete). */
  readOnly?: boolean;
}

export interface ProjectViewRootContribution extends ProjectViewRootEntry {
  id: string;
  /** Lower first. */
  order?: number;
  /** Which project view mode lists it besides "Project" ("Scratches and Consoles"). */
  scope?: "scratches";
  /** Listed above the project folder (IDEA's module group of the build). */
  beforeProject?: boolean;
}

export const useProjectViewRoots = create<{ roots: Map<string, ProjectViewRootContribution> }>(() => ({
  roots: new Map(),
}));

export function registerProjectViewRoot(root: ProjectViewRootContribution): () => void {
  useProjectViewRoots.setState((s) => ({ roots: new Map(s.roots).set(root.id, root) }));
  return () =>
    useProjectViewRoots.setState((s) => {
      if (s.roots.get(root.id) !== root) return s;
      const roots = new Map(s.roots);
      roots.delete(root.id);
      return { roots };
    });
}

/** Registered project view roots in display order. */
export function projectViewRoots(map: ReadonlyMap<string, ProjectViewRootContribution>): ProjectViewRootContribution[] {
  return [...map.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Context menu groups: features add items to the editor, project view and
// editor tab context menus (IDEA's EditorPopupMenu / ProjectViewPopupMenu /
// EditorTabPopupMenu / EditorGutterPopupMenu groups), e.g. "Run 'hi.ts'" from features/run.
// `openIn` is the Open In › submenu those three menus share (Browser › from features/web).
// `stopProcess` is the Stop chooser (as IDEA): one item per running process
// a feature can stop (features/run: run sessions, features/debugger: debug sessions).
// `selectIn` is the Select In chooser (⌥F1): targets for a file besides the project view.
// `new` is the New popup / New › submenu (IDEA's NewGroup): file kinds a feature creates
// in `paths[0]`, the target directory (features/templates: file templates, http-client: HTTP Request).
// `copyPath` is the Copy Path/Reference… chooser: more things to copy for a file (features/vcs: its
// link on the Git remote), each item's `preview` the copied text.

export type ContextMenuId =
  | "editor"
  | "projectView"
  | "editorTab"
  | "changes"
  | "problems"
  | "searchResults"
  | "editorGutter"
  | "openIn"
  | "stopProcess"
  | "selectIn"
  | "new"
  | "copyPath";

/**
 * Entries of open menu slots: the native main menu's (src-tauri/src/menu.rs
 * `Entry::Dynamic`, e.g. `pluginTools` at the end of Tools) and in-app toolbars
 * (`commitMessage`, above the commit message). Each runs `action`.
 */
export interface MenuSlotItem {
  action: string;
  arg?: string | null;
  label: string;
  /** The label comes from outside the IDE (a plugin) and is shown as written. */
  verbatim?: boolean;
  /** Icon name, for toolbar slots. */
  icon?: string;
  /** Shown only while this `when` clause holds (toolbar slots). */
  when?: string | null;
}

export const useMenuSlotItems = create<{ slots: Record<string, MenuSlotItem[]> }>(() => ({ slots: {} }));

export function registerMenuSlotItem(slot: string, item: MenuSlotItem): () => void {
  useMenuSlotItems.setState((s) => ({ slots: { ...s.slots, [slot]: [...(s.slots[slot] ?? []), item] } }));
  return () =>
    useMenuSlotItems.setState((s) => ({
      slots: { ...s.slots, [slot]: (s.slots[slot] ?? []).filter((i) => i !== item) },
    }));
}

export interface ProjectViewMenuContext {
  viewId: string;
  nodes: { id: string; kind: "file" | "directory" | "virtualFolder"; path?: string }[];
}

export interface MenuGroupContext {
  /** Files / directories the menu is for (absolute paths; a virtual URI for virtual documents). */
  paths: string[];
  /** Per path: whether it is a directory (project view). */
  dirs?: boolean[];
  projectView?: ProjectViewMenuContext;
  /** New menu: the detected type of the project owning the target directory. */
  projectType?: ProjectType;
  /** The document text, when the menu is for an open document. */
  text?: string;
  /** Editor menu: 0-based caret line; gutter menu: the clicked line. */
  line?: number;
  /** Copy Path/Reference… in the editor: the selection's last line, when it spans several. */
  endLine?: number;
  /** Zero-based UTF-16 column for problem/search result commands. */
  column?: number;
  /** The tab's input, when the menu is for an editor tab without a path. */
  input?: EditorInput;
}

export interface MenuGroupContribution {
  id: string;
  menus: ContextMenuId[];
  /** Lower first. */
  order?: number;
  /** Accepts project-view selections containing virtual folders without a filesystem target. */
  virtualProjectFolders?: boolean;
  /** Items for this menu (empty for none); called synchronously while the menu is built. */
  items(menu: ContextMenuId, ctx: MenuGroupContext): MenuItem[];
  /** Optional async preparation before the menu opens (e.g. reading the file), bounded by the caller. */
  prepare?(menu: ContextMenuId, ctx: MenuGroupContext): Promise<void>;
}

const menuGroups = new Map<string, MenuGroupContribution>();

export function registerMenuGroup(group: MenuGroupContribution): () => void {
  menuGroups.set(group.id, group);
  return () => {
    if (menuGroups.get(group.id) === group) menuGroups.delete(group.id);
  };
}

function groupsFor(menu: ContextMenuId, ctx: MenuGroupContext): MenuGroupContribution[] {
  const virtualOnly = menu === "projectView" && !ctx.paths.length && !!ctx.projectView?.nodes.length;
  return [...menuGroups.values()]
    .filter((g) => g.menus.includes(menu) && (!virtualOnly || g.virtualProjectFolders))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
}

/** Contributed items for `menu`, each non-empty group followed by a separator. */
export function menuGroupItems(menu: ContextMenuId, ctx: MenuGroupContext): MenuItem[] {
  const out: MenuItem[] = [];
  for (const g of groupsFor(menu, ctx)) {
    let items: MenuItem[] = [];
    try {
      items = g.items(menu, ctx);
    } catch (e) {
      console.error(`menu group ${g.id} failed`, e);
    }
    if (items.length) out.push(...items, { kind: "separator" });
  }
  return out;
}

export interface GitMenuContext {
  /** The file or directory the menu targets (one path, or the selection). */
  paths: string[];
  /** Whether any target is a directory (Git menus of folders scope some actions). */
  dirs?: boolean[];
  /** Show file-revision actions (Compare with Revision…, Show Current Revision): one file only. */
  file?: boolean;
  /** Show Add to .gitignore: the selection excludes the project root (which cannot be ignored). */
  ignore?: boolean;
  editorSelection?: boolean;
}

/**
 * Git › shared by the editor, editor tab and project view menus (IDEA keeps the
 * per-menu groups in sync). Items are plain action rows, so unregistered actions
 * disappear and `vcsAvailable` gates enablement on its own.
 */
/** The label of the shared version control submenu: the system of `paths`' root, else the selected root's. */
export function vcsMenuLabel(paths?: readonly string[]): string {
  return contextFor(paths?.length ? [...paths] : undefined).vcsKind === "subversion" ? "Subversion" : "Git";
}

export function gitMenuItems({ paths, dirs, file, ignore, editorSelection }: GitMenuContext): MenuItem[] {
  const arg = paths.length === 1 ? paths[0]! : paths;
  const some = paths.length > 0;
  const single = paths.length === 1 ? paths[0]! : null;
  // Unregistered actions drop out (the project view's submenu() never shows an empty menu).
  // So do actions the root's version control system does not have (`visibleWhen`).
  // The system of the files the menu is for, not of the selected root (a mixed project).
  const ctx = contextFor(some ? [...paths] : undefined);
  const listed = (id: string): boolean => {
    const a = getAction(id);
    return !!a && isActionVisible(a, ctx);
  };
  const act = (action: string, label?: string): MenuItem | null =>
    listed(action) ? { kind: "action", action, arg, ...(label ? { label } : {}) } : null;
  // Rows without an argument act on a repository: the one of the files, selected first.
  const scope = some ? { context: argKeys([...paths]), before: vcsScope?.(paths) } : {};
  const action = (id: string, label?: string): MenuItem | null =>
    listed(id) ? { kind: "action", action: id, ...(label ? { label } : {}), ...scope } : null;
  const svn = ctx.vcsKind === "subversion";
  const nonNull = (items: (MenuItem | null)[]): MenuItem[] => items.filter((i): i is MenuItem => i !== null);
  const leadPath = paths[0] ?? "";
  const leadName = leadPath.split(/[\\/]/).filter(Boolean).pop() ?? leadPath;
  const leadDot = leadName.lastIndexOf(".");
  const leadExt = leadDot > 0 && leadDot < leadName.length - 1 ? `*${leadName.slice(leadDot)}` : null;
  const ignoreSubmenu = ignore
    ? svn
      ? leadPath
        ? nonNull([
            act("svn.ignoreName", tx`Ignore ${leadName}`),
            ...(leadExt ? [act("svn.ignoreExtension", tx`Ignore ${leadExt}`)] : []),
          ])
        : []
      : nonNull([act("vcs.ignoreShared", ".gitignore"), act("vcs.ignoreLocal", ".git/info/exclude")])
    : [];
  const github = nonNull([
    action("github.pullRequests"),
    action("github.createPullRequest"),
    action("github.checkoutPullRequest"),
    action("github.openInBrowser"),
    // The editor menu shares its selection (no argument); the others, their files.
    editorSelection ? action("github.createGist") : act("github.createGist"),
    action("github.shareProject"),
    action("github.actions.show"),
  ]);
  const items: (MenuItem | null)[] = [
    single && !dirs?.[0] ? act("vcs.commit", "Commit File…") : act("vcs.commit", "Commit…"),
    act("vcs.addToVcs", "Add"),
    // Subversion's Update File / Update Directory, named for the selection as in IDEA.
    act(
      "svn.updateFiles",
      single ? (dirs?.[0] ? "Update Directory" : "Update File") : dirs?.[0] ? "Update Directories" : "Update Files",
    ),
    ...(ignoreSubmenu.length
      ? [{ label: svn ? "Ignore in Subversion (svn:ignore)" : "Add to .gitignore", submenu: ignoreSubmenu } as MenuItem]
      : []),
    { kind: "separator" },
    ...(file ? ([act("vcs.annotate", svn ? "Annotate" : "Annotate with Git Blame")] as (MenuItem | null)[]) : []),
    act("vcs.showDiff", "Show Diff"),
    ...(some ? ([act("vcs.compareWithBranch", "Compare with Branch…")] as (MenuItem | null)[]) : []),
    ...(file ? ([act("vcs.compareWithRevision", "Compare with Revision…")] as (MenuItem | null)[]) : []),
    ...(some ? ([act("vcs.showHistory", "Show History")] as (MenuItem | null)[]) : []),
    ...(file ? ([act("vcs.showCurrentRevision", "Show Current Revision")] as (MenuItem | null)[]) : []),
    ...(editorSelection ? [action("vcs.showHistoryForSelection", "Show History for Selection")] : []),
    act("vcs.rollback", "Rollback…"),
    { kind: "separator" },
    action("vcs.push", "Push…"),
    act("vcs.pull", "Pull…"),
    action("vcs.fetch", "Fetch"),
    { kind: "separator" },
    act("vcs.merge", "Merge…"),
    act("vcs.rebase", "Rebase…"),
    { kind: "separator" },
    action("vcs.branches", "Branches…"),
    action("vcs.newBranch", "New Branch…"),
    action("vcs.newTag", "New Tag…"),
    action("vcs.resetHead", "Reset HEAD…"),
    { kind: "separator" },
    action("vcs.stash", "Stash Changes…"),
    action("vcs.unstash", "Unstash Changes…"),
    { kind: "separator" },
    // What only Subversion has.
    ...(svn
      ? [
          action("svn.merge", "Merge From…"),
          action("svn.updateOptions", "Update Directory…"),
          act("svn.browseRepository", "Browse Repository…"),
          act("svn.export", "Export…"),
          action("svn.switchUrl", "Switch to URL…"),
          action("svn.compareWithBranch", "Compare with Branch…"),
          action("svn.configureBranches", "Configure Branches…"),
          { kind: "separator" } as MenuItem,
          act("svn.lock", "Lock…"),
          act("svn.unlock", "Unlock"),
          act("svn.properties", "Properties…"),
          act("svn.cleanup", "Cleanup"),
          act("svn.relocate", "Relocate…"),
          act("svn.copyUrl", "Copy URL"),
          { kind: "separator" } as MenuItem,
        ]
      : []),
    ...(github.length && !svn ? [{ label: "GitHub", icon: "github", submenu: github } as MenuItem] : []),
    action("vcs.manageRemotes", "Manage Remotes…"),
    action("vcs.clone", "Get from Version Control…"),
  ];
  return items.filter((i): i is MenuItem => i !== null);
}

// Selects the repository of the given files before a repository-wide action runs from their
// menu (a project with several repositories). Provided by features/vcs.
let vcsScope: ((paths: readonly string[]) => (() => Promise<void>) | undefined) | undefined;

export function provideVcsScope(fn: typeof vcsScope): () => void {
  vcsScope = fn;
  return () => {
    if (vcsScope === fn) vcsScope = undefined;
  };
}

// Project view selection, for actions run outside the project view (Find Action,
// main menu) right after it had focus. Provided by features/project-tree.
let projectSelection: (() => string[]) | undefined;

export function provideProjectViewSelection(get: () => string[]): () => void {
  projectSelection = get;
  return () => {
    if (projectSelection === get) projectSelection = undefined;
  };
}

/** Selected project view paths (absolute); empty without a project view. */
export const projectViewSelection = (): string[] => projectSelection?.() ?? [];

// Project view folders whose contents are shown, for plugins that decorate the tree as it
// opens (the `project-tree-expanded` event). Provided by features/project-tree.
let projectExpanded: (() => string[]) | undefined;
const projectExpandedListeners = new Set<(paths: readonly string[]) => void>();

export function provideProjectViewExpanded(get: () => string[]): () => void {
  projectExpanded = get;
  return () => {
    if (projectExpanded === get) projectExpanded = undefined;
  };
}

/** Expanded project view folders (absolute paths); empty without a project view. */
export const projectViewExpanded = (): string[] => projectExpanded?.() ?? [];

/** Called by the project view with the folders it newly expanded. */
export function notifyProjectViewExpanded(paths: readonly string[]): void {
  for (const listener of projectExpandedListeners) listener(paths);
}

export function onProjectViewExpanded(listener: (paths: readonly string[]) => void): () => void {
  projectExpandedListeners.add(listener);
  return () => projectExpandedListeners.delete(listener);
}

// Commit / Local Changes selection while that tool window has focus. Provided by
// features/vcs so Deployment (and similar) shortcuts see multi-file picks there.
let changesSelection: (() => string[]) | undefined;

export function provideChangesViewSelection(get: () => string[]): () => void {
  changesSelection = get;
  return () => {
    if (changesSelection === get) changesSelection = undefined;
  };
}

/** Selected change-tree paths (absolute) while Commit/Local Changes is focused. */
export const changesViewSelection = (): string[] => changesSelection?.() ?? [];

/** The project view node the user last selected; `dir` decides the icon and popup of the last crumb. */
export interface ProjectViewLead {
  path: string;
  dir: boolean;
}

/**
 * The project view's current node, for the navigation bar: IDEA's bar shows the
 * tree while that is the user's context and returns to the editor's file once the
 * editor takes over (focus, tab switch). `null` = the editor is the context.
 */
export const useProjectViewLead = create<{ lead: ProjectViewLead | null }>(() => ({ lead: null }));

/** The Project view lead while the editor does not have focus. */
export function projectViewContextLead(): ProjectViewLead | null {
  return getContext().editorFocus ? null : useProjectViewLead.getState().lead;
}

export function setProjectViewLead(lead: ProjectViewLead | null) {
  const prev = useProjectViewLead.getState().lead;
  if (prev?.path === lead?.path && prev?.dir === lead?.dir) return;
  useProjectViewLead.setState({ lead });
}

/** Hands the context back to the editor. */
export function clearProjectViewLead() {
  if (useProjectViewLead.getState().lead) useProjectViewLead.setState({ lead: null });
}

/** Runs the groups' `prepare` hooks, giving up after `timeoutMs` so the menu never waits long. */
export async function prepareMenuGroups(menu: ContextMenuId, ctx: MenuGroupContext, timeoutMs = 200): Promise<void> {
  const pending = groupsFor(menu, ctx)
    .map((g) => g.prepare?.(menu, ctx).catch(() => undefined))
    .filter((p): p is Promise<void> => !!p);
  if (!pending.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(pending), new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))]);
  clearTimeout(timer);
}

// ---------------------------------------------------------------------------
// Run executors beside Run and Debug (IDEA's "Run with Coverage", "Profile"),
// contributed by features and offered by features/run: the run widget's ⋮
// menu, the gutter ▶ popup and the context menus' "More Run/Debug".

/** What an executor launches for a configuration, and what happens once it exits. */
export interface ExecutorLaunch {
  /** Launched instead of the configuration (the Run tab still shows the configuration). */
  launch: RunConfig;
  /** The process exited (not called when it failed to start). */
  finished(result: { exitCode: number | null; stopped: boolean }): void;
  /**
   * The user stopped the run: called before the stop signal, which waits for it (at most
   * `BEFORE_STOP_TIMEOUT_MS`). A second Stop does not wait.
   */
  beforeStop?(runId: RunId): Promise<void>;
}

export interface RunExecutorContribution {
  /** `coverage`, `profiler`. */
  id: string;
  /** Menu label for a configuration or context, e.g. `Run 'tests' with Coverage`. */
  label(name: string): string;
  icon: string;
  /** Action that runs the selected configuration with this executor (shortcut shown in menus). */
  action: string;
  /** Lower first. */
  order?: number;
  /** Cheap check whether this executor can run `config` (the menu shows it only then). */
  supports(config: RunConfig): boolean;
  /** Plans the launch; null when it can't run (the executor has said why). */
  prepare(config: RunConfig): Promise<ExecutorLaunch | null>;
  /**
   * The launch starts under the debugger (a plugin's "Debug with …"): no Run before-launch
   * pass of its own, and `finished` / `beforeStop` are not called.
   */
  debug?: boolean;
  /** `prepare` handles a configuration on a run target itself (no container check before it). */
  checksTarget?: boolean;
}

export const useRunExecutors = create<{ executors: Map<string, RunExecutorContribution> }>(() => ({
  executors: new Map(),
}));

export function registerRunExecutor(executor: RunExecutorContribution): () => void {
  useRunExecutors.setState((s) => ({ executors: new Map(s.executors).set(executor.id, executor) }));
  return () =>
    useRunExecutors.setState((s) => {
      if (s.executors.get(executor.id) !== executor) return s;
      const executors = new Map(s.executors);
      executors.delete(executor.id);
      return { executors };
    });
}

/** Registered executors, in order. */
export function runExecutors(map = useRunExecutors.getState().executors): RunExecutorContribution[] {
  return [...map.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Run configuration types (IDEA's "Add New Configuration" list), contributed by
// features and edited by features/run. A type is declarative: its form fields
// write `RunConfig.params`, and `commandLine` turns them into what is launched.

export interface RunConfigTypeField {
  /** Key in `RunConfig.params`. */
  key: string;
  label: string;
  /**
   * `arguments` is a compact command-line field with a multiline editor.
   * `checkbox` values are `"true"` or absent. `output` is read-only text computed by
   * `value` (not stored), with a Copy button (e.g. the JDWP agent for the remote JVM).
   */
  control?: "text" | "textarea" | "arguments" | "select" | "checkbox" | "output";
  mono?: boolean;
  /** Visible lines of a `textarea` (default 4). */
  rows?: number;
  placeholder?: string;
  options?: ReadonlyArray<{ value: string; label: string; detail?: string }>;
  /**
   * A `select`'s further options, read when the form shows it and when its value changes
   * (installed JDKs, build modules); `value` is the current one.
   */
  loadOptions?(value: string): Promise<ReadonlyArray<{ value: string; label: string; detail?: string }>>;
  /** Values offered while typing (e.g. the scripts of detected configurations). */
  suggestions?(configs: readonly RunConfig[], params: Readonly<Record<string, string>>): string[];
  required?: boolean;
  visible?(params: Readonly<Record<string, string>>): boolean;
  /**
   * An `output` field's text; for a `select`, the value it shows when that is worked out
   * from other params (with `set` writing them back).
   */
  value?(params: Readonly<Record<string, string>>): string;
  /** The params after choosing `value`, for a field that stands for other params (see `value`). */
  set?(value: string, params: Readonly<Record<string, string>>): Record<string, string>;
  /** Why a non-empty value is invalid, or null. */
  validate?(value: string, params: Readonly<Record<string, string>>): string | null;
  /** Shown under the control. */
  hint?: string;
  /** A text field holding a path: a button next to it picks a file or a directory (absolute path). */
  browse?: "file" | "directory" | ((params: Readonly<Record<string, string>>) => "file" | "directory");
}

export interface RunConfigFormProps {
  config: RunConfig;
  all: readonly RunConfig[];
  errors: Partial<Record<string, string>>;
  template?: boolean;
  onChange: (next: RunConfig) => void;
  onFormErrors?: (errors: Record<string, string>) => void;
}

export interface RunConfigTypeContribution {
  /** Stored as `RunConfig.kind`. */
  id: string;
  label: string;
  icon: string;
  description?: string;
  /** Parent node in "Add New Configuration" (e.g. `Docker`). */
  group?: string;
  /** Params of a new configuration (before templates apply). */
  defaults?: Readonly<Record<string, string>>;
  fields: readonly RunConfigTypeField[];
  /** Custom form component replacing the declarative `fields` (or the entire form when `customFormLayout === "full"`). */
  customForm?: ComponentType<RunConfigFormProps>;
  /** `"embedded"` keeps the Run on / Modify options / common fields; `"full"` replaces everything below Name. */
  customFormLayout?: "embedded" | "full";
  /**
   * What is launched for `params`; null when the type runs no process itself (Compound).
   * `stop`: a shell command line run on Stop before the process is signalled (`docker stop …`).
   * `setEnv`: environment variables the params set (`FLASK_APP`); `null` removes one they set before.
   */
  commandLine(params: Readonly<Record<string, string>>): {
    command: string;
    args: string[];
    cwd?: string | null;
    stop?: string | null;
    setEnv?: Readonly<Record<string, string | null>>;
  } | null;
  /** Params that reproduce a configuration made elsewhere (detection, older files); null when it doesn't fit. */
  paramsFrom?(config: RunConfig): Record<string, string> | null;
  /** The type's fields set the working directory (no separate field). */
  ownsWorkingDirectory?: boolean;
  /** The type's fields set environment variables (no separate field). */
  ownsEnvironment?: boolean;
  /** The type's form replaces the built-in Before launch tasks editor (API 1.21). */
  ownsBeforeLaunch?: boolean;
  /** Custom form may defer computing `command` until launch (`prepareLaunch`). */
  commandOptional?: boolean;
  /** Matches dynamic `kind: "plugin"` configurations owned by this type. */
  matches?(config: RunConfig): boolean;
  /** "Emulate terminal in output console" applies (default true). */
  terminal?: boolean;
  /** Adjusts what is launched right before it starts (e.g. the environment selecting a Docker daemon). */
  prepareLaunch?(
    config: RunConfig,
    options?: { mode?: "run" | "debug"; report?: (text: string, kind?: "system" | "stderr") => void },
  ): Promise<RunConfig>;
  /**
   * Called once the run's process ended with `code`. Docker uses it for what outlives the
   * command line: a detached container keeps running, so its log is shown in the Services
   * tool window instead of the finished Run console.
   */
  exited?(config: RunConfig, code: number | null): void;
  /**
   * Completes a configuration imported from another IDE's files (e.g. a server name resolved
   * to this machine's connection); `unmapped`: what it could not carry over, reported with the
   * import's ignored settings.
   */
  prepareImport?(config: RunConfig): Promise<{ config: RunConfig; unmapped?: string[] }>;
  /**
   * Only Debug applies: the configuration attaches a debugger and launches no process
   * (Remote JVM Debug, Go Remote). `commandLine` returns null.
   */
  debugOnly?: boolean;
  /** `RunConfig.debugAdapter` of a new configuration. */
  debugAdapter?: string;
}

export const PLUGIN_JAVA_DEBUG_PARAM = "__pluginJavaDebug";
export const PLUGIN_LOG_FILES_PARAM = "__pluginLogFiles";
export const PLUGIN_DEBUG_PARAM = "__pluginDebug";

export interface PluginJavaDebug {
  host: string;
  port?: number;
  timeoutMs?: number;
}

export interface PluginLogFile {
  id: string;
  title: string;
  path: string;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

export function parsePluginJavaDebug(config: Pick<RunConfig, "params">): PluginJavaDebug | null {
  const raw = config.params?.[PLUGIN_JAVA_DEBUG_PARAM];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PluginJavaDebug>;
    const host = typeof parsed.host === "string" && parsed.host.trim() ? parsed.host.trim() : "127.0.0.1";
    if (!isLoopbackHost(host)) return null;
    const port =
      typeof parsed.port === "number" && Number.isInteger(parsed.port) && parsed.port >= 1 && parsed.port <= 65535
        ? parsed.port
        : undefined;
    const timeoutMs =
      typeof parsed.timeoutMs === "number" &&
      Number.isInteger(parsed.timeoutMs) &&
      parsed.timeoutMs >= 1000 &&
      parsed.timeoutMs <= 60000
        ? parsed.timeoutMs
        : undefined;
    return { host, port, timeoutMs };
  } catch {
    return null;
  }
}

export function parsePluginLogFiles(config: Pick<RunConfig, "params">): PluginLogFile[] {
  const raw = config.params?.[PLUGIN_LOG_FILES_PARAM];
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: PluginLogFile[] = [];
    for (let i = 0; i < Math.min(parsed.length, 8); i++) {
      const item = parsed[i] as Partial<PluginLogFile> | null;
      if (!item || typeof item.title !== "string" || typeof item.path !== "string") continue;
      if (!item.title.trim() || !item.path.trim()) continue;
      out.push({
        id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `log-${i}`,
        title: item.title,
        path: item.path,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function stripTransientPluginParams(config: RunConfig): RunConfig {
  const p = config.params;
  if (!p || !(PLUGIN_JAVA_DEBUG_PARAM in p || PLUGIN_LOG_FILES_PARAM in p || PLUGIN_DEBUG_PARAM in p)) {
    return config;
  }
  const rest = { ...p };
  delete rest[PLUGIN_JAVA_DEBUG_PARAM];
  delete rest[PLUGIN_LOG_FILES_PARAM];
  delete rest[PLUGIN_DEBUG_PARAM];
  return { ...config, params: rest };
}

export function pluginOwnerFromConfig(config: Pick<RunConfig, "id" | "kind">): string | null {
  if (config.kind.startsWith("plugin:")) {
    const rest = config.kind.slice("plugin:".length);
    const sep = rest.indexOf(":");
    return sep > 0 ? rest.slice(0, sep) : null;
  }
  if (config.kind === "plugin") {
    const rawId = config.id.startsWith("workspace:") ? config.id.split(":").slice(2).join(":") : config.id;
    if (!rawId.startsWith("plugin:")) return null;
    const rest = rawId.slice("plugin:".length);
    const sep = rest.indexOf(":");
    return sep > 0 ? rest.slice(0, sep) : null;
  }
  return null;
}

export const useRunConfigTypes = create<{ types: Map<string, RunConfigTypeContribution> }>(() => ({
  types: new Map(),
}));

export function registerRunConfigType(type: RunConfigTypeContribution): () => void {
  useRunConfigTypes.setState((s) => ({ types: new Map(s.types).set(type.id, type) }));
  return () =>
    useRunConfigTypes.setState((s) => {
      if (s.types.get(type.id) !== type) return s;
      const types = new Map(s.types);
      types.delete(type.id);
      return { types };
    });
}

/** Registered configuration types, by label. */
export function runConfigTypes(map = useRunConfigTypes.getState().types): RunConfigTypeContribution[] {
  return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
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
  level?: "info" | "warning";
  /** Icon name (`ui/icons`); defaults to the level's icon. */
  icon?: string;
  /** Links on the right ("Install", "Ignore"). */
  actions?: Array<{ label: string; run: () => void }>;
}

export interface EditorBannerContribution {
  id: string;
  /** Lower first. */
  order?: number;
  /** A React hook (may read stores), called for each open text editor's file. */
  useBanner(path: string): EditorBanner | null;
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

// ---------------------------------------------------------------------------
// Local changes: the VCS provider publishes its change lists (IDEA's
// ChangeListManager) for features that filter by changed files (TODO › Changes,
// the project view's "All Changed Files"). Unversioned and ignored files belong
// to no list.

export interface LocalChangedFile {
  path: string;
  /** Deleted in the working tree (no longer on disk). */
  deleted?: boolean;
}

export interface LocalChangelist {
  id: string;
  name: string;
  /** New changes go to the active list. */
  active: boolean;
  files: LocalChangedFile[];
}

export const useLocalChanges = create<{ provider: string | null; lists: LocalChangelist[] }>(() => ({
  provider: null,
  lists: [],
}));

/** Replaces the change lists (one VCS provider at a time); the returned function clears them. */
export function setLocalChanges(provider: string, lists: LocalChangelist[]): () => void {
  useLocalChanges.setState({ provider, lists });
  return () => {
    if (useLocalChanges.getState().provider === provider) useLocalChanges.setState({ provider: null, lists: [] });
  };
}

/** Paths of the changed files, of one list (`listId`) or all; `existing` leaves out deleted files. */
export function localChangedPaths(
  lists: readonly LocalChangelist[],
  listId?: string | null,
  existing = false,
): string[] {
  const out: string[] = [];
  for (const l of lists) {
    if (listId && l.id !== listId) continue;
    for (const f of l.files) if (!existing || !f.deleted) out.push(f.path);
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// Run Anything (⌃⌃) providers: features offer entries for the typed text
// (run configurations, `mvn …` / `gradle …` command lines) and may take over
// running a whole command line; anything else runs as a shell command.

export interface RunAnythingItem {
  /** Optional section within the provider; the shared `recent` id merges command histories. */
  group?: { id: string; label: string };
  /** Stable within the provider. */
  key: string;
  label: string;
  detail?: string;
  icon?: string;
  /** Text put in the field when the item is completed with Tab (default: label). */
  completion?: string;
  /** Whether Enter adds the label to command history (default: true; false for actions such as opening a project). */
  addToHistory?: boolean;
  run(): void | Promise<void>;
}

/**
 * Where a terminal command line was typed: its shell's folder, `PATH` and Python environment
 * (`VIRTUAL_ENV` / `CONDA_PREFIX`), as shell integration reports them at each prompt.
 */
export interface TerminalCommandContext {
  /** Absolute. */
  cwd: string;
  env: Readonly<Record<string, string>>;
}

export interface RunAnythingProvider {
  id: string;
  /** Group heading, e.g. "Run Configurations". */
  group: string;
  /** Lower first. */
  order?: number;
  /** Matching entries for the field's text (cheap, synchronous). */
  items(query: string): RunAnythingItem[];
  /**
   * Runs `line` when it belongs to this provider (`mvn clean`); false leaves it to the next one.
   * `terminal` is given for a line typed in the terminal: it runs as the shell would run it there.
   */
  execute?(line: string, terminal?: TerminalCommandContext): boolean | Promise<boolean>;
  /**
   * Whether `execute` runs `line` as a command this provider recognizes (cheap,
   * synchronous): Markdown offers run icons for such lines in code blocks, and the
   * terminal highlights them to run with the IDE. A provider that cannot run a
   * terminal's line from its folder declines it.
   */
  accepts?(line: string, terminal?: TerminalCommandContext): boolean;
  /**
   * For providers whose entries arrive later (a plugin's answer): `listener` is called when
   * `items` would return something new, so the open popup asks again. Returns the unsubscribe.
   */
  subscribe?(listener: () => void): () => void;
}

const runAnythingProviders = new Map<string, RunAnythingProvider>();

export function registerRunAnythingProvider(p: RunAnythingProvider): () => void {
  runAnythingProviders.set(p.id, p);
  return () => {
    if (runAnythingProviders.get(p.id) === p) runAnythingProviders.delete(p.id);
  };
}

/** Registered providers in order. */
export function runAnythingProviderList(): RunAnythingProvider[] {
  return [...runAnythingProviders.values()].sort(
    (a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id),
  );
}

// ---------------------------------------------------------------------------
// Project endpoints supplied by framework features for request-path search.

export interface EndpointEntry {
  /** `GET`, `POST`, … */
  method: string;
  framework?: string;
  handler?: string;
  pluginId?: string;
  /** Class-level and method-level mapping joined; `{var}` kept. */
  url: string;
  controller: string;
  methodName: string;
  path: string;
  rel: string;
  line: number;
  col: number;
}

export interface EndpointProvider {
  id: string;
  endpoints(root: string): Promise<EndpointEntry[]>;
}

const endpointProviders = new Map<string, EndpointProvider>();
const endpointListeners = new Set<() => void>();
export function onEndpointsChanged(listener: () => void): () => void {
  endpointListeners.add(listener);
  return () => {
    endpointListeners.delete(listener);
  };
}
/** Endpoints a provider reports may have changed: `onEndpointsChanged` listeners ask again. */
export function endpointsChanged() {
  notifyEach(endpointListeners, (listener) => listener(), "endpoints changed");
}

export function registerEndpointProvider(p: EndpointProvider): () => void {
  endpointProviders.set(p.id, p);
  endpointsChanged();
  return () => {
    if (endpointProviders.get(p.id) === p) {
      endpointProviders.delete(p.id);
      endpointsChanged();
    }
  };
}

/** Endpoints of every provider, or of those `provider` accepts (by provider id). */
export async function searchEndpoints(
  root: string | null,
  provider: (id: string) => boolean = () => true,
): Promise<EndpointEntry[]> {
  if (!root) return [];
  const results = await Promise.allSettled(
    [...endpointProviders.values()].filter((p) => provider(p.id)).map(async (p) => p.endpoints(root)),
  );
  return results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
}

// ---------------------------------------------------------------------------
// Status bar info text (IDEA's status bar message, e.g. "3 of 12" after Next
// Occurrence). Cleared by the next message or after a while.

export const useStatusInfo = create<{ text: string | null; seq: number }>(() => ({ text: null, seq: 0 }));

let statusInfoTimer: ReturnType<typeof setTimeout> | undefined;

export function showStatusInfo(text: string, ms = 8000) {
  clearTimeout(statusInfoTimer);
  const seq = useStatusInfo.getState().seq + 1;
  useStatusInfo.setState({ text, seq });
  statusInfoTimer = setTimeout(() => {
    if (useStatusInfo.getState().seq === seq) useStatusInfo.setState({ text: null });
  }, ms);
}

/** Live debugger roots exposed to the run toolbar without coupling feature stores. */
export interface DebugRunSession {
  id: number;
  configId: string | null;
  name: string;
  startedAt: number;
  /** Set while the session shuts down after Stop. */
  status?: "starting" | "running" | "paused" | "stopping" | "terminated";
  paused: boolean;
  rerun: (() => void) | null;
  stop: () => void;
  resume: () => void;
}

/** Configured debugger roots retained by the debugger, including finished output. */
export interface DebugServiceSession {
  id: number;
  config: RunConfig;
  startedAt: number;
  status: "starting" | "running" | "paused" | "stopping" | "terminated";
  processId: number | null;
  /** The debuggee's HTTP port announced on its console (not the JDWP attach port), if known. */
  httpPort?: number;
  /** Its servlet context path on that port, when the console reported one. */
  httpPath?: string;
  rerun: (() => void) | null;
  /** Rerun without opening the Debug tool window (the Services panel debugs in place). */
  rerunInPlace?: (() => void) | null;
  stop: (options?: { stopProcess?: boolean }) => Promise<void>;
  show: () => void;
}

export const useDebugRunSessions = create<{
  sessions: DebugRunSession[];
  serviceSessions: DebugServiceSession[];
  Console: ComponentType<{ sessionId: number }> | null;
  /** The whole debugger of a session (Services shows it in place); `console` replaces its Console tab. */
  View: ComponentType<{ sessionId: number; console?: ReactNode }> | null;
}>(() => ({ sessions: [], serviceSessions: [], Console: null, View: null }));

export interface DebugExtraTab {
  id: string;
  label: string;
  render: () => ReactNode;
}

export interface DebugSessionExtension {
  consoleLabel?: string;
  consolePane?: (fallback?: ReactNode) => ReactNode;
  extraTabs: DebugExtraTab[];
}

export type DebugSessionExtensionProvider = (
  config: RunConfig,
  processId: RunId | null,
) => DebugSessionExtension | null;

export const useDebugSessionExtensions = create<{
  providers: ReadonlyMap<string, DebugSessionExtensionProvider>;
}>(() => ({ providers: new Map() }));

export function registerDebugSessionExtension(kind: string, provider: DebugSessionExtensionProvider): () => void {
  useDebugSessionExtensions.setState((s) => {
    const providers = new Map(s.providers);
    providers.set(kind, provider);
    return { providers };
  });
  return () => {
    useDebugSessionExtensions.setState((s) => {
      if (s.providers.get(kind) !== provider) return s;
      const providers = new Map(s.providers);
      providers.delete(kind);
      return { providers };
    });
  };
}

/**
 * The Services tool window's badge: how many of its listed services are running.
 * The run provider (another feature) keeps it current; `null` hides the badge.
 */
export const useServicesRunningCount = create<{ count: number | null }>(() => ({ count: null }));

// ---------------------------------------------------------------------------
// Processes a closing window or project would terminate. Features that own
// child processes (Run/Debug sessions) publish them here, so the close guard can
// ask first (IDEA's "Terminate processes?").

export interface RunningProcess {
  /** Configuration or session name shown in the prompt. */
  name: string;
}

export interface RunningProcessesProvider {
  id: string;
  /** Processes this feature is running in the window right now. */
  running(): RunningProcess[] | Promise<RunningProcess[]>;
  /**
   * Stops them before a close: graceful first (stop command / SIGINT, as IDEA does), the
   * whole set again when `kill` asks for SIGKILL.
   */
  stop?(kill: boolean): Promise<void> | void;
}

const runningProcessesProviders = new Map<string, RunningProcessesProvider>();

export function registerRunningProcessesProvider(p: RunningProcessesProvider): () => void {
  runningProcessesProviders.set(p.id, p);
  return () => {
    if (runningProcessesProviders.get(p.id) === p) runningProcessesProviders.delete(p.id);
  };
}

/** Asks every provider to stop its processes: graceful, or killed when `kill` is set. */
export async function stopRunningProcesses(kill: boolean): Promise<void> {
  await Promise.all([...runningProcessesProviders.values()].map((p) => p.stop?.(kill)));
}

/** Live processes of every provider, one entry per name. */
export async function runningProcesses(): Promise<RunningProcess[]> {
  const all = (await Promise.all([...runningProcessesProviders.values()].map((p) => p.running()))).flat();
  const seen = new Set<string>();
  return all.filter((p) => {
    if (!p.name || seen.has(p.name)) return false;
    seen.add(p.name);
    return true;
  });
}

export interface RunningAgentTask {
  id: string;
  title: string;
}

export interface RunningAgentTasksProvider {
  running(): RunningAgentTask[] | Promise<RunningAgentTask[]>;
  setAutoResumeOnce(ids: string[], enabled: boolean): Promise<void>;
}

let runningAgentTasksProvider: RunningAgentTasksProvider | null = null;

export function registerRunningAgentTasksProvider(p: RunningAgentTasksProvider): () => void {
  runningAgentTasksProvider = p;
  return () => {
    if (runningAgentTasksProvider === p) runningAgentTasksProvider = null;
  };
}

export async function runningAgentTasks(): Promise<RunningAgentTask[]> {
  return (await runningAgentTasksProvider?.running()) ?? [];
}

export async function setAgentAutoResumeOnce(ids: string[], enabled: boolean): Promise<void> {
  await runningAgentTasksProvider?.setAutoResumeOnce(ids, enabled);
}

// ---------------------------------------------------------------------------
// "Get from Version Control" sources besides a plain URL (IDEA: GitHub, GitLab…),
// listed in the Clone Repository dialog's sidebar.

export interface CloneSourceProps {
  /** The repository URL the dialog clones. */
  url: string;
  /** Picks a repository: the dialog clones `url` (and derives its directory from it). */
  onUrl(url: string): void;
  /** Picks a repository and clones it right away (double-click, Enter). */
  onClone(url: string): void;
  disabled: boolean;
}

export interface CloneSourceContribution {
  id: string;
  label: string;
  icon: string;
  /** Lower first; "Repository URL" always comes first. */
  order?: number;
  component: ComponentType<CloneSourceProps>;
}

export const useCloneSources = create<{ sources: ReadonlyMap<string, CloneSourceContribution> }>(() => ({
  sources: new Map(),
}));

export function registerCloneSource(source: CloneSourceContribution): () => void {
  useCloneSources.setState((s) => ({ sources: new Map(s.sources).set(source.id, source) }));
  return () =>
    useCloneSources.setState((s) => {
      if (s.sources.get(source.id) !== source) return s;
      const sources = new Map(s.sources);
      sources.delete(source.id);
      return { sources };
    });
}

/** Registered clone sources in order. */
export function cloneSourceList(sources = useCloneSources.getState().sources): CloneSourceContribution[] {
  return [...sources.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id));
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

export interface FontZoomSurfaceOptions {
  /** When true, `editor.resetFontSize` resets only this surface when focused, and leaves it untouched otherwise. */
  isolated?: boolean;
}

/** Font zoom for non-CodeMirror surfaces, owned and released by their features. */
const fontZoomSurfaces = new Map<Element, { step: (delta: number) => void; isolated: boolean }>();

export function registerFontZoomSurface(
  host: Element,
  step: (delta: number) => void,
  options?: FontZoomSurfaceOptions,
): () => void {
  fontZoomSurfaces.set(host, { step, isolated: !!options?.isolated });
  return () => {
    fontZoomSurfaces.delete(host);
  };
}

export function stepFocusedSurfaceFontZoom(delta: number, options?: { isolatedOnly?: boolean }): boolean {
  const focused = document.activeElement;
  if (!focused) return false;
  for (const [host, entry] of fontZoomSurfaces) {
    if (options?.isolatedOnly && !entry.isolated) continue;
    if (host.contains(focused) || (focused.hasAttribute("data-editor-focus") && focused.contains(host))) {
      entry.step(delta);
      return true;
    }
  }
  return false;
}

export function stepSurfaceFontZoomIn(
  container: Element | null,
  delta: number,
  options?: { isolatedOnly?: boolean },
): boolean {
  if (!container) return false;
  for (const [host, entry] of fontZoomSurfaces) {
    if (options?.isolatedOnly && !entry.isolated) continue;
    if (container.contains(host)) {
      entry.step(delta);
      return true;
    }
  }
  return false;
}

export function resetSurfaceFontZoom(): void {
  for (const entry of fontZoomSurfaces.values()) {
    if (!entry.isolated) entry.step(0);
  }
}

/** Optional plugin test parser; the Run feature keeps the existing test tree. */
type PluginTestParser = (config: string, chunk: string) => Promise<import("@/bindings").PluginTestEvent[] | null>;
let pluginTestParser: PluginTestParser | null = null;
export function providePluginTestParser(parser: PluginTestParser): () => void {
  pluginTestParser = parser;
  return () => {
    if (pluginTestParser === parser) pluginTestParser = null;
  };
}
export function parsePluginTests(config: string, chunk: string) {
  return pluginTestParser?.(config, chunk) ?? Promise.resolve(null);
}

/** Optional selection support owned by the same host as the plugin test parser. */
type PluginTestSelector = (config: string, tests: string[][]) => Promise<string[] | null>;
let pluginTestSelector: PluginTestSelector | null = null;
export function providePluginTestSelector(selector: PluginTestSelector): () => void {
  pluginTestSelector = selector;
  return () => {
    if (pluginTestSelector === selector) pluginTestSelector = null;
  };
}
export function selectPluginTests(config: string, tests: string[][]) {
  return pluginTestSelector?.(config, tests) ?? Promise.resolve(null);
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

// ---------------------------------------------------------------------------
// Search Everywhere categories. Custom categories are opt-in tabs, never All sources.
export type SearchCategoryId = `plugin:${string}:${string}`;
export interface SearchCategory {
  id: SearchCategoryId;
  title: string;
  search(
    request: import("@/bindings").RequestId,
    query: string,
    limit: number,
  ): Promise<import("@/bindings").PluginSearchPage>;
  /** Resolve within this provider, rather than looking up an ambiguous global action id. */
  command(id: string): import("@/platform/actions").Action | undefined;
}
const searchCategoryProviders = new Map<SearchCategoryId, SearchCategory>();
const searchCategoryListeners = new Set<() => void>();
export function searchCategories(): readonly SearchCategory[] {
  return [...searchCategoryProviders.values()];
}
export function onSearchCategoriesChanged(listener: () => void): () => void {
  searchCategoryListeners.add(listener);
  return () => {
    searchCategoryListeners.delete(listener);
  };
}
function searchCategoriesChanged() {
  notifyEach(searchCategoryListeners, (listener) => listener(), "search categories changed");
}
export function registerSearchCategory(category: SearchCategory): () => void {
  searchCategoryProviders.set(category.id, category);
  searchCategoriesChanged();
  return () => {
    if (searchCategoryProviders.get(category.id) !== category) return;
    searchCategoryProviders.delete(category.id);
    searchCategoriesChanged();
  };
}

export interface BuildCompletedEvent {
  kind: "compileFile" | BuildKind;
  file: string | null;
  system: string;
  userInitiated: boolean;
}

const buildCompletedListeners = new Set<(event: BuildCompletedEvent) => void>();

/** Subscribes to successful Build / Rebuild / Recompile completions across workbench features. */
export function onBuildCompleted(listener: (event: BuildCompletedEvent) => void): () => void {
  buildCompletedListeners.add(listener);
  return () => {
    buildCompletedListeners.delete(listener);
  };
}

/** Publishes a successful build completion to listeners (debugger HotSwap, server deployment sync…). */
export function notifyBuildCompleted(event: BuildCompletedEvent): void {
  notifyEach(buildCompletedListeners, (listener) => listener(event), "build completed");
}
