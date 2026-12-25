import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { render } from "@testing-library/react";
import { createElement } from "react";
import { Dialog } from "@/ui/Dialog";
import { createMemoryBackend } from "@/editor/core/backend";
import { EditorController, useTabs } from "@/editor/core/controller";
import { initialTabsState } from "@/editor/core/model/tabs";
import * as ipc from "@/platform/ipc";
import * as keymap from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { disableRemote, enableRemote, useRemoteProgress } from "@/platform/remote";
import * as services from "@/workbench/contributions";
import type { MessageRequest as PromptRequest } from "@/workbench/messages";
import { confirmLeave, HOST_ANSWER_MS, installCloseGuard, quitApp, type CloseDeps } from "../closeGuard";

const native = vi.hoisted(() => ({
  close: undefined as ((event: { preventDefault: () => void }) => Promise<void>) | undefined,
  order: [] as string[],
}));
vi.mock("@tauri-apps/api/window", () => ({
  getAllWindows: async () => [],
  getCurrentWindow: () => ({
    label: "main",
    listen: async () => () => {},
    onCloseRequested: async (callback: typeof native.close) => {
      native.close = callback;
      return () => {};
    },
    unminimize: async () => void native.order.push("unminimize"),
    show: async () => void native.order.push("show"),
    setFocus: async () => void native.order.push("setFocus"),
  }),
}));

const initialProject = useProject.getState();
const initialPlatform = usePlatform.getState();
let uninstall: (() => void) | undefined;
let deps: CloseDeps;
const forget = vi.fn();
const keep = vi.fn();
const flushSession = vi.fn();

beforeEach(() => {
  // The close-flow expectations below describe the macOS Welcome behavior; the Windows/Linux
  // exit behavior has its own tests.
  usePlatform.setState({ os: "macos" });
  vi.spyOn(ipc, "isTauri").mockReturnValue(true);
  vi.spyOn(ipc, "onIdeEvent").mockReturnValue(() => {});
  vi.spyOn(ipc.commands, "windowCloseContext").mockResolvedValue({
    quitting: false,
    windows: 1,
    hasDocumentWindows: false,
    batch: false,
  });
  vi.spyOn(ipc.commands, "windowBeginPrompt").mockResolvedValue(true);
  vi.spyOn(ipc.commands, "windowEndPrompt").mockResolvedValue(undefined);
  vi.spyOn(ipc.commands, "windowReadyToClose").mockResolvedValue(true);
  vi.spyOn(ipc.commands, "windowGroupCancelClose").mockResolvedValue(undefined);
  vi.spyOn(ipc.commands, "appCancelQuit").mockResolvedValue(undefined);
  vi.spyOn(ipc.commands, "closeProject").mockResolvedValue(undefined);
  vi.spyOn(ipc.commands, "remoteStopBackend").mockResolvedValue({ status: "ok", data: null });
  vi.spyOn(services, "maybeEditorService").mockReturnValue({
    forgetSavedTabs: forget,
    keepSavedTabs: keep,
    flushSession,
    dirtyDocumentIds: () => [],
    cancelClose: vi.fn(),
  } as never);
  deps = {
    ask: vi.fn(async () => ({ button: "cancel", checked: false })),
    saveAll: vi.fn(async () => {}),
    disableConfirmExit: vi.fn(async () => {}),
    disableConfirmTerminate: vi.fn(async () => {}),
    runningProcesses: vi.fn(async () => []),
    onSaveFailed: vi.fn(),
  };
});

