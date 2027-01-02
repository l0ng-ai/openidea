/**
 * Window close / quit flow.
 *
 * Closing a window (traffic light, Quit closing every window) runs
 * the remote backend choice, if connected, then `decideClose`: confirm exit when this is the last window and
 * `general.confirmExit` is on, then Terminate / Cancel when Run/Debug processes
 * still run and `run.confirmTerminate` is on, then Save All / Don't Save / Cancel
 * when documents have unsaved changes. Quit confirms once, then the backend
 * closes every window, each of which runs its own checks.
 *
 * On macOS the last project or LightEdit window returns to the Welcome screen unless
 * `general.closeWithoutWelcome` is on, in which case it closes. On Windows and Linux that close
 * closes the window (the last one exits the app). When `general.closeTabsWithWindow` is on, that
 * close drops the saved editor tabs.
 */
import { confirmDiscardMergeResult } from "@/workbench/mergeResult";
import { hasReviewDrafts } from "@/workbench/review/diffSession";
import { confirmDiscardComments } from "@/workbench/review/confirmDiscard";
import { createElement } from "react";
import {
  call,
  IpcError,
  commands,
  isCancelled,
  isTauri,
  onIdeEvent,
  type ProjectInfo,
  type Settings,
} from "@/platform/ipc";
import { t, tx } from "@/platform/i18n";
import { getContext } from "@/platform/context";
import { usePairedHost } from "@/platform/hostCommands";
import { isMacHost, suspendKeyboardDispatch } from "@/platform/keymap";
import { useActiveWorkspace } from "@/platform/phoneWorkspace";
import { closeProject, provideLeaveProjectGuard, useProject } from "@/platform/project";
import {
  cancelRemoteConnect,
  isRemoteWindow,
  shutdownRemoteBackend,
  useRemote,
  useRemoteProgress,
} from "@/platform/remote";
import { workflowSettings } from "@/platform/workflowSettings";
import {
  maybeAgentsService,
  maybeEditorService,
  notifications,
  runningAgentTasks as liveAgentTasks,
  runningProcesses as liveProcesses,
  setAgentAutoResumeOnce,
  stopRunningProcesses,
  type EditorCloseSession,
  type EditorService,
  type RunningAgentTask,
} from "@/workbench/contributions";
import { beginTermination, endTermination } from "./termination";
import { RemoteCloseMessage } from "./RemoteCloseMessage";
import { ask, type Ask } from "@/workbench/messages";
import { AUX_CLOSED, auxiliaryWindow, closeDocumentWindows, type AuxCloseResult } from "@/platform/auxWindow";

/** Document ids the backend reports dirty in this window. */
const dirtyDocs = new Set<number>();

function ownDirtyDocumentIds(keepUntitled = false) {
  const editor = maybeEditorService();
  const ids = new Set(editor?.dirtyDocumentIds?.() ?? []);
  for (const id of editor?.untitledDirtyDocumentIds?.() ?? []) {
    if (keepUntitled) ids.delete(id);
    else ids.add(id);
  }
  return ids;
}

function dirtyDocumentIds(keepUntitled = false) {
  const editor = maybeEditorService();
  const ids = new Set([...dirtyDocs, ...(editor?.dirtyDocumentIds?.() ?? [])]);
  for (const id of editor?.untitledDirtyDocumentIds?.() ?? []) {
    if (keepUntitled) ids.delete(id);
    else ids.add(id);
  }
  return ids;
}

export function dirtyCount(): number {
  return dirtyDocumentIds().size;
}

/**
 * Side-effect-free: whether this window holds unsaved text or custom documents (notebooks
 * included), unsent inline review comments (on an agent's changes too), an unsaved Automation
 * prompt or unsent Agent images.
 * Hibernation leaves such a tab awake.
 */
