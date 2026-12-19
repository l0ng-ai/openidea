import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StackFrame, Variable } from "@/platform/ipc";

const ipc = vi.hoisted(() => {
  const ok = <T>(data: T) => ({ status: "ok" as const, data });
  return {
    ok,
    debugCapabilities: vi.fn(async () => ok(null)),
    debugThreads: vi.fn(async () =>
      ok([
        { id: 5, name: "http-nio-8179-exec-5" },
        { id: 1, name: "main" },
      ]),
    ),
    debugStackTrace: vi.fn(async () => ok([] as StackFrame[])),
    debugScopes: vi.fn(async () => ok([{ name: "Locals", variablesReference: 10, expensive: false }])),
    debugVariables: vi.fn(async (_sessionId?: number) => ok([] as Variable[])),
  };
});
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  const { ok: _ok, ...commands } = ipc;
  return { ...real, commands: { ...real.commands, ...commands } };
});
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({ openFile: vi.fn(async () => {}) }),
}));
import {
  adoptSession,
  handleDebugEvent,
  isThreadSuspended,
  markInstructionStep,
  selectSession,
  selectThread,
  resumeExecution,
  useDebug,
  useExecutionPoint,
} from "../state";

const path = "/proj/MsMemberUtils.java";
const frame = (line: number, id = 100): StackFrame => ({
  id,
  name: "queryMsTicket",
  path,
  line,
  column: 0,
  presentationHint: null,
});
const stopped = (threadId = 5, allThreadsStopped = false) =>
  handleDebugEvent(1, { kind: "stopped", threadId, allThreadsStopped, reason: "step", description: null });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  useDebug.setState({ sessions: {}, active: null, stopSeq: 0, variablesEpoch: 0 });
  useExecutionPoint.setState({ path: null, line: 0, top: true, values: {} });
  adoptSession(1, { adapter: "java-debug" });
  ipc.debugStackTrace.mockResolvedValue(ipc.ok([frame(6840)]));
  ipc.debugVariables.mockResolvedValue(ipc.ok([]));
});