afterEach(() => {
  // A window that closes stays frozen until it is destroyed.
  document.body.removeAttribute("inert");
  uninstall?.();
  uninstall = undefined;
  native.close = undefined;
  disableRemote();
  useProject.setState(initialProject, true);
  usePlatform.setState(initialPlatform, true);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function close(general: Record<string, unknown>, lightEdit = false, welcome = false) {
  useProject.setState({
    project: welcome || lightEdit ? null : { root: "/project", name: "project" },
    lightEdit: !welcome && lightEdit,
    settings: { general },
  } as never);
  uninstall = installCloseGuard(deps);
  await vi.waitFor(() => expect(native.close).toBeDefined());
  const preventDefault = vi.fn();
  await native.close!({ preventDefault });
  return preventDefault;
}

describe("Save All leaves a named document dirty", () => {
  async function editReadOnlyFile() {
    useProject.setState({ project: { root: "/project", name: "project" }, lightEdit: false } as never);
    const path = "/project/note.txt";
    const backend = createMemoryBackend({ [path]: "original\n" });
    const ctrl = new EditorController(backend);
    ctrl.start();
    onTestFinished(() => {
      ctrl.stop();
      useTabs.setState(initialTabsState(), true);
    });
    await ctrl.openFile(path, { focus: false });
    const tabs = useTabs.getState();
    const slot = ctrl.slotFor(tabs.panes[tabs.activePane]!.active!)!;
    slot.dispatchLocal({ changes: { from: 0, insert: "edited " }, userEvent: "input.type" });
    await slot.model.sync.whenIdle();
    slot.model.setReadOnly(true);
    const saveAll = vi.fn((opts?: { skipUntitled?: boolean }) => ctrl.saveAll(opts));
    vi.mocked(services.maybeEditorService).mockReturnValue({
      saveAll,
      dirtyDocumentIds: () => (slot.model.getMeta().dirty ? [slot.model.doc] : []),
      forgetSavedTabs: forget,
    } as never);
    deps.saveAll = saveAll;
    deps.prepareClose = () => ctrl.prepareClose();
    vi.mocked(deps.ask).mockResolvedValue({ button: "save", checked: false });
    return { backend, path, slot, saveAll };
  }

  it.each([false, true])("prevents the native close and keeps the edit (quitting=%s)", async (quitting) => {
    const { backend, path, slot, saveAll } = await editReadOnlyFile();
    vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
      quitting,
      windows: 1,
      hasDocumentWindows: false,
      batch: quitting,
    });
    const prevented = await close({ closeWithoutWelcome: true, closeTabsWithWindow: true });
    expect(saveAll).toHaveBeenCalledOnce();
    expect(prevented).toHaveBeenCalledOnce();
    expect(quitting ? ipc.commands.appCancelQuit : ipc.commands.windowGroupCancelClose).toHaveBeenCalledOnce();
    expect(ipc.commands.windowReadyToClose).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    expect(slot.currentState().doc.toString()).toBe("edited original\n");
    expect(backend.files.get(path)).toBe("original\n");
    expect(deps.onSaveFailed).toHaveBeenCalledWith(expect.objectContaining({ kind: "cancelled" }));
  });

  it.each([false, true])(
    "prevents leaving the project until a retry saves the edit (saveConfirmed=%s)",
    async (confirmed) => {
      const { slot, saveAll, backend, path } = await editReadOnlyFile();
      await expect(confirmLeave(deps, "project", false, confirmed)).resolves.toBe(false);
      expect(saveAll).toHaveBeenCalledOnce();
      expect(deps.ask).toHaveBeenCalledTimes(confirmed ? 0 : 1);
      slot.model.setReadOnly(false);
      await expect(confirmLeave(deps, "project", false, confirmed)).resolves.toBe(true);
      expect(backend.files.get(path)).toBe("edited original\n");
    },
  );

  it("keeps a draft across a project switch but still checks the named file", async () => {
    const { slot, saveAll } = await editReadOnlyFile();
    vi.mocked(services.maybeEditorService).mockReturnValue({
      saveAll,
      dirtyDocumentIds: () => (slot.model.getMeta().dirty ? [slot.model.doc, 42] : [42]),
      untitledDirtyDocumentIds: () => [42],
    } as never);
    await expect(confirmLeave(deps)).resolves.toBe(false);
    expect(saveAll).toHaveBeenCalledWith({ skipUntitled: true });
    slot.model.setReadOnly(false);
    await expect(confirmLeave(deps)).resolves.toBe(true);
  });

  it("keeps a newly dirty remote document until an explicit Don't Save", async () => {
    enableRemote({
      target: { kind: "ssh", config: "devbox" },
      root: "/project",
      host: "devbox",
      os: "linux",
      commands: [],
    });
    vi.mocked(ipc.onIdeEvent).mockRestore();
    const release = vi.spyOn(ipc.commands, "docClose").mockResolvedValue({ status: "ok", data: null });
    let dirty = [7];
    vi.mocked(services.maybeEditorService).mockReturnValue({ dirtyDocumentIds: () => dirty } as never);
    deps.saveAll = async () => {
      dirty = [];
      ipc.emitLocalIdeEvent({ type: "docDirty", doc: 18, dirty: true, version: 1 });
    };
    vi.mocked(deps.ask)
      .mockResolvedValueOnce({ button: "save", checked: false })
      .mockResolvedValueOnce({ button: "discard", checked: false });
    try {
      const prevented = await close({ closeRemoteWindow: "keep", closeWithoutWelcome: true });
      expect(prevented).toHaveBeenCalledOnce();
      expect(release).not.toHaveBeenCalled();
      expect(ipc.commands.windowReadyToClose).not.toHaveBeenCalled();
      const retry = vi.fn();
      await native.close!({ preventDefault: retry });
      expect(retry).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledExactlyOnceWith(18);
      expect(ipc.commands.remoteStopBackend).not.toHaveBeenCalled();
    } finally {
      ipc.emitLocalIdeEvent({ type: "docDirty", doc: 18, dirty: false, version: 1 });
    }
  });
});

