import { afterEach, beforeEach, expect, it, vi } from "vitest";

const adapter = vi.hoisted(() => ({ log: [] as string[], answer: null as (() => void) | null }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      debugStackTrace: () => {
        adapter.log.push("frames");
        return ok([{ id: 1000, name: "work", path: "/p/A.java", line: 9, column: 1, presentationHint: null }]);
      },
      debugScopes: () => {
        adapter.log.push("scopes");
        return ok([{ name: "Locals", variablesReference: 101, expensive: false }]);
      },
      debugVariables: () => {
        adapter.log.push("variables");
        return new Promise((resolve) => {
          adapter.answer = () => resolve({ status: "ok", data: [] });
        });
      },
      debugThreads: () => {
        adapter.log.push("threads");
        return ok([{ id: 1, name: "main" }]);
      },
    },
  };
});

import { handleDebugEvent, useDebug, type DebugSession } from "../state";

const session: DebugSession = {
  id: 1,
  name: "remote",
  adapter: "java-analyzer",
  parent: null,
  launch: null,
  process: null,
  status: "running",
  stoppedThread: null,
  stopReason: null,
  stopDescription: null,
  threads: [],
  selectedThread: null,
  frames: [],
  selectedFrame: null,
  hits: 0,
  stops: 0,
  exitCode: null,
  caps: null,
};

const stop = () =>
  handleDebugEvent(1, {
    kind: "stopped",
    reason: "step",
    threadId: 1,
    description: null,
    allThreadsStopped: true,
  } as Parameters<typeof handleDebugEvent>[1]);

beforeEach(() => {
  adapter.log.length = 0;
  useDebug.setState({ sessions: { 1: session }, active: 1 });
});
afterEach(() => useDebug.setState({ sessions: {}, active: null }));

it("asks for the thread list after the frames and variables of a stop", async () => {
  stop();
  await vi.waitFor(() => expect(adapter.log).toContain("variables"));
  expect(adapter.log).toEqual(["frames", "scopes", "variables"]);
  adapter.answer!();
  await vi.waitFor(() => expect(useDebug.getState().sessions[1]!.threads).toEqual([{ id: 1, name: "main" }]));
  expect(adapter.log).toEqual(["frames", "scopes", "variables", "threads"]);
});

it("leaves the thread list of a stop already stepped away from to the next one", async () => {
  stop();
  await vi.waitFor(() => expect(adapter.log).toContain("variables"));
  const first = adapter.answer!;
  adapter.log.length = 0;
  stop();
  await vi.waitFor(() => expect(adapter.log).toContain("variables"));
  first();
  adapter.answer!();
  await vi.waitFor(() => expect(adapter.log).toContain("threads"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(adapter.log.filter((c) => c === "threads")).toHaveLength(1);
});
