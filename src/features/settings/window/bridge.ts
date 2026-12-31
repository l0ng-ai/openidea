/**
 * Settings window ↔ its project window.
 *
 * Settings live in a separate window `settings-<parent>` (see
 * src-tauri/src/windows.rs) that only runs the settings pages (a native
 * child of the parent on macOS/Linux; top-level on Windows so DWM paints
 * its shadow). The action
 * registry stays in the project window: it sends the settings window a
 * description of every action (Keymap page, links that run actions) and runs
 * the actions the settings window forwards.
 */
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { Sdk } from "@/bindings";
import { allActions, executeAction, getAction, registerActions, useActions, type Action } from "@/platform/actions";
import { t } from "@/platform/i18n";
import { isTauri } from "@/platform/ipc";
import { basename, useProject } from "@/platform/project";
import {
  editorService,
  maybeEditorService,
  notifications,
  provideEditorService,
  runConfigTypes,
  useRunConfigTypes,
  type EditorInput,
  type EditorService,
  type OpenOptions,
  type RunConfigTypeContribution,
} from "@/workbench/contributions";
import { recordNotification, useNotifications, type NotificationLevel } from "@/workbench/notificationStore";
import { cancelTask, describeMirroredTask, mirrorTasks, useTasks, type MirroredTask } from "@/workbench/tasks";

const SETTINGS_PREFIX = "settings-";
const REQUEST_ACTIONS = "openidea://settings/request-actions";
const ACTIONS = "openidea://settings/actions";
const REQUEST_RUN_TYPES = "openidea://settings/request-run-types";
const RUN_TYPES = "openidea://settings/run-types";
const EXEC = "openidea://settings/exec";
const OPEN_FILE = "openidea://settings/open-file";
const OPEN_INPUT = "openidea://settings/open-input";
const NOTIFY = "openidea://settings/notify";
const TASKS = "openidea://settings/tasks";
const CANCEL_TASK = "openidea://settings/cancel-task";
const PYTHON_VENV_CREATED = "openidea://settings/python-venv-created";
/** Download progress arrives many times a second; the parent's status bar needs a few. */
const TASKS_EVERY_MS = 100;

export interface CreatedPythonVenvPayload {
  sdk: Sdk;
  root: string;
  savedGlobalList: boolean;
  savedInterpreterScope: "global" | "project" | null;
  updatedProjectInterpreter: boolean;
}

export type ActionInfo = Pick<
  Action,
  | "id"
  | "title"
  | "category"
  | "description"
  | "icon"
  | "when"
  | "keyWhen"
  | "sharedKeyWhen"
  | "keywords"
  | "verbatim"
  | "hidden"
  | "keymap"
>;

/**
 * What a notification carries across the window boundary: its text and where it
 * belongs. A React body and the buttons that run in the showing window cannot
 * cross, so a notification with a rich body is not forwarded at all.
 */
export interface ForwardedNotification {
  level: NotificationLevel;
  title: string;
  body?: string;
  group: string;
  key?: string;
  muteId?: string;
  icon?: string;
  verbatim?: boolean;
  suppressGroupAction?: boolean;
  time: number;
}

function currentLabel(): string | null {
  if (!isTauri()) return null;
  try {
    return getCurrentWebviewWindow().label;
  } catch {
    return null;
  }
}

/** The parent's label when this webview is a settings window. */
export function settingsWindowParent(label = currentLabel()): string | null {
  return label?.startsWith(SETTINGS_PREFIX) ? label.slice(SETTINGS_PREFIX.length) : null;
}

/**
 * Settings window side: forwards an action directly to the parent project window
 * without waiting for the initial action-proxy sync.
 */
export function forwardActionToParent(id: string, arg?: unknown): boolean {
  const parent = settingsWindowParent();
  if (!parent) return false;
  void emitTo(parent, EXEC, { id, arg }).catch(() => {});
  return true;
}

/**
 * Project window side: informs an open standalone Settings window that a background
 * Python environment creation succeeded so its interpreter list updates immediately.
 */
export function notifySettingsPythonVenvCreated(payload: CreatedPythonVenvPayload): void {
  const label = currentLabel();
  if (!label || settingsWindowParent(label)) return;
  void emitTo(SETTINGS_PREFIX + label, PYTHON_VENV_CREATED, payload).catch(() => {});
}

/** Settings window side: listens for Python environments created by the parent project window. */
export function installPythonVenvListener(onCreated: (payload: CreatedPythonVenvPayload) => void): () => void {
  return listen<CreatedPythonVenvPayload>(PYTHON_VENV_CREATED, onCreated);
}

