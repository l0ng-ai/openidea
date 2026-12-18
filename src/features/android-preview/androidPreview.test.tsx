import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _emitEditorEvent } from "@/editor/api";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import type {
  AndroidPreviewRenderResult,
  AndroidPreviewStatus,
  ProjectInfo,
  RemoteSession,
  Settings,
} from "@/platform/ipc";
import { isAndroidLayoutXmlPath, isAndroidResourceRelatedPath } from "./paths";
import { AndroidPreviewPane, SAVE_DEBOUNCE_MS } from "./AndroidPreviewPane";
import { AndroidPreviewLayoutActions } from "./LayoutActions";
import { modeOf, setAndroidPreviewMode, useAndroidPreviewModes } from "./modes";

const mocks = vi.hoisted(() => ({
  status: null as AndroidPreviewStatus | null,
  renderQueue: [] as Array<() => Promise<AndroidPreviewRenderResult>>,
  renderCalls: [] as Array<{ request: number; req: unknown }>,
  readImageCalls: [] as string[],
  cancelCalls: [] as number[],
  installEngineCalls: [] as Array<{ reinstall: boolean; request: number }>,
  downloadJdkCalls: [] as number[],
  ideListeners: new Map<string, Set<(e: unknown) => void>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class MockChannel<T> {
    onmessage: (msg: T) => void = () => {};
  },
}));

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    onIdeEvent: (type: string, listener: (e: unknown) => void) => {
      let set = mocks.ideListeners.get(type);
      if (!set) {
        set = new Set();
        mocks.ideListeners.set(type, set);
      }
      set.add(listener);
      return () => set?.delete(listener);
    },
    commands: {
      ...actual.commands,
      androidPreviewStatus: vi.fn(async () => ({ status: "ok", data: mocks.status })),
      androidPreviewRender: vi.fn(async (request: number, req: unknown) => {
        mocks.renderCalls.push({ request, req });
        const next = mocks.renderQueue.shift();
        const data = next
          ? await next()
          : {
              pngPath: "/data/android-preview/cache/abc.png",
              version: `v-${mocks.renderCalls.length}`,
              width: 1080,
              height: 2400,
              diagnostics: [],
              cached: false,
              resolvedTheme: "@android:style/Theme.Material.Light",
              modulePath: ":app",
              variant: "freeDebug",
            };
        return { status: "ok", data };
      }),
      androidPreviewInstallEngine: vi.fn(async (reinstall: boolean, request: number) => {
        mocks.installEngineCalls.push({ reinstall, request });
        return new Promise(() => {});
      }),
      androidPreviewDownloadJdk: vi.fn(async (request: number) => {
        mocks.downloadJdkCalls.push(request);
        return new Promise(() => {});
      }),
      fsReadImage: vi.fn(async (path: string) => {
        mocks.readImageCalls.push(path);
        return { status: "ok", data: `data:image/png;base64,FRAME_${mocks.readImageCalls.length}` };
      }),
      cancelRequest: vi.fn(async (request: number) => {
        mocks.cancelCalls.push(request);
        return { status: "ok", data: null };
      }),
    },
  };
});

function baseStatus(overrides: Partial<AndroidPreviewStatus> = {}): AndroidPreviewStatus {
  return {
    engineInstalled: true,
    engineVersion: "17.1.1-32.5.3",
    engineDir: "/data/android-preview/engine/17.1.1-32.5.3",
    estimatedDownloadBytes: 188 * 1024 * 1024,
    jdkReady: true,
    jdkHome: "/jdks/temurin-21",
    jdkMajor: 21,
    jdkArch: "x64",
    jdkError: null,
    minJava: 21,
    requiredArch: "x64",
    windowsArm64: false,
    cacheFiles: 0,
    cacheBytes: 0,
    workerRunning: false,
    trusted: true,
    defaultTheme: "@android:style/Theme.Material.Light",
    resDirs: ["/p/app/src/main/res"],
    modulePath: ":app",
    variant: "freeDebug",
    ...overrides,
  };
}

