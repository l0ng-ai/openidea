import type { ComponentType, ReactNode, RefObject } from "react";
import type { MenuItem } from "@/ui/Menu";
import type { DragData } from "@/ui/pointerDrag";
import { create } from "zustand";
import { registryStore } from "@/platform/registryStore";
import type { EditorKindContribution } from "./editor";
import type { ServiceViewContribution } from "./services";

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
  /** Shown only while it returns true (default true); e.g. the Agents window hides in a `.noai` project. */
  visible?: () => boolean;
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
  /** `false`: not in the default toolbar; the Customize Main Toolbar dialog lists it to add. */
  defaultVisible?: boolean;
  /** The action the widget runs: the dialog lists the widget in its place. */
  action?: string;
}

/** Popups / dialogs rendered above the workbench (Search Everywhere, Settings…). */
export interface OverlayContribution {
  id: string;
  component: ComponentType;
}

/**
 * The newer version of each installed language server or debugger that has one, and whether
 * each known tool can be installed automatically, by tool name: published by features/tools,
 * shown where servers are listed (the status bar's Language Servers).
 */
export const useToolUpdates = create<{
  latest: Readonly<Record<string, string>>;
  canInstall: Readonly<Record<string, boolean>>;
}>(() => ({ latest: {}, canInstall: {} }));

export interface ToolInstallProgress {
  /** 0..1, or null while the installer reports no fraction. */
  fraction: number | null;
  /** The installer's last line, e.g. "Downloading marksman-linux-x64". */
  message: string | null;
}

/**
 * Language servers and debuggers being installed, by tool name: published by features/tools,
 * shown where servers are listed, so a row reads "Installing…" instead of "Not installed".
 */
export const useToolInstalls = create<{ installing: Readonly<Record<string, ToolInstallProgress>> }>(() => ({
  installing: {},
}));

export interface WorkbenchBannerContribution {
  id: string;
  component: ComponentType;
}

/**
 * Drawn left of the progress while a project opens (a remote project's cached tree); renders
 * nothing when it has nothing to show for `location`.
 */
export interface OpeningPreviewContribution {
  id: string;
  component: ComponentType<{ location: string }>;
}

interface Contributions {
  workbenchBanners: Map<string, WorkbenchBannerContribution>;
  openingPreviews: Map<string, OpeningPreviewContribution>;
  toolWindows: Map<string, ToolWindowContribution>;
  statusItems: Map<string, StatusItemContribution>;
  overlays: Map<string, OverlayContribution>;
  editorKinds: Map<string, EditorKindContribution>;
  titleItems: Map<string, TitleItemContribution>;
  serviceViews: Map<string, ServiceViewContribution>;
}

export const useContributions = create<Contributions>(
  registryStore<Contributions>(() => ({
    workbenchBanners: new Map(),
    openingPreviews: new Map(),
    toolWindows: new Map(),
    statusItems: new Map(),
    overlays: new Map(),
    editorKinds: new Map(),
    titleItems: new Map(),
    serviceViews: new Map(),
  })),
);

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
export const registerOpeningPreview = (c: OpeningPreviewContribution) => register("openingPreviews", c.id, c);
export const registerToolWindow = (c: ToolWindowContribution) => register("toolWindows", c.id, c);
export const registerStatusItem = (c: StatusItemContribution) => register("statusItems", c.id, c);
export const registerOverlay = (c: OverlayContribution) => register("overlays", c.id, c);

export const registerEditorKind = (c: EditorKindContribution) => register("editorKinds", c.kind, c);
export const registerTitleItem = (c: TitleItemContribution) => register("titleItems", c.id, c);
export const registerServiceView = (c: ServiceViewContribution) => register("serviceViews", c.id, c);

// ---------------------------------------------------------------------------
// Workbench slots: single components owned by one feature.

interface WorkbenchSlots {
  /** Renders editor tabs + editors (the editor feature). */
  editorArea?: ComponentType;
  /** A Markdown editor for a form-owned draft, with the form's actions in its header. */
  markdownDraftEditor?: ComponentType<MarkdownDraftEditorProps>;
  /** Shown instead of the workbench when no project is open (recent projects…). */
  welcome?: ComponentType;
  /** The title bar project widget's popup (open / recent projects). */
  projectPopup?: ComponentType<ProjectPopupProps>;
  /** The title bar project widget's context menu. */
  projectMenu?: (project: { path: string; name: string }) => MenuItem[];
}

export interface MarkdownDraftEditorProps {
  initialValue: string;
  onChange: (text: string) => void;
  ariaLabel: string;
  children: ReactNode;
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
export const provideMarkdownDraftEditor = (component: ComponentType<MarkdownDraftEditorProps>) =>
  provideSlot("markdownDraftEditor", component);
export const provideWelcomeView = (component: ComponentType) => provideSlot("welcome", component);
export const provideProjectPopup = (component: ComponentType<ProjectPopupProps>) =>
  provideSlot("projectPopup", component);
export const provideProjectMenu = (menu: NonNullable<WorkbenchSlots["projectMenu"]>) =>
  provideSlot("projectMenu", menu);

// ---------------------------------------------------------------------------
// Status bar info text (IDEA's status bar message, e.g. "3 of 12" after Next
// Occurrence). Cleared by the next message or after a while.

export const useStatusInfo = create<{ text: string | null; seq: number }>(() => ({ text: null, seq: 0 }));

let statusInfoTimer: ReturnType<typeof setTimeout> | undefined;

function showStatusInfoUntil(text: string, ms: number | null): () => void {
  clearTimeout(statusInfoTimer);
  const seq = useStatusInfo.getState().seq + 1;
  useStatusInfo.setState({ text, seq });
  statusInfoTimer =
    ms === null
      ? undefined
      : setTimeout(() => {
          if (useStatusInfo.getState().seq === seq) useStatusInfo.setState({ text: null });
        }, ms);
  return () => {
    if (useStatusInfo.getState().seq !== seq) return;
    clearTimeout(statusInfoTimer);
    useStatusInfo.setState({ text: null, seq: seq + 1 });
  };
}

export function showStatusInfo(text: string, ms = 8000): void {
  showStatusInfoUntil(text, ms);
}

/** Shows a status message until its dismiss function runs or a newer message replaces it. */
export function holdStatusInfo(text: string): () => void {
  return showStatusInfoUntil(text, null);
}
