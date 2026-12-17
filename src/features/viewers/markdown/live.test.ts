import { EditorState } from "@codemirror/state";
import { BlockType, EditorView, type BlockInfo } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _emitEditorEvent, editorContributions, type EditorDocContext } from "@/editor/api";
import { fileInput, useTabs } from "@/editor/core/controller";
import { activateTab, closeTab, initialTabsState, openTab } from "@/editor/core/model/tabs";
import { useProject } from "@/platform/project";
import { installMarkdownSourceScroll, publishPreviewTop, registerMarkdownLiveSource, useLiveMarkdown } from "./live";

const ctx: EditorDocContext = { doc: 1, path: "/p/README.md", language: "markdown", uiMode: null, readOnly: false };

describe("Markdown source scroll", () => {
  let view: EditorView;
  let unregister: () => void;

  beforeEach(() => {
    unregister = registerMarkdownLiveSource();
    const contribution = editorContributions().find((item) => item.id === "viewers.markdownLive")!;
    view = new EditorView({
      state: EditorState.create({
        doc: "# Title\nA wrapped line\nMore text",
        extensions: contribution.extensions(ctx),
      }),
    });
    Object.defineProperties(view.scrollDOM, {
      clientHeight: { value: 100 },
      scrollHeight: { value: 500 },
    });
    vi.spyOn(view.scrollDOM, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 400, 100));
  });

  afterEach(() => {
    view.destroy();
    unregister();
    useLiveMarkdown.setState({}, true);
    vi.restoreAllMocks();
  });

  it("releases parsed preview source when the document closes, keeping the position", () => {
    const other = { ...useLiveMarkdown.getState()[ctx.path]!, previewTop: 52 };
    useLiveMarkdown.setState({ "/p/other.md": other });
    expect(useLiveMarkdown.getState()[ctx.path]?.text).toBe(view.state.doc);
    const before = useLiveMarkdown.getState()[ctx.path]!;
    _emitEditorEvent({ type: "docClosed", doc: ctx.doc, path: ctx.path });
    const kept = useLiveMarkdown.getState()[ctx.path];
    // The rendered text is dropped, but the scroll / zoom state survives for a reopen.
    expect(kept).toEqual({ ...before, text: expect.anything(), edit: null, find: null });
    expect((kept as { text: { length: number } }).text.length).toBe(0);
    expect(kept?.topLine).toBe(before.topLine);
    expect(kept?.previewTop).toBe(before.previewTop);
    expect(kept?.fontZoom).toBe(before.fontZoom);
    // A never-opened path gains nothing.
    expect(useLiveMarkdown.getState()["/p/none.md"]).toBeUndefined();
  });

  it("starts a reopened preview at the top when reading position restoration is disabled", () => {
    const previousSettings = useProject.getState().settings;
    const previousTabs = useTabs.getState();
    try {
      const initial = initialTabsState();
      const pane = initial.activePane;
      const first = openTab(initial, pane, fileInput(ctx.path));
      const second = openTab(first.state, pane, fileInput("/p/other.md"));
      useTabs.setState(second.state, true);
      publishPreviewTop(ctx.path, 320);
      useProject.setState({ settings: { languages: { markdown: { restoreReadingPosition: false } } } } as never);

      useTabs.setState(activateTab(second.state, pane, first.tabId), true);
      expect(useLiveMarkdown.getState()[ctx.path]?.previewTop).toBe(320);

      const closed = closeTab(useTabs.getState(), pane, first.tabId);
      useTabs.setState(closed, true);
      useTabs.setState(openTab(closed, pane, fileInput(ctx.path)).state, true);
      expect(useLiveMarkdown.getState()[ctx.path]?.previewTop).toBe(0);
    } finally {
      useProject.setState({ settings: previousSettings });
      useTabs.setState(previousTabs, true);
    }
  });

  function sourceBlock(lineNumber: number, top: number, height: number): BlockInfo {
    const { from, to, length } = view.state.doc.line(lineNumber);
    return {
      from,
      to,
      length,
      top,
      height,
      bottom: top + height,
      type: BlockType.Text,
      widget: null,
      widgetLineBreaks: 0,
    };
  }

  it("publishes progress within the visible line and tracks the source bottom", () => {
    vi.spyOn(view, "requestMeasure").mockImplementation((request) => {
      if (request) request.write?.(request.read(view), view);
    });
    vi.spyOn(view, "documentTop", "get").mockReturnValue(30);
    vi.spyOn(view, "lineBlockAtHeight").mockReturnValue(sourceBlock(2, 50, 40));
    const scroller = view.scrollDOM;
    const position = () => useLiveMarkdown.getState()[ctx.path];

    scroller.scrollTop = 75;
    scroller.dispatchEvent(new Event("scroll"));
    expect(view.lineBlockAtHeight).toHaveBeenCalledWith(70);
    expect(position()).toMatchObject({ topLine: 1.5, sourceAtEnd: false, scrollSeq: 1 });

    scroller.scrollTop = 399.5;
    scroller.dispatchEvent(new Event("scroll"));
    expect(position()).toMatchObject({ topLine: 1.5, sourceAtEnd: true, scrollSeq: 2 });

    scroller.scrollTop = 75;
    scroller.dispatchEvent(new Event("scroll"));
    expect(position()).toMatchObject({ topLine: 1.5, sourceAtEnd: false, scrollSeq: 3 });
  });

  it("weights the top visual row by the source characters in that wrap", () => {
    vi.spyOn(view, "requestMeasure").mockImplementation((request) => {
      if (request) request.write?.(request.read(view), view);
    });
    vi.spyOn(view, "inView", "get").mockReturnValue(true);
    vi.spyOn(view, "documentTop", "get").mockReturnValue(35);
    vi.spyOn(view, "lineWrapping", "get").mockReturnValue(true);
    vi.spyOn(view, "defaultLineHeight", "get").mockReturnValue(10);
    vi.spyOn(view, "lineBlockAtHeight").mockReturnValue(sourceBlock(2, 50, 30));
    const line = view.state.doc.line(2);
    vi.spyOn(view, "posAtCoords")
      .mockReturnValueOnce(line.from + 7)
      .mockReturnValueOnce(line.from + 9);
    view.scrollDOM.dispatchEvent(new Event("scroll"));
    expect(useLiveMarkdown.getState()[ctx.path]?.topLine).toBeCloseTo(1 + 8 / (line.length + 1));
  });

  it("measures a wheel jump that would expose an unrendered part of the source", () => {
    const block = sourceBlock(1, 0, 140);
    vi.spyOn(view, "documentTop", "get").mockReturnValue(100);
    vi.spyOn(view, "viewport", "get").mockReturnValue({ from: block.from, to: block.to });
    vi.spyOn(view, "viewportLineBlocks", "get").mockReturnValue([block]);
    const measure = vi.spyOn(view, "requestMeasure").mockImplementation(() => {});
    const lineAtHeight = vi.spyOn(view, "lineBlockAtHeight").mockReturnValue(block);
    const scrolled: [string, number][] = [];
    for (const side of ["scrollTop", "scrollLeft"] as const)
      Object.defineProperty(view.scrollDOM, side, {
        configurable: true,
        get: () => 0,
        set: (v: number) => scrolled.push([side, v]),
      });
    const dispose = installMarkdownSourceScroll(view.dom);
    const wheel = (init: WheelEventInit) =>
      view.contentDOM.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init }));

    try {
      expect(wheel({ deltaY: 10 })).toBe(true);
      expect(wheel({ deltaY: 100, ctrlKey: true })).toBe(true);
      expect(wheel({ deltaX: 100, deltaY: 10 })).toBe(true);
      expect(wheel({ deltaX: 3, deltaY: 100 })).toBe(false);
      expect(scrolled).toEqual([
        ["scrollLeft", 3],
        ["scrollTop", 100],
      ]);
      expect(measure).toHaveBeenCalledTimes(1);
      expect(lineAtHeight).toHaveBeenCalledExactlyOnceWith(100);
    } finally {
      dispose();
    }
  });
});
