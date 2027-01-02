import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { RunConfig } from "@/platform/ipc";
import { provideToolWindowService, type ToolWindowService } from "@/workbench/contributions";
import { ConsoleModel } from "./console";
import { debugSession, resetRuns, runtime, setPendingInput, startRun, useRun, type RunSession } from "./store";
import { TestResults } from "./testing";
import { SessionPanel, sessionIcon, testsRun } from "./RunView";

const ipc = vi.hoisted(() => ({
  runStart: vi.fn((_config: unknown, _channel: unknown) =>
    Promise.resolve({
      status: "ok" as const,
      data: { id: 9, configId: "c", name: "c", pid: 1, running: true, pty: false },
    }),
  ),
  runStop: vi.fn(async () => ({ status: "ok" as const, data: null })),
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

const actions = vi.hoisted(() => ({ executeAction: vi.fn() }));
vi.mock("@/platform/actions", async (orig) => ({ ...(await orig<object>()), executeAction: actions.executeAction }));

const config = (extra: Partial<RunConfig> = {}): RunConfig => ({
  id: "c",
  name: "c",
  kind: "spring-boot",
  command: "mvn",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
  ...extra,
});

const session = (extra: Partial<RunSession> = {}): RunSession => ({
  id: "s1",
  config: config(),
  runId: null,
  status: "finished",
  exitCode: 0,
  startedAt: 0,
  endedAt: 1,
  stdinClosed: false,
  ...extra,
});

describe("sessionIcon", () => {
  it("shows the execution arrow while running, the check for tests", () => {
    expect(sessionIcon(session({ status: "running" }))).toBe("run");
    expect(sessionIcon(session({ status: "starting" }))).toBe("run");
    expect(sessionIcon(session({ status: "starting", config: config({ isTest: true }) }))).toBe("check");
  });

  it("shows the red error icon for a failed startup or exit", () => {
    expect(sessionIcon(session({ status: "failed" }))).toBe("error");
    expect(sessionIcon(session({ exitCode: 1 }))).toBe("error");
    expect(sessionIcon(session({ status: "running", startupState: "failed" }))).toBe("error");
  });

  it("shows the configuration's own icon once the process ended (IDEA's third state)", () => {
    expect(sessionIcon(session())).toBe("spring-boot");
    expect(sessionIcon(session({ config: config({ kind: "program" }) }))).toBe("file-binary");
    expect(sessionIcon(session({ config: config({ kind: "npm" }) }))).toBe("file-npm");
  });

  it("never shows the error icon for a session the user stopped", () => {
    expect(sessionIcon(session({ exitCode: 1, stopped: true }))).toBe("spring-boot");
  });
});

describe("debugSession", () => {
  beforeEach(() => {
    resetRuns();
    actions.executeAction.mockClear();
  });

  it("launches the session's configuration through run.debugConfig", () => {
    const c = config();
    useRun.setState({ sessions: [session({ config: c })] });
    debugSession("s1");
    expect(actions.executeAction).toHaveBeenCalledWith("run.debugConfig", c);
  });

  it("prefers the original configuration of a derived run", () => {
    const base = config({ id: "base" });
    useRun.setState({ sessions: [session({ config: config({ id: "derived" }), baseConfig: base })] });
    debugSession("s1");
    expect(actions.executeAction).toHaveBeenCalledWith("run.debugConfig", base);
  });

  it("ignores unknown session ids", () => {
    debugSession("nope");
    expect(actions.executeAction).not.toHaveBeenCalled();
  });
});

describe("testsRun", () => {
  const live = { status: "running" } as RunSession;
  it("ends a watch run's tests with each cycle", () => {
    expect(testsRun({ ...live, watching: true }, { finished: false })).toBe("running");
    expect(testsRun({ ...live, watching: true }, { finished: true })).toBe("done");
    expect(testsRun(live, { finished: true })).toBe("running");
    expect(testsRun({ ...live, status: "finished" }, { finished: false })).toBe("done");
  });
});

describe("SessionPanel test result views", () => {
  const testConfig: RunConfig = {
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
  const total = ["CartTest", "total"];

  beforeEach(() => {
    resetRuns(false);
    provideToolWindowService({ show: vi.fn(), hide: vi.fn() } as unknown as ToolWindowService);
  });
  afterEach(() => resetRuns(false));

  it("refreshes the test views on test result changes, not on console flushes", async () => {
    const started = (await startRun(testConfig, undefined, undefined, { prepared: true }))!;
    const rt = runtime(started.id)!;
    rt.tests!.apply([
      { type: "output", path: total, line: "printed by total" },
      { type: "result", path: total, status: "failed", durationMs: 12 },
    ]);
    const counts = vi.spyOn(TestResults.prototype, "counts");
    const duration = vi.spyOn(TestResults.prototype, "totalDurationMs");
    onTestFinished(() => {
      counts.mockRestore();
      duration.mockRestore();
    });
    render(<SessionPanel session={started} showLifecycle={false} />);
    expect(screen.getByText("1 failing")).toBeTruthy();
    counts.mockClear();
    duration.mockClear();

    // Selecting a test builds its output model once.
    fireEvent.mouseDown(screen.getByText("total"));
    expect(screen.getByRole("button", { name: "Show all output" })).toBeTruthy();
    const append = vi.spyOn(ConsoleModel.prototype, "append");
    onTestFinished(() => append.mockRestore());

    // A console flush carrying no test event bumps only the session version, and the tree's row model
    // (built by walking the visible rows with getKey) survives it.
    const leaf = rt.tests!.get(total.join("\u0000"))!;
    const leafId = leaf.id;
    let rowModelWalks = 0;
    Object.defineProperty(leaf, "id", {
      configurable: true,
      get: () => {
        rowModelWalks++;
        return leafId;
      },
    });
    rt.console.append({ kind: "stdout", text: "noise\n" });
    act(() => setPendingInput(started.id, "typed"));
    expect(append).toHaveBeenCalledTimes(1);
    expect(counts).not.toHaveBeenCalled();
    expect(duration).not.toHaveBeenCalled();
    expect(rowModelWalks).toBe(0);
    const afterFlush = append.mock.calls.length;

    // A real test result change bumps the results version and refreshes the views.
    rt.tests!.apply([{ type: "result", path: ["CartTest", "checkout"], status: "failed" }]);
    act(() => setPendingInput(started.id, "typed again"));
    expect(counts).toHaveBeenCalled();
    expect(duration).toHaveBeenCalled();
    expect(rowModelWalks).toBeGreaterThan(0);
    expect(screen.getByText("2 failing")).toBeTruthy();
    expect(screen.getByText("checkout")).toBeTruthy();
    // The selected test's console model is kept when another test's result changes.
    expect(append).toHaveBeenCalledTimes(afterFlush);

    // Output on the selected test rebuilds its console model.
    rt.tests!.apply([{ type: "output", path: total, line: "selected line" }]);
    act(() => setPendingInput(started.id, "typed once more"));
    expect(append).toHaveBeenCalledTimes(afterFlush + 1);
    expect(screen.getByRole("log")).toHaveTextContent("selected line");

    // A result on the selected test also rebuilds its console model.
    rt.tests!.apply([{ type: "result", path: total, status: "failed", durationMs: 20 }]);
    act(() => setPendingInput(started.id, "typed yet again"));
    expect(append).toHaveBeenCalledTimes(afterFlush + 2);
  });

  it("rebuilds a selected group's console when a test under it changes", async () => {
    const started = (await startRun(testConfig, undefined, undefined, { prepared: true }))!;
    const rt = runtime(started.id)!;
    rt.tests!.apply([
      { type: "output", path: total, line: "printed by total" },
      { type: "result", path: total, status: "failed" },
    ]);
    render(<SessionPanel session={started} showLifecycle={false} />);
    fireEvent.mouseDown(screen.getByText("CartTest"));
    expect(screen.getByRole("button", { name: "Show all output" })).toBeTruthy();
    expect(screen.getByRole("log")).toHaveTextContent("printed by total");
    const append = vi.spyOn(ConsoleModel.prototype, "append");
    onTestFinished(() => append.mockRestore());

    // An unrelated test elsewhere in the tree leaves the selected group's model alone.
    rt.tests!.apply([{ type: "result", path: ["OtherTest", "other"], status: "passed" }]);
    act(() => setPendingInput(started.id, "typed"));
    expect(append).not.toHaveBeenCalled();

    // A descendant's output rebuilds the group's model with the new line.
    rt.tests!.apply([{ type: "output", path: total, line: "child line" }]);
    act(() => setPendingInput(started.id, "typed again"));
    expect(append).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("log")).toHaveTextContent("child line");
  });

  it("rebuilds the selected test's console after a watch reset recreates it", async () => {
    const started = (await startRun(testConfig, undefined, undefined, { prepared: true }))!;
    const rt = runtime(started.id)!;
    rt.tests!.apply([
      { type: "output", path: total, line: "first cycle" },
      { type: "result", path: total, status: "failed" },
    ]);
    render(<SessionPanel session={started} showLifecycle={false} />);
    fireEvent.mouseDown(screen.getByText("total"));
    expect(screen.getByRole("log")).toHaveTextContent("first cycle");
    const append = vi.spyOn(ConsoleModel.prototype, "append");
    onTestFinished(() => append.mockRestore());

    rt.tests!.apply([
      { type: "reset" },
      { type: "output", path: total, line: "second cycle" },
      { type: "result", path: total, status: "failed" },
    ]);
    act(() => setPendingInput(started.id, "typed"));
    expect(append).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("log")).toHaveTextContent("second cycle");
    expect(screen.getByRole("log")).not.toHaveTextContent("first cycle");
  });
});
