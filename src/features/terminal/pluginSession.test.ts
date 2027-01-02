/**
 * Keyed plugin terminal sessions (#10979): refocusing by operation across
 * Move to Editor / Move to Terminal, focus routing without popping the bottom
 * Terminal tool window, concurrent start deduplication, and cleanup on close/exit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeActionOrThrow } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import type { EditorInput } from "@/workbench/contributions";

const fakeEditor = vi.hoisted(() => {
  const open: { input: EditorInput; title: string }[] = [];
  let active: EditorInput | null = null;
  const openInput = vi.fn(async (input: EditorInput, _options?: unknown) => {
    const existing = open.find((t) => t.input.key === input.key);
    if (!existing)
      open.push({ input, title: String((input.data as { name?: string } | undefined)?.name ?? "Terminal") });
    active = existing ? existing.input : input;
  });
  const closeInput = vi.fn(async (key: string) => {
    const idx = open.findIndex((t) => t.input.key === key);
    if (idx >= 0) open.splice(idx, 1);
    if (active?.key === key) active = open[0]?.input ?? null;
    return true;
  });
  return {
    open,
    reset() {
      open.length = 0;
      active = null;
      openInput.mockClear();
      closeInput.mockClear();
    },
    service: {
      openInput,
      closeInput,
      openTabs: () => [...open],
      activeInput: () => active,
    },
  };
});

const toolWindows = vi.hoisted(() => ({ hide: vi.fn(), show: vi.fn() }));

vi.mock("./session", () => ({
  TerminalSession: class FakeTerminalSession {
    key: string;
    state: { cwd: string; status: string; title: string; terminalId: number | null; appTitle: string | null };
    opts: {
      key: string;
      cwd: string;
      onChange: (key: string, snapshot: unknown) => void;
      onFocus: (key: string) => void;
      onExit?: (key: string) => void;
      onCompletion?: (key: string, info: unknown) => void;
      command?: {
        program: string;
        args: string[];
        spawn?: (cols: number, rows: number, output: unknown) => Promise<{ id: number; title: string }>;
        onExit?: (status: number | null, closed: boolean) => void;
      };
    };
    host: HTMLElement;
    disposed = false;
    focusCalls = 0;
    constructor(opts: FakeTerminalSession["opts"]) {
      this.key = opts.key;
      this.opts = opts;
      this.host = document.createElement("div");
      this.state = { cwd: opts.cwd, status: "idle", title: "Local", terminalId: null, appTitle: null };
    }
    get persistedTerminalId() {
      return this.state.terminalId;
    }
    get isDisposed() {
      return this.disposed;
    }
    rebind(owner: Pick<FakeTerminalSession["opts"], "onChange" | "onFocus" | "onExit" | "onCompletion">) {
      this.opts = { ...this.opts, ...owner, onExit: owner.onExit };
      this.opts.onChange(this.key, this.state);
    }
    focus() {
      this.focusCalls++;
    }
    async start() {
      if (this.state.status === "running" || this.state.status === "starting") return;
      this.state = { ...this.state, status: "starting" };
      this.opts.onChange(this.key, this.state);
      try {
        const info = this.opts.command?.spawn ? await this.opts.command.spawn(80, 24, {}) : { id: 1, title: "sh" };
        if (this.disposed) return;
        this.state = { ...this.state, status: "running", terminalId: info.id, title: info.title };
        this.opts.onChange(this.key, this.state);
      } catch {
        this.state = { ...this.state, status: "error", terminalId: null };
        this.opts.onChange(this.key, this.state);
      }
    }
    exited(code: number | null) {
      if (this.disposed) return;
      this.opts.command?.onExit?.(code, false);
      this.state = { ...this.state, status: "exited", terminalId: null };
      this.opts.onChange(this.key, this.state);
    }
    dispose(kill = true) {
      if (this.disposed) return;
      this.disposed = true;
      if (kill && (this.state.status === "running" || this.state.status === "starting")) {
        this.opts.command?.onExit?.(null, true);
      }
    }
  },
}));

vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  editorService: () => fakeEditor.service,
  maybeEditorService: () => fakeEditor.service,
  toolWindowService: () => toolWindows,
}));

import { moveEditorToTerminal, moveTerminalToEditor } from "./cli";
import { cliSession, disposeAllClis, disposeCli } from "./cliSessions";
import { activate } from "./index";
import { closeAll, getSession, unbindTerminals, useTerminals } from "./store";

let deactivate: (() => void) | null = null;

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  fakeEditor.reset();
  toolWindows.hide.mockClear();
  toolWindows.show.mockClear();
  useProject.setState({ project: { root: "/repo" } as never });
  setContext("projectOpen", true);
  deactivate = activate();
});

afterEach(() => {
  deactivate?.();
  deactivate = null;
  disposeAllClis();
  unbindTerminals();
  closeAll();
  clearContext("projectOpen");
  useProject.setState({ project: null, settings: null });
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** Mirrors `PluginHost::spawn_terminal_session`: one PTY spawn per operation id. */
function makeOneShotSpawn() {
  let spawned = false;
  let nextId = 10;
  return vi.fn(async () => {
    if (spawned) throw new Error("terminal operation already started or project changed");
    spawned = true;
    return { id: nextId++, title: "plugin-cli" };
  });
}

