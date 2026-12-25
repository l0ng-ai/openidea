import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getContext, setContext } from "@/platform/context";
import { beginFeaturesReady, finishFeaturesReady } from "@/platform/startupReadiness";
import { useProject } from "@/platform/project";
import { actionToggled, executeAction, getAction } from "@/platform/actions";
import { registerToolWindow } from "../contributions";
import { installToolWindowActions } from "./actions";
import {
  activateToolWindow,
  applyToolWindowLayout,
  collapseSidesForNarrowWindow,
  enterDistractionFreeLayout,
  openInActionId,
  exitDistractionFreeLayout,
  toolWindowLayoutSnapshot,
  restoreSidesAfterNarrowWindow,
  hideActiveToolWindow,
  hideAllToolWindows,
  hideSideToolWindows,
  hideToolWindow,
  toggleAnchorToolWindows,
  hasStripeButton,
  removeFromStripe,
  anchorOf,
  isToolWindowVisible,
  loadToolWindowLayout,
  moveToolWindow,
  installToolWindowLayoutSync,
  resizeActiveToolWindow,
  RESIZE_STEP,
  resetToolWindowPlacements,
  setToolWindowOpenIn,
  setToolWindowSplit,
  slotOfId,
  toggleMaximizeToolWindow,
  sanitizePlacements,
  resetToolWindowLayout,
  restoreMaximizedToolWindow,
  setFocusedToolWindow,
  setToolWindowSize,
  setToolWindowViewMode,
  showToolWindow,
  toggleToolWindow,
  toolWindowServiceImpl,
  useToolWindowLayout,
  viewModeOf,
} from "./store";

const Empty = () => null;
let disposers: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  resetToolWindowLayout();
  disposers = [
    registerToolWindow({ id: "project", title: "Project", icon: "folder", anchor: "left", component: Empty }),
    registerToolWindow({ id: "structure", title: "Structure", icon: "structure", anchor: "left", component: Empty }),
    registerToolWindow({ id: "terminal", title: "Terminal", icon: "terminal", anchor: "bottom", component: Empty }),
    registerToolWindow({ id: "problems", title: "Problems", icon: "problems", anchor: "bottom", component: Empty }),
  ];
  loadToolWindowLayout("/work/a");
});

afterEach(() => disposers.forEach((d) => d()));