describe("native window close", () => {
  it("closes a remote opening before asking the silent host about shared projects", async () => {
    const location = "ssh://box/srv/app";
    useProject.setState({ opening: true, openingPath: location });
    useRemoteProgress.setState({ location, progress: { stage: "opening", fraction: null } });
    onTestFinished(() => useRemoteProgress.setState({ location: null, progress: null }));
    enableRemote({
      target: { kind: "ssh", config: "box" },
      host: "box",
      root: "/srv/app",
      os: "linux",
      commands: ["project_shared"],
    });
    const disconnect = vi.spyOn(ipc.commands, "remoteDisconnect").mockResolvedValue(undefined);
    deps.projectShared = vi.fn(async () => false);
    const prevented = await close({}, false, true);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(deps.ask).not.toHaveBeenCalled();
    expect(deps.projectShared).not.toHaveBeenCalled();
    expect(ipc.commands.windowReadyToClose).toHaveBeenCalledOnce();
    expect(prevented).not.toHaveBeenCalled();
  });

  it("closes a remote window whose host stopped answering, also when its edits are discarded", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    enableRemote({
      target: { kind: "ssh", config: "box" },
      host: "box",
      root: "/project",
      os: "linux",
      commands: ["project_shared"],
    });
    vi.mocked(services.maybeEditorService).mockReturnValue({ dirtyDocumentIds: () => [7] } as never);
    const release = vi.spyOn(ipc.commands, "docClose").mockReturnValue(new Promise(() => {}));
    vi.mocked(deps.ask).mockResolvedValue({ button: "discard", checked: false });
    deps.projectShared = vi.fn(() => new Promise<boolean>(() => {}));
    const closing = close({ closeRemoteWindow: "keep", closeWithoutWelcome: true });
    await vi.waitFor(() => expect(deps.projectShared).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(2 * HOST_ANSWER_MS);
    expect(await closing).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledExactlyOnceWith(7);
    expect(ipc.commands.windowReadyToClose).toHaveBeenCalledOnce();
  });

  it.each([false, true])("keeps old sessions with missing settings (LightEdit=%s)", async (lightEdit) => {
    const prevented = await close({}, lightEdit);
    expect(prevented).toHaveBeenCalledOnce();
    expect(ipc.commands.closeProject).toHaveBeenCalledOnce();
    expect(forget).not.toHaveBeenCalled();
  });

  it.each([1, 2])("closes one of %s windows when opted in", async (windows) => {
    vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
      quitting: false,
      windows,
      hasDocumentWindows: false,
      batch: false,
    });
    const prevented = await close({ closeWithoutWelcome: true, closeTabsWithWindow: true });
    expect(prevented).not.toHaveBeenCalled();
    expect(ipc.commands.closeProject).not.toHaveBeenCalled();
    expect(forget).toHaveBeenCalledOnce();
  });

  it("closes a nonlast window with defaults and keeps its saved tabs", async () => {
    vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
      quitting: false,
      windows: 2,
      hasDocumentWindows: false,
      batch: false,
    });
    const prevented = await close({});
    expect(prevented).not.toHaveBeenCalled();
    expect(ipc.commands.closeProject).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
  });

  // appQuit requests another close with the quit flag set, just as File › Exit does.
  function simulateQuit() {
    const veto = vi.fn();
    vi.spyOn(ipc.commands, "appQuit").mockImplementation(async () => {
      vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
        quitting: true,
        windows: 1,
        hasDocumentWindows: false,
        batch: true,
      });
      await native.close!({ preventDefault: veto });
    });
    return veto;
  }

  it.each(["windows", "linux"])("exits when the last %s project window closes with default settings", async (os) => {
    usePlatform.setState({ os });
    const veto = simulateQuit();
    const prevented = await close({});
    expect(prevented).toHaveBeenCalledOnce();
    expect(ipc.commands.appQuit).toHaveBeenCalledOnce();
    expect(veto).not.toHaveBeenCalled();
    expect(ipc.commands.closeProject).not.toHaveBeenCalled();
    expect(ipc.commands.windowReadyToClose).toHaveBeenCalledOnce();
  });

  it.each(["windows", "linux"])("exits when the last %s LightEdit window closes", async (os) => {
    usePlatform.setState({ os });
    const veto = simulateQuit();
    const prevented = await close({}, true);
    expect(prevented).toHaveBeenCalledOnce();
    expect(ipc.commands.appQuit).toHaveBeenCalledOnce();
    expect(veto).not.toHaveBeenCalled();
    expect(ipc.commands.closeProject).not.toHaveBeenCalled();
    expect(ipc.commands.windowReadyToClose).toHaveBeenCalledOnce();
  });

  it.each(["windows", "linux"])("keeps the %s window open when the unsaved-changes prompt is cancelled", async (os) => {
    usePlatform.setState({ os });
    const veto = simulateQuit();
    const cancel = vi.fn();
    deps.prepareClose = async () => ({ dirty: 1, discard: vi.fn(), commit: vi.fn(), cancel });
    const prevented = await close({});
    expect(prevented).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(veto).toHaveBeenCalledOnce();
    expect(ipc.commands.appCancelQuit).toHaveBeenCalledOnce();
    expect(ipc.commands.windowReadyToClose).not.toHaveBeenCalled();
    expect(ipc.commands.closeProject).not.toHaveBeenCalled();
  });

  it("asks to confirm the exit before a Windows close of the last project window", async () => {
    usePlatform.setState({ os: "windows" });
    simulateQuit();
    deps.ask = vi.fn(async () => ({ button: "cancel", checked: false }));
    const prevented = await close({ confirmExit: true });
    expect(prevented).toHaveBeenCalledOnce();
    expect(deps.ask).toHaveBeenCalledOnce();
    expect(ipc.commands.appQuit).not.toHaveBeenCalled();
    expect(ipc.commands.closeProject).not.toHaveBeenCalled();
    expect(ipc.commands.windowReadyToClose).not.toHaveBeenCalled();
  });

  it("asks about running processes even when a paired phone shares the last Linux project", async () => {
    usePlatform.setState({ os: "linux" });
    const veto = simulateQuit();
    deps.projectShared = async () => true;
    deps.runningProcesses = async () => ["server.js"];
    await close({});
    expect(deps.ask).toHaveBeenCalledOnce();
    expect(veto).toHaveBeenCalledOnce();
    expect(ipc.commands.appCancelQuit).toHaveBeenCalledOnce();
    expect(ipc.commands.windowReadyToClose).not.toHaveBeenCalled();
  });

  it("keeps a tab returning to Welcome from covering a peer's close dialog", async () => {
    vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
      quitting: false,
      windows: 1,
      hasDocumentWindows: false,
      batch: true,
    });
    let releasePeer!: (proceed: boolean) => void;
    vi.mocked(ipc.commands.windowBeginPrompt).mockReturnValue(new Promise((resolve) => (releasePeer = resolve)));

    const closing = close({});
    await vi.waitFor(() => expect(ipc.commands.windowBeginPrompt).toHaveBeenCalledOnce());
    expect(ipc.commands.closeProject).not.toHaveBeenCalled();

    releasePeer(true);
    expect(await closing).toHaveBeenCalledOnce();
    expect(ipc.commands.closeProject).toHaveBeenCalledOnce();
    expect(ipc.commands.closeProject).toHaveBeenCalledBefore(vi.mocked(ipc.commands.windowGroupCancelClose));
  });

  it("keeps the agent task's tab visible through confirmation and the transition to Welcome", async () => {
    vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
      quitting: false,
      windows: 1,
      hasDocumentWindows: false,
      batch: true,
    });
    deps.runningAgentTasks = async () => [{ id: "t1", title: "Refactor auth" }];
    let answer!: (result: { button: string; checked: boolean }) => void;
    deps.ask = vi.fn(() => new Promise<{ button: string; checked: boolean }>((resolve) => (answer = resolve)));

    const closing = close({});
    await vi.waitFor(() => expect(deps.ask).toHaveBeenCalledOnce());
    expect(ipc.commands.windowBeginPrompt).toHaveBeenCalledBefore(vi.mocked(deps.ask));
    expect(ipc.commands.closeProject).not.toHaveBeenCalled();
    expect(ipc.commands.windowReadyToClose).not.toHaveBeenCalled();
    expect(ipc.commands.windowEndPrompt).not.toHaveBeenCalled();

    answer({ button: "pause", checked: false });
    expect(await closing).toHaveBeenCalledOnce();
    expect(ipc.commands.windowBeginPrompt).toHaveBeenCalledOnce();
    expect(ipc.commands.closeProject).toHaveBeenCalledOnce();
  });

  it("closes the Welcome window without the exit prompt when confirm exit is on", async () => {
    const prevented = await close({ confirmExit: true }, false, true);
    expect(prevented).not.toHaveBeenCalled();
    expect(deps.ask).not.toHaveBeenCalled();
    expect(ipc.commands.windowReadyToClose).toHaveBeenCalledOnce();
  });

  it("still asks to confirm the exit when the last project window closes instead of showing Welcome", async () => {
    deps.ask = vi.fn(async () => ({ button: "cancel", checked: false }));
    const prevented = await close({ confirmExit: true, closeWithoutWelcome: true });
    expect(prevented).toHaveBeenCalledOnce();
    expect(deps.ask).toHaveBeenCalledOnce();
    expect(ipc.commands.closeProject).not.toHaveBeenCalled();
  });

  it("still asks to confirm the exit when a LightEdit window closes instead of showing Welcome", async () => {
    deps.ask = vi.fn(async () => ({ button: "cancel", checked: false }));
    const prevented = await close({ confirmExit: true, closeWithoutWelcome: true }, true);
    expect(prevented).toHaveBeenCalledOnce();
    expect(deps.ask).toHaveBeenCalledOnce();
  });

  it.each([false, true])("keeps tabs after cancelling unsaved changes (close window=%s)", async (closeWindow) => {
    const cancel = vi.fn();
    deps.prepareClose = async () => ({ dirty: 1, discard: vi.fn(), commit: vi.fn(), cancel });
    const prevented = await close({ closeWithoutWelcome: closeWindow, closeTabsWithWindow: true });
    expect(prevented).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(forget).not.toHaveBeenCalled();
    expect(ipc.commands.closeProject).not.toHaveBeenCalled();
  });

  it("keeps tabs when saving fails", async () => {
    deps.prepareClose = async () => ({ dirty: 1, discard: vi.fn(), commit: vi.fn(), cancel: vi.fn() });
    deps.ask = async () => ({ button: "save", checked: false });
    deps.saveAll = async () => {
      throw new Error("disk full");
    };
    const prevented = await close({ closeWithoutWelcome: true, closeTabsWithWindow: true });
    expect(prevented).toHaveBeenCalledOnce();
    expect(forget).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "honors Don't Save after a persistent draft edit rejection (close window=%s)",
    async (closeWindow) => {
      useProject.setState({ project: { root: "/project", name: "project" }, lightEdit: false } as never);
      const backend = createMemoryBackend({});
      const edit = vi.spyOn(backend, "edit").mockRejectedValue(new Error("edit failed"));
      const ctrl = new EditorController(backend);
      ctrl.start();
      try {
        await ctrl.openUntitled({ focus: false });
        const tabs = useTabs.getState();
        const slot = ctrl.slotFor(tabs.panes[tabs.activePane]!.active!)!;
        slot.dispatchLocal({ changes: { from: 0, insert: "pending draft" } });
        await slot.model.sync.whenIdle();
        expect(edit).toHaveBeenCalled();
        expect(slot.model.sync.idle).toBe(false);
        vi.mocked(services.maybeEditorService).mockReturnValue({
          dirtyDocumentIds: () => (slot.model.getMeta().dirty ? [slot.model.doc] : []),
        } as never);
        deps.prepareClose = () => ctrl.prepareClose();
        vi.mocked(deps.ask).mockResolvedValue({ button: "discard", checked: false });

        const prevented = await close({ closeWithoutWelcome: closeWindow });

        expect(deps.ask).toHaveBeenCalledOnce();
        expect(deps.saveAll).not.toHaveBeenCalled();
        expect(deps.onSaveFailed).not.toHaveBeenCalled();
        expect(prevented).toHaveBeenCalledTimes(closeWindow ? 0 : 1);
        expect(ipc.commands.windowReadyToClose).toHaveBeenCalledTimes(closeWindow ? 1 : 0);
        expect(ipc.commands.closeProject).toHaveBeenCalledTimes(closeWindow ? 0 : 1);
      } finally {
        ctrl.stop();
        useTabs.setState(initialTabsState(), true);
      }
    },
  );

  it("stays open when an untitled buffer's Save As is cancelled", async () => {
    vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
      quitting: false,
      windows: 2,
      hasDocumentWindows: false,
      batch: false,
    });
    vi.mocked(services.maybeEditorService).mockReturnValue({
      forgetSavedTabs: forget,
      keepSavedTabs: keep,
      dirtyDocumentIds: () => [],
      untitledDirtyDocumentIds: () => ["untitled:1"],
      cancelClose: vi.fn(),
    } as never);
    deps.prepareClose = async () => ({ dirty: 1, discard: vi.fn(), commit: vi.fn(), cancel: vi.fn() });
    deps.ask = async () => ({ button: "save", checked: false });
    const prevented = await close({});
    expect(deps.saveAll).toHaveBeenCalledOnce();
    expect(prevented).toHaveBeenCalledOnce();
    expect(ipc.commands.windowGroupCancelClose).toHaveBeenCalled();
  });

  it("restores saved tabs if returning to Welcome fails", async () => {
    vi.mocked(ipc.commands.closeProject).mockRejectedValue(new Error("close failed"));
    const prevented = await close({ closeTabsWithWindow: true });
    expect(prevented).toHaveBeenCalledOnce();
    expect(forget).toHaveBeenCalledOnce();
    expect(keep).toHaveBeenCalledOnce();
    expect(deps.onSaveFailed).toHaveBeenCalledOnce();
  });

  it("flushes saved editor tabs and leaves remote processes running when closing a remote window", async () => {
    enableRemote({
      target: { kind: "ssh", config: "devbox" },
      root: "/project",
      host: "coder@devbox:22",
      os: "linux",
      commands: [],
    });
    vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
      quitting: false,
      windows: 2,
      hasDocumentWindows: false,
      batch: false,
    });
    vi.mocked(deps.ask).mockResolvedValueOnce({ button: "keep", checked: false });
    const terminate = vi.fn(async () => {});
    deps.runningProcesses = vi.fn(async () => ["docker compose up"]);
    deps.terminate = terminate;

    const prevented = await close({});
    expect(prevented).not.toHaveBeenCalled();
    expect(deps.runningProcesses).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();
    expect(ipc.commands.remoteStopBackend).not.toHaveBeenCalled();
    expect(flushSession).toHaveBeenCalledOnce();
  });

  it("remembers the remote backend choice when Don't ask again is checked, and applies it without asking", async () => {
    enableRemote({
      target: { kind: "ssh", config: "devbox" },
      root: "/project",
      host: "devbox",
      os: "linux",
      commands: [],
    });
    vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
      quitting: false,
      windows: 2,
      hasDocumentWindows: false,
      batch: false,
    });
    const remember = vi.fn(async () => {});
    deps.rememberRemoteClose = remember;
    deps.ask = vi.fn(async () => ({ button: "stop", checked: true }));
    await close({});
    expect(deps.ask).toHaveBeenCalledWith(expect.objectContaining({ checkbox: "Don't ask again" }));
    expect(remember).toHaveBeenCalledWith("stop");
    expect(ipc.commands.remoteStopBackend).toHaveBeenCalledOnce();

    for (const [choice, stops] of [
      ["stop", 1],
      ["keep", 0],
    ] as const) {
      uninstall?.();
      vi.mocked(ipc.commands.remoteStopBackend).mockClear();
      deps.ask = vi.fn(async () => ({ button: "cancel", checked: false }));
      // oxlint-disable-next-line no-await-in-loop -- each close installs and fires its own guard
      const prevented = await close({ closeRemoteWindow: choice });
      expect(prevented).not.toHaveBeenCalled();
      expect(deps.ask).not.toHaveBeenCalled();
      expect(ipc.commands.remoteStopBackend).toHaveBeenCalledTimes(stops);
    }
  });
});