export function hasUnsavedChanges(): boolean {
  if (dirtyDocumentIds().size > 0) return true;
  if ((maybeEditorService()?.dirtyCustomDocumentCount?.() ?? 0) > 0) return true;
  if (hasReviewDrafts()) return true;
  const ctx = getContext();
  return (
    ctx.unsavedMergeResult === true ||
    ctx.unsavedAutomationPrompt === true ||
    ctx.unsavedGitHubReviewComment === true ||
    ctx.unsentAgentImages === true ||
    ctx.unsentAgentComments === true
  );
}

export function confirmExitEnabled(settings: Settings | null | undefined): boolean {
  return settings?.general?.confirmExit === true;
}

export function confirmTerminateAgentsEnabled(settings: Settings | null | undefined): boolean {
  return settings?.agents?.confirmTerminateOnClose !== false;
}

/** Last window closes instead of showing Welcome. Only an explicit choice does. */
export function closeWithoutWelcomeEnabled(settings: Settings | null | undefined): boolean {
  return settings?.general?.closeWithoutWelcome === true;
}

/** The backend choice a remote window's close applies without asking, when the user chose to remember one. */
export function remoteCloseChoice(settings: Settings | null | undefined): "keep" | "stop" | null {
  const v = settings?.general?.closeRemoteWindow;
  return v === "keep" || v === "stop" ? v : null;
}

/** The confirmation guards an open project; a window without one (Welcome) exits without asking. */
export function hasSession(state: { project: ProjectInfo | null; lightEdit: boolean }): boolean {
  return !!(state.project || state.lightEdit);
}

/** A closed window does not restore its editor tabs next time. Only an explicit choice does. */
export function closeTabsWithWindowEnabled(settings: Settings | null | undefined): boolean {
  return settings?.general?.closeTabsWithWindow === true;
}

/**
 * The last project or LightEdit window shows Welcome instead of closing on macOS (the app stays in
 * the Dock unless `general.closeWithoutWelcome` is on). On Windows and Linux the window closes and
 * the app exits, like IntelliJ IDEA; Welcome stays reachable there through File → Close Project.
 */
export function returnsToWelcome(
  quitting: boolean,
  windows: number,
  hasSession: boolean,
  settings: Settings | null | undefined,
  macHost = isMacHost(),
): boolean {
  return macHost && !quitting && windows <= 1 && hasSession && !closeWithoutWelcomeEnabled(settings);
}

export interface CloseInput {
  quitting: boolean;
  windows: number;
  confirmExit: boolean;
  confirmTerminate: boolean;
  /** Running Run/Debug process names this close would terminate. */
  processes: readonly string[];
  confirmTerminateAgents?: boolean;
  /** Active AI agent tasks this close would pause. */
  agentTasks?: readonly RunningAgentTask[];
  /** The paired phone already confirmed saving and closing this project. */
  saveConfirmed?: boolean;
  /** Switching projects in place carries untitled buffers into the next project. */
  keepUntitled?: boolean;
  /**
   * Another window keeps the project open: only documents this window's editor holds are its to
   * settle (Save All saves just those). The others are asked about by the windows that hold them,
   * and by the project's last window.
   */
  ownDocumentsOnly?: boolean;
  dirty: number;
  project: string | null;
}

