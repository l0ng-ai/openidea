/**
 * What running plugin code shows outside its declarations: status bar items
 * (`ui.set-status-item`), background tasks (`tasks.begin`), and the
 * workbench events it subscribed to (`events.subscribe`), reported in
 * batches.
 */
import { clearDiffReviews } from "@/workbench/review/diffSession";
import { readClipboardPlainText, readClipboardPng, writeClipboardText } from "@/platform/clipboard";
import { choosePath, chooseSavePath } from "@/platform/choosePath";
import {
  onBuildSynced,
  onJavaClassesRedefined,
  onProjectViewExpanded,
  projectViewExpanded,
  providePluginTestParser,
  providePluginTestSelector,
  notifications,
  maybeAgentsService,
  maybeCommitService,
  maybeDatabaseService,
  maybeEditorService,
  maybeHttpClientEnvironmentService,
  notifyMergeResolved,
  onHttpEnvironmentChanged,
  registerStatusItem,
  holdStatusInfo,
} from "@/workbench/contributions";
import {
  contentTabData,
  contentTabKey,
  handleContentTabReplyText,
  openPluginReviewDiff,
  openPluginDiffRequest,
  PLUGIN_CONTENT_EDITOR_KIND,
  WASM_CONTENT_VIEW,
} from "./views/contentTab";
import { create } from "zustand";
import { refreshRunTargets, startRunTargets } from "./runTargets";
import type {
  ClipboardAnswer,
  CommitAnswer,
  CommandAnswer,
  CommitRequest,
  EventKind,
  PluginContextKey,
  PluginEvent,
  ProjectInfo,
  Prompt,
  StatusItem,
  StatusMenuEntry,
  WorkbenchEvent,
} from "@/bindings";
import { useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { setPluginDecorations } from "./decorations";
import { setPluginConsoleLinks, setPluginConsoleRules } from "./consoleRules";
import {
  activeEditor,
  editorsFor,
  focusedCellEditor,
  onEditorEvent,
  useEditorRegistry,
  type TextEditorHandle,
} from "@/editor/api";
import { openPopup } from "@/editor/lsp/popupStore";
import { executeAction, executeActionOrThrow, getAction, onActionExecuted } from "@/platform/actions";
import { clearContext, setContext, type ContextValue } from "@/platform/context";
import { callDesktop, isTauri, onIdeEvent, type InputMethodState } from "@/platform/ipc";
import { onLocalDiagnosticsBatch } from "@/platform/localDiagnostics";
import { isOpenable, openExternalUrl } from "@/platform/openUrl";
import { tx, VerbatimTextContext } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import { ipcPath } from "@/platform/paths";
import { shortcutLabel, suspendKeyboardDispatch } from "@/platform/keymap";
import { BarButton } from "@/ui/BarButton";
import { Icon, Menu, type MenuItem } from "@/ui";
import { pickItems, promptInput } from "@/workbench/inputDialogs";
import { openRevisionComparison } from "@/workbench/gitActions";
import { ask, confirm } from "@/workbench/messages";
import { removeTask, upsertTask, useTasks } from "@/workbench/tasks";
import { editorContext } from "./editorContext";
import { pluginsBackend } from "./backend";
import { trackSemanticContext } from "./semanticContext";
import { askPluginPermission, confirmProgramChange } from "./permissionPrompt";
import { confirmRemoteClipboardRead, confirmRemoteCopy, confirmRemoteOpen } from "./remoteAsk";
import { usePluginT } from "./pluginText";
import { setPluginOutput } from "./views/outputStore";
import { PLUGIN_LOG_EDITOR_KIND } from "./views/logEditorKind";
import type { PluginLogEditorData } from "./views/logTab";
import {
  PLUGIN_WEB_TAB_EDITOR_KIND,
  clearPendingWebTabMessages,
  clearWebTabs,
  deliverWebTabMessage,
  patchWebTab,
  upsertWebTab,
  webTabInputData,
  webTabInputKey,
} from "./views/webTab";
import {
  bumpView,
  clearPendingViewMessages,
  clearViewBadges,
  deliverViewMessage,
  replaceViewBadges,
  setViewBadge,
} from "./views/viewStore";
import { revealCustomEditorTab, selectTextBottomTabForPath } from "./views/editorLayout";
import { revealWindowView } from "./views/viewWindows";
import { deferPluginDialog, openPluginDialog } from "./views/dialog";
import { openPluginSettings } from "./settings";
import { pluginIconName } from "./pluginIcon";
import { resolveReportTarget } from "./reportIssue";
import { openPluginIssueReport } from "./reportIssueStore";
import { isLive, runPluginCommand, usePlugins } from "./store";
import { gutterButtonRect } from "./gutterAnchor";

// --- status bar items ---------------------------------------------------------

type ItemKey = `${string}/${string}`;

export const usePluginStatusItems = create<{ items: Map<ItemKey, { pluginId: string; item: StatusItem }> }>(() => ({
  items: new Map(),
}));

let statusRevision = 0;
let statusRequest = 0;
let viewBadgesRevision = 0;
let viewBadgesRequest = 0;
const globalStatus = new Map<ItemKey, { pluginId: string; item: StatusItem }>();
const windowStatus = new Map<ItemKey, { pluginId: string; item: StatusItem }>();

function setStatusItem(pluginId: string, id: string, item: StatusItem | null, window = false) {
  statusRevision++;
  const key: ItemKey = `${pluginId}/${id}`;
  const scope = window ? windowStatus : globalStatus;
  if (item) scope.set(key, { pluginId, item });
  else scope.delete(key);
  const effective = windowStatus.get(key) ?? globalStatus.get(key);
  usePluginStatusItems.setState((s) => {
    const items = new Map(s.items);
    if (effective) items.set(key, effective);
    else items.delete(key);
    return { items };
  });
}

/** Items declared under `[[contributes.statusBar]]`: shown until (and unless) the code sets its own. */
interface Declared {
  item: StatusItem;
  icon?: string;
  align: "left" | "right";
  priority: number;
}

export const useDeclaredStatusItems = create<{ items: Map<ItemKey, { pluginId: string } & Declared> }>(() => ({
  items: new Map(),
}));

export function declareStatusItem(
  pluginId: string,
  id: string,
  declared: Declared,
): { setIcon: (icon: string) => void; dispose: () => void } {
  const key: ItemKey = `${pluginId}/${id}`;
  let current = { pluginId, ...declared };
  useDeclaredStatusItems.setState((s) => ({ items: new Map(s.items).set(key, current) }));
  return {
    setIcon: (icon) =>
      useDeclaredStatusItems.setState((s) => {
        if (s.items.get(key) !== current) return s;
        current = { ...current, icon };
        return { items: new Map(s.items).set(key, current) };
      }),
    dispose: () =>
      useDeclaredStatusItems.setState((s) => {
        if (s.items.get(key) !== current) return s;
        const items = new Map(s.items);
        items.delete(key);
        return { items };
      }),
  };
}

function PluginStatusItemView({ itemKey }: { itemKey: ItemKey }) {
  const running = usePluginStatusItems((s) => s.items.get(itemKey));
  const declared = useDeclaredStatusItems((s) => s.items.get(itemKey));
  const entry = running ?? declared;
  const t = usePluginT(entry?.pluginId ?? "");
  const pluginName = usePlugins(
    (s) => s.plugins.find((p) => p.id === (entry?.pluginId ?? ""))?.name ?? entry?.pluginId ?? "",
  );
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (!entry) return null;
  const { pluginId, item } = entry;
  const command = item.command;
  // Declared items were translated with their declaration.
  const translate = running ? t : (text: string) => text;
  const tooltip = item.tooltip ? translate(item.tooltip) : undefined;
  const text = item.text ? translate(item.text) : "";
  const icon = declared?.icon;
  if (!icon && !text) return null;
  const effectiveTooltip = tooltip ?? (text ? undefined : pluginName);
  const label = tooltip ?? (text || pluginName);
  const menu = running ? (item.menu ?? []) : [];
  const onClick = menu.length
    ? () => setOpen((o) => !o)
    : command
      ? () => void runPluginCommand(pluginId, command)
      : undefined;
  return (
    <VerbatimTextContext.Provider value={true}>
      <BarButton
        ref={anchor}
        tooltip={effectiveTooltip}
        aria-label={label}
        aria-haspopup={menu.length ? "menu" : undefined}
        aria-expanded={menu.length ? open : undefined}
        onClick={onClick}
      >
        {icon && <Icon name={icon} size={14} />}
        {text && <span>{text}</span>}
      </BarButton>
      {menu.length > 0 && (
        <Menu
          open={open}
          onClose={() => setOpen(false)}
          anchor={anchor}
          placement="top-end"
          items={statusMenuItems(pluginId, menu, translate)}
          aria-label={label}
        />
      )}
    </VerbatimTextContext.Provider>
  );
}

/** A status item's menu (`ui.set-status-item-menu`): an action runs its plugin command with its argument. */
export function statusMenuItems(
  pluginId: string,
  menu: readonly StatusMenuEntry[],
  translate: (text: string) => string,
): MenuItem[] {
  return menu.map((entry): MenuItem => {
    switch (entry.kind) {
      case "separator":
        return { kind: "separator" };
      case "header":
        return { kind: "header", label: translate(entry.label) };
      case "action":
        return {
          label: translate(entry.label),
          verbatim: true,
          shortcut: entry.description ?? undefined,
          run: () => void runPluginCommand(pluginId, entry.command, entry.argument),
        };
    }
  });
}

/** The item's name in the status bar menu: its plugin's, plus what it declares (tooltip or text). */
function statusItemTitle(key: ItemKey, declared: Declared | undefined): string {
  const pluginId = key.slice(0, key.indexOf("/"));
  const plugin = usePlugins.getState().plugins.find((p) => p.id === pluginId)?.name ?? pluginId;
  const what = declared?.item.tooltip || declared?.item.text;
  return what ? `${plugin}: ${what}` : plugin;
}

/** One status bar contribution per plugin item (declared or set by code), registered while it exists. */
function projectStatusItems(): () => void {
  const registered = new Map<ItemKey, { dispose: () => void; sig: string }>();
  const isDisabledHere = (pluginId: string) => {
    const plugin = usePlugins.getState().plugins.find((p) => p.id === pluginId);
    return !!plugin && !isLive(plugin.status);
  };
  const sync = () => {
    const running = usePluginStatusItems.getState().items;
    const declared = useDeclaredStatusItems.getState().items;
    const live = new Set<ItemKey>();
    for (const [key, entry] of running) {
      if (!isDisabledHere(entry.pluginId)) live.add(key);
    }
    for (const [key, entry] of declared) {
      if (!isDisabledHere(entry.pluginId)) live.add(key);
    }
    for (const [key, r] of registered) {
      const d = declared.get(key);
      const sig = d ? `${d.align}/${d.priority}` : "";
      if (!live.has(key) || r.sig !== sig) {
        r.dispose();
        registered.delete(key);
      }
    }
    for (const key of live)
      if (!registered.has(key)) {
        const d = declared.get(key);
        const View = () => <PluginStatusItemView itemKey={key} />;
        const dispose = registerStatusItem({
          id: `plugin.${key}`,
          // Named in the status bar's context menu, so it can be hidden like the built-in widgets.
          title: statusItemTitle(key, d),
          align: d?.align ?? "right",
          priority: d?.priority ?? 2,
          component: View,
        });
        registered.set(key, { dispose, sig: d ? `${d.align}/${d.priority}` : "" });
      }
  };
  sync();
  const unsubscribe = [
    usePluginStatusItems.subscribe((s, prev) => s.items !== prev.items && sync()),
    useDeclaredStatusItems.subscribe((s, prev) => s.items !== prev.items && sync()),
    usePlugins.subscribe((s, prev) => {
      if (s.plugins === prev.plugins) return;
      sync();
      refreshViewBadges();
      refreshContextKeys();
    }),
  ];
  refreshStatusItems();
  refreshViewBadges();
  refreshContextKeys();
  return () => {
    unsubscribe.forEach((u) => u());
    for (const r of registered.values()) r.dispose();
    registered.clear();
  };
}

/**
 * Re-reads the status items of running plugin code (later changes arrive as
 * `statusItemChanged`). Like the event kinds, the backend answers once this
 * window's project is open and trusted, so call it again when that happens.
 */
function refreshStatusItems() {
  const request = ++statusRequest;
  const revision = statusRevision;
  void pluginsBackend()
    .statusItems()
    .then((items) => {
      if (request !== statusRequest) return;
      if (revision !== statusRevision) {
        refreshStatusItems();
        return;
      }
      globalStatus.clear();
      windowStatus.clear();
      usePluginStatusItems.setState({ items: new Map() });
      items.forEach((i) => setStatusItem(i.pluginId, i.id, i.item, i.window));
    })
    .catch(() => {});
}

function refreshViewBadges() {
  const request = ++viewBadgesRequest;
  const revision = viewBadgesRevision;
  void pluginsBackend()
    .viewBadges()
    .then((items) => {
      if (request !== viewBadgesRequest) return;
      if (revision !== viewBadgesRevision) {
        refreshViewBadges();
        return;
      }
      replaceViewBadges(items);
    })
    .catch(() => {});
}

function applyPluginContext(pluginId: string, key: string, value: string | null) {
  const name = `plugin.${pluginId}.${key}`;
  let parsed: ContextValue;
  try {
    parsed = value === null ? undefined : JSON.parse(value);
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined) clearContext(name);
  else setContext(name, parsed);
}

const appliedContextKeys = new Map<string, Set<string>>();
let contextFetching = false;
let contextDirty = false;

function applyContextKeys(keys: PluginContextKey[]) {
  const fresh = new Map<string, Set<string>>();
  for (const k of keys) {
    applyPluginContext(k.pluginId, k.key, k.value);
    if (!fresh.has(k.pluginId)) fresh.set(k.pluginId, new Set());
    fresh.get(k.pluginId)!.add(k.key);
  }
  for (const [id, applied] of appliedContextKeys) {
    for (const key of applied) {
      if (!fresh.get(id)?.has(key)) applyPluginContext(id, key, null);
    }
  }
  appliedContextKeys.clear();
  for (const [id, set] of fresh) appliedContextKeys.set(id, set);
}

/**
 * Re-reads the effective context keys of every plugin from the backend (the event does
 * not say whether a change was window- or global-scoped) and drops keys it no longer
 * reports. One fetch at a time: changes that arrive meanwhile cost a single follow-up.
 */
function refreshContextKeys() {
  if (contextFetching) {
    contextDirty = true;
    return;
  }
  contextFetching = true;
  contextDirty = false;
  pluginsBackend()
    .contextKeys()
    .then(applyContextKeys)
    .catch(() => {})
    .finally(() => {
      contextFetching = false;
      if (contextDirty) refreshContextKeys();
    });
}

// --- tasks --------------------------------------------------------------------

const taskId = (id: string) => `plugin:${id}`;

function onTaskEvent(e: Extract<PluginEvent, { type: "taskStarted" | "taskProgress" | "taskEnded" }>) {
  const id = taskId(e.taskId);
  const current = useTasks.getState().tasks.find((t) => t.id === id);
  switch (e.type) {
    case "taskStarted":
      upsertTask({
        id,
        title: e.title,
        message: null,
        fraction: null,
        done: false,
        cancel: e.cancellable ? () => void pluginsBackend().cancelTask(e.taskId) : undefined,
      });
      break;
    case "taskProgress":
      if (current)
        upsertTask({
          ...current,
          message: e.message,
          fraction: e.total ? Math.min(1, e.done / e.total) : null,
        });
      break;
    case "taskEnded":
      if (current) upsertTask({ ...current, done: true });
      else removeTask(id);
      break;
  }
}

// --- workbench events -----------------------------------------------------------

/** Batches are sent at most this often; the backend batches again per plugin. */
const POST_INTERVAL_MS = 500;
/** Caret events keep labels responsive instead of waiting for the batch. */
const CARET_FLUSH_MS = 120;
/** The caret is at rest after this long; conversation loads wait for it. */
const CARET_SETTLE_MS = 600;
/** How often the focused window's OS input state is sampled while a plugin watches it. */
const INPUT_METHOD_POLL_MS = 250;
/** Most changed files one `problems-changed-paths` event carries; more becomes `full`. */
const MAX_PROBLEMS_PATHS = 256;

let wanted = new Set<EventKind>();
let semantic: ReturnType<typeof trackSemanticContext> | null = null;
let queue: WorkbenchEvent[] = [];
let postTimer: ReturnType<typeof setTimeout> | null = null;
let postDue = 0;
let settleTimer: ReturnType<typeof setTimeout> | null = null;
let pendingCaret: { editor: TextEditorHandle; project: ProjectInfo | null; doc: number; path: string } | null = null;
let pendingProblems: { paths: string[]; seen: Set<string>; full: boolean } | null = null;
let inputMethodTimer: ReturnType<typeof setInterval> | null = null;
let inputMethodRead = false;
let inputMethodAnnounce = false;
let inputMethodState: InputMethodState | null = null;

function invalidateCaret() {
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = null;
  pendingCaret = null;
  queue = queue.filter((event) => event.kind !== "caretMoved");
}

function isCurrentCaret(caret: NonNullable<typeof pendingCaret>): boolean {
  return (
    pendingCaret === caret &&
    useEditorRegistry.getState().active === caret.editor &&
    caret.editor.ctx.doc === caret.doc &&
    caret.editor.ctx.path === caret.path &&
    useProject.getState().project === caret.project
  );
}

function flush() {
  postTimer = null;
  if (pendingCaret && !isCurrentCaret(pendingCaret)) invalidateCaret();
  pendingProblems = null;
  const batch = queue;
  queue = [];
  if (!batch.length) return;
  void pluginsBackend()
    .postEvents(batch)
    .catch(() => {});
}

/**
 * Re-reads the event kinds plugins want. Besides `subscriptionsChanged`
 * (run-time subscriptions), declared `on-event:` kinds change whenever plugins
 * load, install, toggle or get grants, which the backend reports as `commandsChanged`.
 */
export function refreshEventKinds() {
  void pluginsBackend()
    .eventKinds()
    .then((kinds) => {
      wanted = new Set(kinds);
      semantic?.wanted(wanted.has("editor-context-changed"));
      if (wanted.has("settings-changed")) post({ kind: "settingsChanged", value: [] });
      // A plugin that just subscribed learns the folders already open.
      postProjectTreeExpanded(projectViewExpanded());
      if (wanted.has("http-environment-changed")) {
        const envByFile = maybeHttpClientEnvironmentService()?.environmentsByFile() ?? {};
        for (const [path, environment] of Object.entries(envByFile)) {
          post({ kind: "httpEnvironmentChanged", value: { path, environment: environment ?? null } });
        }
      }
      if (document.hasFocus()) postWindowFocused();
      syncInputMethodWatch(true);
    })
    .catch(() => {});
}

function post(event: WorkbenchEvent) {
  // A caret event replaces the queued one for the same file: only the latest
  // position matters, and moving the caret must not flood every plugin batch.
  if (event.kind === "caretMoved") {
    const queued = queue.findIndex((queued) => queued.kind === "caretMoved" && queued.value.path === event.value.path);
    if (queued >= 0) queue.splice(queued, 1);
  }
  // Project-tree expand notes must appear with the folder, not after the 500ms
  // workbench batch — flush this event (and anything already queued) immediately.
  // Vim mode and OS input-method consumers (e.g. IMEs) also need to react
  // before the next keystroke.
  if (
    event.kind === "projectTreeExpanded" ||
    event.kind === "inputModeChanged" ||
    event.kind === "inputMethodChanged" ||
    event.kind === "windowFocused" ||
    event.kind === "httpEnvironmentChanged" ||
    event.kind === "actionPerformed"
  ) {
    queue.push(event);
    if (postTimer) {
      clearTimeout(postTimer);
      postTimer = null;
    }
    flush();
    return;
  }
  queue.push(event);
  const delay = event.kind === "caretMoved" ? CARET_FLUSH_MS : POST_INTERVAL_MS;
  const due = Date.now() + delay;
  // Keep whichever timer fires first (a caret event shortens a pending batch).
  if (postTimer) {
    if (due >= postDue) return;
    clearTimeout(postTimer);
  }
  postDue = due;
  postTimer = setTimeout(flush, delay);
}

/** Project view folders whose contents just became visible (absolute paths). */
function postProjectTreeExpanded(paths: readonly string[]) {
  if (!wanted.has("project-tree-expanded") || !paths.length) return;
  post({ kind: "projectTreeExpanded", value: [...paths] });
}

/** This window has the focus. The host drops repeats, which only it can tell across windows. */
function postWindowFocused() {
  if (wanted.has("window-focused")) post({ kind: "windowFocused" });
}

function sameInputMethod(a: InputMethodState | null, b: InputMethodState): boolean {
  return a !== null && a.language === b.language && a.hkl === b.hkl && a.ime_open === b.ime_open;
}

function stopInputMethodWatch() {
  if (inputMethodTimer) clearInterval(inputMethodTimer);
  inputMethodTimer = null;
  inputMethodAnnounce = false;
  inputMethodState = null;
}

async function pollInputMethod() {
  // The command reads the IDE's UI thread, which every window shares: only the focused
  // window reports it, and one that gains focus reads it at once.
  if (inputMethodRead || !document.hasFocus()) return;
  inputMethodRead = true;
  const announce = inputMethodAnnounce;
  inputMethodAnnounce = false;
  try {
    const state = await callDesktop<InputMethodState>("input_method_state", {});
    if (!inputMethodTimer) return;
    const changed = !sameInputMethod(inputMethodState, state);
    inputMethodState = state;
    // Windows only. Post every transition, plus the current state once for a new subscriber.
    if ((changed || announce) && wanted.has("input-method-changed")) {
      post({
        kind: "inputMethodChanged",
        value: { language: state.language, hkl: state.hkl, imeOpen: state.ime_open },
      });
    }
  } catch {
    // Not available on this platform (non-Windows) or the window is gone: stop until
    // the wanted kinds change again instead of polling a failing command.
    stopInputMethodWatch();
  } finally {
    inputMethodRead = false;
  }
}

/** Samples the OS input state while any plugin wants `input-method-changed`. */
function syncInputMethodWatch(announce = false) {
  if (!wanted.has("input-method-changed") || !isTauri()) {
    stopInputMethodWatch();
    return;
  }
  if (announce) inputMethodAnnounce = true;
  if (!inputMethodTimer) {
    inputMethodTimer = setInterval(() => void pollInputMethod(), INPUT_METHOD_POLL_MS);
  }
  void pollInputMethod();
}

/** Reports the events plugins subscribed to: files opened and saved, actions run, repositories changed. */
function trackWorkbenchEvents(): () => void {
  const context = trackSemanticContext((events) => pluginsBackend().postEvents(events));
  semantic = context;
  refreshEventKinds();
  const onWindowBlur = () => context.windowFocus(false);
  const onWindowFocus = () => {
    context.windowFocus(true);
    if (inputMethodTimer) void pollInputMethod();
    postWindowFocused();
  };
  window.addEventListener("focus", onWindowFocus);
  window.addEventListener("blur", onWindowBlur);
  // Returning to a window whose focus is inside a plugin's frame sends the page no `focus` event.
  const offNativeFocus = isTauri()
    ? getCurrentWindow().onFocusChanged(({ payload }) => payload && postWindowFocused())
    : null;
  const offActive = useEditorRegistry.subscribe((s, prev) => {
    if (s.active !== prev.active) invalidateCaret();
  });
  const offProject = useProject.subscribe((s, prev) => {
    if (s.project !== prev.project) invalidateCaret();
    if (s.project?.root !== prev.project?.root) context.reset();
  });
  const offEditor = onEditorEvent((e) => {
    if (e.type === "docClosed" && e.doc === pendingCaret?.doc) invalidateCaret();
    if (e.type === "docOpened" && wanted.has("file-opened")) post({ kind: "fileOpened", value: e.path });
    if (e.type === "docClosed" && wanted.has("file-closed")) post({ kind: "fileClosed", value: e.path });
    if (e.type === "inputModeChanged" && wanted.has("input-mode-changed"))
      post({ kind: "inputModeChanged", value: { path: e.path, mode: e.mode, sub: e.sub } });
    if (e.type === "docSaved" && wanted.has("file-saved")) post({ kind: "fileSaved", value: e.path });
    if (e.type === "caretMoved" && wanted.has("caret-moved")) {
      const editor = useEditorRegistry.getState().active;
      if (!editor || editor.ctx.doc !== e.doc || editor.ctx.path !== e.path) return;
      if (pendingCaret && !isCurrentCaret(pendingCaret)) invalidateCaret();
      const identity = { editor, project: useProject.getState().project, doc: e.doc, path: e.path };
      pendingCaret = identity;
      const caret = { path: e.path, line: e.line, col: e.col, settled: false };
      post({ kind: "caretMoved", value: caret });
      // Once the caret rests, send one settled event: a plugin may then load the
      // conversation behind the label. Movement keeps postponing it.
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        if (!isCurrentCaret(identity)) return;
        settleTimer = null;
        post({ kind: "caretMoved", value: { ...caret, settled: true } });
      }, CARET_SETTLE_MS);
    }
    if (e.type === "docChanged" && wanted.has("document-changed"))
      post({
        kind: "documentChanged",
        value: { path: e.path, project: null, baseVersion: e.baseVersion, version: e.version, changes: e.changes },
      });
  });
  const offActions = onActionExecuted((id, _arg, source) => {
    if (!wanted.has("action-performed")) return;
    const action = getAction(id);
    post({
      kind: "actionPerformed",
      value: { action: id, title: action?.title ?? id, source, shortcut: shortcutLabel(id) ?? null },
    });
  });
  const offSettings = onIdeEvent("settingsChanged", () => {
    if (wanted.has("settings-changed")) post({ kind: "settingsChanged", value: [] });
  });
  const offVcs = onIdeEvent("vcsChanged", (e) => {
    if (wanted.has("vcs-changed")) post({ kind: "vcsChanged", value: e.root });
  });
  // Diagnostics arrive from language servers and builds without a file event; plugins
  // that draw them (Inspection Lens) re-read the snapshot when this fires. Typo and
  // other UI-side inspections publish through localDiagnostics instead, without an
  // `IdeEvent::diagnostics`, so wire both sources to the same notification.
  const problemsChanged = (path?: string) => {
    const wantsLegacy = wanted.has("problems-changed");
    const wantsPaths = wanted.has("problems-changed-paths");
    if (!wantsLegacy && !wantsPaths) return;
    if (wantsLegacy) post({ kind: "problemsChanged" });
    if (!wantsPaths) return;
    if (!pendingProblems) pendingProblems = { paths: [], seen: new Set(), full: false };
    if (path === undefined || path === "") pendingProblems.full = true;
    else if (!pendingProblems.full && !pendingProblems.seen.has(path)) {
      if (pendingProblems.paths.length >= MAX_PROBLEMS_PATHS) pendingProblems.full = true;
      else {
        pendingProblems.seen.add(path);
        pendingProblems.paths.push(path);
      }
    }
    const value = pendingProblems.full ? { paths: [], full: true } : { paths: [...pendingProblems.paths], full: false };
    const event: WorkbenchEvent = { kind: "problemsChangedPaths", value };
    const queued = queue.findIndex((queued) => queued.kind === "problemsChangedPaths");
    if (queued >= 0) queue[queued] = event;
    else post(event);
  };
  const offProblems = onIdeEvent("diagnostics", (e) => problemsChanged(e.path));
  const offLocalProblems = onLocalDiagnosticsBatch((path) => problemsChanged(path));
  const offHttpEnv = onHttpEnvironmentChanged((path, environment) => {
    if (!wanted.has("http-environment-changed")) return;
    post({ kind: "httpEnvironmentChanged", value: { path, environment } });
  });
  return () => {
    if (semantic === context) semantic = null;
    context.dispose();
    offEditor();
    offActive();
    offProject();
    offActions();
    offVcs();
    offSettings();
    offProblems();
    offLocalProblems();
    offHttpEnv();
    window.removeEventListener("focus", onWindowFocus);
    window.removeEventListener("blur", onWindowBlur);
    void offNativeFocus?.then((off) => off());
    stopInputMethodWatch();
    if (postTimer) clearTimeout(postTimer);
    postTimer = null;
    invalidateCaret();
    pendingProblems = null;
    queue = [];
  };
}

