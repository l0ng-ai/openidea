import { cleanup, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { executeAction } from "@/platform/actions";
import type { RunConfig } from "@/platform/ipc";
import { provideNotificationService } from "@/workbench/contributions";
import { activate as activateRun } from "@/features/run";
import { onRunExited, runtime, startRun, useRun, type RunSession } from "@/features/run/store";
import { registerDebugActions } from "../actions";
import { adoptSession, handleDebugEvent, publishContext, resetSessions, stopSession, useDebug } from "../state";
import { DebugToolWindow } from "../ui/DebugToolWindow";

const ipc = vi.hoisted(() => ({
  debugStop: vi.fn(async () => ({ status: "ok", data: null })),
  runStart: vi.fn(async (): Promise<unknown> => ({ status: "ok", data: null })),
  runStop: vi.fn(async (): Promise<unknown> => ({ status: "ok", data: null })),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: unknown;
  },
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {} }),
}));

const config: RunConfig = {
  id: "gradle:app",
  name: "App",
  kind: "java",
  command: "gradle",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
};
/** A new id per test: the watch over a stopping run outlives its test. */
let RUN = 6;
const notify = vi.fn();
let dispose: (() => void)[] = [];

beforeAll(() => {
  provideNotificationService({ notify });
  dispose = [activateRun(), registerDebugActions()].filter((d) => typeof d === "function");
});
afterAll(() => dispose.forEach((d) => d()));

beforeEach(() => {
  vi.clearAllMocks();
  RUN += 1;
  const run = { id: "s1", config, runId: RUN, status: "running", exitCode: null, startedAt: 0, endedAt: null };
  useRun.setState({ sessions: [{ ...run, stdinClosed: false } as RunSession], activeSession: "s1" });
  adoptSession(1, { name: "App", runConfig: config, process: RUN, status: "running" });
  useDebug.setState({ active: 1 });
  publishContext();
});
afterEach(() => {
  cleanup();
  useRun.setState({ sessions: [], activeSession: null });
  resetSessions();
});

const settle = () => vi.waitFor(() => expect(useDebug.getState().sessions[1]?.processStopping).toBeFalsy());
/** The state the Debug window's console names. */
function shown() {
  render(<DebugToolWindow />);
  const placeholder = screen.getByRole("textbox", { name: "Debug console input" }).getAttribute("placeholder");
  // Its Stop says what a second press does.
  expect(!!screen.queryByRole("button", { name: "Stopping… (click to kill)" })).toBe(placeholder === "Stopping…");
  cleanup();
  return placeholder;
}

it("shows a stopped session as stopping until its process has exited", async () => {
  await stopSession(1);
  handleDebugEvent(1, { kind: "terminated" });
  expect(shown()).toBe("Stopping…");

  onRunExited(RUN, 143);
  await settle();
  expect(shown()).toBe("Session finished");
});

it("lets Stop kill a process that does not exit after the debugger disconnected", async () => {
  await executeAction("debug.stop");
  handleDebugEvent(1, { kind: "terminated" });
  expect(ipc.runStop).toHaveBeenCalledTimes(1);

  expect(await executeAction("debug.stop")).toBe(true);
  expect(ipc.runStop).toHaveBeenCalledTimes(2);
  // The debugger is gone already: only the process is asked again.
  expect(ipc.debugStop).toHaveBeenCalledTimes(1);

  onRunExited(RUN, 137);
  await settle();
  expect(await executeAction("debug.stop")).toBe(false);
});

it("stays stopping when killing the process fails, so Stop can try again", async () => {
  await executeAction("debug.stop");
  handleDebugEvent(1, { kind: "terminated" });
  ipc.runStop.mockRejectedValueOnce(new Error("no permission"));
  await executeAction("debug.stop");
  await vi.waitFor(() =>
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Cannot stop process" })),
  );
  await Promise.resolve();
  expect(useRun.getState().sessions[0]?.status).toBe("stopping");
  expect(shown()).toBe("Stopping…");
  expect(await executeAction("debug.stop")).toBe(true);
  expect(ipc.runStop).toHaveBeenCalledTimes(3);
});

it("still stops a child session whose root the debugger ended first", async () => {
  adoptSession(1, { process: null });
  adoptSession(2, { name: "worker", parent: 1, status: "paused" });
  handleDebugEvent(1, { kind: "terminated" });
  await stopSession(2);
  expect(ipc.debugStop).toHaveBeenCalledWith(1);
});

it.each([1, 2])("shows a child session as stopping too when Stop was pressed on session %i", async (pressed) => {
  adoptSession(2, { name: "server.js", parent: 1, status: "running" });
  await stopSession(pressed);
  handleDebugEvent(1, { kind: "terminated" });
  handleDebugEvent(2, { kind: "terminated" });
  useDebug.setState({ active: 2 });
  publishContext();
  expect(shown()).toBe("Stopping…");

  onRunExited(RUN, 143);
  await settle();
  expect(shown()).toBe("Session finished");
});

it("finishes when the process has exited, while its test reports are still read", async () => {
  ipc.runStart.mockResolvedValueOnce({ status: "ok", data: { id: RUN, pid: 1 } });
  useRun.setState({ sessions: [] });
  await startRun({ ...config, allowParallel: true });
  const run = useRun.getState().sessions[0]!;
  runtime(run.id)!.pluginTests = { end: () => new Promise<void>(() => {}) } as never;
  await stopSession(1);
  handleDebugEvent(1, { kind: "terminated" });
  expect(shown()).toBe("Stopping…");

  onRunExited(RUN, 143);
  await settle();
  expect(useRun.getState().sessions[0]?.status).toBe("stopping");
  expect(shown()).toBe("Session finished");
});

it("finishes when the process exits before the debugger reports its end", async () => {
  await stopSession(1);
  onRunExited(RUN, 143);
  await settle();
  handleDebugEvent(1, { kind: "terminated" });
  expect(shown()).toBe("Session finished");
});

it("finishes at once when the program ends by itself, although its build tool goes on", () => {
  handleDebugEvent(1, { kind: "terminated" });
  expect(shown()).toBe("Session finished");
});

it("finishes at once when only the debugger is disconnected", async () => {
  await stopSession(1, { stopProcess: false });
  handleDebugEvent(1, { kind: "terminated" });
  expect(ipc.runStop).not.toHaveBeenCalled();
  expect(shown()).toBe("Session finished");
});

it("finishes at once when attached to a process the IDE did not start", async () => {
  adoptSession(2, { name: "Remote JVM", runConfig: config, process: null, status: "running" });
  useDebug.setState({ active: 2 });
  await stopSession(2);
  handleDebugEvent(2, { kind: "terminated" });
  expect(ipc.runStop).not.toHaveBeenCalled();
  expect(shown()).toBe("Session finished");
});

it("finishes when the process could not be stopped", async () => {
  ipc.runStop.mockRejectedValueOnce(new Error("no permission"));
  await stopSession(1);
  handleDebugEvent(1, { kind: "terminated" });
  await settle();
  expect(useRun.getState().sessions[0]?.status).toBe("running");
  expect(shown()).toBe("Session finished");
});
