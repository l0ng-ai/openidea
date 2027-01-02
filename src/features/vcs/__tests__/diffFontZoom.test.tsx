import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _addEditor, _removeEditor, type EditorDocContext } from "@/editor/api";
import { registerEditorActions } from "@/editor/core/actions";
import { fontZoom as cmFontZoom, resetAllEditorsFontZoom } from "@/editor/core/cm/prefs";
import { useTabs } from "@/editor/core/controller";
import { closeTab, initialTabsState, openTab } from "@/editor/core/model/tabs";
import { executeAction, registerAction } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { EditorTabIdProvider, type EditorInput } from "@/workbench/contributions";

const texts: Record<string, string> = {
  HEAD: "const a = 1;\nconst b = 2;\n",
  abc123: "const a = 1;\nconst b = 3;\n",
};

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      fsProbe: () => Promise.resolve({ status: "ok", data: { size: 32, binary: false, tooLarge: false } }),
      vcsFileAt: (_path: string, rev: string) => Promise.resolve({ status: "ok", data: texts[rev] ?? "" }),
      fsReadText: () => Promise.resolve({ status: "ok", data: texts.abc123 }),
    },
  };
});

vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openFile: vi.fn(), openInput: vi.fn() }),
}));

import { CombinedDiffView } from "../CombinedDiff";
import { DiffEditor } from "../DiffEditor";
import { resetAllDiffFontZoom, stepDiffSurfaceFontZoom, useDiffFontZoom } from "../diffFontZoom";
import { compareThreeTexts, ThreePaneDiff } from "../ThreePaneDiff";

function makeDiffInput(key: string, mode?: "split" | "unified"): EditorInput {
  return {
    kind: "diff",
    key,
    data: {
      path: `/p/${key}.ts`,
      left: { type: "rev", rev: "HEAD" },
      right: { type: "rev", rev: "abc123" },
      ...(mode ? { mode } : {}),
    },
  } as unknown as EditorInput;
}

function cmZooms(container: ParentNode): number[] {
  return [...container.querySelectorAll<HTMLElement>(".cm-editor")].map((el) => {
    const view = EditorView.findFromDOM(el);
    return view?.state.field(cmFontZoom, false) ?? Number.NaN;
  });
}