beforeEach(() => {
  mocks.status = baseStatus();
  mocks.renderQueue = [];
  mocks.renderCalls = [];
  mocks.readImageCalls = [];
  mocks.cancelCalls = [];
  mocks.installEngineCalls = [];
  mocks.downloadJdkCalls = [];
  mocks.ideListeners.clear();
  useRemote.setState({ session: null, lost: null, takenOver: false, reconnecting: false });
  useProject.setState({
    project: { root: "/p" } as ProjectInfo,
    settings: {
      languages: { android: { sdk: "", buildVariants: {}, previewDevice: "", previewTheme: "" } },
    } as Settings,
  });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.clearAllMocks();
});

describe("Android layout XML path matchers", () => {
  it("matches res/layout*/*.xml on both POSIX and Windows separators without disk I/O", () => {
    expect(isAndroidLayoutXmlPath("/proj/app/src/main/res/layout/activity_main.xml")).toBe(true);
    expect(isAndroidLayoutXmlPath("D:\\proj\\app\\src\\main\\res\\layout-land\\activity_main.xml")).toBe(true);
    expect(isAndroidLayoutXmlPath("res/layout-sw600dp/fragment_home.xml")).toBe(true);

    expect(isAndroidLayoutXmlPath("/proj/app/src/main/res/values/strings.xml")).toBe(false);
    expect(isAndroidLayoutXmlPath("/proj/app/src/main/res/drawable/badge.xml")).toBe(false);
    expect(isAndroidLayoutXmlPath("/proj/app/src/main/AndroidManifest.xml")).toBe(false);
    expect(isAndroidLayoutXmlPath("/proj/app/src/main/res/layout/sub/nested.xml")).toBe(false);
    expect(isAndroidLayoutXmlPath("/proj/app/src/main/res/layout/readme.txt")).toBe(false);
  });

  it("matches sibling resource files and AndroidManifest.xml for save refresh", () => {
    expect(isAndroidResourceRelatedPath("/proj/app/src/main/res/values/strings.xml")).toBe(true);
    expect(isAndroidResourceRelatedPath("D:\\proj\\app\\src\\main\\AndroidManifest.xml")).toBe(true);
    expect(isAndroidResourceRelatedPath("/proj/app/src/main/kotlin/MainActivity.kt")).toBe(false);
  });
});

