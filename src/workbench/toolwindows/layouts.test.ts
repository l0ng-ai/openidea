import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getContext, setContext } from "@/platform/context";
import { executeAction } from "@/platform/actions";
import { registerToolWindow } from "../contributions";
import * as inputDialogs from "../inputDialogs";
import * as messages from "../messages";
import { installToolWindowActions } from "./actions";
import {
  _reloadLayouts,
  deleteLayout,
  installToolWindowLayoutsSync,
  layoutNames,
  loadProjectToolWindowLayout,
  renameLayout,
  restoreDefaultLayout,
  restoreLayout,
  saveCurrentLayout,
  saveLayout,
  useToolWindowLayouts,
} from "./layouts";
import {
  defaultLayoutSnapshot,
  hasStripeButton,
  hideToolWindow,
  isToolWindowVisible,
  moveToolWindow,
  placed,
  removeFromStripe,
  resetToolWindowLayout,
  setToolWindowSize,
  setToolWindowViewMode,
  showToolWindow,
  toolWindowLayoutSnapshot,
  useToolWindowLayout,
  viewModeOf,
} from "./store";

const Empty = () => null;
const services = {
  id: "services",
  title: "Services",
  icon: "terminal",
  anchor: "bottom",
  stripe: "onUse",
  component: Empty,
} as const;
let disposers: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  _reloadLayouts();
  resetToolWindowLayout();
  disposers = [
    registerToolWindow({ id: "project", title: "Project", icon: "folder", anchor: "left", component: Empty }),
    registerToolWindow({ id: "structure", title: "Structure", icon: "structure", anchor: "left", component: Empty }),
    registerToolWindow({ id: "terminal", title: "Terminal", icon: "terminal", anchor: "bottom", component: Empty }),
    registerToolWindow(services),
    installToolWindowLayoutsSync(),
    installToolWindowActions(),
  ];
  loadProjectToolWindowLayout("/work/a");
});

afterEach(() => disposers.forEach((d) => d()));

