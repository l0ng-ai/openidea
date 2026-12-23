import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAction } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { commands } from "@/platform/ipc";
import {
  provideNotificationService,
  provideToolWindowService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { activate } from "./index";
import { closeRunTab } from "./runTabs";
import { addStackTrace, useStackTraces } from "./stackTrace";
import { resetRuns, useRun, type RunSession } from "./store";
import threadDump from "./threadDump/__fixtures__/jdk25-sync.txt?raw";

const finished = (id: string): RunSession => ({
  id,
  config: {
    id,
    name: id,
    kind: "shell",
    command: "x",
    args: [],
    cwd: null,
    env: {},
    detected: false,
    isTest: false,
    debugAdapter: null,
  },
  runId: null,
  status: "finished",
  exitCode: 0,
  startedAt: 0,
  endedAt: 0,
  stdinClosed: false,
});

const trace = "java.lang.IllegalStateException: boom\n    at example.App.main(App.java:12)";
const hide = vi.fn();

beforeEach(() => {
  hide.mockClear();
  provideToolWindowService({ hide, show: vi.fn(), isVisible: () => true } as unknown as ToolWindowService);
  provideNotificationService({ notify: vi.fn() });
});

afterEach(() => {
  resetRuns(false);
  useStackTraces.setState({ tabs: [], dialog: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("hides the Run tool window once its last tab is closed", async () => {
  useRun.setState({ sessions: [finished("a"), finished("b")] });
  const tab = addStackTrace(trace)!;
  await closeRunTab("a");
  await closeRunTab(tab);
  expect(hide).not.toHaveBeenCalled();
  await closeRunTab("b");
  expect(hide).toHaveBeenCalledWith("run", { removeFromStripe: true });
});

it.each([
  ["trace", trace],
  ["threads", threadDump],
] as const)("selects the last run session when closing the active %s tab", async (kind, text) => {
  useRun.setState({ sessions: [finished("a"), finished("b")], activeSession: "a" });
  const tab = addStackTrace(text)!;
  expect(useStackTraces.getState().tabs[0]?.kind).toBe(kind);

  expect(await closeRunTab(tab)).toBe(true);
  expect(useRun.getState().activeSession).toBe("b");
});

it("selects the next diagnostic tab, or the previous one when closing the rightmost tab", async () => {
  useRun.setState({ sessions: [finished("a")] });
  const left = addStackTrace(trace)!;
  const middle = addStackTrace(threadDump)!;
  const right = addStackTrace(trace)!;
  useRun.setState({ activeSession: middle });

  await closeRunTab(middle);
  expect(useRun.getState().activeSession).toBe(right);
  await closeRunTab(right);
  expect(useRun.getState().activeSession).toBe(left);
});

it("preserves the selected run session when closing an inactive trace", async () => {
  useRun.setState({ sessions: [finished("a"), finished("b")] });
  const tab = addStackTrace(trace)!;
  useRun.setState({ activeSession: "a" });

  await closeRunTab(tab);
  expect(useRun.getState().activeSession).toBe("a");
});

it("clears the active id when the last diagnostic tab closes", async () => {
  const tab = addStackTrace(trace)!;

  await closeRunTab(tab);
  expect(useRun.getState().activeSession).toBeNull();
  expect(hide).toHaveBeenCalledExactlyOnceWith("run", { removeFromStripe: true });
});

describe("actions after closing the active trace", () => {
  let dispose: () => void;

  beforeEach(async () => {
    dispose = activate();
    setContext("projectOpen", true);
    setContext("activeToolWindow", "run");
    useRun.setState({ sessions: [finished("a"), finished("b")] });
    await closeRunTab(addStackTrace(trace)!);
  });

  afterEach(() => {
    dispose();
    clearContext("projectOpen");
    clearContext("activeToolWindow");
  });

  it("reruns the selected session in its existing tab", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", { transformCallback: () => 1 });
    const start = vi.spyOn(commands, "runStart").mockResolvedValue({
      status: "ok",
      data: { id: 1, configId: "b", name: "b", pid: 42, running: true, pty: false },
    });

    expect(await executeAction("run.rerun")).toBe(true);
    await vi.waitFor(() =>
      expect(useRun.getState().sessions[1]).toMatchObject({ id: "b", runId: 1, status: "running" }),
    );
    expect(start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: "b" }),
      expect.anything(),
      expect.any(Number),
    );
  });

  it("closes the selected session through Close Tab", async () => {
    expect(await executeAction("run.closeTab")).toBe(true);
    expect(useRun.getState().sessions.map((session) => session.id)).toEqual(["a"]);
    expect(useRun.getState().activeSession).toBe("a");
  });

  it("keeps the selected session through Close Other Tabs", async () => {
    expect(await executeAction("run.closeOtherTabs")).toBe(true);
    expect(useRun.getState().sessions.map((session) => session.id)).toEqual(["b"]);
    expect(useRun.getState().activeSession).toBe("b");
  });
});
