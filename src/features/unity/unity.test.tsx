import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  IdeEvent,
  ProjectInfo,
  UnityEditorState,
  UnityPipelineState,
  UnityScreenshot,
  UnityScreenshotView,
} from "@/platform/ipc";

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, Set<(e: never) => void>>(),
  editorState: vi.fn(),
  command: vi.fn(),
  pipelineState: vi.fn(),
  recompile: vi.fn(),
  cancel: vi.fn(() => Promise.resolve()),
  captureScreenshot: vi.fn(),
  fsReadImage: vi.fn(),
  chooseSavePath: vi.fn(),
  writeDesktopBase64: vi.fn(),
  addPackage: vi.fn(),
  saveAll: vi.fn(() => Promise.resolve()),
  openFile: vi.fn(() => Promise.resolve()),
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
      unityCaptureScreenshot: mocks.captureScreenshot,
      fsReadImage: mocks.fsReadImage,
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
  editorService: () => ({ saveAll: mocks.saveAll, openFile: mocks.openFile }),
  notifications: () => ({ notify: mocks.notify }),
}));
vi.mock("@/platform/choosePath", () => ({
  choosePath: vi.fn(),
  choosePaths: vi.fn(),
  chooseSavePath: mocks.chooseSavePath,
}));
vi.mock("@/platform/desktopFiles", () => ({
  writeDesktopBase64: mocks.writeDesktopBase64,
  writeDesktopText: vi.fn(),
  readDesktopText: vi.fn(),
}));