// A quit can start outside the window (Dock, logout, another window): its prompts are drawn
// inside the window, so it has to come forward before asking.
describe("quitting from outside the window", () => {
  // A window that passed its checks waits at the barrier while a peer asks; an edit made then
  // would close without being asked about, so the page takes no input until the batch decides.
  // jsdom does not implement inert, so these check the attribute; WebKit/Chromium block input with it.
  describe("waiting at the close barrier", () => {
    const resumeKeys = vi.fn();
    const frozen = () =>
      document.body.hasAttribute("inert") &&
      vi.mocked(keymap.suspendKeyboardDispatch).mock.calls.length === 1 &&
      resumeKeys.mock.calls.length === 0;
    let frozenWhileWaiting: boolean | undefined;
    beforeEach(() => {
      frozenWhileWaiting = undefined;
      vi.spyOn(keymap, "suspendKeyboardDispatch").mockReturnValue(resumeKeys);
      vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
        quitting: true,
        windows: 2,
        hasDocumentWindows: false,
        batch: true,
      });
    });
    function waitAt(result: () => Promise<boolean>) {
      vi.mocked(ipc.commands.windowReadyToClose).mockImplementationOnce(async () => {
        frozenWhileWaiting = frozen();
        return result();
      });
    }

    it("freezes the page and leaves it frozen as the window closes", async () => {
      waitAt(async () => true);
      const prevented = await close({});
      expect(frozenWhileWaiting).toBe(true);
      expect(prevented).not.toHaveBeenCalled();
      expect(document.body.hasAttribute("inert")).toBe(true);
      expect(resumeKeys).not.toHaveBeenCalled();
    });

    it("unfreezes and refocuses when a peer cancels the batch", async () => {
      const input = document.createElement("textarea");
      document.body.append(input);
      input.focus();
      waitAt(async () => {
        expect(document.activeElement).not.toBe(input);
        return false;
      });
      const prevented = await close({});
      expect(frozenWhileWaiting).toBe(true);
      expect(prevented).toHaveBeenCalledOnce();
      expect(document.body.hasAttribute("inert")).toBe(false);
      expect(resumeKeys).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(input);
      expect(ipc.commands.appCancelQuit).not.toHaveBeenCalled();
      input.remove();
    });

    it("unfreezes when waiting fails", async () => {
      waitAt(async () => {
        throw new Error("ipc down");
      });
      const prevented = await close({});
      expect(frozenWhileWaiting).toBe(true);
      expect(prevented).toHaveBeenCalledOnce();
      expect(document.body.hasAttribute("inert")).toBe(false);
      expect(resumeKeys).toHaveBeenCalledOnce();
      expect(ipc.commands.appCancelQuit).toHaveBeenCalledOnce();
    });

    it("keeps a dialog left open from acting on Enter while the window waits", async () => {
      const onDelete = vi.fn();
      const dialog = render(
        createElement(Dialog, {
          open: true,
          onClose: () => {},
          title: "Delete",
          buttons: [{ label: "Delete", role: "default", onClick: onDelete }],
          children: "Delete the selected files?",
        }),
      );
      waitAt(async () => {
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        return false;
      });
      await close({});
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      dialog.unmount();
      expect(frozenWhileWaiting).toBe(true);
      // Only the Enter pressed after the batch was cancelled reaches the dialog.
      expect(onDelete).toHaveBeenCalledOnce();
    });
  });

  function recordingDeps(button: string) {
    const asked: PromptRequest[] = [];
    const d: CloseDeps = {
      ...deps,
      ask: async (r: PromptRequest) => {
        native.order.push("ask");
        asked.push(r);
        return { button, checked: false };
      },
    };
    return { d, asked };
  }

  beforeEach(() => {
    native.order = [];
    vi.spyOn(ipc.commands, "appQuit").mockResolvedValue(undefined);
  });

  it("raises the window before asking to confirm the quit", async () => {
    useProject.setState({
      project: { root: "/project", name: "project" },
      lightEdit: false,
      settings: { general: { confirmExit: true } },
    } as never);
    const { d, asked } = recordingDeps("exit");
    await quitApp(d);
    expect(asked).toHaveLength(1);
    expect(native.order).toEqual(["unminimize", "show", "setFocus", "ask"]);
    expect(ipc.commands.appQuit).toHaveBeenCalledOnce();
  });

  it("does not touch the window when the confirmation is off", async () => {
    useProject.setState({
      project: { root: "/project", name: "project" },
      lightEdit: false,
      settings: { general: { confirmExit: false } },
    } as never);
    const { d } = recordingDeps("exit");
    await quitApp(d);
    expect(native.order).toEqual([]);
    expect(ipc.commands.appQuit).toHaveBeenCalledOnce();
  });

  it("quits without asking when only the Welcome screen is open", async () => {
    useProject.setState({
      project: null,
      lightEdit: false,
      settings: { general: { confirmExit: true } },
    } as never);
    const { d, asked } = recordingDeps("exit");
    await quitApp(d);
    expect(asked).toEqual([]);
    expect(native.order).toEqual([]);
    expect(ipc.commands.appQuit).toHaveBeenCalledOnce();
  });

  it("still asks to confirm the quit from the Welcome screen while project windows are open", async () => {
    useProject.setState({
      project: null,
      lightEdit: false,
      settings: { general: { confirmExit: true } },
    } as never);
    vi.mocked(ipc.commands.windowCloseContext).mockResolvedValueOnce({
      quitting: false,
      windows: 2,
      hasDocumentWindows: false,
      batch: false,
    });
    const { d, asked } = recordingDeps("cancel");
    await quitApp(d);
    expect(asked).toHaveLength(1);
    expect(ipc.commands.appQuit).not.toHaveBeenCalled();
  });

  it("still asks to confirm the quit from a LightEdit window", async () => {
    useProject.setState({
      project: null,
      lightEdit: true,
      settings: { general: { confirmExit: true } },
    } as never);
    const { d, asked } = recordingDeps("cancel");
    await quitApp(d);
    expect(asked).toHaveLength(1);
    expect(ipc.commands.appQuit).not.toHaveBeenCalled();
  });

  it("leaves a window with nothing to ask where it is while the app quits", async () => {
    vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
      quitting: true,
      windows: 2,
      hasDocumentWindows: false,
      batch: true,
    });
    deps.runningProcesses = async () => [];
    const { d, asked } = recordingDeps("cancel");
    useProject.setState({
      project: { root: "/project", name: "project" },
      lightEdit: false,
      settings: { general: {} },
    } as never);
    uninstall = installCloseGuard(d);
    await vi.waitFor(() => expect(native.close).toBeDefined());
    await native.close!({ preventDefault: vi.fn() });
    expect(asked).toEqual([]);
    expect(native.order).toEqual([]);
    expect(ipc.commands.windowBeginPrompt).not.toHaveBeenCalled();
    expect(ipc.commands.windowReadyToClose).toHaveBeenCalledOnce();
  });

  it("raises each window before the prompts a quit makes it show", async () => {
    vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
      quitting: true,
      windows: 2,
      hasDocumentWindows: false,
      batch: true,
    });
    deps.runningProcesses = async () => ["server.js"];
    const { d } = recordingDeps("cancel");
    useProject.setState({
      project: { root: "/project", name: "project" },
      lightEdit: false,
      settings: { general: {} },
    } as never);
    uninstall = installCloseGuard(d);
    await vi.waitFor(() => expect(native.close).toBeDefined());
    await native.close!({ preventDefault: vi.fn() });
    expect(native.order.slice(0, 4)).toEqual(["unminimize", "show", "setFocus", "ask"]);
    expect(ipc.commands.windowBeginPrompt).toHaveBeenCalledOnce();
    expect(ipc.commands.windowEndPrompt).toHaveBeenCalledOnce();
    expect(ipc.commands.appCancelQuit).toHaveBeenCalledOnce();
  });

  it("restores saved tabs and stays open when a peer cancels the batch at the close barrier", async () => {
    vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
      quitting: true,
      windows: 2,
      hasDocumentWindows: false,
      batch: true,
    });
    vi.mocked(ipc.commands.windowReadyToClose).mockResolvedValueOnce(false);
    const prevented = await close({ closeTabsWithWindow: true });
    expect(prevented).toHaveBeenCalledOnce();
    expect(forget).toHaveBeenCalledOnce();
    expect(keep).toHaveBeenCalledOnce();
    expect(ipc.commands.appCancelQuit).not.toHaveBeenCalled();
  });

  it("skips prompting when a peer already cancelled the batch while waiting for the prompt turn", async () => {
    vi.mocked(ipc.commands.windowCloseContext).mockResolvedValue({
      quitting: true,
      windows: 2,
      hasDocumentWindows: false,
      batch: true,
    });
    vi.mocked(ipc.commands.windowBeginPrompt).mockResolvedValueOnce(false);
    deps.runningProcesses = async () => ["server.js"];
    const { d, asked } = recordingDeps("terminate");
    useProject.setState({
      project: { root: "/project", name: "project" },
      lightEdit: false,
      settings: { general: {} },
    } as never);
    uninstall = installCloseGuard(d);
    await vi.waitFor(() => expect(native.close).toBeDefined());
    const preventDefault = vi.fn();
    await native.close!({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(asked).toEqual([]);
    expect(native.order).toEqual([]);
    expect(ipc.commands.appCancelQuit).not.toHaveBeenCalled();
  });

  it("prompts for active local agent tasks, supports Close & Auto-Resume, and rolls back if save is cancelled", async () => {
    const armAutoResume = vi.fn(async () => {});
    const disableConfirmAgents = vi.fn(async () => {});
    deps.runningAgentTasks = async () => [{ id: "t1", title: "Refactor auth" }];
    deps.armAutoResumeAgents = armAutoResume;
    deps.disableConfirmTerminateAgents = disableConfirmAgents;

    // 1. Choosing Close & Auto-Resume + Don't ask again, then cancelling Unsaved Changes rolls back armAutoResume!
    const responses = [
      { button: "resumeOnReopen", checked: true },
      { button: "cancel", checked: false },
    ];
    deps.ask = vi.fn(async () => responses.shift() ?? { button: "cancel", checked: false });
    deps.prepareClose = async () => ({ dirty: 1, discard: vi.fn(), commit: vi.fn(), cancel: vi.fn() });
    const prevented1 = await close({ closeWithoutWelcome: true });
    expect(prevented1).toHaveBeenCalledOnce();
    expect(disableConfirmAgents).toHaveBeenCalledOnce();
    expect(armAutoResume).toHaveBeenNthCalledWith(1, ["t1"], true);
    expect(armAutoResume).toHaveBeenNthCalledWith(2, ["t1"], false);

    // 2. Clean close with Close & Auto-Resume keeps armAutoResume armed.
    uninstall?.();
    armAutoResume.mockClear();
    deps.prepareClose = undefined;
    deps.ask = vi.fn(async () => ({ button: "resumeOnReopen", checked: false }));
    const prevented2 = await close({ closeWithoutWelcome: true });
    expect(prevented2).not.toHaveBeenCalled();
    expect(armAutoResume).toHaveBeenCalledTimes(1);
    expect(armAutoResume).toHaveBeenCalledWith(["t1"], true);
  });

  it("skips the agent pause prompt when keeping a remote backend running, and prompts when stopping it", async () => {
    enableRemote({
      target: { kind: "ssh", config: "devbox" },
      root: "/srv/app",
      host: "devbox",
      os: "linux",
      commands: [],
    });
    const runningAgentTasks = vi.fn(async () => [{ id: "r1", title: "Remote build" }]);
    deps.runningAgentTasks = runningAgentTasks;

    // Keep Backend Running: remote agents continue on the daemon, so no agent pause dialog is shown.
    deps.ask = vi.fn(async () => ({ button: "keep", checked: false }));
    await close({ closeWithoutWelcome: true });
    expect(runningAgentTasks).not.toHaveBeenCalled();

    // Stop Backend: stopping the remote daemon interrupts remote agents, so the agent pause dialog is shown.
    uninstall?.();
    const prompts: PromptRequest[] = [];
    const answers = [
      { button: "stop", checked: false },
      { button: "pause", checked: false },
    ];
    deps.ask = vi.fn(async (req) => {
      prompts.push(req);
      return answers.shift() ?? { button: "cancel", checked: false };
    });
    await close({ closeWithoutWelcome: true });
    expect(runningAgentTasks).toHaveBeenCalledOnce();
    expect(prompts.map((p) => p.title)).toEqual([
      "Close Remote Development Window",
      "Agent Task 'Remote build' Is Running",
    ]);
  });
});

