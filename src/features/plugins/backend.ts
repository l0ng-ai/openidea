import { useProject } from "@/platform/project";
import { sandboxFrameUrl } from "@/platform/sandboxFrame";
/**
 * Plugin host backend: `plugin_*` IPC + a `plugin_subscribe` event channel in the desktop
 * app; an in-memory simulation (the bundled samples) in plain-browser
 * development and tests.
 */
import { Channel } from "@tauri-apps/api/core";
import type {
  ActiveTheme,
  ReviewRequest,
  ReviewReply,
  RunAnythingItem,
  CapabilityInfo,
  CatalogPlugin,
  ClipboardAnswer,
  CommitAnswer,
  CommandAnswer,
  CommitSelection,
  Consent,
  ConsentedPackage,
  DownloadedPluginUpdate,
  EventKind,
  InstalledIntellijTheme,
  InstallPreview,
  InstallSet,
  IntellijThemeSource,
  MarketPlugin,
  PluginCommitCheckRef,
  PluginCommitCheckResult,
  PluginContextKey,
  PluginEditor,
  PluginEndpoint,
  PluginSearchPage,
  PickerAction,
  PickerPage,
  RequestId,
  PluginEvent,
  PluginInfo,
  PluginOutputLine,
  PluginProgram,
  PluginSecretState,
  PluginsSnapshot,
  PluginStatusItem,
  PluginViewBadge,
  ServiceTab,
  UiContribution,
  UpdateProgress,
  View,
  ViewEvent,
  Viewport,
  WorkbenchEvent,
} from "@/bindings";
import { fromBase64, toBase64 } from "@/platform/base64";
import { choosePath } from "@/platform/choosePath";
import { tx } from "@/platform/i18n";
import { useRemote } from "@/platform/remote";
import { call, commands, IpcError, isCancelled, isTauri, nextRequestId } from "@/platform/ipc";
import type { GitActionContext } from "@/workbench/gitActions";
import type { ProjectViewNativeNode, ProjectViewProjectionNode } from "@/workbench/projectViewPanes";
import { editorContext } from "./editorContext";

