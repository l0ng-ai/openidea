import { registerFontZoomSurface } from "@/workbench/contributions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  _addEditor,
  _removeEditor,
  _setFocusedCellEditor,
  editorContributions,
  type EditorDocContext,
} from "@/editor/api";
import { fontZoom, observeEditorFontZoom, resetAllEditorsFontZoom, setFontZoom } from "@/editor/core/cm/prefs";
import { fontExtension } from "@/editor/core/cm/setup";
import type { EditorSlot } from "@/editor/core/model/slot";
import { executeAction, registerActions } from "@/platform/actions";
import { applyKeymapSettings, installKeyboardDispatcher } from "@/platform/keymap";
import { useContextKeys } from "@/platform/context";
import { intellijMacos } from "@/platform/keymaps/intellij-macos";
import { intellijWindows } from "@/platform/keymaps/intellij-windows";
import { vscodeMacos } from "@/platform/keymaps/vscode-macos";
import { markdownPreviewFontSize } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";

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

const { registerEditorActions } = await import("@/editor/core/actions");
const { registerMarkdownLiveSource, useLiveMarkdown } = await import("./live");
const { MarkdownEditor } = await import("./MarkdownEditor");
const { useMarkdownModes } = await import("./modes");
const { markdownPreviewFontActions } = await import("./previewFontActions");

const mdCtx: EditorDocContext = { doc: 1, path: "/p/README.md", language: "markdown", uiMode: null, readOnly: false };
const tsCtx: EditorDocContext = { doc: 2, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false };

