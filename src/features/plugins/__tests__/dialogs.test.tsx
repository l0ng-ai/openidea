import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { PluginInfo, ViewEvent } from "@/bindings";
import { _addEditor, _removeEditor, _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { useContributions } from "@/workbench/contributions";
import { createMemoryPluginsBackend, setPluginsBackend, type PluginsBackend } from "../backend";
import { projectSettingsDialog } from "../settingsPages";
import { usePlugins } from "../store";
import { FRAME_TAG, frameDocument } from "../views/frame";
import {
  deferPluginDialog,
  openPluginDialog,
  projectDialog,
  rememberedDialogSize,
  resizeDialog,
  resolveRevealAnchor,
  showViewPopup,
  type DialogDecl,
} from "../views/dialog";

const webview = vi.hoisted(() => ({ setFocus: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => webview }));

afterEach(() => {
  setPluginsBackend(null);
  usePlugins.setState({ plugins: [] });
  localStorage.clear();
});

/** Runs the bridge in a fake frame window at `search`; what it posts up and its keydown handlers. */
function bridgeAt(search: string, doc: Record<string, unknown> = {}) {
  const script = /<script>([\s\S]*)<\/script>/.exec(frameDocument("", { dark: true, vars: {} }))![1]!;
  const sent: Array<Record<string, unknown>> = [];
  const parent = { postMessage: (m: Record<string, unknown>) => void sent.push(m) };
  const listeners: Record<string, Array<(e: unknown) => void>> = {};
  const frameWindow: Record<string, unknown> = {
    parent,
    addEventListener: (type: string, fn: (e: unknown) => void) => void (listeners[type] ??= []).push(fn),
  };
  const html = document.createElement("html");
  new Function("window", "document", "location", script)(
    frameWindow,
    { documentElement: html, activeElement: html, querySelector: () => null, ...doc },
    { search },
  );
  const keydown = (e: unknown) => listeners.keydown!.forEach((fn) => fn(e));
  return { api: frameWindow.openidea as Record<string, unknown>, sent, keydown };
}

const decl: DialogDecl = { id: "preview", title: "SQL Preview", web: "web/preview.html", width: 900, height: 600 };
const overlayId = "plugin.acme.sql.dialog.preview";
const registered = () => useContributions.getState().overlays.get(overlayId);

it("sends a view-local popup rectangle and defaults to a visible header", () => {
  const { api, sent } = bridgeAt("");
  const view = api.view as { showPopup(id: string, rect: object, options?: object): Promise<unknown> };
  const rect = { x: 12, y: 24, width: 32, height: 16 };
  void view.showPopup("preview", rect);
  void view.showPopup("preview", rect, { showHeader: false, side: "left" });
  expect(sent.map(({ op, args }) => [op, args])).toEqual([
    ["view.showPopup", { id: "preview", ...rect, showHeader: true, side: "bottom" }],
    ["view.showPopup", { id: "preview", ...rect, showHeader: false, side: "left" }],
  ]);
});

describe("frame bridge: openidea.dialog", () => {
  it("exists only in dialog pages and asks the workbench to close or resize the dialog", () => {
    expect(bridgeAt("").api.dialog).toBeUndefined();
    expect(bridgeAt("?openidea=overlay").api.dialog).toBeUndefined();
    const { api, sent } = bridgeAt("?openidea=dialog");
    const dialog = api.dialog as { close(): Promise<unknown>; resize(a: object): Promise<unknown> };
    void dialog.close();
    void dialog.resize({ width: 420, height: 180 });
    expect(sent.map((m) => [m.op, m.args])).toEqual([
      ["dialog.close", undefined],
      ["dialog.resize", { width: 420, height: 180 }],
    ]);
  });

  it("hands Escape the page left alone to the dialog, only in dialog pages", async () => {
    const press = async (search: string, defaultPrevented = false) => {
      const { sent, keydown } = bridgeAt(search);
      keydown({ key: "Escape", code: "Escape", isComposing: false, defaultPrevented });
      await new Promise((r) => setTimeout(r, 0));
      return sent.filter((m) => m.key);
    };
    expect(await press("?openidea=dialog")).toHaveLength(1);
    expect(await press("?openidea=dialog", true)).toHaveLength(0);
    expect(await press("")).toHaveLength(0);
  });
});

describe("frame bridge: autofocus", () => {
  it("sends a key typed while nothing has the focus to the page's autofocus field", () => {
    const body = document.createElement("body");
    const field = { focus: vi.fn() };
    const press = (init: Record<string, unknown>, activeElement: unknown = body) => {
      const { keydown } = bridgeAt("?openidea=dialog", {
        body,
        activeElement,
        querySelector: (sel: string) => (sel === "[autofocus]" ? field : null),
      });
      keydown({ key: "x", code: "KeyX", isComposing: false, ...init });
    };
    press({});
    expect(field.focus).toHaveBeenCalledTimes(1);
    // Shortcuts, Tab and Escape keep their meaning; a focused element keeps the focus.
    press({ metaKey: true });
    press({ key: "Tab" });
    press({ key: "Escape" });
    press({}, document.createElement("input"));
    expect(field.focus).toHaveBeenCalledTimes(1);
  });
});

describe("plugin dialogs", () => {
  it("opens page action dialogs in Settings and returns focus on close", async () => {
    let emit!: Parameters<PluginsBackend["onEvent"]>[0];
    const off = vi.fn();
    const viewEvent = vi.fn(async () => {});
    setPluginsBackend({
      ...createMemoryPluginsBackend([]),
      webPageUrl: async () => "about:blank",
      viewEvent,
      onEvent(handler) {
        emit = handler;
        return off;
      },
    });
    usePlugins.setState({ plugins: [{ id: "acme.sql", hasCode: true, capabilities: [] } as unknown as PluginInfo] });
    const dispose = projectSettingsDialog("acme.sql", decl);
    try {
      const action = render(<button>Manage password</button>).getByRole("button");
      action.focus();
      emit({ type: "revealView", pluginId: "other", view: decl.id });
      expect(registered()).toBeUndefined();
      emit({ type: "revealView", pluginId: "acme.sql", view: decl.id });
      await waitFor(() => expect(registered()).toBeDefined());
      const Overlay = registered()!.component;
      render(<Overlay />);
      await waitFor(() => expect(document.activeElement?.tagName).toBe("IFRAME"));
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(viewEvent).toHaveBeenCalledWith("acme.sql", decl.id, { kind: "closed" }, null);
      expect(document.activeElement).toBe(action);
    } finally {
      dispose();
    }
    expect(off).toHaveBeenCalledOnce();
    expect(registered()).toBeUndefined();
  });

  async function opened(d: DialogDecl = decl) {
    const events: ViewEvent[] = [];
    setPluginsBackend({
      ...createMemoryPluginsBackend([]),
      webPageUrl: async () => "about:blank",
      viewEvent: vi.fn(async (_p: string, _v: string, e: ViewEvent) => void events.push(e)),
    });
    usePlugins.setState({ plugins: [{ id: "acme.sql", hasCode: true, capabilities: [] } as unknown as PluginInfo] });
    const dispose = projectDialog("acme.sql", d);
    const Overlay = registered()!.component;
    const result = render(<Overlay />);
    expect(result.container.textContent).toBe("");
    act(() => void expect(openPluginDialog("acme.sql", "preview")).toBe(true));
    const frame = await waitFor(() => {
      const f = document.querySelector<HTMLIFrameElement>("iframe");
      expect(f).not.toBeNull();
      return f!;
    });
    return { events, frame, dispose, result };
  }

  it("keeps a headerless view popup named and rejects foreign or out-of-view anchors", async () => {
    const { dispose } = await opened({ ...decl, popup: true });
    const size = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1600);
    try {
      const source = document.createElement("iframe");
      let bounds = new DOMRect(300, 200, 200, 100);
      source.getBoundingClientRect = () => bounds;
      const args = { id: "preview", x: 10, y: 5, width: 20, height: 20, showHeader: false, side: "right" };
      expect(() => showViewPopup("other", source, args)).toThrow("declared popup");
      expect(() => showViewPopup("acme.sql", source, { ...args, x: 190 })).toThrow("inside this view");
      expect(() => showViewPopup("acme.sql", source, { ...args, side: "middle" })).toThrow("expected a side");
      act(() => showViewPopup("acme.sql", source, args));
      const popup = await screen.findByRole("dialog", { name: decl.title });
      expect(popup).toHaveAttribute("data-popup", "");
      expect(popup.querySelector("[data-popup-drag]")).toBeNull();
      // Right of the rectangle, and still there once the view is hidden.
      await waitFor(() => expect(popup.style.transform + popup.style.left).toContain("334"));
      bounds = new DOMRect();
      await act(async () => {
        window.dispatchEvent(new Event("resize"));
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(popup.style.transform + popup.style.left).toContain("334");
      bounds = new DOMRect(300, 200, 200, 100);
      act(() => showViewPopup("acme.sql", source, { ...args, showHeader: true }));
      expect(popup.querySelector("[data-popup-drag]")).toHaveTextContent(decl.title);
    } finally {
      size.mockRestore();
      dispose();
    }
  });

  it("closes on a click outside it only when it is a popup", async () => {
    const modal = await opened();
    fireEvent.pointerDown(screen.getByRole("dialog").parentElement!);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    modal.result.unmount();
    modal.dispose();

    const { events, dispose } = await opened({ ...decl, popup: true });
    fireEvent.pointerDown(screen.getByRole("dialog").parentElement!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(events).toEqual([{ kind: "closed" }]));
    dispose();
  });

  it("opens a deferred modeless dialog while preserving workbench focus", async () => {
    setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
    usePlugins.setState({ plugins: [{ id: "acme.sql", hasCode: true, capabilities: [] } as unknown as PluginInfo] });
    deferPluginDialog("acme.sql", "preview");
    const dispose = projectDialog("acme.sql", { ...decl, modeless: true });
    const Overlay = registered()!.component;
    render(
      <>
        <input aria-label="Workbench" />
        <Overlay />
      </>,
    );
    const input = screen.getByRole("textbox", { name: "Workbench" });
    input.focus();
    const dialog = await screen.findByRole("dialog", { name: "SQL Preview" });
    await waitFor(() => expect(document.querySelector("iframe")).not.toBeNull());
    expect(dialog).not.toHaveAttribute("aria-modal");
    expect(document.activeElement).toBe(input);
    fireEvent.pointerDown(dialog.parentElement!);
    expect(dialog).toBeInTheDocument();
    dispose();
  });

  it("gives the keyboard focus to its page", async () => {
    const { frame, dispose } = await opened();
    await waitFor(() => expect(document.activeElement).toBe(frame));
    dispose();
  });

  it("takes the page's focus again when the frame finishes loading", async () => {
    const { frame, dispose } = await opened();
    await waitFor(() => expect(document.activeElement).toBe(frame));
    // WebView2 drops the focus to the host document when the frame's navigation commits.
    const dialog = screen.getByRole("dialog");
    dialog.focus();
    expect(document.activeElement).toBe(dialog);
    fireEvent.load(frame);
    expect(document.activeElement).toBe(frame);
    dispose();
  });

  it.each([
    ["Windows NT 10.0; Win64; x64", 1],
    ["Macintosh; Intel Mac OS X 10_15_7", 0],
  ])("hands the system focus to the webview only on Windows (%s)", async (platform, calls) => {
    const { frame, dispose } = await opened();
    webview.setFocus.mockClear();
    const agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(`Mozilla/5.0 (${platform})`);
    // In a browser there is no webview to ask.
    fireEvent.load(frame);
    expect(webview.setFocus).not.toHaveBeenCalled();
    vi.stubGlobal("__TAURI_INTERNALS__", {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
      invoke: async () => 0,
      transformCallback: () => 0,
    });
    fireEvent.load(frame);
    expect(webview.setFocus).toHaveBeenCalledTimes(calls);
    vi.unstubAllGlobals();
    agent.mockRestore();
    dispose();
  });

  it("opens on views.reveal with its title and page, and tells the plugin when it closes", async () => {
    const { events, frame, dispose } = await opened();
    expect(screen.getByRole("dialog", { name: "SQL Preview" })).toBeInTheDocument();
    expect(frame.getAttribute("src")).toBe("about:blank?openidea=dialog");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(events).toEqual([{ kind: "closed" }]));
    dispose();
  });

  it("closes when its page asks", async () => {
    const { events, frame, dispose } = await opened();
    vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { tag: FRAME_TAG, call: 1, op: "dialog.close" },
          source: frame.contentWindow,
        }),
      );
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(events).toEqual([{ kind: "closed" }]);
    dispose();
  });

  it("leaves views.reveal to tool windows for ids it doesn't declare, and goes with its plugin", () => {
    expect(openPluginDialog("acme.sql", "preview")).toBe(false);
    const dispose = projectDialog("acme.sql", decl);
    expect(openPluginDialog("acme.sql", "tool")).toBe(false);
    expect(openPluginDialog("other", "preview")).toBe(false);
    dispose();
    expect(registered()).toBeUndefined();
    expect(openPluginDialog("acme.sql", "preview")).toBe(false);
  });

  it("reopens at the size the user gave it", () => {
    expect(rememberedDialogSize("acme.sql/preview")).toBeNull();
    localStorage.setItem("openidea.plugins.dialogSize.acme.sql/preview", JSON.stringify({ w: 700, h: 100 }));
    expect(rememberedDialogSize("acme.sql/preview")).toEqual({ w: 700, h: 200 });
    expect(rememberedDialogSize("acme.sql/preview", true)).toEqual({ w: 700, h: 100 });
    localStorage.setItem("openidea.plugins.dialogSize.acme.sql/preview", "not json");
    expect(rememberedDialogSize("acme.sql/preview")).toBeNull();
  });

  it("clamps programmatic dialog.resize requests and rejects non-numbers", () => {
    expect(resizeDialog({ w: 460, h: 240 }, { width: 500, height: 120 }, true)).toEqual({ width: 500, height: 120 });
    expect(resizeDialog({ w: 460, h: 240 }, { width: 50, height: 50 }, true)).toEqual({ width: 200, height: 80 });
    expect(resizeDialog({ w: 460, h: 240 }, { width: 50, height: 50 }, false)).toEqual({ width: 320, height: 200 });
    expect(() => resizeDialog({ w: 460, h: 240 }, { width: "wide" }, true)).toThrow("width");
    expect(() => resizeDialog({ w: 460, h: 240 }, { height: Number.NaN }, true)).toThrow("height");
  });

  it("anchors popup dialogs to the visible editor range, repositions without remounting, and falls back when unresolvable", async () => {
    const domRect = (left: number, top: number, right: number, bottom: number) =>
      new DOMRect(left, top, right - left, bottom - top);
    const makeEditor = (docText: string, path: string, scrollLeft: number, scrollTop: number): TextEditorHandle => {
      const view = new EditorView({ state: EditorState.create({ doc: docText }), parent: document.body });
      view.scrollDOM.getBoundingClientRect = () => domRect(scrollLeft, scrollTop, scrollLeft + 600, scrollTop + 400);
      vi.spyOn(view, "coordsAtPos").mockImplementation((pos) => {
        const line = view.state.doc.lineAt(pos);
        const col = pos - line.from;
        const x = scrollLeft + 40 + col * 8;
        const y = scrollTop + (line.number - 1) * 20;
        return { left: x, right: x + 8, top: y, bottom: y + 20 };
      });
      return { view, ctx: { doc: 1, path, language: "typescript", uiMode: null, readOnly: false } };
    };

    const leftSplit = makeEditor("alpha beta\ngamma delta\nepsilon", "/work/a.ts", 100, 80);
    const rightSplit = makeEditor("alpha beta\ngamma delta\nepsilon", "/work/a.ts", 720, 80);
    _addEditor(leftSplit);
    _addEditor(rightSplit);
    _setActiveEditor(rightSplit);

    try {
      // Prefers the active split showing the path and normalizes reversed selections.
      const resolved = resolveRevealAnchor({
        path: "/work/a.ts",
        range: { start: { line: 1, col: 10 }, end: { line: 1, col: 4 } },
      });
      expect(resolved).not.toBeNull();
      expect(resolved!.left).toBe(720 + 40 + 4 * 8);
      expect(resolved!.top).toBe(80 + 20);
      expect(resolved!.height).toBe(20);

      // Out-of-bounds line or unknown path falls back to null (centred popup).
      expect(
        resolveRevealAnchor({
          path: "/work/a.ts",
          range: { start: { line: 99, col: 0 }, end: { line: 99, col: 1 } },
        }),
      ).toBeNull();
      expect(
        resolveRevealAnchor({
          path: "/work/other.ts",
          range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
        }),
      ).toBeNull();

      // Opens an anchored <Popup>, resizes on request, repositions in place, and closes on outside click.
      const events: ViewEvent[] = [];
      setPluginsBackend({
        ...createMemoryPluginsBackend([]),
        webPageUrl: async () => "about:blank",
        viewEvent: vi.fn(async (_p: string, _v: string, e: ViewEvent) => void events.push(e)),
      });
      usePlugins.setState({ plugins: [{ id: "acme.sql", hasCode: true, capabilities: [] } as unknown as PluginInfo] });
      const dispose = projectDialog("acme.sql", { ...decl, popup: true, width: 420, height: 220 });
      try {
        const Overlay = registered()!.component;
        render(<Overlay />);
        act(() => {
          expect(
            openPluginDialog("acme.sql", "preview", {
              path: "/work/a.ts",
              range: { start: { line: 0, col: 0 }, end: { line: 0, col: 5 } },
            }),
          ).toBe(true);
        });
        const popup = await screen.findByRole("dialog", { name: "SQL Preview" });
        expect(popup).toHaveAttribute("data-popup", "");
        const firstFrame = await waitFor(() => {
          const f = document.querySelector<HTMLIFrameElement>("iframe");
          expect(f).not.toBeNull();
          return f!;
        });

        // `dialog.resize` updates popup dimensions and replies with the clamped size.
        const posted: Array<Record<string, unknown>> = [];
        vi.spyOn(firstFrame.contentWindow!, "postMessage").mockImplementation((m) => {
          posted.push(m as Record<string, unknown>);
        });
        act(() => {
          window.dispatchEvent(
            new MessageEvent("message", {
              data: { tag: FRAME_TAG, call: 2, op: "dialog.resize", args: { width: 380, height: 140 } },
              source: firstFrame.contentWindow,
            }),
          );
        });
        await waitFor(() =>
          expect(posted).toContainEqual({ tag: FRAME_TAG, reply: 2, value: { width: 380, height: 140 } }),
        );
        expect(popup.style.width).toBe("380px");
        expect(popup.style.height).toBe("140px");

        // Re-revealing at a new range keeps the same iframe mounted.
        act(() => {
          openPluginDialog("acme.sql", "preview", {
            path: "/work/a.ts",
            range: { start: { line: 2, col: 0 }, end: { line: 2, col: 7 } },
          });
        });
        expect(document.querySelector("iframe")).toBe(firstFrame);

        // Outside click closes the anchored popup and emits the `closed` view event.
        fireEvent.pointerDown(document.body);
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        await waitFor(() => expect(events).toEqual([{ kind: "closed" }]));
      } finally {
        dispose();
      }
    } finally {
      _setActiveEditor(null);
      _removeEditor(leftSplit);
      _removeEditor(rightSplit);
      leftSplit.view.destroy();
      leftSplit.view.dom.remove();
      rightSplit.view.destroy();
      rightSplit.view.dom.remove();
      vi.restoreAllMocks();
    }
  });

  it("closes a modal dialog with dismissOnOutsideClick on backdrop click without closing on window blur", async () => {
    const events: ViewEvent[] = [];
    const base = createMemoryPluginsBackend();
    const backend: PluginsBackend = {
      ...base,
      viewEvent: async (_plugin, _view, event) => {
        events.push(event);
      },
    };
    setPluginsBackend(backend);

    const dispose = projectDialog("acme.sql", { ...decl, dismissOnOutsideClick: true });
    try {
      const Overlay = registered()!.component;
      render(<Overlay />);
      act(() => {
        openPluginDialog("acme.sql", "preview");
      });
      await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());

      // Window blur (e.g. Cmd+Tab to another app) must NOT dismiss the dialog.
      fireEvent.blur(window);
      expect(screen.getByRole("dialog")).toBeTruthy();
      expect(events).toEqual([]);

      // Clicking outside the dialog inside the IDE window closes it and emits `closed`.
      const backdrop = document.querySelector<HTMLElement>("[data-dialog-backdrop]")!;
      fireEvent.pointerDown(backdrop);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(events).toEqual([{ kind: "closed" }]));
    } finally {
      dispose();
    }
  });
});