const openPrompts = new Map<string, AbortController>();

/** Keys that only change another key's meaning, never a key on their own. */
const BARE_EDITOR_MODIFIERS = new Set(["Alt", "AltGraph", "Control", "Meta", "Shift"]);

/** The editor that has keyboard focus: an editor tab, a diff pane or a notebook cell. */
function focusedEditorView(): EditorView | null {
  const active = document.activeElement;
  const view =
    (active instanceof HTMLElement ? EditorView.findFromDOM(active) : null) ??
    focusedCellEditor() ??
    activeEditor()?.view ??
    null;
  return view?.hasFocus ? view : null;
}

/**
 * Waits for the next key press in the focused editor (`ui.read-key`, API 1.28).
 * Returns `KeyboardEvent.key`, or `null` when no editor has focus, focus leaves
 * it or `signal` aborts. Auto-repeat, IME composition and a bare modifier key
 * are ignored; the returned key is consumed so the editor does not handle it.
 */
function readEditorKey(pluginName: string, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    const view = focusedEditorView();
    if (!view || signal.aborted) {
      resolve(null);
      return;
    }
    const dismissStatus = holdStatusInfo(tx`${pluginName} is waiting for a key press`);
    let resumeKeys: (() => void) | undefined;
    let settled = false;
    const finish = (key: string | null) => {
      if (settled) return;
      settled = true;
      document.removeEventListener("keydown", onKeyDown, true);
      view.contentDOM.removeEventListener("blur", onBlur);
      view.contentDOM.removeEventListener("focusout", onBlur);
      window.removeEventListener("blur", onBlur);
      signal.removeEventListener("abort", onAbort);
      resumeKeys?.();
      dismissStatus();
      resolve(key);
    };
    const onAbort = () => finish(null);
    const onBlur = () => finish(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.key === "Process") return;
      if (BARE_EDITOR_MODIFIERS.has(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      finish(event.key);
    };
    try {
      // The IDE keymap listens on the window before the editor sees a key; pause it
      // so Escape, Enter and Backspace come back instead of running a workbench action.
      resumeKeys = suspendKeyboardDispatch();
      document.addEventListener("keydown", onKeyDown, true);
      view.contentDOM.addEventListener("blur", onBlur);
      view.contentDOM.addEventListener("focusout", onBlur);
      window.addEventListener("blur", onBlur);
      signal.addEventListener("abort", onAbort, { once: true });
    } catch (error) {
      finish(null);
      console.warn("read-key prompt failed", error);
    }
  });
}