describe("tool window semantics", () => {
  it("waits for deferred features before syncing or saving a layout", async () => {
    const scope = "/work/deferred";
    const key = `openidea.layout.v1:${scope}`;
    const snapshot = toolWindowLayoutSnapshot();
    localStorage.setItem(key, JSON.stringify({ ...snapshot, visible: { ...snapshot.visible, left: "late" } }));
    beginFeaturesReady();
    try {
      loadToolWindowLayout(scope);
      const before = localStorage.getItem(key);
      // A change while features are still registering must not write a layout without their windows.
      setToolWindowSize("left", 222);
      expect(localStorage.getItem(key)).toBe(before);

      disposers.push(
        registerToolWindow({ id: "late", title: "Late", icon: "folder", anchor: "left", component: Empty }),
      );
      finishFeaturesReady();
      await Promise.resolve();
      expect(useToolWindowLayout.getState().visible.left).toBe("late");

      setToolWindowSize("left", 333);
      expect(JSON.parse(localStorage.getItem(key)!).visible.left).toBe("late");
    } finally {
      finishFeaturesReady();
    }
  });

  it("shows one window per anchor; showing another replaces it", () => {
    expect(isToolWindowVisible("project")).toBe(true);
    showToolWindow("structure");
    expect(isToolWindowVisible("structure")).toBe(true);
    expect(isToolWindowVisible("project")).toBe(false);
    showToolWindow("terminal");
    expect(isToolWindowVisible("terminal")).toBe(true);
    expect(isToolWindowVisible("structure")).toBe(true);
    expect(getContext()["toolWindow.terminal.visible"]).toBe(true);
    // previously shown windows stay mounted (keep-alive)
    expect(useToolWindowLayout.getState().mounted.has("project")).toBe(true);
  });

  it("toggle shows (requesting focus) and hides", () => {
    toggleToolWindow("terminal");
    expect(isToolWindowVisible("terminal")).toBe(true);
    expect(useToolWindowLayout.getState().focusRequest?.id).toBe("terminal");
    toggleToolWindow("terminal");
    expect(isToolWindowVisible("terminal")).toBe(false);
  });

  it("activate: hidden → show, visible unfocused → focus, focused → hide", () => {
    activateToolWindow("problems");
    expect(isToolWindowVisible("problems")).toBe(true);
    const seq = useToolWindowLayout.getState().focusRequest!.seq;
    activateToolWindow("problems");
    expect(isToolWindowVisible("problems")).toBe(true);
    expect(useToolWindowLayout.getState().focusRequest!.seq).toBeGreaterThan(seq);
    setFocusedToolWindow("problems");
    expect(getContext().toolWindowFocus).toBe(true);
    expect(getContext().activeToolWindow).toBe("problems");
    activateToolWindow("problems");
    expect(isToolWindowVisible("problems")).toBe(false);
  });

  it("hide all stashes and restores; hide active hides the focused window", () => {
    showToolWindow("terminal");
    hideAllToolWindows();
    expect(isToolWindowVisible("project")).toBe(false);
    expect(isToolWindowVisible("terminal")).toBe(false);
    hideAllToolWindows();
    expect(isToolWindowVisible("project")).toBe(true);
    expect(isToolWindowVisible("terminal")).toBe(true);
    setFocusedToolWindow("terminal");
    hideActiveToolWindow();
    expect(isToolWindowVisible("terminal")).toBe(false);
    expect(isToolWindowVisible("project")).toBe(true);
  });

  it("hide side hides every window docked on the active window's side", () => {
    moveToolWindow("structure", "left-split");
    showToolWindow("structure");
    showToolWindow("terminal");
    setFocusedToolWindow("structure");
    hideSideToolWindows();
    expect(useToolWindowLayout.getState().visible).toMatchObject({
      left: null,
      "left-split": null,
      bottom: "terminal",
    });
    expect(useToolWindowLayout.getState().lastActive).toBeNull();
    // Again with the side empty and nothing active: nothing else is hidden.
    hideSideToolWindows();
    expect(isToolWindowVisible("terminal")).toBe(true);
  });

  it("hide side falls back to the last active window, and does nothing when it is hidden", () => {
    showToolWindow("terminal");
    showToolWindow("project");
    setFocusedToolWindow(null);
    expect(useToolWindowLayout.getState().lastActive).toBe("project");
    hideSideToolWindows();
    expect(isToolWindowVisible("project")).toBe(false);
    expect(isToolWindowVisible("terminal")).toBe(true);
    showToolWindow("structure");
    hideToolWindow("structure");
    useToolWindowLayout.setState({ lastActive: "structure" });
    hideSideToolWindows();
    expect(isToolWindowVisible("terminal")).toBe(true);
  });

  it("hide side restores a maximized side and leaves another maximized side alone", () => {
    showToolWindow("terminal");
    toggleMaximizeToolWindow("terminal");
    setFocusedToolWindow("terminal");
    hideSideToolWindows();
    expect(useToolWindowLayout.getState()).toMatchObject({
      maximized: null,
      visible: { bottom: null, left: "project" },
    });
    showToolWindow("terminal");
    expect(useToolWindowLayout.getState().maximized).toBe("bottom");
    // The left side is covered by the maximized bottom: its window is not the one shown.
    useToolWindowLayout.setState({ focused: null, lastActive: "project" });
    hideSideToolWindows();
    expect(useToolWindowLayout.getState()).toMatchObject({
      maximized: "bottom",
      visible: { bottom: "terminal", left: "project" },
    });
  });

  it("restores the maximized side through the shared Hide All toggle", () => {
    showToolWindow("terminal");
    toggleMaximizeToolWindow("terminal");
    const before = useToolWindowLayout.getState();
    hideAllToolWindows();
    expect(useToolWindowLayout.getState().maximized).toBeNull();
    hideAllToolWindows();
    expect(useToolWindowLayout.getState()).toMatchObject({ visible: before.visible, maximized: "bottom" });
  });

  it("toggle anchor hides all windows on a side and restores them", () => {
    showToolWindow("terminal");
    expect(isToolWindowVisible("project")).toBe(true);
    expect(isToolWindowVisible("terminal")).toBe(true);
    // Hide the left side.
    toggleAnchorToolWindows("left");
    expect(isToolWindowVisible("project")).toBe(false);
    expect(isToolWindowVisible("terminal")).toBe(true);
    // Toggle again restores the left side.
    toggleAnchorToolWindows("left");
    expect(isToolWindowVisible("project")).toBe(true);
    expect(isToolWindowVisible("terminal")).toBe(true);
  });

  it("toggle anchor hides both primary and split areas", () => {
    moveToolWindow("structure", "left-split");
    showToolWindow("structure");
    expect(isToolWindowVisible("project")).toBe(true);
    expect(isToolWindowVisible("structure")).toBe(true);
    toggleAnchorToolWindows("left");
    expect(isToolWindowVisible("project")).toBe(false);
    expect(isToolWindowVisible("structure")).toBe(false);
    toggleAnchorToolWindows("left");
    expect(isToolWindowVisible("project")).toBe(true);
    expect(isToolWindowVisible("structure")).toBe(true);
  });

  it("toggle anchor opens the side's first window when nothing was hidden there", () => {
    expect(useToolWindowLayout.getState().visible.bottom).toBeNull();
    toggleAnchorToolWindows("bottom");
    expect(useToolWindowLayout.getState().visible.bottom).not.toBeNull();
  });

  it("toggle anchor leaves a window moved to another side where it is", () => {
    toggleAnchorToolWindows("left");
    moveToolWindow("project", "right");
    toggleAnchorToolWindows("left");
    expect(isToolWindowVisible("project")).toBe(false);
    expect(useToolWindowLayout.getState().visible.left).not.toBe("project");
  });

  it("resizes the active window by moving its inner edge", () => {
    showToolWindow("terminal");
    setFocusedToolWindow("terminal");
    const before = useToolWindowLayout.getState().sizes.bottom;
    resizeActiveToolWindow("up");
    expect(useToolWindowLayout.getState().sizes.bottom).toBe(before + RESIZE_STEP);
    resizeActiveToolWindow("down");
    resizeActiveToolWindow("down");
    expect(useToolWindowLayout.getState().sizes.bottom).toBe(before - RESIZE_STEP);
    resizeActiveToolWindow("left");
    expect(useToolWindowLayout.getState().sizes.bottom).toBe(before - RESIZE_STEP);
    setFocusedToolWindow("project");
    const left = useToolWindowLayout.getState().sizes.left;
    resizeActiveToolWindow("right");
    expect(useToolWindowLayout.getState().sizes.left).toBe(left + RESIZE_STEP);
  });

  it("ignores unknown ids and hiding a window that isn't visible", () => {
    showToolWindow("nope");
    hideToolWindow("structure");
    expect(isToolWindowVisible("project")).toBe(true);
  });

  it("is exposed through the ToolWindowService", () => {
    toolWindowServiceImpl.show("terminal");
    expect(toolWindowServiceImpl.isVisible("terminal")).toBe(true);
    toolWindowServiceImpl.hide("terminal");
    expect(toolWindowServiceImpl.isVisible("terminal")).toBe(false);
  });
});