describe("tool window layouts", () => {
  it("restores the current layout, and saves changes into it", async () => {
    setContext("projectOpen", true);
    setToolWindowSize("bottom", 400);
    saveLayout("Custom 1");
    setToolWindowSize("bottom", 200);
    await executeAction("layout.restoreCurrent");
    expect(useToolWindowLayout.getState().sizes.bottom).toBe(400);

    expect(getContext().toolWindowLayoutActive).toBe(true);
    setToolWindowSize("bottom", 300);
    await executeAction("layout.saveCurrent");
    setToolWindowSize("bottom", 200);
    await executeAction("layout.restoreCurrent");
    expect(useToolWindowLayout.getState().sizes.bottom).toBe(300);
    expect(layoutNames()).toEqual(["Custom 1"]);

    // With no active layout it is the default one.
    restoreDefaultLayout();
    expect(getContext().toolWindowLayoutActive).toBe(false);
    const defaultBottom = useToolWindowLayout.getState().sizes.bottom;
    setToolWindowSize("bottom", 350);
    expect(saveCurrentLayout()).toBe(false);
    await executeAction("layout.restoreCurrent");
    expect(useToolWindowLayout.getState().sizes.bottom).toBe(defaultBottom);
    setContext("projectOpen", false);
  });

  it("saves and restores visible windows and sizes by name", () => {
    showToolWindow("structure");
    showToolWindow("terminal");
    setToolWindowSize("bottom", 400);
    saveLayout("Debugging");
    showToolWindow("project");
    setToolWindowSize("bottom", 200);

    expect(restoreLayout("Debugging")).toBe(true);
    expect(isToolWindowVisible("structure")).toBe(true);
    expect(isToolWindowVisible("terminal")).toBe(true);
    expect(useToolWindowLayout.getState().sizes.bottom).toBe(400);
    expect(useToolWindowLayouts.getState().active).toBe("Debugging");
    expect(restoreLayout("Missing")).toBe(false);
  });

  it("seeds a fresh project from the active layout, including stripe membership and order", async () => {
    saveLayout("Initial");
    saveLayout("Working");
    showToolWindow("services");
    moveToolWindow("services", "left", "project");
    hideToolWindow("services");
    showToolWindow("project");
    removeFromStripe("terminal");
    setToolWindowSize("left", 340);
    const saved = toolWindowLayoutSnapshot();
    setContext("projectOpen", true);
    try {
      await executeAction("layout.saveCurrent");
    } finally {
      setContext("projectOpen", false);
    }
    _reloadLayouts();

    loadProjectToolWindowLayout("/work/b");
    expect(toolWindowLayoutSnapshot()).toEqual(saved);
    expect(isToolWindowVisible("services")).toBe(false);
    const { placements, stripeButtons } = useToolWindowLayout.getState();
    expect(hasStripeButton(services, stripeButtons)).toBe(true);
    expect(stripeButtons.terminal).toBe(false);
    expect(placed(services, placements).anchor).toBe("left");
    expect([placements.services?.order, placements.project?.order]).toEqual([10, 20]);

    removeFromStripe("services");
    loadProjectToolWindowLayout("/work/c");
    expect(toolWindowLayoutSnapshot()).toEqual(saved);
    loadProjectToolWindowLayout("/work/b");
    expect(hasStripeButton(services, useToolWindowLayout.getState().stripeButtons)).toBe(false);
  });

  it("preserves an existing project layout and uses the built-in default when none is active", () => {
    setToolWindowSize("left", 420);
    const existing = toolWindowLayoutSnapshot();
    loadProjectToolWindowLayout("/work/b");
    setToolWindowSize("left", 300);
    saveLayout("Other");

    loadProjectToolWindowLayout("/work/a");
    expect(toolWindowLayoutSnapshot()).toEqual(existing);

    restoreDefaultLayout();
    setToolWindowSize("left", 340);
    loadProjectToolWindowLayout("/work/c");
    expect(toolWindowLayoutSnapshot()).toEqual(defaultLayoutSnapshot());
  });

  it("loads older active layouts without stripe choices using contribution defaults", () => {
    localStorage.setItem(
      "openidea.toolWindowLayouts.v1",
      JSON.stringify({ active: "Old", layouts: [{ name: "Old", layout: { sizes: { left: 340 } } }] }),
    );
    _reloadLayouts();

    loadProjectToolWindowLayout("/work/b");
    expect(useToolWindowLayout.getState().sizes.left).toBe(340);
    expect(useToolWindowLayout.getState().stripeButtons).toEqual({});
    expect(hasStripeButton(services, useToolWindowLayout.getState().stripeButtons)).toBe(false);
  });

  it("uses a layout selected in another window without changing the open project's layout", () => {
    setToolWindowSize("left", 320);
    saveLayout("Original");
    const key = "openidea.toolWindowLayouts.v1";
    localStorage.setItem(
      key,
      JSON.stringify({ active: "Other window", layouts: [{ name: "Other window", layout: { sizes: { left: 410 } } }] }),
    );
    window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));

    expect(useToolWindowLayout.getState().sizes.left).toBe(320);
    loadProjectToolWindowLayout("/work/b");
    expect(useToolWindowLayout.getState().sizes.left).toBe(410);
  });

  it("restores the default layout", () => {
    showToolWindow("terminal");
    restoreDefaultLayout();
    expect(isToolWindowVisible("terminal")).toBe(false);
    expect(isToolWindowVisible("project")).toBe(true);
  });

  it("saves view modes with a layout; the default layout docks and pins every window", () => {
    setToolWindowViewMode("project", "undock");
    saveLayout("Sliding");
    setToolWindowViewMode("project", "dockUnpinned");
    expect(restoreLayout("Sliding")).toBe(true);
    expect(viewModeOf("project")).toBe("undock");
    restoreDefaultLayout();
    expect(viewModeOf("project")).toBe("dockPinned");
  });

  it("replaces a layout of the same name, renames and deletes", () => {
    saveLayout("A");
    saveLayout("B");
    saveLayout("A");
    expect(layoutNames()).toEqual(["A", "B"]);
    expect(renameLayout("A", "B")).toBe(false);
    expect(renameLayout("A", " ")).toBe(false);
    expect(renameLayout("A", "C")).toBe(true);
    expect(layoutNames()).toEqual(["C", "B"]);
    expect(useToolWindowLayouts.getState().active).toBe("C");
    deleteLayout("C");
    expect(layoutNames()).toEqual(["B"]);
    expect(useToolWindowLayouts.getState().active).toBeNull();
  });

  it("persists across reloads and ignores malformed entries", () => {
    saveLayout("Kept");
    _reloadLayouts();
    expect(layoutNames()).toEqual(["Kept"]);
    localStorage.setItem(
      "openidea.toolWindowLayouts.v1",
      JSON.stringify({ layouts: [{ name: "" }, { nope: 1 }, { name: "X", layout: 5 }] }),
    );
    _reloadLayouts();
    expect(layoutNames()).toEqual(["X"]);
  });

  it("restores by name through the action (Window › Tool Window Layouts items)", async () => {
    expect(getContext().toolWindowLayoutsSaved).toBeFalsy();
    showToolWindow("terminal");
    saveLayout("Run");
    expect(getContext().toolWindowLayoutsSaved).toBe(true);
    restoreDefaultLayout();
    setContext("projectOpen", true);
    await executeAction("layout.restore", "Run");
    setContext("projectOpen", false);
    expect(isToolWindowVisible("terminal")).toBe(true);
  });

  it("renames and deletes the layout passed by its menu without opening the chooser", async () => {
    saveLayout("Focus");
    saveLayout("Review");
    const choose = vi.spyOn(inputDialogs, "chooseItem").mockResolvedValue(null);
    const prompt = vi.spyOn(inputDialogs, "promptInput").mockResolvedValue("Code review");
    const confirm = vi.spyOn(messages, "confirm").mockResolvedValue(true);
    try {
      await executeAction("layout.rename", "Review");
      expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ initial: "Review" }));
      expect(layoutNames()).toEqual(["Focus", "Code review"]);

      await executeAction("layout.delete", "Code review");
      expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: "Delete the layout 'Code review'?" }));
      expect(layoutNames()).toEqual(["Focus"]);
      expect(choose).not.toHaveBeenCalled();
    } finally {
      choose.mockRestore();
      prompt.mockRestore();
      confirm.mockRestore();
    }
  });
});