/** The user's answer in the shape `plugin_answer_prompt` takes: `null` when dismissed. */
async function askUser(
  pluginId: string,
  promptId: string,
  prompt: Prompt,
  signal: AbortSignal,
): Promise<string[] | null> {
  switch (prompt.kind) {
    case "pickFile":
    case "pickDirectory": {
      if (signal.aborted) return null;
      try {
        let path: string | null;
        if (prompt.kind === "pickDirectory") {
          path = await choosePath(
            { directory: true, title: prompt.title, defaultPath: prompt.initial ?? undefined },
            signal,
          );
        } else {
          const options = { title: prompt.title, filters: prompt.filters };
          path = prompt.save
            ? await chooseSavePath({ ...options, defaultPath: prompt.name ?? undefined }, signal)
            : await choosePath({ ...options, directory: false }, signal);
        }
        if (signal.aborted) return null;
        return path ? [ipcPath(path)] : null;
      } catch (error) {
        if (!signal.aborted)
          notifications().notify({
            level: "error",
            title: prompt.kind === "pickDirectory" ? tx("Cannot choose a directory") : tx("Cannot choose a file"),
            body: String(error),
          });
        return null;
      }
    }
    case "searchPick": {
      let sequence = 0;
      const backend = pluginsBackend();
      return pickItems({
        title: prompt.title,
        items: prompt.items,
        multiple: prompt.multiple,
        verbatim: true,
        signal,
        search: async (text, cursor, signal) => {
          const request = ++sequence;
          const cancel = () => void backend.pickerAction(promptId, { kind: "cancel", request }).catch(() => {});
          signal.addEventListener("abort", cancel, { once: true });
          try {
            const page = await backend.pickerAction(promptId, { kind: "search", request, text, cursor });
            if (!page) throw new Error(tx("Search failed"));
            return page;
          } finally {
            signal.removeEventListener("abort", cancel);
          }
        },
      });
    }
    case "quickPick": {
      // A plugin asks for a pick precisely so the user can choose from what it searched; the
      // list is often longer than a screen, and even a short one is easier to narrow than to
      // arrow through. So the field is always there, not gated on the item count.
      if (prompt.anchor && !prompt.multiple) {
        const anchored = await anchoredPick(prompt, signal);
        if (anchored) return anchored.answer;
      }
      return pickItems({
        title: prompt.title,
        items: prompt.items,
        multiple: prompt.multiple,
        signal,
        verbatim: true,
        filter: true,
      });
    }
    case "input": {
      const text = await promptInput({
        title: prompt.prompt,
        initial: prompt.value ?? "",
        validate: () => null,
        keepWhitespace: true,
        multiline: prompt.multiline,
        signal,
        verbatim: true,
      });
      return text === null ? null : [text];
    }
    case "readKey": {
      const pluginName = usePlugins.getState().plugins.find((p) => p.id === pluginId)?.name ?? pluginId;
      const key = await readEditorKey(pluginName, signal);
      return key === null ? null : [key];
    }
    case "confirm":
      return (await confirm({ title: prompt.title, message: prompt.message, ok: tx("OK"), signal, verbatim: true }))
        ? []
        : null;
    case "message": {
      const result = await ask({
        title: prompt.title,
        body: prompt.message,
        presentation: "message",
        icon: prompt.level,
        cancel: false,
        buttons: [{ id: "ok", label: tx("OK"), primary: true }],
        signal,
        verbatim: true,
      });
      return result.button === "ok" ? [] : null;
    }
    case "netPermission":
    case "programChanged":
    case "programPermission":
      return askPluginPermission(pluginId, prompt, signal);
  }
}

