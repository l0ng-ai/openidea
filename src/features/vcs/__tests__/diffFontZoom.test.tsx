import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _addEditor, _removeEditor, type EditorDocContext } from "@/editor/api";
import { registerEditorActions } from "@/editor/core/actions";
import { fontZoom as cmFontZoom, resetAllEditorsFontZoom } from "@/editor/core/cm/prefs";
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
import { clearDiffTabFontZoom, resetAllDiffFontZoom, stepDiffSurfaceFontZoom, useDiffFontZoom } from "../diffFontZoom";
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

  beforeEach(() => {
    localStorage.removeItem("openidea.vcs.diffOptions");
    resetAllEditorsFontZoom();
    resetAllDiffFontZoom();
    usePlatform.setState({ os: "macos" });
    useKeymap.setState({ preset: "intellij-macos", overrides: {}, extensions: {} });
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
    useProject.setState({ settings: null });
    useContextKeys.setState({}, true);
  });

  it("scales both side-by-side panes with ⌘= / ⌘- and keeps zoom when switching to unified view", async () => {
    const { container } = render(
      <EditorTabIdProvider value="diff-tab-1">
        <DiffEditor input={makeDiffInput("a", "split")} />
      </EditorTabIdProvider>,
    );

    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(2));
    const panes = [...container.querySelectorAll<HTMLElement>(".cm-editor")];
    const leftContent = panes[0]!.querySelector<HTMLElement>(".cm-content")!;
    leftContent.focus();

    act(() => {
      keydown(leftContent, { key: "=", code: "Equal", metaKey: true });
    });
    expect(cmZooms(container)).toEqual([1, 1]);
    expect(panes[0]!.style.getPropertyValue("--openidea-editor-font-size")).toContain("+ 1px");
    expect(panes[1]!.style.getPropertyValue("--openidea-editor-font-size")).toContain("+ 1px");

    act(() => {
      keydown(leftContent, { key: "+", code: "Equal", metaKey: true, shiftKey: true });
      keydown(leftContent, { key: "+", code: "NumpadAdd", metaKey: true });
    });
    expect(cmZooms(container)).toEqual([3, 3]);

    act(() => {
      keydown(leftContent, { key: "-", code: "Minus", metaKey: true });
      keydown(leftContent, { key: "-", code: "NumpadSubtract", metaKey: true });
    });
    expect(cmZooms(container)).toEqual([1, 1]);

    // Switching from side-by-side to unified preserves the diff's font zoom.
    fireEvent.click(screen.getByRole("button", { name: "Unified Viewer" }));
    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(1));
    expect(cmZooms(container)).toEqual([1]);

    const unifiedContent = container.querySelector<HTMLElement>(".cm-content")!;
    unifiedContent.focus();
    act(() => {
      keydown(unifiedContent, { key: "=", code: "Equal", metaKey: true });
    });
    expect(cmZooms(container)).toEqual([2]);
  });

  it("uses Ctrl+= / Ctrl+- on Windows/Linux and clamps zoom to -6..36", async () => {
    usePlatform.setState({ os: "linux" });
    useKeymap.setState({ preset: "intellij-windows", overrides: {}, extensions: {} });

    const { container } = render(
      <EditorTabIdProvider value="diff-tab-win">
        <DiffEditor input={makeDiffInput("win", "split")} />
      </EditorTabIdProvider>,
    );

    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(2));
    const content = container.querySelector<HTMLElement>(".cm-content")!;
    content.focus();

    act(() => {
      keydown(content, { key: "=", code: "Equal", ctrlKey: true });
    });
    expect(cmZooms(container)).toEqual([1, 1]);

    act(() => {
      stepDiffSurfaceFontZoom("tab:diff-tab-win", 100);
    });
    expect(cmZooms(container)).toEqual([36, 36]);

    act(() => {
      keydown(content, { key: "-", code: "Minus", ctrlKey: true });
    });
    expect(cmZooms(container)).toEqual([35, 35]);

    act(() => {
      stepDiffSurfaceFontZoom("tab:diff-tab-win", -100);
    });
    expect(cmZooms(container)).toEqual([-6, -6]);
  });

  it("does not hijack ⌘0 or macOS Ctrl+-, and takes precedence over IDE view.zoomIn on ⌘=", async () => {
    const commitAction = vi.fn();
    const backAction = vi.fn();
    const ideZoomIn = vi.fn();
    disposers.push(
      registerAction({ id: "toolwindow.commit", title: "Commit", run: commitAction }),
      registerAction({ id: "navigate.back", title: "Back", run: backAction }),
      registerAction({ id: "view.zoomIn", title: "Zoom In IDE", run: ideZoomIn }),
    );
    useKeymap.setState({
      preset: "vscode-macos",
      overrides: { "toolwindow.commit": ["Meta+0"] },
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

    act(() => {
      keydown(content, { key: "=", code: "Equal", metaKey: true });
    });
    expect(cmZooms(container)).toEqual([1, 1]);
    expect(ideZoomIn).not.toHaveBeenCalled();

    act(() => {
      keydown(content, { key: "0", code: "Digit0", metaKey: true });
      keydown(content, { key: "-", code: "Minus", ctrlKey: true });
    });
    expect(cmZooms(container)).toEqual([1, 1]);
    expect(commitAction).toHaveBeenCalledTimes(1);
    expect(backAction).toHaveBeenCalledTimes(1);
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
    act(() => {
      keydown(firstContent, { key: "=", code: "Equal", metaKey: true });
    });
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

  it("zooms CombinedDiffView blocks together without double-stepping and cleans up tab state", async () => {
    const items = [
      { key: "k1", data: makeDiffInput("f1", "split").data as never },
      { key: "k2", data: makeDiffInput("f2", "split").data as never },
    ];
    const { container } = render(
      <EditorTabIdProvider value="combined-tab">
        <CombinedDiffView items={items} tabKey="combined-tab" />
      </EditorTabIdProvider>,
    );

    await waitFor(() => expect(container.querySelectorAll(".cm-editor").length).toBeGreaterThanOrEqual(2));
    const content = container.querySelector<HTMLElement>(".cm-content")!;
    content.focus();

    act(() => {
      keydown(content, { key: "=", code: "Equal", metaKey: true });
    });
    const zooms = cmZooms(container);
    expect(zooms.length).toBeGreaterThanOrEqual(2);
    expect(zooms.every((z) => z === 1)).toBe(true);

    clearDiffTabFontZoom("combined-tab");
    expect(useDiffFontZoom.getState().bySurface["tab:combined-tab"]).toBeUndefined();
  });

  it("scales all three panes of ThreePaneDiff together", async () => {
    const model = compareThreeTexts(["a\n", "b\n", "c\n"]);
    const { container } = render(
      <EditorTabIdProvider value="three-pane-tab">
        <ThreePaneDiff path="/p/three.ts" labels={["HEAD", "Staged", "Local"]} model={model} />
      </EditorTabIdProvider>,
    );

    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(3));
    const content = container.querySelector<HTMLElement>(".cm-content")!;
    content.focus();

    act(() => {
      keydown(content, { key: "=", code: "Equal", metaKey: true });
      keydown(content, { key: "=", code: "Equal", metaKey: true });
    });
    expect(cmZooms(container)).toEqual([2, 2, 2]);

    act(() => {
      keydown(content, { key: "-", code: "Minus", metaKey: true });
    });
    expect(cmZooms(container)).toEqual([1, 1, 1]);
  });
});
