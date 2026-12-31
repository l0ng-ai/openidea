import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "@/bindings";
import type { LaunchConfig, RunConfig } from "@/platform/ipc";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { workflowSettings } from "@/platform/workflowSettings";
import {
  provideNotificationService,
  provideToolWindowService,
  type ToolWindowService,
} from "@/workbench/contributions";

const ipc = vi.hoisted(() => ({
  debugStart: vi.fn(),
  debugStop: vi.fn(),
  settingsSet: vi.fn(),
  debugExceptionFilters: vi.fn(async () => ({ status: "ok", data: [] })),
  debugReplaceBreakpoints: vi.fn(async () => ({ status: "ok", data: null })),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const { registerDebugActions } = await import("../actions");
const { DebugToolWindow } = await import("../ui/DebugToolWindow");
const { loadBreakpoints, setMuted, useBreakpoints } = await import("../breakpoints/store");
const {
  adoptSession,
  closeSessionTab,
  handleDebugEvent,
  startPreparedSession,
  removeSession,
  resetSessions,
  startSession,
  stopSession,
  useDebug,
} = await import("../state");

const launch: LaunchConfig = {
  name: "app",
  adapter: "delve",
  request: "launch",
  program: "/p/main.go",
  args: [],
  cwd: "/p",
  env: {},
  extraJson: null,
};
const failed = { status: "error", error: { kind: "internal", message: "failed", data: null } };
const muted = () => useBreakpoints.getState().muted;
const option = (unmuteOnFinish: boolean) =>
  useProject.setState({
    project: { root: "/p" } as never,
    settings: { debugger: { unmuteOnFinish }, run: { confirmTerminate: false } } as unknown as Settings,
  });
const ends = (id: number) => handleDebugEvent(id, { kind: "terminated" });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useDebug.setState({ sessions: {}, active: null, console: {} });
  provideNotificationService({ notify: vi.fn() });
  provideToolWindowService({ show: vi.fn(), hide: vi.fn() } as unknown as ToolWindowService);
  ipc.debugStop.mockResolvedValue({ status: "ok", data: null });
  option(true);
  loadBreakpoints("/p");
  setMuted(true);
});

describe("Unmute Breakpoints on Session Finish", () => {
  it("unmutes when the session ends, also for the next start of the IDE", () => {
    adoptSession(1, { name: "app" });
    expect(muted()).toBe(true);
    ends(1);
    expect(muted()).toBe(false);
    loadBreakpoints("/p");
    expect(muted()).toBe(false);
  });

  it("leaves breakpoints muted while the option is off", () => {
    option(false);
    adoptSession(1, { name: "app" });
    ends(1);
    expect(muted()).toBe(true);
  });

  it("waits for the last session, children included", () => {
    adoptSession(1, { name: "app" });
    adoptSession(2, { name: "child", parent: 1 });
    adoptSession(3, { name: "other" });
    ends(2);
    ends(1);
    expect(muted()).toBe(true);
    ends(3);
    expect(muted()).toBe(false);
  });

  it("does not count a session that is still being prepared", () => {
    adoptSession(1, { name: "app" });
    adoptSession(2, { name: "next", status: "starting" });
    ends(1);
    expect(muted()).toBe(false);
  });

  it("ignores a second end of a finished session", () => {
    adoptSession(1, { name: "app" });
    ends(1);
    setMuted(true);
    ends(1);
    expect(muted()).toBe(true);
  });

  it("unmutes when a live session's tab is closed before its end is reported", async () => {
    adoptSession(1, { name: "app" });
    await closeSessionTab(1);
    expect(muted()).toBe(false);
  });

  it("keeps breakpoints muted when a finished tab is closed", async () => {
    adoptSession(1, { name: "app", status: "terminated" });
    await closeSessionTab(1);
    expect(muted()).toBe(true);
  });

  it("unmutes when the adapter is gone on Stop", async () => {
    ipc.debugStop.mockResolvedValue({ status: "error", error: { kind: "internal", message: "gone", data: null } });
    adoptSession(1, { name: "app" });
    await stopSession(1);
    expect(muted()).toBe(false);
  });

  it("unmutes the project whose sessions a project switch ends", () => {
    adoptSession(1, { name: "app" });
    const settings = workflowSettings();
    option(false);
    resetSessions(settings);
    loadBreakpoints("/other");
    loadBreakpoints("/p");
    expect(muted()).toBe(false);
    option(true);
    setMuted(true);
    resetSessions();
    expect(muted()).toBe(true);
  });

  it("keeps breakpoints muted when the build before the session fails or is cancelled", async () => {
    const config = { name: "app" } as RunConfig;
    await expect(startPreparedSession(config, () => Promise.reject(new Error("does not compile")))).rejects.toThrow();
    expect(muted()).toBe(true);
    const cancelled = startPreparedSession(
      config,
      (signal) => new Promise((_, no) => signal.addEventListener("abort", () => no(signal.reason))),
    );
    await stopSession(useDebug.getState().active!);
    await cancelled;
    expect(muted()).toBe(true);
  });

  describe("Python Debug Server", () => {
    const server = { name: "server", kind: "python-debug-server" } as RunConfig;
    const pythonLaunch = { ...launch, name: "server", adapter: "debugpy" };
    /** `run.debugConfig` stands for the run feature: it starts the server again. */
    let answer: ((result: unknown) => void)[] = [];
    let dispose = () => {};
    let next = 20;
    const settled = () => new Promise((r) => setTimeout(r));

    beforeEach(() => {
      answer = [];
      next = 20;
      ipc.debugStart.mockImplementation(() => {
        const id = next++;
        handleDebugEvent(id, { kind: "started", name: "server", adapter: "debugpy", parent: null });
        return new Promise((r) => answer.push((ok) => r(ok ? { status: "ok", data: id } : failed)));
      });
      dispose = registerActions([
        {
          id: "run.debugConfig",
          title: "",
          run: async () => void (await startSession(pythonLaunch, { runConfig: server })),
        },
      ]);
    });
    afterEach(() => dispose());

    async function served(first = true) {
      const start = startSession(pythonLaunch, { runConfig: server });
      await vi.waitFor(() => expect(answer).toHaveLength(1));
      handleDebugEvent(20, { kind: "initialized" });
      if (first) {
        answer[0]!(true);
        await start;
      }
      ends(20);
      if (!first) {
        answer[0]!(true);
        await start;
      }
      await vi.waitFor(() => expect(answer).toHaveLength(2));
      await settled();
    }

    it.each([true, false])(
      "keeps muted while it waits for its next program (start confirmed first: %s)",
      async (first) => {
        await served(first);
        expect(useDebug.getState().sessions[21]?.status).toBe("starting");
        expect(muted()).toBe(true);
        await stopSession(21);
        ends(21);
        answer[1]!(false);
        await vi.waitFor(() => expect(muted()).toBe(false));
      },
    );

    it("keeps muted when its finished tab is closed before it listens again", async () => {
      const start = startSession(pythonLaunch, { runConfig: server });
      await vi.waitFor(() => expect(answer).toHaveLength(1));
      handleDebugEvent(20, { kind: "initialized" });
      answer[0]!(true);
      await start;
      ends(20);
      removeSession(20);
      expect(muted()).toBe(true);
      await vi.waitFor(() => expect(answer).toHaveLength(2));
      expect(muted()).toBe(true);
      answer[1]!(false);
      await vi.waitFor(() => expect(muted()).toBe(false));
    });

    it("leaves the next project muted when it was about to listen again", async () => {
      await served();
      resetSessions();
      expect(muted()).toBe(false);
      loadBreakpoints("/other");
      setMuted(true);
      answer[1]!(false);
      await settled();
      expect(muted()).toBe(true);
    });

    it("unmutes when it cannot listen again", async () => {
      await served();
      answer[1]!(false);
      await vi.waitFor(() => expect(muted()).toBe(false));
    });
  });

  it("unmutes although another start is in flight and fails", async () => {
    adoptSession(1, { name: "app" });
    let fail = () => {};
    ipc.debugStart.mockImplementation(() => {
      handleDebugEvent(5, { kind: "started", name: "other", adapter: "delve", parent: null });
      return new Promise((r) => (fail = () => r(failed)));
    });
    const start = startSession({ ...launch, name: "other" });
    await vi.waitFor(() => expect(useDebug.getState().sessions[5]).toBeTruthy());
    ends(1);
    fail();
    await start;
    expect(muted()).toBe(false);
  });

  it("waits for a session whose start has not returned yet", async () => {
    adoptSession(1, { name: "app" });
    let confirm = () => {};
    ipc.debugStart.mockImplementation(() => {
      handleDebugEvent(5, { kind: "started", name: "other", adapter: "delve", parent: null });
      return new Promise((r) => (confirm = () => r({ status: "ok", data: 5 })));
    });
    const start = startSession({ ...launch, name: "other" });
    await vi.waitFor(() => expect(useDebug.getState().sessions[5]).toBeTruthy());
    ends(1);
    confirm();
    await start;
    expect(muted()).toBe(true);
    ends(5);
    expect(muted()).toBe(false);
  });

  it.each([true, false])("keeps breakpoints muted when Stop cancels the start (announced: %s)", async (announced) => {
    let confirm = () => {};
    ipc.debugStart.mockImplementation(() => new Promise((r) => (confirm = () => r({ status: "ok", data: 5 }))));
    const config = { name: "app" } as RunConfig;
    const start = startPreparedSession(config, () => Promise.resolve(launch));
    await vi.waitFor(() => expect(ipc.debugStart).toHaveBeenCalled());
    await stopSession(useDebug.getState().active!);
    if (announced) handleDebugEvent(5, { kind: "started", name: "app", adapter: "delve", parent: null });
    confirm();
    expect(await start).toBeNull();
    ends(5);
    expect(muted()).toBe(true);
  });

  it.each([true, false])("keeps breakpoints muted when the start fails (end reported: %s)", async (reported) => {
    ipc.debugStart.mockImplementation(async () => {
      handleDebugEvent(5, { kind: "started", name: "app", adapter: "delve", parent: null });
      if (reported) ends(5);
      return { status: "error", error: { kind: "internal", message: "build failed", data: null } };
    });
    expect(await startSession(launch)).toBeNull();
    expect(muted()).toBe(true);
  });

  it("unmutes after a program that ended before its start returned", async () => {
    ipc.debugStart.mockImplementation(async () => {
      handleDebugEvent(6, { kind: "started", name: "app", adapter: "delve", parent: null });
      ends(6);
      expect(muted()).toBe(true);
      return { status: "ok", data: 6 };
    });
    expect(await startSession(launch)).toBe(6);
    expect(muted()).toBe(false);
  });

  it("is switched in the debugger's More menu, over a project's own value too", async () => {
    option(false);
    const answer = (unmuteOnFinish: boolean) => ({ status: "ok", data: { debugger: { unmuteOnFinish } } });
    ipc.settingsSet.mockResolvedValueOnce(answer(false)).mockResolvedValueOnce(answer(true));
    const dispose = registerDebugActions();
    adoptSession(1, { name: "app" });
    render(<DebugToolWindow />);
    const item = async () => {
      fireEvent.click(screen.getByRole("button", { name: "More" }));
      return screen.findByRole("menuitemcheckbox", { name: "Unmute Breakpoints on Session Finish" });
    };
    const before = await item();
    expect(before.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(before);
    await waitFor(() => expect(workflowSettings().debugger.unmuteOnFinish).toBe(true));
    expect(ipc.settingsSet.mock.calls).toEqual([
      ["global", "debugger.unmuteOnFinish", "true"],
      ["project", "debugger.unmuteOnFinish", "true"],
    ]);
    expect((await item()).getAttribute("aria-checked")).toBe("true");
    act(() => ends(1));
    expect(muted()).toBe(false);
    dispose();
  });
});