function keydown(target: EventTarget, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

describe("diff review font zoom", () => {
  const disposers: Array<() => void> = [];
  const extraViews: EditorView[] = [];
  const prevOs = usePlatform.getState().os;
  const prevKeymap = useKeymap.getState();
  const prevTabs = useTabs.getState();

  beforeEach(() => {
    localStorage.removeItem("openidea.vcs.diffOptions");
    resetAllEditorsFontZoom();
    resetAllDiffFontZoom();
    usePlatform.setState({ os: "macos" });
    useKeymap.setState({ preset: "intellij-macos", overrides: {}, extensions: {} });
    useTabs.setState(initialTabsState(), true);
    useProject.setState({ settings: { editor: { fontSize: 13 } } as never });
    useContextKeys.setState({ projectOpen: true });
    disposers.push(registerEditorActions(), installKeyboardDispatcher());
  });

  afterEach(() => {
    cleanup();
    for (const view of extraViews.splice(0)) view.destroy();
    for (const dispose of disposers.splice(0).reverse()) dispose();
    resetAllEditorsFontZoom();
    resetAllDiffFontZoom();
    usePlatform.setState({ os: prevOs });
    useKeymap.setState(prevKeymap);
    useTabs.setState(prevTabs, true);
    useProject.setState({ settings: null });
    useContextKeys.setState({}, true);
  });

  it("scales both side-by-side panes via keymap font-size actions and keeps zoom when switching to unified view", async () => {
    useKeymap.setState({ preset: "eclipse-macos", overrides: {}, extensions: {} });
    const { container } = render(
      <EditorTabIdProvider value="diff-tab-1">
        <DiffEditor input={makeDiffInput("a", "split")} />
      </EditorTabIdProvider>,
    );

    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(2));
    const panes = [...container.querySelectorAll<HTMLElement>(".cm-editor")];
    const leftContent = panes[0]!.querySelector<HTMLElement>(".cm-content")!;
    leftContent.focus();

    await act(async () => {
      keydown(leftContent, { key: "=", code: "Equal", metaKey: true });
    });
    expect(cmZooms(container)).toEqual([1, 1]);
    expect(panes[0]!.style.getPropertyValue("--openidea-editor-font-size")).toContain("+ 1px");
    expect(panes[1]!.style.getPropertyValue("--openidea-editor-font-size")).toContain("+ 1px");

    await act(async () => {
      keydown(leftContent, { key: "=", code: "Equal", metaKey: true });
      keydown(leftContent, { key: "-", code: "Minus", metaKey: true });
    });
    expect(cmZooms(container)).toEqual([1, 1]);

    // Switching from side-by-side to unified preserves the diff's font zoom.
    fireEvent.click(screen.getByRole("button", { name: "Viewer" }));
    fireEvent.click(screen.getByRole("option", { name: "Unified viewer" }));
    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(1));
    expect(cmZooms(container)).toEqual([1]);

    const unifiedContent = container.querySelector<HTMLElement>(".cm-content")!;
    unifiedContent.focus();
    await act(async () => {
      keydown(unifiedContent, { key: "=", code: "Equal", metaKey: true });
    });
    expect(cmZooms(container)).toEqual([2]);
  });

  it("respects custom keymap overrides and does not claim unbound ⌘= / ⌘- strokes", async () => {
    const ideZoomIn = vi.fn();
    disposers.push(registerAction({ id: "view.zoomIn", title: "Zoom In IDE", run: ideZoomIn }));
    useKeymap.setState({
      preset: "vscode-macos",
      overrides: {
        "editor.increaseFontSize": ["Alt+Shift+."],
        "editor.decreaseFontSize": ["Alt+Shift+,"],
      },
      extensions: {},
    });

    const { container } = render(
      <EditorTabIdProvider value="diff-tab-keys">
        <DiffEditor input={makeDiffInput("keys", "split")} />
      </EditorTabIdProvider>,
    );

    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(2));
    const content = container.querySelector<HTMLElement>(".cm-content")!;
    content.focus();

    // ⌘= belongs to view.zoomIn in vscode-macos and must not be hijacked by the diff viewer.
    await act(async () => {
      keydown(content, { key: "=", code: "Equal", metaKey: true });
    });
    expect(cmZooms(container)).toEqual([0, 0]);
    expect(ideZoomIn).toHaveBeenCalledTimes(1);

    // Configured keymap bindings for editor.increaseFontSize / decreaseFontSize zoom the diff.
    await act(async () => {
      keydown(content, { key: ">", code: "Period", altKey: true, shiftKey: true });
    });
    expect(cmZooms(container)).toEqual([1, 1]);

    await act(async () => {
      keydown(content, { key: "<", code: "Comma", altKey: true, shiftKey: true });
    });
    expect(cmZooms(container)).toEqual([0, 0]);
  });

  it("clamps zoom to -6..36 on Windows/Linux keymap presets", async () => {
    usePlatform.setState({ os: "linux" });
    useKeymap.setState({ preset: "eclipse-windows", overrides: {}, extensions: {} });

    const { container } = render(
      <EditorTabIdProvider value="diff-tab-win">
        <DiffEditor input={makeDiffInput("win", "split")} />
      </EditorTabIdProvider>,
    );

    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(2));
    const content = container.querySelector<HTMLElement>(".cm-content")!;
    content.focus();

    await act(async () => {
      keydown(content, { key: "=", code: "Equal", ctrlKey: true });
    });
    expect(cmZooms(container)).toEqual([1, 1]);

    act(() => {
      stepDiffSurfaceFontZoom("tab:diff-tab-win", 100);
    });
    expect(cmZooms(container)).toEqual([36, 36]);

    await act(async () => {
      keydown(content, { key: "-", code: "Minus", ctrlKey: true });
    });
    expect(cmZooms(container)).toEqual([35, 35]);

    act(() => {
      stepDiffSurfaceFontZoom("tab:diff-tab-win", -100);
    });
    expect(cmZooms(container)).toEqual([-6, -6]);
  });

  it("follows wheelZoomScope ('active' per tab by default, or 'all' synced across diffs and editors)", async () => {
    const codeView = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "const x = 1;", extensions: [cmFontZoom] }),
    });
    const codeCtx: EditorDocContext = {
      doc: 1,
      path: "/p/code.ts",
      language: "typescript",
      uiMode: null,
      readOnly: false,
    };
    const handle = { view: codeView, ctx: codeCtx };
    _addEditor(handle);
    extraViews.push(codeView);
    disposers.push(() => _removeEditor(handle));

    const { container } = render(
      <div>
        <div data-testid="first">
          <EditorTabIdProvider value="tab-first">
            <DiffEditor input={makeDiffInput("first", "split")} />
          </EditorTabIdProvider>
        </div>
        <div data-testid="second">
          <EditorTabIdProvider value="tab-second">
            <DiffEditor input={makeDiffInput("second", "split")} />
          </EditorTabIdProvider>
        </div>
      </div>,
    );

    const first = screen.getByTestId("first");
    const second = screen.getByTestId("second");
    await waitFor(() => {
      expect(first.querySelectorAll(".cm-editor")).toHaveLength(2);
      expect(second.querySelectorAll(".cm-editor")).toHaveLength(2);
    });

    const firstContent = first.querySelector<HTMLElement>(".cm-content")!;
    firstContent.focus();
    await act(() => executeAction("editor.increaseFontSize"));
    await act(() => executeAction("editor.increaseFontSize"));
    expect(cmZooms(first)).toEqual([2, 2]);
    expect(cmZooms(second)).toEqual([0, 0]);
    expect(codeView.state.field(cmFontZoom)).toBe(0);

    await act(() => executeAction("editor.resetFontSize"));
    expect(cmZooms(first)).toEqual([0, 0]);

    // Under wheelZoomScope: "all", zooming a diff syncs across all diffs and regular editors.
    act(() => {
      useProject.setState({ settings: { editor: { fontSize: 13, general: { wheelZoomScope: "all" } } } } as never);
    });
    firstContent.focus();
    await act(() => executeAction("editor.increaseFontSize"));
    expect(cmZooms(first)).toEqual([1, 1]);
    expect(cmZooms(second)).toEqual([1, 1]);
    expect(codeView.state.field(cmFontZoom)).toBe(1);

    await act(() => executeAction("editor.resetFontSize"));
    expect(cmZooms(first)).toEqual([0, 0]);
    expect(cmZooms(second)).toEqual([0, 0]);
    expect(codeView.state.field(cmFontZoom)).toBe(0);
    expect(container.querySelectorAll(".cm-editor")).toHaveLength(4);
  });

  it("zooms all panes on ⌘/Ctrl+wheel only when editor.general.wheelZoom is enabled", async () => {
    const { container } = render(
      <EditorTabIdProvider value="diff-tab-wheel">
        <DiffEditor input={makeDiffInput("wheel", "split")} />
      </EditorTabIdProvider>,
    );

    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(2));
    const content = container.querySelector<HTMLElement>(".cm-content")!;

    act(() => {
      content.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, metaKey: true, deltaY: -100 }));
    });
    expect(cmZooms(container)).toEqual([0, 0]);

    act(() => {
      useProject.setState({ settings: { editor: { fontSize: 13, general: { wheelZoom: true } } } } as never);
    });
    act(() => {
      content.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, metaKey: true, deltaY: -100 }));
    });
    expect(cmZooms(container)).toEqual([1, 1]);
  });

  it("zooms CombinedDiffView blocks together without double-stepping and cleans up when its tab closes", async () => {
    const items = [
      { key: "k1", data: makeDiffInput("f1", "split").data as never },
      { key: "k2", data: makeDiffInput("f2", "split").data as never },
    ];
    const init = initialTabsState();
    const opened = openTab(init, init.activePane, makeDiffInput("combined", "split"));
    useTabs.setState(opened.state, true);

    const { container } = render(
      <EditorTabIdProvider value={opened.tabId}>
        <CombinedDiffView items={items} tabKey="combined-tab" />
      </EditorTabIdProvider>,
    );

    await waitFor(() => expect(container.querySelectorAll(".cm-editor").length).toBeGreaterThanOrEqual(2));
    const content = container.querySelector<HTMLElement>(".cm-content")!;
    content.focus();

    await act(() => executeAction("editor.increaseFontSize"));
    const zooms = cmZooms(container);
    expect(zooms.length).toBeGreaterThanOrEqual(2);
    expect(zooms.every((z) => z === 1)).toBe(true);
    expect(useDiffFontZoom.getState().bySurface[`tab:${opened.tabId}`]).toBe(1);

    // Closing the tab cleans up its diff font zoom entry without needing onTabClose wiring.
    act(() => {
      useTabs.setState(closeTab(useTabs.getState(), init.activePane, opened.tabId), true);
    });
    expect(useDiffFontZoom.getState().bySurface[`tab:${opened.tabId}`]).toBeUndefined();
  });

  it("scales all three panes of ThreePaneDiff together and cleans up ephemeral non-tab surfaces on unmount", async () => {
    const model = compareThreeTexts(["a\n", "b\n", "c\n"]);
    const { container, unmount } = render(
      <ThreePaneDiff path="/p/three.ts" labels={["HEAD", "Staged", "Local"]} model={model} />,
    );

    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(3));
    const content = container.querySelector<HTMLElement>(".cm-content")!;
    content.focus();

    await act(() => executeAction("editor.increaseFontSize"));
    await act(() => executeAction("editor.increaseFontSize"));
    expect(cmZooms(container)).toEqual([2, 2, 2]);
    expect(Object.keys(useDiffFontZoom.getState().bySurface)).toHaveLength(1);

    await act(() => executeAction("editor.decreaseFontSize"));
    expect(cmZooms(container)).toEqual([1, 1, 1]);

    unmount();
    expect(useDiffFontZoom.getState().bySurface).toEqual({});
  });

  it("shows the Diff font zoom indicator in DiffEditor, jumps to editor.font#fontSize, and resets", async () => {
    const openedSettings = vi.fn();
    disposers.push(registerAction({ id: "file.settings", title: "Settings", run: ({ arg }) => openedSettings(arg) }));

    const { container } = render(
      <EditorTabIdProvider value="diff-indicator-tab">
        <DiffEditor input={makeDiffInput("ind", "split")} />
      </EditorTabIdProvider>,
    );

    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(2));
    const content = container.querySelector<HTMLElement>(".cm-content")!;
    content.focus();

    expect(screen.queryByRole("group", { name: "Diff font size" })).toBeNull();

    await act(() => executeAction("editor.increaseFontSize"));
    const indicator = screen.getByRole("group", { name: "Diff font size" });
    expect(indicator.textContent).toContain("14 px");

    fireEvent.click(screen.getByRole("button", { name: "Open Editor Settings" }));
    expect(openedSettings).toHaveBeenCalledWith("editor.font#fontSize");
    expect(screen.queryByRole("group", { name: "Diff font size" })).toBeNull();

    content.focus();
    await act(() => executeAction("editor.increaseFontSize"));
    expect(screen.getByRole("group", { name: "Diff font size" }).textContent).toContain("15 px");

    fireEvent.click(screen.getByRole("button", { name: "Reset Font Size" }));
    expect(cmZooms(container)).toEqual([0, 0]);
    expect(screen.queryByRole("group", { name: "Diff font size" })).toBeNull();
  });

  it("shows a single Diff font zoom indicator in CombinedDiffView without duplicating per-file editors", async () => {
    const items = [
      { key: "a", data: makeDiffInput("a", "split").data as never },
      { key: "b", data: makeDiffInput("b", "split").data as never },
    ];
    const { container } = render(
      <EditorTabIdProvider value="combined-indicator-tab">
        <CombinedDiffView items={items} tabKey="combined-indicator-tab" />
      </EditorTabIdProvider>,
    );

    await waitFor(() => expect(container.querySelectorAll(".cm-editor").length).toBeGreaterThanOrEqual(2));
    const content = container.querySelector<HTMLElement>(".cm-content")!;
    content.focus();

    await act(() => executeAction("editor.increaseFontSize"));
    const indicators = screen.getAllByRole("group", { name: "Diff font size" });
    expect(indicators).toHaveLength(1);
    expect(indicators[0]!.textContent).toContain("14 px");
  });
});
