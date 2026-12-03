import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { executeAction, getAction } from "@/platform/actions";
import { resolveActionId } from "@/features/vim/rc";
import { registerEditorActions } from "./actions";
import { editorController, useTabs } from "./controller";
import { initialTabsState, nodeId, type LayoutNode } from "./model/tabs";
import { isMaximizedInSplit, MIN_SPLIT_SIZE, registerSplit } from "./splitSizes";

const ctrl = editorController();
let dispose: () => void;
let unregister: Array<() => void> = [];
beforeAll(() => {
  dispose = registerEditorActions();
  ctrl.start();
});
afterAll(() => {
  ctrl.stop();
  dispose();
});
afterEach(async () => {
  unregister.forEach((u) => u());
  unregister = [];
  await ctrl.closeEverything();
  useTabs.setState(initialTabsState(), true);
});

/** A split group of `px` pixels that, like react-resizable-panels, keeps every panel at least `MIN_SPLIT_SIZE` wide. */
function stubSplit(node: Extract<LayoutNode, { kind: "split" }>, px = 1200) {
  const ids = node.children.map(nodeId);
  const min = (MIN_SPLIT_SIZE / px) * 100;
  let layout: Record<string, number> = Object.fromEntries(ids.map((id) => [id, 100 / ids.length]));
  const sizes = {
    getLayout: () => layout,
    setLayout: vi.fn((next: Record<string, number>) => {
      const clamped = Object.fromEntries(ids.map((id) => [id, Math.max(next[id]!, min)]));
      const big = ids.reduce((a, b) => (clamped[a]! >= clamped[b]! ? a : b));
      clamped[big] = 100 - ids.filter((id) => id !== big).reduce((sum, id) => sum + clamped[id]!, 0);
      layout = clamped;
    }),
    size: (id: string) => (layout[id]! * px) / 100,
  };
  unregister.push(registerSplit(node.id, sizes));
  return { sizes, layout: () => Object.values(layout).map(Math.round) };
}

const tabMenuLabel = (paneId: string) => {
  const tab = useTabs.getState().panes[paneId]!.tabs[0]!;
  const labels = ctrl.tabMenu(paneId, tab).map((i) => ("label" in i ? i.label : undefined));
  return labels.find((l) => l === "Maximize Editor" || l === "Normalize Splits");
};

async function twoGroups() {
  await ctrl.openFile("/Order.ts", { focus: false });
  await ctrl.openFile("/Payment.ts", { focus: false });
  expect(await executeAction("editor.splitAndMoveRight")).toBe(true);
  const s = useTabs.getState();
  return {
    root: s.layout as Extract<LayoutNode, { kind: "split" }>,
    left: Object.keys(s.panes)[0]!,
    right: s.activePane,
  };
}