describe("Don't Save on a project another window keeps", () => {
  function withDirtyEditor() {
    vi.mocked(services.maybeEditorService).mockReturnValue({
      forgetSavedTabs: forget,
      keepSavedTabs: keep,
      flushSession,
      dirtyDocumentIds: () => [7],
      cancelClose: vi.fn(),
    } as never);
    return vi.spyOn(ipc.commands, "docClose").mockResolvedValue({ status: "ok", data: null });
  }

  it("closes only this window's dirty documents so a discarded draft cannot reappear elsewhere", async () => {
    vi.mocked(ipc.onIdeEvent).mockRestore();
    deps.projectShared = vi.fn(async () => true);
    const release = withDirtyEditor();
    vi.mocked(deps.ask).mockResolvedValue({ button: "discard", checked: false });
    // Another window's dirty document reaches this window over the shared project's event stream.
    ipc.emitLocalIdeEvent({ type: "docDirty", doc: 99, dirty: true, version: 1 });
    try {
      await close({});
      expect(release).toHaveBeenCalledExactlyOnceWith(7);
      expect(ipc.commands.closeProject).toHaveBeenCalledOnce();
    } finally {
      ipc.emitLocalIdeEvent({ type: "docDirty", doc: 99, dirty: false, version: 1 });
    }
  });

  // #11143: the other window's dirty document reaches this one over the shared event stream.
  function editorWithOwnDirty(own: number[]) {
    let dirty = own;
    vi.mocked(services.maybeEditorService).mockReturnValue({
      forgetSavedTabs: forget,
      keepSavedTabs: keep,
      flushSession,
      dirtyDocumentIds: () => dirty,
      cancelClose: vi.fn(),
    } as never);
    vi.mocked(deps.saveAll).mockImplementation(async () => {
      dirty = [];
    });
  }

  /** Installs the guard, lets another window's document go dirty, then closes this window one way or the other. */
  async function closeWithOtherWindowDirty(how: string) {
    vi.mocked(ipc.onIdeEvent).mockRestore();
    useProject.setState({ project: { root: "/project", name: "project" }, lightEdit: false } as never);
    uninstall = installCloseGuard(deps);
    await vi.waitFor(() => expect(native.close).toBeDefined());
    ipc.emitLocalIdeEvent({ type: "docDirty", doc: 99, dirty: true, version: 1 });
    try {
      if (how === "window close") await native.close!({ preventDefault: vi.fn() });
      else return await confirmLeave(deps, "project", false);
    } finally {
      ipc.emitLocalIdeEvent({ type: "docDirty", doc: 99, dirty: false, version: 1 });
    }
  }

  it.each(["window close", "Close Project"])(
    "%s asks only about this window's documents while another window keeps the project",
    async (how) => {
      deps.projectShared = vi.fn(async () => true);
      editorWithOwnDirty([7]);
      vi.mocked(deps.ask).mockResolvedValue({ button: "save", checked: false });
      const left = await closeWithOtherWindowDirty(how);
      if (how === "window close") expect(ipc.commands.closeProject).toHaveBeenCalledOnce();
      else expect(left).toBe(true);
      expect(deps.ask).toHaveBeenCalledOnce();
      expect(vi.mocked(deps.ask).mock.calls[0]![0].body).toMatch(/\b1\b/);
      expect(deps.saveAll).toHaveBeenCalledOnce();
      expect(deps.onSaveFailed).not.toHaveBeenCalled();
    },
  );

  it.each(["window close", "Close Project"])(
    "%s of a clean window doesn't ask about another window's unsaved document",
    async (how) => {
      deps.projectShared = vi.fn(async () => true);
      editorWithOwnDirty([]);
      const left = await closeWithOtherWindowDirty(how);
      if (how === "window close") expect(ipc.commands.closeProject).toHaveBeenCalledOnce();
      else expect(left).toBe(true);
      expect(deps.ask).not.toHaveBeenCalled();
    },
  );

  it.each(["window close", "Close Project"])(
    "%s of the project's last window still asks about documents only the backend reports dirty",
    async (how) => {
      deps.projectShared = vi.fn(async () => false);
      editorWithOwnDirty([]);
      const left = await closeWithOtherWindowDirty(how);
      expect(deps.ask).toHaveBeenCalledOnce();
      expect(vi.mocked(deps.ask).mock.calls[0]![0].body).toMatch(/\b1\b/);
      if (how === "window close") expect(ipc.commands.closeProject).not.toHaveBeenCalled();
      else expect(left).toBe(false);
    },
  );

  it("leaves documents alone when the close stops the project", async () => {
    deps.projectShared = vi.fn(async () => false);
    const release = withDirtyEditor();
    vi.mocked(deps.ask).mockResolvedValue({ button: "discard", checked: false });
    await close({ closeWithoutWelcome: true });
    expect(release).not.toHaveBeenCalled();
  });
});
