/**
 * Standalone native Settings window (`settings-<parent>`): settings pages only,
 * working on the parent's project without importing workbench status bar widgets
 * or CodeMirror.
 */
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { registerActions } from "@/platform/actions";
import { syncDocumentationSettingsFromStorage } from "@/platform/documentationSettings";
import { logError } from "@/platform/errorLog";
import { isImeKey } from "@/platform/ime";
import { commands } from "@/platform/ipc";
import {
  bindingsFor,
  installMouseShortcuts,
  isMouseBinding,
  keyboardDispatchSuspended,
  normalizeBinding,
  strokeOf,
} from "@/platform/keymap";
import { loadSettings, useProject } from "@/platform/project";
import { enableRemote } from "@/platform/remote";
import { isPopupOpen } from "@/ui";
import { NEW_PROJECTS_PAGE, settingsActions } from "./actions";
import { loadBuiltinPages, preloadBuiltinRegistry, unloadBuiltinPages } from "./dialog/LazySettingsDialog";
import { trackIconThemePages } from "./iconThemePages";
import { applyCreatedInterpreterToSettingsDialog } from "./languages/createVenvTask";
import { validateSettings } from "./model/schema";
import {
  closeSettings,
  openSettings,
  rebaseSettings,
  selectNextPage,
  selectPage,
  selectPreviousPage,
  setNewProjects,
  setQuery,
  settingsTitle,
  useSettingsDialog,
} from "./model/staging";
import { trackRuntimeSettings } from "./runtime";
import {
  installActionProxies,
  installEditorProxy,
  installNotificationForwarder,
  installPythonVenvListener,
  installTaskForwarder,
  type CreatedPythonVenvPayload,
} from "./window/bridge";

/** Same event as `windows::LAUNCH_EVENT`: a pending launch (page) is waiting. */
const LAUNCH_EVENT = "openidea://launch";

export interface SettingsLaunch {
  page?: string;
  newProjects: boolean;
}

function navigate(page: string | undefined) {
  if (!page) return;
  setQuery("");
  selectPage(page);
}

async function takeLaunch(): Promise<SettingsLaunch | null> {
  const launch = await commands.windowTakeLaunch().catch(() => null);
  return launch && { page: launch.settingsPage ?? undefined, newProjects: launch.newProjects };
}

/** A launch for the open window: its page, and the mode when it asks for new projects. */
export function relaunchSettings(launch: SettingsLaunch | null) {
  if (!launch) return;
  if (launch.newProjects) setNewProjects(true);
  navigate(launch.page);
}

function listenLaunch(afterInit: Promise<unknown>): () => void {
  let disposed = false;
  let off: (() => void) | undefined;
  void getCurrentWebviewWindow()
    .listen(LAUNCH_EVENT, () => void takeLaunch().then(relaunchSettings))
    .then(async (u) => {
      if (disposed) return u();
      off = u;
      // A page requested after `window_take_settings_init` read the slot but before `listen`
      // attached: its event is gone, the launch is not. Apply it after the initial launch settles.
      await afterInit.catch(() => {});
      if (!disposed) void takeLaunch().then(relaunchSettings);
    });
  return () => {
    disposed = true;
    off?.();
  };
}

/** Esc and ⌘W cancel, like closing the window; ⌘, stays here. */
function installWindowKeys(): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || isImeKey(e)) return;
    const mod = e.metaKey || e.ctrlKey;
    if ((e.key === "Escape" && !isPopupOpen()) || (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "w")) {
      e.preventDefault();
      closeSettings();
    } else if (mod && e.key === ",") {
      e.preventDefault();
    }
  };
  window.addEventListener("keydown", onKey);
  return () => window.removeEventListener("keydown", onKey);
}

/**
 * Back / forward between the pages visited this session: the workbench keymap's
 * navigate.back / navigate.forward (⌘[ / ⌘], mouse side buttons, two-finger
 * swipes) from the standalone window. Runs the keymap's own bindings so a
 * user's re-mapped shortcut keeps working; the dispatchers are window-local
 * (the workbench one would fight the IME-free input handling of the pages).
 */
function installHistoryShortcuts(): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || isImeKey(e) || keyboardDispatchSuspended()) return;
    const stroke = strokeOf(e);
    if (!stroke) return;
    // Plain text fields keep their unmodified editing keys, as in the workbench
    // dispatcher; a shortcut with a command modifier still reaches the keymap.
    const el = e.target instanceof Element ? (e.target.closest(".cm-editor") ? null : (e.target as HTMLElement)) : null;
    if (
      el &&
      (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable) &&
      !(e.metaKey || e.ctrlKey || e.altKey)
    )
      return;
    const go = (run: () => boolean, action: string) => {
      // Mouse / swipe bindings are the mouse shortcuts' business.
      const bound = bindingsFor(action)
        .filter((b) => !isMouseBinding(b) && !b.startsWith("Swipe"))
        .map(normalizeBinding);
      if (!bound.includes(normalizeBinding(stroke))) return false;
      e.preventDefault();
      e.stopPropagation();
      return run();
    };
    if (go(selectPreviousPage, "navigate.back")) return;
    go(selectNextPage, "navigate.forward");
  };
  // Capture phase, like the workbench dispatcher: the window's browser guards cancel ⌘[ / ⌘]
  // in the bubble phase, before a bubble listener added later would see them.
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}