export interface CloseDeps {
  suspendAutoSave?: () => (() => void) | undefined;
  ask: Ask;
  saveAll: EditorService["saveAll"];
  disableConfirmExit: () => Promise<void>;
  disableConfirmTerminate: () => Promise<void>;
  disableConfirmTerminateAgents?: () => Promise<void>;
  /** Saves the Stop / Keep Project choice of a remote window's close when Don't ask again is checked. */
  rememberRemoteClose?: (choice: "keep" | "stop") => Promise<void>;
  /** Running Run/Debug process names in this window. */
  runningProcesses: () => Promise<readonly string[]>;
  /** Active AI agent tasks in this window. */
  runningAgentTasks?: () => Promise<readonly RunningAgentTask[]>;
  /** Whether another window (a desktop window, a paired phone) shows this project too: leaving it stops nothing. */
  projectShared?: () => Promise<boolean>;
  /** Arms or clears one-shot auto-resume on `ids` for the next reopen. */
  armAutoResumeAgents?: (ids: string[], enabled: boolean) => Promise<void>;
  /** Stops them, gracefully first and SIGKILL when asked, as IDEA's close does. */
  terminate?: (kill: boolean) => Promise<void>;
  /** Resolves once no process of this window is left. */
  waitForProcesses?: () => Promise<void>;
  onSaveFailed: (e: unknown) => void;
  confirmDiscardAutomationPrompt?: () => Promise<boolean>;
  confirmMergeResult?: () => Promise<boolean>;
  confirmReviewDrafts?: () => Promise<boolean>;
  /** Stops custom document edits/execution before reading their final dirty state. */
  prepareClose?: () => Promise<EditorCloseSession | undefined>;
  /** Applies a Don't Save decision when the document host outlives the window. */
  discardChanges?: () => Promise<void>;
}

/** Asks whatever must be asked; resolves true when the window may close. */
export async function decideClose(input: CloseInput, deps: CloseDeps): Promise<boolean> {
  // Preparing custom documents can interrupt running notebook cells. Wait for confirmation.
  const resume = deps.suspendAutoSave?.();
  try {
    return await confirmClose(input, deps);
  } finally {
    resume?.();
  }
}

async function confirmClose(input: CloseInput, deps: CloseDeps): Promise<boolean> {
  if (!input.quitting && input.windows <= 1 && input.confirmExit) {
    const r = await deps.ask({
      title: t("app.exit.title"),
      body: t("app.exit.body"),
      buttons: [{ id: "exit", label: t("app.exit.confirm"), primary: true }],
      checkbox: t("app.exit.dontAsk"),
    });
    if (r.button !== "exit") return false;
    if (r.checked) await deps.disableConfirmExit().catch(() => {});
  }
  let terminateNames: readonly string[] = [];
  if (input.confirmTerminate && input.processes.length > 0) {
    const names = input.processes;
    const r = await deps.ask({
      title:
        names.length === 1
          ? t("app.terminateProcesses.titleOne", { name: names[0]! })
          : t("app.terminateProcesses.titleMany", { count: names.length }),
      body:
        names.length === 1
          ? t("app.terminateProcesses.bodyOne", { name: names[0]! })
          : t("app.terminateProcesses.bodyMany", { count: names.length, names: names.join(", ") }),
      buttons: [{ id: "terminate", label: t("app.terminateProcesses.terminate"), primary: true }],
      checkbox: t("app.terminateProcesses.dontAsk"),
      icon: "warning",
    });
    if (r.button !== "terminate") return false;
    if (r.checked) await deps.disableConfirmTerminate().catch(() => {});
    // Terminated after the save question below, so cancelling that keeps the processes alive.
    terminateNames = names;
  }
  const activeAgents = input.agentTasks ?? [];
  let armedAgentIds: string[] = [];
  if (input.confirmTerminateAgents && activeAgents.length > 0) {
    const names = activeAgents.map((t) => t.title);
    const r = await deps.ask({
      title:
        activeAgents.length === 1
          ? t("app.terminateAgents.titleOne", { name: names[0]! })
          : t("app.terminateAgents.titleMany", { count: activeAgents.length }),
      body:
        activeAgents.length === 1
          ? t("app.terminateAgents.bodyOne", { name: names[0]! })
          : t("app.terminateAgents.bodyMany", { count: activeAgents.length, names: names.join(", ") }),
      buttons: [
        { id: "resumeOnReopen", label: t("app.terminateAgents.resumeOnReopen") },
        { id: "pause", label: t("app.terminateAgents.pause"), primary: true },
      ],
      checkbox: t("app.terminateAgents.dontAsk"),
      icon: "warning",
    });
    if (r.button !== "pause" && r.button !== "resumeOnReopen") return false;
    if (r.checked) await deps.disableConfirmTerminateAgents?.().catch(() => {});
    if (r.button === "resumeOnReopen") {
      armedAgentIds = activeAgents.map((t) => t.id);
      await deps.armAutoResumeAgents?.(armedAgentIds, true).catch(() => {});
    }
  }
  let session: EditorCloseSession | undefined;
  let authorized = false;
  try {
    if ((await deps.confirmDiscardAutomationPrompt?.()) === false) return false;
    if ((await deps.confirmMergeResult?.()) === false) return false;
    if ((await deps.confirmReviewDrafts?.()) === false) return false;
    session = await deps.prepareClose?.();
    const dirty = input.dirty + (session?.dirty ?? 0);
    let save = input.saveConfirmed;
    if (!save && dirty > 0) {
      const r = await deps.ask({
        title: t("app.unsaved.title"),
        body: t("app.unsaved.body", { count: dirty, project: input.project ?? t("app.title.default") }),
        buttons: [
          { id: "discard", label: t("app.unsaved.discard") },
          { id: "save", label: t("app.unsaved.save"), primary: true },
        ],
        icon: "warning",
      });
      if (r.button === "save") save = true;
      else if (r.button === "discard") {
        await session?.discard();
        await deps.discardChanges?.();
      } else return false;
    }
    if (save) {
      await deps.saveAll(input.keepUntitled ? { skipUntitled: true } : undefined);
      // A read-only file, a cancelled Save As or a newer edit can survive a successful Save All.
      const left = input.ownDocumentsOnly ? ownDirtyDocumentIds : dirtyDocumentIds;
      if (left(input.keepUntitled).size)
        throw new IpcError({ kind: "cancelled", message: t("app.unsaved.saveFailed") });
    }
    // IDEA asks, then shows "Terminating 'X'" while the graceful shutdown runs; a Kill button
    // there kills the processes and the close finishes once none is left.
    if (terminateNames.length > 0) await terminateForClose(terminateNames, deps);
    session?.commit();
    authorized = true;
    return true;
  } catch (e) {
    deps.onSaveFailed(e);
    return false;
  } finally {
    if (!authorized) {
      session?.cancel();
      if (armedAgentIds.length > 0) void deps.armAutoResumeAgents?.(armedAgentIds, false).catch(() => {});
    }
  }
}

