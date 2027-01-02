import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Breakpoint, StackFrame } from "@/platform/ipc";
import { useProject } from "@/platform/project";

const ipc = vi.hoisted(() => ({
  frames: [] as unknown[],
  debugSetBreakpoints: vi.fn(),
  debugStackTrace: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => async () => ({ status: "ok", data });
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      debugScopes: ok([]),
      debugVariables: ok([]),
      debugThreads: ok([]),
      debugReplaceBreakpoints: ok(null),
      debugStackTrace: ipc.debugStackTrace,
      debugSetBreakpoints: ipc.debugSetBreakpoints,
    },
  };
});

import { executeAction } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { registerDebugActions } from "../actions";
import {
  addBreakpoint,
  breakpointsOf,
  isWaiting,
  loadBreakpoints,
  moveBreakpoint,
  moveBreakpoints,
  removeBreakpoint,
  setAllBreakpoints,
  setMuted,
  updateBreakpoint,
  useBreakpoints,
} from "../breakpoints/store";
import {
  adoptSession,
  handleDebugEvent,
  removeSession,
  resumeExecution,
  selectThread,
  showExecutionPoint,
  useDebug,
} from "../state";

const login = "/p/Login.java";
const cart = "/p/Cart.java";
const frame = (path: string, line: number) => ({ id: 7, name: "run", path, line, column: 0 }) as StackFrame;

const settle = () => vi.advanceTimersByTimeAsync(500);
/** What the debugger has of a file: the enabled lines. */
const active = (path: string) => {
  const call = ipc.debugSetBreakpoints.mock.calls.findLast(([file]) => file === path);
  return ((call?.[1] ?? []) as Breakpoint[]).filter((b) => b.enabled).map((b) => b.line);
};
const stopped = (threadId = 1, reason = "breakpoint", id = 1) =>
  handleDebugEvent(id, { kind: "stopped", reason, description: null, threadId, allThreadsStopped: true });
async function stopAt(path: string, line: number, reason = "breakpoint", id = 1) {
  ipc.frames = [frame(path, line)];
  stopped(1, reason, id);
  await settle();
}
const resume = () => handleDebugEvent(1, { kind: "continued", threadId: 1, allThreadsContinued: true });

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  useDebug.setState({ sessions: {}, active: null, console: {} });
  useProject.setState({ project: { root: "/p", trusted: true } } as never);
  ipc.debugSetBreakpoints.mockReset().mockResolvedValue({ status: "ok", data: [] });
  ipc.debugStackTrace.mockReset().mockImplementation(async () => ({ status: "ok", data: ipc.frames }));
  loadBreakpoints("/p");
  await settle();
});
afterEach(() => {
  vi.useRealTimers();
  useProject.setState({ project: null });
});

/** `Cart.java:9` waits for `Login.java:4`. */
async function dependent(props: { leaveEnabled?: boolean } = {}) {
  const master = addBreakpoint(login, 4);
  const slave = addBreakpoint(cart, 9, { dependsOn: master.id, ...props });
  addBreakpoint(cart, 20);
  await settle();
  adoptSession(1, { name: "app" });
  return { master, slave };
}

it("survives an agent's edit of either breakpoint", async () => {
  const dispose = registerDebugActions();
  setContext("projectOpen", true);
  const { master } = await dependent();
  const edit = async (path: string, line: number, enabled: boolean) => {
    const breakpoint = { line: line + 1, enabled, condition: "n > 1", hitCondition: null, logMessage: null };
    const done = executeAction("debug.mcpSetBreakpoint", { path, breakpoint });
    await settle();
    await done;
  };
  await edit(login, 4, true);
  // As the backend lists it while it waits.
  await edit(cart, 9, false);
  expect(breakpointsOf(cart)[0]).toMatchObject({ enabled: true, condition: "n > 1", dependsOn: master.id });
  expect(active(cart)).toEqual([20]);
  await stopAt(login, 4);
  expect(active(cart)).toEqual([9, 20]);
  // Once it is on, turning it off is meant.
  await edit(cart, 9, false);
  expect(active(cart)).toEqual([20]);
  expect(breakpointsOf(cart)[0]!.enabled).toBe(false);
  dispose();
  clearContext("projectOpen");
});

