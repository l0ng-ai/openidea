import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OutputChunk, RunConfig } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({
  runStart: vi.fn(async (_config: RunConfig, _channel: unknown) => ({ status: "ok", data: { id: 11, pty: false } })),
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

import { useProject } from "@/platform/project";
import { clearConsole, resetRuns, runtime, startRun } from "./store";
import { nodeOutput, nodeStatus, TestResults } from "./testing";

const junit = {
  id: "gradle:test",
  name: "test",
  kind: "gradle",
  command: "./gradlew",
  args: ["test"],
  cwd: null,
  env: {},
  isTest: true,
} as unknown as RunConfig;

describe("TestResults.clearOutput", () => {
  it("drops captured output on all nodes while preserving tree structure and statuses", () => {
    const results = new TestResults();
    results.apply([
      { type: "start", path: ["demo.GreeterTest", "prints"] },
      { type: "output", path: ["demo.GreeterTest"], line: "suite setup" },
      { type: "output", path: ["demo.GreeterTest", "prints"], line: "hello" },
      { type: "result", path: ["demo.GreeterTest", "prints"], status: "passed", durationMs: 5 },
    ]);

    const suite = results.get("demo.GreeterTest")!;
    const test = results.get("demo.GreeterTest\u0000prints")!;
    expect(nodeOutput(suite)).toEqual(["suite setup", "hello"]);
    expect(nodeOutput(test)).toEqual(["hello"]);

    const versionBefore = results.version;
    results.clearOutput();

    expect(results.version).toBe(versionBefore + 1);
    expect(nodeOutput(suite)).toEqual([]);
    expect(nodeOutput(test)).toEqual([]);
    expect(nodeStatus(suite)).toBe("passed");
    expect(nodeStatus(test)).toBe("passed");
    expect(results.counts()).toEqual({ passed: 1, failed: 0, skipped: 0, running: 0, total: 1 });

    // Calling clearOutput again when already empty is a no-op.
    const versionAfterClear = results.version;
    results.clearOutput();
    expect(results.version).toBe(versionAfterClear);

    // Output printed after the clear still appears.
    results.apply([{ type: "output", path: ["demo.GreeterTest", "prints"], line: "after clear" }]);
    expect(nodeOutput(test)).toEqual(["after clear"]);
    expect(nodeOutput(suite)).toEqual(["after clear"]);
  });
});

describe("clearConsole", () => {
  beforeEach(() => {
    resetRuns(false);
    ipc.runStart.mockClear();
    useProject.setState({ settings: null, project: { root: "/p" } as never });
  });

  it("clears captured test node output alongside the full console and still records later output", async () => {
    const session = await startRun(junit, undefined, undefined, { prepared: true });
    const channel = ipc.runStart.mock.calls[0]![1] as { onmessage: (chunk: OutputChunk) => void };

    channel.onmessage({
      kind: "stdout",
      text: [
        "##teamcity[testStarted name='prints' className='demo.GreeterTest']",
        "##teamcity[testStdOut name='prints' className='demo.GreeterTest' out='before|n']",
        "",
      ].join("\n"),
    });

    const rt = runtime(session!.id)!;
    await vi.waitFor(() => {
      expect(rt.console.text()).toContain("before");
      expect(rt.tests?.roots.length).toBe(1);
    });

    const suite = rt.tests!.roots[0]!;
    const test = suite.children[0]!;
    expect(nodeOutput(suite)).toEqual(["before"]);
    expect(nodeOutput(test)).toEqual(["before"]);

    clearConsole(session!.id);

    expect(rt.console.text()).toBe("");
    expect(nodeOutput(suite)).toEqual([]);
    expect(nodeOutput(test)).toEqual([]);

    // Output printed after Clear All still appears in both the full console and the test node.
    channel.onmessage({
      kind: "stdout",
      text: [
        "##teamcity[testStdOut name='prints' className='demo.GreeterTest' out='after|n']",
        "##teamcity[testFinished name='prints' className='demo.GreeterTest' duration='2']",
        "",
      ].join("\n"),
    });

    await vi.waitFor(() => {
      expect(rt.console.text()).toContain("after");
      expect(nodeOutput(test)).toEqual(["after"]);
    });
    expect(nodeOutput(suite)).toEqual(["after"]);
    expect(nodeStatus(test)).toBe("passed");
  });
});
