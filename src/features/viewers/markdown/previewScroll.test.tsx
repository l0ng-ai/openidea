import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _addEditor, _removeEditor, editorContributions, type EditorDocContext } from "@/editor/api";
import { fontZoom } from "@/editor/core/cm/prefs";
import type { EditorSlot } from "@/editor/core/model/slot";
import { useContextKeys } from "@/platform/context";

let activeSlot: Partial<EditorSlot> | null = null;
vi.mock("@/editor/core/controller", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  editorController: () => ({
    slotFor: () => activeSlot,
    ensureSlot: async () => null,
    get activeSlot() {
      return activeSlot;
    },
  }),
}));

const { registerMarkdownLiveSource, useLiveMarkdown } = await import("./live");
const { MarkdownEditor } = await import("./MarkdownEditor");
const { useMarkdownModes } = await import("./modes");

const mdCtx: EditorDocContext = { doc: 1, path: "/p/README.md", language: "markdown", uiMode: null, readOnly: false };

describe("preview-only scroll position", () => {
  const disposers: Array<() => void> = [];
  const views: EditorView[] = [];

  const open = (ctx: EditorDocContext) => {
    const live = editorContributions().find((c) => c.id === "viewers.markdownLive")!;
    const view = new EditorView({
      state: EditorState.create({ doc: "# Title", extensions: [fontZoom, live.extensions(ctx)] }),
    });
    const handle = { view, ctx };
    _addEditor(handle);
    disposers.push(() => _removeEditor(handle));
    views.push(view);
    return view;
  };
  const activate = (view: EditorView) => (activeSlot = { view, live: view, disposed: false });

  beforeEach(() => {
    disposers.push(registerMarkdownLiveSource());
    useContextKeys.setState({ projectOpen: true, textEditorActive: true, editorFocus: true, popupOpen: true });
  });
  afterEach(() => {
    cleanup();
    for (const view of views.splice(0)) view.destroy();
    for (const dispose of disposers.splice(0).reverse()) dispose();
    activeSlot = null;
    useLiveMarkdown.setState({}, true);
    useContextKeys.setState({}, true);
  });

  it("restores the preview's own scroll after a remount", async () => {
    open(mdCtx);
    activate(views[0]!);
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
    const first = render(
      <MarkdownEditor path={mdCtx.path} tabId="t">
        <div />
      </MarkdownEditor>,
    );
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    await act(async () => {
      preview.scrollTop = 300;
      preview.dispatchEvent(new Event("scroll"));
    });
    expect(useLiveMarkdown.getState()[mdCtx.path]?.previewTop).toBe(300);

    // Tab switches and mode toggles unmount the preview; a fresh mount keeps the position.
    first.unmount();
    const second = render(
      <MarkdownEditor path={mdCtx.path} tabId="t">
        <div />
      </MarkdownEditor>,
    );
    expect(screen.getByRole("document", { name: "Markdown preview" }).scrollTop).toBe(300);
    second.unmount();
  });

  it("restores the saved source block when rendered heights change and yields to reader input", async () => {
    const view = open(mdCtx);
    activate(view);
    act(() =>
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "# Title\n\nParagraph\n\n## Target" } }),
    );
    const anchor = { line: 4, offset: -20 };
    act(() =>
      useLiveMarkdown.setState((s) => ({
        [mdCtx.path]: { ...s[mdCtx.path]!, previewTop: 280, previewAnchor: anchor },
      })),
    );
    let blockTop = 300;
    const offsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop");
    Object.defineProperty(HTMLElement.prototype, "offsetTop", {
      configurable: true,
      get() {
        return this.dataset?.line === "4" ? blockTop : 0;
      },
    });
    try {
      act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
      render(
        <MarkdownEditor path={mdCtx.path} tabId="t">
          <div />
        </MarkdownEditor>,
      );
      const preview = screen.getByRole("document", { name: "Markdown preview" });
      await vi.waitFor(() => expect(preview.querySelector("[data-line='4']")).not.toBeNull());
      expect(preview.scrollTop).toBe(280);

      blockTop = 800;
      await act(async () => {
        useLiveMarkdown.setState((s) => ({ [mdCtx.path]: { ...s[mdCtx.path]!, fontZoom: 2 } }));
      });
      expect(preview.scrollTop).toBe(780);

      await act(async () => {
        preview.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        preview.scrollTop = 820;
        preview.dispatchEvent(new Event("scroll"));
      });
      expect(useLiveMarkdown.getState()[mdCtx.path]?.previewTop).toBe(820);
      expect(useLiveMarkdown.getState()[mdCtx.path]?.previewAnchor).toEqual({ line: 4, offset: 20 });
      blockTop = 1000;
      await act(async () => {
        useLiveMarkdown.setState((s) => ({ [mdCtx.path]: { ...s[mdCtx.path]!, fontZoom: 3 } }));
      });
      expect(preview.scrollTop).toBe(820);
    } finally {
      if (offsetTop) Object.defineProperty(HTMLElement.prototype, "offsetTop", offsetTop);
      else delete (HTMLElement.prototype as unknown as { offsetTop?: unknown }).offsetTop;
    }
  });

  it("handles a long preview gesture from its first pixel and leaves nested scrolling native while it can move", () => {
    open(mdCtx);
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
    render(
      <MarkdownEditor path={mdCtx.path} tabId="t">
        <div />
      </MarkdownEditor>,
    );
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    Object.defineProperties(preview, {
      clientHeight: { value: 400 },
      scrollHeight: { value: 2000, configurable: true },
    });
    const scrollBy = vi.fn();
    preview.scrollBy = scrollBy;
    const scrolled: [number, number][] = [];
    let left = 0;
    let top = 0;
    Object.defineProperties(preview, {
      scrollLeft: { configurable: true, get: () => left, set: (v: number) => void (left = v) },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (v: number) => {
          scrolled.push([left, v]);
          top = v;
        },
      },
    });
    const nested = document.createElement("pre");
    nested.style.overflowY = "auto";
    Object.defineProperties(nested, { clientHeight: { value: 30 }, scrollHeight: { value: 120 } });
    preview.appendChild(nested);
    const snug = document.createElement("pre");
    snug.style.overflowY = "auto";
    Object.defineProperties(snug, { clientHeight: { value: 75 }, scrollHeight: { value: 76 } });
    preview.appendChild(snug);
    const scrolledDown = document.createElement("pre");
    scrolledDown.style.overflowY = "auto";
    Object.defineProperties(scrolledDown, {
      clientHeight: { value: 30 },
      scrollHeight: { value: 120 },
      scrollTop: { value: 90 },
    });
    preview.appendChild(scrolledDown);
    const wheel = (target: Element, init: WheelEventInit) =>
      target.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      );
    expect(wheel(preview, { deltaY: -300 })).toBe(true);
    expect(wheel(preview, { deltaY: 1 })).toBe(false);
    expect(wheel(preview, { deltaY: 300, deltaMode: 1 })).toBe(true);
    expect(wheel(preview, { deltaY: 300, deltaX: 400 })).toBe(true);
    expect(wheel(nested, { deltaY: 300 })).toBe(true);
    expect(wheel(preview, { deltaY: 300, deltaX: 1 })).toBe(false);
    expect(wheel(snug, { deltaY: 10 })).toBe(false);
    expect(wheel(scrolledDown, { deltaY: 10 })).toBe(false);
    expect(wheel(scrolledDown, { deltaY: -10 })).toBe(true);
    Object.defineProperty(preview, "scrollHeight", { value: 650 });
    expect(wheel(preview, { deltaY: 1 })).toBe(true);
    expect(scrollBy).not.toHaveBeenCalled();
    expect(scrolled).toEqual([
      [0, 1],
      [1, 301],
      [1, 311],
      [1, 321],
    ]);
  });

  it("renders equations in raw HTML table cells and preserves code and attributes", async () => {
    const view = open(mdCtx);
    activate(view);
    const source = String.raw`<TABLE><tr><th>Colour Set</th><td title="$a$"><b>$\mathbb{N}^{+}$</b> \(\theta\) <code>$literal$</code> \$5</td></tr></TABLE>`;
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: source } }));
    render(
      <MarkdownEditor path={mdCtx.path} tabId="table">
        <div />
      </MarkdownEditor>,
    );
    await vi.waitFor(() => {
      const cell = screen.getByRole("document").querySelector("td")!;
      expect([...cell.querySelectorAll("[data-math-svg] svg")].map((svg) => svg.getAttribute("aria-label"))).toEqual([
        String.raw`\mathbb{N}^{+}`,
        String.raw`\theta`,
      ]);
      expect(cell.querySelector("code")?.textContent).toBe("$literal$");
      expect(cell.getAttribute("title")).toBe("$a$");
      expect(cell.lastChild?.textContent).toBe(String.raw` \$5`);
    });
  });

  it("keeps unchanged equations across edits and tab switches", async () => {
    const view = open(mdCtx);
    activate(view);
    const source = "$x$ and $y$.";
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: source } }));
    const preview = () =>
      render(
        <MarkdownEditor path={mdCtx.path} tabId="t">
          <div />
        </MarkdownEditor>,
      );
    const nodes = () => [...screen.getByRole("document").querySelectorAll("[data-math-svg] > svg")];
    const first = preview();
    await vi.waitFor(() => expect(nodes()).toHaveLength(2));
    const [x, y] = nodes();
    const at = source.indexOf("y");
    act(() => view.dispatch({ changes: { from: at, to: at + 1, insert: "z" } }));
    await vi.waitFor(() => expect(nodes().map((n) => n.getAttribute("aria-label"))).toEqual(["x", "z"]));
    const [sameX, z] = nodes();
    expect(sameX).toBe(x);
    expect(z).not.toBe(y);
    first.unmount();
    preview();
    expect(nodes()[0]).toBe(x);
    expect(nodes()[1]).toBe(z);
  });

  it("refreshes dependent equations after a TeX macro changes", async () => {
    const view = open(mdCtx);
    activate(view);
    const text = String.raw`$\def\previewletter{a}\previewletter$ and $\previewletter$`;
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }));
    render(
      <MarkdownEditor path={mdCtx.path} tabId="t">
        <div />
      </MarkdownEditor>,
    );
    const letters = () =>
      [...screen.getByRole("document").querySelectorAll("mjx-assistive-mml mi")].map((el) => el.textContent);
    await vi.waitFor(() => expect(letters()).toEqual(["a", "a"]));
    const at = text.indexOf("{a}") + 1;
    act(() => view.dispatch({ changes: { from: at, to: at + 1, insert: "b" } }));
    await vi.waitFor(() => expect(letters()).toEqual(["b", "b"]));
  });

  it("re-applies a restore that clamped to not-yet-drawn content", async () => {
    open(mdCtx);
    activate(views[0]!);
    act(() => useLiveMarkdown.setState((s) => ({ [mdCtx.path]: { ...s[mdCtx.path]!, previewTop: 300 } })));
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
    render(
      <MarkdownEditor path={mdCtx.path} tabId="t">
        <div />
      </MarkdownEditor>,
    );
    const preview = screen.getByRole("document", { name: "Markdown preview" });

    // While images load, the document is short and the browser clamps the offset.
    const scrollTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTop");
    let top = 0;
    let maxTop = 100;
    Object.defineProperty(HTMLElement.prototype, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = Math.min(v, maxTop);
      },
    });
    try {
      // Re-running the restore (mode toggle) hits the clamp…
      act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "split" } })));
      act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
      expect(preview.scrollTop).toBe(100);
      // The browser reports the clamped write as a scroll; the saved offset stays.
      act(() => preview.dispatchEvent(new Event("scroll")));
      expect(useLiveMarkdown.getState()[mdCtx.path]?.previewTop).toBe(300);

      // …and the settle after the heights arrive applies the saved offset again.
      await act(async () => {
        maxTop = 1000;
        useLiveMarkdown.setState((s) => ({ [mdCtx.path]: { ...s[mdCtx.path]!, fontZoom: 2 } }));
      });
      expect(preview.scrollTop).toBe(300);
    } finally {
      if (scrollTop) Object.defineProperty(HTMLElement.prototype, "scrollTop", scrollTop);
      else delete (HTMLElement.prototype as unknown as { scrollTop?: unknown }).scrollTop;
    }
  });

  it("hands the position back to the reader once they scroll", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 0;
    });
    open(mdCtx);
    activate(views[0]!);
    act(() => useLiveMarkdown.setState((s) => ({ [mdCtx.path]: { ...s[mdCtx.path]!, previewTop: 300 } })));
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
    render(
      <MarkdownEditor path={mdCtx.path} tabId="t">
        <div />
      </MarkdownEditor>,
    );
    const preview = screen.getByRole("document", { name: "Markdown preview" });

    await act(async () => {
      preview.scrollTop = 60;
      preview.dispatchEvent(new Event("scroll"));
    });
    await act(async () => {
      useLiveMarkdown.setState((s) => ({ [mdCtx.path]: { ...s[mdCtx.path]!, fontZoom: 2 } }));
    });
    expect(preview.scrollTop).toBe(60);
    expect(useLiveMarkdown.getState()[mdCtx.path]?.previewTop).toBe(60);
  });

  it("retains the reading position when switching between Preview Only and Live Preview in both directions", async () => {
    const view = open(mdCtx);
    activate(view);
    const source = ["# Title", "", "Intro.", "", "## Middle", "", "Middle body.", "", "## Bottom", "", "End."].join(
      "\n",
    );
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: source } }));

    // Preview Only puts `## Middle` (line 4) at 300px and `## Bottom` (line 8) at 700px;
    // Live Preview uses taller offsets (420px and 900px) to verify line-anchored mapping.
    const previewTops: Record<string, number> = { "0": 16, "2": 80, "4": 300, "6": 360, "8": 700, "10": 760 };
    const offsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop");
    Object.defineProperty(HTMLElement.prototype, "offsetTop", {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset?.line ? (previewTops[this.dataset.line] ?? 0) : 0;
      },
    });
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const scroller = this.closest<HTMLElement>('[class*="scroll"]');
      const scrollTop = scroller?.scrollTop ?? 0;
      if (this.className.includes("scroll")) return new DOMRect(0, 0, 800, 400);
      if (this.tagName === "H1") return new DOMRect(0, 16 - scrollTop, 740, 40);
      if (this.tagName === "H2") {
        const y = this.textContent === "Middle" ? 420 : 900;
        return new DOMRect(0, y - scrollTop, 740, 32);
      }
      if (this.tagName === "P") {
        const y = this.textContent === "Intro." ? 90 : this.textContent === "Middle body." ? 480 : 960;
        return new DOMRect(0, y - scrollTop, 740, 24);
      }
      return new DOMRect(0, 0, 0, 0);
    });

    try {
      act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
      const { container } = render(
        <MarkdownEditor path={mdCtx.path} tabId="t">
          <div />
        </MarkdownEditor>,
      );

      // Scroll Preview Only so `## Middle` sits 20px below the top edge.
      const preview = screen.getByRole("document", { name: "Markdown preview" });
      await vi.waitFor(() => expect(preview.querySelector("[data-line='4']")).not.toBeNull());
      await act(async () => {
        preview.scrollTop = 280;
        preview.dispatchEvent(new Event("scroll"));
      });
      expect(useLiveMarkdown.getState()[mdCtx.path]?.previewAnchor).toEqual({ line: 4, offset: -20 });

      // Preview Only -> Live Preview lands on `## Middle` (420 - 20 = 400).
      act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "live" } })));
      await vi.waitFor(() => expect(container.querySelector("[data-markdown-rich-editor] h2")).not.toBeNull());
      const richScroller = container.querySelector<HTMLElement>('[data-markdown-rich-editor] [class*="scroll"]')!;
      expect(richScroller.scrollTop).toBe(400);

      // Scroll Live Preview down so `## Bottom` sits 30px below the top edge (900 - 30 = 870).
      await act(async () => {
        richScroller.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        richScroller.scrollTop = 870;
        richScroller.dispatchEvent(new Event("scroll"));
      });
      expect(useLiveMarkdown.getState()[mdCtx.path]?.previewAnchor).toEqual({ line: 8, offset: -30 });

      // Live Preview -> Preview Only lands on `## Bottom` (700 - 30 = 670).
      act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
      const previewAgain = await screen.findByRole("document", { name: "Markdown preview" });
      await vi.waitFor(() => expect(previewAgain.scrollTop).toBe(670));
    } finally {
      rectSpy.mockRestore();
      if (offsetTop) Object.defineProperty(HTMLElement.prototype, "offsetTop", offsetTop);
      else delete (HTMLElement.prototype as unknown as { offsetTop?: unknown }).offsetTop;
    }
  });
});