export interface PluginsBackend {
  list(): Promise<PluginsSnapshot>;
  setEnabled(id: string, enabled: boolean): Promise<void>;
  /** Sets or clears a per-project enablement override for this window's project. */
  setProjectEnabled(id: string, enabled: boolean | null, onlyThisProject?: boolean): Promise<void>;
  /** Validates a package for the install page; nothing is copied. */
  /** `together`: the folders of the packages installed together with it. */
  previewInstall(path: string, together?: readonly string[]): Promise<InstallPreview>;
  /** Installs all of `packages` in order, or none. */
  installSet(packages: ConsentedPackage[]): Promise<PluginInfo[]>;
  installDir(path: string, consent: Consent): Promise<PluginInfo>;
  /** Confirms a plugin waiting for consent. */
  grant(id: string, consent: Consent): Promise<PluginInfo>;
  chooseProgram(
    pluginId: string,
    capability: string,
    scope: "global" | "project",
    path: string | null,
  ): Promise<PluginInfo>;
  program(pluginId: string, program: string, scope: "global" | "project"): Promise<PluginProgram | null>;
  reapproveProgram(pluginId: string, program: string, scope: "global" | "project", revision: string): Promise<void>;
  pickProgram(): Promise<string | null>;
  setCapability(id: string, capability: string, granted: boolean): Promise<PluginInfo>;
  revokeNetHost(id: string, host: string): Promise<PluginInfo>;
  revokeSshHost(id: string, hostId: string): Promise<PluginInfo>;
  /** The host a `net:setting:` grant derives from `value` (a bare host or a URL); an error refuses it. */
  netSettingHost(id: string, setting: string, value: string): Promise<string>;
  /** Approves `host` for a `net:setting:` grant; refused when the setting no longer holds it. */
  approveNetSetting(id: string, setting: string, http: boolean, host: string): Promise<PluginInfo>;
  /** Drops the approved host of a `net:setting:` grant (revoked, or the setting cleared). */
  forgetNetSetting(id: string, setting: string, http: boolean, host?: string): Promise<PluginInfo>;
  /** The folder path a `fs.read:setting:` grant derives from `value`; an error refuses it. */
  fsReadSettingPath(id: string, setting: string, value: string): Promise<string>;
  /** Approves `path` for a `fs.read:setting:` grant; refused when the setting no longer holds it. */
  approveFsReadSetting(id: string, setting: string, path: string): Promise<PluginInfo>;
  /** Drops the approved folder path of a `fs.read:setting:` grant (revoked, or the setting cleared). */
  forgetFsReadSetting(id: string, setting: string): Promise<PluginInfo>;
  /** Validated assets (icon theme mapping and SVGs) whose id starts with `prefix`. */
  assets(pluginId: string, prefix: string): Promise<[string, string][]>;
  /** `language` / `file` / `view` activation events. */
  activationEvent(kind: "language" | "file" | "view", value: string): Promise<void>;
  /** Plugin packages available locally (no network marketplace). */
  catalog(): Promise<CatalogPlugin[]>;
  uninstall(id: string): Promise<void>;
  reload(id: string): Promise<PluginInfo>;
  /** Runs a command with the focused editor (path, language, selections) as its context. */
  runCommand(
    pluginId: string,
    commandId: string,
    arg: string | null,
    editor: PluginEditor | null,
    paths: string[],
    settingsScope?: "global" | "project",
    commandChain?: string[],
    /** Aborting rejects the call and cancels that backend request. */
    signal?: AbortSignal,
  ): Promise<string | null>;
  runGitCommand(
    pluginId: string,
    commandId: string,
    context: GitActionContext,
    editor: PluginEditor | null,
  ): Promise<string | null>;
  /** Run Anything entries of the plugin declaring `prefix`, for the field's text (API 1.18). */
  runAnythingSuggest(pluginId: string, prefix: string, text: string): Promise<RunAnythingItem[]>;
  /** Runs a Run Anything line starting with the plugin's `prefix` (API 1.18): whether it claimed it. */
  runAnythingRun(pluginId: string, prefix: string, line: string): Promise<boolean>;
  projectViewModify(
    pluginId: string,
    viewId: string,
    parent: ProjectViewNativeNode,
    children: ProjectViewNativeNode[],
    settings: string,
    signal: AbortSignal,
  ): Promise<ProjectViewProjectionNode[] | null>;
  /** Workbench events plugins subscribed to (see `eventKinds`). */
  postEvents(events: WorkbenchEvent[]): Promise<void>;
  /** Kinds of workbench events plugins want; re-fetch on `subscriptionsChanged`. */
  eventKinds(): Promise<EventKind[]>;
  /** Plugin status bar items (later changes arrive as `statusItemChanged`). */
  statusItems(): Promise<PluginStatusItem[]>;
  /** Active stripe badges of plugin views in this window (later changes arrive as `viewBadgeChanged`). */
  viewBadges(): Promise<PluginViewBadge[]>;
  contextKeys(): Promise<PluginContextKey[]>;
  cancelTask(taskId: string): Promise<void>;
  pickerAction(promptId: string, action: PickerAction): Promise<PickerPage | null>;
  /** Reports the answer to a plugin's `promptRequested`: keys, `[text]`, `[key]`, anything for OK, `null` when dismissed. */
  answerPrompt(promptId: string, answer: string[] | null): Promise<void>;
  /** This window's answer to a plugin's `commitRequested`. */
  answerCommand(requestId: string, answer: CommandAnswer): Promise<void>;
  selectTests(config: string, tests: string[][]): Promise<string[] | null>;
  parseTestResults(config: string, chunk: string): Promise<import("@/bindings").PluginTestEvent[] | null>;
  closeTerminalSession(operation: string): Promise<void>;
  terminalSessionSpawn(
    operation: string,
    cols: number,
    rows: number,
    output: Channel<string>,
  ): Promise<import("@/bindings").TerminalInfo>;
  finishOperation(id: string, status: number | null, stopped: boolean): Promise<void>;
  diffReviewAction(
    session: string,
    action: import("@/bindings").DiffReviewAction,
  ): Promise<import("@/bindings").DiffReview>;
  closeDiffReview(session: string): Promise<void>;
  contentTabAction(pluginId: string, action: import("@/bindings").ContentTabAction): Promise<void>;
  answerCommit(requestId: string, answer: CommitAnswer): Promise<void>;
  /** This window's clipboard for a plugin's `clipboardRequested`. */
  answerClipboard(requestId: string, answer: ClipboardAnswer): Promise<void>;
  /** Runs plugins' before-commit checks on what `selection` commits. */
  commitChecks(selection: CommitSelection, checks: PluginCommitCheckRef[]): Promise<PluginCommitCheckResult[]>;
  /** Marketplace plugins: the index read again (`refresh`) or the last one read. */
  market(refresh: boolean): Promise<MarketPlugin[]>;
  /** When the index was read (Unix ms). */
  marketReadAt(): Promise<number | null>;
  marketUrl(): Promise<string | null>;
  setMarketUrl(url: string | null): Promise<void>;
  /**
   * Downloads and checks a marketplace plugin (`version`, or the one offered); the folder to install from.
   * Aborting `signal` stops the download, which then rejects as cancelled.
   */
  marketDownload(
    id: string,
    version: string | undefined,
    onProgress: (p: UpdateProgress) => void,
    signal: AbortSignal,
  ): Promise<string>;
  /** What installing a marketplace plugin brings along, with these optional dependencies. */
  marketInstallSet(id: string, optional: string[]): Promise<InstallSet>;
  /** Downloads and checks the marketplace's update of the installed `id`, kept for the next start; null when none is offered. */
  downloadUpdate(id: string): Promise<DownloadedPluginUpdate | null>;
  /** The updates downloaded ahead, for the first window of this run to install; later calls get none. */
  takeDownloadedUpdates(): Promise<DownloadedPluginUpdate[]>;
  /** Unpacks a package file (`.oiplugin` or `.zip`); the folder to install from. */
  unpackPackage(path: string): Promise<string>;
  releasePackagePreview(path: string): Promise<void>;
  /** Goes back to the version the last update replaced. */
  rollBack(id: string): Promise<PluginInfo>;
  /** File picker for a package: an `.oiplugin`, a `.zip` or a folder's `plugin.toml`; `null` when cancelled. */
  pickPackage(): Promise<string | null>;
  /** File picker for an IntelliJ theme plugin (`.jar`, `.zip`) or `.theme.json`; `null` when cancelled. */
  pickIntellijTheme(): Promise<string | null>;
  /** Reads the themes of an IntelliJ theme plugin or `.theme.json`. */
  readIntellijTheme(path: string): Promise<IntellijThemeSource>;
  /** Theme plugins installed in the JetBrains IDEs on this machine, the ones in use first. */
  installedIntellijThemes(): Promise<InstalledIntellijTheme[]>;
  /** Writes a generated package (`name`: its id); the folder to install from. */
  stagePackage(name: string, files: { path: string; text: string }[]): Promise<string>;
  review(pluginId: string, view: string, mount: string, request: ReviewRequest): Promise<ReviewReply>;
  /** Content of a plugin view (`doc`: the document of a custom editor). */
  renderView(pluginId: string, view: string, viewport: Viewport | null, doc: number | null): Promise<View>;
  viewEvent(pluginId: string, view: string, event: ViewEvent, doc: number | null, editor?: PluginEditor): Promise<void>;
  /** The detail tabs of item `key` in a Services or `detail = true` view. */
  serviceDetail(pluginId: string, view: string, key: string): Promise<ServiceTab[]>;
  /** The HTTP routes a plugin reports for this window's project (`[[contributes.endpoints]]`). */
  runTargets(): Promise<import("@/bindings").RegisteredRunTarget[]>;
  answerRunTarget(id: string, useTarget: boolean): Promise<import("@/bindings").Settings>;
  endpoints(pluginId: string): Promise<PluginEndpoint[]>;
  search(
    pluginId: string,
    category: string,
    query: string,
    limit: number,
    request: RequestId,
  ): Promise<PluginSearchPage>;
  /**
   * Runs the program of node `key`'s log tab `tab` (with the toggles in `on`) and streams its
   * lines until it exits (`onExit`) or the returned stop function is called.
   */
  serviceLog(
    pluginId: string,
    view: string,
    key: string,
    tab: string,
    on: ReadonlySet<string>,
    onLine: (line: PluginOutputLine) => void,
    onError: (message: string) => void,
    onExit: (code: number | null) => void,
  ): () => void;
  /**
   * The URL of a web view's page (`web = …`). In a detached window on Windows it is a
   * loopback URL of that frame, valid until `releaseWebPage`; otherwise it uses the scheme.
   */
  webPageUrl(pluginId: string, view: string, detachedFrame?: string): Promise<string>;
  releaseWebPage(detachedFrame: string): Promise<void>;
  /** Save dialog for a web view's `openidea.saveFile`; the path written, or `null` when cancelled. */
  saveWebFile(name: string, filters: FileFilter[] | undefined, bytes: Uint8Array): Promise<string | null>;
  /** Open dialog for a web view's `openidea.openFile`; `null` when cancelled. */
  openWebFile(filters: FileFilter[] | undefined): Promise<{ name: string; data: Uint8Array } | null>;
  /** The bytes of a file on this machine, at most 64 MiB (a web custom editor's `document.bytes`). */
  readFileBytes(path: string): Promise<Uint8Array>;
  readFileRange(path: string, offset: number, length: number): Promise<{ total: number; data: Uint8Array }>;
  /** The language id the text editor would use for the file. */
  fileLanguage(path: string): Promise<string>;
  /** Which of a plugin's declared secrets are stored (values never come back). */
  secrets(pluginId: string): Promise<PluginSecretState[]>;
  /** Stores a secret (`null` removes it). */
  setSecret(pluginId: string, name: string, value: string | null): Promise<void>;
  setActiveFile(path: string | null): Promise<void>;
  setTheme(pluginId: string | null, themeId: string | null): Promise<ActiveTheme | null>;
  /** The selected theme's resolved frame colour (`#rrggbb[aa]`), which new windows open in. */
  setThemeFrame(color: string | null): Promise<void>;
  /** Folder picker; `null` when cancelled. */
  pickFolder(): Promise<string | null>;
  /** Subscribes to backend plugin events (this window only). */
  onEvent(handler: (e: PluginEvent) => void): () => void;
  /** Native subscription acknowledgement, needed before a frame asks its actor for a reply. */
  eventsReady?(): Promise<boolean>;
}