describe("AndroidPreviewLayoutActions", () => {
  it("reflects Editor Only / Editor and Preview / Preview Only modes per tab", () => {
    setAndroidPreviewMode("tab-1", "split");
    render(<AndroidPreviewLayoutActions path="/p/app/src/main/res/layout/activity_main.xml" tabId="tab-1" />);
    expect(modeOf(useAndroidPreviewModes.getState(), "tab-1")).toBe("split");
    expect(screen.getByRole("button", { name: "Editor and Preview" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Editor Only" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "Preview Only" })).toHaveAttribute("aria-pressed", "false");
  });
});

describe("AndroidPreviewPane state machine and rendering", () => {
  const layoutPath = "/p/app/src/main/res/layout/activity_main.xml";

  it("shows local-only notice in Remote Development without invoking backend", () => {
    useRemote.setState({ session: { target: "devbox" } as unknown as RemoteSession });
    render(<AndroidPreviewPane path={layoutPath} tabId="t1" active />);
    expect(screen.getByText("Android layout preview is only available locally")).toBeInTheDocument();
    expect(mocks.renderCalls).toHaveLength(0);
  });

  it("prompts for JDK 21+ when missing and explains x64 Prism requirement on Windows ARM64", async () => {
    mocks.status = baseStatus({ jdkReady: false, jdkMajor: null, windowsArm64: false });
    render(<AndroidPreviewPane path={layoutPath} tabId="t1" active />);
    expect(await screen.findByText("JDK 21 or newer is required")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download JDK 21" })).toBeInTheDocument();

    cleanup();
    mocks.status = baseStatus({ jdkReady: false, jdkMajor: null, windowsArm64: true });
    render(<AndroidPreviewPane path={layoutPath} tabId="t2" active />);
    expect(await screen.findByText("x64 JDK 21 or newer is required")).toBeInTheDocument();
    expect(screen.getByText(/Prism emulation/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download x64 JDK 21" })).toBeInTheDocument();
  });

  it("shows engine download card with progress bar and cancel when engine is not installed", async () => {
    mocks.status = baseStatus({ engineInstalled: false });
    render(<AndroidPreviewPane path={layoutPath} tabId="t1" active />);
    const btn = await screen.findByRole("button", { name: "Download Preview Engine" });
    fireEvent.click(btn);
    expect(await screen.findByRole("progressbar", { name: "Downloading Android preview engine" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.cancelCalls).toContain(mocks.installEngineCalls[0]!.request);
  });

  it("keeps previous frame with Rendering badge during debounced save refresh and reloads image by version", async () => {
    let resolveSecond!: (res: AndroidPreviewRenderResult) => void;
    const secondRender = new Promise<AndroidPreviewRenderResult>((resolve) => {
      resolveSecond = resolve;
    });
    mocks.renderQueue.push(
      async () => ({
        pngPath: "/data/cache/same.png",
        version: "ver-1",
        width: 1080,
        height: 2400,
        diagnostics: [],
        cached: false,
        resolvedTheme: "@android:style/Theme.Material.Light",
        modulePath: ":app",
        variant: "freeDebug",
      }),
      () => secondRender,
    );

    render(<AndroidPreviewPane path={layoutPath} tabId="t1" active />);
    const img = await screen.findByRole("img", { name: "Android layout preview" });
    expect(img).toHaveAttribute("src", "data:image/png;base64,FRAME_1");
    expect(img).toHaveAttribute("data-preview-version", "ver-1");
    expect(mocks.readImageCalls).toHaveLength(1);

    // Emit two rapid saves: debounced into a single re-render after SAVE_DEBOUNCE_MS.
    vi.useFakeTimers();
    act(() => {
      _emitEditorEvent({ type: "docSaved", doc: 1, path: layoutPath });
      _emitEditorEvent({ type: "docSaved", doc: 2, path: "/p/app/src/main/res/values/strings.xml" });
    });
    expect(mocks.renderCalls).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS + 20);
    });
    vi.useRealTimers();

    expect(mocks.renderCalls).toHaveLength(2);
    // Previous frame remains visible alongside the Rendering… badge while the second render is in flight.
    expect(screen.getByRole("img", { name: "Android layout preview" })).toHaveAttribute(
      "src",
      "data:image/png;base64,FRAME_1",
    );
    expect(screen.getByText("Rendering…")).toBeInTheDocument();

    // Resolving with the same pngPath but a new version triggers fsReadImage again.
    await act(async () => {
      resolveSecond({
        pngPath: "/data/cache/same.png",
        version: "ver-2",
        width: 1080,
        height: 2400,
        diagnostics: [
          {
            level: "warn",
            code: "MISSING_CLASS",
            message: "Missing view class com.example.CustomBanner: ClassNotFoundException",
          },
        ],
        cached: false,
        resolvedTheme: "@android:style/Theme.Material.Light",
        modulePath: ":app",
        variant: "freeDebug",
      });
    });

    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Android layout preview" })).toHaveAttribute(
        "src",
        "data:image/png;base64,FRAME_2",
      ),
    );
    expect(mocks.readImageCalls).toHaveLength(2);
    expect(screen.getByText("MISSING_CLASS")).toBeInTheDocument();
    expect(screen.getByText("Unknown custom View rendered as placeholder")).toBeInTheDocument();
  });
});