/**
 * The settings window (`settings-<parent>`): settings pages only, working on
 * the parent's project; Cancel / OK / Esc close the window.
 */
export function activateSettingsWindow(parent: string): () => void {
  let disposed = false;
  let bootstrapReady = false;
  const pendingVenvs: CreatedPythonVenvPayload[] = [];
  const applyVenv = (payload: CreatedPythonVenvPayload) => {
    if (disposed) return;
    applyCreatedInterpreterToSettingsDialog(payload.sdk, payload.root, {
      savedGlobalList: payload.savedGlobalList,
      savedInterpreterScope: payload.savedInterpreterScope,
      updatedProjectInterpreter: payload.updatedProjectInterpreter,
    });
    void loadSettings().catch(() => {});
  };
  const flushPendingVenvs = () => {
    bootstrapReady = true;
    for (const payload of pendingVenvs.splice(0)) applyVenv(payload);
  };
  const bootstrap = (async () => {
    let waitForRemote = false;
    useSettingsDialog.setState({ pagesLoading: true });
    openSettings(undefined, { globalBase: useSettingsDialog.getState().globalBase });
    try {
      const [init] = await Promise.all([commands.windowTakeSettingsInit(), preloadBuiltinRegistry().catch(() => null)]);
      if (init.remote) enableRemote(init.remote);
      const globalBase = validateSettings(init.globalSettings);
      // Until the host answers, what is shown as global is this computer's.
      if (init.remote) useSettingsDialog.setState({ desktopBase: globalBase, globalLoad: "pending" });
      if (init.project) {
        useProject.setState({ project: init.project, settings: init.project.settings });
      } else {
        useProject.setState({ project: null, settings: init.globalSettings });
      }
      const launch = init.launch && {
        page: init.launch.settingsPage ?? undefined,
        newProjects: init.launch.newProjects,
      };
      const targetPage =
        launch?.page ?? (launch?.newProjects ? NEW_PROJECTS_PAGE : useSettingsDialog.getState().pageId);
      await loadBuiltinPages({ pageId: targetPage, updates: init.updates }).catch((e) =>
        logError("cannot register settings pages", e),
      );
      relaunchSettings(launch);
      rebaseSettings(globalBase);
      if (init.remote) {
        waitForRemote = true;
        // Reconcile remote-host settings asynchronously without blocking first paint on SSH.
        // `rebaseSettings` updates only `base` / `globalBase` and leaves any staged edits intact.
        const remoteGlobalPromise = init.remote.commands.includes("settings_get_global")
          ? commands.settingsGetGlobal().catch(() => null)
          : Promise.resolve(null);
        void Promise.all([commands.projectCurrent(), remoteGlobalPromise])
          .then(([fresh, remoteGlobal]) => {
            if (!useSettingsDialog.getState().open) return;
            const nextGlobal = remoteGlobal ? validateSettings(remoteGlobal) : globalBase;
            if (fresh) {
              useProject.setState({ project: fresh, settings: fresh.settings });
            }
            if (fresh || remoteGlobal) {
              rebaseSettings(nextGlobal);
            }
            useSettingsDialog.setState({ globalLoad: fresh && remoteGlobal ? undefined : "failed" });
          })
          .catch(() => useSettingsDialog.setState({ globalLoad: "failed" }))
          .finally(flushPendingVenvs);
      } else {
        flushPendingVenvs();
      }
    } finally {
      if (!waitForRemote) flushPendingVenvs();
      useSettingsDialog.setState({ pagesLoading: false });
    }
  })();
  bootstrap.catch((e) => logError("settings window startup failed", e));
  const disposers = [
    () => {
      disposed = true;
      pendingVenvs.length = 0;
    },
    trackRuntimeSettings({ registerQuickLists: false }),
    syncDocumentationSettingsFromStorage(),
    trackIconThemePages(),
    unloadBuiltinPages,
    registerActions(settingsActions((page, newProjects) => relaunchSettings({ page, newProjects: !!newProjects }))),
    // Mouse side buttons and the keymap's back / forward keys navigate the page
    // history (the workbench dispatcher does not run in this window).
    registerActions([
      { id: "navigate.back", title: "Back", category: "Navigate", run: () => void selectPreviousPage() },
      { id: "navigate.forward", title: "Forward", category: "Navigate", run: () => void selectNextPage() },
    ]),
    installMouseShortcuts(),
    installHistoryShortcuts(),
    installActionProxies(parent),
    installEditorProxy(parent),
    installNotificationForwarder(parent),
    installTaskForwarder(parent),
    installPythonVenvListener((payload) => {
      if (bootstrapReady) applyVenv(payload);
      else pendingVenvs.push(payload);
    }),
    listenLaunch(bootstrap),
    installWindowKeys(),
    useSettingsDialog.subscribe((s, prev) => {
      if (prev.open && !s.open) void getCurrentWebviewWindow().close();
      if (s.newProjects !== prev.newProjects) {
        void getCurrentWebviewWindow()
          .setTitle(settingsTitle(s.newProjects))
          .catch(() => {});
      }
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
