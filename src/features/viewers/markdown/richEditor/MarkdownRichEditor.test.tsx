import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Editor } from "@tiptap/react";
import { _addEditor, _removeEditor, type TextEditorHandle } from "@/editor/api";
import { useContextKeys } from "@/platform/context";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { imageUrl } from "../../previewImages";
import { PREVIEW_FIND_CURRENT_HIGHLIGHT, PREVIEW_FIND_HIGHLIGHT, SELECTION_MATCH_HIGHLIGHT } from "../highlight";
import { useLiveMarkdown } from "../live";
import { renderMermaidSvg } from "../mermaid";
import { PREVIEW_SOURCE_EDIT_DELAY } from "../previewTasks";
import { MarkdownRichEditor } from "./MarkdownRichEditor";

vi.mock("../mermaid", () => ({
  renderMermaidSvg: vi.fn(async (src: string) => ({
    svg: `<svg data-test-mermaid="1"><text>${src.trim()}</text></svg>`,
  })),
}));

vi.mock("../../previewImages", () => ({
  imageUrl: vi.fn(),
}));

const PATH = "/project/docs/guide.md";
const handles: TextEditorHandle[] = [];

function mountBackedEditor(initialDoc: string, readOnly = false) {
  const host = document.createElement("div");
  document.body.append(host);
  const view = new EditorView({
    state: EditorState.create({
      doc: initialDoc,
      extensions: [EditorState.readOnly.of(readOnly)],
    }),
    parent: host,
  });
  const handle: TextEditorHandle = {
    view,
    ctx: { doc: 1, path: PATH, language: "markdown", uiMode: "Markdown", readOnly },
    tabId: "tab-1",
  };
  _addEditor(handle);
  handles.push(handle);
  useLiveMarkdown.setState({
    [PATH]: {
      text: view.state.doc,
      topLine: 0,
      sourceAtEnd: false,
      scrollSeq: 0,
      fontZoom: 0,
      caretLine: 0,
      caretSeq: 0,
      previewTop: 0,
    },
  });
  const rendered = render(<MarkdownRichEditor path={PATH} filePath={PATH} tabId="tab-1" />);
  return { view, rendered };
}