export function describeActions(actions: Iterable<Action> = allActions()): ActionInfo[] {
  return [...actions].map(
    ({ id, title, category, description, icon, when, keyWhen, sharedKeyWhen, keywords, verbatim, hidden, keymap }) => ({
      id,
      title,
      category,
      description,
      icon,
      when,
      keyWhen,
      sharedKeyWhen,
      keywords,
      verbatim,
      hidden,
      keymap,
    }),
  );
}

function listen<T>(event: string, handler: (payload: T) => void, onReady?: () => void): () => void {
  let disposed = false;
  let off: (() => void) | undefined;
  void getCurrentWebviewWindow()
    .listen<T>(event, ({ payload }) => handler(payload))
    .then((u) => {
      if (disposed) return u();
      off = u;
      onReady?.();
    });
  return () => {
    disposed = true;
    off?.();
  };
}

async function focusCurrentWindow(): Promise<void> {
  const win = getCurrentWebviewWindow();
  await win.unminimize?.().catch(() => {});
  await win.show?.().catch(() => {});
  await win.setFocus?.().catch(() => {});
}

async function openFileInParent(path: string, options?: OpenOptions): Promise<void> {
  const { project, lightEdit } = useProject.getState();
  if (project || lightEdit) {
    await editorService().openFile(path, options);
    if (options?.focus !== false) await focusCurrentWindow();
    return;
  }
  await executeAction("file.openPaths", [path]);
  if (options?.focus !== false && (useProject.getState().project || useProject.getState().lightEdit)) {
    await focusCurrentWindow();
  }
}

export function openFileFromSettings(path: string, options?: OpenOptions) {
  void openFileInParent(path, options).catch((error: unknown) => {
    notifications().notify({
      level: "error",
      title: t("app.window.openFailed", { name: basename(path) }),
      body: error instanceof Error ? error.message : String(error),
      key: `app.open:${path}`,
    });
  });
}

async function openInputInParent(input: EditorInput, options?: OpenOptions): Promise<void> {
  if (input.kind === "file" && input.path) {
    return openFileInParent(input.path, options);
  }
  await editorService().openInput(input, options);
  if (options?.focus !== false) await focusCurrentWindow();
}

export type RunTypeInfo = Pick<RunConfigTypeContribution, "id" | "label" | "icon">;

/** The standalone Settings window does not activate Run or load its configuration forms. */
export function listenRunConfigTypes(onTypes: (types: RunTypeInfo[]) => void) {
  const parent = settingsWindowParent();
  if (!parent) return;
  return listen(RUN_TYPES, onTypes, () => void emitTo(parent, REQUEST_RUN_TYPES, null).catch(() => {}));
}

/** Project window side: serves the action list, runs forwarded actions, and opens requested editors. */
export function installSettingsHost(): () => void {
  const label = currentLabel();
  if (!label || settingsWindowParent(label)) return () => {};
  const target = SETTINGS_PREFIX + label;
  const mirrored = `${target}:`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = () => void emitTo(target, ACTIONS, describeActions()).catch(() => {});
  const sendRunTypes = () => {
    const types = runConfigTypes().map(({ id, label, icon }) => ({ id, label, icon }));
    void emitTo(target, RUN_TYPES, types).catch(() => {});
  };
  let offRunTypes: (() => void) | undefined;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(send, 100);
  };
  const disposers = [
    listen<null>(REQUEST_ACTIONS, send),
    listen<null>(REQUEST_RUN_TYPES, () => {
      offRunTypes ??= useRunConfigTypes.subscribe(sendRunTypes);
      sendRunTypes();
    }),
    () => offRunTypes?.(),
    listen<{ id: string; arg?: unknown }>(EXEC, ({ id, arg }) => void executeAction(id, arg)),
    // The settings window has no Notifications tool window, so its balloons belong to this history.
    listen<ForwardedNotification>(NOTIFY, (n) => void recordNotification(n)),
    // Nor a status bar: its downloads (Language Servers, JDKs) show their progress here.
    listen<MirroredTask[]>(TASKS, (tasks) =>
      mirrorTasks(mirrored, tasks, (id) => void emitTo(target, CANCEL_TASK, id).catch(() => {})),
    ),
    () => mirrorTasks(mirrored, [], () => {}),
    listen<{ path: string; options?: OpenOptions }>(OPEN_FILE, ({ path, options }) => {
      openFileFromSettings(path, options);
    }),
    listen<{ input: EditorInput; options?: OpenOptions }>(OPEN_INPUT, ({ input, options }) => {
      void openInputInParent(input, options).catch((error: unknown) => {
        const name = input.path ? basename(input.path) : input.key;
        notifications().notify({
          level: "error",
          title: t("app.window.openFailed", { name }),
          body: error instanceof Error ? error.message : String(error),
          key: `app.open:${input.path ?? input.key}`,
        });
      });
    }),
    // Pushed on every change (and once now, for a settings window that outlived a reload of this one).
    useActions.subscribe((s, prev) => {
      if (s.actions !== prev.actions) schedule();
    }),
  ];
  schedule();
  return () => {
    clearTimeout(timer);
    disposers.forEach((d) => d());
  };
}

