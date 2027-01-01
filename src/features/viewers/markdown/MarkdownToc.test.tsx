import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  _addEditor,
  _removeEditor,
  editorContributions,
  useShownLine,
  type EditorDocContext,
  type TextEditorHandle,
} from "@/editor/api";
import { useTabErrors } from "@/editor/core/controller";
import { registerMarkdownLiveSource, useLiveMarkdown } from "./live";
import { MarkdownEditor } from "./MarkdownEditor";
import { useMarkdownModes } from "./modes";
import { MarkdownRichEditor } from "./richEditor/MarkdownRichEditor";
import { syncMarkdownTocFromStorage, toggleMarkdownTocVisible } from "./toc";

vi.mock("./mermaid", () => ({
  MERMAID_SELECTOR: "[data-mermaid]",
  hasMermaid: () => false,
  renderMermaidIn: vi.fn(async () => []),
  renderMermaidSvg: vi.fn(async () => ({ svg: "<svg />" })),
}));

const PATH = "/p/guide.md";
const CTX: EditorDocContext = { doc: 1, path: PATH, language: "markdown", uiMode: null, readOnly: false };

const MULTI_HEADING_DOC = [
  "# Acme API Guide",
  "",
  "Intro paragraph.",
  "",
  "## Authentication",
  "",
  "Token details.",
  "",
  "### Refresh Tokens",
  "",
  "Rotation notes.",
  "",
  "## Rate Limits",
  "",
  "Burst limits.",
].join("\n");

const SINGLE_HEADING_DOC = "# Only Title\n\nJust one section.\n";

