import type { ReactNode } from "react";
import type {
  CommitSelection,
  ConsoleLinkRule,
  ConsoleRule,
  FileMatches,
  RunConfig,
  RunId,
  SearchQuery,
} from "@/bindings";
import { notifyEach } from "@/platform/listeners";
import type { MenuItem } from "@/ui/Menu";
import { create } from "zustand";
import type { EditorService } from "./editor";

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
    /** Optional icon name from `ui/icons` overriding the default level icon (e.g. a plugin's or agent's icon). */
    icon?: string;
    title: string;
    body?: ReactNode;
    actions?: Array<{ label: string; run: () => void }>;
    /** Keep the balloon until dismissed (errors are sticky by default). */
    sticky?: boolean;
    /** Set to false when the notification provides its own dismissal preference. */
    suppressGroupAction?: boolean;
    /** Replaces an earlier notification with the same key. */
    key?: string;
    /** What "Don't Show Again" mutes, when that is neither the key nor the title. */
    muteId?: string;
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
    /** Skip the chime, and the OS notification's sound, even when "Play sound" is on (another sound was played). */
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
  /**
   * Allow clicked web links to be claimed by consented in-IDE URL handlers.
   * Defaults to `false` so sign-in terminals (`CliSignInDialog`) always open links in the browser.
   */
  allowUrlHandlers?: boolean;
  "aria-label"?: string;
}

export type EmbeddedTerminalFactory = (
  host: HTMLElement,
  options: EmbeddedTerminalOptions,
) => Promise<EmbeddedTerminal>;

/** An agent CLI (`claude`, `codex`, …) waiting for input in an open terminal tab. */
export interface TerminalAgentSession {
  /** The terminal session; stays the same while the tab moves. */
  key: string;
  /** The CLI's command name (`claude`). */
  agent: string;
  /** The terminal tab's title. */
  title: string;
  /** The directory the agent works in, on the machine the terminal runs on. */
  cwd: string;
}

/** The agent CLIs in the terminal's tabs. Provided by the terminal feature. */
export interface TerminalAgentService {
  /** Those running now; null (without asking the backend) when no terminal is running. */
  list(): Promise<TerminalAgentSession[]> | null;
  /**
   * Types `text` into the agent's input, without Enter, and focuses its terminal. False, with
   * nothing typed, when that agent no longer runs there. Throws for text with control characters.
   */
  type(session: TerminalAgentSession, text: string): Promise<boolean>;
}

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
  terminalAgents?: TerminalAgentService;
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
export const provideTerminalAgents = (s: TerminalAgentService | undefined) => void (services.terminalAgents = s);
export const terminalAgents = () => services.terminalAgents;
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

/** An independent commit message field can supply its own diff and draft revision. */
export type CommitMessageTarget = Pick<CommitService, "changes" | "revision" | "setMessage">;

export interface CommitChanges {
  /** The draft's revision the diff was read at, for `CommitService.setMessage`. */
  revision: number;
  /** Repositories the commit goes to. */
  roots: string[];
  /** Untracked files included; empty when nothing is included. */
  patch: string;
}

/** Opening database views, provided by the Database feature (plugins' `database.open-*`). */

let commitServiceImpl: CommitService | undefined;
export const provideCommitService = (s: CommitService | undefined) => void (commitServiceImpl = s);
export const maybeCommitService = (): CommitService | undefined => commitServiceImpl;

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