/** A file type choice of the save / open dialogs. */
export interface FileFilter {
  name: string;
  extensions: string[];
}

/**
 * `path` under the `openidea-plugin` scheme, as the platform's webview spells
 * custom schemes (WebView2 maps them onto `http://<scheme>.localhost`).
 */
export const webSchemeUrl = sandboxFrameUrl;

/**
 * The URL of a plugin web view page. The desktop serves the page from a
 * loopback HTTP server on Windows (WebView2 cannot load a cross-origin
 * iframe's files from a custom protocol inside a `window.open()` popup) and
 * returns that absolute URL; elsewhere the page path is relative to the scheme.
 */
export const pluginPageUrl = (path: string): string =>
  /^http:\/\/127\.0\.0\.1:\d+\//.test(path) ? path : webSchemeUrl(path);

let windowEventChain: Promise<void> = Promise.resolve();

/** Serializes async window-event IPC calls so focus and document deltas arrive in order. */
function enqueueWindowEvent(run: () => Promise<void>): Promise<void> {
  const next = windowEventChain.then(run, run);
  windowEventChain = next.catch(() => {});
  return next;
}

export const tauriPluginsBackend: PluginsBackend = {
  list: () => call(commands.pluginList()),
  setEnabled: async (id, enabled) => {
    await call(commands.pluginSetEnabled(id, enabled));
  },
  setProjectEnabled: async (id, enabled, onlyThisProject = false) => {
    await call(commands.pluginSetProjectEnabled(id, enabled, onlyThisProject));
  },
  previewInstall: (path, together = []) => call(commands.pluginPreviewInstall(path, [...together])),
  installSet: (packages) => call(commands.pluginInstallSet(packages)),
  installDir: (path, consent) => call(commands.pluginInstallDir(path, consent)),
  grant: (id, consent) => call(commands.pluginGrant(id, consent)),
  chooseProgram: async (id, cap, scope, path) => {
    const remote = !!useRemote.getState().session;
    if (remote && path !== null) await call(commands.pluginSetCapability(id, cap, true));
    const chosen = await call(commands.pluginChooseProgram(id, cap, scope, path));
    if (remote && !chosen.capabilities.some((c) => c.id === cap && c.granted))
      await call(commands.pluginSetCapability(id, cap, false));
    return chosen;
  },
  program: (id, program, scope) => call(commands.pluginProgram(id, program, scope)),
  reapproveProgram: async (id, program, scope, revision) => {
    await call(commands.pluginReapproveProgram(id, program, scope, revision));
  },
  pickProgram: () => choosePath({ directory: false, title: tx("Choose plugin executable") }),
  setCapability: (id, capability, granted) => call(commands.pluginSetCapability(id, capability, granted)),
  revokeNetHost: (id, host) => call(commands.pluginRevokeNetHost(id, host)),
  revokeSshHost: (id, hostId) => call(commands.pluginRevokeSshHost(id, hostId)),
  netSettingHost: (id, setting, value) => call(commands.pluginNetSettingHost(id, setting, value)),
  approveNetSetting: (id, setting, http, host) => call(commands.pluginApproveNetSetting(id, setting, http, host)),
  // The bare key clears all approvals. Neither a key nor an exact host can contain a colon.
  forgetNetSetting: (id, setting, http, host) =>
    call(commands.pluginForgetNetSetting(id, host ? `${setting}:${host}` : setting, http)),
  fsReadSettingPath: (id, setting, value) => call(commands.pluginFsReadSettingPath(id, setting, value)),
  approveFsReadSetting: (id, setting, path) => call(commands.pluginApproveFsReadSetting(id, setting, path)),
  forgetFsReadSetting: (id, setting) => call(commands.pluginForgetFsReadSetting(id, setting)),
  assets: (pluginId, prefix) => call(commands.pluginAssets(pluginId, prefix)),
  activationEvent: async (kind, value) => {
    await call(commands.pluginActivationEvent(kind, value));
  },
  catalog: () => call(commands.pluginCatalog()),
  uninstall: async (id) => {
    await call(commands.pluginUninstall(id));
  },
  reload: (id) => call(commands.pluginReload(id)),
  runAnythingSuggest: (pluginId, prefix, text) => call(commands.pluginRunAnythingSuggest(pluginId, prefix, text)),
  runGitCommand: (pluginId, commandId, context, editor) =>
    call(commands.pluginRunGitCommand(pluginId, commandId, context, editor)),
  runAnythingRun: (pluginId, prefix, line) => call(commands.pluginRunAnythingRun(pluginId, prefix, line)),
  projectViewModify: async (pluginId, viewId, parent, children, settings, signal) => {
    signal.throwIfAborted();
    const request = nextRequestId();
    const cancel = () => void commands.cancelRequest(request).catch(() => {});
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await call(commands.pluginProjectViewModify(pluginId, viewId, parent, children, settings, request));
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  },
  runCommand: async (pluginId, commandId, arg, editor, paths, settingsScope, commandChain, signal) => {
    signal?.throwIfAborted();
    const request = signal ? nextRequestId() : null;
    const run = () =>
      call(
        commands.pluginRunCommand(
          pluginId,
          commandId,
          arg,
          editor,
          paths,
          settingsScope ?? null,
          commandChain ?? null,
          request,
        ),
      );
    if (!signal) return run();
    // An abort settles this call even while the backend keeps working: a plugin
    // that ignores its cancellation must not hold the caller (or a serialized
    // queue behind it) open forever.
    let abort = () => {};
    const aborted = new Promise<never>((_, reject) => {
      abort = () => {
        if (request !== null) void commands.cancelRequest(request).catch(() => {});
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      };
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([run(), aborted]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  },
  postEvents: (events) => {
    const editor = editorContext();
    return enqueueWindowEvent(() => commands.pluginPostEvents(events, editor));
  },
  eventKinds: () => commands.pluginEventKinds(),
  statusItems: () => commands.pluginStatusItems(),
  viewBadges: () => commands.pluginViewBadges(),
  contextKeys: () => commands.pluginContextKeys(),
  cancelTask: async (taskId) => {
    await commands.pluginCancelTask(taskId);
  },
  pickerAction: (promptId, action) => call(commands.pluginPickerAction(promptId, action)),
  answerPrompt: async (promptId, answer) => {
    await commands.pluginAnswerPrompt(promptId, answer);
  },
  selectTests: (config, tests) => call(commands.pluginSelectTests(config, tests)),
  parseTestResults: (config, chunk) => call(commands.pluginParseTestResults(config, chunk)),
  closeTerminalSession: async (operation) => {
    await call(commands.pluginTerminalSessionClose(operation));
  },
  terminalSessionSpawn: (operation, cols, rows, output) =>
    call(commands.pluginTerminalSessionSpawn(operation, cols, rows, output)),
  finishOperation: async (id, status, stopped) => {
    await call(commands.pluginFinishOperation(id, status, stopped));
  },
  diffReviewAction: (session, action) => call(commands.pluginDiffReviewAction(session, action)),
  closeDiffReview: async (session) => {
    await call(commands.pluginCloseDiffReview(session));
  },
  contentTabAction: async (pluginId, action) => {
    await call(commands.pluginContentTabAction(pluginId, action));
  },
  answerCommand: async (requestId, answer) => {
    await call(commands.pluginAnswerCommand(requestId, answer));
  },
  answerCommit: async (requestId, answer) => {
    await commands.pluginAnswerCommit(requestId, answer);
  },
  answerClipboard: async (requestId, answer) => {
    await call(commands.pluginAnswerClipboard(requestId, answer));
  },
  commitChecks: (selection, checks) => call(commands.pluginCommitChecks(selection, checks, nextRequestId())),
  market: (refresh) => call(commands.pluginMarket(refresh)),
  marketReadAt: () => commands.pluginMarketReadAt(),
  marketUrl: () => commands.pluginMarketUrl(),
  setMarketUrl: async (url) => {
    await commands.pluginSetMarketUrl(url);
  },
  marketDownload: async (id, version, onProgress, signal) => {
    const request = nextRequestId();
    const progress = new Channel<UpdateProgress>();
    progress.onmessage = onProgress;
    const cancel = () => void commands.cancelRequest(request).catch(() => {});
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await call(commands.pluginMarketDownload(id, version ?? null, request, progress));
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  },
  marketInstallSet: (id, optional) => call(commands.pluginMarketInstallSet(id, optional)),
  downloadUpdate: (id) => call(commands.pluginDownloadUpdate(id)),
  takeDownloadedUpdates: () => call(commands.pluginTakeDownloadedUpdates()),
  unpackPackage: (path) => call(commands.pluginUnpackPackage(path)),
  releasePackagePreview: async (path) => {
    await call(commands.pluginReleasePackagePreview(path));
  },
  rollBack: (id) => call(commands.pluginRollBack(id)),
  pickPackage: async () => {
    const { open } = await import("@/platform/dialog");
    const picked = await open({
      multiple: false,
      title: tx("Install Plugin from Package File"),
      filters: [{ name: tx("Plugin package"), extensions: ["oiplugin", "zip", "toml"] }],
    });
    return (Array.isArray(picked) ? picked[0] : picked) ?? null;
  },
  pickIntellijTheme: async () => {
    const { open } = await import("@/platform/dialog");
    const picked = await open({
      multiple: false,
      title: tx("Import IntelliJ Theme"),
      filters: [{ name: tx("IntelliJ theme plugin or theme file"), extensions: ["jar", "zip", "json"] }],
    });
    return (Array.isArray(picked) ? picked[0] : picked) ?? null;
  },
  readIntellijTheme: (path) => call(commands.pluginReadIntellijTheme(path)),
  installedIntellijThemes: () => call(commands.pluginInstalledIntellijThemes()),
  stagePackage: (name, files) => call(commands.pluginStagePackage(name, files)),
  review: (pluginId, view, mount, request) => call(commands.pluginReview(pluginId, view, mount, request)),
  // A tool window's calls (no `doc`) carry the window's active editor.
  renderView: (pluginId, view, viewport, doc) =>
    call(commands.pluginViewRender(pluginId, view, viewport, doc, doc == null ? editorContext() : null)),
  viewEvent: async (pluginId, view, event, doc, editor) => {
    await call(commands.pluginViewEvent(pluginId, view, event, doc, doc == null ? (editor ?? editorContext()) : null));
  },
  serviceDetail: (pluginId, view, key) => call(commands.pluginServiceDetail(pluginId, view, key)),
  runTargets: () => call(commands.pluginRunTargets()),
  answerRunTarget: (id, useTarget) => call(commands.pluginAnswerRunTarget(id, useTarget)),
  endpoints: (pluginId) => call(commands.pluginEndpoints(pluginId)),
  search: (pluginId, category, query, limit, request) =>
    call(commands.pluginSearch(pluginId, category, query, limit, request)),
  serviceLog: (pluginId, view, key, tab, on, onLine, onError, onExit) => {
    const request = nextRequestId();
    const channel = new Channel<PluginOutputLine>();
    channel.onmessage = onLine;
    call(commands.pluginServiceLog(request, pluginId, view, key, tab, [...on], channel)).then(onExit, (e: unknown) => {
      if (!isCancelled(e)) onError(e instanceof Error ? e.message : String(e));
    });
    return () => void commands.cancelRequest(request);
  },
  webPageUrl: async (pluginId, view, detachedFrame) => {
    const page = await call(commands.pluginWebPage(pluginId, view, detachedFrame ?? null));
    return pluginPageUrl(page.path);
  },
  releaseWebPage: async (detachedFrame) => {
    await commands.pluginWebPageRelease(detachedFrame);
  },
  saveWebFile: async (name, filters, bytes) => {
    const { save } = await import("@/platform/dialog");
    const path = await save({ defaultPath: name, filters });
    if (!path) return null;
    await call(commands.pluginWebSaveFile(path, toBase64(bytes)));
    return path;
  },
  openWebFile: async (filters) => {
    const { open } = await import("@/platform/dialog");
    const picked = await open({ multiple: false, filters });
    const path = (Array.isArray(picked) ? picked[0] : picked) ?? null;
    if (!path) return null;
    const data = fromBase64(await call(commands.pluginWebReadFile(path)));
    return { name: path.split(/[\\/]/).pop() ?? path, data };
  },
  readFileBytes: async (path) => fromBase64(await call(commands.pluginWebReadFile(path))),
  readFileRange: async (path, offset, length) => {
    const { total, data } = await call(commands.fsReadRange(path, offset, length));
    return { total, data: fromBase64(data) };
  },
  fileLanguage: (path) => call(commands.fsLanguage(path)),
  secrets: (pluginId) => call(commands.pluginSecrets(pluginId)),
  setSecret: async (pluginId, name, value) => {
    await call(commands.pluginSetSecret(pluginId, name, value));
  },
  setActiveFile: (path) => {
    const editor = editorContext();
    const snapshot = editor && editor.path === path ? editor : null;
    return enqueueWindowEvent(() => commands.pluginSetActiveFile(path, snapshot));
  },
  setTheme: (pluginId, themeId) => call(commands.pluginSetTheme(pluginId, themeId)),
  setThemeFrame: async (color) => {
    await call(commands.pluginSetThemeFrame(color));
  },
  pickFolder: async () => {
    const { open } = await import("@/platform/dialog");
    const picked = await open({ directory: true, multiple: false, title: "Install Plugin from Disk" });
    return (Array.isArray(picked) ? picked[0] : picked) ?? null;
  },
  onEvent: (handler) => {
    tauriListeners.add(handler);
    void ensureSubscribed();
    return () => void tauriListeners.delete(handler);
  },
  eventsReady: ensureSubscribed,
};

const tauriListeners = new Set<(e: PluginEvent) => void>();
let subscription: Promise<boolean> | undefined;

/** One channel per window; the backend addresses notifications and consent requests to the invoking window. */
function ensureSubscribed(): Promise<boolean> {
  if (subscription) return subscription;
  const channel = new Channel<PluginEvent>();
  channel.onmessage = (e) => tauriListeners.forEach((l) => l(e));
  subscription = commands.pluginSubscribe(channel).then(
    () => {
      // Pick up anything that changed before the channel existed.
      tauriListeners.forEach((l) => l({ type: "commandsChanged" }));
      return true;
    },
    () => {
      subscription = undefined;
      return false;
    },
  );
  return subscription;
}

// ---------------------------------------------------------------------------
// Browser simulation: the bundled sample plugins, with `hello` implemented in JS.

// The theme template (crates/ide-host/src/bin/openidea-plugin/theme-template), abridged.
const SAMPLE_THEMES: ActiveTheme["theme"][] = [
  {
    id: "harbor-night",
    name: "Harbor Night",
    kind: "dark",
    tokens: {
      "--bg-app": "#14171c",
      "--bg-island": "#14171c",
      "--bg-frame": "#1f252e",
      "--bg-elev": "#1b2027",
      "--fg": "#c9d1dc",
      "--accent": "#2b9e93",
      "--syn-keyword": "#e0a46e",
      "--syn-string": "#9ccc7a",
    },
  },
];

const cap = (id: string, risk: CapabilityInfo["risk"], description: string): CapabilityInfo => ({
  id,
  risk,
  description,
  optional: false,
  granted: true,
});

const HELLO_COMMANDS = [
  { id: "insert-date", title: "Hello: Insert Date", category: "Hello" },
  { id: "word-count", title: "Hello: Word Count of Active File", category: "Hello" },
];

/** UI contributions of the sample plugins (what the backend would project). */
function sampleUi(id: string): UiContribution[] {
  if (id === "hello") return HELLO_COMMANDS.map((c) => ({ pluginId: id, point: "commands", key: c.id, decl: c }));
  if (id === "theme-harbor-night")
    return SAMPLE_THEMES.map((t) => ({ pluginId: id, point: "themes", key: t.id, decl: t }));
  return [];
}

function samplePlugins(): PluginInfo[] {
  const base = {
    authors: ["OpenIDEA contributors"],
    homepage: null,
    changeNotes: null,
    icon: null,
    javaAgent: null,
    source: "installed" as const,
    enabled: true,
    globalEnabled: true,
    projectOverride: null as boolean | null,
    error: null,
    capabilities: [],
    netHosts: [],
    netSettings: [],
    fsReadSettings: [],
    sshHosts: [],
    contributions: [],
    activation: [],
    warnings: [],
    stats: {
      activations: 0,
      activationMs: 0,
      calls: 0,
      errors: 0,
      maxCallMs: 0,
      p95CallMs: 0,
      slowCalls: 0,
      crashes: 0,
      reclaims: 0,
    },
    publisher: null,
    previousVersion: null,
    depends: [],
    dependents: [],
    extensionPoints: [],
  };
  return [
    {
      ...base,
      id: "hello",
      name: "Hello",
      version: "0.1.0",
      description: "Sample plugin: inserts today's date and counts words in the active file.",
      path: "~/Library/Application Support/ai.l0ng.openidea/plugins/hello",
      status: "inactive",
      hasCode: true,
      activation: ["on-startup-finished"],
      capabilities: [
        cap("editor.write", "medium", "Change text in the editor"),
        cap("project.read", "low", "Read files in the open project"),
        cap("editor.read", "low", "Read the focused editor's file and selection"),
      ],
      contributions: HELLO_COMMANDS.map((c) => ({ point: "commands", label: c.title })),
    },
    {
      ...base,
      id: "theme-harbor-night",
      name: "Harbor Night Theme",
      version: "1.0.0",
      description: "Example dark theme: slate surfaces, a teal accent and a warm syntax palette.",
      path: "~/Library/Application Support/ai.l0ng.openidea/plugins/theme-harbor-night",
      status: "static",
      hasCode: false,
      contributions: SAMPLE_THEMES.map((t) => ({ point: "themes", label: t.name })),
    },
    {
      ...base,
      id: "language-toy",
      name: "Toy Language",
      version: "0.1.0",
      description: "Language support for .toy files: detection, comments and indentation.",
      path: "~/Library/Application Support/ai.l0ng.openidea/plugins/language-toy",
      status: "static",
      hasCode: false,
      contributions: [{ point: "languages", label: "Toy (.toy)" }],
    },
  ];
}

/** The sample packages as a local catalog (the desktop app scans `plugins/`). */
export function sampleCatalog(): CatalogPlugin[] {
  return samplePlugins().map((p) => {
    const counts = new Map<string, number>();
    for (const c of p.contributions) counts.set(c.point, (counts.get(c.point) ?? 0) + 1);
    return {
      id: p.id,
      name: p.name,
      version: p.version,
      description: p.description,
      authors: p.authors,
      homepage: p.homepage,
      changeNotes: `${p.version} — first release.`,
      icon: null,
      path: `plugins/${p.id}`,
      hasCode: p.hasCode,
      capabilities: p.capabilities.map((c) => ({ ...c, granted: false })),
      contributions: [...counts].map(([point, count]) => ({ point, count })),
      problem: null,
    };
  });
}

const live = (p: PluginInfo) => p.status === "active" || p.status === "inactive" || p.status === "static";

/** Hosts a memory `netSettingHost` reads from a string or a JSON array payload. */
function memoryNetSettingItems(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!Array.isArray(parsed)) return [];
      const items: string[] = [];
      for (const entry of parsed) {
        if (typeof entry === "string") {
          if (entry.trim()) items.push(entry.trim());
        } else if (entry && typeof entry === "object") {
          for (const cell of Object.values(entry as Record<string, unknown>)) {
            if (typeof cell === "string" && cell.includes("://") && cell.trim()) items.push(cell.trim());
          }
        }
      }
      return items;
    } catch {
      return [];
    }
  }
  return trimmed ? trimmed.split(/\s+/) : [];
}