describe("tool window persistence", () => {
  it.each(["left", "right", "bottom"] as const)("preserves the %s layout through maximize and reload", (anchor) => {
    moveToolWindow("terminal", anchor);
    moveToolWindow("problems", `${anchor}-split`);
    showToolWindow("terminal");
    showToolWindow("problems");
    setToolWindowSize(anchor, 987);
    setToolWindowSplit(anchor, 0.63);
    const before = useToolWindowLayout.getState();
    toggleMaximizeToolWindow("terminal");
    setToolWindowSize(anchor, 111);
    expect(isToolWindowVisible("terminal")).toBe(true);
    expect(isToolWindowVisible("problems")).toBe(true);
    if (anchor !== "left") {
      expect(isToolWindowVisible("project")).toBe(false);
      expect(getContext()["toolWindow.project.visible"]).toBe(false);
    }
    toggleMaximizeToolWindow("terminal");
    expect(useToolWindowLayout.getState()).toMatchObject({
      visible: before.visible,
      sizes: before.sizes,
      splits: before.splits,
    });
    toggleMaximizeToolWindow("terminal");
    // Saving another layout choice while maximized must retain all the original anchors.
    setToolWindowSplit(anchor, 0.63);
    showToolWindow("terminal");
    loadToolWindowLayout("/work/a");
    expect(useToolWindowLayout.getState()).toMatchObject({
      visible: before.visible,
      sizes: before.sizes,
      splits: before.splits,
      maximized: null,
    });
  });

  it("restores other anchors on navigation, opening another side, or closing the maximized window", () => {
    showToolWindow("terminal");
    toggleMaximizeToolWindow("terminal");
    restoreMaximizedToolWindow();
    expect(isToolWindowVisible("project")).toBe(true);
    toggleMaximizeToolWindow("terminal");
    showToolWindow("project", true);
    expect(useToolWindowLayout.getState().maximized).toBeNull();
    toggleMaximizeToolWindow("terminal");
    hideToolWindow("terminal");
    expect(useToolWindowLayout.getState().maximized).toBeNull();
    expect(isToolWindowVisible("project")).toBe(true);
  });

  it("remembers a tool window's maximized state across hide, reopen, and reload until explicitly restored", () => {
    const disposeK8s = registerToolWindow({
      id: "plugin.k8s.view:kubernetes",
      title: "Kubernetes",
      icon: "box",
      anchor: "right",
      secondary: true,
      component: Empty,
    });
    try {
      showToolWindow("plugin.k8s.view:kubernetes", true);
      toggleMaximizeToolWindow("plugin.k8s.view:kubernetes");
      expect(useToolWindowLayout.getState().maximized).toBe("right");

      // Hiding reveals the editor and other tool windows, then clicking the stripe button restores maximize.
      toggleToolWindow("plugin.k8s.view:kubernetes");
      expect(isToolWindowVisible("plugin.k8s.view:kubernetes")).toBe(false);
      expect(useToolWindowLayout.getState().maximized).toBeNull();
      expect(isToolWindowVisible("project")).toBe(true);

      toggleToolWindow("plugin.k8s.view:kubernetes");
      expect(useToolWindowLayout.getState().maximized).toBe("right");
      expect(useToolWindowLayout.getState().visible["right-split"]).toBe("plugin.k8s.view:kubernetes");

      // Opening a non-maximized window on another side unmaximizes; switching back restores maximize.
      toggleToolWindow("plugin.k8s.view:kubernetes");
      showToolWindow("terminal", true);
      expect(useToolWindowLayout.getState().maximized).toBeNull();
      showToolWindow("plugin.k8s.view:kubernetes", true);
      expect(useToolWindowLayout.getState().maximized).toBe("right");

      // Persisted per project across reload (starts unmaximized on reload, restores on hide/reopen).
      hideToolWindow("plugin.k8s.view:kubernetes");
      loadToolWindowLayout("/work/a");
      expect(useToolWindowLayout.getState().maximized).toBeNull();
      showToolWindow("plugin.k8s.view:kubernetes", true);
      expect(useToolWindowLayout.getState().maximized).toBe("right");

      // Explicit Restore Size clears the remembered state.
      toggleMaximizeToolWindow("plugin.k8s.view:kubernetes");
      expect(useToolWindowLayout.getState().maximized).toBeNull();
      hideToolWindow("plugin.k8s.view:kubernetes");
      showToolWindow("plugin.k8s.view:kubernetes", true);
      expect(useToolWindowLayout.getState().maximized).toBeNull();

      // Manual resize after navigation-restore also clears the remembered state.
      toggleMaximizeToolWindow("plugin.k8s.view:kubernetes");
      restoreMaximizedToolWindow();
      setToolWindowSize("right", 420);
      hideToolWindow("plugin.k8s.view:kubernetes");
      showToolWindow("plugin.k8s.view:kubernetes", true);
      expect(useToolWindowLayout.getState().maximized).toBeNull();
    } finally {
      disposeK8s();
    }
  });

  it("does not leak remembered maximize to another window in the same slot and clears it on Restore Default Layout", () => {
    showToolWindow("terminal");
    toggleMaximizeToolWindow("terminal");
    expect(useToolWindowLayout.getState().maximized).toBe("bottom");

    // Replacing terminal in the bottom slot with a non-maximized window unmaximizes.
    showToolWindow("problems", true);
    expect(useToolWindowLayout.getState().maximized).toBeNull();
    // Switching back to terminal restores its maximized state.
    showToolWindow("terminal", true);
    expect(useToolWindowLayout.getState().maximized).toBe("bottom");

    // Restore Default Layout forgets remembered maximize.
    resetToolWindowPlacements();
    expect(useToolWindowLayout.getState().maximized).toBeNull();
    hideToolWindow("terminal");
    showToolWindow("terminal", true);
    expect(useToolWindowLayout.getState().maximized).toBeNull();
  });

  it("persists visible windows and sizes per project root", () => {
    showToolWindow("structure");
    showToolWindow("terminal");
    setToolWindowSize("bottom", 333);
    loadToolWindowLayout("/work/b");
    expect(isToolWindowVisible("project")).toBe(true);
    expect(isToolWindowVisible("terminal")).toBe(false);
    expect(useToolWindowLayout.getState().sizes.bottom).not.toBe(333);
    loadToolWindowLayout("/work/a");
    expect(isToolWindowVisible("structure")).toBe(true);
    expect(isToolWindowVisible("terminal")).toBe(true);
    expect(useToolWindowLayout.getState().sizes.bottom).toBe(333);
  });

  it("doesn't reopen windows whose content ends with the session (Debug)", () => {
    disposers.push(
      registerToolWindow({
        id: "debug",
        title: "Debug",
        icon: "debug",
        anchor: "bottom",
        sessionContent: true,
        component: Empty,
      }),
    );
    showToolWindow("structure");
    showToolWindow("debug");
    expect(isToolWindowVisible("debug")).toBe(true);
    loadToolWindowLayout("/work/a");
    expect(isToolWindowVisible("debug")).toBe(false);
    expect(isToolWindowVisible("structure")).toBe(true);
    // A layout saved before the window was marked.
    localStorage.setItem("openidea.layout.v1:/work/d", JSON.stringify({ v: 2, visible: { bottom: "debug" } }));
    loadToolWindowLayout("/work/d");
    expect(isToolWindowVisible("debug")).toBe(false);
  });

  it("survives corrupt storage", () => {
    localStorage.setItem("openidea.layout.v1:/work/c", "{not json");
    loadToolWindowLayout("/work/c");
    expect(isToolWindowVisible("project")).toBe(true);
  });
});

