import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _addEditor, _emitEditorEvent, _removeEditor, type TextEditorHandle } from "@/editor/api";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import type {
  AndroidPreviewListResult,
  AndroidPreviewRenderResult,
  AndroidPreviewStatus,
  ComposePreviewItem,
  ProjectInfo,
  RemoteSession,
  Settings,
} from "@/platform/ipc";
import {
  hasComposePreviewInKotlin,
  hasImageVectorInKotlin,
  isAndroidDrawableXmlPath,
  isAndroidLayoutXmlPath,
  isAndroidMenuXmlPath,
  isAndroidPreviewCandidatePath,
  isAndroidPreviewXmlPath,
  isAndroidResourceRelatedPath,
  isKotlinSourcePath,
} from "./paths";
import {
  registerFileIconThumbnailProvider,
  useFileIconThumbnail,
  useTextEditorWrappers,
} from "@/workbench/contributions";
import { activate as activateAndroidPreview } from "./index";
import { AndroidPreviewPane, SAVE_DEBOUNCE_MS } from "./AndroidPreviewPane";
import { AnimationPanel } from "./AnimationPanel";
import { AndroidPreviewLayoutActions } from "./LayoutActions";
import { modeOf, setAndroidPreviewAvailable, setAndroidPreviewMode, useAndroidPreviewModes } from "./modes";