export function createMemoryPluginsBackend(
  initial: PluginInfo[] = samplePlugins(),
  catalog: CatalogPlugin[] = sampleCatalog(),
): PluginsBackend {
  let plugins = initial.map((p) => ({ ...p }));
  const templates = samplePlugins();
  let theme: { pluginId: string; themeId: string } | null = null;
  let activeFile: string | null = null;
  const secrets = new Map<string, string>();
  let marketUrl: string | null = null;
  const listeners = new Set<(e: PluginEvent) => void>();
  const emit = (e: PluginEvent) => listeners.forEach((l) => l(e));
  const find = (id: string) => {
    const p = plugins.find((x) => x.id === id);
    if (!p) throw new IpcError({ kind: "notFound", message: `no plugin "${id}"` });
    return p;
  };
  const activeTheme = (): ActiveTheme | null => {
    if (!theme) return null;
    const p = plugins.find((x) => x.id === theme?.pluginId);
    const t = SAMPLE_THEMES.find((x) => x.id === theme?.themeId);
    if (!p?.enabled || !t) return null;
    return { pluginId: p.id, theme: t };
  };
  const ui = () => plugins.filter(live).flatMap((p) => sampleUi(p.id));
  const preview = (path: string): InstallPreview => {
    const entry = catalog.find((c) => c.path === path);
    if (!entry) throw new IpcError({ kind: "unavailable", message: `installing ${path} requires the desktop app` });
    return {
      id: entry.id,
      name: entry.name,
      version: entry.version,
      description: entry.description,
      authors: entry.authors,
      hasCode: entry.hasCode,
      capabilities: entry.capabilities,
      gained: entry.capabilities.map((c) => c.id),
      contributions: entry.contributions,
      warnings: [],
      replaces: plugins.find((p) => p.id === entry.id)?.version ?? null,
      unsigned: true,
      publisher: null,
      signerChanged: false,
      needsConsent: true,
    };
  };
  return {
    list: async () => ({ plugins: plugins.map((p) => ({ ...p })), activeTheme: activeTheme(), ui: ui() }),
    setEnabled: async (id, enabled) => {
      const p = find(id);
      p.globalEnabled = enabled;
      p.projectOverride = null;
      p.enabled = enabled;
      p.status = enabled ? (p.hasCode ? "inactive" : "static") : "disabled";
      p.error = null;
      emit({ type: "commandsChanged" });
      if (theme?.pluginId === id) emit({ type: "themeChanged", theme: activeTheme() });
    },
    setProjectEnabled: async (id, enabled, onlyThisProject = false) => {
      const p = find(id);
      if (onlyThisProject) {
        p.globalEnabled = false;
        p.projectOverride = true;
        p.enabled = true;
      } else {
        const globalEnabled = p.globalEnabled ?? p.enabled;
        if (enabled === null || enabled === globalEnabled) {
          p.projectOverride = null;
          p.enabled = globalEnabled;
        } else {
          p.projectOverride = enabled;
          p.enabled = enabled;
        }
      }
      p.status = p.enabled ? (p.hasCode ? "inactive" : "static") : "disabled";
      p.error = null;
      emit({ type: "commandsChanged" });
      if (theme?.pluginId === id) emit({ type: "themeChanged", theme: activeTheme() });
    },
    previewInstall: async (path) => preview(path),
    installSet: async () => {
      throw new IpcError({ kind: "unavailable", message: "installing plugins together requires the desktop app" });
    },
    installDir: async (path) => {
      // Only catalog packages can be "installed" here; there are no files in the browser.
      const entry = catalog.find((c) => c.path === path);
      const template = entry && templates.find((t) => t.id === entry.id);
      if (!entry || !template) {
        throw new IpcError({ kind: "unavailable", message: `installing ${path} requires the desktop app` });
      }
      const info: PluginInfo = { ...template, version: entry.version, changeNotes: entry.changeNotes };
      plugins = [...plugins.filter((p) => p.id !== entry.id), info];
      emit({ type: "commandsChanged" });
      return { ...info };
    },
    grant: async (id) => {
      const p = find(id);
      p.status = p.hasCode ? "inactive" : "static";
      p.capabilities = p.capabilities.map((c) => ({ ...c, granted: true }));
      emit({ type: "commandsChanged" });
      return { ...p };
    },
    chooseProgram: async (id) => {
      return { ...find(id) };
    },
    program: async (_id, program) => ({ kind: "ready", path: program }),
    reapproveProgram: async () => {
      throw new Error("No changed executable");
    },
    pickProgram: async () => null,
    setCapability: async (id, capability, granted) => {
      const p = find(id);
      const hadSshExec = p.capabilities.some((c) => c.id === "ssh.exec" && c.granted);
      p.capabilities = p.capabilities.map((c) => (c.id === capability ? { ...c, granted } : c));
      if (!granted && capability === "net:ask") p.netHosts = [];
      if (
        (!granted &&
          (capability === "ssh.sftp" || capability === "ssh.exec") &&
          !p.capabilities.some((c) => (c.id === "ssh.sftp" || c.id === "ssh.exec") && c.granted)) ||
        (granted && capability === "ssh.exec" && !hadSshExec)
      ) {
        p.sshHosts = [];
      }
      if (!granted && p.capabilities.some((c) => c.id === capability && !c.optional)) p.status = "needsConsent";
      emit({ type: "commandsChanged" });
      return { ...p };
    },
    revokeNetHost: async (id, host) => {
      const p = find(id);
      p.netHosts = p.netHosts.filter((h) => h !== host);
      emit({ type: "commandsChanged" });
      return { ...p };
    },
    revokeSshHost: async (id, hostId) => {
      const p = find(id);
      p.sshHosts = (p.sshHosts ?? []).filter((h) => h.id !== hostId);
      emit({ type: "commandsChanged" });
      return { ...p };
    },
    netSettingHost: async (_id, _setting, value) => {
      const items = memoryNetSettingItems(value);
      const hosts = items.map((item, index) => {
        let host = item;
        if (host.includes("://"))
          host = host
            .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
            .replace(/[/?#].*$/, "")
            .replace(/.*@/, "");
        host = host.replace(/:\d+$/, "").replace(/\.$/, "").toLowerCase();
        if (
          !host ||
          host.includes("*") ||
          !/^[a-z0-9.-]+$/.test(host) ||
          host.split(".").some((l) => !l || /[^a-z0-9-]/.test(l))
        )
          throw new IpcError({
            kind: "invalidInput",
            message: `item ${index + 1}: not a host (example.com) or a URL`,
          });
        return host;
      });
      return [...new Set(hosts)].sort().join(" ");
    },
    approveNetSetting: async (id, setting, http, host) => {
      const p = find(id);
      p.netSettings = [
        ...p.netSettings.filter((n) => n.setting !== setting || n.http !== http || (n.host ?? n.pending) !== host),
        { setting, http, host, pending: null },
      ];
      emit({ type: "commandsChanged" });
      return { ...p };
    },
    forgetNetSetting: async (id, setting, http, host) => {
      const p = find(id);
      p.netSettings = host
        ? p.netSettings.map((n) =>
            n.setting === setting && n.http === http && n.host === host ? { ...n, host: null, pending: host } : n,
          )
        : p.netSettings.filter((n) => n.setting !== setting || n.http !== http);
      emit({ type: "commandsChanged" });
      return { ...p };
    },
    fsReadSettingPath: async (_id, _setting, value) => {
      const trimmed = value.trim();
      const driveRoot = /^[A-Za-z]:[\\/]*$/.test(trimmed);
      const unixRoot = /^[/\\]+$/.test(trimmed);
      const absolute = trimmed.startsWith("/") || trimmed.startsWith("\\\\") || /^[A-Za-z]:[\\/]/.test(trimmed);
      const hasParent = trimmed.split(/[/\\]/).some((segment) => segment.trimEnd() === "..");
      if (!trimmed || (!absolute && !trimmed.startsWith("~")) || hasParent || driveRoot || unixRoot) {
        throw new IpcError({ kind: "invalidInput", message: `${value}: enter an absolute folder path (or ~/…)` });
      }
      return trimmed;
    },
    approveFsReadSetting: async (id, setting, path) => {
      const p = find(id);
      p.fsReadSettings = [
        ...(p.fsReadSettings ?? []).filter((entry) => entry.setting !== setting),
        { setting, path, pending: null },
      ];
      emit({ type: "commandsChanged" });
      return { ...p };
    },
    forgetFsReadSetting: async (id, setting) => {
      const p = find(id);
      p.fsReadSettings = (p.fsReadSettings ?? []).filter((entry) => entry.setting !== setting);
      emit({ type: "commandsChanged" });
      return { ...p };
    },
    assets: async () => [],
    activationEvent: async () => {},
    catalog: async () => catalog.map((c) => ({ ...c })),
    uninstall: async (id) => {
      find(id);
      plugins = plugins.filter((p) => p.id !== id);
      emit({ type: "commandsChanged" });
    },
    reload: async (id) => find(id),
    runAnythingSuggest: async () => [],
    runGitCommand: async () => null,
    runAnythingRun: async () => false,
    projectViewModify: async () => null,
    runCommand: async (pluginId, commandId) => {
      const p = find(pluginId);
      if (p.status !== "active" && p.status !== "inactive")
        throw new IpcError({ kind: "unavailable", message: `plugin "${pluginId}" is not running` });
      p.status = "active";
      if (commandId === "insert-date") return new Date().toISOString().slice(0, 10);
      if (commandId === "word-count") {
        if (!activeFile) throw new IpcError({ kind: "internal", message: "no file is open in the editor" });
        const name = activeFile.split("/").pop() ?? activeFile;
        emit({
          type: "notification",
          pluginId,
          level: "info",
          title: `Word count: ${name}`,
          body: "(simulated)",
          actions: [],
        });
        return null;
      }
      throw new IpcError({ kind: "internal", message: `unknown command: ${commandId}` });
    },
    postEvents: async () => {},
    eventKinds: async () => [],
    statusItems: async () => [],
    viewBadges: async () => [],
    contextKeys: async () => [],
    cancelTask: async () => {},
    pickerAction: async () => null,
    answerPrompt: async () => {},
    market: async () => [],
    marketReadAt: async () => null,
    marketUrl: async () => marketUrl,
    setMarketUrl: async (url) => {
      marketUrl = url;
    },
    marketInstallSet: async (id) => ({
      plugins: [{ id, name: id, version: "", replaces: null }],
      optional: [],
      problem: null,
    }),
    marketDownload: async (id) => {
      throw new IpcError({ kind: "unavailable", message: `installing ${id} requires the desktop app` });
    },
    downloadUpdate: async () => null,
    takeDownloadedUpdates: async () => [],
    unpackPackage: async (path) => {
      throw new IpcError({ kind: "unavailable", message: `unpacking ${path} requires the desktop app` });
    },
    releasePackagePreview: async () => {},
    rollBack: async (id) => {
      throw new IpcError({ kind: "notFound", message: `${id} has no earlier version to roll back to` });
    },
    pickPackage: async () => null,
    pickIntellijTheme: async () => null,
    readIntellijTheme: async (path) => {
      throw new IpcError({ kind: "unavailable", message: `reading ${path} requires the desktop app` });
    },
    installedIntellijThemes: async () => [],
    stagePackage: async () => {
      throw new IpcError({ kind: "unavailable", message: "installing a generated plugin requires the desktop app" });
    },
    review: async () => ({ kind: "fallback" }),
    renderView: async (pluginId, view) => ({
      toolbar: [],
      body: { kind: "message", value: `${pluginId} · ${view} (plugin views need the desktop app)` },
      status: null,
    }),
    viewEvent: async () => {},
    serviceDetail: async () => [],
    runTargets: async () => [],
    answerRunTarget: async () => useProject.getState().settings as import("@/bindings").Settings,
    endpoints: async () => [],
    search: async () => ({ items: [], hasMore: false }),
    answerCommand: async () => {},
    finishOperation: async () => {},
    closeTerminalSession: async () => {},
    terminalSessionSpawn: async () => {
      throw new Error("Terminal unavailable");
    },
    parseTestResults: async () => null,
    selectTests: async () => null,
    diffReviewAction: async () => {
      throw new Error("Unknown review session");
    },
    closeDiffReview: async () => {},
    contentTabAction: async () => {},
    answerCommit: async () => {},
    answerClipboard: async () => {},
    commitChecks: async () => [],
    serviceLog: (pluginId, view, key, _tab, _on, _onLine, onError) => {
      onError(`${pluginId} · ${view} · ${key}: logs need the desktop app`);
      return () => {};
    },
    webPageUrl: async (pluginId, view) => {
      throw new IpcError({ kind: "unavailable", message: `${pluginId} · ${view}: web views need the desktop app` });
    },
    releaseWebPage: async () => {},
    saveWebFile: async () => null,
    openWebFile: async () => null,
    readFileBytes: async () => {
      throw new IpcError({ kind: "unavailable", message: "reading the document needs the desktop app" });
    },
    readFileRange: async () => {
      throw new IpcError({ kind: "unavailable", message: "reading the document needs the desktop app" });
    },
    fileLanguage: async () => "plaintext",
    secrets: async (pluginId) =>
      [...secrets.entries()]
        .filter(([k]) => k.startsWith(`${pluginId}/`))
        .map(([k]) => ({ name: k.slice(pluginId.length + 1), set: true })),
    setSecret: async (pluginId, name, value) => {
      if (value === null) secrets.delete(`${pluginId}/${name}`);
      else secrets.set(`${pluginId}/${name}`, value);
    },
    setActiveFile: async (path) => {
      activeFile = path;
    },
    setTheme: async (pluginId, themeId) => {
      theme = pluginId && themeId ? { pluginId, themeId } : null;
      const t = activeTheme();
      emit({ type: "themeChanged", theme: t });
      return t;
    },
    setThemeFrame: async () => {},
    pickFolder: async () => null,
    onEvent: (handler) => {
      listeners.add(handler);
      return () => void listeners.delete(handler);
    },
  };
}

let current: PluginsBackend | null = null;

export function pluginsBackend(): PluginsBackend {
  return (current ??= isTauri() ? tauriPluginsBackend : createMemoryPluginsBackend());
}

/** Test hook. */
export function setPluginsBackend(b: PluginsBackend | null) {
  current = b;
}