const defaultDeps: CloseDeps = {
  suspendAutoSave: () => maybeEditorService()?.suspendAutoSave?.(),
  ask,
  saveAll: async (opts) => {
    await maybeEditorService()?.saveAll(opts);
  },
  confirmDiscardAutomationPrompt: async () => maybeAgentsService()?.confirmDiscardAutomationPrompt?.() ?? true,
  confirmMergeResult: async () => getContext().unsavedMergeResult !== true || confirmDiscardMergeResult(),
  confirmReviewDrafts: async () =>
    (!hasReviewDrafts() && getContext().unsentAgentComments !== true) || confirmDiscardComments(),
  prepareClose: async () => maybeEditorService()?.prepareClose?.(),
  disableConfirmExit: async () => {
    const r = await commands.settingsSet("global", "general.confirmExit", "false");
    if (r.status === "ok") useProject.setState({ settings: r.data });
  },
  disableConfirmTerminate: async () => {
    const r = await commands.settingsSet("global", "run.confirmTerminate", "false");
    if (r.status === "ok") useProject.setState({ settings: r.data });
  },
  disableConfirmTerminateAgents: async () => {
    const r = await commands.settingsSet("global", "agents.confirmTerminateOnClose", "false");
    if (r.status === "ok") useProject.setState({ settings: r.data });
  },
  rememberRemoteClose: async (choice) => {
    const r = await commands.settingsSet("global", "general.closeRemoteWindow", JSON.stringify(choice));
    if (r.status === "ok") useProject.setState({ settings: r.data });
  },
  runningProcesses: async () => (await liveProcesses()).map((p) => p.name),
  runningAgentTasks: () => liveAgentTasks(),
  projectShared: () => commands.projectShared(),
  armAutoResumeAgents: (ids, enabled) => setAgentAutoResumeOnce(ids, enabled),
  terminate: (kill) => stopRunningProcesses(kill),
  waitForProcesses: async () => {
    // oxlint-disable-next-line no-await-in-loop -- polling must finish one interval before checking processes again
    while ((await liveProcesses()).length > 0) await new Promise((r) => setTimeout(r, 100));
  },
  onSaveFailed: (e) =>
    !isCancelled(e) &&
    notifications().notify({
      level: "error",
      title: t("app.unsaved.saveFailed"),
      body: e instanceof Error ? e.message : String(e),
    }),
};