describe("Window › Editor Tabs › Maximize Editor / Normalize Splits", () => {
  it("is IDEA's MaximizeEditorInSplit, in Window, only while the editor is split", () => {
    expect(getAction("editor.maximizeInSplit")).toMatchObject({
      title: "Maximize Editor / Normalize Splits",
      category: "Window",
      when: "editorSplit",
    });
    expect(resolveActionId("MaximizeEditorInSplit")).toBe("editor.maximizeInSplit");
  });

  it("maximizes the active group, then normalizes; the tab menu names the next step", async () => {
    const { root, left, right } = await twoGroups();
    const split = stubSplit(root);
    expect(tabMenuLabel(right)).toBe("Maximize Editor");
    expect(await executeAction("editor.maximizeInSplit")).toBe(true);
    expect(split.layout()).toEqual([10, 90]);
    expect(isMaximizedInSplit(useTabs.getState().layout, right)).toBe(true);
    expect(tabMenuLabel(right)).toBe("Normalize Splits");
    expect(tabMenuLabel(left)).toBe("Maximize Editor");
    expect(await executeAction("editor.maximizeInSplit")).toBe(true);
    expect(split.layout()).toEqual([50, 50]);
    expect(tabMenuLabel(right)).toBe("Maximize Editor");
  });

  it("maximizes again after a splitter is dragged, and normalizes a group dragged to its maximum", async () => {
    const { root, left, right } = await twoGroups();
    const split = stubSplit(root);
    await executeAction("editor.maximizeInSplit");
    split.sizes.setLayout({ [left]: 30, [right]: 70 });
    expect(isMaximizedInSplit(useTabs.getState().layout, right)).toBe(false);
    await executeAction("editor.maximizeInSplit");
    expect(split.layout()).toEqual([10, 90]);
    split.sizes.setLayout({ [left]: 95, [right]: 5 });
    expect(isMaximizedInSplit(useTabs.getState().layout, left)).toBe(true);
    ctrl.maximizeInSplit(left);
    expect(split.layout()).toEqual([50, 50]);
  });

  it("grows the group in every split around it and normalizes all of them, three-way splits included", async () => {
    useTabs.setState({
      ...initialTabsState(),
      layout: {
        kind: "split",
        id: "outer",
        dir: "row",
        children: [
          { kind: "pane", paneId: "a" },
          { kind: "pane", paneId: "b" },
          {
            kind: "split",
            id: "inner",
            dir: "column",
            children: [
              { kind: "pane", paneId: "c" },
              { kind: "pane", paneId: "d" },
            ],
          },
        ],
      },
    });
    const { layout } = useTabs.getState();
    const [, , innerNode] = (layout as Extract<LayoutNode, { kind: "split" }>).children;
    const outer = stubSplit(layout as Extract<LayoutNode, { kind: "split" }>);
    const inner = stubSplit(innerNode as Extract<LayoutNode, { kind: "split" }>);
    ctrl.maximizeInSplit("d");
    expect(outer.layout()).toEqual([10, 10, 80]);
    expect(inner.layout()).toEqual([10, 90]);
    expect(isMaximizedInSplit(layout, "d")).toBe(true);
    expect(isMaximizedInSplit(layout, "c")).toBe(false);
    ctrl.maximizeInSplit("a");
    expect(outer.layout()).toEqual([80, 10, 10]);
    expect(inner.layout()).toEqual([10, 90]);
    expect(isMaximizedInSplit(layout, "d")).toBe(false);
    ctrl.maximizeInSplit("a");
    expect(outer.layout()).toEqual([33, 33, 33]);
    expect(inner.layout()).toEqual([50, 50]);
  });

  it("counts a split that isn't mounted as not maximized, and a pane outside any split as never maximized", async () => {
    const { root, right } = await twoGroups();
    expect(isMaximizedInSplit(root, right)).toBe(false);
    expect(() => ctrl.maximizeInSplit(right)).not.toThrow();
    const single: LayoutNode = { kind: "pane", paneId: right };
    expect(isMaximizedInSplit(single, right)).toBe(false);
    expect(isMaximizedInSplit(root, "missing")).toBe(false);
  });

  it("stops reading a split once it is unregistered", async () => {
    const { root, right } = await twoGroups();
    stubSplit(root);
    await executeAction("editor.maximizeInSplit");
    expect(isMaximizedInSplit(root, right)).toBe(true);
    unregister.pop()!();
    expect(isMaximizedInSplit(root, right)).toBe(false);
  });

  it("in a split too small to grow anything, no group counts as maximized and the action changes nothing", async () => {
    const { root, left, right } = await twoGroups();
    const split = stubSplit(root, 240);
    expect(isMaximizedInSplit(root, left)).toBe(false);
    expect(isMaximizedInSplit(root, right)).toBe(false);
    expect(tabMenuLabel(right)).toBe("Maximize Editor");
    await executeAction("editor.maximizeInSplit");
    expect(split.layout()).toEqual([50, 50]);
  });

  it("leaves a split alone while its mounted panels differ from the layout's children", async () => {
    const { root, right } = await twoGroups();
    const stale = stubSplit({ ...root, children: [...root.children, { kind: "pane", paneId: "gone" }] });
    expect(() => ctrl.maximizeInSplit(right)).not.toThrow();
    expect(stale.sizes.setLayout).not.toHaveBeenCalled();
  });
});