describe("tool window actions", () => {
  it("runs Hide Side Tool Windows on the active window", async () => {
    const dispose = installToolWindowActions();
    try {
      setContext("projectOpen", true);
      showToolWindow("terminal");
      setFocusedToolWindow("project");
      expect(getAction("toolwindow.hideSide")?.title).toBe("Hide Side Tool Windows");
      await executeAction("toolwindow.hideSide");
      expect(isToolWindowVisible("project")).toBe(false);
      expect(isToolWindowVisible("terminal")).toBe(true);
    } finally {
      setContext("projectOpen", false);
      dispose();
    }
  });

  it("titles Hide All Tool Windows 'Restore Tool Windows' while it would restore them", async () => {
    const dispose = installToolWindowActions();
    try {
      showToolWindow("terminal");
      expect(getAction("toolwindow.hideAll")?.title).toBe("Hide All Tool Windows");
      await executeAction("toolwindow.hideAll");
      expect(getAction("toolwindow.hideAll")?.title).toBe("Restore Tool Windows");
      await executeAction("toolwindow.hideAll");
      expect(isToolWindowVisible("terminal")).toBe(true);
      expect(getAction("toolwindow.hideAll")?.title).toBe("Hide All Tool Windows");
    } finally {
      dispose();
    }
  });

  it("registers toolwindow.<id> and generic actions", async () => {
    const dispose = installToolWindowActions();
    expect(getAction("toolwindow.terminal")?.title).toBe("Terminal");
    expect(getAction("toolwindow.hideAll")).toBeDefined();
    await executeAction("toolwindow.terminal");
    expect(isToolWindowVisible("terminal")).toBe(true);
    const late = registerToolWindow({ id: "git", title: "Git", icon: "branch", anchor: "bottom", component: Empty });
    expect(getAction("toolwindow.git")).toBeDefined();
    late();
    expect(getAction("toolwindow.git")).toBeUndefined();
    dispose();
    expect(getAction("toolwindow.terminal")).toBeUndefined();
  });

  it("a later registration with the same id replaces the earlier one", () => {
    const Real = () => null;
    const disposeReal = registerToolWindow({
      id: "project",
      title: "Project",
      icon: "folder",
      anchor: "left",
      component: Real,
    });
    disposers[0]!(); // the earlier (sample) disposer must not remove the replacement
    expect(isToolWindowVisible("project")).toBe(true);
    disposeReal();
  });
});

describe("tool window placement", () => {
  it("moves a window to another area, keeps it visible and persists", () => {
    showToolWindow("structure");
    moveToolWindow("structure", "right");
    expect(anchorOf("structure")).toBe("right");
    expect(useToolWindowLayout.getState().visible).toMatchObject({ left: null, right: "structure" });
    expect(getContext()["toolWindow.structure.visible"]).toBe(true);
    loadToolWindowLayout("/work/a");
    expect(anchorOf("structure")).toBe("right");
    expect(useToolWindowLayout.getState().visible.right).toBe("structure");
    loadToolWindowLayout("/work/b");
    expect(anchorOf("structure")).toBe("left");
  });

  it("orders windows within the target area", () => {
    moveToolWindow("terminal", "left", "project");
    const p = useToolWindowLayout.getState().placements;
    expect(p.terminal).toMatchObject({ anchor: "left", split: false });
    expect(p.terminal!.order!).toBeLessThan(p.project!.order!);
    moveToolWindow("terminal", "bottom");
    expect(anchorOf("terminal")).toBe("bottom");
  });

  it("restores the default layout", () => {
    moveToolWindow("project", "right-split");
    expect(useToolWindowLayout.getState().placements.project).toMatchObject({ anchor: "right", split: true });
    expect(slotOfId("project")).toBe("right-split");
    resetToolWindowPlacements();
    expect(slotOfId("project")).toBe("left");
  });

  it("sanitizes stored placements", () => {
    expect(
      sanitizePlacements({ a: { anchor: "top" }, b: { anchor: "bottom", order: 5, split: true }, c: null }),
    ).toEqual({
      b: { anchor: "bottom", order: 5, split: true },
    });
  });
});