async function answerPrompt(promptId: string, prompt: Prompt, pluginId: string) {
  const controller = new AbortController();
  openPrompts.set(promptId, controller);
  const answer = await askUser(pluginId, promptId, prompt, controller.signal);
  openPrompts.delete(promptId);
  if (controller.signal.aborted) return;
  const backend = pluginsBackend();
  if (prompt.kind === "searchPick") {
    await backend.pickerAction(promptId, { kind: "finish", keys: answer }).catch(() => {});
  } else {
    await backend.answerPrompt(promptId, answer).catch(() => {});
  }
}

/** Answers a plugin's request to this window's Commit view (`commit` API). */
async function answerCommit(requestId: string, request: CommitRequest) {
  const commit = maybeCommitService();
  let answer: CommitAnswer;
  try {
    if (request.kind === "selection") {
      const selection = commit ? await commit.selection() : null;
      answer = selection ? { kind: "selection", selection } : { kind: "noRepository" };
    } else if (!commit) {
      answer = { kind: "noRepository" };
    } else {
      answer = commit.setMessage(request.revision, request.message) ? { kind: "done" } : { kind: "stale" };
    }
  } catch {
    // The selection could not be read (e.g. a file vanished): the plugin sees a stale draft.
    answer = { kind: "stale" };
  }
  await pluginsBackend()
    .answerCommit(requestId, answer)
    .catch(() => {});
}