/**
 * Settings window side: forwards editor opens (files and virtual tabs like
 * Agent Automations) to the parent window, since the standalone settings window
 * does not host editors.
 */
export function installEditorProxy(parent: string): () => void {
  const previous = maybeEditorService();
  const proxy: EditorService = {
    openFile: (path, options) => emitTo(parent, OPEN_FILE, { path, options }),
    openInput: (input, options) =>
      input.kind === "file" && input.path
        ? emitTo(parent, OPEN_FILE, { path: input.path, options })
        : emitTo(parent, OPEN_INPUT, { input, options }),
    activePath: () => null,
    activeCursor: () => null,
    saveAll: () => Promise.resolve(),
  };
  provideEditorService(proxy);
  return () => {
    if (maybeEditorService() === proxy) {
      provideEditorService(previous);
    }
  };
}

/**
 * Settings window side: mirrors the parent's actions as proxies that run in
 * the parent. Actions registered locally (e.g. `file.settings`) win.
 */
export function installActionProxies(parent: string): () => void {
  let disposeProxies = () => {};
  const sync = (infos: ActionInfo[]) => {
    disposeProxies();
    const proxies: Action[] = [];
    for (const info of infos) {
      if (getAction(info.id)) continue;
      proxies.push({ ...info, run: ({ arg }) => void emitTo(parent, EXEC, { id: info.id, arg }) });
    }
    disposeProxies = registerActions(proxies);
  };
  const off = listen<ActionInfo[]>(ACTIONS, sync, () => void emitTo(parent, REQUEST_ACTIONS, null).catch(() => {}));
  return () => {
    off();
    disposeProxies();
  };
}

/**
 * Settings window side: the parent keeps the notification history, so every
 * notification listed here is recorded there once, oldest first.
 */
export function installNotificationForwarder(parent: string): () => void {
  const sent = new Set<number>();
  const flush = () => {
    for (const n of [...useNotifications.getState().items].reverse()) {
      if (sent.has(n.id) || !n.logged || typeof n.body !== "string") continue;
      sent.add(n.id);
      const forwarded: ForwardedNotification = {
        level: n.level,
        title: n.title,
        body: n.body,
        group: n.group,
        key: n.key,
        muteId: n.muteId,
        icon: n.icon,
        verbatim: n.verbatim,
        suppressGroupAction: n.suppressGroupAction,
        time: n.time,
      };
      void emitTo(parent, NOTIFY, forwarded).catch(() => {});
    }
  };
  const off = useNotifications.subscribe((s, prev) => {
    if (s.items !== prev.items) flush();
  });
  flush();
  return off;
}

/**
 * Settings window side: it has no status bar, so the parent shows its background tasks
 * (each change, at most every {@link TASKS_EVERY_MS}) and asks it to cancel them. Closing
 * the window ends them there: the parent is told before the window goes.
 */
export function installTaskForwarder(parent: string): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = (tasks: MirroredTask[]) => emitTo(parent, TASKS, tasks).catch(() => {});
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    void send(useTasks.getState().tasks.map(describeMirroredTask));
  };
  const off = useTasks.subscribe((s, prev) => {
    if (s.tasks !== prev.tasks && timer === undefined) timer = setTimeout(flush, TASKS_EVERY_MS);
  });
  const offCancel = listen<string>(CANCEL_TASK, (id) => {
    const task = useTasks.getState().tasks.find((t) => String(t.id) === id);
    if (task) cancelTask(task.id);
  });
  let disposed = false;
  let offClose: (() => void) | undefined;
  void getCurrentWebviewWindow()
    .onCloseRequested(async () => {
      clearTimeout(timer);
      timer = undefined;
      await send([]);
    })
    .then((u) => (disposed ? u() : (offClose = u)));
  // A window reopened under this label starts with none: the parent drops what the last one left.
  flush();
  return () => {
    disposed = true;
    offClose?.();
    off();
    offCancel();
    clearTimeout(timer);
    void send([]);
  };
}
