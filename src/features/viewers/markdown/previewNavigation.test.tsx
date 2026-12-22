import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _addEditor, _removeEditor, editorContributions, type EditorDocContext } from "@/editor/api";
import { EditorController, editorController } from "@/editor/core/controller";
import { createMemoryBackend } from "@/editor/core/backend";
import { registerActions } from "@/platform/actions";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";
import { provideEditorService } from "@/workbench/contributions";
import { registerMarkdownLiveSource, useLiveMarkdown } from "./live";
import { MarkdownEditor } from "./MarkdownEditor";
import { useMarkdownModes } from "./modes";
import { previewElementForLine, previewLineAtClick } from "./previewNavigation";
import styles from "./Markdown.module.css";

const OTHER_MD = "# Other\n\nBody\n\n## Target\n\nDone\n";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const ipc = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...ipc,
    commands: { ...ipc.commands, fsReadText: (path: string) => ({ __testReadText: path }) },
    call: (request: unknown) => {
      const path = (request as { __testReadText?: string } | null)?.__testReadText;
      if (path === "/p/other.md") return Promise.resolve(OTHER_MD);
      return ipc.call(request as never);
    },
  };
});

const LINE = 10;

describe("previewLineAtClick & previewElementForLine", () => {
  it("resolves blocks, multi-line interpolation, list items, table rows, padding gaps, and ignores controls", () => {
    const root = document.createElement("div");
    root.innerHTML = `<div data-preview-blocks="">
      <div data-line="0" data-end-line="1"><h1>Title</h1></div>
      <div data-line="2" data-end-line="12"><pre><code>line 2\n...\nline 11</code></pre><button type="button">Copy</button></div>
      <div data-line="14" data-end-line="18">
        <table data-markdown-table="">
          <thead><tr><th>H</th></tr></thead>
          <tbody><tr><td>R1</td></tr><tr><td>R2</td></tr></tbody>
        </table>
      </div>
      <div data-line="20" data-end-line="24">
        <ul>
          <li data-markdown-line-offset="0">First</li>
          <li data-markdown-line-offset="2">Second</li>
        </ul>
      </div>
      <div data-line="26" data-end-line="29"><details><summary>Toggle</summary><p>Inside</p></details></div>
    </div>`;

    const mockRect = (el: Element, top: number, height: number) =>
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
        top,
        bottom: top + height,
        left: 0,
        right: 400,
        width: 400,
        height,
        x: 0,
        y: top,
        toJSON: () => {},
      });

    mockRect(root, 0, 500);
    const codeBlock = root.querySelector('[data-line="2"]')!;
    mockRect(codeBlock, 20, 100);
    const blocks = [
      { line: 0, endLine: 1, top: 0 },
      { line: 2, endLine: 12, top: 20 },
      { line: 14, endLine: 18, top: 140 },
      { line: 20, endLine: 24, top: 200 },
      { line: 26, endLine: 29, top: 260 },
    ];

    expect(previewLineAtClick(root, blocks, root.querySelector("h1"), 5, 30)).toBe(0);
    // Midpoint of a 10-line code block (lines 2..12) at clientY = 70 -> line 7.
    expect(previewLineAtClick(root, blocks, root.querySelector("code"), 70, 30)).toBe(7);
    // Button inside code block is ignored.
    expect(previewLineAtClick(root, blocks, root.querySelector("button"), 25, 30)).toBeNull();
    // Summary toggle is ignored, while content inside <details> still resolves.
    expect(previewLineAtClick(root, blocks, root.querySelector("summary"), 265, 30)).toBeNull();
    expect(previewLineAtClick(root, blocks, root.querySelector("details p"), 265, 30)).toBe(26);
    // Table rows map header -> 14, row 1 -> 16, row 2 -> 17.
    const rows = root.querySelectorAll("tr");
    expect(previewLineAtClick(root, blocks, rows[0]!.firstElementChild, 145, 30)).toBe(14);
    expect(previewLineAtClick(root, blocks, rows[1]!.firstElementChild, 160, 30)).toBe(16);
    expect(previewLineAtClick(root, blocks, rows[2]!.firstElementChild, 175, 30)).toBe(17);
    // List items map to exact data-markdown-line-offset lines.
    const items = root.querySelectorAll("li");
    mockRect(items[0]!, 200, 10);
    mockRect(items[1]!, 220, 10);
    expect(previewLineAtClick(root, blocks, items[0]!, 205, 30)).toBe(20);
    expect(previewLineAtClick(root, blocks, items[1]!, 225, 30)).toBe(22);
    // Click in blank gap falls back to previewLineAtOffset.
    expect(previewLineAtClick(root, blocks, root, 150, 30)).toBe(14);

    // previewElementForLine picks the most specific element (tr, li, or block).
    expect(previewElementForLine(root, 0)?.dataset.line).toBe("0");
    expect(previewElementForLine(root, 16)).toBe(rows[1]);
    expect(previewElementForLine(root, 22)).toBe(items[1]);
  });
});