import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { deferred } from "@/test/deferred";
import { registerPendingEdits } from "@/editor/api";
import { setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { useContributions, useStatusInfo } from "@/workbench/contributions";
import { cancelTask, useTasks } from "@/workbench/tasks";
import { activate } from "./index";
import { UnityTitleItem } from "./UnityTitleItem";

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
const screenshot = (
  view: UnityScreenshotView,
  path = `/tmp/openidea-1000/unity-screenshots/unity-${view}.png`,
): UnityScreenshot => ({ view, path, width: 1280, height: 720 });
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
  mocks.captureScreenshot.mockImplementation((view: UnityScreenshotView) => ok(screenshot(view)));
  mocks.fsReadImage.mockImplementation(() => ok("data:image/png;base64,UE5H"));
  mocks.chooseSavePath.mockResolvedValue(null);
  mocks.writeDesktopBase64.mockResolvedValue(undefined);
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
  it("capture the Unity Game and Scene views and open the image in an editor tab", async () => {
    open("/Game");
    expect(isActionEnabled(getAction("unity.captureGameView")!)).toBe(false);
    expect(isActionEnabled(getAction("unity.captureSceneView")!)).toBe(false);
    pipelineState(pipelineConnected());
    expect(isActionEnabled(getAction("unity.captureGameView")!)).toBe(true);
    expect(isActionEnabled(getAction("unity.captureSceneView")!)).toBe(true);

    await executeAction("unity.captureGameView");
    expect(mocks.captureScreenshot).toHaveBeenLastCalledWith("game", expect.any(Number));
    expect(mocks.openFile).toHaveBeenLastCalledWith("/tmp/openidea-1000/unity-screenshots/unity-game.png", {
      focus: true,
    });
    expect(mocks.chooseSavePath).not.toHaveBeenCalled();
    expect(mocks.writeDesktopBase64).not.toHaveBeenCalled();

    await executeAction("unity.captureSceneView");
    expect(mocks.captureScreenshot).toHaveBeenLastCalledWith("scene", expect.any(Number));
    expect(mocks.openFile).toHaveBeenLastCalledWith("/tmp/openidea-1000/unity-screenshots/unity-scene.png", {
      focus: true,
    });

    const pending = deferred<{ status: "ok"; data: UnityScreenshot }>();
    mocks.captureScreenshot.mockImplementationOnce(() => pending.promise);
    const request = executeAction("unity.captureGameView");
    await waitFor(() => expect(mocks.captureScreenshot).toHaveBeenCalledTimes(3));
    const requestId = mocks.captureScreenshot.mock.calls[2]![1];
    open("/AnotherGame");
    pipelineState(pipelineConnected());
    expect(mocks.cancel).toHaveBeenCalledWith(requestId);
    pending.resolve({ status: "ok", data: screenshot("game") });
    await request;
    expect(mocks.openFile).toHaveBeenCalledTimes(2);
  });

  it("report Unity screenshot capture and open errors clearly", async () => {
    open("/Game");
    pipelineState(pipelineConnected());
    mocks.captureScreenshot.mockResolvedValueOnce({
      status: "error",
      error: { kind: "unavailable", message: "No Unity Editor Pipeline service has this project open" },
    });
    await executeAction("unity.captureGameView");
    expect(mocks.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        group: "unity",
        level: "warning",
        userInitiated: true,
        title: "Unity did not capture a screenshot",
        body: "No Unity Editor Pipeline service has this project open",
      }),
    );
    expect(mocks.openFile).not.toHaveBeenCalled();

    mocks.openFile.mockRejectedValueOnce(new Error("Unsupported image"));
    await executeAction("unity.captureSceneView");
    expect(mocks.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        group: "unity",
        level: "warning",
        userInitiated: true,
        title: "Could not open the Unity screenshot",
        body: "Unsupported image",
      }),
    );
  });

  it("save the captured Unity screenshot only to a path the user explicitly chooses", async () => {
    open("/Game");
    pipelineState(pipelineConnected());
    expect(isActionEnabled(getAction("unity.saveScreenshot")!)).toBe(false);

    await executeAction("unity.captureGameView");
    expect(isActionEnabled(getAction("unity.saveScreenshot")!)).toBe(true);
    expect(mocks.chooseSavePath).not.toHaveBeenCalled();
    expect(mocks.writeDesktopBase64).not.toHaveBeenCalled();

    mocks.chooseSavePath.mockResolvedValueOnce("/Game/Assets/unity-game.png");
    await executeAction("unity.saveScreenshot");
    expect(mocks.chooseSavePath).toHaveBeenCalledWith({
      title: "Save Unity Screenshot",
      defaultPath: "unity-game.png",
      filters: [{ name: "PNG", extensions: ["png"] }],
    });
    expect(mocks.fsReadImage).toHaveBeenCalledWith("/tmp/openidea-1000/unity-screenshots/unity-game.png");
    expect(mocks.writeDesktopBase64).toHaveBeenCalledWith("/Game/Assets/unity-game.png", "UE5H");

    // Cancelling the save dialog leaves the project untouched.
    mocks.chooseSavePath.mockResolvedValueOnce(null);
    mocks.fsReadImage.mockClear();
    mocks.writeDesktopBase64.mockClear();
    await executeAction("unity.saveScreenshot");
    expect(mocks.fsReadImage).not.toHaveBeenCalled();
    expect(mocks.writeDesktopBase64).not.toHaveBeenCalled();
  });

  it("report Unity screenshot save errors clearly", async () => {
    open("/Game");
    pipelineState(pipelineConnected());
    await executeAction("unity.captureGameView");
    mocks.chooseSavePath.mockResolvedValueOnce("/Game/unity-game.png");
    mocks.fsReadImage.mockResolvedValueOnce({
      status: "error",
      error: { kind: "notFound", message: "The screenshot is gone" },
    });
    await executeAction("unity.saveScreenshot");
    expect(mocks.writeDesktopBase64).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        group: "unity",
        level: "warning",
        userInitiated: true,
        title: "Could not save the Unity screenshot",
        body: "The screenshot is gone",
      }),
    );
  });

  it("ignores screenshot open errors after switching projects", async () => {
    open("/Game");
    pipelineState(pipelineConnected());
    const pending = deferred<void>();
    mocks.openFile.mockImplementationOnce(() => pending.promise);
    const request = executeAction("unity.captureSceneView");
    await waitFor(() => expect(mocks.openFile).toHaveBeenCalledTimes(1));
    open("/AnotherGame");
    pipelineState(pipelineConnected());
    pending.reject(new Error("Unsupported image"));
    await request;
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("cancels an in-flight capture and ignores its stale result when a newer capture starts", async () => {
    open("/Game");
    pipelineState(pipelineConnected());
    const first = deferred<{ status: "ok"; data: UnityScreenshot }>();
    mocks.captureScreenshot.mockImplementationOnce(() => first.promise);
    const firstRun = executeAction("unity.captureGameView");
    await waitFor(() => expect(mocks.captureScreenshot).toHaveBeenCalledTimes(1));
    const firstRequestId = mocks.captureScreenshot.mock.calls[0]![1];

    await executeAction("unity.captureSceneView");
    expect(mocks.cancel).toHaveBeenCalledWith(firstRequestId);
    expect(mocks.openFile).toHaveBeenCalledTimes(1);
    expect(mocks.openFile).toHaveBeenLastCalledWith("/tmp/openidea-1000/unity-screenshots/unity-scene.png", {
      focus: true,
    });

    first.resolve({ status: "ok", data: screenshot("game") });
    await firstRun;
    expect(mocks.openFile).toHaveBeenCalledTimes(1);
  });
});