afterEach(() => {
  cleanup();
  while (handles.length) {
    const h = handles.pop()!;
    _removeEditor(h);
    const parent = h.view.dom.parentElement;
    h.view.destroy();
    parent?.remove();
  }
  useLiveMarkdown.setState({}, true);
  useProject.setState({ settings: null });
  window.getSelection()?.removeAllRanges();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("MarkdownRichEditor (TipTap strictly-Markdown WYSIWYG)", () => {
  it("uses the editor's drawn Windows I-beam in Live Preview and keeps other platforms unchanged (#14301)", () => {
    const doc = "# Getting started\n\nSome text.\n";
    const os = usePlatform.getState().os;
    usePlatform.setState({ os: "windows" });
    try {
      const { rendered } = mountBackedEditor(doc);
      const prose = rendered.container.querySelector("[contenteditable='true']")!;
      expect(getComputedStyle(prose).cursor).toContain("url(");
      cleanup();
      usePlatform.setState({ os: "macos" });
      const other = mountBackedEditor(doc).rendered;
      const proseOther = other.container.querySelector("[contenteditable='true']")!;
      expect(proseOther.getAttribute("style")).toBeNull();
    } finally {
      usePlatform.setState({ os });
    }
  });

  it("renders rich Markdown without exposing raw syntax tokens and omits non-Markdown toolbar controls", () => {
    const doc = "# Getting started\n\nSome **bold** and *italic* text.\n";
    const { view, rendered } = mountBackedEditor(doc);

    const toolbar = screen.getByRole("toolbar", { name: "Markdown formatting" });
    expect(toolbar).toBeInTheDocument();

    // Strictly Markdown-only toolbar: no underline, highlight, text color, subscript, superscript, or paragraph alignment.
    expect(
      screen.queryByRole("button", { name: /Underline|Highlight|Superscript|Subscript|Text color|Justify/i }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Bold" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Italic" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Strikethrough" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Inline code" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Task list" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Insert Table" })).toBeInTheDocument();

    // Heading renders cleanly without `# ` syntax in the DOM.
    const h1 = rendered.container.querySelector("h1");
    expect(h1?.textContent).toBe("Getting started");
    expect(rendered.container.textContent).not.toContain("# Getting started");
    expect(rendered.container.textContent).not.toContain("**bold**");

    // Opening in Live Preview does not dirty or rewrite the backing document.
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("toggles task list checkboxes and syncs the updated GFM Markdown back to the backing CodeMirror document", async () => {
    const doc = "- [ ] Buy milk\n- [x] Ship PR\n";
    const { view, rendered } = mountBackedEditor(doc);

    const checkboxes = rendered.container.querySelectorAll<HTMLInputElement>(
      'ul[data-type="taskList"] input[type="checkbox"]',
    );
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]!.checked).toBe(false);
    expect(checkboxes[1]!.checked).toBe(true);

    act(() => {
      fireEvent.click(checkboxes[0]!);
    });

    await waitFor(() => {
      expect(view.state.doc.toString()).toBe("- [x] Buy milk\n- [x] Ship PR\n");
    });
  });

  it("renders KaTeX math, Mermaid diagrams, and data-URL images inline", async () => {
    const pixel = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
    const doc = [
      `Inline $x^2$ and ![dot](${pixel}).`,
      "",
      "$$",
      "E = mc^2",
      "$$",
      "",
      "```mermaid",
      "graph LR",
      "  A --> B",
      "```",
      "",
    ].join("\n");
    const { rendered } = mountBackedEditor(doc);

    await waitFor(() => {
      expect(rendered.container.querySelector('[data-md-math="inline"] .katex')).not.toBeNull();
      expect(rendered.container.querySelector('[data-md-math="display"] .katex')).not.toBeNull();
      const img = rendered.container.querySelector<HTMLImageElement>("img");
      expect(img?.alt).toBe("dot");
      expect(img?.getAttribute("src")).toBe(pixel);
      expect(rendered.container.querySelector('[data-test-mermaid="1"]')).not.toBeNull();
    });
  });

  it("keeps the current Mermaid SVG through debounce and a failed render", async () => {
    const first = "graph LR\nA --> B";
    const invalid = "graph LR\nA -->";
    const fixed = "graph LR\nA --> C";
    const { rendered } = mountBackedEditor(`\`\`\`mermaid\n${first}\n\`\`\`\n`);
    const svg = () => rendered.container.querySelector("svg[data-test-mermaid]");
    await waitFor(() => expect(svg()?.textContent).toBe(first));
    const original = svg();
    const { editor } = screen.getByLabelText("Rich Markdown editor") as HTMLElement & { editor: Editor };
    const edit = (before: string, after: string) =>
      act(() => editor.view.dispatch(editor.state.tr.insertText(after, 1, 1 + before.length)));
    vi.useFakeTimers();
    vi.mocked(renderMermaidSvg).mockResolvedValueOnce({ error: "Invalid diagram" });

    edit(first, invalid);
    await act(() => vi.advanceTimersByTimeAsync(PREVIEW_SOURCE_EDIT_DELAY - 1));
    expect(renderMermaidSvg).toHaveBeenCalledTimes(1);
    expect(svg()).toBe(original);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByRole("alert")).toHaveTextContent("Invalid diagram");
    expect(svg()).toBe(original);

    edit(invalid, fixed);
    expect(svg()).toBe(original);
    await act(() => vi.advanceTimersByTimeAsync(PREVIEW_SOURCE_EDIT_DELAY));
    expect(svg()?.textContent).toBe(fixed);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    { label: "Inline math TeX", initial: "Formula $x^2$.\n", updated: "Formula $y^3$.\n", mode: "inline" },
    { label: "Display math TeX", initial: "$$\nx^2\n$$\n", updated: "$$\ny^3\n$$\n", mode: "display" },
  ])(
    "focuses $label and keeps the last valid render until a new result is ready",
    async ({ label, initial, updated, mode }) => {
      const { view, rendered } = mountBackedEditor(initial);
      const equation = () => rendered.container.querySelector(`[data-md-math="${mode}"]`);
      const displayedSource = () => equation()?.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
      await waitFor(() => expect(displayedSource()).toBe("x^2"));
      vi.useFakeTimers();
      fireEvent.click(equation()!);

      const input = screen.getByLabelText<HTMLInputElement | HTMLTextAreaElement>(label);
      expect(input).toHaveFocus();
      expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(["x^2", 3, 3]);
      fireEvent.change(input, { target: { value: "\\frac{" } });
      await act(() => vi.advanceTimersByTimeAsync(PREVIEW_SOURCE_EDIT_DELAY));
      expect(displayedSource()).toBe("x^2");

      fireEvent.change(input, { target: { value: "y^3" } });
      await act(() => vi.advanceTimersByTimeAsync(PREVIEW_SOURCE_EDIT_DELAY - 1));
      expect(displayedSource()).toBe("x^2");
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(displayedSource()).toBe("y^3");

      fireEvent.keyDown(input, { key: "Escape" });
      expect(equation()?.closest("button")).toHaveFocus();
      fireEvent.click(equation()!);
      const reopened = screen.getByLabelText<HTMLInputElement | HTMLTextAreaElement>(label);
      expect(reopened.value).toBe("x^2");
      expect(displayedSource()).toBe("x^2");

      fireEvent.change(reopened, { target: { value: "y^3" } });
      fireEvent.keyDown(reopened, { key: "Enter", metaKey: mode === "display" });
      expect(equation()?.closest("button")).toHaveFocus();
      expect(view.state.doc.toString()).toBe(updated);
    },
  );

  it("loads a local relative image once without re-triggering imageUrl in a render loop", async () => {
    const svgDataUrl = "data:image/svg+xml;base64,PHN2Zy8+";
    const resolved = Promise.resolve(svgDataUrl);
    vi.mocked(imageUrl).mockReturnValue(resolved);

    const doc = "![Architecture](./diagram.svg)\n";
    const { rendered } = mountBackedEditor(doc);

    await waitFor(() => {
      const img = rendered.container.querySelector<HTMLImageElement>("img:not(.ProseMirror-separator)");
      expect(img?.alt).toBe("Architecture");
      expect(img?.getAttribute("src")).toBe(svgDataUrl);
    });

    // Allow any stray microtasks/effects to settle and ensure imageUrl is not re-invoked.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(imageUrl).toHaveBeenCalledTimes(1);
    expect(imageUrl).toHaveBeenCalledWith("/project/docs/diagram.svg");
  });

  it("renders a fallback once when a local relative image fails to load", async () => {
    vi.mocked(imageUrl).mockRejectedValue(new Error("ENOENT"));

    const doc = "![Missing](./missing.png)\n";
    const { rendered } = mountBackedEditor(doc);

    await waitFor(() => {
      expect(rendered.container.textContent).toContain("Missing (./missing.png)");
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(imageUrl).toHaveBeenCalledTimes(1);
    expect(imageUrl).toHaveBeenCalledWith("/project/docs/missing.png");
  });

  it("discards edited inline math on Escape even when blur fires right after", async () => {
    const doc = "Formula $x^2$.\n";
    const { view, rendered } = mountBackedEditor(doc);

    const math = await waitFor(() => {
      const el = rendered.container.querySelector<HTMLElement>('[data-md-math="inline"]');
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(math);

    const input = screen.getByLabelText("Inline math TeX");
    fireEvent.change(input, { target: { value: "y^3" } });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.blur(input);

    expect(view.state.doc.toString()).toBe(doc);
  });

  it("applies Preview Only natural-width sizing to SVG images in Live Preview", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1540 1112" width="1540" height="1112"></svg>';
    const svgDataUrl = `data:image/svg+xml;base64,${btoa(svg)}`;
    vi.mocked(imageUrl).mockReturnValue(Promise.resolve(svgDataUrl));

    const { rendered } = mountBackedEditor("![Sidecar](./arch.excalidraw.svg)\n");

    await waitFor(() => {
      const img = rendered.container.querySelector<HTMLImageElement>("img:not(.ProseMirror-separator)");
      expect(img?.getAttribute("src")).toBe(svgDataUrl);
      const wrap = img?.closest<HTMLElement>("[data-natural-width]");
      expect(wrap).not.toBeNull();
      expect(wrap?.style.getPropertyValue("--image-width")).toBe("1540px");
    });
  });

  it("previews a drag at the displayed zoom, cancels cleanly, and commits only on release", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"></svg>';
    vi.mocked(imageUrl).mockResolvedValue(`data:image/svg+xml;base64,${btoa(svg)}`);
    const source = '![Diagram](./flow.svg "Steps")\n';
    const { view } = mountBackedEditor(source);
    const handle = await screen.findByRole("slider", { name: "Image width (px)" });
    const image = screen.getByRole("img", { name: "Diagram" });
    const wrap = image.closest<HTMLElement>("[data-natural-width]")!;
    // The 800px original is fitted to a 400px column, then zoomed to 150%.
    vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 300));
    Object.defineProperty(image.closest("p")!, "clientWidth", { value: 400 });
    handle.style.setProperty("--markdown-zoom-scale", "1.5");
    handle.setPointerCapture = vi.fn();
    const start = { pointerId: 1, button: 0, clientX: 600, clientY: 300 };
    const end = { ...start, clientX: 450, clientY: 225 };

    fireEvent.pointerDown(handle, start);
    fireEvent.pointerMove(handle, end);
    expect(wrap.style.getPropertyValue("--image-width")).toBe("300px");
    expect(view.state.doc.toString()).toBe(source);
    fireEvent.pointerCancel(handle, end);
    expect(wrap.style.getPropertyValue("--image-width")).toBe("800px");
    expect(view.state.doc.toString()).toBe(source);

    fireEvent.pointerDown(handle, start);
    fireEvent.pointerMove(handle, { ...start, clientX: 900 });
    fireEvent.pointerUp(handle, { ...start, clientX: 900 });
    expect(view.state.doc.toString()).toBe(source);

    fireEvent.pointerDown(handle, start);
    fireEvent.pointerMove(handle, end);
    fireEvent.pointerUp(handle, end);
    expect(view.state.doc.toString()).toBe('<img src="./flow.svg" alt="Diagram" title="Steps" width="300">\n');
    expect(imageUrl).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(view.state.doc.toString()).toBe(source);
  });

  it("shows saved widths without enabling edits or loading remote images in read-only files", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"></svg>';
    vi.mocked(imageUrl).mockResolvedValue(`data:image/svg+xml;base64,${btoa(svg)}`);
    const source = [
      '<img src="diagram.svg" alt="Diagram" width="200">',
      "",
      '<img src="https://example.com/cover.png" alt="Cover" width="160">',
      "",
    ].join("\n");
    const { view } = mountBackedEditor(source, true);
    const image = await screen.findByRole("img", { name: "Diagram" });
    expect(image.closest<HTMLElement>("[data-natural-width]")?.style.getPropertyValue("--image-width")).toBe("200px");
    expect(screen.queryByRole("slider")).toBeNull();
    expect(screen.queryByRole("img", { name: "Cover" })).toBeNull();
    expect(screen.getByRole("button", { name: "Load image from example.com" })).toBeInTheDocument();
    expect(view.state.doc.toString()).toBe(source);
  });

  it("highlights matching occurrences when selecting a word in Live Preview according to highlightSelection", async () => {
    const doc = "Across yolo, mango, and ops.\n\nSee yolo/lib/blobfile and yolo/lib/boostedblob.\n";
    const { rendered } = mountBackedEditor(doc);

    const paragraphs = rendered.container.querySelectorAll("p");
    const firstText = paragraphs[0]?.firstChild;
    expect(firstText?.nodeType).toBe(Node.TEXT_NODE);

    const range = document.createRange();
    range.setStart(firstText!, 7);
    range.setEnd(firstText!, 11); // "yolo"
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
    });

    const registry = (globalThis as unknown as { CSS: { highlights: Map<string, Set<AbstractRange>> } }).CSS.highlights;
    expect(
      [...(registry.get(SELECTION_MATCH_HIGHLIGHT) ?? [])].map((r) => {
        const live = document.createRange();
        live.setStart(r.startContainer, r.startOffset);
        live.setEnd(r.endContainer, r.endOffset);
        return live.toString();
      }),
    ).toEqual(["yolo", "yolo"]);

    // Respects disabling editor.codeEditing.highlightSelection.
    act(() => {
      useProject.setState({ settings: { editor: { codeEditing: { highlightSelection: false } } } as never });
    });
    expect([...(registry.get(SELECTION_MATCH_HIGHLIGHT) ?? [])]).toEqual([]);
  });

  it("strips disallowed javascript: link hrefs when rendering and rejects them in the Link toolbar", async () => {
    const doc = "Check [bad](javascript:alert(1)) and [ok](https://example.com).\n";
    const { rendered } = mountBackedEditor(doc);

    await waitFor(() => {
      const anchors = [...rendered.container.querySelectorAll<HTMLAnchorElement>("a")];
      expect(anchors).toHaveLength(2);
      expect(anchors[0]!.getAttribute("href")).toBe("");
      expect(anchors[1]!.getAttribute("href")).toBe("https://example.com");
    });

    // Submitting a disallowed scheme via the toolbar popover leaves no javascript: link in the DOM.
    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    const urlInput = screen.getByLabelText("Link URL");
    fireEvent.change(urlInput, { target: { value: "javascript:alert(2)" } });
    fireEvent.keyDown(urlInput, { key: "Enter" });
    expect(rendered.container.querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it("disables formatting mutations in read-only mode", () => {
    const doc = "# Committed heading\n\nRead-only text.\n";
    mountBackedEditor(doc, true);

    expect(screen.getByRole("button", { name: "Bold" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Insert Table" })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "Rich Markdown editor" })).toHaveAttribute("aria-readonly", "true");
  });

  it("closes the heading dropdown on Escape and outside pointer down", () => {
    mountBackedEditor("Hello\n");

    const trigger = screen.getByRole("button", { name: "Text style" });
    fireEvent.click(trigger);
    expect(screen.getByRole("menu", { name: "Text style" })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Text style" })).not.toBeInTheDocument();

    fireEvent.click(trigger);
    expect(screen.getByRole("menu", { name: "Text style" })).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu", { name: "Text style" })).not.toBeInTheDocument();
  });

  it("restores the saved reading anchor on mount, follows layout settling, and yields to reader input", async () => {
    const doc = "# Title\n\nIntro paragraph.\n\n## Target\n\nBody paragraph.\n";
    let targetTop = 300;
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-markdown-rich-editor")) return new DOMRect(0, 0, 800, 400);
      if (this.className.includes("scroll")) return new DOMRect(0, 0, 800, 400);
      if (this.tagName === "H1")
        return new DOMRect(0, 16 - (this.closest('[class*="scroll"]')?.scrollTop ?? 0), 740, 40);
      if (this.tagName === "H2")
        return new DOMRect(0, targetTop - (this.closest('[class*="scroll"]')?.scrollTop ?? 0), 740, 32);
      if (this.tagName === "P") {
        const y = this.textContent?.includes("Intro") ? 80 : targetTop + 48;
        return new DOMRect(0, y - (this.closest('[class*="scroll"]')?.scrollTop ?? 0), 740, 24);
      }
      return origRect.call(this);
    });

    const host = document.createElement("div");
    document.body.append(host);
    const view = new EditorView({ state: EditorState.create({ doc }), parent: host });
    const handle: TextEditorHandle = {
      view,
      ctx: { doc: 1, path: PATH, language: "markdown", uiMode: "Markdown", readOnly: false },
      tabId: "tab-1",
    };
    _addEditor(handle);
    handles.push(handle);
    useLiveMarkdown.setState({
      [PATH]: {
        text: view.state.doc,
        topLine: 0,
        sourceAtEnd: false,
        scrollSeq: 0,
        fontZoom: 0,
        caretLine: 0,
        caretSeq: 0,
        previewTop: 280,
        previewAnchor: { line: 4, offset: -20 },
      },
    });

    const { container } = render(<MarkdownRichEditor path={PATH} filePath={PATH} tabId="tab-1" />);
    const scroller = container.querySelector<HTMLElement>('[class*="scroll"]')!;
    expect(scroller.scrollTop).toBe(280);

    // Content above the heading grows (e.g. an image or Mermaid diagram finishes loading).
    targetTop = 700;
    await act(async () => {
      useLiveMarkdown.setState((s) => ({ [PATH]: { ...s[PATH]!, fontZoom: 2 } }));
    });
    expect(scroller.scrollTop).toBe(680);

    // Reader interacts and scrolls; Live Preview publishes the new anchor and stops snapping back.
    await act(async () => {
      scroller.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      scroller.scrollTop = 720;
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(useLiveMarkdown.getState()[PATH]?.previewTop).toBe(720);
    expect(useLiveMarkdown.getState()[PATH]?.previewAnchor).toEqual({ line: 4, offset: 20 });

    targetTop = 900;
    await act(async () => {
      useLiveMarkdown.setState((s) => ({ [PATH]: { ...s[PATH]!, fontZoom: 3 } }));
    });
    expect(scroller.scrollTop).toBe(720);
  });

  it("flushes shifted block line numbers on unmount when edited without scrolling", async () => {
    const doc = "# Title\n\n## Target\n\nBody.\n";
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const scrollTop = this.closest<HTMLElement>('[class*="scroll"]')?.scrollTop ?? 0;
      if (this.className.includes("scroll")) return new DOMRect(0, 0, 800, 400);
      if (this.tagName === "H1") return new DOMRect(0, 16 - scrollTop, 740, 40);
      if (this.tagName === "H2") return new DOMRect(0, 400 - scrollTop, 740, 32);
      if (this.tagName === "P") {
        const y = this.textContent?.includes("Inserted") ? 100 : 460;
        return new DOMRect(0, y - scrollTop, 740, 24);
      }
      return new DOMRect(0, 0, 0, 0);
    });

    const { rendered } = mountBackedEditor(doc);
    const scroller = rendered.container.querySelector<HTMLElement>('[class*="scroll"]')!;
    await act(async () => {
      scroller.scrollTop = 380;
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(useLiveMarkdown.getState()[PATH]?.previewAnchor).toEqual({ line: 2, offset: -20 });

    // Insert a paragraph before `## Target` without scrolling.
    const { editor } = screen.getByLabelText("Rich Markdown editor") as HTMLElement & { editor: Editor };
    act(() => {
      const headingEnd = editor.state.doc.child(0).nodeSize;
      editor.commands.insertContentAt(headingEnd, {
        type: "paragraph",
        content: [{ type: "text", text: "Inserted" }],
      });
    });

    rendered.unmount();
    expect(useLiveMarkdown.getState()[PATH]?.previewAnchor).toEqual({ line: 4, offset: -20 });
  });
});

describe("untouched blocks in Live Preview", () => {
  const richEditor = () => (screen.getByLabelText("Rich Markdown editor") as HTMLElement & { editor: Editor }).editor;

  /** Runs an edit on the first node whose text is `text`, with the positions just inside it. */
  function editBlock(text: string, edit: (editor: Editor, from: number, to: number) => void) {
    const editor = richEditor();
    let found: [number, number] | undefined;
    editor.state.doc.descendants((node, pos) => {
      if (!found && node.isTextblock && node.textContent === text) found = [pos + 1, pos + 1 + node.content.size];
    });
    if (!found) throw new Error(`No block with the text ${text}`);
    const [from, to] = found;
    act(() => edit(editor, from, to));
  }

  const append = (text: string, suffix: string) =>
    editBlock(text, (editor, _from, to) => editor.view.dispatch(editor.state.tr.insertText(suffix, to)));

  const README = [
    "---",
    "title: Guide",
    "---",
    "Guide",
    "=====",
    "See https://example.com/a_b and `snake_case` or snake_case.",
    "",
    "",
    "* one",
    "* two",
    "",
    "| a | b |",
    "|---|:-:|",
    "| 1 | 2 |",
    "",
    "Edit me",
    "***",
    "> [!NOTE]",
    "> Mind the gap[^1].",
    "",
    "- plain",
    "- [ ] task",
    "",
    "- loose",
    "",
    "- list",
    "",
    "    indented code",
    "",
    "[^1]: A note",
    "",
    "",
  ].join("\n");

  it("writes only the edited block and keeps the rest of the file as it was", () => {
    const { view } = mountBackedEditor(README);
    append("Edit me", " now");
    expect(view.state.doc.toString()).toBe(README.replace("Edit me", "Edit me now"));
    append("Edit me now", "!");
    expect(view.state.doc.toString()).toBe(README.replace("Edit me", "Edit me now!"));
  });

  it("restores the source of a block when its edit is undone", () => {
    const { view } = mountBackedEditor(README);
    append("one", " more");
    expect(view.state.doc.toString()).toBe(README.replace("* one\n* two", "- one more\n- two"));
    act(() => void richEditor().commands.undo());
    expect(view.state.doc.toString()).toBe(README);
  });

  it("keeps the other blocks when one is split, added or deleted", () => {
    const { view } = mountBackedEditor(README);
    editBlock("Edit me", (editor, from) =>
      editor
        .chain()
        .setTextSelection(from + 4)
        .splitBlock()
        .run(),
    );
    expect(view.state.doc.toString()).toBe(README.replace("Edit me\n", "Edit\n\n me\n\n"));
    act(() => void richEditor().commands.undo());
    expect(view.state.doc.toString()).toBe(README);
    editBlock("Edit me", (editor, from, to) => editor.commands.deleteRange({ from: from - 1, to: to + 1 }));
    expect(view.state.doc.toString()).toBe(README.replace("Edit me\n", ""));
  });

  it("keeps the source of blocks loaded by a change made outside Live Preview", async () => {
    const { view } = mountBackedEditor("Old\n");
    await act(async () => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: README } });
      useLiveMarkdown.setState((s) => ({ [PATH]: { ...s[PATH]!, text: view.state.doc } }));
    });
    append("Edit me", " now");
    expect(view.state.doc.toString()).toBe(README.replace("Edit me", "Edit me now"));
  });

  /** Deletes the top-level blocks from `first` up to `end`. */
  function deleteBlocks(first: number, end: number) {
    const editor = richEditor();
    const starts: number[] = [];
    editor.state.doc.forEach((_node, offset) => starts.push(offset));
    const range = { from: starts[first]!, to: starts[end] ?? editor.state.doc.content.size };
    act(() => void editor.commands.deleteRange(range));
  }

  it.each(["[ref]: https://example.com", "> [ref]: https://example.com", "- [ref]: https://example.com"])(
    "writes reference links inline once their definition is deleted: %s",
    (definition) => {
      const { view } = mountBackedEditor(`* A [link][Ref]\n\n* * *\n\n${definition}\n`);
      deleteBlocks(2, 3);
      expect(view.state.doc.toString()).toBe("- A [link](https://example.com)\n\n* * *\n");
    },
  );

  it("keeps reference links whose definition gets another URL", () => {
    const { view } = mountBackedEditor("* A [link][ref]\n\n[ref]: https://example.com\n");
    const editor = richEditor();
    const pos = editor.state.doc.child(0).nodeSize;
    act(() => editor.view.dispatch(editor.state.tr.setNodeAttribute(pos, "raw", "[ref]: https://example.org")));
    expect(view.state.doc.toString()).toBe("* A [link][ref]\n\n[ref]: https://example.org\n");
  });

  it("does not turn a rule that becomes the first line into front matter", () => {
    const { view } = mountBackedEditor("Intro\n\n---\nNote: x\n---\n\nend\n");
    deleteBlocks(0, 1);
    expect(view.state.doc.toString()).toBe("***\nNote: x\n---\n\nend\n");
  });

  it.each([
    // A rewritten list whose first item is empty would underline the paragraph above it.
    { source: "Items\n* a\n* b\n", block: "a", expected: "Items\n\n- \n- b\n" },
    { source: "Items\n* a\n* b\n", block: "Items", expected: "\n\n* a\n* b\n" },
  ])("separates $block from its neighbor when emptying it would join them", ({ source, block, expected }) => {
    const { view } = mountBackedEditor(source);
    editBlock(block, (editor, from, to) => editor.view.dispatch(editor.state.tr.delete(from, to)));
    expect(view.state.doc.toString()).toBe(expected);
  });

  it.each([
    { edit: "deleted", expected: "    one\n\n```\ntwo\n```\n\nend\n" },
    { edit: "emptied", expected: "    one\n\n\n\n```\ntwo\n```\n\nend\n" },
  ])("keeps two indented code blocks apart when the text between them is $edit", ({ edit, expected }) => {
    const { view } = mountBackedEditor("    one\n\ntext\n\n    two\n\nend\n");
    const around = edit === "deleted" ? 1 : 0;
    editBlock("text", (editor, from, to) => editor.view.dispatch(editor.state.tr.delete(from - around, to + around)));
    expect(view.state.doc.toString()).toBe(expected);
  });

  it("keeps a list spaced out when an item is added to it", () => {
    const { view } = mountBackedEditor("- one\n\n- two\n");
    editBlock("two", (editor, _from, to) => editor.chain().setTextSelection(to).splitListItem("listItem").run());
    append("", "three");
    expect(view.state.doc.toString()).toBe("- one\n\n- two\n\n- three\n");
  });

  it("keeps the text of extra table cells when the table is edited", () => {
    const { view } = mountBackedEditor("| a |\n| --- |\n| 1 | lost |\n");
    append("1", "0");
    expect(view.state.doc.toString()).toBe("| a |\n| --- |\n| 10 | lost |\n");
    editBlock("10", (editor, _from, to) => editor.chain().setTextSelection(to).addRowAfter().run());
    act(() => void richEditor().commands.addColumnAfter());
    expect(view.state.doc.toString()).toBe("| a |  |\n| --- | --- |\n| 10 |  | lost |\n|  |  |\n");
  });

  it.each([
    ["| 1 | lost |", "| --- | --- |"],
    ["| 1 | | lost |", "| --- | --- | --- |"],
  ])("keeps a table whose new header has extra cells: %s", (header, delimiters) => {
    const { view } = mountBackedEditor(`| a |\n| --- |\n${header}\n| 2 |\n`);
    editBlock("a", (editor, from) => {
      const table = editor.state.doc.firstChild!;
      editor.view.dispatch(editor.state.tr.delete(from - 3, from - 3 + table.firstChild!.nodeSize));
    });
    expect(view.state.doc.toString()).toBe(`${header}\n${delimiters}\n| 2 |\n`);
  });

  it("writes a link inline when deleting its definition would leave it to a repeated one", () => {
    const { view } = mountBackedEditor("* A [link][ref]\n\n[ref]: a.md\n[ref]: b.md\n[ref]: c.md\n");
    deleteBlocks(1, 3);
    expect(view.state.doc.toString()).toBe("- A [link](a.md)\n\n[ref]: c.md\n");
  });

  it("escapes a typed footnote label but not one that was in the file", () => {
    const { view } = mountBackedEditor("Text[^1]\n");
    append("Text[^1]", "(aside) [^2]");
    expect(view.state.doc.toString()).toBe("Text[^1]&#40;aside) \\[^2]\n");
  });

  it("keeps the rest of a file that defines a link twice", () => {
    const source = "* A [link][ref]\n\nEdit me\n\n[ref]: a.md\n[ref]: b.md\n";
    const { view } = mountBackedEditor(source);
    append("Edit me", " now");
    expect(view.state.doc.toString()).toBe(source.replace("Edit me", "Edit me now"));
  });

  it("does not let a moved or added block absorb the code next to it", () => {
    const { view } = mountBackedEditor("1. a\n\n<!-- -->\n\n    code\n\n~~~\nopen");
    deleteBlocks(1, 2);
    expect(view.state.doc.toString()).toBe("1. a\n\n```\ncode\n```\n\n~~~\nopen");
    act(() => {
      const editor = richEditor();
      editor.commands.insertContentAt(editor.state.doc.content.size, {
        type: "paragraph",
        content: [{ type: "text", text: "after" }],
      });
    });
    expect(view.state.doc.toString()).toBe("1. a\n\n```\ncode\n```\n\n```\nopen\n```\n\nafter");
  });

  it("decorates short and long table cell tokens in Live Preview and updates live on edits", () => {
    const source = [
      "| Column | Type | Link |",
      "| --- | --- | --- |",
      "| `time` | `datetime` | [PR-42](https://example.com/pr/42) |",
      "| `path` | `packages/checkout-api/src/handlers/inventory/ReservationController.ts` | [See `string` docs](https://example.com) |",
      "| `cmd` | `git fetch origin && git rebase` | plain |",
      "",
    ].join("\n");

    const { view, rendered } = mountBackedEditor(source);

    const nowrapTexts = () => [...rendered.container.querySelectorAll("[data-md-nowrap]")].map((el) => el.textContent);
    const breakableTexts = () =>
      [...rendered.container.querySelectorAll("[data-md-breakable]")].map((el) => el.textContent);

    expect(nowrapTexts()).toEqual(["time", "datetime", "PR-42", "path", "string", "cmd"]);
    expect(breakableTexts()).toEqual(["packages/checkout-api/src/handlers/inventory/ReservationController.ts"]);
    // Decorations do not mutate or dirty the backing Markdown document.
    expect(view.state.doc.toString()).toBe(source);

    // Extending `datetime` past the breakable threshold transitions its decoration live.
    append("datetime", "_with_full_utc_offset_nanoseconds");
    expect(nowrapTexts()).not.toContain("datetime_with_full_utc_offset_nanoseconds");
    expect(breakableTexts()).toContain("datetime_with_full_utc_offset_nanoseconds");
    expect(view.state.doc.toString()).toContain("`datetime_with_full_utc_offset_nanoseconds`");
  });

  it("opens Find in Preview with Cmd+F, highlights and steps matches, preserves nested input Escape, and restores focus on close", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    useContextKeys.setState({ popupOpen: false });

    const doc = [
      "# Live preview find",
      "",
      "First needle in paragraph.",
      "",
      "```ts",
      "const second = 'needle';",
      "```",
      "",
      "Third needle at end.",
      "",
    ].join("\n");

    const { rendered } = mountBackedEditor(doc);
    const prose = rendered.container.querySelector<HTMLElement>("[contenteditable='true']")!;
    prose.focus();
    expect(useContextKeys.getState().markdownPreviewShortcutFocus).toBe(true);

    // Cmd+F opens the Find bar and focuses the search input.
    fireEvent.keyDown(prose, { key: "f", metaKey: true });
    const field = screen.getByRole("textbox", { name: "Find in Preview" });
    expect(field).toHaveFocus();

    fireEvent.change(field, { target: { value: "needle" } });
    expect(screen.getByText("1/3")).toBeInTheDocument();
    expect(CSS.highlights.get(PREVIEW_FIND_CURRENT_HIGHLIGHT)?.size).toBe(1);
    expect(CSS.highlights.get(PREVIEW_FIND_HIGHLIGHT)?.size).toBe(2);

    // Enter steps to the next match.
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByText("2/3")).toBeInTheDocument();

    // Pressing Escape inside a nested input (code language) does not dismiss the Find bar.
    const langInput = await screen.findByRole("textbox", { name: "Code language" });
    langInput.focus();
    fireEvent.keyDown(langInput, { key: "Escape" });
    expect(screen.getByRole("textbox", { name: "Find in Preview" })).toBeInTheDocument();

    // Pressing Escape in the Find bar closes it, clears highlights, and restores focus to the rich editor.
    field.focus();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Find in Preview" })).toBeNull();
    expect(CSS.highlights.has(PREVIEW_FIND_CURRENT_HIGHLIGHT)).toBe(false);
    expect(CSS.highlights.has(PREVIEW_FIND_HIGHLIGHT)).toBe(false);
    expect(prose).toHaveFocus();

    useContextKeys.setState({}, true);
  });

  it("opens the floating Preview Pill on link click with Copy, Edit, Remove, and Escape dismissal", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { view, rendered } = mountBackedEditor("Visit [OpenIDEA](https://example.com/docs) today.\n");
    const link = await waitFor(() => {
      const el = rendered.container.querySelector<HTMLAnchorElement>("a[href]");
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.click(link);
    expect(screen.getByRole("button", { name: "https://example.com/docs" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open link" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    expect(writeText).toHaveBeenCalledWith("https://example.com/docs");
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();

    // Pressing Escape inside the editor dismisses the preview pill without mutating the document.
    const prose = rendered.container.querySelector<HTMLElement>("[contenteditable='true']")!;
    fireEvent.keyDown(prose, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Edit link" })).toBeNull();
    expect(view.state.doc.toString()).toBe("Visit [OpenIDEA](https://example.com/docs) today.\n");

    // Re-clicking shows the preview pill again, and Remove strips the link while keeping its text.
    fireEvent.click(link);
    fireEvent.click(screen.getByRole("button", { name: "Remove link" }));
    expect(view.state.doc.toString()).toBe("Visit OpenIDEA today.\n");
    expect(screen.queryByRole("button", { name: "Remove link" })).toBeNull();
  });

  it("edits both link text and URL in one place with atomic Undo", async () => {
    const { view, rendered } = mountBackedEditor("Read [Docs](https://old.example.com) first.\n");
    const link = await waitFor(() => rendered.container.querySelector<HTMLAnchorElement>("a[href]")!);

    fireEvent.click(link);
    fireEvent.click(screen.getByRole("button", { name: "Edit link" }));

    const textInput = screen.getByLabelText<HTMLInputElement>("Link text");
    const urlInput = screen.getByLabelText<HTMLInputElement>("Link URL");
    expect(textInput.value).toBe("Docs");
    expect(urlInput.value).toBe("https://old.example.com");
    // Smart focus selects the existing URL when text is already present.
    expect(urlInput).toHaveFocus();
    expect(urlInput.selectionStart).toBe(0);
    expect(urlInput.selectionEnd).toBe("https://old.example.com".length);

    fireEvent.change(textInput, { target: { value: "API Guide" } });
    fireEvent.change(urlInput, { target: { value: "https://new.example.com/api" } });
    fireEvent.keyDown(urlInput, { key: "Enter" });

    expect(view.state.doc.toString()).toBe("Read [API Guide](https://new.example.com/api) first.\n");
    expect(screen.queryByRole("dialog", { name: "Edit link" })).toBeNull();

    // Single Undo reverts both display text and URL together.
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(view.state.doc.toString()).toBe("Read [Docs](https://old.example.com) first.\n");
  });

  it("preserves nested inline code marks when editing a link's URL or text+URL", async () => {
    const { view, rendered } = mountBackedEditor("See [`dash-42`](https://old.example.com/d/42) now.\n");
    const link = await waitFor(() => rendered.container.querySelector<HTMLAnchorElement>("a[href]")!);

    // URL-only edit keeps nested inline code untouched.
    fireEvent.click(link);
    fireEvent.click(screen.getByRole("button", { name: "Edit link" }));
    const urlInput = screen.getByLabelText<HTMLInputElement>("Link URL");
    fireEvent.change(urlInput, { target: { value: "https://new.example.com/d/42" } });
    fireEvent.keyDown(urlInput, { key: "Enter" });
    expect(view.state.doc.toString()).toBe("See [`dash-42`](https://new.example.com/d/42) now.\n");

    // Text + URL edit preserves uniform inline code mark across the link.
    const updatedLink = rendered.container.querySelector<HTMLAnchorElement>("a[href]")!;
    fireEvent.click(updatedLink);
    fireEvent.click(screen.getByRole("button", { name: "Edit link" }));
    fireEvent.change(screen.getByLabelText("Link text"), { target: { value: "dash-99" } });
    const urlInput2 = screen.getByLabelText<HTMLInputElement>("Link URL");
    fireEvent.change(urlInput2, { target: { value: "https://new.example.com/d/99" } });
    fireEvent.keyDown(urlInput2, { key: "Enter" });
    expect(view.state.doc.toString()).toBe("See [`dash-99`](https://new.example.com/d/99) now.\n");
  });

  it("inserts a new link from a collapsed caret via the Create Link shortcut and falls back to URL when text is empty", () => {
    const os = usePlatform.getState().os;
    usePlatform.setState({ os: "macos" });
    try {
      const { view, rendered } = mountBackedEditor("Check \n");
      const editor = richEditor();
      act(() => {
        editor.commands.setTextSelection(7);
      });
      const prose = rendered.container.querySelector<HTMLElement>("[contenteditable='true']")!;

      // Commit keeps its shortcut here.
      fireEvent.keyDown(prose, { key: "k", code: "KeyK", metaKey: true });
      expect(screen.queryByLabelText("Link text")).toBeNull();

      // Create Link opens Insert link and focuses the Text input on a collapsed caret.
      fireEvent.keyDown(prose, { key: "U", code: "KeyU", metaKey: true, shiftKey: true });
      const textInput = screen.getByLabelText<HTMLInputElement>("Link text");
      const urlInput = screen.getByLabelText<HTMLInputElement>("Link URL");
      expect(textInput).toHaveFocus();

      // Pressing Enter in Text with an empty URL moves focus to the URL input.
      fireEvent.change(textInput, { target: { value: "Specs" } });
      fireEvent.keyDown(textInput, { key: "Enter" });
      expect(urlInput).toHaveFocus();

      fireEvent.change(urlInput, { target: { value: "./specs.md" } });
      fireEvent.keyDown(urlInput, { key: "Enter" });
      expect(view.state.doc.toString()).toBe("Check [Specs](./specs.md)\n");

      // Typing right after the link stays outside the link mark, then a blank Text falls back to the URL.
      act(() => {
        editor.commands.insertContent(" ");
      });
      fireEvent.keyDown(prose, { key: "U", code: "KeyU", metaKey: true, shiftKey: true });
      const urlInput2 = screen.getByLabelText<HTMLInputElement>("Link URL");
      fireEvent.change(urlInput2, { target: { value: "https://example.com" } });
      fireEvent.keyDown(urlInput2, { key: "Enter" });
      expect(view.state.doc.toString()).toBe("Check [Specs](./specs.md) [https://example.com](https://example.com)\n");
    } finally {
      usePlatform.setState({ os });
    }
  });

  it("shows an inline validation error when submitting a disallowed URI scheme", async () => {
    const { rendered } = mountBackedEditor("Check [ok](https://example.com).\n");
    const link = await waitFor(() => rendered.container.querySelector<HTMLAnchorElement>("a[href]")!);

    fireEvent.click(link);
    fireEvent.click(screen.getByRole("button", { name: "Edit link" }));
    const urlInput = screen.getByLabelText<HTMLInputElement>("Link URL");
    fireEvent.change(urlInput, { target: { value: "javascript:alert(1)" } });
    fireEvent.keyDown(urlInput, { key: "Enter" });

    expect(screen.getByRole("alert")).toHaveTextContent("Unsupported link URL");
    expect(urlInput).toHaveAttribute("aria-invalid", "true");
    expect(rendered.container.querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it("converts typed [label](url) syntax into a Markdown link without affecting images", () => {
    const { view } = mountBackedEditor("See \n");
    const editor = richEditor();
    const typeChar = (ch: string) => {
      const end = editor.state.doc.content.size - 1;
      return editor.view.someProp("handleTextInput", (fn) =>
        fn(editor.view, end, end, ch, () => editor.state.tr.insertText(ch, end, end)),
      );
    };

    act(() => {
      editor.commands.setContent("See [Guide](./guide.md");
      expect(typeChar(")")).toBe(true);
    });
    expect(view.state.doc.toString()).toBe("See [Guide](./guide.md)\n");
    expect(editor.getHTML()).toContain('href="./guide.md"');

    // Image syntax (`![alt](src)`) must not be converted into a link mark.
    act(() => {
      editor.commands.setContent("See ![Diagram](./diagram.png");
      expect(typeChar(")")).toBeFalsy();
    });
    expect(editor.getHTML()).not.toContain('href="./diagram.png"');
  });

  it("autocompletes in-document #heading anchors with keyboard navigation, auto-fills empty Text, and supports two-step Escape", () => {
    const source = ["# Overview", "", "## Setup", "", "## Setup", "", "Read ", ""].join("\n");
    const { view } = mountBackedEditor(source);
    const editor = richEditor();
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    });

    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    const textInput = screen.getByLabelText<HTMLInputElement>("Link text");
    const urlInput = screen.getByLabelText<HTMLInputElement>("Link URL");

    // Typing `#` opens heading suggestions with GitHub-compatible duplicate slugs (`#setup`, `#setup-1`).
    fireEvent.change(urlInput, { target: { value: "#set" } });
    const listbox = screen.getByRole("listbox", { name: "Link suggestions" });
    const options = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options).toHaveLength(2);
    expect(options[0]!.textContent).toContain("#setup");
    expect(options[1]!.textContent).toContain("#setup-1");

    // First Escape closes only the suggestions list while keeping the Edit dialog open.
    fireEvent.keyDown(urlInput, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Link suggestions" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Insert link" })).toBeInTheDocument();

    // ArrowDown re-opens suggestions; ArrowDown + Enter picks `#setup-1` and fills empty Text.
    fireEvent.keyDown(urlInput, { key: "ArrowDown" });
    fireEvent.keyDown(urlInput, { key: "ArrowDown" });
    fireEvent.keyDown(urlInput, { key: "Enter" });
    expect(urlInput.value).toBe("#setup-1");
    expect(textInput.value).toBe("Setup");
    expect(screen.queryByRole("listbox", { name: "Link suggestions" })).toBeNull();

    // Pressing Enter again commits the link cleanly.
    fireEvent.keyDown(urlInput, { key: "Enter" });
    expect(view.state.doc.toString()).toContain("Read [Setup](#setup-1)");
  });

  it("autocompletes relative ./ folders and workspace files without showing suggestions for external URLs", async () => {
    const { docBackend } = await import("@/editor/core/backend");
    const mem = docBackend() as { files?: Map<string, string> };
    const prevKeys = mem.files ? [...mem.files.keys()] : [];
    mem.files?.set("/project/docs/api.md", "# API\n");
    mem.files?.set("/project/docs/nested/runbook.md", "# Runbook\n");
    mem.files?.set("/project/README.md", "# Root\n");

    try {
      const { view } = mountBackedEditor("See \n");
      const editor = richEditor();
      act(() => {
        editor.commands.setTextSelection(5);
      });

      fireEvent.click(screen.getByRole("button", { name: "Link" }));
      const urlInput = screen.getByLabelText<HTMLInputElement>("Link URL");

      // External URLs do not open local suggestions.
      fireEvent.change(urlInput, { target: { value: "https://example.com" } });
      expect(screen.queryByRole("listbox", { name: "Link suggestions" })).toBeNull();

      // Typing `./` lists folders first (`nested/`), then sibling files (`api.md`).
      fireEvent.change(urlInput, { target: { value: "./" } });
      const listbox = await screen.findByRole("listbox", { name: "Link suggestions" });
      const options = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')];
      expect(options[0]!.textContent).toContain("nested/");

      // Selecting folder `nested/` drills into `./nested/` and keeps suggestions open.
      fireEvent.click(options[0]!);
      expect(urlInput.value).toBe("./nested/");
      await waitFor(() => {
        expect(screen.getByRole("listbox", { name: "Link suggestions" }).textContent).toContain("runbook.md");
      });

      // Accepting `runbook.md` populates the href and empty display text, then Enter commits.
      fireEvent.keyDown(urlInput, { key: "Enter" });
      expect(urlInput.value).toBe("./nested/runbook.md");
      fireEvent.keyDown(urlInput, { key: "Enter" });
      expect(view.state.doc.toString()).toBe("See [runbook.md](./nested/runbook.md)\n");
    } finally {
      if (mem.files) {
        for (const key of [...mem.files.keys()]) {
          if (!prevKeys.includes(key)) mem.files.delete(key);
        }
      }
    }
  });
});
