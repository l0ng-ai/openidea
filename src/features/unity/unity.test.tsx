import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  IdeEvent,
  ProjectInfo,
  UnityEditorState,
  UnityPipelineState,
  UnityTestCase,
  UnityTestMode,
  UnityTestRun,
} from "@/platform/ipc";

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, Set<(e: never) => void>>(),
  editorState: vi.fn(),
  command: vi.fn(),
  pipelineState: vi.fn(),
  recompile: vi.fn(),
  cancel: vi.fn(),
  runTests: vi.fn(),
  prompt: vi.fn(),
  addPackage: vi.fn(),
  saveAll: vi.fn(() => Promise.resolve()),
  notify: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      unityEditorState: mocks.editorState,
      unityEditorCommand: mocks.command,
      unityPipelineState: mocks.pipelineState,
      unityRecompileScripts: mocks.recompile,
      cancelRequest: mocks.cancel,
      unityRunTests: mocks.runTests,
      unityAddPackage: mocks.addPackage,
    },
    onIdeEvent: (type: string, listener: (e: never) => void) => {
      const set = mocks.listeners.get(type) ?? new Set();
      mocks.listeners.set(type, set.add(listener));
      return () => set.delete(listener);
    },
  };
});
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ saveAll: mocks.saveAll }),
  notifications: () => ({ notify: mocks.notify }),
}));
vi.mock("@/workbench/inputDialogs", () => ({ promptInput: mocks.prompt }));