describe("Markdown navigation history with mouse click and Option+Command+Left/Right", () => {
  const disposers: Array<() => void> = [];
  const offsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop")!;
  let ctrl: EditorController;

  const mdLines = [
    "# Intro",
    "",
    "[Jump to Deep](#deep)",
    "",
    "[Open Other](other.md#target)",
    "",
    ...Array.from({ length: 14 }, (_, i) => `Intro body ${i}`),
    "",
    "## Middle",
    "",
    ...Array.from({ length: 14 }, (_, i) => `Middle body ${i}`),
    "",
    "## Deep",
    "",
    ...Array.from({ length: 10 }, (_, i) => `Deep body ${i}`),
  ];
  const readmeText = mdLines.join("\n");
  const middleLine = mdLines.indexOf("## Middle");
  const deepLine = mdLines.indexOf("## Deep");
  const otherText = OTHER_MD;

  const pressOptionCmd = (
    arrow: "ArrowLeft" | "ArrowRight",
    target: Document | Element | Node | Window = document.activeElement ?? window,
  ) => {
    fireEvent.keyDown(target, {
      key: arrow,
      code: arrow,
      metaKey: true,
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
  };

  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetTop", {
      configurable: true,
      get(this: HTMLElement) {
        return Number(this.dataset.line ?? 0) * LINE;
      },
    });
  });
  afterAll(() => Object.defineProperty(HTMLElement.prototype, "offsetTop", offsetTop));

  beforeEach(() => {
    usePlatform.setState({ os: "macos" });
    useKeymap.setState({ preset: "intellij-macos", overrides: {}, extensions: {} });
    disposers.push(registerMarkdownLiveSource());
    ctrl = new EditorController(
      createMemoryBackend({
        "/p/README.md": readmeText,
        "/p/other.md": otherText,
      }),
    );
    ctrl.start();
    vi.spyOn(editorController(), "slotFor").mockImplementation((id) => ctrl.slotFor(id));
    disposers.push(() => ctrl.stop());
    provideEditorService({
      openFile: (path, opts) => ctrl.openFile(path, opts),
      openInput: (input, opts) => ctrl.openInput(input, opts),
      activePath: () => ctrl.activeSlot?.model.path ?? null,
      activeCursor: () => null,
      focus: () => ctrl.focus(),
      closePath: (path) => ctrl.closePath(path),
      saveAll: () => ctrl.manager.saveAll("explicit"),
      openTabs: () => [],
    });
    disposers.push(
      registerActions([
        { id: "navigate.back", title: "Back", category: "Navigate", run: () => ctrl.back() },
        { id: "navigate.forward", title: "Forward", category: "Navigate", run: () => ctrl.forward() },
      ]),
    );
    disposers.push(installKeyboardDispatcher(window));
  });

  afterEach(() => {
    cleanup();
    for (const dispose of disposers.splice(0).reverse()) dispose();
    useLiveMarkdown.setState({}, true);
    useMarkdownModes.setState({ byTab: {}, fallback: "split" });
    vi.restoreAllMocks();
  });

  async function mountMarkdownTab(path: string, mode: "preview" | "split" | "editor") {
    await ctrl.openFile(path, { focus: false });
    const slot = ctrl.activeSlot!;
    const editorHost = document.createElement("div");
    if (mode === "preview") editorHost.style.display = "none";
    slot.mount(editorHost);
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, [slot.tabId]: mode } })));

    const rendered = render(
      <div data-pane-id="pane1">
        <MarkdownEditor path={path} tabId={slot.tabId}>
          <div
            ref={(el) => {
              if (el && !el.contains(editorHost)) el.appendChild(editorHost);
            }}
          />
        </MarkdownEditor>
      </div>,
    );
    const preview = mode !== "editor" ? screen.getByRole("document", { name: "Markdown preview" }) : null;
    if (preview) {
      Object.defineProperty(preview, "scrollHeight", { configurable: true, value: mdLines.length * LINE });
    }
    return { slot, preview, ...rendered };
  }

  it("remembers mouse-clicked positions in Preview Only without yanking scroll and supports Option+Command+Left/Right", async () => {
    const { slot, preview } = await mountMarkdownTab("/p/README.md", "preview");
    expect(preview).not.toBeNull();
    preview!.focus();

    // Scroll to line 15, then click on "## Middle" (middleLine) in the viewport.
    preview!.scrollTop = 15 * LINE;
    fireEvent.scroll(preview!);
    const middleHeading = within(preview!).getByRole("heading", { name: "Middle" });
    fireEvent.click(middleHeading, { button: 0, clientY: 50 });

    expect(slot.caret().line).toBe(middleLine);
    // Clicking in Preview Only must not yank the scroll offset.
    expect(preview!.scrollTop).toBe(15 * LINE);

    // Scroll to line 30, then click on "## Deep" (deepLine).
    preview!.scrollTop = 30 * LINE;
    fireEvent.scroll(preview!);
    const deepHeading = within(preview!).getByRole("heading", { name: "Deep" });
    fireEvent.click(deepHeading, { button: 0, clientY: 60 });

    expect(slot.caret().line).toBe(deepLine);
    expect(preview!.scrollTop).toBe(30 * LINE);

    // A slight trackpad scroll nudge after clicking must not corrupt the remembered entry.
    preview!.scrollTop = 30 * LINE + 2;
    fireEvent.scroll(preview!);
    await new Promise((r) => setTimeout(r, 20));

    // Option+Command+Left -> navigates back to "## Middle", scrolls preview, and pulses target block.
    await act(async () => {
      pressOptionCmd("ArrowLeft", preview!);
    });
    await waitFor(() => expect(slot.caret().line).toBe(middleLine));
    expect(preview!.scrollTop).toBe(middleLine * LINE);
    expect(middleHeading.closest("[data-line]")?.classList.contains(styles.navPulse!)).toBe(true);

    // Option+Command+Left again -> navigates back to line 0 ("# Intro").
    await act(async () => {
      pressOptionCmd("ArrowLeft", preview!);
    });
    await waitFor(() => expect(slot.caret().line).toBe(0));
    expect(preview!.scrollTop).toBe(0);

    // Option+Command+Right -> navigates forward to "## Middle", then "## Deep".
    await act(async () => {
      pressOptionCmd("ArrowRight", preview!);
    });
    await waitFor(() => expect(slot.caret().line).toBe(middleLine));
    expect(preview!.scrollTop).toBe(middleLine * LINE);

    await act(async () => {
      pressOptionCmd("ArrowRight", preview!);
    });
    await waitFor(() => expect(slot.caret().line).toBe(deepLine));
    expect(preview!.scrollTop).toBe(deepLine * LINE);
  });

  it("keeps a text selection made in Preview Only by the gesture whose click ends it", async () => {
    const { slot, preview } = await mountMarkdownTab("/p/README.md", "preview");
    preview!.focus();
    const paragraph = within(preview!).getByText(/Middle body 3/);
    const text = paragraph.firstChild!;
    const selection = document.getSelection()!;

    // A drag that ends where it started (after auto-scrolling, say) selects without moving the click point.
    fireEvent.mouseDown(paragraph, { button: 0, clientX: 30, clientY: 50 });
    selection.selectAllChildren(paragraph);
    fireEvent.click(paragraph, { button: 0, clientX: 30, clientY: 50, detail: 1 });
    expect(slot.caret().line).toBe(0);
    expect(preview!.contains(selection.anchorNode)).toBe(true);
    expect(selection.toString()).toContain("Middle body 3");

    // A double-click selects a word.
    selection.collapse(text, 0);
    fireEvent.mouseDown(paragraph, { button: 0, clientX: 30, clientY: 50, detail: 2 });
    selection.setBaseAndExtent(text, 0, text, 6);
    fireEvent.click(paragraph, { button: 0, clientX: 30, clientY: 50, detail: 2 });
    expect(slot.caret().line).toBe(0);
    expect(selection.toString()).toBe("Middle");

    // Dragging over the same word again ends with the same selection, but the pointer moved.
    fireEvent.mouseDown(paragraph, { button: 0, clientX: 30, clientY: 50, detail: 1 });
    fireEvent.mouseMove(paragraph, { buttons: 1, clientX: 60, clientY: 50 });
    fireEvent.click(paragraph, { button: 0, clientX: 60, clientY: 50, detail: 1 });
    expect(slot.caret().line).toBe(0);
    expect(selection.toString()).toBe("Middle");

    // A plain click on that selection, which the browser collapses only after the click, records the line.
    fireEvent.mouseDown(paragraph, { button: 0, clientX: 30, clientY: 50, detail: 1 });
    fireEvent.click(paragraph, { button: 0, clientX: 30, clientY: 50, detail: 1 });
    expect(slot.caret().line).toBe(mdLines.indexOf("Middle body 0"));
  });

  it("records origin and destination when clicking an internal #anchor link and supports Back/Forward", async () => {
    const { slot, preview } = await mountMarkdownTab("/p/README.md", "preview");
    preview!.focus();

    const anchorHeading = within(preview!).getByRole("heading", { name: "Deep" });
    const scrollIntoView = vi.fn(() => {
      preview!.scrollTop = deepLine * LINE;
    });
    anchorHeading.scrollIntoView = scrollIntoView;

    fireEvent.click(within(preview!).getByText("Jump to Deep"), { button: 0 });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(ctrl.nav.entries.map((e) => e.line)).toEqual([2, deepLine]);
    expect(slot.caret().line).toBe(deepLine);

    // Option+Command+Left returns to the TOC link line (line 2), not line 0.
    await act(async () => {
      pressOptionCmd("ArrowLeft", preview!);
    });
    await waitFor(() => expect(slot.caret().line).toBe(2));
    expect(preview!.scrollTop).toBe(2 * LINE);

    // Option+Command+Right returns forward to "## Deep".
    await act(async () => {
      pressOptionCmd("ArrowRight", preview!);
    });
    await waitFor(() => expect(slot.caret().line).toBe(deepLine));
  });

  it("records the clicked link line before opening another file so Back returns to that link", async () => {
    const { preview } = await mountMarkdownTab("/p/README.md", "preview");
    preview!.focus();

    fireEvent.click(within(preview!).getByText("Open Other"), { button: 0 });
    await waitFor(() => expect(ctrl.activeSlot?.model.path).toBe("/p/other.md"));
    expect(ctrl.activeSlot?.caret().line).toBe(4);

    await act(async () => {
      pressOptionCmd("ArrowLeft", document.body);
    });
    await waitFor(() => expect(ctrl.activeSlot?.model.path).toBe("/p/README.md"));
    expect(ctrl.activeSlot?.caret().line).toBe(4);
  });

  it("in Split mode, a plain click in the preview leaves the source caret and scroll alone", async () => {
    const { slot, preview } = await mountMarkdownTab("/p/README.md", "split");
    expect(preview).not.toBeNull();
    const before = slot.caret().line;
    const scrollSpy = vi.spyOn(EditorView, "scrollIntoView");
    preview!.scrollTop = 180;

    fireEvent.click(within(preview!).getByRole("heading", { name: "Deep" }), { button: 0 });
    expect(slot.caret().line).toBe(before);
    expect(scrollSpy).not.toHaveBeenCalled();
    expect(preview!.scrollTop).toBe(180);
  });

  it("in Split mode, scrolling the preview scrolls the source to the same line without moving the caret (#12008)", async () => {
    const { slot, preview } = await mountMarkdownTab("/p/README.md", "split");
    const scrollSpy = vi.spyOn(EditorView, "scrollIntoView");
    const caretBefore = slot.caret().line;

    preview!.scrollTop = middleLine * LINE;
    fireEvent.scroll(preview!);
    await waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(1));
    expect(scrollSpy.mock.calls[0]![0]).toBe(slot.view!.state.doc.line(middleLine + 1).from);
    expect(slot.caret().line).toBe(caretBefore);
  });

  it("in Split mode, a preview scroll landing on the editor's current line does not bounce it (#12008)", async () => {
    const { preview } = await mountMarkdownTab("/p/README.md", "split");
    const scrollSpy = vi.spyOn(EditorView, "scrollIntoView");
    useLiveMarkdown.setState((s) => ({
      "/p/README.md": {
        ...s["/p/README.md"]!,
        topLine: 0,
        scrollSeq: (s["/p/README.md"]?.scrollSeq ?? 0) + 1,
      },
    }));

    preview!.scrollTop = 0;
    fireEvent.scroll(preview!);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(scrollSpy).not.toHaveBeenCalled();
  });

  it("in Editor Only mode, mouse-clicking positions records history and supports Option+Command+Left/Right", async () => {
    const { slot } = await mountMarkdownTab("/p/README.md", "editor");
    const view = slot.view!;

    act(() => {
      view.dispatch({
        selection: EditorSelection.cursor(view.state.doc.line(middleLine + 1).from),
        userEvent: "select.pointer",
      });
    });
    act(() => {
      view.dispatch({
        selection: EditorSelection.cursor(view.state.doc.line(deepLine + 1).from),
        userEvent: "select.pointer",
      });
    });
    expect(slot.caret().line).toBe(deepLine);

    await act(async () => {
      pressOptionCmd("ArrowLeft", view.contentDOM);
    });
    await waitFor(() => expect(slot.caret().line).toBe(middleLine));

    await act(async () => {
      pressOptionCmd("ArrowRight", view.contentDOM);
    });
    await waitFor(() => expect(slot.caret().line).toBe(deepLine));
  });

  it("falls back to editorsFor when slotFor is absent (standalone preview harnesses)", () => {
    const ctx: EditorDocContext = {
      doc: 99,
      path: "/p/standalone.md",
      language: "markdown",
      uiMode: null,
      readOnly: false,
    };
    const live = editorContributions().find((c) => c.id === "viewers.markdownLive")!;
    const view = new EditorView({
      state: EditorState.create({ doc: "# Top\n\nMiddle\n\n## End", extensions: [live.extensions(ctx)] }),
    });
    const handle = { view, ctx, tabId: "standalone-tab" };
    _addEditor(handle);
    vi.spyOn(editorController(), "slotFor").mockReturnValue(null);
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, "standalone-tab": "preview" } })));
    try {
      render(
        <MarkdownEditor path={ctx.path} tabId="standalone-tab">
          <div />
        </MarkdownEditor>,
      );
      fireEvent.click(screen.getByRole("heading", { name: "End" }), { button: 0 });
      expect(view.state.doc.lineAt(view.state.selection.main.head).number - 1).toBe(4);
    } finally {
      _removeEditor(handle);
      view.destroy();
    }
  });
});
