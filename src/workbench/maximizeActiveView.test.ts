import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAction, getAction } from "@/platform/actions";
import { defaultPreset, installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { provideEditorService, registerToolWindow, type EditorService } from "./contributions";
import { resetMaximizeActiveViewState } from "./maximizeActiveView";
import { installToolWindowActions } from "./toolwindows/actions";
import {
  isToolWindowVisible,
  resetToolWindowLayout,
  setFocusedToolWindow,
  showToolWindow,
  useToolWindowLayout,
} from "./toolwindows/store";
import {
  canMaximizeInSplit,
  isMaximizedInSplit,
  maximizeInSplit,
  MIN_SPLIT_SIZE,
  registerSplit,
  restoreSplitLayouts,
  snapshotSplitLayouts,
  type SplitLayoutSnapshot,
} from "@/editor/core/splitSizes";
import { nodeId, type LayoutNode } from "@/editor/core/model/tabs";

const Dummy = () => null;

const TWO_PANE_SPLIT: Extract<LayoutNode, { kind: "split" }> = {
  kind: "split",
  id: "root",
  dir: "row",
  children: [
    { kind: "pane", paneId: "left" },
    { kind: "pane", paneId: "right" },
  ],
};

function createSplitEditor(initial: Record<string, number>, widthPx = () => 1200) {
  let activePane = "left";
  let layout: Record<string, number> = { ...initial };
  const ids = TWO_PANE_SPLIT.children.map(nodeId);
  const unregister = registerSplit(TWO_PANE_SPLIT.id, {
    getLayout: () => layout,
    setLayout: (next) => {
      const min = (MIN_SPLIT_SIZE / widthPx()) * 100;
      const clamped = Object.fromEntries(ids.map((id) => [id, Math.max(next[id]!, min)]));
      const big = ids.reduce((a, b) => (clamped[a]! >= clamped[b]! ? a : b));
      clamped[big] = 100 - ids.filter((id) => id !== big).reduce((sum, id) => sum + clamped[id]!, 0);
      layout = clamped;
    },
    size: (id) => (layout[id]! * widthPx()) / 100,
  });

  provideEditorService({
    openFile: vi.fn(),
    openInput: vi.fn(),
    activePath: () => null,
    activeCursor: () => null,
    saveAll: vi.fn(),
    snapshotSplitLayouts: () => snapshotSplitLayouts(TWO_PANE_SPLIT),
    canMaximizeActiveSplit: () => canMaximizeInSplit(TWO_PANE_SPLIT, activePane),
    isActiveSplitMaximized: () => isMaximizedInSplit(TWO_PANE_SPLIT, activePane),
    maximizeActiveSplit: () => maximizeInSplit(TWO_PANE_SPLIT, activePane),
    restoreSplitLayouts: (saved?: SplitLayoutSnapshot | null) => restoreSplitLayouts(TWO_PANE_SPLIT, saved),
  } as unknown as EditorService);

  return {
    setActivePane: (pane: string) => {
      activePane = pane;
    },
    percentages: () => Object.fromEntries(ids.map((id) => [id, Math.round(layout[id]!)])),
    pixelWidth: (id: string) => Math.round((layout[id]! * widthPx()) / 100),
    dispose: () => {
      unregister();
      provideEditorService(undefined as unknown as EditorService);
    },
  };
}

let disposers: Array<() => void> = [];

beforeEach(() => {
  resetToolWindowLayout();
  resetMaximizeActiveViewState();
  disposers = [
    registerToolWindow({ id: "k8s", title: "Kubernetes", icon: "folder", anchor: "left", component: Dummy }),
    registerToolWindow({ id: "agents", title: "Agents", icon: "bot", anchor: "right", component: Dummy }),
    installToolWindowActions(),
  ];
  showToolWindow("k8s");
  showToolWindow("agents");
});

afterEach(() => {
  resetMaximizeActiveViewState();
  disposers.reverse().forEach((d) => d());
  disposers = [];
  provideEditorService(undefined as unknown as EditorService);
  useKeymap.setState({ preset: defaultPreset(), overrides: {} });
  vi.restoreAllMocks();
});

describe("Window › Maximize Active View", () => {
  it("registers under Window and is unbound by default", () => {
    expect(getAction("window.maximizeActiveView")).toMatchObject({
      title: "Maximize Active View",
      category: "Window",
    });
  });

  it("toggles maximizing the focused tool window, and restores even if focus leaves the tool window", async () => {
    setFocusedToolWindow("k8s");
    expect(await executeAction("window.maximizeActiveView")).toBe(true);
    expect(useToolWindowLayout.getState().maximized).toBe("left");

    // Simulate focus slipping out of a plugin iframe while still maximized.
    setFocusedToolWindow(null);
    expect(await executeAction("window.maximizeActiveView")).toBe(true);
    expect(useToolWindowLayout.getState().maximized).toBeNull();
    expect(isToolWindowVisible("k8s")).toBe(true);
    expect(isToolWindowVisible("agents")).toBe(true);
  });

  it("hides tool windows and squeezes sibling editor splits on first press, then restores both verbatim on second press", async () => {
    let rafCallback: FrameRequestCallback | null = null;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallback = cb;
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
      rafCallback = null;
    });

    // Editor starts at 800px while tool windows are open, then widens to 1400px once hidden.
    const editorWidth = () => (isToolWindowVisible("k8s") || isToolWindowVisible("agents") ? 800 : 1400);
    const editor = createSplitEditor({ left: 60, right: 40 }, editorWidth);
    disposers.push(editor.dispose);

    setFocusedToolWindow(null, true);
    expect(await executeAction("window.maximizeActiveView")).toBe(true);
    expect(isToolWindowVisible("k8s")).toBe(false);
    expect(isToolWindowVisible("agents")).toBe(false);

    // Run the post-layout frames so the sibling panel re-clamps to 120px at the wider 1400px width.
    expect(rafCallback).not.toBeNull();
    const first = rafCallback!;
    rafCallback = null;
    first(0);
    expect(rafCallback).not.toBeNull();
    rafCallback!(16);
    expect(editor.pixelWidth("right")).toBe(MIN_SPLIT_SIZE);
    expect(editor.pixelWidth("left")).toBe(1400 - MIN_SPLIT_SIZE);

    // Second press restores both tool windows and exact pre-maximize 60/40 split proportions.
    expect(await executeAction("window.maximizeActiveView")).toBe(true);
    expect(isToolWindowVisible("k8s")).toBe(true);
    expect(isToolWindowVisible("agents")).toBe(true);
    expect(editor.percentages()).toEqual({ left: 60, right: 40 });
  });

  it("squeezes and restores split editors without opening tool windows when none were visible", async () => {
    const editor = createSplitEditor({ left: 65, right: 35 });
    disposers.push(editor.dispose);

    // Start with all tool windows hidden.
    await executeAction("toolwindow.hideAll");
    expect(isToolWindowVisible("k8s")).toBe(false);
    expect(isToolWindowVisible("agents")).toBe(false);

    expect(await executeAction("window.maximizeActiveView")).toBe(true);
    expect(editor.pixelWidth("right")).toBe(MIN_SPLIT_SIZE);
    expect(isToolWindowVisible("k8s")).toBe(false);

    expect(await executeAction("window.maximizeActiveView")).toBe(true);
    expect(editor.percentages()).toEqual({ left: 65, right: 35 });
    expect(isToolWindowVisible("k8s")).toBe(false);
    expect(isToolWindowVisible("agents")).toBe(false);
  });

  it("maximizes another squeezed split pane when switched to, then restores the original layout", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const editor = createSplitEditor({ left: 55, right: 45 });
    disposers.push(editor.dispose);

    await executeAction("window.maximizeActiveView");
    expect(editor.pixelWidth("right")).toBe(MIN_SPLIT_SIZE);
    expect(isToolWindowVisible("k8s")).toBe(false);

    // User clicks into the squeezed right pane and maximizes it instead.
    editor.setActivePane("right");
    await executeAction("window.maximizeActiveView");
    expect(editor.pixelWidth("left")).toBe(MIN_SPLIT_SIZE);
    expect(editor.pixelWidth("right")).toBe(1200 - MIN_SPLIT_SIZE);
    expect(isToolWindowVisible("k8s")).toBe(false);

    // Next press restores both the tool windows and the original 55/45 split.
    await executeAction("window.maximizeActiveView");
    expect(isToolWindowVisible("k8s")).toBe(true);
    expect(isToolWindowVisible("agents")).toBe(true);
    expect(editor.percentages()).toEqual({ left: 55, right: 45 });
  });

  it("toggles tool windows cleanly in an unsplit editor", async () => {
    setFocusedToolWindow(null, true);
    expect(await executeAction("window.maximizeActiveView")).toBe(true);
    expect(isToolWindowVisible("k8s")).toBe(false);
    expect(isToolWindowVisible("agents")).toBe(false);

    expect(await executeAction("window.maximizeActiveView")).toBe(true);
    expect(isToolWindowVisible("k8s")).toBe(true);
    expect(isToolWindowVisible("agents")).toBe(true);
  });

  it("works with a single Meta+D keybinding across both tool windows and split editors", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const editor = createSplitEditor({ left: 50, right: 50 });
    disposers.push(editor.dispose);
    useKeymap.setState({ preset: "intellij-macos", overrides: { "window.maximizeActiveView": ["Meta+D"] } });
    const uninstall = installKeyboardDispatcher(window);
    disposers.push(uninstall);

    const pressCmdD = async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyD", key: "d", metaKey: true, cancelable: true }));
      await Promise.resolve();
    };

    // In tool window → maximizes and restores tool window.
    setFocusedToolWindow("agents");
    await pressCmdD();
    expect(useToolWindowLayout.getState().maximized).toBe("right");
    await pressCmdD();
    expect(useToolWindowLayout.getState().maximized).toBeNull();

    // In split editor → hides tool windows + squeezes other split, then restores both.
    setFocusedToolWindow(null, true);
    await pressCmdD();
    expect(isToolWindowVisible("k8s")).toBe(false);
    expect(isToolWindowVisible("agents")).toBe(false);
    expect(editor.pixelWidth("right")).toBe(MIN_SPLIT_SIZE);

    await pressCmdD();
    expect(isToolWindowVisible("k8s")).toBe(true);
    expect(isToolWindowVisible("agents")).toBe(true);
    expect(editor.percentages()).toEqual({ left: 50, right: 50 });
  });
});