const mocks = vi.hoisted(() => ({
  status: null as AndroidPreviewStatus | null,
  listQueue: [] as Array<() => Promise<AndroidPreviewListResult>>,
  listCalls: [] as Array<{ request: number; req: unknown }>,
  renderQueue: [] as Array<() => Promise<AndroidPreviewRenderResult>>,
  renderCalls: [] as Array<{ request: number; req: Record<string, unknown> }>,
  sessionStartCalls: [] as Array<{ request: number; req: Record<string, unknown> }>,
  streamFramesCalls: [] as Array<{ request: number; sessionId: number }>,
  touchCalls: [] as Array<{ action: string; x: number; y: number }>,
  keyCalls: [] as string[],
  clockCalls: [] as Array<{ animation: string | null; timeMs: number }>,
  updateStateCalls: [] as Array<{ animation: string; fromState: string | null; toState: string | null }>,
  sessionStopCalls: 0,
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
      androidPreviewImageVectors: vi.fn(async () => ({ status: "ok", data: [] })),
      androidPreviewListPreviews: vi.fn(async (request: number, req: unknown) => {
        mocks.listCalls.push({ request, req });
        const next = mocks.listQueue.shift();
        const data = next
          ? await next()
          : {
              previews: sampleComposePreviews(),
              hasUiTooling: true,
              modulePath: ":app",
              variant: "debug",
              compiled: false,
            };
        return { status: "ok", data };
      }),
      androidPreviewRender: vi.fn(async (request: number, req: Record<string, unknown>) => {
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
              hasUiTooling: true,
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
      androidPreviewSessionStart: vi.fn(async (request: number, req: Record<string, unknown>) => {
        mocks.sessionStartCalls.push({ request, req });
        const animMode = Boolean(req.animationClock);
        return {
          status: "ok",
          data: {
            sessionId: mocks.sessionStartCalls.length,
            hasClock: animMode,
            maxDurationMs: animMode ? 128 : 0,
            framesRendered: 1,
            idleEntered: false,
            animations: animMode
              ? [
                  {
                    id: "anim_1",
                    label: "buttonColor",
                    type: "ANIMATE_X_AS_STATE",
                    states: ["Purple", "Orange"],
                  },
                ]
              : [],
            frameSeq: 1,
            rssMb: 640,
          },
        };
      }),
      androidPreviewStreamFrames: vi.fn(
        async (request: number, sessionId: number, onFrame: { onmessage: (frame: unknown) => void }) => {
          mocks.streamFramesCalls.push({ request, sessionId });
          onFrame.onmessage({
            seq: 1,
            width: 100,
            height: 200,
            mime: "image/png",
            dataBase64: "iVBORw0KGgo=",
          });
          return new Promise(() => {});
        },
      ),
      androidPreviewTouch: vi.fn(async (action: string, x: number, y: number) => {
        mocks.touchCalls.push({ action, x, y });
        return { status: "ok", data: null };
      }),
      androidPreviewKey: vi.fn(async (key: string) => {
        mocks.keyCalls.push(key);
        return { status: "ok", data: null };
      }),
      androidPreviewSetClockTime: vi.fn(async (animation: string | null, timeMs: number) => {
        mocks.clockCalls.push({ animation, timeMs });
        return {
          status: "ok",
          data: {
            sessionId: 1,
            hasClock: true,
            maxDurationMs: 128,
            framesRendered: 4,
            idleEntered: false,
            animations: [
              {
                id: "anim_1",
                label: "buttonColor",
                type: "ANIMATE_X_AS_STATE",
                states: ["Purple", "Orange"],
              },
            ],
            frameSeq: mocks.clockCalls.length + 1,
            rssMb: 640,
          },
        };
      }),
      androidPreviewUpdateAnimationStates: vi.fn(
        async (animation: string, fromState: string | null, toState: string | null) => {
          mocks.updateStateCalls.push({ animation, fromState, toState });
          return {
            status: "ok",
            data: {
              sessionId: 1,
              hasClock: true,
              maxDurationMs: 128,
              framesRendered: 5,
              idleEntered: false,
              animations: [
                {
                  id: "anim_1",
                  label: "buttonColor",
                  type: "ANIMATE_X_AS_STATE",
                  states: ["Orange", "Purple"],
                },
              ],
              frameSeq: 10,
              rssMb: 640,
            },
          };
        },
      ),
      androidPreviewSessionInfo: vi.fn(async () => ({
        status: "ok",
        data: {
          sessionId: 1,
          hasClock: true,
          maxDurationMs: 128,
          framesRendered: 2,
          idleEntered: false,
          animations: [],
          frameSeq: 2,
          rssMb: 640,
        },
      })),
      androidPreviewSessionStop: vi.fn(async () => {
        mocks.sessionStopCalls += 1;
        return { status: "ok", data: null };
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

function sampleComposePreviews(): ComposePreviewItem[] {
  return [
    {
      id: "com.example.compose.MainActivityKt#GreetingPreview#0",
      fqcn: "com.example.compose.MainActivityKt",
      method: "GreetingPreview",
      displayName: "GreetingPreview",
      name: "",
      group: "",
      apiLevel: -1,
      widthDp: null,
      heightDp: null,
      locale: "",
      fontScale: 1.0,
      showSystemUi: false,
      showBackground: true,
      backgroundColor: null,
      uiMode: 0,
      night: false,
      device: "",
      wallpaper: -1,
      previewWrapperProvider: null,
      parameterProvider: null,
      parameterLimit: null,
      parameterCount: 0,
      sourceFile: "MainActivity.kt",
      lineNumber: 87,
    },
    {
      id: "com.example.compose.MainActivityKt#GreetingLightDarkPreview#0",
      fqcn: "com.example.compose.MainActivityKt",
      method: "GreetingLightDarkPreview",
      displayName: "GreetingLightDarkPreview — Light",
      name: "Light",
      group: "",
      apiLevel: -1,
      widthDp: null,
      heightDp: null,
      locale: "",
      fontScale: 1.0,
      showSystemUi: false,
      showBackground: false,
      backgroundColor: null,
      uiMode: 0,
      night: false,
      device: "",
      wallpaper: -1,
      previewWrapperProvider: null,
      parameterProvider: null,
      parameterLimit: null,
      parameterCount: 0,
      sourceFile: "MainActivity.kt",
      lineNumber: 95,
    },
    {
      id: "com.example.compose.MainActivityKt#GreetingLightDarkPreview#1",
      fqcn: "com.example.compose.MainActivityKt",
      method: "GreetingLightDarkPreview",
      displayName: "GreetingLightDarkPreview — Dark",
      name: "Dark",
      group: "",
      apiLevel: -1,
      widthDp: null,
      heightDp: null,
      locale: "",
      fontScale: 1.0,
      showSystemUi: false,
      showBackground: false,
      backgroundColor: null,
      uiMode: 33,
      night: true,
      device: "",
      wallpaper: -1,
      previewWrapperProvider: null,
      parameterProvider: null,
      parameterLimit: null,
      parameterCount: 0,
      sourceFile: "MainActivity.kt",
      lineNumber: 95,
    },
  ];
}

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
    hasComposePreview: false,
    hasUiTooling: null,
    ...overrides,
  };
}

beforeEach(() => {
  mocks.status = baseStatus();
  mocks.listQueue = [];
  mocks.listCalls = [];
  mocks.renderQueue = [];
  mocks.renderCalls = [];
  mocks.readImageCalls = [];
  mocks.cancelCalls = [];
  mocks.installEngineCalls = [];
  mocks.downloadJdkCalls = [];
  mocks.ideListeners.clear();
  useAndroidPreviewModes.setState({ byTab: {}, availableByTab: {}, fallback: "split" });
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

describe("Android layout XML & Compose Kotlin matchers", () => {
  it("matches res/layout*/*.xml and *.kt without disk I/O", () => {
    expect(isAndroidLayoutXmlPath("/proj/app/src/main/res/layout/activity_main.xml")).toBe(true);
    expect(isAndroidLayoutXmlPath("D:\\proj\\app\\src\\main\\res\\layout-land\\activity_main.xml")).toBe(true);
    expect(isAndroidLayoutXmlPath("res/layout-sw600dp/fragment_home.xml")).toBe(true);
    expect(isKotlinSourcePath("/proj/app/src/main/kotlin/com/example/MainActivity.kt")).toBe(true);
    expect(isAndroidPreviewCandidatePath("/proj/app/src/main/kotlin/com/example/MainActivity.kt")).toBe(true);

    expect(isAndroidLayoutXmlPath("/proj/app/src/main/res/values/strings.xml")).toBe(false);
    expect(isAndroidLayoutXmlPath("/proj/app/src/main/res/drawable/badge.xml")).toBe(false);
    expect(isAndroidLayoutXmlPath("/proj/app/src/main/AndroidManifest.xml")).toBe(false);
    expect(isAndroidLayoutXmlPath("/proj/app/src/main/res/layout/sub/nested.xml")).toBe(false);
    expect(isAndroidLayoutXmlPath("/proj/app/src/main/res/layout/readme.txt")).toBe(false);
    expect(isKotlinSourcePath("/proj/app/build.gradle.kts")).toBe(false);

    expect(isAndroidDrawableXmlPath("/proj/app/src/main/res/drawable/badge.xml")).toBe(true);
    expect(isAndroidDrawableXmlPath("/proj/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml")).toBe(true);
    expect(isAndroidMenuXmlPath("/proj/app/src/main/res/menu/main_menu.xml")).toBe(true);
    expect(isAndroidPreviewXmlPath("/proj/app/src/main/res/drawable/badge.xml")).toBe(true);
    expect(isAndroidPreviewXmlPath("/proj/app/src/main/res/menu/main_menu.xml")).toBe(true);
    expect(isAndroidPreviewCandidatePath("/proj/app/src/main/res/drawable/badge.xml")).toBe(true);
    expect(isAndroidPreviewCandidatePath("/proj/app/src/main/res/menu/main_menu.xml")).toBe(true);
  });

  it("matches sibling resource files and AndroidManifest.xml for save refresh", () => {
    expect(isAndroidResourceRelatedPath("/proj/app/src/main/res/values/strings.xml")).toBe(true);
    expect(isAndroidResourceRelatedPath("D:\\proj\\app\\src\\main\\AndroidManifest.xml")).toBe(true);
    expect(isAndroidResourceRelatedPath("/proj/app/src/main/kotlin/MainActivity.kt")).toBe(false);
  });

  it("detects ImageVector.Builder in Kotlin source while ignoring comments and strings", () => {
    expect(hasImageVectorInKotlin('val A = ImageVector.Builder(name = "A").build()')).toBe(true);
    expect(hasImageVectorInKotlin('// ImageVector.Builder(name = "A")')).toBe(false);
    expect(hasImageVectorInKotlin('val s = "ImageVector.Builder("')).toBe(false);
  });

  it("resolves contributed file icon thumbnails through workbench contributions", () => {
    let thumb: string | null = null;
    let notify: (() => void) | null = null;
    const dispose = registerFileIconThumbnailProvider({
      id: "test.vectorThumb",
      matches: (p) => p.endsWith(".xml"),
      get: () => thumb,
      subscribe: (_path, _mtime, onChange) => {
        notify = onChange;
        return () => {
          notify = null;
        };
      },
    });
    function Probe({ path }: { path: string }) {
      const src = useFileIconThumbnail(path, 1);
      return <span data-testid="thumb">{src ?? "none"}</span>;
    }
    try {
      render(<Probe path="/proj/res/drawable/ic_star.xml" />);
      expect(screen.getByTestId("thumb")).toHaveTextContent("none");
      act(() => {
        thumb = "data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E";
        notify?.();
      });
      expect(screen.getByTestId("thumb")).toHaveTextContent("data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E");
    } finally {
      dispose();
    }
  });

  it("detects Compose @Preview annotations and imports while ignoring comments and strings", () => {
    expect(hasComposePreviewInKotlin("import androidx.compose.ui.tooling.preview.Preview\n@Preview fun A() {}")).toBe(
      true,
    );
    expect(hasComposePreviewInKotlin("@PreviewLightDark\n@Composable fun B() {}")).toBe(true);
    expect(hasComposePreviewInKotlin('// @Preview\n/* /* @PreviewLightDark */ */\nval s = "@Preview"')).toBe(false);
    expect(hasComposePreviewInKotlin("package com.example\nclass PlainRepo { fun x() = 1 }")).toBe(false);
    expect(hasComposePreviewInKotlin("fun helper(@PreviewParameter(P::class) x: Int) {}")).toBe(false);
  });

  it("exposes Android Preview in Open With for XML previews, Compose previews, and ImageVector files only", () => {
    const dispose = activateAndroidPreview();
    const makeHandle = (path: string, text: string): TextEditorHandle => ({
      ctx: { doc: 1, path, language: "kotlin", uiMode: null, readOnly: false },
      view: { state: { doc: { toString: () => text } } } as unknown as TextEditorHandle["view"],
    });
    const plain = makeHandle("/p/Plain.kt", "package com.example\nclass Plain");
    const compose = makeHandle("/p/Screen.kt", "@Preview\n@Composable fun Screen() {}");
    const vector = makeHandle("/p/AppIcons.kt", 'val Star = ImageVector.Builder(name = "Star").build()');
    _addEditor(plain);
    _addEditor(compose);
    _addEditor(vector);
    try {
      const wrapper = useTextEditorWrappers.getState().wrappers.get("android.preview");
      expect(wrapper?.fallback).toBe(true);
      expect(wrapper?.matchesOpenWith?.("/p/app/src/main/res/layout/activity_main.xml")).toBe(true);
      expect(wrapper?.matchesOpenWith?.("/p/app/src/main/res/drawable/ic_star.xml")).toBe(true);
      expect(wrapper?.matchesOpenWith?.("/p/app/src/main/res/menu/main_menu.xml")).toBe(true);
      expect(wrapper?.matchesOpenWith?.("/p/Plain.kt")).toBe(false);
      expect(wrapper?.matchesOpenWith?.("/p/Screen.kt")).toBe(true);
      expect(wrapper?.matchesOpenWith?.("/p/AppIcons.kt")).toBe(true);
    } finally {
      _removeEditor(vector);
      _removeEditor(compose);
      _removeEditor(plain);
      dispose();
    }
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

  it("hides layout actions on plain Kotlin files without @Preview and shows them when available", () => {
    const ktPath = "/p/app/src/main/kotlin/com/example/MainActivity.kt";
    const { rerender } = render(<AndroidPreviewLayoutActions path={ktPath} tabId="kt-1" />);
    expect(screen.queryByRole("toolbar", { name: "Android layout editor view" })).toBeNull();

    act(() => setAndroidPreviewAvailable("kt-1", true));
    rerender(<AndroidPreviewLayoutActions path={ktPath} tabId="kt-1" />);
    expect(screen.getByRole("toolbar", { name: "Android layout editor view" })).toBeInTheDocument();
  });
});

describe("AndroidPreviewPane state machine and rendering", () => {
  const layoutPath = "/p/app/src/main/res/layout/activity_main.xml";
  const composePath = "/p/app/src/main/kotlin/com/example/compose/MainActivity.kt";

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
        hasUiTooling: null,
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
    expect(screen.getByRole("img", { name: "Android layout preview" })).toHaveAttribute(
      "src",
      "data:image/png;base64,FRAME_1",
    );
    expect(screen.getByText("Rendering…")).toBeInTheDocument();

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
        hasUiTooling: null,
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

    // Clicking Build & Refresh Preview in XML diagnostics requests Gradle compilation once.
    fireEvent.click(screen.getByRole("button", { name: "Build & Refresh Preview" }));
    await waitFor(() => expect(mocks.renderCalls).toHaveLength(3));
    expect(mocks.renderCalls[2]!.req.kind).toBe("xml");
    expect(mocks.renderCalls[2]!.req.force).toBe(true);
    expect(mocks.renderCalls[2]!.req.compile).toBe(true);

    // Subsequent configuration changes (e.g. toggling Night Mode) must NOT re-trigger compilation.
    fireEvent.click(screen.getByRole("button", { name: "Switch to Night Mode" }));
    await waitFor(() => expect(mocks.renderCalls).toHaveLength(4));
    expect(mocks.renderCalls[3]!.req.kind).toBe("xml");
    expect(mocks.renderCalls[3]!.req.night).toBe(true);
    expect(mocks.renderCalls[3]!.req.force).toBe(false);
    expect(mocks.renderCalls[3]!.req.compile).toBe(false);
  });

  it("discovers Compose previews, renders wrap_content by default, keeps auto-compile OFF by default, and flags stale on save", async () => {
    mocks.status = baseStatus({ hasComposePreview: true, hasUiTooling: true });
    render(<AndroidPreviewPane path={composePath} tabId="compose-1" active kind="compose" />);

    const img = await screen.findByRole("img", { name: "Jetpack Compose preview" });
    expect(img).toHaveAttribute("src", "data:image/png;base64,FRAME_1");
    expect(mocks.listCalls).toHaveLength(1);
    expect(mocks.renderCalls).toHaveLength(1);
    expect(mocks.renderCalls[0]!.req.kind).toBe("compose");
    expect(mocks.renderCalls[0]!.req.fqcn).toBe("com.example.compose.MainActivityKt");
    expect(mocks.renderCalls[0]!.req.method).toBe("GreetingPreview");
    expect(mocks.renderCalls[0]!.req.widthDp).toBeNull();
    expect(mocks.renderCalls[0]!.req.heightDp).toBeNull();

    // Auto-compile on save defaults to unchecked; saving marks stale without triggering Gradle compile.
    const autoCompile = screen.getByRole("checkbox", { name: "Auto-compile on save" });
    expect(autoCompile).not.toBeChecked();
    act(() => {
      _emitEditorEvent({ type: "docSaved", doc: 10, path: composePath });
    });
    expect(
      await screen.findByText("Code changed — click Refresh to compile and update the Compose preview."),
    ).toBeInTheDocument();
    expect(mocks.listCalls).toHaveLength(1);

    // Switching to Multipreview Dark item updates night=true and re-renders without recompiling.
    fireEvent.click(screen.getByRole("button", { name: "Compose preview function" }));
    fireEvent.click(await screen.findByRole("option", { name: /GreetingLightDarkPreview — Dark/ }));
    await waitFor(() => expect(mocks.renderCalls).toHaveLength(2));
    expect(mocks.renderCalls[1]!.req.method).toBe("GreetingLightDarkPreview");
    expect(mocks.renderCalls[1]!.req.night).toBe(true);
    expect(mocks.listCalls).toHaveLength(1);

    // Manual Refresh compiles via androidPreviewListPreviews({ compile: true }).
    const refreshButtons = screen.getAllByRole("button", { name: "Build & Refresh Preview" });
    fireEvent.click(refreshButtons[refreshButtons.length - 1]!);
    await waitFor(() => expect(mocks.listCalls).toHaveLength(2));
    expect((mocks.listCalls[1]!.req as { compile: boolean }).compile).toBe(true);
  });

  it("shows missing ui-tooling guidance when hasUiTooling is false", async () => {
    mocks.status = baseStatus({ hasComposePreview: true, hasUiTooling: false });
    mocks.listQueue.push(async () => ({
      previews: sampleComposePreviews(),
      hasUiTooling: false,
      modulePath: ":app",
      variant: "debug",
      compiled: false,
    }));
    render(<AndroidPreviewPane path={composePath} tabId="compose-2" active kind="compose" />);

    expect(await screen.findByText("Jetpack Compose ui-tooling dependency is missing")).toBeInTheDocument();
    expect(screen.getByText('debugImplementation("androidx.compose.ui:ui-tooling")')).toBeInTheDocument();
    expect(mocks.renderCalls).toHaveLength(0);
  });

  it.each([
    ["the build model", "MISSING_UI_TOOLING: Add `debugImplementation(…)` to this module", true],
    ["one render's classpath", "MISSING_UI_TOOLING: androidx.compose.ui:ui-tooling is required to render", false],
  ])("takes ui-tooling as missing from %s: %s → %s", async (_from, message, missing) => {
    mocks.status = baseStatus({ hasComposePreview: true, hasUiTooling: true });
    mocks.renderQueue.push(() => Promise.reject(new Error(message)));
    render(<AndroidPreviewPane path={composePath} tabId="compose-3" active kind="compose" />);

    await waitFor(() => expect(mocks.renderCalls).toHaveLength(1));
    if (missing) {
      expect(await screen.findByText("Jetpack Compose ui-tooling dependency is missing")).toBeInTheDocument();
    } else {
      expect(await screen.findByText(new RegExp("is required to render"))).toBeInTheDocument();
      expect(screen.queryByText("Jetpack Compose ui-tooling dependency is missing")).toBeNull();
    }
  });

  it("toggles Interactive Mode, streams live frames over IPC channel, forwards touch events, and stops on exit", async () => {
    mocks.sessionStartCalls.length = 0;
    mocks.streamFramesCalls.length = 0;
    mocks.touchCalls.length = 0;
    mocks.cancelCalls.length = 0;
    mocks.sessionStopCalls = 0;
    mocks.status = baseStatus({ hasComposePreview: true, hasUiTooling: true });
    render(<AndroidPreviewPane path={composePath} tabId="compose-interactive" active kind="compose" />);

    await screen.findByRole("img", { name: "Jetpack Compose preview" });
    fireEvent.click(screen.getByRole("button", { name: "Interactive Mode" }));

    const liveCanvas = await screen.findByRole("img", { name: "Interactive preview" });
    expect(liveCanvas.tagName).toBe("CANVAS");
    expect(mocks.sessionStartCalls).toHaveLength(1);
    expect(mocks.sessionStartCalls[0]!.req.animationClock).toBe(false);
    expect(mocks.sessionStartCalls[0]!.req.autoPump).toBe(true);
    await waitFor(() => expect(mocks.streamFramesCalls).toHaveLength(1));
    expect(mocks.streamFramesCalls[0]!.sessionId).toBe(1);
    const streamReqId = mocks.streamFramesCalls[0]!.request;

    vi.spyOn(liveCanvas, "getBoundingClientRect").mockReturnValue({
      left: 10,
      top: 20,
      width: 100,
      height: 200,
      right: 110,
      bottom: 220,
      x: 10,
      y: 20,
      toJSON: () => ({}),
    });
    fireEvent.pointerDown(liveCanvas, { clientX: 60, clientY: 120, pointerId: 1 });
    fireEvent.pointerUp(liveCanvas, { clientX: 60, clientY: 120, pointerId: 1 });
    await waitFor(() => expect(mocks.touchCalls).toHaveLength(2));
    expect(mocks.touchCalls[0]).toEqual({ action: "down", x: 50, y: 100 });
    expect(mocks.touchCalls[1]).toEqual({ action: "up", x: 50, y: 100 });

    fireEvent.click(screen.getByRole("button", { name: "Stop Interactive Mode" }));
    await waitFor(() => expect(mocks.sessionStopCalls).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(mocks.cancelCalls).toContain(streamReqId));
  });

  it("toggles Animation Preview, lists subscribed animations, and seeks clock time", async () => {
    mocks.sessionStartCalls.length = 0;
    mocks.clockCalls.length = 0;
    mocks.updateStateCalls.length = 0;
    mocks.status = baseStatus({ hasComposePreview: true, hasUiTooling: true });
    render(<AndroidPreviewPane path={composePath} tabId="compose-anim" active kind="compose" />);

    await screen.findByRole("img", { name: "Jetpack Compose preview" });
    fireEvent.click(screen.getByRole("button", { name: "Animation Preview" }));

    await screen.findByText("buttonColor");
    expect(mocks.sessionStartCalls).toHaveLength(1);
    expect(mocks.sessionStartCalls[0]!.req.animationClock).toBe(true);
    expect(mocks.sessionStartCalls[0]!.req.autoPump).toBe(false);

    const slider = screen.getByRole("slider", { name: "Animation timeline" });
    fireEvent.change(slider, { target: { value: "64" } });
    await waitFor(() => expect(mocks.clockCalls).toHaveLength(1));
    expect(mocks.clockCalls[0]).toEqual({ animation: null, timeMs: 64 });

    fireEvent.click(screen.getByRole("button", { name: "Swap States" }));
    await waitFor(() => expect(mocks.updateStateCalls).toHaveLength(1));
    expect(mocks.updateStateCalls[0]).toEqual({ animation: "anim_1", fromState: "Purple", toState: "Orange" });
  });

  it("flushes throttled drag moves before pointerUp and ignores pointer/wheel input in Animation Preview", async () => {
    mocks.sessionStartCalls.length = 0;
    mocks.streamFramesCalls.length = 0;
    mocks.touchCalls.length = 0;
    mocks.sessionStopCalls = 0;
    mocks.status = baseStatus({ hasComposePreview: true, hasUiTooling: true });
    render(<AndroidPreviewPane path={composePath} tabId="compose-drag-and-mode" active kind="compose" />);

    await screen.findByRole("img", { name: "Jetpack Compose preview" });
    fireEvent.click(screen.getByRole("button", { name: "Interactive Mode" }));

    const liveCanvas = await screen.findByRole("img", { name: "Interactive preview" });
    vi.spyOn(liveCanvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 100,
      height: 200,
      right: 100,
      bottom: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Rapid down -> move -> up within <16ms must flush the throttled drag move before up.
    fireEvent.pointerDown(liveCanvas, { clientX: 50, clientY: 160, pointerId: 1 });
    await waitFor(() => expect(mocks.touchCalls).toHaveLength(1));
    fireEvent.pointerMove(liveCanvas, { clientX: 50, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(liveCanvas, { clientX: 50, clientY: 80, pointerId: 1 });

    await waitFor(() => expect(mocks.touchCalls).toHaveLength(3));
    expect(mocks.touchCalls).toEqual([
      { action: "down", x: 50, y: 160 },
      { action: "move", x: 50, y: 80 },
      { action: "up", x: 50, y: 80 },
    ]);

    // Switch directly to Animation Preview: old session stops, new animation session starts,
    // and canvas pointer/wheel events must not dispatch touches.
    mocks.touchCalls.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Animation Preview" }));
    const animCanvas = await screen.findByRole("img", { name: "Animation preview" });
    await waitFor(() => expect(mocks.sessionStartCalls).toHaveLength(2));
    expect(mocks.sessionStopCalls).toBeGreaterThanOrEqual(1);
    expect(mocks.sessionStartCalls[1]!.req.animationClock).toBe(true);
    expect(mocks.streamFramesCalls[mocks.streamFramesCalls.length - 1]!.sessionId).toBe(2);

    fireEvent.pointerDown(animCanvas, { clientX: 50, clientY: 100, pointerId: 2 });
    fireEvent.pointerUp(animCanvas, { clientX: 50, clientY: 100, pointerId: 2 });
    fireEvent.wheel(animCanvas, { clientX: 50, clientY: 100, deltaY: 120 });
    expect(mocks.touchCalls).toHaveLength(0);

    // Switch back from Animation Preview -> Interactive Mode cleanly starts sessionId 3.
    fireEvent.click(screen.getByRole("button", { name: "Interactive Mode" }));
    await screen.findByRole("img", { name: "Interactive preview" });
    await waitFor(() => expect(mocks.sessionStartCalls).toHaveLength(3));
    expect(mocks.sessionStartCalls[2]!.req.animationClock).toBe(false);
    expect(mocks.sessionStartCalls[2]!.req.autoPump).toBe(true);
    expect(mocks.streamFramesCalls[mocks.streamFramesCalls.length - 1]!.sessionId).toBe(3);
  });

  it("exposes state toggling in AnimationPanel for single-state animate*AsState and AnimatedVisibility", () => {
    const onUpdateStates = vi.fn();
    render(
      <AnimationPanel
        animations={[
          { id: "anim_color", label: "cardColor", type: "ANIMATE_X_AS_STATE", states: ["Color(0.2, 0.4, 0.8, 1.0)"] },
          { id: "anim_vis", label: "panelVisible", type: "ANIMATED_VISIBILITY", states: ["Enter", "Exit"] },
        ]}
        hasClock
        clockTimeMs={0}
        maxDurationMs={300}
        playing={false}
        loop
        speed="1"
        busy={false}
        onSeek={vi.fn()}
        onTogglePlay={vi.fn()}
        onToggleLoop={vi.fn()}
        onSpeedChange={vi.fn()}
        onUpdateStates={onUpdateStates}
      />,
    );

    const swapButtons = screen.getAllByRole("button", { name: "Swap States" });
    expect(swapButtons).toHaveLength(2);

    // Single-state animate*AsState requests backend auto contrasting-state pair toggle.
    fireEvent.click(swapButtons[0]!);
    expect(onUpdateStates).toHaveBeenNthCalledWith(1, "anim_color", null, null);

    // AnimatedVisibility toggles Exit <-> Enter with null second arg (for updateAnimatedVisibilityState).
    fireEvent.click(swapButtons[1]!);
    expect(onUpdateStates).toHaveBeenNthCalledWith(2, "anim_vis", "Exit", null);
    fireEvent.click(swapButtons[1]!);
    expect(onUpdateStates).toHaveBeenNthCalledWith(3, "anim_vis", "Enter", null);
  });
});