describe("MarkdownToc integration (Preview Only and Live Preview)", () => {
  const disposers: Array<() => void> = [];
  const handles: TextEditorHandle[] = [];
  let view: EditorView | null = null;
  let resizeObservers: Array<{ cb: ResizeObserverCallback; targets: Set<Element> }> = [];
  const originalOffsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop")!;
  const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth")!;

  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetTop", {
      configurable: true,
      get(this: HTMLElement) {
        return Number(this.dataset.line ?? 0) * 20;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 800,
    });
  });

  afterAll(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetTop", originalOffsetTop);
    Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
  });

  beforeEach(() => {
    localStorage.clear();
    syncMarkdownTocFromStorage();
    resizeObservers = [];
    vi.stubGlobal(
      "ResizeObserver",
      class MockResizeObserver {
        private entry: { cb: ResizeObserverCallback; targets: Set<Element> };
        constructor(cb: ResizeObserverCallback) {
          this.entry = { cb, targets: new Set() };
          resizeObservers.push(this.entry);
        }
        observe(target: Element) {
          this.entry.targets.add(target);
        }
        unobserve(target: Element) {
          this.entry.targets.delete(target);
        }
        disconnect() {
          this.entry.targets.clear();
        }
      },
    );
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
  });

  afterEach(() => {
    cleanup();
    view?.destroy();
    view = null;
    while (handles.length) {
      const h = handles.pop()!;
      _removeEditor(h);
      h.view.destroy();
      h.view.dom.parentElement?.remove();
    }
    for (const dispose of disposers.splice(0).reverse()) dispose();
    useLiveMarkdown.setState({}, true);
    useTabErrors.setState({}, true);
    localStorage.clear();
    syncMarkdownTocFromStorage();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mountPreview(doc: string, mode: "preview" | "split" | "editor" = "preview") {
    disposers.push(registerMarkdownLiveSource());
    const live = editorContributions().find((c) => c.id === "viewers.markdownLive")!;
    view = new EditorView({ state: EditorState.create({ doc, extensions: [live.extensions(CTX)] }) });
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: mode } })));
    return render(
      <MarkdownEditor path={PATH} tabId="t">
        <div />
      </MarkdownEditor>,
    );
  }

  function mountLive(doc: string) {
    const host = document.createElement("div");
    document.body.append(host);
    const edView = new EditorView({ state: EditorState.create({ doc }), parent: host });
    const handle: TextEditorHandle = { view: edView, ctx: CTX, tabId: "tab-live" };
    _addEditor(handle);
    handles.push(handle);
    useLiveMarkdown.setState({
      [PATH]: {
        text: edView.state.doc,
        topLine: 0,
        sourceAtEnd: false,
        scrollSeq: 0,
        fontZoom: 0,
        caretLine: 0,
        caretSeq: 0,
        previewTop: 0,
      },
    });
    return { edView, rendered: render(<MarkdownRichEditor path={PATH} filePath={PATH} tabId="tab-live" />) };
  }

  it("renders the tick rail only in Preview Only and omits it in Split, Editor Only, and single-heading docs", () => {
    const { container } = mountPreview(MULTI_HEADING_DOC, "preview");
    const rail = container.querySelector('[data-markdown-toc="rail"]');
    expect(rail).toBeInTheDocument();
    expect(container.querySelectorAll("[data-toc-tick]")).toHaveLength(4);
    expect(container.querySelector('[data-toc-tick][data-state="active"]')).toBeInTheDocument();

    // Switching to Split hides the TOC sidebar.
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "split" } })));
    expect(container.querySelector("[data-markdown-toc]")).toBeNull();

    // Switching to Editor Only keeps it hidden.
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "editor" } })));
    expect(container.querySelector("[data-markdown-toc]")).toBeNull();

    // Single-heading documents omit the TOC even in Preview Only.
    cleanup();
    view?.destroy();
    view = null;
    for (const dispose of disposers.splice(0).reverse()) dispose();
    useLiveMarkdown.setState({}, true);

    const single = mountPreview(SINGLE_HEADING_DOC, "preview");
    expect(single.container.querySelector("[data-markdown-toc]")).toBeNull();
  });

  it("opens on hover after a short intent delay and cancels on quick pass-through", () => {
    vi.useFakeTimers();
    const { container } = mountPreview(MULTI_HEADING_DOC, "preview");
    const trigger = screen.getByRole("button", { name: "Table of Contents" });

    // Quick pass-through (< 140ms) does not flash the popover open.
    fireEvent.mouseEnter(trigger);
    act(() => {
      vi.advanceTimersByTime(80);
    });
    expect(container.querySelector("[data-markdown-toc-popover]")).toBeNull();
    fireEvent.mouseLeave(trigger);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(container.querySelector("[data-markdown-toc-popover]")).toBeNull();

    // Resting on the rail opens the popover; leaving closes it after grace delay.
    fireEvent.mouseEnter(trigger);
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(container.querySelector("[data-markdown-toc-popover]")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Acme API Guide" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rate Limits" })).toBeInTheDocument();

    fireEvent.mouseLeave(container.querySelector("[data-markdown-toc-popover]")!);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(container.querySelector("[data-markdown-toc-popover]")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(container.querySelector("[data-markdown-toc-popover]")).toBeNull();
  });

  it("jumps to the clicked heading in Preview Only, updates Structure's shown line, and closes the unpinned popover", () => {
    const { container } = mountPreview(MULTI_HEADING_DOC, "preview");
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    Object.defineProperty(preview, "clientHeight", { configurable: true, value: 300 });
    Object.defineProperty(preview, "scrollHeight", { configurable: true, value: 1200 });
    preview.getBoundingClientRect = () =>
      ({
        top: 0,
        bottom: 300,
        left: 0,
        right: 800,
        width: 800,
        height: 300,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    const rateHeading = screen.getByRole("heading", { name: "Rate Limits" });
    rateHeading.getBoundingClientRect = () =>
      ({
        top: 520,
        bottom: 548,
        left: 20,
        right: 600,
        width: 580,
        height: 28,
        x: 20,
        y: 520,
        toJSON: () => ({}),
      }) as DOMRect;

    // Click rail to open immediately.
    fireEvent.click(screen.getByRole("button", { name: "Table of Contents" }));
    expect(container.querySelector("[data-markdown-toc-popover]")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Rate Limits" }), { detail: 1 });

    expect(preview.scrollTop).toBe(504);
    expect(container.querySelector("[data-markdown-toc-popover]")).toBeNull();
    // Active tick updates to the 4th heading (index 3) and earlier ticks become passed.
    const ticks = Array.from(container.querySelectorAll("[data-toc-tick]"));
    expect(ticks.map((t) => t.getAttribute("data-state"))).toEqual(["passed", "passed", "passed", "active"]);

    const shownLine = renderHook(() => useShownLine(PATH)).result.current;
    expect(shownLine).toBeGreaterThanOrEqual(10);
  });

  it("supports keyboard navigation and Escape focus restoration", () => {
    const { container } = mountPreview(MULTI_HEADING_DOC, "preview");
    const trigger = screen.getByRole("button", { name: "Table of Contents" });
    trigger.focus();

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(container.querySelector("[data-markdown-toc-popover]")).toBeInTheDocument();

    const first = screen.getByRole("button", { name: "Acme API Guide" });
    const second = screen.getByRole("button", { name: "Authentication" });
    const last = screen.getByRole("button", { name: "Rate Limits" });
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);

    fireEvent.keyDown(second, { key: "End" });
    expect(document.activeElement).toBe(last);

    fireEvent.keyDown(last, { key: "Home" });
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(first, { key: "Escape" });
    expect(container.querySelector("[data-markdown-toc-popover]")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("pins into a docked sidebar, unpins back to the rail, and respects responsive pane width thresholds", () => {
    const { container } = mountPreview(MULTI_HEADING_DOC, "preview");
    const pane = container.querySelector('[data-markdown-toc="rail"]')!.parentElement!;

    let width = 800;
    Object.defineProperty(pane, "clientWidth", { configurable: true, get: () => width });
    const triggerResize = () => {
      act(() => {
        for (const observer of resizeObservers) {
          if (observer.targets.has(pane)) observer.cb([], {} as ResizeObserver);
        }
      });
    };
    triggerResize();

    // Open popover and pin it.
    fireEvent.click(screen.getByRole("button", { name: "Table of Contents" }));
    fireEvent.click(screen.getByRole("button", { name: "Pin Table of Contents" }));
    expect(container.querySelector('[data-markdown-toc="pinned"]')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("openidea.markdown.toc.pinnedFiles")!)).toEqual([PATH]);

    // Medium pane (540px) falls back from pinned dock to floating rail and omits the Pin button.
    width = 540;
    triggerResize();
    expect(container.querySelector('[data-markdown-toc="rail"]')).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Table of Contents" }));
    expect(screen.queryByRole("button", { name: /Pin Table of Contents|Unpin Table of Contents/ })).toBeNull();

    // Narrow pane (420px) hides the TOC entirely.
    width = 420;
    triggerResize();
    expect(container.querySelector("[data-markdown-toc]")).toBeNull();

    // Widening back to 800px restores the user's pinned dock automatically.
    width = 800;
    triggerResize();
    expect(container.querySelector('[data-markdown-toc="pinned"]')).toBeInTheDocument();

    // Unpinning returns to the compact rail.
    fireEvent.click(screen.getByRole("button", { name: "Unpin Table of Contents" }));
    expect(container.querySelector('[data-markdown-toc="rail"]')).toBeInTheDocument();
    expect(localStorage.getItem("openidea.markdown.toc.pinnedFiles")).toBeNull();
  });

  it("pins only the active tab individually and remembers the pin decision when reopening that file", () => {
    const otherPath = "/p/notes.md";
    const otherCtx: EditorDocContext = { doc: 2, path: otherPath, language: "markdown", uiMode: null, readOnly: false };
    disposers.push(registerMarkdownLiveSource());
    const live = editorContributions().find((c) => c.id === "viewers.markdownLive")!;
    view = new EditorView({
      state: EditorState.create({ doc: MULTI_HEADING_DOC, extensions: [live.extensions(CTX)] }),
    });
    const otherView = new EditorView({
      state: EditorState.create({ doc: MULTI_HEADING_DOC, extensions: [live.extensions(otherCtx)] }),
    });
    try {
      act(() =>
        useMarkdownModes.setState((s) => ({
          byTab: { ...s.byTab, "tab-guide": "preview", "tab-notes": "preview", "tab-guide-split": "preview" },
        })),
      );
      const { container, unmount } = render(
        <div>
          <div data-tab-box="guide">
            <MarkdownEditor path={PATH} tabId="tab-guide">
              <div />
            </MarkdownEditor>
          </div>
          <div data-tab-box="notes">
            <MarkdownEditor path={otherPath} tabId="tab-notes">
              <div />
            </MarkdownEditor>
          </div>
          <div data-tab-box="guide-split">
            <MarkdownEditor path={PATH} tabId="tab-guide-split">
              <div />
            </MarkdownEditor>
          </div>
        </div>,
      );

      const guideBox = container.querySelector('[data-tab-box="guide"]')!;
      const notesBox = container.querySelector('[data-tab-box="notes"]')!;
      const splitBox = container.querySelector('[data-tab-box="guide-split"]')!;

      // Pin TOC in tab-guide only.
      fireEvent.click(guideBox.querySelector('button[aria-label="Table of Contents"]')!);
      fireEvent.click(guideBox.querySelector('button[aria-label="Pin Table of Contents"]')!);

      expect(guideBox.querySelector('[data-markdown-toc="pinned"]')).toBeInTheDocument();
      expect(notesBox.querySelector('[data-markdown-toc="rail"]')).toBeInTheDocument();
      expect(notesBox.querySelector('[data-markdown-toc="pinned"]')).toBeNull();
      // Even a second open split tab of the same file stays unpinned.
      expect(splitBox.querySelector('[data-markdown-toc="rail"]')).toBeInTheDocument();
      expect(splitBox.querySelector('[data-markdown-toc="pinned"]')).toBeNull();

      // Close tabs, simulate fresh reload from localStorage, and reopen guide.md & notes.md under new tab IDs.
      unmount();
      syncMarkdownTocFromStorage();
      act(() =>
        useMarkdownModes.setState((s) => ({
          byTab: { ...s.byTab, "tab-guide-reopened": "preview", "tab-notes-reopened": "preview" },
        })),
      );
      const reopened = render(
        <div>
          <div data-tab-box="guide">
            <MarkdownEditor path={PATH} tabId="tab-guide-reopened">
              <div />
            </MarkdownEditor>
          </div>
          <div data-tab-box="notes">
            <MarkdownEditor path={otherPath} tabId="tab-notes-reopened">
              <div />
            </MarkdownEditor>
          </div>
        </div>,
      );

      expect(
        reopened.container.querySelector('[data-tab-box="guide"] [data-markdown-toc="pinned"]'),
      ).toBeInTheDocument();
      expect(reopened.container.querySelector('[data-tab-box="notes"] [data-markdown-toc="rail"]')).toBeInTheDocument();
    } finally {
      otherView.destroy();
    }
  });

  it("hides and restores the TOC via toggleMarkdownTocVisible", () => {
    const { container } = mountPreview(MULTI_HEADING_DOC, "preview");
    expect(container.querySelector('[data-markdown-toc="rail"]')).toBeInTheDocument();

    act(() => toggleMarkdownTocVisible());
    expect(container.querySelector("[data-markdown-toc]")).toBeNull();

    act(() => toggleMarkdownTocVisible());
    expect(container.querySelector('[data-markdown-toc="rail"]')).toBeInTheDocument();
  });

  it("opens collapsed details sections when clicking a heading inside them", () => {
    const detailsDoc = [
      "# Main Guide",
      "",
      "<details>",
      "<summary>Advanced</summary>",
      "",
      "## Hidden Heading",
      "",
      "Nested details body.",
      "</details>",
    ].join("\n");
    const { container } = mountPreview(detailsDoc, "preview");
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Table of Contents" }));
    fireEvent.click(screen.getByRole("button", { name: "Hidden Heading" }), { detail: 1 });
    expect(details.open).toBe(true);
  });

  it("works in Live Preview, updates live when headings change, and jumps to headings cleanly", async () => {
    const { edView, rendered } = mountLive(MULTI_HEADING_DOC);
    const { container } = rendered;

    expect(container.querySelector('[data-markdown-toc="rail"]')).toBeInTheDocument();
    expect(container.querySelectorAll("[data-toc-tick]")).toHaveLength(4);

    fireEvent.click(screen.getByRole("button", { name: "Table of Contents" }));
    expect(screen.getByRole("button", { name: "Authentication" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh Tokens" })).toBeInTheDocument();

    // Scroll target jump updates scrollTop and publishes previewTop.
    const scrollEl = container.querySelector('[class*="scroll"]') as HTMLElement;
    Object.defineProperty(scrollEl, "clientHeight", { configurable: true, value: 300 });
    Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, value: 1200 });
    scrollEl.getBoundingClientRect = () =>
      ({
        top: 0,
        bottom: 300,
        left: 0,
        right: 800,
        width: 800,
        height: 300,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    const targetH = Array.from(container.querySelectorAll("h2")).find((el) => el.textContent === "Rate Limits")!;
    targetH.getBoundingClientRect = () =>
      ({
        top: 600,
        bottom: 628,
        left: 20,
        right: 600,
        width: 580,
        height: 28,
        x: 20,
        y: 600,
        toJSON: () => ({}),
      }) as DOMRect;

    fireEvent.click(screen.getByRole("button", { name: "Rate Limits" }), { detail: 1 });
    expect(scrollEl.scrollTop).toBe(584);
    expect(useLiveMarkdown.getState()[PATH]?.previewTop).toBe(584);

    // External edit adding a new heading updates the Live Preview TOC automatically.
    const updatedDoc = `${MULTI_HEADING_DOC}\n\n## Webhooks\n\nDelivery retries.\n`;
    act(() => {
      edView.dispatch({
        changes: { from: 0, to: edView.state.doc.length, insert: updatedDoc },
        selection: EditorSelection.cursor(0),
      });
      useLiveMarkdown.setState((s) => ({
        [PATH]: { ...s[PATH]!, text: edView.state.doc },
      }));
    });

    await waitFor(() => {
      expect(container.querySelectorAll("[data-toc-tick]")).toHaveLength(5);
    });
    fireEvent.click(screen.getByRole("button", { name: "Table of Contents" }));
    expect(screen.getByRole("button", { name: "Webhooks" })).toBeInTheDocument();
  });
});
