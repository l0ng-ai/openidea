import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { executeAction } from "@/platform/actions";
import { getContext } from "@/platform/context";
import { dispatchForwardedKey, installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { notifyFocusElement } from "@/workbench/focus";
import { registerEditorKind } from "@/workbench/contributions";
import { registerEditorActions } from "../actions";
import { editorController, useTabs } from "../controller";
import { initialTabsState, nodeId, type LayoutNode } from "../model/tabs";
import { isMaximizedInSplit, MIN_SPLIT_SIZE, registerSplit } from "../splitSizes";
import { EditorAreaView } from "./EditorArea";

const ctrl = editorController();
let disposeActions: () => void;
let disposeKind: () => void;
let unregister: Array<() => void> = [];

beforeAll(() => {
  disposeActions = registerEditorActions();
  disposeKind = registerEditorKind({
    kind: "testIframeTab",
    title: (input) => input.key,
    component: ({ input }) => <iframe data-testid={`iframe-${input.key}`} title={input.key} />,
  });
  ctrl.start();
});

afterAll(() => {
  ctrl.stop();
  disposeKind();
  disposeActions();
});

afterEach(async () => {
  unregister.forEach((u) => u());
  unregister = [];
  await ctrl.closeEverything();
  useTabs.setState(initialTabsState(), true);
});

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

describe("EditorAreaView iframe split-pane focus", () => {
  it("updates activePane when focus enters a split pane's plugin iframe so editor.maximizeInSplit maximizes the clicked pane", async () => {
    await ctrl.openInput({ kind: "testIframeTab", key: "slack-left" }, { focus: false });
    await ctrl.openInput({ kind: "testIframeTab", key: "slack-right" }, { edge: "right", focus: true });

    const { getByTestId, unmount } = render(<EditorAreaView />);
    const root = useTabs.getState().layout as Extract<LayoutNode, { kind: "split" }>;
    const [leftPane, rightPane] = Object.keys(useTabs.getState().panes) as [string, string];
    stubSplit(root);

    // Initially the newly split right pane is active.
    expect(useTabs.getState().activePane).toBe(rightPane);

    // Clicking inside the left pane's sandboxed iframe reports focus via `notifyFocusElement`.
    const leftFrame = getByTestId("iframe-slack-left");
    const rightFrame = getByTestId("iframe-slack-right");
    notifyFocusElement(leftFrame);
    expect(useTabs.getState().activePane).toBe(leftPane);
    expect(getContext().editorFocus).toBe(true);

    // Maximize now maximizes the left pane (the clicked iframe), not the previous right pane.
    expect(await executeAction("editor.maximizeInSplit")).toBe(true);
    expect(isMaximizedInSplit(root, leftPane)).toBe(true);
    expect(isMaximizedInSplit(root, rightPane)).toBe(false);

    // Restore split, then click inside the right pane's iframe and maximize again.
    expect(await executeAction("editor.maximizeInSplit")).toBe(true);
    notifyFocusElement(rightFrame);
    expect(useTabs.getState().activePane).toBe(rightPane);
    expect(await executeAction("editor.maximizeInSplit")).toBe(true);
    expect(isMaximizedInSplit(root, rightPane)).toBe(true);
    expect(isMaximizedInSplit(root, leftPane)).toBe(false);

    // Focusing an iframe outside the editor area (e.g. a sidebar tool window) clears editorFocus.
    const external = document.createElement("iframe");
    document.body.appendChild(external);
    notifyFocusElement(external);
    expect(getContext().editorFocus).toBe(false);
    external.remove();

    unmount();
  });

  it("runs editor.maximizeInSplit from a forwarded shortcut inside a plugin iframe without ide.commands", async () => {
    const prevKeymap = useKeymap.getState();
    const uninstall = installKeyboardDispatcher(window);
    useKeymap.setState({ overrides: { "editor.maximizeInSplit": ["Ctrl+D"] } });
    try {
      await ctrl.openInput({ kind: "testIframeTab", key: "slack-left" }, { focus: false });
      await ctrl.openInput({ kind: "testIframeTab", key: "slack-right" }, { edge: "right", focus: true });

      const { getByTestId, unmount } = render(<EditorAreaView />);
      const root = useTabs.getState().layout as Extract<LayoutNode, { kind: "split" }>;
      const [leftPane, rightPane] = Object.keys(useTabs.getState().panes) as [string, string];
      stubSplit(root);

      const leftFrame = getByTestId("iframe-slack-left");
      notifyFocusElement(leftFrame);
      expect(useTabs.getState().activePane).toBe(leftPane);

      // First Ctrl+D forwarded from the restricted plugin iframe maximizes the clicked pane.
      dispatchForwardedKey(leftFrame, { key: "d", code: "KeyD", ctrlKey: true });
      await Promise.resolve();
      expect(isMaximizedInSplit(root, leftPane)).toBe(true);
      expect(isMaximizedInSplit(root, rightPane)).toBe(false);

      // Second Ctrl+D normalizes splits again.
      dispatchForwardedKey(leftFrame, { key: "d", code: "KeyD", ctrlKey: true });
      await Promise.resolve();
      expect(isMaximizedInSplit(root, leftPane)).toBe(false);
      expect(isMaximizedInSplit(root, rightPane)).toBe(false);

      unmount();
    } finally {
      uninstall();
      useKeymap.setState(prevKeymap);
    }
  });
});