describe("plugin terminal session refocus across Move to Editor / Move to Terminal", () => {
  it("refocuses a moved plugin terminal in the Editor without respawning or opening the Terminal tool window", async () => {
    const spawn = makeOneShotSpawn();
    const onExit = vi.fn();
    const request = {
      kind: "terminal" as const,
      operation: "plugin-op-1",
      title: "Agent CLI",
      program: "/usr/bin/agent-cli",
      cwd: "/repo",
      spawn,
      onExit,
    };

    // 1. Open in the Terminal tool window.
    await executeActionOrThrow("terminal.pluginSession", request);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(toolWindows.show).toHaveBeenCalledWith("terminal", true);
    const initialTab = useTerminals.getState().tabs[0]!;
    const session = getSession(initialTab.session)! as unknown as { focusCalls: number };

    // 2. Move the running plugin terminal into the Editor area.
    await moveTerminalToEditor(initialTab.id);
    expect(useTerminals.getState().tabs).toHaveLength(0);
    expect(fakeEditor.open).toHaveLength(1);
    const movedInput = fakeEditor.open[0]!.input;
    expect(cliSession(movedInput.key)).toBe(session);

    // 3. Re-invoking `open_terminal_session` with the same operation must refocus the editor tab,
    //    NOT respawn and NOT pop open the bottom Terminal tool window.
    fakeEditor.service.openInput.mockClear();
    toolWindows.show.mockClear();
    const focusBefore = session.focusCalls;
    await executeActionOrThrow("terminal.pluginSession", request);

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(useTerminals.getState().tabs).toHaveLength(0);
    expect(fakeEditor.service.openInput).toHaveBeenCalledExactlyOnceWith(movedInput, { focus: true });
    expect(session.focusCalls).toBeGreaterThan(focusBefore);
    expect(toolWindows.show).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();

    // 4. Move the plugin terminal back to the Terminal tool window -> refocusing works there too!
    await moveEditorToTerminal(movedInput.key);
    expect(fakeEditor.open).toHaveLength(0);
    expect(useTerminals.getState().tabs).toHaveLength(1);
    const dockedTab = useTerminals.getState().tabs[0]!;
    expect(dockedTab.id).not.toBe(initialTab.id); // new tab id minted by adoptTab

    fakeEditor.service.openInput.mockClear();
    toolWindows.show.mockClear();
    await executeActionOrThrow("terminal.pluginSession", request);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(useTerminals.getState().activeTab).toBe(dockedTab.id);
    expect(toolWindows.show).toHaveBeenCalledWith("terminal", true);
    expect(fakeEditor.service.openInput).not.toHaveBeenCalled();
  });

  it("cleans up the plugin operation when a moved editor tab is closed or exits, allowing a fresh session", async () => {
    const spawn1 = makeOneShotSpawn();
    const onExit1 = vi.fn();
    await executeActionOrThrow("terminal.pluginSession", {
      kind: "terminal",
      operation: "plugin-op-2",
      title: "Runner",
      program: "/usr/bin/runner",
      cwd: "/repo",
      spawn: spawn1,
      onExit: onExit1,
    });
    const tab = useTerminals.getState().tabs[0]!;
    await moveTerminalToEditor(tab.id);
    const movedKey = fakeEditor.open[0]!.input.key;

    // Closing the editor tab ends the PTY and notifies the plugin owner (`closed = true`).
    disposeCli(movedKey);
    expect(onExit1).toHaveBeenCalledExactlyOnceWith(null, true);

    // Re-opening after close starts a fresh session cleanly.
    const spawn2 = makeOneShotSpawn();
    const onExit2 = vi.fn();
    await executeActionOrThrow("terminal.pluginSession", {
      kind: "terminal",
      operation: "plugin-op-2",
      title: "Runner",
      program: "/usr/bin/runner",
      cwd: "/repo",
      spawn: spawn2,
      onExit: onExit2,
    });
    expect(spawn2).toHaveBeenCalledTimes(1);
    expect(useTerminals.getState().tabs).toHaveLength(1);

    // Move to editor again and let the process exit naturally (`closed = false`).
    await moveTerminalToEditor(useTerminals.getState().tabs[0]!.id);
    const movedKey2 = fakeEditor.open[fakeEditor.open.length - 1]!.input.key;
    (cliSession(movedKey2) as unknown as { exited: (code: number | null) => void }).exited(0);
    expect(onExit2).toHaveBeenCalledExactlyOnceWith(0, false);

    // Re-opening after natural exit also spawns a fresh session cleanly.
    const spawn3 = makeOneShotSpawn();
    await executeActionOrThrow("terminal.pluginSession", {
      kind: "terminal",
      operation: "plugin-op-2",
      title: "Runner",
      program: "/usr/bin/runner",
      cwd: "/repo",
      spawn: spawn3,
      onExit: vi.fn(),
    });
    expect(spawn3).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent calls while the first spawn is still starting, and cleans up if moved before spawn fails", async () => {
    let resolveSpawn!: (info: { id: number; title: string }) => void;
    const spawn = vi.fn(
      () =>
        new Promise<{ id: number; title: string }>((resolve) => {
          resolveSpawn = resolve;
        }),
    );
    const request = {
      kind: "terminal" as const,
      operation: "plugin-op-concurrent",
      title: "Slow",
      program: "/usr/bin/slow",
      cwd: "/repo",
      spawn,
      onExit: vi.fn(),
    };

    const first = executeActionOrThrow("terminal.pluginSession", request);
    const second = executeActionOrThrow("terminal.pluginSession", request);
    let secondSettled = false;
    void second.then(() => {
      secondSettled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    // Second call waits for the in-flight spawn to finish rather than double-spawning or returning early.
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(secondSettled).toBe(false);
    expect(useTerminals.getState().tabs).toHaveLength(1);

    resolveSpawn({ id: 99, title: "slow" });
    await Promise.all([first, second]);
    expect(secondSettled).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(useTerminals.getState().tabs).toHaveLength(1);

    // If moved to Editor while starting and spawn then rejects, both callers fail and the moved editor tab is disposed.
    let rejectFail!: (err: Error) => void;
    const failSpawn = vi.fn(
      () =>
        new Promise<{ id: number; title: string }>((_, reject) => {
          rejectFail = reject;
        }),
    );
    const failReq = {
      kind: "terminal" as const,
      operation: "plugin-op-fail-moved",
      title: "Failing",
      program: "/usr/bin/fail",
      cwd: "/repo",
      spawn: failSpawn,
      onExit: vi.fn(),
    };
    const failing = executeActionOrThrow("terminal.pluginSession", failReq);
    const failingSecond = executeActionOrThrow("terminal.pluginSession", failReq);
    // Let the action resolve `loadTerminalRuntime()` and create the tab before moving it.
    await vi.waitFor(() => expect(useTerminals.getState().tabs.some((t) => t.name === "Failing")).toBe(true));
    const createdTab = useTerminals.getState().tabs.find((t) => t.name === "Failing")!;
    await moveTerminalToEditor(createdTab.id);
    const failedKey = fakeEditor.open[0]!.input.key;
    expect(cliSession(failedKey)).toBeDefined();

    rejectFail(new Error("spawn failed"));
    await expect(failing).rejects.toThrow("Terminal did not start");
    await expect(failingSecond).rejects.toThrow("Terminal did not start");
    expect(failSpawn).toHaveBeenCalledTimes(1);
    expect(cliSession(failedKey)).toBeUndefined();
    expect(fakeEditor.service.closeInput).toHaveBeenCalledWith(failedKey);
  });

  it("refocuses a backgrounded plugin editor tab without popping the Terminal tool window, and handles remote project switches", async () => {
    const spawn = makeOneShotSpawn();
    const request = {
      kind: "terminal" as const,
      operation: "plugin-op-bg",
      title: "Backgrounded",
      program: "/usr/bin/bg",
      cwd: "/repo",
      spawn,
      onExit: vi.fn(),
    };
    await executeActionOrThrow("terminal.pluginSession", request);
    await moveTerminalToEditor(useTerminals.getState().tabs[0]!.id);
    const cliInput = fakeEditor.open[0]!.input;

    // Open another file tab so the moved plugin terminal becomes a background tab.
    await fakeEditor.service.openInput({ kind: "file", key: "/repo/a.ts", path: "/repo/a.ts" }, { focus: true });
    expect(fakeEditor.service.activeInput()?.key).toBe("/repo/a.ts");

    fakeEditor.service.openInput.mockClear();
    toolWindows.show.mockClear();
    await executeActionOrThrow("terminal.pluginSession", request);
    expect(fakeEditor.service.openInput).toHaveBeenCalledExactlyOnceWith(cliInput, { focus: true });
    expect(fakeEditor.service.activeInput()?.key).toBe(cliInput.key);
    expect(toolWindows.show).not.toHaveBeenCalled();

    // Simulating a remote project switch (`disposeAllClis(false)`) clears the old CLI session without throwing on reuse.
    disposeAllClis(false);
    fakeEditor.reset();
    const spawnAfterSwitch = makeOneShotSpawn();
    await executeActionOrThrow("terminal.pluginSession", { ...request, spawn: spawnAfterSwitch });
    expect(spawnAfterSwitch).toHaveBeenCalledTimes(1);
    expect(useTerminals.getState().tabs).toHaveLength(1);

    // Simulating a remote switch on a tool-window tab (`closeAll(false)`) also purges tracking cleanly.
    closeAll(false);
    const spawnAfterCloseAll = makeOneShotSpawn();
    await executeActionOrThrow("terminal.pluginSession", { ...request, spawn: spawnAfterCloseAll });
    expect(spawnAfterCloseAll).toHaveBeenCalledTimes(1);
    expect(useTerminals.getState().tabs).toHaveLength(1);
  });

  it("handles Move to Editor while starting on success, non-fatal openInput refusal, and remote switch while starting", async () => {
    // 1. Move to Editor while spawn is in flight -> on success, does NOT pop open Terminal tool window.
    let resolveMoveStart!: (info: { id: number; title: string }) => void;
    const moveStartSpawn = vi.fn(
      () =>
        new Promise<{ id: number; title: string }>((resolve) => {
          resolveMoveStart = resolve;
        }),
    );
    toolWindows.show.mockClear();
    const opening = executeActionOrThrow("terminal.pluginSession", {
      kind: "terminal",
      operation: "plugin-op-move-while-starting",
      title: "Moving",
      program: "/usr/bin/moving",
      cwd: "/repo",
      spawn: moveStartSpawn,
      onExit: vi.fn(),
    });
    await vi.waitFor(() => expect(useTerminals.getState().tabs.some((t) => t.name === "Moving")).toBe(true));
    await moveTerminalToEditor(useTerminals.getState().tabs.find((t) => t.name === "Moving")!.id);
    resolveMoveStart({ id: 50, title: "moving" });
    await opening;
    expect(toolWindows.show).not.toHaveBeenCalled();

    // 2. If `editor.openInput` rejects during refocus (e.g. close-project confirmation active),
    //    refocusing does not reject or orphan the running plugin session.
    fakeEditor.service.openInput.mockRejectedValueOnce(new Error("The project is closing"));
    await executeActionOrThrow("terminal.pluginSession", {
      kind: "terminal",
      operation: "plugin-op-move-while-starting",
      title: "Moving",
      program: "/usr/bin/moving",
      cwd: "/repo",
      spawn: moveStartSpawn,
      onExit: vi.fn(),
    });
    expect(moveStartSpawn).toHaveBeenCalledTimes(1);
    expect(toolWindows.show).not.toHaveBeenCalled();

    // 3. Remote switch (`disposeAllClis(false)`) while a moved session is still starting purges tracking
    //    so a new host reusing the same operation id spawns cleanly instead of awaiting the old host.
    let resolveOldHost!: (info: { id: number; title: string }) => void;
    const oldSpawn = vi.fn(
      () =>
        new Promise<{ id: number; title: string }>((resolve) => {
          resolveOldHost = resolve;
        }),
    );
    const oldCall = executeActionOrThrow("terminal.pluginSession", {
      kind: "terminal",
      operation: "plugin-op-reused",
      title: "OldHost",
      program: "/usr/bin/old",
      cwd: "/repo",
      spawn: oldSpawn,
      onExit: vi.fn(),
    });
    await vi.waitFor(() => expect(useTerminals.getState().tabs.some((t) => t.name === "OldHost")).toBe(true));
    await moveTerminalToEditor(useTerminals.getState().tabs.find((t) => t.name === "OldHost")!.id);
    disposeAllClis(false);
    fakeEditor.reset();

    const newSpawn = makeOneShotSpawn();
    // Concurrent calls on the new host with the reused operation id must deduplicate to one spawn.
    await Promise.all([
      executeActionOrThrow("terminal.pluginSession", {
        kind: "terminal",
        operation: "plugin-op-reused",
        title: "NewHost",
        program: "/usr/bin/new",
        cwd: "/repo",
        spawn: newSpawn,
        onExit: vi.fn(),
      }),
      executeActionOrThrow("terminal.pluginSession", {
        kind: "terminal",
        operation: "plugin-op-reused",
        title: "NewHost",
        program: "/usr/bin/new",
        cwd: "/repo",
        spawn: newSpawn,
        onExit: vi.fn(),
      }),
    ]);
    expect(newSpawn).toHaveBeenCalledTimes(1);
    expect(useTerminals.getState().tabs).toHaveLength(1);
    resolveOldHost({ id: 51, title: "old" });
    await oldCall;
  });

  it("waits for an in-flight Move to Terminal handoff instead of double-spawning, and drops failed starts mid-move", async () => {
    const spawn = makeOneShotSpawn();
    const request = {
      kind: "terminal" as const,
      operation: "plugin-op-handoff",
      title: "Handoff",
      program: "/usr/bin/handoff",
      cwd: "/repo",
      spawn,
      onExit: vi.fn(),
    };
    await executeActionOrThrow("terminal.pluginSession", request);
    await moveTerminalToEditor(useTerminals.getState().tabs[0]!.id);
    const cliKey = fakeEditor.open[0]!.input.key;

    // Hold `closeInput` open to simulate EditorController's async removal queue.
    let finishClose!: (closed: boolean) => void;
    fakeEditor.service.closeInput.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishClose = resolve;
        }),
    );
    const movingBack = moveEditorToTerminal(cliKey);
    await vi.waitFor(() => expect(fakeEditor.service.closeInput).toHaveBeenCalledWith(cliKey));

    // Refocus arrives while the session is detached between `detachCli` and `adoptTab`.
    toolWindows.show.mockClear();
    const refocus = executeActionOrThrow("terminal.pluginSession", request);
    await Promise.resolve();
    expect(spawn).toHaveBeenCalledTimes(1);

    // Finish closing the editor tab -> refocus selects the newly adopted Terminal tab cleanly.
    fakeEditor.open.length = 0;
    finishClose(true);
    await Promise.all([movingBack, refocus]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(useTerminals.getState().tabs).toHaveLength(1);
    expect(toolWindows.show).toHaveBeenCalledWith("terminal", true);

    // Also test a spawn failing while `moveEditorToTerminal` is suspended inside `closeInput`:
    // no dead error tab may be adopted into Terminal.
    let rejectStart!: (err: Error) => void;
    const failSpawn = vi.fn(
      () =>
        new Promise<{ id: number; title: string }>((_, reject) => {
          rejectStart = reject;
        }),
    );
    const failOpening = executeActionOrThrow("terminal.pluginSession", {
      kind: "terminal",
      operation: "plugin-op-fail-handoff",
      title: "FailHandoff",
      program: "/usr/bin/fail",
      cwd: "/repo",
      spawn: failSpawn,
      onExit: vi.fn(),
    });
    await vi.waitFor(() => expect(useTerminals.getState().tabs.some((t) => t.name === "FailHandoff")).toBe(true));
    const failTab = useTerminals.getState().tabs.find((t) => t.name === "FailHandoff")!;
    await moveTerminalToEditor(failTab.id);
    const failCliKey = fakeEditor.open[fakeEditor.open.length - 1]!.input.key;

    let finishFailClose!: (closed: boolean) => void;
    fakeEditor.service.closeInput.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishFailClose = resolve;
        }),
    );
    const failMovingBack = moveEditorToTerminal(failCliKey);
    await vi.waitFor(() => expect(fakeEditor.service.closeInput).toHaveBeenCalledWith(failCliKey));

    rejectStart(new Error("boom"));
    await expect(failOpening).rejects.toThrow("Terminal did not start");
    finishFailClose(true);
    await failMovingBack;
    expect(useTerminals.getState().tabs.some((t) => t.name === "FailHandoff")).toBe(false);
    expect(cliSession(failCliKey)).toBeUndefined();
  });

  it("cleans up cleanly if session.start() rejects unexpectedly instead of poisoning future retries", async () => {
    const { TerminalSession } = await import("./session");
    const origStart = TerminalSession.prototype.start;
    const failedOnExit = vi.fn();
    TerminalSession.prototype.start = vi.fn(async function (this: { state: { status: string } }) {
      this.state = { ...this.state, status: "starting" };
      throw new Error("unexpected Tauri IPC failure");
    });
    try {
      await expect(
        executeActionOrThrow("terminal.pluginSession", {
          kind: "terminal",
          operation: "plugin-op-reject-start",
          title: "BrokenStart",
          program: "/usr/bin/broken",
          cwd: "/repo",
          onExit: failedOnExit,
        }),
      ).rejects.toThrow("Terminal did not start");
      expect(useTerminals.getState().tabs).toHaveLength(0);
      // Never spawned, so `onExit(null, true)` must not fire `closeTerminalSession`.
      expect(failedOnExit).not.toHaveBeenCalled();
    } finally {
      TerminalSession.prototype.start = origStart;
    }

    // A subsequent retry with the same operation id must succeed rather than awaiting a poisoned promise.
    const retrySpawn = makeOneShotSpawn();
    await executeActionOrThrow("terminal.pluginSession", {
      kind: "terminal",
      operation: "plugin-op-reject-start",
      title: "BrokenStart",
      program: "/usr/bin/broken",
      cwd: "/repo",
      spawn: retrySpawn,
      onExit: vi.fn(),
    });
    expect(retrySpawn).toHaveBeenCalledTimes(1);
    expect(useTerminals.getState().tabs).toHaveLength(1);
  });

  it("recovers safely if closeInput rejects during Move to Terminal, and disposes mid-move sessions on project switch", async () => {
    const spawn = makeOneShotSpawn();
    const request = {
      kind: "terminal" as const,
      operation: "plugin-op-close-throw",
      title: "CloseThrow",
      program: "/usr/bin/close-throw",
      cwd: "/repo",
      spawn,
      onExit: vi.fn(),
    };
    await executeActionOrThrow("terminal.pluginSession", request);
    await moveTerminalToEditor(useTerminals.getState().tabs[0]!.id);
    const cliKey = fakeEditor.open[0]!.input.key;

    // 1. `closeInput` rejects while the tab is still open -> session is re-adopted in Editor and stays focusable.
    fakeEditor.service.closeInput.mockRejectedValueOnce(new Error("remove failed before closing"));
    await moveEditorToTerminal(cliKey);
    expect(cliSession(cliKey)).toBeDefined();
    expect(useTerminals.getState().tabs).toHaveLength(0);
    fakeEditor.service.openInput.mockClear();
    toolWindows.show.mockClear();
    await executeActionOrThrow("terminal.pluginSession", request);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(fakeEditor.service.openInput).toHaveBeenCalledOnce();
    expect(toolWindows.show).not.toHaveBeenCalled();

    // 2. `closeInput` rejects after removing the tab (e.g. `focusActiveEditor` error) -> session docks in Terminal.
    fakeEditor.service.closeInput.mockImplementationOnce(async (key: string) => {
      const idx = fakeEditor.open.findIndex((t) => t.input.key === key);
      if (idx >= 0) fakeEditor.open.splice(idx, 1);
      throw new Error("focusActiveEditor failed");
    });
    await moveEditorToTerminal(cliKey);
    expect(cliSession(cliKey)).toBeUndefined();
    expect(useTerminals.getState().tabs).toHaveLength(1);
    expect(toolWindows.show).toHaveBeenCalledWith("terminal", true);

    // 3. Project switch during an in-flight `moveEditorToTerminal` disposes the moving session, purges
    //    `pluginSessions` (even with `kill = false` on a remote switch), aborts any stale refocus awaiting
    //    the move without spawning in the new project, and lets the new project reuse the operation id cleanly.
    await moveTerminalToEditor(useTerminals.getState().tabs[0]!.id);
    const movedKey2 = fakeEditor.open[0]!.input.key;
    const oldSession = cliSession(movedKey2)!;
    let finishClose!: (closed: boolean) => void;
    fakeEditor.service.closeInput.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishClose = resolve;
        }),
    );
    const movingAcrossSwitch = moveEditorToTerminal(movedKey2);
    await vi.waitFor(() => expect(fakeEditor.service.closeInput).toHaveBeenCalledWith(movedKey2));

    // A stale refocus from the old project suspends on the in-flight move.
    const staleSpawn = makeOneShotSpawn();
    const staleRefocus = executeActionOrThrow("terminal.pluginSession", {
      ...request,
      spawn: staleSpawn,
      onExit: vi.fn(),
    });
    await Promise.resolve();

    // Simulate remote project switch teardown (`kill = false`) BEFORE `useProject` fires its local listener.
    closeAll(false);
    disposeAllClis(false);
    useProject.setState({ project: { root: "/other-repo" } as never });
    fakeEditor.reset();
    expect(oldSession.isDisposed).toBe(true);
    expect(request.onExit).not.toHaveBeenCalled();

    // `closeInput` resolves `false` (as EditorController does after `projectGeneration` bumps):
    // must NOT re-adopt the old project's session, and the stale refocus must NOT spawn in the new project!
    toolWindows.show.mockClear();
    finishClose(false);
    await Promise.all([movingAcrossSwitch, staleRefocus]);
    expect(staleSpawn).not.toHaveBeenCalled();
    expect(cliSession(movedKey2)).toBeUndefined();
    expect(useTerminals.getState().tabs).toHaveLength(0);
    expect(toolWindows.show).not.toHaveBeenCalled();

    // Reusing the same operation id on the new project spawns cleanly.
    const newProjectSpawn = makeOneShotSpawn();
    await executeActionOrThrow("terminal.pluginSession", {
      ...request,
      cwd: "/other-repo",
      spawn: newProjectSpawn,
      onExit: vi.fn(),
    });
    expect(newProjectSpawn).toHaveBeenCalledTimes(1);
    expect(useTerminals.getState().tabs).toHaveLength(1);
  });
});