describe("Disable until hitting the following breakpoint", () => {
  it("enables the breakpoint at the other one's hit and disables it again at its own", async () => {
    await dependent();
    expect(active(login)).toEqual([4]);
    expect(active(cart)).toEqual([20]);
    await stopAt(login, 4);
    expect(active(cart)).toEqual([9, 20]);
    resume();
    await stopAt(cart, 9);
    expect(active(cart)).toEqual([20]);
    resume();
    await stopAt(login, 4);
    expect(active(cart)).toEqual([9, 20]);
  });

  it("leaves it enabled after its own hit when asked to", async () => {
    await dependent({ leaveEnabled: true });
    await stopAt(login, 4);
    resume();
    await stopAt(cart, 9);
    expect(active(cart)).toEqual([9, 20]);
  });

  it("sends the change without the delay of an edit", async () => {
    await dependent();
    ipc.frames = [frame(login, 4)];
    stopped();
    await vi.advanceTimersByTimeAsync(0);
    expect(active(cart)).toEqual([9, 20]);
  });

  it("counts a hit whose program was resumed before its frames came", async () => {
    await dependent();
    let answer = (_: unknown) => {};
    ipc.debugStackTrace.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    stopped();
    resume();
    answer({ status: "ok", data: [frame(login, 4)] });
    await settle();
    expect(active(cart)).toEqual([9, 20]);
  });

  it("resumes only once the debugger has the breakpoint", async () => {
    await dependent();
    const order: string[] = [];
    let answer = (_: unknown) => {};
    ipc.debugStackTrace.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    ipc.debugSetBreakpoints.mockImplementation(async (path: string) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      order.push(path);
      return { status: "ok", data: [] };
    });
    stopped();
    const resumed = resumeExecution(1, async () => order.push("resume"));
    await settle();
    expect(order).toEqual([]);
    answer({ status: "ok", data: [frame(login, 4)] });
    await settle();
    await resumed;
    expect(order).toEqual([cart, "resume"]);
  });

  it("does not resume a session that was stopped meanwhile", async () => {
    await dependent();
    let answer = (_: unknown) => {};
    ipc.debugStackTrace.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    stopped();
    const request = vi.fn(async () => {});
    const resumed = resumeExecution(1, request);
    handleDebugEvent(1, { kind: "terminated" });
    answer({ status: "ok", data: [] });
    await settle();
    await resumed;
    expect(request).not.toHaveBeenCalled();
  });

  it("counts the hit when the frames load only on Retry", async () => {
    const { slave } = await dependent();
    updateBreakpoint(cart, slave.id, { temporary: true });
    const failed = { status: "error", error: { kind: "internal", message: "timeout", data: null } };
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [path, line] of [
      [login, 4],
      [cart, 9],
    ] as const) {
      ipc.debugStackTrace.mockResolvedValueOnce(failed);
      // oxlint-disable-next-line no-await-in-loop -- one stop after the other
      await stopAt(path, line);
      expect(breakpointsOf(cart)).toHaveLength(2);
      // oxlint-disable-next-line no-await-in-loop -- one stop after the other
      await selectThread(1, 1);
      // oxlint-disable-next-line no-await-in-loop -- one stop after the other
      await settle();
      if (path === login) expect(active(cart)).toEqual([9, 20]);
    }
    expect(breakpointsOf(cart).map((b) => b.line)).toEqual([20]);
  });

  it("does not hold up resuming when no breakpoint depends on another", async () => {
    addBreakpoint(login, 4);
    await settle();
    adoptSession(1, { name: "app" });
    ipc.debugStackTrace.mockReturnValueOnce(new Promise(() => {}));
    stopped();
    const request = vi.fn(async () => {});
    await resumeExecution(1, request);
    expect(request).toHaveBeenCalled();
  });

  it("does not count going back to a stop as another hit", async () => {
    const { master } = await dependent();
    await stopAt(login, 4);
    adoptSession(2, { name: "other" });
    await stopAt(cart, 9, "breakpoint", 2);
    expect(active(cart)).toEqual([20]);
    ipc.frames = [frame(login, 4)];
    await selectThread(1, 5);
    await showExecutionPoint(1);
    await selectThread(1, 1);
    await settle();
    expect(active(cart)).toEqual([20]);
    expect(breakpointsOf(login)[0]!.id).toBe(master.id);
  });

  it("does not count Run to Cursor on breakpoints that are muted or don't suspend", async () => {
    const { master } = await dependent();
    setMuted(true);
    await stopAt(login, 4);
    setMuted(false);
    await settle();
    expect(active(cart)).toEqual([20]);
    updateBreakpoint(login, master.id, { suspend: false, logHit: true });
    await stopAt(login, 4);
    expect(active(cart)).toEqual([20]);
  });

  it("keeps a waiting temporary breakpoint when Run to Cursor stops on its line", async () => {
    const { slave } = await dependent();
    updateBreakpoint(cart, slave.id, { temporary: true });
    await stopAt(cart, 9);
    expect(breakpointsOf(cart)).toHaveLength(2);
    await stopAt(login, 4);
    await stopAt(cart, 9);
    expect(breakpointsOf(cart).map((b) => b.line)).toEqual([20]);
  });

  it("counts every breakpoint that ended up on the line", async () => {
    ipc.debugSetBreakpoints.mockImplementation(async (path: string, list: Breakpoint[]) => ({
      status: "ok",
      data: list.map((b) => ({ line: path === login ? 6 : b.line, verified: true, message: null })),
    }));
    await dependent();
    addBreakpoint(login, 6);
    await settle();
    await stopAt(login, 6);
    expect(active(cart)).toEqual([9, 20]);
  });

  it("counts a hit while the dependent breakpoint's line is gone", async () => {
    await dependent();
    const [slave, other] = breakpointsOf(cart);
    setAllBreakpoints(cart, [other!, { ...slave!, lost: true }]);
    await stopAt(login, 4);
    setAllBreakpoints(cart, [slave!, other!]);
    await settle();
    expect(active(cart)).toEqual([9, 20]);
  });

  it("depends on nothing once a moved file replaced the other breakpoint", async () => {
    await dependent();
    addBreakpoint("/p/New.java", 4);
    await settle();
    moveBreakpoints([{ from: "/p/New.java", to: login }] as never);
    await settle();
    expect(active(cart)).toEqual([9, 20]);
  });

  it("stays enabled when the same breakpoint is chosen again", async () => {
    const { master, slave } = await dependent();
    await stopAt(login, 4);
    updateBreakpoint(cart, slave.id, { dependsOn: master.id });
    await settle();
    expect(isWaiting(breakpointsOf(cart)[0]!)).toBe(false);
    expect(active(cart)).toEqual([9, 20]);
  });

  it("counts a hit on the line the debugger moved the breakpoint to", async () => {
    ipc.debugSetBreakpoints.mockImplementation(async (path: string, list: Breakpoint[]) => ({
      status: "ok",
      data: list.map((b) => ({ line: path === login ? b.line + 2 : b.line, verified: true, message: null })),
    }));
    await dependent();
    await stopAt(login, 6);
    expect(active(cart)).toEqual([9, 20]);
  });

  it("ignores other stops, other lines and a breakpoint that is off", async () => {
    const { master } = await dependent();
    await stopAt(login, 4, "step");
    await stopAt(login, 5);
    await stopAt(cart, 20);
    updateBreakpoint(login, master.id, { enabled: false });
    await stopAt(login, 4);
    expect(active(cart)).toEqual([20]);
  });

  it("follows a chain one hit at a time", async () => {
    const { slave } = await dependent();
    const pay = "/p/Pay.java";
    addBreakpoint(pay, 1, { dependsOn: slave.id });
    await settle();
    // Run to Cursor can stop on the line of one that still waits: that is not its hit.
    await stopAt(cart, 9);
    expect(active(pay)).toEqual([]);
    await stopAt(login, 4);
    expect(active(pay)).toEqual([]);
    await stopAt(cart, 9);
    expect(active(pay)).toEqual([1]);
    expect(active(cart)).toEqual([20]);
  });

  it("waits again once the last session has ended, however it ends", async () => {
    await dependent({ leaveEnabled: true });
    adoptSession(2, { name: "other" });
    await stopAt(login, 4);
    handleDebugEvent(1, { kind: "terminated" });
    await settle();
    expect(active(cart)).toEqual([9, 20]);
    removeSession(2);
    await settle();
    expect(active(cart)).toEqual([20]);

    adoptSession(3, { name: "again" });
    await stopAt(login, 4, "breakpoint", 3);
    expect(active(cart)).toEqual([9, 20]);
    handleDebugEvent(3, { kind: "terminated" });
    await settle();
    expect(active(cart)).toEqual([20]);
  });

  it("depends on nothing once the other breakpoint is removed, and again when it is back", async () => {
    const { master } = await dependent();
    const all = breakpointsOf(login);
    removeBreakpoint(login, master.id);
    await settle();
    expect(active(cart)).toEqual([9, 20]);
    setAllBreakpoints(login, all);
    await settle();
    expect(active(cart)).toEqual([20]);
    // A line lost to a reload is not a removal.
    setAllBreakpoints(login, [{ ...all[0]!, lost: true }]);
    await settle();
    expect(active(cart)).toEqual([20]);
  });

  it("keeps depending on a breakpoint moved to another line", async () => {
    const { master } = await dependent();
    moveBreakpoint(login, master.id, 7);
    await stopAt(login, 7);
    expect(active(cart)).toEqual([9, 20]);
  });

  it("waits for the newly chosen breakpoint", async () => {
    const { slave } = await dependent();
    const other = addBreakpoint(login, 12);
    await stopAt(login, 4);
    updateBreakpoint(cart, slave.id, { dependsOn: other.id });
    await settle();
    expect(active(cart)).toEqual([20]);
    updateBreakpoint(cart, slave.id, { dependsOn: undefined });
    await settle();
    expect(active(cart)).toEqual([9, 20]);
  });

  it("doesn't send the breakpoints again for what happens after the hit", async () => {
    const { slave } = await dependent();
    ipc.debugSetBreakpoints.mockClear();
    updateBreakpoint(cart, slave.id, { leaveEnabled: true });
    await settle();
    expect(ipc.debugSetBreakpoints).not.toHaveBeenCalled();
  });

  it("is kept for the next start of the IDE, unlike the hit", async () => {
    const { master, slave } = await dependent({ leaveEnabled: true });
    await stopAt(login, 4);
    expect(isWaiting(breakpointsOf(cart)[0]!)).toBe(false);
    loadBreakpoints("/p");
    expect(breakpointsOf(cart)[0]).toMatchObject({ id: slave.id, dependsOn: master.id, leaveEnabled: true });
    expect(isWaiting(breakpointsOf(cart)[0]!)).toBe(true);
    expect(useBreakpoints.getState().reached.size).toBe(0);
  });
});
