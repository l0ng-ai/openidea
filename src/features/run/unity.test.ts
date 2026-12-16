import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdeEvent, ProjectInfo, RunConfig, UnityTestCase, UnityTestMode, UnityTestRun } from "@/platform/ipc";

const mocks = vi.hoisted(() => ({
  unityRunTests: vi.fn(),
  cancelRequest: vi.fn(async () => {}),
  runConfigs: vi.fn(async () => ({ status: "ok" as const, data: [] })),
  prompt: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      unityRunTests: mocks.unityRunTests,
      cancelRequest: mocks.cancelRequest,
      runConfigs: mocks.runConfigs,
    },
  };
});
vi.mock("@/workbench/inputDialogs", () => ({ promptInput: mocks.prompt }));

import { executeAction, isActionEnabled, getAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import {
  provideNotificationService,
  provideToolWindowService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { csharpTargets } from "./csharpTargets";
import { targetConfig } from "./targets";
import { frameworkFor } from "./testing";
import { failedTestPaths, rerunFailedConfig } from "./testing/rerun";
import { testState } from "./testing/states";
import { TestResults } from "./testing";
import { resetRuns, runtime, startRun, stopSession, useRun } from "./store";
import { unityTestConfig, UNITY_TEST_KIND } from "./unity";
import { clearUnityTestFilter, registerUnityTestActions } from "./unityActions";

const testCase = (
  fullName: string,
  status: UnityTestCase["status"],
  message: string | null = null,
  stackTrace: string | null = null,
): UnityTestCase => ({
  fullName,
  status,
  durationMs: 25,
  message,
  stackTrace,
  location: stackTrace ? { file: "/Game/Assets/Tests/PlayerTests.cs", line: 42, column: 1 } : null,
});
const testRun = (mode: UnityTestMode, filter: string | null, over: Partial<UnityTestRun> = {}): UnityTestRun => ({
  mode,
  filter,
  status: "completed",
  summary: { total: 2, passed: 1, failed: 1, skipped: 0, inconclusive: 0 },
  results: [
    testCase("Game.Tests.PlayerTests.PlayerMoves", "passed"),
    testCase(
      "Game.Tests.PlayerTests.PlayerDies",
      "failed",
      "Expected true",
      "Game.Tests.PlayerTests.PlayerDies () (at Assets/Tests/PlayerTests.cs:42)",
    ),
  ],
  durationMs: 750,
  message: null,
  ...over,
});
const emit = (event: IdeEvent) => emitLocalIdeEvent(event);
const unityEvent = (run: UnityTestRun) => emit({ type: "unityTests", run } as IdeEvent);
const ok = (data: unknown) => Promise.resolve({ status: "ok" as const, data });
const cancelled = (run: UnityTestRun) => ({ ...run, status: "cancelled" as const, message: "Test run cancelled." });

let disposeActions: () => void;
beforeEach(() => {
  resetRuns();
  localStorage.clear();
  mocks.unityRunTests.mockReset();
  mocks.cancelRequest.mockClear();
  mocks.prompt.mockReset();
  provideToolWindowService({ show: vi.fn(), isVisible: () => true } as unknown as ToolWindowService);
  provideNotificationService({ notify: () => undefined });
  setContext("unity.project", true);
  setContext("unity.pipelineConnected", true);
  useProject.setState({
    project: { root: "/Game", name: "Game", trusted: true, unity: { package: "installed" } } as unknown as ProjectInfo,
  });
  useRun.setState({
    configs: [unityTestConfig("editMode"), unityTestConfig("playMode")],
    loaded: true,
    selectedId: "unity-test:editMode",
  });
  disposeActions = registerUnityTestActions();
});
afterEach(() => {
  disposeActions();
  clearUnityTestFilter();
  setContext("unity.project", false);
  setContext("unity.pipelineConnected", false);
  useProject.setState({ project: null });
  resetRuns();
  vi.clearAllMocks();
});

describe("Unity test run configurations", () => {
  it("are real test configurations with EditMode / PlayMode and a filter", () => {
    const edit = unityTestConfig("editMode");
    const play = unityTestConfig("playMode");
    expect(edit).toMatchObject({
      id: "unity-test:editMode",
      name: "Unity EditMode Tests",
      kind: UNITY_TEST_KIND,
      isTest: true,
      params: { mode: "editMode", filter: "" },
    });
    expect(play.params).toMatchObject({ mode: "playMode" });
    expect(frameworkFor(edit)).toBe("unity");
  });

  it("run from the actions with the optional filter and shared test-name filter", async () => {
    expect(isActionEnabled(getAction("unity.runEditModeTests")!)).toBe(true);
    mocks.unityRunTests.mockImplementation((mode: UnityTestMode, filter: string | null) =>
      ok(
        testRun(mode, filter, {
          results: [],
          summary: { total: 0, passed: 0, failed: 0, skipped: 0, inconclusive: 0 },
        }),
      ),
    );
    mocks.prompt.mockResolvedValue("PlayerMoves");
    await executeAction("unity.filterTests");
    expect(mocks.prompt).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Filter Unity Tests", label: "Test name:", initial: "" }),
    );
    await executeAction("unity.runEditModeTests");
    await vi.waitFor(() =>
      expect(mocks.unityRunTests).toHaveBeenLastCalledWith("editMode", "PlayerMoves", expect.any(Number)),
    );
    expect(useRun.getState().sessions[0]).toMatchObject({
      config: { kind: UNITY_TEST_KIND, isTest: true, params: { mode: "editMode", filter: "PlayerMoves" } },
    });
    await vi.waitFor(() => expect(useRun.getState().sessions[0]?.status).toBe("finished"));

    await executeAction("unity.runPlayModeTests");
    await vi.waitFor(() =>
      expect(mocks.unityRunTests).toHaveBeenLastCalledWith("playMode", "PlayerMoves", expect.any(Number)),
    );
    await vi.waitFor(() => expect(useRun.getState().sessions.every((s) => s.status !== "running")).toBe(true));
    await executeAction("unity.clearTestFilter");
    await executeAction("unity.runEditModeTests");
    await vi.waitFor(() => expect(mocks.unityRunTests).toHaveBeenLastCalledWith("editMode", null, expect.any(Number)));
  });
});

describe("Unity test runs in the shared Run session", () => {
  it("reports partial results as they arrive and records final results in the shared tree", async () => {
    const pending = deferred<{ status: "ok"; data: UnityTestRun }>();
    mocks.unityRunTests.mockReturnValueOnce(pending.promise);
    const session = (await startRun(unityTestConfig("editMode")))!;
    expect(session.status).toBe("running");
    expect(useRun.getState().sessions.map((s) => s.id)).toContain(session.id);
    const rt = runtime(session.id)!;
    expect(rt.tests).not.toBeNull();

    const first = testRun("editMode", null, {
      status: "running",
      summary: { total: 1, passed: 1, failed: 0, skipped: 0, inconclusive: 0 },
      results: [testCase("Game.Tests.PlayerTests.PlayerMoves", "passed")],
      durationMs: 25,
    });
    unityEvent(first);
    expect(rt.tests!.counts()).toMatchObject({ passed: 1, failed: 0, total: 1 });
    expect(rt.tests!.node(["Game.Tests.PlayerTests", "PlayerMoves"]).own).toBe("passed");

    const completed = testRun("editMode", null);
    unityEvent(completed);
    expect(rt.tests!.counts()).toMatchObject({ passed: 1, failed: 1, total: 2 });
    const failed = rt.tests!.node(["Game.Tests.PlayerTests", "PlayerDies"]);
    expect(failed.own).toBe("failed");
    expect(failed.output.join("\n")).toContain("Expected true");
    expect(failed.output.join("\n")).toContain("Game.Tests.PlayerTests.PlayerDies ()");
    expect(failed.location).toMatchObject({ path: "Assets/Tests/PlayerTests.cs", line: 42, resolve: "path" });

    pending.resolve({ status: "ok", data: completed });
    await vi.waitFor(() =>
      expect(useRun.getState().sessions.find((s) => s.id === session.id)?.status).toBe("finished"),
    );
    const finished = useRun.getState().sessions.find((s) => s.id === session.id)!;
    expect(finished.exitCode).toBe(1);
    expect(finished.stopped).toBeFalsy();
    expect(testState({ path: ["Game.Tests.PlayerTests", "PlayerDies"] })).toBe("failed");
  });

  it("stops through the request-based cancellation of the run's Stop", async () => {
    const pending = deferred<{ status: "ok"; data: UnityTestRun }>();
    mocks.unityRunTests.mockReturnValueOnce(pending.promise);
    const session = (await startRun(unityTestConfig("editMode")))!;
    const request = mocks.unityRunTests.mock.calls[0]![2];
    const rt = runtime(session.id)!;
    unityEvent(
      testRun("editMode", null, {
        status: "running",
        summary: { total: 1, passed: 1, failed: 0, skipped: 0, inconclusive: 0 },
        results: [testCase("Game.Tests.PlayerTests.PlayerMoves", "passed")],
      }),
    );
    await stopSession(session.id);
    expect(mocks.cancelRequest).toHaveBeenCalledWith(request);
    expect(useRun.getState().sessions.find((s) => s.id === session.id)).toMatchObject({
      status: "stopping",
      stopped: true,
    });
    expect(rt.resolveRequest?.controller.signal.aborted).toBe(true);

    pending.resolve({
      status: "ok",
      data: cancelled(
        testRun("editMode", null, {
          summary: { total: 1, passed: 1, failed: 0, skipped: 0, inconclusive: 0 },
          results: [testCase("Game.Tests.PlayerTests.PlayerMoves", "passed")],
        }),
      ),
    });
    await vi.waitFor(() =>
      expect(useRun.getState().sessions.find((s) => s.id === session.id)?.status).toBe("finished"),
    );
    expect(useRun.getState().sessions.find((s) => s.id === session.id)).toMatchObject({
      status: "finished",
      stopped: true,
    });
    expect(rt.tests!.counts()).toMatchObject({ passed: 1, failed: 0, total: 1 });
  });

  it("reports a disconnect failure in the console and marks the session failed", async () => {
    mocks.unityRunTests.mockResolvedValueOnce({
      status: "error",
      error: { kind: "unavailable", message: "The Unity Editor disconnected before the tests finished" },
    });
    const session = (await startRun(unityTestConfig("editMode")))!;
    await vi.waitFor(() => expect(useRun.getState().sessions.find((s) => s.id === session.id)?.status).toBe("failed"));
    expect(runtime(session.id)!.console.text()).toContain("The Unity Editor disconnected before the tests finished");
  });
});

describe("Unity test gutter and rerun configurations", () => {
  const source = `namespace Game.Tests;
public class PlayerTests {
  [Test]
  public void PlayerMoves() { }
  [UnityTest]
  public System.Collections.IEnumerator PlayerDies() { yield break; }
}`;

  it("finds Unity test classes/methods and runs them with a name filter", () => {
    const targets = csharpTargets(source);
    expect(targets.map((t) => [t.kind, t.path])).toEqual([
      ["suite", ["Game.Tests.PlayerTests"]],
      ["test", ["Game.Tests.PlayerTests", "PlayerMoves"]],
      ["test", ["Game.Tests.PlayerTests", "PlayerDies"]],
    ]);
    const configs: RunConfig[] = [unityTestConfig("editMode")];
    const method = targetConfig(
      targets.find((t) => t.path[1] === "PlayerMoves")!,
      "Assets/Tests/PlayerTests.cs",
      configs,
      source,
    )!;
    expect(method).toMatchObject({
      kind: UNITY_TEST_KIND,
      isTest: true,
      params: { mode: "editMode", filter: "Game.Tests.PlayerTests.PlayerMoves" },
    });
    const suite = targetConfig(targets[0]!, "Assets/Tests/PlayerTests.cs", configs, source)!;
    expect(suite.params?.filter).toBe("Game.Tests.PlayerTests");
    expect(getAction("unity.runEditModeTests")).toBeDefined();
  });

  it("reruns failed tests through a filtered Unity test configuration", async () => {
    const results = new TestResults();
    results.apply([
      { type: "result", path: ["Game.Tests.PlayerTests", "PlayerMoves"], status: "passed" },
      { type: "result", path: ["Game.Tests.PlayerTests", "PlayerDies"], status: "failed" },
    ]);
    const rerun = await rerunFailedConfig(unityTestConfig("editMode"), failedTestPaths(results));
    expect(rerun).toMatchObject({
      kind: UNITY_TEST_KIND,
      name: "Failed: Unity EditMode Tests",
      params: { mode: "editMode", filter: "Game.Tests.PlayerTests.PlayerDies" },
    });
  });
});