describe("editor font size actions", () => {
  const disposers: Array<() => void> = [];
  const views: EditorView[] = [];

  const open = (ctx: EditorDocContext) => {
    const live = editorContributions().find((c) => c.id === "viewers.markdownLive")!;
    const extensions = [fontZoom, live.extensions(ctx)];
    const view = new EditorView({ state: EditorState.create({ doc: "# Title", extensions }) });
    const handle = { view, ctx };
    _addEditor(handle);
    disposers.push(() => _removeEditor(handle));
    views.push(view);
    return view;
  };
  const activate = (view: EditorView) => (activeSlot = { view, live: view, disposed: false });
  const zoom = (view: EditorView) => view.state.field(fontZoom);

  beforeEach(() => {
    resetAllEditorsFontZoom();
    disposers.push(registerEditorActions(), registerMarkdownLiveSource());
    useContextKeys.setState({ projectOpen: true, textEditorActive: true, editorFocus: true, popupOpen: true });
  });
  afterEach(() => {
    cleanup();
    for (const view of views.splice(0)) view.destroy();
    for (const dispose of disposers.splice(0).reverse()) dispose();
    activeSlot = null;
    useLiveMarkdown.setState({}, true);
    useProject.setState({ settings: null });
    useContextKeys.setState({}, true);
  });

  it("zooms and resets only the active editor by default, clamped to -6..36", async () => {
    const md = open(mdCtx);
    const ts = open(tsCtx);
    activate(md);
    await executeAction("editor.increaseFontSize");
    await executeAction("editor.increaseFontSize");
    expect(zoom(md)).toBe(2);
    expect(zoom(ts)).toBe(0);

    activate(ts);
    await executeAction("editor.decreaseFontSize");
    expect(zoom(ts)).toBe(-1);
    expect(zoom(md)).toBe(2);

    // Reset Font Size resets only the active editor, leaving the other tab untouched.
    await executeAction("editor.resetFontSize");
    expect(zoom(ts)).toBe(0);
    expect(zoom(md)).toBe(2);

    md.dispatch({ effects: setFontZoom.of(36) });
    activate(md);
    await executeAction("editor.increaseFontSize");
    expect(zoom(md)).toBe(36);
    md.dispatch({ effects: setFontZoom.of(-6) });
    await executeAction("editor.decreaseFontSize");
    expect(zoom(md)).toBe(-6);

    await executeAction("editor.resetFontSizeAll");
    expect(zoom(md)).toBe(0);
    expect(zoom(ts)).toBe(0);
  });

  it("zooms all open editors together when wheelZoomScope is 'all' (#2480)", async () => {
    useProject.setState({ settings: { editor: { general: { wheelZoomScope: "all" } } } } as never);
    const md = open(mdCtx);
    const ts = open(tsCtx);
    activate(md);
    await executeAction("editor.increaseFontSize");
    await executeAction("editor.increaseFontSize");
    expect(zoom(md)).toBe(2);
    expect(zoom(ts)).toBe(2);

    activate(ts);
    await executeAction("editor.decreaseFontSize");
    expect(zoom(ts)).toBe(1);
    expect(zoom(md)).toBe(1);

    await executeAction("editor.resetFontSize");
    expect(zoom(ts)).toBe(0);
    expect(zoom(md)).toBe(0);
  });

  it("zooms every open editor with Increase / Decrease Font Size in All Editors, whatever wheelZoomScope says", async () => {
    const md = open(mdCtx);
    const ts = open(tsCtx);
    activate(md);
    await executeAction("editor.increaseFontSize");
    await executeAction("editor.increaseFontSize");
    expect(zoom(md)).toBe(2);
    expect(zoom(ts)).toBe(0);

    // From the active editor's size, like ⌘/Ctrl+wheel with the "All editors" scope.
    await executeAction("editor.increaseFontSizeAll");
    expect(zoom(md)).toBe(3);
    expect(zoom(ts)).toBe(3);
    activate(ts);
    await executeAction("editor.decreaseFontSizeAll");
    expect(zoom(ts)).toBe(2);
    expect(zoom(md)).toBe(2);
    // Editors opened afterwards start from it; Increase Font Size still zooms only the active one.
    const later = open({ ...tsCtx, doc: 3, path: "/p/b.ts" });
    expect(zoom(later)).toBe(2);
    await executeAction("editor.increaseFontSize");
    expect(zoom(ts)).toBe(3);
    expect(zoom(md)).toBe(2);

    await executeAction("editor.resetFontSizeAll");
    expect([zoom(md), zoom(ts), zoom(later)]).toEqual([0, 0, 0]);
  });

  it("steps all editors from the shared size when no editor is active and stops at -6", async () => {
    const md = open(mdCtx);
    const ts = open(tsCtx);
    md.dispatch({ effects: setFontZoom.of(4) });
    activeSlot = null;
    await executeAction("editor.increaseFontSizeAll");
    expect(zoom(md)).toBe(1);
    expect(zoom(ts)).toBe(1);
    expect(zoom(open({ ...tsCtx, doc: 3, path: "/p/b.ts" }))).toBe(1);

    md.dispatch({ effects: setFontZoom.of(-5) });
    activate(md);
    await executeAction("editor.decreaseFontSizeAll");
    expect(zoom(md)).toBe(-6);
    expect(zoom(ts)).toBe(-6);
    // At the limit the other editors still come to the same size.
    ts.dispatch({ effects: setFontZoom.of(1) });
    await executeAction("editor.decreaseFontSizeAll");
    expect(zoom(md)).toBe(-6);
    expect(zoom(ts)).toBe(-6);
  });

  it("steps from the focused notebook cell, which is not in the editor registry", async () => {
    const md = open(mdCtx);
    activate(md);
    const cell = new EditorView({ state: EditorState.create({ extensions: [fontZoom] }) });
    views.push(cell);
    cell.dispatch({ effects: setFontZoom.of(5) });
    _setFocusedCellEditor(cell);
    try {
      await executeAction("editor.increaseFontSizeAll");
      expect(zoom(cell)).toBe(6);
      expect(zoom(md)).toBe(6);
    } finally {
      _setFocusedCellEditor(null);
    }
  });

  it("scales only the focused Markdown preview tab (keyboard and ⌘/Ctrl+wheel) and resets with it", async () => {
    const otherMdCtx: EditorDocContext = {
      doc: 3,
      path: "/p/OTHER.md",
      language: "markdown",
      uiMode: null,
      readOnly: false,
    };
    const md = open(mdCtx);
    const otherMd = open(otherMdCtx);
    activate(md);
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "split" } })));
    render(
      <MarkdownEditor path={mdCtx.path} tabId="t">
        <div />
      </MarkdownEditor>,
    );
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    expect(preview.style.getPropertyValue("--markdown-font-zoom")).toBe("0px");
    expect(preview.style.getPropertyValue("--markdown-zoom-scale")).toBe("1");

    preview.focus();
    await act(() => executeAction("editor.increaseFontSize"));
    await act(() => executeAction("editor.increaseFontSize"));
    expect(preview.style.getPropertyValue("--markdown-font-zoom")).toBe("2px");
    expect(preview.style.getPropertyValue("--markdown-zoom-scale")).toBe("1.1538");
    expect(zoom(otherMd)).toBe(0);

    await act(() => executeAction("editor.decreaseFontSize"));
    await act(() => executeAction("editor.decreaseFontSize"));
    await act(() => executeAction("editor.decreaseFontSize"));
    expect(preview.style.getPropertyValue("--markdown-font-zoom")).toBe("-1px");
    expect(preview.style.getPropertyValue("--markdown-zoom-scale")).toBe("0.9231");

    // ⌘/Ctrl+wheel directly over the preview scales it when wheelZoom is enabled.
    act(() => useProject.setState({ settings: { editor: { general: { wheelZoom: true } } } } as never));
    act(() => {
      preview.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, metaKey: true, deltaY: -100 }));
    });
    expect(preview.style.getPropertyValue("--markdown-font-zoom")).toBe("0px");

    act(() => {
      preview.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -100 }));
    });
    expect(preview.style.getPropertyValue("--markdown-font-zoom")).toBe("1px");
    expect(zoom(otherMd)).toBe(0);

    await act(() => executeAction("editor.resetFontSize"));
    expect(zoom(md)).toBe(0);
    expect(preview.style.getPropertyValue("--markdown-font-zoom")).toBe("0px");
    expect(preview.style.getPropertyValue("--markdown-zoom-scale")).toBe("1");
  });

  it("takes ⌘/Ctrl+= and ⌘/Ctrl+- in the focused preview, leaving them to fold in the editor (#7380)", async () => {
    const md = open(mdCtx);
    activate(md);
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "split" } })));
    render(
      <MarkdownEditor path={mdCtx.path} tabId="t">
        <div />
      </MarkdownEditor>,
    );
    disposers.push(registerActions(markdownPreviewFontActions()));
    const unfold = vi.fn();
    const fold = vi.fn();
    disposers.push(
      registerActions([
        { id: "code.unfold", title: "Expand", keyWhen: "editorFocus", run: unfold },
        { id: "code.fold", title: "Collapse", keyWhen: "editorFocus", run: fold },
      ]),
    );
    disposers.push(installKeyboardDispatcher(window));
    const press = async (preset: string, key: string, mod: "metaKey" | "ctrlKey") => {
      applyKeymapSettings(preset, {});
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key, code: key === "=" ? "Equal" : "Minus", [mod]: true, bubbles: true }),
      );
      await act(() => Promise.resolve());
    };
    const preview = screen.getByRole("document", { name: "Markdown preview" });

    act(() => preview.focus());
    await press("intellij-macos", "=", "metaKey");
    await press("intellij-windows", "=", "ctrlKey");
    expect(preview.style.getPropertyValue("--markdown-font-zoom")).toBe("2px");
    await press("intellij-macos", "-", "metaKey");
    expect(preview.style.getPropertyValue("--markdown-font-zoom")).toBe("1px");
    expect(unfold).not.toHaveBeenCalled();
    expect(fold).not.toHaveBeenCalled();

    act(() => preview.blur());
    expect(useContextKeys.getState().markdownPreviewFocus).toBe(false);
    act(() => md.contentDOM.focus());
    await press("intellij-windows", "=", "ctrlKey");
    expect(unfold).toHaveBeenCalledOnce();
    expect(preview.style.getPropertyValue("--markdown-font-zoom")).toBe("1px");
  });

  it("scales Live Preview via font zoom actions, ⌘/Ctrl+wheel, and ⌘/Ctrl+=/- when focused", async () => {
    const md = open(mdCtx);
    activate(md);
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "live" } })));
    render(
      <MarkdownEditor path={mdCtx.path} tabId="t">
        <div />
      </MarkdownEditor>,
    );
    disposers.push(registerActions(markdownPreviewFontActions()));
    disposers.push(installKeyboardDispatcher(window));

    const prose = await screen.findByRole("textbox", { name: "Rich Markdown editor" });
    const richRoot = prose.closest<HTMLElement>("[data-markdown-rich-editor]")!;
    expect(richRoot.style.getPropertyValue("--markdown-font-zoom")).toBe("0px");

    act(() => prose.focus());
    expect(useContextKeys.getState().markdownPreviewFocus).toBe(true);

    await act(() => executeAction("editor.increaseFontSize"));
    expect(richRoot.style.getPropertyValue("--markdown-font-zoom")).toBe("1px");

    applyKeymapSettings("intellij-macos", {});
    prose.dispatchEvent(new KeyboardEvent("keydown", { key: "=", code: "Equal", metaKey: true, bubbles: true }));
    await act(() => Promise.resolve());
    expect(richRoot.style.getPropertyValue("--markdown-font-zoom")).toBe("2px");

    prose.dispatchEvent(new KeyboardEvent("keydown", { key: "-", code: "Minus", metaKey: true, bubbles: true }));
    await act(() => Promise.resolve());
    expect(richRoot.style.getPropertyValue("--markdown-font-zoom")).toBe("1px");

    act(() => useProject.setState({ settings: { editor: { general: { wheelZoom: true } } } } as never));
    act(() => {
      prose.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -100 }));
    });
    expect(richRoot.style.getPropertyValue("--markdown-font-zoom")).toBe("2px");

    const openedSettings = vi.fn();
    disposers.push(
      registerActions([{ id: "file.settings", title: "Settings", run: ({ arg }) => openedSettings(arg) }]),
    );

    const richIndicator = screen.getByRole("group", { name: "Markdown font size" });
    expect(richIndicator.textContent).toContain("15 px");
    fireEvent.click(screen.getByRole("button", { name: "Open Markdown Settings" }));
    expect(openedSettings).toHaveBeenCalledWith("languages.markdown#previewFontSize");

    await act(() => executeAction("editor.resetFontSize"));
    expect(richRoot.style.getPropertyValue("--markdown-font-zoom")).toBe("0px");
    expect(screen.queryByRole("group", { name: "Markdown font size" })).toBeNull();

    act(() => prose.blur());
    expect(useContextKeys.getState().markdownPreviewFocus).toBe(false);
  });

  it("shows the Markdown font zoom indicator in preview without duplicating the backing editor's popup", async () => {
    const md = open(mdCtx);
    const editorPopup = vi.fn();
    const openedSettings = vi.fn();
    disposers.push(
      observeEditorFontZoom(md, editorPopup),
      registerActions([{ id: "file.settings", title: "Settings", run: ({ arg }) => openedSettings(arg) }]),
    );
    activate(md);
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "split" } })));
    render(
      <MarkdownEditor path={mdCtx.path} tabId="t">
        <div />
      </MarkdownEditor>,
    );
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    act(() => preview.focus());

    await act(() => executeAction("editor.increaseFontSize"));
    expect(editorPopup).not.toHaveBeenCalled();
    const indicator = screen.getByRole("group", { name: "Markdown font size" });
    expect(indicator.textContent).toContain("14 px");

    fireEvent.click(screen.getByRole("button", { name: "Open Markdown Settings" }));
    expect(openedSettings).toHaveBeenCalledWith("languages.markdown#previewFontSize");
    expect(screen.queryByRole("group", { name: "Markdown font size" })).toBeNull();

    act(() => preview.focus());
    await act(() => executeAction("editor.increaseFontSize"));
    expect(screen.getByRole("group", { name: "Markdown font size" }).textContent).toContain("15 px");

    fireEvent.click(screen.getByRole("button", { name: "Reset Font Size" }));
    expect(zoom(md)).toBe(0);
    expect(screen.queryByRole("group", { name: "Markdown font size" })).toBeNull();
  });

  it("sizes embedded excalidraw.svg, graph SVGs and raster images so they scale with font zoom", async () => {
    const box = (img: HTMLImageElement) => img.closest<HTMLElement>(".image-zoom")!;
    const excalidrawSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 940" width="1280" height="940"><!-- svg-source:excalidraw --></svg>';
    const excalidrawUrl = `data:image/svg+xml;base64,${btoa(excalidrawSvg)}`;
    const graphvizUrl = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="300pt" height="150pt" viewBox="0 0 300 150"></svg>')}`;
    const wordmarkUrl = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 280 56"></svg>')}`;
    const pngUrl = "data:image/png;base64,iVBORw0KGgo=";

    const ipc = await import("@/platform/ipc");
    const fsReadImage = vi.spyOn(ipc.commands, "fsReadImage").mockImplementation(async (p: string) => {
      if (p.endsWith("architecture.excalidraw.svg")) return { status: "ok", data: excalidrawUrl };
      if (p.endsWith("wordmark.svg")) return { status: "ok", data: wordmarkUrl };
      if (p.endsWith("shot.png")) return { status: "ok", data: pngUrl };
      return { status: "error", error: { kind: "notFound", message: p } } as never;
    });

    try {
      const doc = [
        "![Architecture](./architecture.excalidraw.svg)",
        "",
        `![Graph](${graphvizUrl})`,
        "",
        '<img src="./wordmark.svg" alt="Wordmark" height="56">',
        "",
        '<img src="./wordmark.svg" alt="Icon" width="80">',
        "",
        "![Shot](./shot.png)",
      ].join("\n");
      const live = editorContributions().find((c) => c.id === "viewers.markdownLive")!;
      const view = new EditorView({
        state: EditorState.create({ doc, extensions: [fontZoom, live.extensions(mdCtx)] }),
      });
      const handle = { view, ctx: mdCtx };
      _addEditor(handle);
      disposers.push(() => _removeEditor(handle));
      views.push(view);
      activate(view);

      act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
      render(
        <MarkdownEditor path={mdCtx.path} tabId="t">
          <div />
        </MarkdownEditor>,
      );
      const preview = screen.getByRole("document", { name: "Markdown preview" });
      await vi.waitFor(() => {
        const arch = preview.querySelector<HTMLImageElement>('img[alt="Architecture"]');
        expect(arch?.getAttribute("src")).toBe(excalidrawUrl);
      });

      const arch = preview.querySelector<HTMLImageElement>('img[alt="Architecture"]')!;
      expect(arch.hasAttribute("data-natural-width")).toBe(true);
      expect(box(arch).style.getPropertyValue("--image-width")).toBe("1280px");

      const graph = preview.querySelector<HTMLImageElement>('img[alt="Graph"]')!;
      expect(graph.hasAttribute("data-natural-width")).toBe(true);
      expect(box(graph).style.getPropertyValue("--image-width")).toBe("400px");

      const wordmark = preview.querySelector<HTMLImageElement>('img[alt="Wordmark"]')!;
      expect(wordmark.hasAttribute("data-natural-width")).toBe(true);
      expect(box(wordmark).style.getPropertyValue("--image-width")).toBe("280px");

      const icon = preview.querySelector<HTMLImageElement>('img[alt="Icon"]')!;
      expect(icon.hasAttribute("data-natural-width")).toBe(true);
      expect(box(icon).style.getPropertyValue("--image-width")).toBe("80px");

      const shot = preview.querySelector<HTMLImageElement>('img[alt="Shot"]')!;
      Object.defineProperty(shot, "naturalWidth", { value: 960, configurable: true });
      Object.defineProperty(shot, "naturalHeight", { value: 600, configurable: true });
      act(() => {
        shot.dispatchEvent(new Event("load"));
      });
      expect(shot.hasAttribute("data-natural-width")).toBe(true);
      expect(box(shot).style.getPropertyValue("--image-width")).toBe("960px");
    } finally {
      fsReadImage.mockRestore();
    }
  });

  it("zooms a preview image with ⌘/Ctrl+wheel without wheelZoom, and resets it with a double-click", async () => {
    const ipc = await import("@/platform/ipc");
    const fsReadImage = vi
      .spyOn(ipc.commands, "fsReadImage")
      .mockResolvedValue({ status: "ok", data: "data:image/png;base64,iVBORw0KGgo=" });
    try {
      const live = editorContributions().find((c) => c.id === "viewers.markdownLive")!;
      const view = new EditorView({
        state: EditorState.create({ doc: "![Shot](./shot.png)", extensions: [fontZoom, live.extensions(mdCtx)] }),
      });
      const handle = { view, ctx: mdCtx };
      _addEditor(handle);
      disposers.push(() => _removeEditor(handle));
      views.push(view);
      activate(view);
      act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
      render(
        <MarkdownEditor path={mdCtx.path} tabId="t">
          <div />
        </MarkdownEditor>,
      );
      const preview = screen.getByRole("document", { name: "Markdown preview" });
      const shot = await vi.waitFor(() => preview.querySelector<HTMLImageElement>('img[alt="Shot"]')!);
      const box = shot.closest<HTMLElement>(".image-zoom")!;
      const pan = box.querySelector<HTMLElement>(".pan-zoom-content")!;
      expect(pan.contains(shot)).toBe(true);

      const zoomIn = new WheelEvent("wheel", { bubbles: true, cancelable: true, metaKey: true, deltaY: -100 });
      act(() => {
        shot.dispatchEvent(zoomIn);
      });
      expect(zoomIn.defaultPrevented).toBe(true);
      expect(pan.style.transform).toMatch(/scale\(1\.1/);
      expect(box.dataset.zoomed).toBe("true");
      expect(preview.style.getPropertyValue("--markdown-font-zoom")).toBe("0px");

      // Once zoomed in, the image keeps the wheel even when wheelZoom scales the preview.
      act(() => useProject.setState({ settings: { editor: { general: { wheelZoom: true } } } } as never));
      act(() => {
        shot.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -100 }));
      });
      expect(preview.style.getPropertyValue("--markdown-font-zoom")).toBe("0px");

      act(() => {
        box.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      });
      expect(pan.style.transform).toBe("");
      expect(box.dataset.zoomed).toBe("");
    } finally {
      fsReadImage.mockRestore();
    }
  });

  it("scales a configured editor font size", () => {
    const settings = { fontSize: 13 } as Parameters<typeof fontExtension>[0];
    const view = new EditorView({ state: EditorState.create({ extensions: [fontExtension(settings), fontZoom] }) });
    views.push(view);
    view.dispatch({ effects: setFontZoom.of(2) });
    expect(view.dom.style.getPropertyValue("--openidea-editor-base-size")).toBe("13px");
    expect(view.dom.style.getPropertyValue("--openidea-editor-font-size")).toContain("+ 2px");
  });

  it("routes font size actions by focus even when another surface is hovered", async () => {
    const md = open(mdCtx);
    activate(md);
    // Works even when editorFocus is false (e.g. a tool window has focus).
    useContextKeys.setState({ projectOpen: true, textEditorActive: false, editorFocus: false, popupOpen: false });

    const termHost = document.createElement("div");
    termHost.setAttribute("data-terminal-session", "s1");
    const termInput = document.createElement("textarea");
    termHost.appendChild(termInput);
    document.body.appendChild(termHost);
    const termZooms: number[] = [];
    const releaseTerminal = registerFontZoomSurface(termHost, (delta) => termZooms.push(delta));

    const iframe = document.createElement("iframe");
    iframe.setAttribute("data-plugin-webview", "dengliu.kubernetes");
    document.body.appendChild(iframe);
    const posted: unknown[] = [];
    Object.defineProperty(iframe, "contentWindow", {
      value: { postMessage: (msg: unknown) => posted.push(msg) },
      configurable: true,
    });

    const releaseFrame = registerFontZoomSurface(iframe, (delta) =>
      iframe.contentWindow?.postMessage({ tag: "openidea-view", fontZoomDelta: delta }, "*"),
    );

    const isolatedHost = document.createElement("div");
    isolatedHost.tabIndex = -1;
    document.body.appendChild(isolatedHost);
    const isolatedZooms: number[] = [];
    const releaseIsolated = registerFontZoomSurface(isolatedHost, (delta) => isolatedZooms.push(delta), {
      isolated: true,
    });

    try {
      termInput.focus();
      await executeAction("editor.increaseFontSize");
      await executeAction("editor.decreaseFontSize");
      expect(termZooms).toEqual([1, -1]);
      expect(zoom(md)).toBe(0);

      // The pointer must not redirect a keyboard action away from terminal focus.
      const qsa = vi.spyOn(document, "querySelectorAll").mockImplementation(((sel: string) => {
        if (sel === ":hover") return [iframe] as unknown as NodeListOf<Element>;
        return Document.prototype.querySelectorAll.call(document, sel);
      }) as typeof document.querySelectorAll);
      await executeAction("editor.increaseFontSize");
      expect(posted).toEqual([]);
      expect(termZooms).toEqual([1, -1, 1]);
      iframe.focus();
      await executeAction("editor.increaseFontSize");
      expect(posted).toEqual([{ tag: "openidea-view", fontZoomDelta: 1 }]);
      qsa.mockRestore();

      // Reset Font Size resets only the focused surface; Reset Font Size in All Editors resets non-isolated surfaces.
      await executeAction("editor.resetFontSize");
      expect(termZooms).toEqual([1, -1, 1]);
      expect(posted).toEqual([
        { tag: "openidea-view", fontZoomDelta: 1 },
        { tag: "openidea-view", fontZoomDelta: 0 },
      ]);

      await executeAction("editor.resetFontSizeAll");
      expect(termZooms).toEqual([1, -1, 1, 0]);
      expect(isolatedZooms).toEqual([]);
      expect(posted).toEqual([
        { tag: "openidea-view", fontZoomDelta: 1 },
        { tag: "openidea-view", fontZoomDelta: 0 },
        { tag: "openidea-view", fontZoomDelta: 0 },
      ]);

      // Under wheelZoomScope: "all", Reset Font Size resets all editors and non-isolated surfaces,
      // while an isolated surface still resets only itself when focused and is spared otherwise.
      useProject.setState({ settings: { editor: { general: { wheelZoomScope: "all" } } } } as never);
      md.dispatch({ effects: setFontZoom.of(3) });
      isolatedHost.focus();
      await executeAction("editor.resetFontSize");
      expect(isolatedZooms).toEqual([0]);
      expect(zoom(md)).toBe(3);

      termInput.focus();
      await executeAction("editor.resetFontSize");
      expect(zoom(md)).toBe(0);
      expect(termZooms).toEqual([1, -1, 1, 0, 0]);
      expect(isolatedZooms).toEqual([0]);
    } finally {
      releaseTerminal();
      releaseFrame();
      releaseIsolated();
      termHost.remove();
      iframe.remove();
      isolatedHost.remove();
    }
  });

  it("leaves ⌘= / ⌘- to fold and unfold", () => {
    expect(intellijWindows["editor.increaseFontSizeAll"]).toEqual(["Alt+Shift+."]);
    expect(intellijWindows["editor.decreaseFontSizeAll"]).toEqual(["Alt+Shift+,"]);
    expect(intellijMacos["editor.increaseFontSizeAll"]).toEqual(["Ctrl+Shift+."]);
    expect(intellijMacos["editor.decreaseFontSizeAll"]).toEqual(["Ctrl+Shift+,"]);
    expect(intellijMacos["code.fold"]).toEqual(["Meta+-"]);
    expect(intellijMacos["code.unfold"]).toEqual(["Meta+="]);
    expect(intellijWindows["code.fold"]).toEqual(["Ctrl+-"]);
    expect(intellijWindows["code.unfold"]).toEqual(["Ctrl+="]);
    for (const km of [intellijMacos, intellijWindows, vscodeMacos]) {
      const keys = [
        "editor.increaseFontSize",
        "editor.decreaseFontSize",
        "editor.increaseFontSizeAll",
        "editor.decreaseFontSizeAll",
      ].flatMap((id) => km[id] ?? []);
      expect(keys.filter((k) => /^(Meta|Ctrl)\+(Shift\+)?[=-]$/.test(k))).toEqual([]);
      expect(Object.keys(km).filter((id) => id.startsWith("markdown.zoom"))).toEqual([]);
    }
  });
});