/**
 * Reads this machine's clipboard for a plugin command the user ran (`ui.read-clipboard`). A remote
 * window's plugin runs on its server, so the user confirms first. A read that fails is reported, not
 * sent as an empty clipboard.
 */
async function answerClipboard(requestId: string, pluginId: string) {
  const controller = new AbortController();
  openPrompts.set(requestId, controller);
  let answer: ClipboardAnswer;
  try {
    if (isRemoteWindow() && !(await confirmRemoteClipboardRead(pluginId, controller.signal))) {
      answer = { kind: "refused" };
    } else {
      const [text, png] = await Promise.allSettled([readClipboardPlainText(), readClipboardPng()]);
      const plain = (text.status === "fulfilled" && text.value) || null;
      const image = png.status === "fulfilled" ? png.value : null;
      // Either kind read is an answer; nothing read and a failure is not an empty clipboard.
      if (text.status === "rejected" && !image) throw text.reason;
      if (png.status === "rejected" && !plain) throw png.reason;
      answer = { kind: "content", text: plain, png: image };
    }
  } catch (error) {
    answer = { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  }
  openPrompts.delete(requestId);
  if (controller.signal.aborted) return;
  await pluginsBackend()
    .answerClipboard(requestId, answer)
    .catch(() => {});
}

/** IDE actions taking a structured argument; plugins pass it as a JSON object string. */
const JSON_ARG_ACTIONS: Record<string, true> = {
  "find.inPath": true,
  "find.replaceInPath": true,
};

function actionArgument(id: string, arg: unknown): unknown {
  if (typeof arg !== "string" || !JSON_ARG_ACTIONS[id]) return arg;
  try {
    const parsed: unknown = JSON.parse(arg);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : arg;
  } catch {
    return arg;
  }
}

async function answerCommand(e: Extract<PluginEvent, { type: "executeCommand" }>) {
  let answer: CommandAnswer;
  try {
    const command = usePlugins
      .getState()
      .ui.find((c) => c.point === "commands" && e.id === `plugin.${c.pluginId}.${(c.decl as { id: string }).id}`);
    if (command) {
      const value = await pluginsBackend().runCommand(
        command.pluginId,
        (command.decl as { id: string }).id,
        e.arg,
        editorContext(),
        [],
        undefined,
        e.chain,
      );
      answer = { kind: "value", value };
    } else if (getAction(e.id)) {
      await executeActionOrThrow(e.id, actionArgument(e.id, e.arg));
      answer = { kind: "value", value: null };
    } else answer = { kind: "notFound" };
  } catch (error) {
    answer = { kind: "failed", value: error instanceof Error ? error.message : String(error) };
  }
  await pluginsBackend()
    .answerCommand(e.requestId, answer)
    .catch(() => {});
}

/**
 * Shows a plugin's `pick-at` list at the gutter edge of `line` of `path` when that
 * editor is visible, resolving with the chosen key (or `null` when dismissed).
 * Returns `null` without opening when no visible editor shows `path` or the line
 * is out of range, so the caller falls back to the centred `pick`.
 */
function anchoredPick(
  prompt: Extract<Prompt, { kind: "quickPick" }>,
  signal: AbortSignal,
): Promise<{ answer: string[] | null } | null> {
  const anchor = prompt.anchor;
  if (!anchor) return Promise.resolve(null);
  const editor = editorsFor(anchor.path)[0];
  if (!editor) return Promise.resolve(null);
  const view = editor.view;
  const doc = view.state.doc;
  if (anchor.line >= doc.lines) return Promise.resolve(null);
  const docLine = doc.line(anchor.line + 1);
  const coords = view.coordsAtPos(docLine.from);
  // Opened by a gutter button's action on this line: the list drops down from that button.
  const button = gutterButtonRect(view, anchor.line);
  const x =
    button?.left ??
    view.dom.querySelector<HTMLElement>(".cm-gutters")?.getBoundingClientRect().left ??
    coords?.left ??
    view.dom.getBoundingClientRect().left;
  let y: number;
  if (button) {
    y = button.bottom;
  } else if (coords) {
    y = coords.bottom + 2;
  } else {
    // The line is outside the rendered viewport: clamp to the visible content edge
    // instead of falling back to the top of the window. Decide above/below from the
    // lines CodeMirror currently renders (viewport.from/to), not from screen pixels.
    const visible = view.contentDOM.getBoundingClientRect();
    const firstRendered = doc.lineAt(view.viewport.from).number;
    const lastRendered = doc.lineAt(view.viewport.to).number;
    y =
      docLine.number <= firstRendered ? visible.top : docLine.number > lastRendered ? visible.bottom - 2 : visible.top;
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string[] | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve({ answer: value });
    };
    const onAbort = () => finish(null);
    if (signal.aborted) {
      finish(null);
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    openPopup({
      kind: "list",
      anchor: { x, y },
      title: prompt.title,
      compact: !!button,
      items: prompt.items.map((item) => ({
        id: item.key,
        label: item.label,
        detail: item.description ?? undefined,
        run: () => finish([item.key]),
      })),
      // A chosen row closes the popup before it runs, so let `run` answer first.
      onClose: () => queueMicrotask(() => finish(null)),
    });
  });
}