describe("split areas", () => {
  beforeEach(() => {
    disposers.push(
      registerToolWindow({
        id: "bookmarks",
        title: "Bookmarks",
        icon: "bookmark",
        anchor: "left",
        secondary: true,
        component: Empty,
      }),
    );
  });

  it("shows one window per area, both areas of a side at once", () => {
    showToolWindow("bookmarks");
    expect(isToolWindowVisible("project")).toBe(true);
    expect(isToolWindowVisible("bookmarks")).toBe(true);
    expect(useToolWindowLayout.getState().visible).toMatchObject({ left: "project", "left-split": "bookmarks" });
    showToolWindow("structure");
    expect(isToolWindowVisible("project")).toBe(false);
    expect(isToolWindowVisible("bookmarks")).toBe(true);
  });

  it("Move To places a window in any of the six areas", () => {
    showToolWindow("terminal");
    moveToolWindow("terminal", "bottom-split");
    expect(useToolWindowLayout.getState().visible).toMatchObject({ bottom: null, "bottom-split": "terminal" });
    showToolWindow("problems");
    expect(isToolWindowVisible("terminal")).toBe(true);
    expect(isToolWindowVisible("problems")).toBe(true);
    moveToolWindow("bookmarks", "left");
    expect(slotOfId("bookmarks")).toBe("left");
    // An explicit primary placement on its own side overrides the contribution's split default.
    loadToolWindowLayout("/work/a");
    expect(slotOfId("bookmarks")).toBe("left");
    expect(isToolWindowVisible("terminal")).toBe(true);
  });

  it("keeps the side maximized while its other area shows a window", () => {
    showToolWindow("bookmarks");
    toggleMaximizeToolWindow("project");
    setFocusedToolWindow("bookmarks");
    hideToolWindow("bookmarks");
    expect(useToolWindowLayout.getState().maximized).toBe("left");
    expect(useToolWindowLayout.getState().focusRequest?.id).toBe("project");
    hideToolWindow("project");
    expect(useToolWindowLayout.getState().maximized).toBeNull();
  });

  it("hide all stashes and restores both areas", () => {
    showToolWindow("bookmarks");
    hideAllToolWindows();
    expect(isToolWindowVisible("bookmarks")).toBe(false);
    hideAllToolWindows();
    expect(isToolWindowVisible("project")).toBe(true);
    expect(isToolWindowVisible("bookmarks")).toBe(true);
  });

  it("persists the split ratio, clamped", () => {
    setToolWindowSplit("left", 0.3);
    setToolWindowSplit("bottom", 5);
    loadToolWindowLayout("/work/a");
    expect(useToolWindowLayout.getState().splits).toMatchObject({ left: 0.3, bottom: 0.9, right: 0.5 });
  });

  it("migrates a layout saved with one area per side", () => {
    localStorage.setItem(
      "openidea.layout.v1:/work/old",
      JSON.stringify({
        visible: { left: "bookmarks", right: "terminal", bottom: "problems" },
        sizes: { left: 300, right: 300, bottom: 200 },
        placements: {
          // Old "Right Bottom" stripe group: now the Right Bottom area.
          terminal: { anchor: "right", secondary: true, order: 10 },
          // Renumbered in the old bottom group with the contribution's flag: meaningless there.
          problems: { anchor: "bottom", secondary: true, order: 20 },
          bookmarks: { anchor: "left", order: 30 },
        },
      }),
    );
    loadToolWindowLayout("/work/old");
    expect(slotOfId("terminal")).toBe("right-split");
    expect(slotOfId("problems")).toBe("bottom");
    expect(slotOfId("bookmarks")).toBe("left-split");
    expect(isToolWindowVisible("bookmarks")).toBe(true);
    expect(isToolWindowVisible("terminal")).toBe(true);
    expect(isToolWindowVisible("problems")).toBe(true);
    expect(useToolWindowLayout.getState().sizes.left).toBe(300);
    showToolWindow("project");
    expect(JSON.parse(localStorage.getItem("openidea.layout.v1:/work/old")!)).toMatchObject({
      v: 2,
      visible: { left: "project", "left-split": "bookmarks", "right-split": "terminal" },
    });
  });

  it("moves a late-registered window recorded in the wrong area to its own", () => {
    const sync = installToolWindowLayoutSync();
    localStorage.setItem("openidea.layout.v1:/work/late", JSON.stringify({ visible: { left: "late" } }));
    loadToolWindowLayout("/work/late");
    expect(useToolWindowLayout.getState().visible.left).toBe("late");
    disposers.push(
      registerToolWindow({ id: "late", title: "Late", icon: "x", anchor: "left", secondary: true, component: Empty }),
    );
    expect(useToolWindowLayout.getState().visible).toMatchObject({ left: null, "left-split": "late" });
    expect(getContext()["toolWindow.late.visible"]).toBe(true);
    sync();
  });

  it("clears maximized and restores other tool windows when a maximized plugin window unregisters", () => {
    const sync = installToolWindowLayoutSync();
    const disposeK8s = registerToolWindow({
      id: "plugin.k8s.view:kubernetes",
      title: "Kubernetes",
      icon: "cloud",
      anchor: "right",
      secondary: true,
      component: Empty,
    });
    showToolWindow("plugin.k8s.view:kubernetes", true);
    setFocusedToolWindow("plugin.k8s.view:kubernetes");
    toggleMaximizeToolWindow("plugin.k8s.view:kubernetes");
    expect(useToolWindowLayout.getState().maximized).toBe("right");
    expect(isToolWindowVisible("project")).toBe(false);
    expect(getContext()["toolWindow.project.visible"]).toBe(false);

    disposeK8s();

    expect(useToolWindowLayout.getState().maximized).toBeNull();
    expect(useToolWindowLayout.getState().focused).toBeNull();
    expect(useToolWindowLayout.getState().lastActive).toBeNull();
    expect(isToolWindowVisible("project")).toBe(true);
    expect(getContext()["toolWindow.project.visible"]).toBe(true);
    expect(getContext().toolWindowFocus).toBe(false);
    sync();
  });
});

describe("stripe buttons", () => {
  const find = {
    id: "find",
    title: "Find",
    icon: "search",
    anchor: "bottom" as const,
    component: Empty,
    stripe: "onUse" as const,
  };
  const buttons = () => useToolWindowLayout.getState().stripeButtons;

  it("adds an on-use window's button when opened and removes it on Hide, persisted per project", () => {
    disposers.push(registerToolWindow(find));
    expect(hasStripeButton(find, buttons())).toBe(false);
    showToolWindow("find");
    expect(hasStripeButton(find, buttons())).toBe(true);
    removeFromStripe("find");
    expect(isToolWindowVisible("find")).toBe(false);
    expect(hasStripeButton(find, buttons())).toBe(false);

    removeFromStripe("terminal");
    loadToolWindowLayout("/work/a");
    expect(buttons()).toEqual({ find: false, terminal: false });
    resetToolWindowPlacements();
    expect(buttons()).toEqual({});
  });

  it("drops the button of a window that lost its last tab until new content opens it", () => {
    disposers.push(registerToolWindow(find));
    showToolWindow("find");
    toolWindowServiceImpl.hide("find");
    expect(hasStripeButton(find, buttons())).toBe(true);
    showToolWindow("find");
    toolWindowServiceImpl.hide("find", { removeFromStripe: true });
    expect(isToolWindowVisible("find")).toBe(false);
    expect(hasStripeButton(find, buttons())).toBe(false);
    showToolWindow("find");
    expect(hasStripeButton(find, buttons())).toBe(true);
  });
});