describe("execution point state", () => {
  it.each([false, true])("selects each stopped thread and its fresh top frame (all=%s)", async (all) => {
    stopped(5, all);
    await settle();
    expect(useExecutionPoint.getState()).toMatchObject({ path, line: 6840 });
    ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([frame(6842)]));
    stopped(5, all);
    await settle();
    expect(useDebug.getState().sessions[1]).toMatchObject({ selectedThread: 5, selectedFrame: 100 });
    expect(useExecutionPoint.getState()).toMatchObject({ path, line: 6842 });
    ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([frame(9)]));
    stopped(1, all);
    await settle();
    expect(useDebug.getState().sessions[1]?.selectedThread).toBe(1);
    expect(useExecutionPoint.getState()).toMatchObject({ path, line: 9 });
  });

  it("selects the frame without source an instruction step stopped in, and the first with source otherwise", async () => {
    // GDB, one instruction into `atoi@plt` from `parse` (#5922): the innermost frame has no source.
    const plt: StackFrame = {
      id: 0,
      name: "atoi@plt",
      path: null,
      line: 0,
      column: 0,
      presentationHint: null,
      instructionPointerReference: "0x555555555090",
    };
    ipc.debugStackTrace.mockResolvedValue(ipc.ok([plt, frame(5, 1)]));
    markInstructionStep(1, true);
    stopped();
    await settle();
    expect(useDebug.getState().sessions[1]?.selectedFrame).toBe(0);
    expect(useExecutionPoint.getState().path).toBeNull();
    // Only that stop: the next (a line step, a breakpoint) selects the first frame with source again.
    stopped();
    await settle();
    expect(useDebug.getState().sessions[1]?.selectedFrame).toBe(1);
    expect(useExecutionPoint.getState()).toMatchObject({ path, line: 5 });
  });

  it("keeps a failed stack trace's reason for the frames list, and a retry loads the frames", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    ipc.debugStackTrace.mockResolvedValueOnce({
      status: "error",
      error: { kind: "timedOut", message: "stackTrace timed out after 30s" },
    } as never);
    stopped();
    await settle();
    expect(useDebug.getState().sessions[1]).toMatchObject({
      frames: [],
      framesError: "stackTrace timed out after 30s",
    });
    expect(error).toHaveBeenCalled();
    await selectThread(1, 5);
    expect(useDebug.getState().sessions[1]).toMatchObject({ framesError: null, selectedFrame: 100 });
    expect(useExecutionPoint.getState()).toMatchObject({ path, line: 6840 });
    error.mockRestore();
  });

  it("counts stops per session", async () => {
    adoptSession(2, { adapter: "java-debug" });
    expect(useDebug.getState().sessions[1]!.stops).toBe(0);
    stopped();
    stopped();
    handleDebugEvent(2, { kind: "stopped", threadId: 1, allThreadsStopped: false, reason: "step", description: null });
    expect(useDebug.getState().sessions[1]!.stops).toBe(2);
    expect(useDebug.getState().sessions[2]!.stops).toBe(1);
    await settle();
  });

  it("clears the old point while a new stack or selected thread is loading", async () => {
    stopped();
    await settle();
    const pending = deferred<ReturnType<typeof ipc.ok<StackFrame[]>>>();
    ipc.debugStackTrace.mockReturnValueOnce(pending.promise);
    stopped();
    expect(useExecutionPoint.getState().path).toBeNull();
    pending.resolve(ipc.ok([frame(6842)]));
    await settle();
    const other = deferred<ReturnType<typeof ipc.ok<StackFrame[]>>>();
    ipc.debugStackTrace.mockReturnValueOnce(other.promise);
    const selecting = selectThread(1, 1);
    expect(useExecutionPoint.getState().path).toBeNull();
    other.resolve(ipc.ok([frame(9)]));
    await selecting;
    expect(useExecutionPoint.getState().line).toBe(9);
  });

  it("ignores a stack response from an earlier stop on the same thread", async () => {
    const old = deferred<ReturnType<typeof ipc.ok<StackFrame[]>>>();
    ipc.debugStackTrace.mockReturnValueOnce(old.promise);
    stopped();
    ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([frame(6842)]));
    stopped();
    await settle();
    old.resolve(ipc.ok([frame(6840)]));
    await settle();
    expect(useExecutionPoint.getState()).toMatchObject({ path, line: 6842 });
    expect(useDebug.getState().sessions[1]?.frames[0]?.line).toBe(6842);
  });

  it("keeps the selected paused thread when only another thread continues", async () => {
    stopped();
    await settle();
    handleDebugEvent(1, { kind: "continued", threadId: 1, allThreadsContinued: false });
    expect(useExecutionPoint.getState().path).toBe(path);
    expect(useDebug.getState().sessions[1]?.status).toBe("paused");
    handleDebugEvent(1, { kind: "continued", threadId: 5, allThreadsContinued: false });
    expect(useExecutionPoint.getState().path).toBeNull();
  });

  it("moves to another thread still stopped by its own breakpoint when the current one continues", async () => {
    stopped(5);
    await settle();
    ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([frame(9, 200)]));
    stopped(1);
    await settle();
    ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([frame(6841)]));
    await resumeExecution(1, async () => {
      handleDebugEvent(1, { kind: "continued", threadId: 1, allThreadsContinued: false });
    });
    await settle();
    expect(useDebug.getState().sessions[1]).toMatchObject({
      status: "paused",
      stoppedThread: 5,
      selectedThread: 5,
      stopReason: "step",
      selectedFrame: 100,
    });
    expect(useExecutionPoint.getState()).toMatchObject({ path, line: 6841 });
    expect(isThreadSuspended(useDebug.getState().sessions[1]!, 5)).toBe(true);
    expect(isThreadSuspended(useDebug.getState().sessions[1]!, 1)).toBe(false);
    handleDebugEvent(1, { kind: "continued", threadId: 5, allThreadsContinued: false });
    expect(useDebug.getState().sessions[1]?.status).toBe("running");
  });

  it("forgets a stopped thread that continues while another one is shown", async () => {
    stopped(5);
    await settle();
    stopped(1);
    await settle();
    handleDebugEvent(1, { kind: "continued", threadId: 5, allThreadsContinued: false });
    expect(useDebug.getState().sessions[1]).toMatchObject({ status: "paused", stoppedThread: 1 });
    handleDebugEvent(1, { kind: "continued", threadId: 1, allThreadsContinued: false });
    expect(useDebug.getState().sessions[1]?.status).toBe("running");
  });

  it.each([
    ["every thread continues", false, true],
    ["the stop suspended every thread", true, false],
  ])("runs when %s", async (_, allStopped, allContinued) => {
    stopped(5, allStopped);
    await settle();
    stopped(1, allStopped);
    await settle();
    expect(isThreadSuspended(useDebug.getState().sessions[1]!, 5)).toBe(true);
    handleDebugEvent(1, { kind: "continued", threadId: 1, allThreadsContinued: allContinued });
    expect(useDebug.getState().sessions[1]?.status).toBe("running");
    expect(isThreadSuspended(useDebug.getState().sessions[1]!, 5)).toBe(false);
  });

  it.each(["continued", "terminated"] as const)("clears the execution point on %s", async (kind) => {
    stopped();
    await settle();
    handleDebugEvent(1, kind === "continued" ? { kind, threadId: 5, allThreadsContinued: true } : { kind });
    expect(useExecutionPoint.getState()).toMatchObject({ path: null, values: {} });
  });

  it("retains locals whose names are Object.prototype properties", async () => {
    const names = Object.getOwnPropertyNames(Object.prototype);
    ipc.debugVariables.mockResolvedValueOnce(
      ipc.ok(
        names.map((name) => ({ name, value: "known", typeName: null, variablesReference: 0, evaluateName: name })),
      ),
    );
    stopped();
    await settle();
    for (const name of names) expect(Object.hasOwn(useExecutionPoint.getState().values, name), name).toBe(true);
  });
  it.each(["step", "continue"])("clears suspended data before a %s request resolves", async () => {
    stopped();
    await settle();
    const pending = deferred<void>();
    const request = vi.fn(() => {
      expect(useExecutionPoint.getState().path).toBeNull();
      expect(useDebug.getState().sessions[1]).toMatchObject({ status: "running", frames: [], selectedFrame: null });
      return pending.promise;
    });
    const result = resumeExecution(1, request);
    expect(request).toHaveBeenCalledOnce();
    ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([frame(6842)]));
    stopped();
    await settle();
    pending.resolve();
    await result;
    expect(useExecutionPoint.getState()).toMatchObject({ path, line: 6842 });
  });

  it("restores suspended data if the command fails without a newer event", async () => {
    stopped();
    await settle();
    await expect(
      resumeExecution(1, async () => {
        throw new Error("rejected");
      }),
    ).rejects.toThrow("rejected");
    expect(useDebug.getState().sessions[1]?.status).toBe("paused");
    expect(useExecutionPoint.getState()).toMatchObject({ path, line: 6840 });
  });

  it("does not restore an older stop when a failed command has already stopped again", async () => {
    stopped();
    await settle();
    let reject!: (e: Error) => void;
    const result = resumeExecution(
      1,
      () =>
        new Promise((_, r) => {
          reject = r;
        }),
    );
    const rejected = expect(result).rejects.toThrow("rejected");
    ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([frame(6842)]));
    stopped();
    await settle();
    reject(new Error("rejected"));
    await rejected;
    expect(useExecutionPoint.getState()).toMatchObject({ path, line: 6842 });
  });

  it("discards locals from an earlier stop even when the frame ID is reused", async () => {
    const old = deferred<ReturnType<typeof ipc.ok<Variable[]>>>();
    ipc.debugVariables.mockReturnValueOnce(old.promise);
    stopped();
    await settle();
    ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([frame(6842)]));
    ipc.debugVariables.mockResolvedValueOnce(
      ipc.ok([{ name: "count", value: "42", typeName: null, variablesReference: 0, evaluateName: "count" }]),
    );
    stopped();
    await settle();
    old.resolve(ipc.ok([{ name: "count", value: "40", typeName: null, variablesReference: 0, evaluateName: "count" }]));
    await settle();
    expect(useExecutionPoint.getState().values.count).toBe("42");
  });
});

