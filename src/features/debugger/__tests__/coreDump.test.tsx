import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { LaunchConfig, ProjectInfo, StackFrame } from "@/platform/ipc";

const mocks = vi.hoisted(() => {
  const ok = <T,>(data: T) => ({ status: "ok" as const, data });
  return {
    ok,
    choose: vi.fn(async (_options: unknown) => null as string | null),
    debugStop: vi.fn(async () => ok(null)),
    debugStart: vi.fn(async (_config: unknown) => ok(1)),
    debugCapabilities: vi.fn(async () => ok({ coreDump: false })),
    debugThreads: vi.fn(async () => ok([])),
    debugStackTrace: vi.fn(async () => ok([] as StackFrame[])),
    debugScopes: vi.fn(async () => ok([])),
    debugExceptionFilters: vi.fn(async () => ok([])),
  };
});
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  const { ok: _ok, choose: _choose, ...commands } = mocks;
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...commands } };
});
vi.mock("@/platform/choosePath", async (original) => ({
  ...(await original<typeof import("@/platform/choosePath")>()),
  choosePath: mocks.choose,
}));

import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { setContext, useContextKeys } from "@/platform/context";
import { useProject } from "@/platform/project";
import { registerDebugActions } from "../actions";
import { frameSourceNote } from "../frames";
import {
  adoptSession,
  handleDebugEvent,
  resetSessions,
  selectFrame,
  showExecutionPoint,
  useDebug,
  useExecutionPoint,
} from "../state";
import { DebuggerOverlays } from "../ui/Overlays";
import { useOverlays } from "../ui/popoverStore";

let dispose: () => void;
beforeAll(() => {
  dispose = registerDebugActions();
});
afterAll(() => {
  dispose();
  setContext("projectOpen", undefined);
});
beforeEach(() => {
  vi.clearAllMocks();
  setContext("projectOpen", true);
  useProject.setState({ project: { root: "/shop" } as ProjectInfo });
});
afterEach(() => {
  cleanup();
  resetSessions();
  useOverlays.setState({ coreDump: false });
  useProject.setState({ project: null });
});

const field = (name: string) => screen.getByRole<HTMLInputElement>("textbox", { name });
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const okButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "OK" });
const openDialog = async () => {
  render(<DebuggerOverlays />);
  await act(async () => void (await executeAction("debug.openCoreDump")));
};
const started = () => mocks.debugStart.mock.calls[0]![0] as LaunchConfig;

it("opens the executable and the core file in Delve's core mode", async () => {
  await openDialog();
  expect(okButton().disabled).toBe(true);
  type("Executable:", " bin/shop ");
  expect(okButton().disabled).toBe(true);
  // Enter does nothing until both files are given.
  fireEvent.keyDown(field("Executable:"), { key: "Enter" });
  expect(useOverlays.getState().coreDump).toBe(true);
  mocks.choose.mockResolvedValueOnce("/dumps/core.42");
  fireEvent.click(screen.getAllByRole("button", { name: "Browse…" })[1]!);
  await waitFor(() => expect(field("Core dump:").value).toBe("/dumps/core.42"));
  fireEvent.click(okButton());
  await waitFor(() => expect(mocks.debugStart).toHaveBeenCalledOnce());
  expect(started()).toMatchObject({
    name: "core.42 (shop)",
    adapter: "delve",
    request: "launch",
    program: "bin/shop",
    cwd: "/shop",
  });
  expect(JSON.parse(started().extraJson!)).toEqual({ mode: "core", coreFilePath: "/dumps/core.42" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("remembers the files within the project, and cancelling the file chooser keeps what was typed", async () => {
  await openDialog();
  type("Executable:", "/a/shop");
  type("Core dump:", "/a/core");
  fireEvent.click(screen.getAllByRole("button", { name: "Browse…" })[0]!);
  await waitFor(() => expect(mocks.choose).toHaveBeenCalled());
  expect(field("Executable:").value).toBe("/a/shop");
  fireEvent.keyDown(field("Core dump:"), { key: "Enter" });
  await waitFor(() => expect(mocks.debugStart).toHaveBeenCalledOnce());
  await act(async () => void (await executeAction("debug.openCoreDump")));
  expect([field("Executable:").value, field("Core dump:").value]).toEqual(["/a/shop", "/a/core"]);
  act(() => useOverlays.setState({ coreDump: false }));
  useProject.setState({ project: { root: "/other" } as ProjectInfo });
  await act(async () => void (await executeAction("debug.openCoreDump")));
  expect(field("Executable:").value).toBe("");
});

const frame = (id: number, name: string, presentationHint: string | null): StackFrame => ({
  id,
  name,
  path: `/src/${name}.go`,
  line: id,
  column: 0,
  presentationHint,
});
// Events of a session id that was closed are dropped, so each stop has a new one.
let id = 100;
const stop = async (reason: string) => {
  id++;
  adoptSession(id, { adapter: "delve" });
  handleDebugEvent(id, { kind: "stopped", threadId: 19, reason, description: null, allThreadsStopped: true });
  await waitFor(() => expect(useDebug.getState().sessions[id]!.selectedFrame).not.toBeNull());
  return useDebug.getState().sessions[id]!;
};

it("selects the program's own frame of the goroutine that crashed", async () => {
  mocks.debugStackTrace.mockResolvedValue(
    mocks.ok([frame(1, "runtime.raise", "subtle"), frame(2, "main.total", null), frame(3, "main.main", null)]),
  );
  expect(await stop("core dump")).toMatchObject({ selectedThread: 19, selectedFrame: 2 });
  expect(useExecutionPoint.getState()).toMatchObject({ path: "/src/main.total.go", top: true });
  act(() => selectFrame(id, 3));
  await act(() => showExecutionPoint(id));
  expect(useDebug.getState().sessions[id]!.selectedFrame).toBe(2);
  resetSessions();
  // A stop of a running program keeps the frame it is in.
  expect((await stop("exception")).selectedFrame).toBe(1);
});

it("selects a runtime frame when the crash has no other", async () => {
  mocks.debugStackTrace.mockResolvedValue(mocks.ok([frame(1, "runtime.raise", "subtle")]));
  expect((await stop("core dump")).selectedFrame).toBe(1);
});

it("offers nothing that would run the program", async () => {
  mocks.debugStackTrace.mockResolvedValue(mocks.ok([frame(2, "main.total", null)]));
  const enabled = (action: string) => isActionEnabled(getAction(action)!, useContextKeys.getState());
  const moves = ["debug.resume", "debug.stepOver", "debug.stepInto", "debug.stepOut", "debug.runToCursor"];
  await stop("breakpoint");
  expect(moves.filter(enabled)).toEqual(moves);
  mocks.debugCapabilities.mockResolvedValueOnce(mocks.ok({ coreDump: true }));
  await stop("core dump");
  await waitFor(() => expect(moves.filter(enabled)).toEqual([]));
  expect(enabled("debug.evaluate")).toBe(true);
});

it("says which source file is missing", async () => {
  mocks.debugStackTrace.mockResolvedValue(
    mocks.ok([{ ...frame(2, "main.total", null), path: "/app/main.go", missingSource: "file" }]),
  );
  expect(frameSourceNote(await stop("core dump"))).toBe("Source file not found: /app/main.go");
});