/** Handles the runtime UI events; returns whether `e` was one. */
export function handleRuntimeEvent(e: PluginEvent): boolean {
  switch (e.type) {
    case "runTargetsChanged":
      void refreshRunTargets().catch(() => {});
      return true;
    case "decorationsChanged":
      setPluginDecorations(e.pluginId, e.sets);
      return true;
    case "consoleRulesChanged":
      setPluginConsoleRules(e.pluginId, e.rules);
      return true;
    case "openDatabaseConsole":
      if (e.sql) void maybeDatabaseService()?.openConsoleWith(e.sourceId, e.sql, e.schema ?? undefined);
      else void maybeDatabaseService()?.openConsole(e.sourceId, e.schema ?? undefined);
      return true;
    case "openDatabaseTable":
      maybeDatabaseService()?.openTableData(e.sourceId, e.schema, e.table, e.catalog ?? undefined);
      return true;
    case "openAgentTask":
      maybeAgentsService()?.openTaskWithPrompt(e.taskId, e.prompt);
      return true;
    case "consoleLinksChanged":
      setPluginConsoleLinks(e.pluginId, e.rules);
      return true;
    case "conflictResolved":
      notifyMergeResolved(e.path);
      return true;
    case "editorOpen": {
      const r = e.selection;
      if (e.asText || r) selectTextBottomTabForPath(e.path);
      void maybeEditorService()?.openFile(e.path, {
        focus: true,
        selection: r ? { line: r.start.line, col: r.start.col, endLine: r.end.line, endCol: r.end.col } : undefined,
        ...(e.asText ? { asText: true } : {}),
      });
      return true;
    }
    case "editorRanges": {
      for (const editor of editorsFor(e.path)) {
        const doc = editor.view.state.doc;
        const ranges = e.ranges.map((r) => {
          if (r.start.line >= doc.lines || r.end.line >= doc.lines) return null;
          const start = doc.line(r.start.line + 1),
            end = doc.line(r.end.line + 1);
          if (r.start.col > start.length || r.end.col > end.length) return null;
          return EditorSelection.range(start.from + r.start.col, end.from + r.end.col);
        });
        if (!ranges.length || ranges.some((r) => r == null)) continue;
        const valid = ranges.filter((r) => r != null);
        if (e.reveal) editor.view.dispatch({ effects: EditorView.scrollIntoView(valid[0]!, { y: "center" }) });
        else editor.view.dispatch({ selection: EditorSelection.create(valid) });
      }
      return true;
    }
    case "executeCommand":
      void answerCommand(e);
      return true;
    case "contextChanged":
      refreshContextKeys();
      return true;
    case "httpEnvironmentChanged": {
      const httpEnv = maybeHttpClientEnvironmentService();
      if (!httpEnv) return true;
      const activePath = useEditorRegistry.getState().active?.ctx.path ?? null;
      const targetPath =
        e.path ?? (activePath && (activePath.endsWith(".http") || activePath.endsWith(".rest")) ? activePath : null);
      // Without a path, only the active `.http` editor, as `set-http-environment` documents.
      if (targetPath && (httpEnv.environmentsByFile()[targetPath] ?? null) !== (e.environment ?? null))
        httpEnv.setEnvironment(targetPath, e.environment ?? null);
      return true;
    }
    case "windowStatusItemChanged":
      setStatusItem(e.pluginId, e.id, e.item, true);
      return true;
    case "statusItemChanged":
      setStatusItem(e.pluginId, e.id, e.item);
      return true;
    case "taskStarted":
    case "taskProgress":
    case "taskEnded":
      onTaskEvent(e);
      return true;
    case "subscriptionsChanged":
      refreshEventKinds();
      return true;
    case "websocketReady":
      post({ kind: "websocketReady", value: { pluginId: e.pluginId, connection: e.connection } });
      return true;
    case "viewChanged":
      bumpView(e.pluginId, e.view);
      return true;
    case "viewMessage":
      deliverViewMessage(e.pluginId, e.view, e.message);
      return true;
    case "windowRequest":
      void handleWindowRequest(e);
      return true;
    case "contentTabReply":
      handleContentTabReplyText(
        e.pluginId,
        JSON.stringify({
          op: "content-tab-reply",
          requestId: e.requestId,
          ...JSON.parse(JSON.stringify(e.reply), (_k, v: unknown) => (v === null ? undefined : v)),
        }),
      );
      return true;
    case "openReviewDiff":
      openPluginReviewDiff(e);
      return true;
    case "openDiff":
      try {
        const { diff, fileName, at } = e;
        openPluginDiffRequest(
          {
            ...diff,
            at: at ?? undefined,
            leftLabel: diff.leftLabel ?? undefined,
            rightLabel: diff.rightLabel ?? undefined,
            title: diff.title ?? undefined,
            fileName: fileName ?? undefined,
          },
          (diff.left?.length ?? 0) + (diff.right?.length ?? 0),
        );
      } catch (err) {
        console.warn(`plugin ${e.pluginId} diff:`, err);
      }
      return true;
    case "openTerminal":
      // The program was approved (`process:`) and verified by the host. Its tab stays when it
      // ends: a program that prints and exits would otherwise take its output with it.
      void executeAction("terminal.runCommand", {
        program: e.program,
        args: e.args,
        name: e.title,
        cwd: e.cwd,
        keepOpen: true,
      });
      return true;
    case "outputChanged":
      setPluginOutput(e.pluginId, e.channel, e.text);
      return true;
    case "revealOutput":
      setPluginOutput(e.pluginId, e.channel, e.text);
      void maybeEditorService()?.openInput({
        kind: PLUGIN_LOG_EDITOR_KIND,
        key: `pluginOutput:${JSON.stringify([e.pluginId, e.channel])}`,
        data: {
          pluginId: e.pluginId,
          view: "",
          key: e.channel,
          title: tx`Output: ${e.channel}`,
          program: "",
          args: [],
          toggles: [],
          origin: "output",
        } satisfies PluginLogEditorData,
      });
      return true;
    case "openLogTab":
      void maybeEditorService()?.openInput({
        kind: PLUGIN_LOG_EDITOR_KIND,
        key: `pluginLog:${JSON.stringify([e.pluginId, "", e.key])}`,
        data: {
          pluginId: e.pluginId,
          view: "",
          key: e.key,
          title: e.title,
          program: e.log.program,
          args: e.log.args,
          toggles: e.log.toggles,
          origin: "code",
        } satisfies PluginLogEditorData,
      });
      return true;
    case "openWebTab": {
      upsertWebTab(e.pluginId, e.tab, e.iconSvg);
      const edge =
        e.tab.placement === "splitLeft"
          ? "left"
          : e.tab.placement === "splitRight"
            ? "right"
            : e.tab.placement === "splitBottom"
              ? "bottom"
              : undefined;
      const beside =
        e.tab.placement === "besideLeft"
          ? "left"
          : e.tab.placement === "besideRight"
            ? "right"
            : e.tab.placement === "besideBottom"
              ? "bottom"
              : undefined;
      void maybeEditorService()?.openInput(
        {
          kind: PLUGIN_WEB_TAB_EDITOR_KIND,
          key: webTabInputKey(e.pluginId, e.tab.tabId, e.tab.key),
          data: webTabInputData(e.pluginId, e.tab),
        },
        beside ? { focus: e.tab.focus, beside, singleton: true, refreshData: true } : { focus: e.tab.focus, edge },
      );
      return true;
    }
    case "updateWebTab":
      patchWebTab(e.pluginId, e.tabId, e.key, e.patch, e.iconSvg);
      return true;
    case "closeWebTab":
      void maybeEditorService()?.closeInput?.(webTabInputKey(e.pluginId, e.tabId, e.key));
      return true;
    case "webTabMessage":
      deliverWebTabMessage(e.pluginId, e.tabId, e.key, e.message);
      return true;
    case "openLocation":
      selectTextBottomTabForPath(e.path);
      void maybeEditorService()?.openFile(e.path, { selection: { line: e.line, col: e.column }, focus: true });
      return true;
    case "copyToClipboard":
      if (isRemoteWindow()) void copyRemoteText(e.pluginId, e.text);
      else void writeClipboardText(e.text);
      return true;
    case "openProject":
      void executeAction("file.openProjectPath", { path: e.path, newWindow: e.newWindow });
      return true;
    case "openUrl":
      if (isRemoteWindow()) void openRemoteUrl(e.pluginId, e.url);
      else void openExternalUrl(e.url);
      return true;
    case "commitRequested":
      void answerCommit(e.requestId, e.request);
      return true;
    case "clipboardRequested":
      void answerClipboard(e.requestId, e.pluginId);
      return true;
    case "revealView":
      if (
        !openPluginDialog(e.pluginId, e.view, e.anchor ?? null) &&
        !revealCustomEditorTab(e.pluginId, e.view) &&
        !revealWindowView(e.pluginId, e.view)
      )
        deferPluginDialog(e.pluginId, e.view);
      return true;
    case "viewBadgeChanged":
      viewBadgesRevision++;
      setViewBadge(e.pluginId, e.view, e.badge);
      return true;
    case "openSettings":
      openPluginSettings(e.pluginId, e.page ?? null, e.permissions);
      return true;
    default:
      return handlePluginRequest(e);
  }
}