describe("invalidated variables", () => {
  const library = (value: string): Variable => ({
    name: "library",
    value,
    typeName: null,
    variablesReference: 0,
    evaluateName: "library",
  });

  it("reloads the selected frame's variables without counting a stop", async () => {
    ipc.debugVariables.mockResolvedValue(ipc.ok([library("Collecting data…")]));
    stopped();
    await settle();
    expect(useExecutionPoint.getState().values.library).toBe("Collecting data…");
    const before = useDebug.getState();
    ipc.debugVariables.mockResolvedValue(ipc.ok([library("Library@1")]));
    handleDebugEvent(1, { kind: "invalidated", areas: ["variables"] });
    await settle();
    expect(useDebug.getState().variablesEpoch).toBe(1);
    expect(useExecutionPoint.getState().values.library).toBe("Library@1");
    // A stop would mark every value changed and make the Memory view ask again.
    expect(useDebug.getState().stopSeq).toBe(before.stopSeq);
    expect(useDebug.getState().sessions[1]!.stops).toBe(before.sessions[1]!.stops);
  });

  it.each([[[]], [["all"]], [["variables", "threads"]]])("reloads for areas %j", async (areas) => {
    stopped();
    await settle();
    ipc.debugScopes.mockClear();
    handleDebugEvent(1, { kind: "invalidated", areas });
    await settle();
    expect(useDebug.getState().variablesEpoch).toBe(1);
    expect(ipc.debugScopes).toHaveBeenCalledOnce();
  });

  it("changes nothing while the program runs or for other areas", async () => {
    handleDebugEvent(1, { kind: "invalidated", areas: ["variables"] });
    stopped();
    await settle();
    ipc.debugScopes.mockClear();
    handleDebugEvent(1, { kind: "invalidated", areas: ["threads", "stacks"] });
    await settle();
    expect(ipc.debugScopes).not.toHaveBeenCalled();
    await resumeExecution(1, async () => {});
    handleDebugEvent(1, { kind: "invalidated", areas: ["variables"] });
    await settle();
    expect(ipc.debugScopes).not.toHaveBeenCalled();
    expect(useDebug.getState().variablesEpoch).toBe(0);
  });

  it("reloads locals when switching between two paused sessions stopped at the same line", async () => {
    adoptSession(2, { adapter: "java-debug" });
    ipc.debugVariables.mockImplementation(async (sessionId?: number) =>
      ipc.ok([library(sessionId === 1 ? "Library@1" : "Library@2")]),
    );
    stopped();
    await settle();
    expect(useExecutionPoint.getState()).toMatchObject({ sessionId: 1, values: { library: "Library@1" } });

    handleDebugEvent(2, { kind: "stopped", threadId: 5, allThreadsStopped: false, reason: "step", description: null });
    await settle();
    expect(useExecutionPoint.getState()).toMatchObject({ sessionId: 2, values: { library: "Library@2" } });

    selectSession(1);
    await settle();
    expect(useExecutionPoint.getState()).toMatchObject({ sessionId: 1, values: { library: "Library@1" } });
  });
});