describe("view modes", () => {
  it("are remembered per window and project; Restore Default Layout docks and pins every window", () => {
    expect(viewModeOf("project")).toBe("dockPinned");
    setToolWindowViewMode("project", "undock");
    setToolWindowViewMode("terminal", "dockUnpinned");
    loadToolWindowLayout("/work/b");
    expect(viewModeOf("project")).toBe("dockPinned");
    loadToolWindowLayout("/work/a");
    expect(viewModeOf("project")).toBe("undock");
    expect(viewModeOf("terminal")).toBe("dockUnpinned");
    resetToolWindowPlacements();
    expect(useToolWindowLayout.getState().viewModes).toEqual({});
  });

  it("ignores unknown stored modes", () => {
    localStorage.setItem(
      "openidea.layout.v1:/work/c",
      JSON.stringify({ v: 2, viewModes: { project: "unknown", terminal: "undock", problems: 3 } }),
    );
    loadToolWindowLayout("/work/c");
    expect(useToolWindowLayout.getState().viewModes).toEqual({ terminal: "undock" });
  });

  it.each(["float", "window"] as const)("keeps %s open alongside another panel in its home slot", (mode) => {
    showToolWindow("terminal");
    setToolWindowViewMode("terminal", mode);
    showToolWindow("problems");
    setFocusedToolWindow(null, true);
    expect(isToolWindowVisible("terminal")).toBe(true);
    expect(isToolWindowVisible("problems")).toBe(true);
    loadToolWindowLayout("/work/a");
    expect(viewModeOf("terminal")).toBe(mode);
    expect(isToolWindowVisible("terminal")).toBe(true);
    hideAllToolWindows();
    expect(isToolWindowVisible("terminal")).toBe(false);
    hideAllToolWindows();
    expect(isToolWindowVisible("terminal")).toBe(true);
    setToolWindowViewMode("terminal", "dockPinned");
    expect(useToolWindowLayout.getState().detached).toEqual([]);
    expect(isToolWindowVisible("terminal")).toBe(true);
    expect(isToolWindowVisible("problems")).toBe(false);
  });

  it("unpinned and undocked windows hide when focus moves to the editor or another tool window", () => {
    setToolWindowViewMode("project", "dockUnpinned");
    setToolWindowViewMode("terminal", "undock");
    showToolWindow("terminal");
    setFocusedToolWindow("project");
    expect(isToolWindowVisible("project")).toBe(true);
    expect(isToolWindowVisible("terminal")).toBe(false);

    showToolWindow("terminal");
    setFocusedToolWindow("terminal");
    expect(isToolWindowVisible("project")).toBe(false);
    expect(isToolWindowVisible("terminal")).toBe(true);

    setFocusedToolWindow(null, true);
    expect(isToolWindowVisible("terminal")).toBe(false);
  });

  it("an undocked window activated from a menu survives the menu returning focus to the editor", () => {
    setToolWindowViewMode("terminal", "undock");
    showToolWindow("terminal", true);
    // The closing menu restores focus to the editor before the window takes it.
    setFocusedToolWindow(null, true);
    expect(isToolWindowVisible("terminal")).toBe(true);

    setFocusedToolWindow("terminal");
    setFocusedToolWindow(null, true);
    expect(isToolWindowVisible("terminal")).toBe(false);
  });

  it("stay when focus goes to a popup or dialog; pinned windows never hide on focus", () => {
    setToolWindowViewMode("project", "dockUnpinned");
    showToolWindow("terminal");
    setFocusedToolWindow("project");
    setFocusedToolWindow(null);
    expect(isToolWindowVisible("project")).toBe(true);
    setFocusedToolWindow(null, true);
    expect(isToolWindowVisible("project")).toBe(false);
    expect(isToolWindowVisible("terminal")).toBe(true);
  });

  it("toolwindow.viewMode.* set the mode of the window an Options menu names, else of the active one", async () => {
    const dispose = installToolWindowActions();
    await executeAction("toolwindow.viewMode.undock", "terminal");
    expect(viewModeOf("terminal")).toBe("undock");

    setFocusedToolWindow("project");
    expect(actionToggled(getAction("toolwindow.viewMode.dockPinned"))).toBe(true);
    await executeAction("toolwindow.viewMode.dockUnpinned");
    expect(viewModeOf("project")).toBe("dockUnpinned");
    expect(actionToggled(getAction("toolwindow.viewMode.dockUnpinned"))).toBe(true);
    expect(actionToggled(getAction("toolwindow.viewMode.dockPinned"))).toBe(false);

    await executeAction("toolwindow.viewMode.dockPinned", "terminal");
    expect(useToolWindowLayout.getState().viewModes).toEqual({ project: "dockUnpinned" });
    dispose();
  });
});