/** The close waits for the processes, with the progress panel and a Kill escape hatch. */
async function terminateForClose(names: readonly string[], deps: CloseDeps): Promise<void> {
  if (!deps.terminate) return;
  beginTermination(names, () => {
    void deps.terminate?.(true).catch(() => undefined);
  });
  try {
    await deps.terminate(false);
    await deps.waitForProcesses?.();
  } finally {
    endTermination();
  }
}

/** Process names this close would terminate; an unavailable feature list never blocks closing. */
async function processNames(deps: CloseDeps): Promise<string[]> {
  return [...new Set(await deps.runningProcesses().catch(() => []))].filter(Boolean);
}

/** How long a close waits for the project's host: one that never answers must not keep the window open. */
export const HOST_ANSWER_MS = 5_000;

/** `answer`, or `fallback` when it fails or the host doesn't give it in time. */
async function answerOr<T, F>(answer: Promise<T>, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<F>((resolve) => {
    timer = setTimeout(() => resolve(fallback), HOST_ANSWER_MS);
  });
  try {
    return await Promise.race([answer.catch(() => fallback), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** On failure ask about both running processes and drafts that might stay behind. */
async function isShared(deps: CloseDeps): Promise<boolean | null> {
  return deps.projectShared ? answerOr(deps.projectShared(), null) : false;
}

async function agentTasksForClose(deps: CloseDeps): Promise<readonly RunningAgentTask[]> {
  return deps.runningAgentTasks ? answerOr(deps.runningAgentTasks(), []) : [];
}

let closing = false;

/**
 * A quit can start outside this window: the Dock or a logout on macOS, another window's action, a
 * remote client. Every prompt of that flow is drawn inside the window, so a minimized or covered
 * one asks without showing anything and the app looks stuck. Bring the window up before asking.
 */
async function raiseWindowForPrompts(): Promise<void> {
  if (!isTauri()) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const window = getCurrentWindow();
    await Promise.allSettled([window.unminimize(), window.show(), window.setFocus()]);
  } catch {
    // A window that cannot be raised still asks; the prompts must not be lost to this.
  }
}

/** `deps` whose prompts bring the window up first; a window with nothing to ask stays where it is. */
function raisingBeforeAsk(deps: CloseDeps): CloseDeps {
  return {
    ...deps,
    ask: async (request) => {
      await raiseWindowForPrompts();
      return deps.ask(request);
    },
  };
}

/** Drops saved tabs when that setting is on. The result says whether a cancelled close should put them back. */
function forgetTabs(): boolean {
  if (!closeTabsWithWindowEnabled(useProject.getState().settings)) return false;
  maybeEditorService()?.forgetSavedTabs?.();
  return true;
}

/**
 * Takes the page out of keyboard and pointer input; the result puts it back and refocuses what had
 * focus. `inert` alone leaves the focused editor typing, so focus moves off it first.
 */
function freezeInput(): () => void {
  const focused = document.activeElement;
  if (focused instanceof HTMLElement) focused.blur();
  document.body.toggleAttribute("inert", true);
  const resumeKeys = suspendKeyboardDispatch();
  return () => {
    resumeKeys();
    document.body.toggleAttribute("inert", false);
    if (focused instanceof HTMLElement && focused.isConnected) focused.focus();
  };
}

async function onCloseRequested(deps: CloseDeps): Promise<boolean | "quit"> {
  if (closing) return false;
  closing = true;
  let forgot = false;
  let quitting = false;
  let promptHeld = false;
  let batchAborted = false;
  let frozen: (() => void) | undefined;
  const acquirePromptTurn = async () => {
    if (!promptHeld) {
      promptHeld = await commands.windowBeginPrompt();
      batchAborted = !promptHeld;
    }
    return promptHeld;
  };
  const cancel = async () => {
    if (!batchAborted) {
      await (quitting ? commands.appCancelQuit() : commands.windowGroupCancelClose());
    }
    return false;
  };
  const undoForget = () => {
    if (!forgot) return;
    forgot = false;
    maybeEditorService()?.keepSavedTabs?.();
  };
  try {
    const ctx = await commands.windowCloseContext();
    quitting = ctx.quitting;
    // A paired phone can share the last desktop project. Only Quit knows that
    // its processes and agent tasks will stop even though another viewer exists.
    if (!quitting && !ctx.batch && ctx.windows === 1 && !isMacHost() && hasSession(useProject.getState())) {
      const quit = await confirmQuit(deps);
      await cancel();
      return quit ? "quit" : false;
    }
    // In a quit or multi-tab close, windows check in parallel; only a window that needs to ask
    // acquires the prompt turn and comes forward so prompts still run one at a time.
    if (quitting || ctx.batch) {
      const baseAsk = deps.ask;
      deps = {
        ...deps,
        ask: async (request) => {
          if (!(await acquirePromptTurn())) return { button: "cancel", checked: false };
          await raiseWindowForPrompts();
          return baseAsk(request);
        },
      };
    }
    if (ctx.hasDocumentWindows !== false && !(await closeDocumentWindows())) return await cancel();
    if (useRemoteProgress.getState().location) {
      cancelRemoteConnect();
      // A new window has no project to save or stop. The connection may
      // already be routed to a host that will never answer projectShared.
      if (!hasSession(useProject.getState())) return await commands.windowReadyToClose();
    }
    const s = useProject.getState();
    const welcome = returnsToWelcome(quitting, ctx.windows, hasSession(s), s.settings);
    const remote = useRemote.getState();
    let stop = false;
    if (remote.session && !remote.lost) {
      const remembered = remoteCloseChoice(s.settings);
      if (remembered) stop = remembered === "stop";
      else {
        const r = await deps.ask({
          title: tx("Close Remote Development Window"),
          body: createElement(RemoteCloseMessage, { session: remote.session }),
          buttons: [
            { id: "stop", label: tx("Stop Project") },
            { id: "keep", label: tx("Keep Project Running"), primary: true },
          ],
          checkbox: t("app.exit.dontAsk"),
        });
        if (r.button !== "keep" && r.button !== "stop") return await cancel();
        stop = r.button === "stop";
        if (r.checked) await deps.rememberRemoteClose?.(r.button).catch(() => {});
      }
    }
    // Another window keeps a shared project running; quitting or stopping the backend ends it anyway.
    // While it is open, it asks about its own documents (a quit closes it next).
    const shared = !stop && (await isShared(deps)) === true;
    const stopsProject = quitting || !shared;
    const confirmTerminate = !remote.session && stopsProject && workflowSettings().run.confirmTerminate;
    const confirmTerminateAgents =
      (!remote.session || stop) && stopsProject && confirmTerminateAgentsEnabled(s.settings);
    const ok = await decideClose(
      {
        quitting,
        windows: ctx.windows,
        confirmExit: !welcome && hasSession(s) && confirmExitEnabled(s.settings),
        confirmTerminate,
        processes: confirmTerminate ? await processNames(deps) : [],
        confirmTerminateAgents,
        agentTasks: confirmTerminateAgents ? await agentTasksForClose(deps) : [],
        ownDocumentsOnly: shared,
        dirty: (shared ? ownDirtyDocumentIds() : dirtyDocumentIds()).size,
        project: s.project?.displayName || s.project?.name || null,
      },
      {
        ...deps,
        // A Don't Save that leaves the document host running must clear this window's
        // dirty buffers: otherwise a discarded untitled draft stays in the shared
        // project's registry and reappears when another window switches projects.
        discardChanges:
          remote.session && !remote.lost && !stop
            ? discardRemoteChanges
            : !stopsProject
              ? discardSharedProjectChanges
              : undefined,
      },
    );
    if (!ok) return await cancel();
    if (stop) {
      try {
        await shutdownRemoteBackend();
      } catch (e) {
        maybeEditorService()?.cancelClose?.();
        notifications().notify({
          level: "error",
          title: tx("Could not stop the remote backend"),
          body: e instanceof Error ? e.message : String(e),
        });
        return await cancel();
      }
    }
    // Returning to Welcome detaches and focuses this window. Wait for any peer's dialog
    // before doing that, and hold the turn until the native transition is complete.
    if (welcome && ctx.batch && !(await acquirePromptTurn())) {
      maybeEditorService()?.cancelClose?.();
      return false;
    }
    forgot = forgetTabs();
    if (!forgot && (!welcome || remote.session)) maybeEditorService()?.flushSession?.();
    if (welcome) {
      await closeProject();
      forgot = false;
      return await cancel();
    }
    // Every unsaved change was settled above; an edit made while peers still ask would close unasked.
    frozen = freezeInput();
    if (await commands.windowReadyToClose()) {
      frozen = undefined;
      return true;
    }
    batchAborted = true;
    undoForget();
    maybeEditorService()?.cancelClose?.();
    return false;
  } catch (e) {
    undoForget();
    maybeEditorService()?.cancelClose?.();
    void cancel().catch(() => {});
    deps.onSaveFailed(e);
    return false;
  } finally {
    frozen?.();
    if (promptHeld) {
      promptHeld = false;
      void commands.windowEndPrompt().catch(() => {});
    }
    closing = false;
  }
}

async function discardRemoteChanges() {
  // Unlike an unexpected transport loss, Don't Save must not keep these buffers for reattachment.
  await answerOr(Promise.all([...dirtyDocumentIds()].map((doc) => call(commands.docClose(doc)))), null);
}

/**
 * Releases only the dirty documents held by this window's editor so another window's
 * refcount is never decremented for a file this window did not open.
 */
async function discardSharedProjectChanges() {
  await Promise.all([...ownDirtyDocumentIds()].map((doc) => call(commands.docClose(doc))));
}

/**
 * Unsaved changes before this window opens another project in place or closes it. `project` names
 * the project in the prompt when this window doesn't hold it (a comparison window).
 */
export async function confirmLeave(
  deps: CloseDeps = defaultDeps,
  project = (useProject.getState().project?.displayName || useProject.getState().project?.name) ?? null,
  keepUntitled = true,
  saveConfirmed = false,
): Promise<boolean> {
  if (!(await closeDocumentWindows())) return false;
  // The phone opens with keepOpen on desktops with an explicit Close Project action.
  const retained =
    usePairedHost.getState()?.commands.includes("mobile_close_project") ||
    useActiveWorkspace.getState().current !== null;
  const local = !saveConfirmed && !isRemoteWindow() && !retained;
  const processes = local && workflowSettings().run.confirmTerminate ? await processNames(deps) : [];
  const agentTasks =
    local && confirmTerminateAgentsEnabled(useProject.getState().settings) ? await agentTasksForClose(deps) : [];
  // Sharing affects draft transfer, whether leaving stops running work, which dirty documents are
  // this window's to settle, and whether Don't Save must release this window's dirty buffers from
  // the surviving project registry.
  const shared =
    local &&
    (keepUntitled || processes.length > 0 || agentTasks.length > 0 || dirtyDocumentIds().size > 0) &&
    (await isShared(deps));
  // Only the last local viewer can transfer drafts into another desktop project.
  const keep = keepUntitled && local && shared === false;
  return decideClose(
    {
      quitting: false,
      windows: 2,
      confirmExit: false,
      confirmTerminate: !shared && processes.length > 0,
      processes,
      confirmTerminateAgents: !shared && agentTasks.length > 0,
      agentTasks,
      saveConfirmed,
      keepUntitled: keep,
      ownDocumentsOnly: shared === true,
      dirty: (shared === true ? ownDirtyDocumentIds(keep) : dirtyDocumentIds(keep)).size,
      project,
    },
    {
      ...deps,
      discardChanges: deps.discardChanges ?? (shared ? discardSharedProjectChanges : undefined),
    },
  );
}

/**
 * Whether quitting loses a session: this window has a project or LightEdit, or another window is
 * open. Only a lone Welcome window quits without the prompt (IDEA asks only with open projects).
 */
async function guardsSession(): Promise<boolean> {
  if (hasSession(useProject.getState())) return true;
  const ctx = await commands.windowCloseContext().catch(() => null);
  return !ctx || ctx.windows > 1;
}

async function confirmQuit(deps: CloseDeps): Promise<boolean> {
  // The prompt guards losing a project or LightEdit session; on the Welcome screen there is none.
  if (confirmExitEnabled(useProject.getState().settings) && (await guardsSession())) {
    // Each window asks about its own processes as the backend closes it.
    return decideClose(
      {
        quitting: false,
        windows: 1,
        confirmExit: true,
        confirmTerminate: false,
        processes: [],
        dirty: 0,
        project: null,
      },
      {
        ...raisingBeforeAsk(deps),
        prepareClose: undefined,
        confirmDiscardAutomationPrompt: undefined,
        confirmMergeResult: undefined,
        confirmReviewDrafts: undefined,
      },
    );
  }
  return true;
}

/** Quit: confirm once (if enabled), then let the backend close every window. */
export async function quitApp(deps: CloseDeps = defaultDeps): Promise<void> {
  if (isTauri() && (await confirmQuit(deps))) await commands.appQuit();
}

export function installCloseGuard(deps: CloseDeps = defaultDeps): () => void {
  const unsubs = [
    onIdeEvent("docDirty", (e) => {
      if (e.dirty) dirtyDocs.add(e.doc);
      else dirtyDocs.delete(e.doc);
    }),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root || s.lightEdit !== prev.lightEdit) dirtyDocs.clear();
    }),
    provideLeaveProjectGuard((keepUntitled, saveConfirmed) =>
      confirmLeave(deps, undefined, keepUntitled, saveConfirmed),
    ),
  ];
  let unlisten: (() => void) | undefined;
  let disposed = false;
  if (isTauri()) {
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      // Documents an auxiliary window released are no longer dirty unless this window edits them too.
      const offAux = await getCurrentWindow().listen<AuxCloseResult>(AUX_CLOSED, ({ payload }) => {
        if (
          !payload.closed ||
          auxiliaryWindow(payload.label)?.parent !== getCurrentWindow().label ||
          !Array.isArray(payload.documents)
        )
          return;
        const own = new Set(maybeEditorService()?.dirtyDocumentIds?.() ?? []);
        for (const doc of payload.documents) if (!own.has(doc)) dirtyDocs.delete(doc);
      });
      const off = await getCurrentWindow().onCloseRequested(async (event) => {
        const result = await onCloseRequested(deps);
        if (result !== true) event.preventDefault();
        // Let the first guard relinquish `closing` before Quit requests the close again.
        if (result === "quit") await commands.appQuit().catch(deps.onSaveFailed);
      });
      const stop = () => {
        off();
        offAux();
      };
      if (disposed) stop();
      else unlisten = stop;
    });
  }
  return () => {
    disposed = true;
    unlisten?.();
    unsubs.forEach((u) => u());
  };
}