/**
 * What a plugin asks of the window that ran its command: the balloon it reports with, or an
 * answer to its question. The Settings window mounts only this (`settingsPages.ts`) — a
 * settings-page action needs it and nothing else of the workbench runtime.
 */
export function handlePluginRequest(e: PluginEvent): boolean {
  switch (e.type) {
    case "notification": {
      const plugin = usePlugins.getState().plugins.find((p) => p.id === e.pluginId);
      const name = plugin?.name ?? e.pluginId;
      const title = e.title || name;
      const icon = e.level === "info" && plugin?.icon ? pluginIconName(e.pluginId, plugin.icon) : undefined;
      notifications().notify({
        // Not a key: a plugin's next notification with this title must not replace this one.
        muteId: `plugins:${e.pluginId}:${title}`,
        group: "plugins",
        level: e.level,
        ...(icon ? { icon } : {}),
        title,
        body: e.body || undefined,
        verbatim: true,
        actions: e.actions.map((a) => ({
          label: a.label,
          run: () => void runPluginCommand(e.pluginId, a.command, a.argument),
        })),
      });
      return true;
    }
    case "failureNotice": {
      const state = usePlugins.getState();
      const plugin = state.plugins.find((p) => p.id === e.pluginId);
      const name = plugin?.name || e.pluginName || e.pluginId;
      const reason = e.failure.summary || e.failure.detail;
      const target = resolveReportTarget(
        plugin ?? { id: e.pluginId, source: "installed", homepage: null },
        state.market,
      );
      const isRollback = e.failure.kind === "updateRollback" && !!e.restoredVersion;
      const level = e.disabled ? "error" : "warning";
      const title = isRollback
        ? tx`${name} update rolled back`
        : e.disabled
          ? tx`Plugin “${name}” was disabled`
          : tx`Plugin “${name}” crashed`;
      const version = e.failure.version;
      const restored = e.restoredVersion ?? "";
      const body = isRollback
        ? tx`${name} ${version} failed to start (${reason}); version ${restored} was restored.`
        : e.disabled
          ? reason
          : tx`${reason}\nIt restarts the next time it is needed.`;
      const actions: Array<{ label: string; run: () => void }> = [];
      if (e.failure.reportable && target) {
        actions.push({
          label: tx("Report to Author…"),
          run: () =>
            openPluginIssueReport({
              pluginId: e.pluginId,
              pluginName: name,
              failure: e.failure,
              target,
            }),
        });
      }
      actions.push({
        label: tx("Show Plugins"),
        run: () => void executeAction("plugins.settings"),
      });
      notifications().notify({
        muteId: `plugins:${e.pluginId}:failure:${e.failure.kind}:${e.disabled ? "disabled" : "notice"}`,
        group: "plugins",
        level,
        title,
        body: body || undefined,
        actions,
      });
      return true;
    }
    case "promptRequested":
      void answerPrompt(e.promptId, e.prompt, e.pluginId);
      return true;
    case "promptClosed":
      openPrompts.get(e.promptId)?.abort();
      openPrompts.delete(e.promptId);
      return true;
    case "promptWaiting":
      bringWindowToFront();
      return true;
    default:
      return false;
  }
}

/** A remote window's plugin code runs on its server: what it opens here, the user confirms first. */
async function openRemoteUrl(pluginId: string, url: string) {
  if (isOpenable(url) && (await confirmRemoteOpen(pluginId, url))) {
    await openExternalUrl(url);
  }
}

/** A remote window's plugin code runs on its server: what it copies here, the user confirms first. */
async function copyRemoteText(pluginId: string, text: string) {
  if (await confirmRemoteCopy(pluginId, text)) await writeClipboardText(text).catch(() => {});
}

/** Another window ran a command of a plugin whose prompt is open here: show this window. */
function bringWindowToFront() {
  if (!isTauri()) return;
  void import("@tauri-apps/api/window")
    .then(async ({ getCurrentWindow }) => {
      const w = getCurrentWindow();
      if (await w.isMinimized()) await w.unminimize();
      await w.setFocus();
    })
    .catch(() => undefined);
}

/**
 * The backend refuses the event kinds and status items until this window's
 * project is open and trusted (`authorize_command`), but startup asks before
 * that: ask again when it changes. Any new project object counts, even with the same
 * root and trust: connecting another backend publishes one and changes where calls go.
 */
