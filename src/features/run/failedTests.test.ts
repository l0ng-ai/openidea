import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({
  runStart: vi.fn(async (_config: RunConfig) => ({ status: "ok", data: 1 })),
  runStop: vi.fn(async () => ({ status: "ok", data: null })),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

import { provideToolWindowService, type ToolWindowService } from "@/workbench/contributions";
import { failedTests, resetRuns, runtime, startRun } from "./store";

const config: RunConfig = {
  id: "junit:CartTest",
  name: "CartTest",
  kind: "shell",
  command: "true",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: true,
  debugAdapter: null,
};

beforeEach(() => provideToolWindowService({ show: vi.fn(), hide: vi.fn() } as unknown as ToolWindowService));
afterEach(() => resetRuns());

async function testRun() {
  const session = (await startRun(config, undefined, undefined, { prepared: true }))!;
  const rt = runtime(session.id)!;
  return { id: session.id, tests: rt.tests! };
}

it("returns the cached failed paths until the results version changes", async () => {
  const { id, tests } = await testRun();
  tests.apply([
    { type: "result", path: ["CartTest", "total"], status: "failed" },
    { type: "result", path: ["CartTest", "adds"], status: "passed" },
  ]);

  const first = failedTests(id);
  expect(first).toEqual([["CartTest", "total"]]);
  expect(failedTests(id)).toBe(first);

  // An output-only batch bumps the version: the cache misses, with the same content.
  tests.apply([{ type: "output", path: ["CartTest", "total"], line: "printed" }]);
  const afterOutput = failedTests(id);
  expect(afterOutput).not.toBe(first);
  expect(afterOutput).toEqual([["CartTest", "total"]]);
  expect(failedTests(id)).toBe(afterOutput);

  tests.apply([{ type: "result", path: ["CartTest", "adds"], status: "failed" }]);
  const second = failedTests(id);
  expect(second).not.toBe(afterOutput);
  expect(second).toEqual([
    ["CartTest", "total"],
    ["CartTest", "adds"],
  ]);
  expect(failedTests(id)).toBe(second);
});

it("invalidates the cached paths when a new node is created", async () => {
  const { id, tests } = await testRun();
  tests.apply([{ type: "result", path: ["CartTest", "total"], status: "failed" }]);
  const before = failedTests(id);

  const node = tests.node(["CartTest", "added"]);
  node.own = "failed";
  const after = failedTests(id);
  expect(after).not.toBe(before);
  expect(after).toEqual([
    ["CartTest", "total"],
    ["CartTest", "added"],
  ]);
});