describe("narrow window", () => {
  const saved = () => JSON.parse(localStorage.getItem("openidea.layout.v1:/work/a") ?? "{}").visible;

  it("hides the side windows, keeps the bottom one, and puts the sides back", () => {
    showToolWindow("terminal");
    collapseSidesForNarrowWindow();
    expect(isToolWindowVisible("project")).toBe(false);
    expect(isToolWindowVisible("terminal")).toBe(true);
    expect(useToolWindowLayout.getState().stripeButtons.project).not.toBe(false);
    restoreSidesAfterNarrowWindow();
    expect(isToolWindowVisible("project")).toBe(true);
    expect(isToolWindowVisible("terminal")).toBe(true);
    expect(useToolWindowLayout.getState().narrowStash).toBeNull();
  });

  it("reopens a window from its stripe button while narrow", () => {
    collapseSidesForNarrowWindow();
    toggleToolWindow("project");
    expect(isToolWindowVisible("project")).toBe(true);
  });

  it("does not save the collapse, but does save changes made meanwhile", () => {
    showToolWindow("terminal");
    collapseSidesForNarrowWindow();
    expect(saved().left).toBe("project");
    showToolWindow("problems");
    expect(saved()).toMatchObject({ left: "project", bottom: "problems" });
  });

  it("keeps a side window the user opened while narrow over the remembered one", () => {
    collapseSidesForNarrowWindow();
    showToolWindow("structure");
    restoreSidesAfterNarrowWindow();
    expect(isToolWindowVisible("structure")).toBe(true);
    expect(isToolWindowVisible("project")).toBe(false);
  });

  it("collapses once, ignores a layout without sides or a project, and clears a maximized side", () => {
    toggleMaximizeToolWindow("project");
    collapseSidesForNarrowWindow();
    const stash = useToolWindowLayout.getState().narrowStash;
    expect(useToolWindowLayout.getState().maximized).toBeNull();
    collapseSidesForNarrowWindow();
    expect(useToolWindowLayout.getState().narrowStash).toBe(stash);

    resetToolWindowLayout();
    collapseSidesForNarrowWindow();
    expect(useToolWindowLayout.getState().narrowStash).toBeNull();
    loadToolWindowLayout("/work/a");
    hideToolWindow("project");
    collapseSidesForNarrowWindow();
    expect(useToolWindowLayout.getState().narrowStash).toBeNull();
  });

  it("saves what the user does to a side area while narrow, not the remembered window", () => {
    collapseSidesForNarrowWindow();
    toggleToolWindow("project");
    hideToolWindow("project");
    expect(saved().left).toBeNull();
    expect(useToolWindowLayout.getState().narrowStash).toBeNull();
    restoreSidesAfterNarrowWindow();
    expect(isToolWindowVisible("project")).toBe(false);
  });

  it("keeps the hidden sides in the saved layout through Distraction Free Mode", () => {
    collapseSidesForNarrowWindow();
    enterDistractionFreeLayout();
    expect(saved().left).toBe("project");
    exitDistractionFreeLayout();
    expect(saved().left).toBe("project");
    restoreSidesAfterNarrowWindow();
    expect(isToolWindowVisible("project")).toBe(true);
  });

  it("keeps the sides hidden when the window widens in Distraction Free Mode, and shows them after it", () => {
    collapseSidesForNarrowWindow();
    enterDistractionFreeLayout();
    restoreSidesAfterNarrowWindow();
    expect(isToolWindowVisible("project")).toBe(false);
    expect(saved().left).toBe("project");
    exitDistractionFreeLayout();
    expect(isToolWindowVisible("project")).toBe(true);
  });

  it("includes the hidden sides in a saved layout snapshot and drops them when a layout is applied", () => {
    collapseSidesForNarrowWindow();
    const snapshot = toolWindowLayoutSnapshot();
    expect(snapshot.visible.left).toBe("project");
    applyToolWindowLayout({ ...snapshot, visible: { ...snapshot.visible, left: "structure" } });
    expect(useToolWindowLayout.getState().narrowStash).toBeNull();
    restoreSidesAfterNarrowWindow();
    expect(isToolWindowVisible("structure")).toBe(true);
    expect(saved().left).toBe("structure");
  });

  it("forgets the hidden sides when another project's layout loads", () => {
    collapseSidesForNarrowWindow();
    loadToolWindowLayout("/work/b");
    expect(useToolWindowLayout.getState().narrowStash).toBeNull();
    expect(isToolWindowVisible("project")).toBe(true);
    restoreSidesAfterNarrowWindow();
    expect(isToolWindowVisible("project")).toBe(true);
  });

  it("leaves a maximized bottom window maximized", () => {
    showToolWindow("terminal");
    toggleMaximizeToolWindow("terminal");
    collapseSidesForNarrowWindow();
    expect(useToolWindowLayout.getState().maximized).toBe("bottom");
    expect(isToolWindowVisible("terminal")).toBe(true);
  });
});

describe("remember size for each tool window", () => {
  const remember = (on: boolean) =>
    useProject.setState({ settings: { appearance: { rememberToolWindowSizes: on } } } as never);
  afterEach(() => remember(false));

  it("restores each window's own size when switching on a side", () => {
    remember(true);
    showToolWindow("terminal");
    setToolWindowSize("bottom", 200);
    showToolWindow("problems");
    setToolWindowSize("bottom", 400);
    showToolWindow("terminal");
    expect(useToolWindowLayout.getState().sizes.bottom).toBe(200);
    showToolWindow("problems");
    expect(useToolWindowLayout.getState().sizes.bottom).toBe(400);
    // Kept after a hide, across a reload, and in a saved layout.
    hideToolWindow("problems");
    showToolWindow("terminal");
    loadToolWindowLayout("/work/a");
    showToolWindow("problems");
    expect(useToolWindowLayout.getState().sizes.bottom).toBe(400);
    expect(toolWindowLayoutSnapshot().windowSizes).toEqual({ terminal: 200, problems: 400 });
  });

  it("keeps one shared size per side when off", () => {
    showToolWindow("terminal");
    setToolWindowSize("bottom", 200);
    showToolWindow("problems");
    setToolWindowSize("bottom", 400);
    showToolWindow("terminal");
    expect(useToolWindowLayout.getState().sizes.bottom).toBe(400);
    expect(useToolWindowLayout.getState().windowSizes).toEqual({});
  });
});

describe("hide open tool windows on shortcut", () => {
  const setToggleOnShortcut = (on: boolean) =>
    useProject.setState({ settings: { appearance: { toggleToolWindowsOnShortcut: on } } } as never);
  afterEach(() => setToggleOnShortcut(false));

  it("hides a visible unfocused tool window in one stroke without stealing focus when enabled", () => {
    setToggleOnShortcut(true);
    activateToolWindow("terminal");
    expect(isToolWindowVisible("terminal")).toBe(true);
    expect(useToolWindowLayout.getState().focusRequest?.id).toBe("terminal");

    // Focus moves to another tool window (e.g. Project); activating Terminal hides it immediately.
    setFocusedToolWindow("project");
    const seqBefore = useToolWindowLayout.getState().focusRequest!.seq;
    activateToolWindow("terminal");
    expect(isToolWindowVisible("terminal")).toBe(false);
    expect(useToolWindowLayout.getState().focused).toBe("project");
    expect(useToolWindowLayout.getState().focusRequest!.seq).toBe(seqBefore);

    // Activating again reopens and focuses Terminal.
    activateToolWindow("terminal");
    expect(isToolWindowVisible("terminal")).toBe(true);
    expect(useToolWindowLayout.getState().focusRequest?.id).toBe("terminal");
  });
});