function refreshOnProjectChange(): () => void {
  return useProject.subscribe((s, prev) => {
    if (s.project === prev.project) return;
    statusRevision++;
    viewBadgesRevision++;
    globalStatus.clear();
    windowStatus.clear();
    usePluginStatusItems.setState({ items: new Map() });
    clearViewBadges();
    clearPendingViewMessages();
    clearDiffReviews();
    clearWebTabs();
    clearPendingWebTabMessages();
    refreshEventKinds();
    refreshStatusItems();
    refreshViewBadges();
    refreshContextKeys();
  });
}

function watchServerPrograms() {
  const seen = new Map<string, string>();
  const controller = new AbortController();
  const { signal } = controller;
  const off = onIdeEvent("pluginServerLaunchFailed", async ({ pluginId, program }) => {
    const backend = pluginsBackend();
    const key = JSON.stringify([pluginId, program]);
    try {
      const file = await backend.program(pluginId, program, "global");
      if (signal.aborted || file?.kind !== "changed" || seen.get(key) === file.revision) return;
      seen.set(key, file.revision);
      const name = usePlugins.getState().plugins.find((p) => p.id === pluginId)?.name ?? pluginId;
      notifications().notify({
        group: "plugins",
        level: "warning",
        key,
        title: tx`${program} changed since you approved it.`,
        body: name,
        actions: [
          {
            label: tx("Review"),
            run: async () => {
              if (signal.aborted || !(await confirmProgramChange(name, file.change, signal))) return;
              try {
                await backend.reapproveProgram(pluginId, program, "global", file.revision);
              } catch (error) {
                seen.delete(key);
                notifications().notify({
                  group: "plugins",
                  level: "error",
                  title: tx("Approve plugin executable"),
                  body: String(error),
                });
              }
            },
          },
        ],
      });
    } catch (error) {
      console.warn("Cannot inspect plugin language server", error);
    }
  });
  return () => {
    controller.abort();
    off();
  };
}

export function startRuntimeUi(): () => void {
  const stopParser = providePluginTestParser((config, chunk) => pluginsBackend().parseTestResults(config, chunk));
  const disposers = [
    startRunTargets(),
    watchServerPrograms(),
    stopParser,
    providePluginTestSelector((config, tests) => pluginsBackend().selectTests(config, tests)),
    projectStatusItems(),
    trackWorkbenchEvents(),
    refreshOnProjectChange(),
    onProjectViewExpanded(postProjectTreeExpanded),
    onBuildSynced((tool, ok) => {
      if (wanted.has("build-synced")) post({ kind: "buildSynced", value: { tool, ok } });
    }),
    onJavaClassesRedefined((value) => {
      if (wanted.has("java-classes-redefined")) post({ kind: "javaClassesRedefined", value });
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}

async function handleWindowRequest(e: Extract<PluginEvent, { type: "windowRequest" }>) {
  const r = e.request;
  if (r.kind === "revisionComparison") {
    let answer: CommandAnswer;
    try {
      const { project, opening } = useProject.getState();
      if (opening || r.project !== project?.root) throw new Error(tx("Could not open comparison"));
      openRevisionComparison(r.comparison);
      answer = { kind: "value", value: null };
    } catch (error) {
      answer = { kind: "failed", value: String(error) };
    }
    await pluginsBackend()
      .answerCommand(e.requestId, answer)
      .catch((error) => console.warn("cannot answer revision comparison request", error));
    return;
  }
  try {
    if (r.kind === "databaseConnect") {
      if (!getAction("db.pluginConnect")) throw new Error(tx("Database service unavailable"));
      await executeActionOrThrow("db.pluginConnect", r.id);
      await pluginsBackend().answerCommand(e.requestId, { kind: "value", value: null });
      return;
    }
    if (r.kind === "contentTab") {
      const raw = JSON.parse(JSON.stringify(r.tab), (_k, v: unknown) => (v === null ? undefined : v)) as object;
      const data = contentTabData(e.pluginId, WASM_CONTENT_VIEW, raw, JSON.stringify(raw).length);
      const editor = maybeEditorService();
      if (!editor) throw new Error("Editor unavailable");
      await editor.openInput({
        kind: PLUGIN_CONTENT_EDITOR_KIND,
        key: contentTabKey(e.pluginId, WASM_CONTENT_VIEW, data.key),
        ...(data.session ? { skipReopen: true } : {}),
        data,
      });
      await pluginsBackend().answerCommand(e.requestId, { kind: "value", value: null });
      return;
    }
    if (r.kind === "stopRun") {
      if (!getAction("run.pluginStop")) throw new Error("Run service unavailable");
      await executeActionOrThrow("run.pluginStop", { id: r.id });
      if (e.requestId) await pluginsBackend().answerCommand(e.requestId, { kind: "value", value: null });
      return;
    }
    if (r.kind === "attachDebugger") {
      if (!getAction("run.pluginAttach")) throw new Error("Run service unavailable");
      await executeActionOrThrow("run.pluginAttach", {
        run: r.run,
        kind: r.debugger,
        port: r.port,
        timeoutMs: r.timeoutMs,
        module: r.module,
      });
      if (e.requestId) await pluginsBackend().answerCommand(e.requestId, { kind: "value", value: null });
      return;
    }
    if (r.kind === "upsertRunConfiguration") {
      if (!getAction("run.pluginUpsert")) throw new Error("Run service unavailable");
      let savedId = "";
      await executeActionOrThrow("run.pluginUpsert", {
        pluginId: e.pluginId,
        draft: r.draft,
        onSaved: (id: string) => {
          savedId = id;
        },
      });
      if (e.requestId) await pluginsBackend().answerCommand(e.requestId, { kind: "value", value: savedId });
      return;
    }
    if (r.kind === "openEditConfigurations") {
      if (!getAction("run.editConfigs")) throw new Error("Run service unavailable");
      await executeActionOrThrow("run.editConfigs", r.configId ?? undefined);
      if (e.requestId) await pluginsBackend().answerCommand(e.requestId, { kind: "value", value: null });
      return;
    }
    if (r.kind === "mavenReload") {
      if (!getAction("maven.reload")) throw new Error("Maven service unavailable");
      await executeActionOrThrow("maven.reload");
      if (e.requestId) await pluginsBackend().answerCommand(e.requestId, { kind: "value", value: null });
      return;
    }
    if (r.kind === "mavenRun") {
      if (!getAction("maven.pluginRun")) throw new Error("Maven service unavailable");
      await executeActionOrThrow("maven.pluginRun", {
        pom: r.pom,
        goals: r.goals,
        debug: r.debug,
        name: r.name ?? undefined,
        saveConfiguration: r.saveConfiguration,
      });
      if (e.requestId) await pluginsBackend().answerCommand(e.requestId, { kind: "value", value: null });
      return;
    }
    const finish = (status: number | null, stopped: boolean) => {
      if (r.kind === "run") void pluginsBackend().finishOperation(r.operation, status, stopped);
      else if (stopped) void pluginsBackend().closeTerminalSession(r.operation);
    };
    if (r.kind === "run") {
      if (!getAction("run.pluginStart")) throw new Error("Run service unavailable");
      await executeActionOrThrow("run.pluginStart", { config: r.config, debug: r.debug, onExit: finish });
    } else {
      if (!getAction("terminal.pluginSession")) throw new Error("Terminal service unavailable");
      await executeActionOrThrow("terminal.pluginSession", {
        ...r,
        onExit: finish,
        spawn: (cols: number, rows: number, output: import("@tauri-apps/api/core").Channel<string>) =>
          pluginsBackend().terminalSessionSpawn(r.operation, cols, rows, output),
      });
    }
    if (e.requestId) await pluginsBackend().answerCommand(e.requestId, { kind: "value", value: null });
  } catch (error) {
    if (r.kind === "run") await pluginsBackend().finishOperation(r.operation, null, false);
    if (e.requestId) await pluginsBackend().answerCommand(e.requestId, { kind: "failed", value: String(error) });
  }
}