describe("Markdown preview font size", () => {
  const preview = () => {
    act(() => useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, t: "preview" } })));
    render(
      <MarkdownEditor path={mdCtx.path} tabId="t">
        <div />
      </MarkdownEditor>,
    );
    return screen.getByRole("document", { name: "Markdown preview" });
  };
  afterEach(() => {
    cleanup();
    useProject.setState({ settings: null });
  });

  it("follows the editor font size until Markdown › Preview font size is set, never the UI font", () => {
    expect(preview().style.getPropertyValue("--markdown-preview-font-size")).toBe("13px");
    cleanup();
    act(() => useProject.setState({ settings: { appearance: { uiFontSize: 11 }, editor: { fontSize: 15 } } } as never));
    expect(preview().style.getPropertyValue("--markdown-preview-font-size")).toBe("15px");
    cleanup();
    act(() =>
      useProject.setState({
        settings: {
          appearance: { uiFontSize: 11 },
          editor: { fontSize: 15 },
          languages: { markdown: { previewFontSize: 20 } },
        },
      } as never),
    );
    expect(preview().style.getPropertyValue("--markdown-preview-font-size")).toBe("20px");
  });

  it("keeps a set size within IDEA's 8..72", () => {
    const size = (v: unknown) =>
      markdownPreviewFontSize({ editor: { fontSize: 14 }, languages: { markdown: { previewFontSize: v } } });
    expect(size(3)).toBe(8);
    expect(size(200)).toBe(72);
    expect(size(15.6)).toBe(16);
    expect(size(null)).toBe(14);
    expect(size("big")).toBe(14);
  });
});