describe("choose where tool windows open", () => {
  const setOpenIn = (on: boolean) =>
    useProject.setState({ settings: { appearance: { toolWindowOpenIn: on } } } as never);
  afterEach(() => setOpenIn(false));

  it("opens a window in its Open In area while its button stays in another group", () => {
    setOpenIn(true);
    moveToolWindow("terminal", "left");
    setToolWindowOpenIn("terminal", "bottom");
    showToolWindow("terminal");
    const s = useToolWindowLayout.getState();
    expect(s.visible.bottom).toBe("terminal");
    expect(s.visible.left).toBe("project");
    expect(s.placements.terminal).toMatchObject({ anchor: "left", split: false, openIn: "bottom" });
    expect(getContext()["toolWindow.terminal.visible"]).toBe(true);

    // Kept across a reload.
    loadToolWindowLayout("/work/a");
    expect(useToolWindowLayout.getState().placements.terminal).toMatchObject({ anchor: "left", openIn: "bottom" });
    expect(slotOfId("terminal")).toBe("bottom");
    expect(isToolWindowVisible("terminal")).toBe(true);

    // Moving the button doesn't move the panel.
    moveToolWindow("terminal", "left-split");
    expect(useToolWindowLayout.getState().placements.terminal).toMatchObject({
      anchor: "left",
      split: true,
      openIn: "bottom",
    });
    expect(useToolWindowLayout.getState().visible.bottom).toBe("terminal");
    expect(useToolWindowLayout.getState().visible["left-split"]).toBeNull();
  });

  it("moves a visible window when its Open In area changes, and back to its button's area when cleared", () => {
    setOpenIn(true);
    showToolWindow("terminal");
    setToolWindowOpenIn("terminal", "right");
    expect(useToolWindowLayout.getState().visible.right).toBe("terminal");
    expect(useToolWindowLayout.getState().visible.bottom).toBeNull();
    setToolWindowOpenIn("terminal", null);
    expect(useToolWindowLayout.getState().visible.bottom).toBe("terminal");
    expect(useToolWindowLayout.getState().placements.terminal).not.toHaveProperty("openIn");
  });

  it("ignores Open In while the setting is off, and moves shown windows when it changes", () => {
    disposers.push(installToolWindowLayoutSync());
    hideToolWindow("project");
    setOpenIn(true);
    moveToolWindow("terminal", "left");
    setToolWindowOpenIn("terminal", "bottom");
    showToolWindow("terminal");
    setOpenIn(false);
    expect(slotOfId("terminal")).toBe("left");
    expect(useToolWindowLayout.getState().visible.left).toBe("terminal");
    expect(isToolWindowVisible("terminal")).toBe(true);
    setOpenIn(true);
    expect(useToolWindowLayout.getState().visible.bottom).toBe("terminal");
  });

  it("restores a split side when the setting sends its maximized window back to its button", () => {
    disposers.push(installToolWindowLayoutSync());
    setOpenIn(true);
    moveToolWindow("problems", "right-split");
    showToolWindow("problems");
    setToolWindowOpenIn("terminal", "right");
    showToolWindow("terminal");
    toggleMaximizeToolWindow("terminal");
    expect(useToolWindowLayout.getState().maximized).toBe("right");

    setOpenIn(false);
    const state = useToolWindowLayout.getState();
    expect(state.visible).toMatchObject({ bottom: "terminal", "right-split": "problems" });
    expect(state.maximized).toBeNull();
    expect(state.maximizedWindows.terminal).toBeUndefined();
    expect(isToolWindowVisible("terminal")).toBe(true);
  });

  it("swaps two windows whose Open In areas are each other's", () => {
    setOpenIn(true);
    localStorage.setItem(
      "openidea.layout.v1:/work/b",
      JSON.stringify({
        v: 2,
        visible: { left: "terminal", bottom: "project" },
        placements: { terminal: { anchor: "left", openIn: "bottom" }, project: { anchor: "left", openIn: "left" } },
      }),
    );
    loadToolWindowLayout("/work/b");
    expect(useToolWindowLayout.getState().visible).toMatchObject({ left: "project", bottom: "terminal" });
  });

  it("forgets a window's maximized state when Open In moves it to another side", () => {
    setOpenIn(true);
    showToolWindow("terminal");
    toggleMaximizeToolWindow("terminal");
    expect(useToolWindowLayout.getState().maximizedWindows.terminal).toBe(true);
    setToolWindowOpenIn("terminal", "right");
    expect(useToolWindowLayout.getState().maximized).toBeNull();
    expect(useToolWindowLayout.getState().maximizedWindows.terminal).toBeUndefined();
  });

  it("restores a window hidden by Distraction Free Mode in the Open In area chosen meanwhile", () => {
    setOpenIn(true);
    showToolWindow("terminal");
    enterDistractionFreeLayout();
    setToolWindowOpenIn("terminal", "right");
    exitDistractionFreeLayout();
    expect(useToolWindowLayout.getState().visible.right).toBe("terminal");
    expect(useToolWindowLayout.getState().visible.bottom).toBeNull();
  });

  it("restores Hide All without the maximized state of a window moved to another side meanwhile", () => {
    setOpenIn(true);
    moveToolWindow("problems", "bottom-split");
    showToolWindow("problems");
    showToolWindow("terminal");
    toggleMaximizeToolWindow("terminal");
    hideAllToolWindows();
    hideAllToolWindows();
    // Nothing moved: the side stays maximized.
    expect(useToolWindowLayout.getState().maximized).toBe("bottom");
    hideAllToolWindows();
    setToolWindowOpenIn("terminal", "right");
    hideAllToolWindows();
    const s = useToolWindowLayout.getState();
    expect(s.visible.right).toBe("terminal");
    expect(s.visible["bottom-split"]).toBe("problems");
    expect(s.maximized).toBeNull();
    expect(s.maximizedWindows.terminal).toBeUndefined();
    expect(isToolWindowVisible("terminal")).toBe(true);
  });

  it("sets the Open In area through the toolwindow.openIn actions", async () => {
    const dispose = installToolWindowActions();
    try {
      setOpenIn(true);
      await executeAction(openInActionId("right"), "terminal");
      expect(useToolWindowLayout.getState().placements.terminal?.openIn).toBe("right");
      await executeAction(openInActionId(null), "terminal");
      expect(useToolWindowLayout.getState().placements.terminal).not.toHaveProperty("openIn");
    } finally {
      dispose();
    }
  });

  it("keeps a valid stored Open In area and drops an invalid one", () => {
    expect(sanitizePlacements({ terminal: { anchor: "left", openIn: "bottom" } })).toEqual({
      terminal: { anchor: "left", openIn: "bottom" },
    });
    expect(sanitizePlacements({ terminal: { anchor: "left", openIn: "top" } })).toEqual({
      terminal: { anchor: "left" },
    });
  });
});
