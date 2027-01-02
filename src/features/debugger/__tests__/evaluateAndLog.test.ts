import { afterEach, describe, expect, it, vi } from "vitest";

const adapter = vi.hoisted(() => ({ debugEvaluateIn: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  adapter.debugEvaluateIn.mockImplementation((_s: number, _f: number, expr: string) =>
    ok({ name: expr, value: expr === "count = 5" ? "5" : `v(${expr})`, typeName: "int", variablesReference: 0 }),
  );
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      debugEvaluateIn: adapter.debugEvaluateIn,
      debugScopes: () => ok([]),
      debugVariables: () => ok([]),
      debugThreads: () => ok([{ id: 1, name: "main" }]),
      debugStackTrace: () =>
        ok([{ id: 7, name: "run", path: "/p/App.java", line: 9, column: 1, presentationHint: null }]),
      debugSetBreakpoints: () => ok([]),
      debugReplaceBreakpoints: () => ok(null),
    },
  };
});

import { makeBreakpoint } from "../breakpoints/model";
import { setFileBreakpoints } from "../breakpoints/store";
import { handleDebugEvent, useDebug, type DebugSession } from "../state";

const session: DebugSession = {
  id: 1,
  name: "app",
  adapter: "java",
  parent: null,
  launch: null,
  process: null,
  status: "running",
  stoppedThread: null,
  stopReason: null,
  stopDescription: null,
  threads: [{ id: 1, name: "main" }],
  selectedThread: 1,
  frames: [],
  selectedFrame: null,
  hits: 0,
  stops: 0,
  exitCode: null,
  caps: null,
};

afterEach(() => adapter.debugEvaluateIn.mockClear());

describe("Evaluate and log on a suspending breakpoint (#10818)", () => {
  it("evaluates the whole field as one expression, logs its value and refreshes the variables", async () => {
    setFileBreakpoints("/p/App.java", [makeBreakpoint(9, { logExpression: "count = 5" })]);
    useDebug.setState({ sessions: { 1: session }, active: 1, stopSeq: 0, variablesEpoch: 0 });
    handleDebugEvent(1, {
      kind: "stopped",
      reason: "breakpoint",
      description: null,
      threadId: 1,
      allThreadsStopped: true,
    });
    await vi.waitFor(() => expect(useDebug.getState().variablesEpoch).toBe(1));
    expect(adapter.debugEvaluateIn).toHaveBeenCalledWith(1, 7, "count = 5", "repl");
    expect(JSON.stringify(useDebug.getState().console[1])).toContain("5\\n");
  });
});