import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { deferred } from "@/test/deferred";
import { registerPendingEdits } from "@/editor/api";
import { setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { useContributions, useStatusInfo } from "@/workbench/contributions";
import { cancelTask, useTasks } from "@/workbench/tasks";
import { activate } from "./index";
import { UnityTitleItem } from "./UnityTitleItem";
import { UnityTestsView } from "./UnityTestsView";
import { useUnityTests } from "./tests";

const ok = (data: unknown) => Promise.resolve({ status: "ok", data });
const connected = (over: Partial<Extract<UnityEditorState, { kind: "connected" }>> = {}): UnityEditorState => ({
  kind: "connected",
  playing: false,
  paused: false,
  compiling: false,
  compileErrors: false,
  ...over,
});
const emit = (event: IdeEvent) =>
  act(() => mocks.listeners.get(event.type)?.forEach((listener) => listener(event as never)));
const state = (value: UnityEditorState) => emit({ type: "unityEditor", state: value } as IdeEvent);
const pipelineState = (value: UnityPipelineState) => emit({ type: "unityPipeline", state: value } as IdeEvent);
const pipelineConnected = (
  over: Partial<Extract<UnityPipelineState, { kind: "connected" }>> = {},
): UnityPipelineState => ({
  kind: "connected",
  playMode: "stopped",
  compiling: false,
  domainReload: false,
  ...over,
});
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
const open = (root: string | null, unity = true, trusted = true) =>
  act(() =>
    useProject.setState({
      project: root
        ? ({
            root,
            name: root,
            trusted,
            unity: unity ? { editorVersion: null, solutions: [], projects: [], package: "installed" } : null,
          } as unknown as ProjectInfo)
        : null,
    }),
  );
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const off = (b: HTMLElement) => b.getAttribute("aria-disabled") === "true";
const why = (b: HTMLElement) => b.getAttribute("aria-description");
const play = () => button("Play or Stop in Unity");
const pause = () => button("Pause or Resume in Unity");
const step = () => button("Step One Frame in Unity");

let dispose: () => void;
beforeEach(() => {
  mocks.editorState.mockImplementation(() => ok({ kind: "notRunning" }));
  mocks.command.mockImplementation(() => ok(null));
  mocks.pipelineState.mockImplementation(() => ok({ kind: "notConnected" }));
  mocks.recompile.mockImplementation(() => ok({ kind: "completed" }));
  mocks.runTests.mockImplementation((mode: UnityTestMode, filter: string | null) => ok(testRun(mode, filter)));
  dispose = activate();
});
afterEach(() => {
  cleanup();
  dispose();
  open(null);
  vi.clearAllMocks();
});

describe("Unity controls", () => {
  it("exist only while a Unity project is open", () => {
    const shown = () => useContributions.getState().titleItems.has("unity.controls");
    open("/App", false);
    expect(shown()).toBe(false);
    expect(mocks.editorState).not.toHaveBeenCalled();

    open("/Game");
    expect(shown()).toBe(true);
    open("/Game2");
    expect(mocks.editorState).toHaveBeenCalledTimes(2);

    open("/App", false);
    expect(shown()).toBe(false);
    expect([...mocks.listeners.values()].every((set) => set.size === 0)).toBe(true);
    expect(isActionEnabled(getAction("unity.refresh")!)).toBe(false);
  });

  it("registers the project model tool window and action only for Unity projects", () => {
    expect(useContributions.getState().toolWindows.has("unityProject")).toBe(false);
    open("/App", false);
    expect(isActionEnabled(getAction("unity.showProjectModel")!)).toBe(false);
    open("/Game");
    expect(isActionEnabled(getAction("unity.showProjectModel")!)).toBe(true);
    expect(useContributions.getState().toolWindows.get("unityProject")?.anchor).toBe("right");
    open("/Plain", false);
    expect(useContributions.getState().toolWindows.has("unityProject")).toBe(false);
  });

  it("are off without a connection and say why", async () => {
    open("/Game");
    render(<UnityTitleItem />);
    for (const b of [play(), pause(), step()]) {
      expect(off(b)).toBe(true);
      expect(why(b)).toContain("Open this project in the Unity Editor");
    }
    fireEvent.click(play());
    expect(useStatusInfo.getState().text).toContain("Open this project in the Unity Editor");
    expect(await executeAction("unity.play")).toBe(false);

    state({ kind: "notConnected" });
    expect(why(play())).toContain("Install version 1.1.0 or later");
    state({ kind: "reconnecting" });
    expect(why(play())).toContain("busy or reloading scripts");
    expect(button("Not Connected to Unity Editor").disabled).toBe(false);
    expect(mocks.command).not.toHaveBeenCalled();
  });

  it("follow Play mode, also when it is changed in Unity", async () => {
    open("/Game");
    render(<UnityTitleItem />);
    state(connected());
    expect(button("Connected to Unity Editor")).toBeTruthy();
    expect(off(play())).toBe(false);
    expect(play().getAttribute("aria-pressed")).toBe("false");
    expect(off(step())).toBe(true);

    fireEvent.click(play());
    await waitFor(() => expect(mocks.command).toHaveBeenLastCalledWith("play"));
    state(connected({ playing: true }));
    expect(play().getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(step());
    await waitFor(() => expect(mocks.command).toHaveBeenLastCalledWith("step"));
    fireEvent.click(pause());
    await waitFor(() => expect(mocks.command).toHaveBeenLastCalledWith("pause"));
    state(connected({ playing: true, paused: true }));
    expect(pause().getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(pause());
    await waitFor(() => expect(mocks.command).toHaveBeenLastCalledWith("unpause"));
    fireEvent.click(play());
    await waitFor(() => expect(mocks.command).toHaveBeenLastCalledWith("stop"));
  });

  it("shows play mode, compiling and domain reload from the pipeline service", () => {
    open("/Game");
    render(<UnityTitleItem />);
    const statusButton = () => button(/Connected to Unity Editor/);
    const tooltip = () => statusButton().getAttribute("data-tooltip") ?? "";
    pipelineState(pipelineConnected({ playMode: "playing" }));
    expect(tooltip()).toContain("Playing");
    pipelineState(pipelineConnected({ playMode: "paused", compiling: true }));
    expect(tooltip()).toContain("Paused");
    expect(tooltip()).toContain("Compiling scripts…");
    pipelineState(pipelineConnected({ compiling: false, domainReload: true }));
    expect(tooltip()).toContain("Reloading scripts…");
    pipelineState({ kind: "reconnecting" });
    expect(tooltip()).toContain("Reconnecting to Unity…");
    pipelineState(pipelineConnected());
    expect(tooltip()).toContain("Edit mode");
  });

  it("contributes live status only for Unity projects and stays quiet offline", () => {
    const item = () => useContributions.getState().statusItems.get("unity.pipeline");
    expect(item()).toBeUndefined();
    open("/Game");
    const Status = item()!.component;
    const view = render(<Status />);
    expect(view.container.textContent).toBe("");
    pipelineState(pipelineConnected({ playMode: "playing" }));
    expect(view.container.textContent).toBe("Playing");
    pipelineState(pipelineConnected({ compiling: true }));
    expect(view.container.textContent).toBe("Compiling scripts…");
    pipelineState({ kind: "notConnected" });
    expect(view.container.textContent).toBe("");
    expect(mocks.notify).not.toHaveBeenCalled();
    open(null);
    expect(item()).toBeUndefined();
  });

  it("cancels a recompile from Background Tasks and ignores late failures", async () => {
    open("/Game");
    pipelineState(pipelineConnected());
    const result = deferred<unknown>();
    mocks.recompile.mockReturnValueOnce(result.promise);
    const running = executeAction("unity.recompile");
    await waitFor(() => expect(mocks.recompile).toHaveBeenCalledTimes(1));
    expect(isActionEnabled(getAction("unity.recompile")!)).toBe(false);
    const request = mocks.recompile.mock.calls[0]![0];
    cancelTask(`unity.recompile.${request}`);
    expect(mocks.cancel).toHaveBeenCalledWith(request);
    result.resolve(await ok({ kind: "failed", errors: 1 }));
    await running;
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(useTasks.getState().tasks).toHaveLength(0);
    expect(isActionEnabled(getAction("unity.recompile")!)).toBe(true);
  });

  it("recompile scripts saves all files and reports compiler errors", async () => {
    open("/Game");
    expect(isActionEnabled(getAction("unity.recompile")!)).toBe(false);
    pipelineState(pipelineConnected());
    expect(isActionEnabled(getAction("unity.recompile")!)).toBe(true);
    const order: string[] = [];
    mocks.saveAll.mockImplementation(async () => void order.push("save"));
    mocks.recompile.mockImplementation(() => {
      order.push("recompile");
      return Promise.resolve({ status: "ok", data: { kind: "failed", errors: 2 } });
    });
    await executeAction("unity.recompile");
    expect(order).toEqual(["save", "recompile"]);
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "unity.recompile",
        level: "warning",
        title: "Unity scripts failed to compile",
      }),
    );
  });

  it("do not send a pending recompile to another project after saving", async () => {
    open("/Game");
    pipelineState(pipelineConnected());
    mocks.saveAll.mockImplementationOnce(async () => {
      open("/AnotherGame");
      pipelineState(pipelineConnected());
    });
    await executeAction("unity.recompile");
    expect(mocks.recompile).not.toHaveBeenCalled();
  });

  it("do not enter Play mode with compile errors, but leave it", () => {
    open("/Game");
    render(<UnityTitleItem />);
    state(connected({ compileErrors: true }));
    expect(off(play())).toBe(true);
    expect(why(play())).toContain("Fix the compile errors");
    expect(off(pause())).toBe(false);
    state(connected({ compileErrors: true, playing: true }));
    expect(off(play())).toBe(false);
  });

  it("save all files before a refresh and report a command Unity missed", async () => {
    open("/Game");
    state(connected());
    const order: string[] = [];
    mocks.saveAll.mockImplementation(async () => void order.push("save"));
    mocks.command.mockImplementation((command: string) => {
      order.push(command);
      return Promise.resolve({
        status: "error",
        error: { kind: "unavailable", message: "The Unity Editor did not answer" },
      });
    });
    await executeAction("unity.refresh");
    expect(order).toEqual(["save", "refresh"]);
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ body: "The Unity Editor did not answer" }));
  });

  it("do not send a pending refresh to another project after saving", async () => {
    open("/Game");
    state(connected());
    mocks.saveAll.mockImplementationOnce(async () => {
      open("/AnotherGame");
      state(connected());
    });
    await executeAction("unity.refresh");
    expect(mocks.command).not.toHaveBeenCalled();
  });

  it("ignore late editor events after the project loses trust", () => {
    open("/Game");
    render(<UnityTitleItem />);
    state(connected());
    emit({ type: "projectTrustChanged", root: "/Other", trusted: false } as IdeEvent);
    expect(off(play())).toBe(false);
    emit({ type: "projectTrustChanged", root: "/Game", trusted: false } as IdeEvent);
    state(connected());
    expect(off(play())).toBe(true);
    expect(why(play())).toContain("Restricted Mode");
    expect(mocks.editorState).toHaveBeenCalledTimes(1);
  });

  it("read the state again when the project becomes trusted", async () => {
    open("/Game", true, false);
    expect(mocks.editorState).not.toHaveBeenCalled();
    render(<UnityTitleItem />);
    expect(off(play())).toBe(true);
    mocks.editorState.mockImplementation(() => ok(connected()));
    emit({ type: "projectTrustChanged", root: "/Game", trusted: true } as IdeEvent);
    await waitFor(() => expect(off(play())).toBe(false));
  });

  it.each(["missing", "outdated"] as const)(
    "warns about a dirty manifest and keeps the %s package action available",
    async (state) => {
      open("/Game");
      const project = useProject.getState().project!;
      useProject.setState({ project: { ...project, unity: { ...project.unity!, package: state } } });
      mocks.addPackage.mockResolvedValueOnce({
        status: "error",
        error: { message: "Save Packages/manifest.json first, then try again." },
      });
      await setLocale("zh");
      const pending = deferred<void>();
      const unregister = registerPendingEdits(() => pending.promise);
      try {
        const request = executeAction("unity.addPackage");
        expect(mocks.addPackage).not.toHaveBeenCalled();
        pending.resolve();
        await request;
        expect(isActionEnabled(getAction("unity.addPackage")!)).toBe(true);
        expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            level: "warning",
            userInitiated: true,
            body: "请先保存 Packages/manifest.json，然后重试。",
          }),
        );
      } finally {
        unregister();
        await setLocale("en");
      }
    },
  );

  it("offer the package until the project has it, and say what is left to do", async () => {
    const offer = (state: string | null, trusted = true) => {
      open("/Game", true, trusted);
      act(() => {
        const project = useProject.getState().project!;
        useProject.setState({ project: { ...project, unity: { ...project.unity!, package: state as never } } });
      });
      return isActionEnabled(getAction("unity.addPackage")!);
    };
    expect(offer("installed")).toBe(false);
    expect(offer("missing", false)).toBe(false);
    expect(offer("unreadable")).toBe(true);
    mocks.addPackage.mockImplementation(() =>
      Promise.resolve({ status: "error", error: { message: "The project has no Packages/manifest.json" } }),
    );
    await executeAction("unity.addPackage");
    expect(mocks.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ level: "warning", body: "The project has no Packages/manifest.json" }),
    );
    mocks.addPackage.mockImplementationOnce(() => ok("missing"));
    expect(offer("missing")).toBe(true);
    await executeAction("unity.addPackage");
    expect(mocks.notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: "OpenIDEA package added" }));
    mocks.addPackage.mockImplementationOnce(() => ok("outdated"));
    // The version on disk may have changed since the last metadata refresh.
    await executeAction("unity.addPackage");
    expect(mocks.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "OpenIDEA package updated", userInitiated: true }),
    );
    expect(offer("outdated")).toBe(true);
    mocks.notify.mockClear();
    mocks.addPackage.mockImplementationOnce(() => ok("installed"));
    await executeAction("unity.addPackage");
    expect(mocks.notify).not.toHaveBeenCalled();
    open(null);
    expect(isActionEnabled(getAction("unity.addPackage")!)).toBe(false);
  });

  it("run Unity EditMode and PlayMode tests with an optional filter", async () => {
    open("/Game");
    expect(isActionEnabled(getAction("unity.runEditModeTests")!)).toBe(false);
    expect(isActionEnabled(getAction("unity.runPlayModeTests")!)).toBe(false);
    pipelineState(pipelineConnected());
    expect(isActionEnabled(getAction("unity.runEditModeTests")!)).toBe(true);
    expect(isActionEnabled(getAction("unity.runPlayModeTests")!)).toBe(true);

    mocks.prompt.mockResolvedValue("PlayerMoves");
    await executeAction("unity.filterTests");
    expect(mocks.prompt).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Filter Unity Tests", label: "Test name:", initial: "" }),
    );
    expect(useUnityTests.getState().filter).toBe("PlayerMoves");

    const pendingRun = deferred<{ status: "ok"; data: UnityTestRun }>();
    mocks.runTests.mockImplementationOnce(() => pendingRun.promise);
    const request = executeAction("unity.runEditModeTests");
    await waitFor(() => expect(mocks.runTests).toHaveBeenLastCalledWith("editMode", "PlayerMoves"));
    expect(useUnityTests.getState().run).toMatchObject({
      mode: "editMode",
      filter: "PlayerMoves",
      status: "running",
    });
    pendingRun.resolve({ status: "ok", data: testRun("editMode", "PlayerMoves") });
    await request;
    expect(useUnityTests.getState().run?.status).toBe("completed");
    expect(useUnityTests.getState().results.counts()).toMatchObject({ passed: 1, failed: 1 });

    await executeAction("unity.runPlayModeTests");
    expect(mocks.runTests).toHaveBeenLastCalledWith("playMode", "PlayerMoves");
    await executeAction("unity.clearTestFilter");
    expect(useUnityTests.getState().filter).toBe("");
    await executeAction("unity.runEditModeTests");
    expect(mocks.runTests).toHaveBeenLastCalledWith("editMode", null);
  });

  it("show Unity test progress and results and report a disconnect", async () => {
    open("/Game");
    pipelineState(pipelineConnected());
    render(<UnityTestsView />);
    expect(screen.getByText("Run EditMode or PlayMode tests from the Unity Editor")).toBeTruthy();

    pipelineState(pipelineConnected());
    emit({
      type: "unityTests",
      run: testRun("editMode", null, {
        status: "running",
        summary: { total: 0, passed: 0, failed: 0, skipped: 0, inconclusive: 0 },
        results: [],
        durationMs: 0,
      }),
    } as IdeEvent);
    expect(screen.getByText("Running EditMode tests…")).toBeTruthy();
    expect(screen.getByText("Waiting for test results…")).toBeTruthy();

    emit({ type: "unityTests", run: testRun("editMode", null) } as IdeEvent);
    expect(screen.getByText("PlayerMoves")).toBeTruthy();
    fireEvent.mouseDown(screen.getByText("PlayerDies"));
    fireEvent.click(screen.getByText("PlayerDies"));
    const output = screen.getByLabelText("Test output");
    expect(output.textContent).toContain("Expected true");
    expect(output.textContent).toContain("Game.Tests.PlayerTests.PlayerDies () (at Assets/Tests/PlayerTests.cs:42)");

    mocks.runTests.mockResolvedValueOnce({
      status: "error",
      error: { kind: "unavailable", message: "The Unity Editor disconnected before the tests finished" },
    });
    await executeAction("unity.runPlayModeTests");
    expect(useUnityTests.getState().run?.status).toBe("failed");
    expect(await screen.findAllByText("The Unity Editor disconnected before the tests finished")).not.toHaveLength(0);
  });
});
