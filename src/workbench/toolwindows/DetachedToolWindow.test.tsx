import { act, render, waitFor } from "@testing-library/react";
import { useLayoutEffect, useRef } from "react";
import { EditorView } from "@codemirror/view";
import { SplitGroup, SplitHandle, SplitPanel } from "@/ui/Splitter";
import { afterEach, expect, it, vi } from "vitest";
import { Window as NativeWindow } from "@tauri-apps/api/window";
import { Webview } from "@tauri-apps/api/webview";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { ToolWindowSurface } from "./DetachedToolWindow";
import { useToolWindowLayout } from "./store";

// Tested on its own; it listens to the same native window.
vi.mock("./detachedBounds", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./detachedBounds")>()),
  trackDetachedBounds: () => () => {},
}));

vi.mock("@/platform/auxWindow", () => ({ windowLabel: () => "main" }));

afterEach(() => {
  vi.restoreAllMocks();
  useProject.setState({ settings: null });
  useToolWindowLayout.setState({ detached: [], viewModes: {} });
});

it.each(["float", "window"] as const)("%s follows the owner's native zoom until docked", async (mode) => {
  const frame = document.body.appendChild(document.createElement("iframe"));
  const child = frame.contentWindow!;
  child.document.body.innerHTML = '<main id="tool-window"></main>';
  const open = vi.spyOn(window, "open").mockReturnValue(child);
  vi.spyOn(child, "close").mockImplementation(() => {});
  const setZoom = vi.fn().mockResolvedValue(undefined);
  const native = {
    destroy: vi.fn(),
    once: vi.fn(),
    isFullscreen: vi.fn().mockResolvedValue(false),
    onResized: vi.fn(),
  };
  vi.spyOn(NativeWindow, "getByLabel").mockResolvedValue(native as unknown as NativeWindow);
  const webview = { setZoom };
  const lookup = vi.spyOn(Webview, "getByLabel").mockResolvedValue(webview as unknown as Webview);
  const changeZoom = (zoom: number) => act(() => useProject.setState({ settings: { appearance: { zoom } } }));

  changeZoom(150);
  const panel = (detached?: typeof mode) => (
    <ToolWindowSurface id="project" title="Project" mode={detached}>
      Project
    </ToolWindowSurface>
  );
  const view = render(panel(mode));
  const popupUrl = open.mock.calls[0]![0] as URL;
  const serial = popupUrl.hash.split("-")[1];
  await waitFor(() => expect(setZoom).toHaveBeenLastCalledWith(1.5));
  expect(lookup).toHaveBeenCalledWith(`toolwindow-main-${serial}`);
  changeZoom(80);
  await waitFor(() => expect(setZoom).toHaveBeenLastCalledWith(0.8));
  changeZoom(100);
  await waitFor(() => expect(setZoom).toHaveBeenLastCalledWith(1));
  view.rerender(panel());
  await waitFor(() => expect(native.destroy).toHaveBeenCalledOnce());
  setZoom.mockClear();
  changeZoom(125);
  expect(setZoom).not.toHaveBeenCalled();
  frame.remove();
});

it("keeps its own full screen on an Escape nothing handles (macOS)", async () => {
  usePlatform.setState({ os: "macos" });
  const frame = document.body.appendChild(document.createElement("iframe"));
  const child = frame.contentWindow!;
  child.document.body.innerHTML = '<main id="tool-window"></main>';
  vi.spyOn(window, "open").mockReturnValue(child);
  vi.spyOn(child, "close").mockImplementation(() => {});
  let fullscreen = true;
  let resized = () => {};
  const native = {
    destroy: vi.fn(),
    once: vi.fn(),
    isFullscreen: vi.fn(async () => fullscreen),
    onResized: vi.fn(async (handler: () => void) => {
      resized = handler;
      return () => {};
    }),
  };
  vi.spyOn(NativeWindow, "getByLabel").mockResolvedValue(native as unknown as NativeWindow);
  vi.spyOn(Webview, "getByLabel").mockResolvedValue({
    setZoom: vi.fn().mockResolvedValue(undefined),
  } as unknown as Webview);
  const escape = () => {
    const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    child.document.body.dispatchEvent(e);
    return e.defaultPrevented;
  };

  const view = render(
    <ToolWindowSurface id="project" title="Project" mode="window">
      Project
    </ToolWindowSurface>,
  );
  await waitFor(() => expect(escape()).toBe(true));
  const ime = new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true, cancelable: true });
  child.document.body.dispatchEvent(ime);
  expect(ime.defaultPrevented).toBe(false);
  fullscreen = false;
  resized();
  await waitFor(() => expect(escape()).toBe(false));
  view.unmount();
  frame.remove();
});

it("keeps the full-screen state of the latest query when replies arrive out of order", async () => {
  usePlatform.setState({ os: "macos" });
  const frame = document.body.appendChild(document.createElement("iframe"));
  const child = frame.contentWindow!;
  child.document.body.innerHTML = '<main id="tool-window"></main>';
  vi.spyOn(window, "open").mockReturnValue(child);
  vi.spyOn(child, "close").mockImplementation(() => {});
  const replies: Array<(on: boolean) => void> = [];
  let resized = () => {};
  const native = {
    destroy: vi.fn(),
    once: vi.fn(),
    isFullscreen: vi.fn(() => new Promise<boolean>((resolve) => replies.push(resolve))),
    onResized: vi.fn(async (handler: () => void) => {
      resized = handler;
      return () => {};
    }),
  };
  vi.spyOn(NativeWindow, "getByLabel").mockResolvedValue(native as unknown as NativeWindow);
  vi.spyOn(Webview, "getByLabel").mockResolvedValue({
    setZoom: vi.fn().mockResolvedValue(undefined),
  } as unknown as Webview);
  const escape = () => {
    const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    child.document.body.dispatchEvent(e);
    return e.defaultPrevented;
  };

  const view = render(
    <ToolWindowSurface id="project" title="Project" mode="window">
      Project
    </ToolWindowSurface>,
  );
  await waitFor(() => expect(native.onResized).toHaveBeenCalled());
  await waitFor(() => expect(replies).toHaveLength(1));
  resized();
  await waitFor(() => expect(replies).toHaveLength(2));
  replies[1]!(true);
  await waitFor(() => expect(escape()).toBe(true));
  replies[0]!(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(escape()).toBe(true);
  view.unmount();
  frame.remove();
});

it("asks for no full-screen state off macOS", async () => {
  usePlatform.setState({ os: "windows" });
  const frame = document.body.appendChild(document.createElement("iframe"));
  const child = frame.contentWindow!;
  child.document.body.innerHTML = '<main id="tool-window"></main>';
  vi.spyOn(window, "open").mockReturnValue(child);
  vi.spyOn(child, "close").mockImplementation(() => {});
  const native = { destroy: vi.fn(), once: vi.fn(), isFullscreen: vi.fn(), onResized: vi.fn() };
  vi.spyOn(NativeWindow, "getByLabel").mockResolvedValue(native as unknown as NativeWindow);
  vi.spyOn(Webview, "getByLabel").mockResolvedValue({
    setZoom: vi.fn().mockResolvedValue(undefined),
  } as unknown as Webview);

  const view = render(
    <ToolWindowSurface id="project" title="Project" mode="window">
      Project
    </ToolWindowSurface>,
  );
  await waitFor(() => expect(child.document.getElementById("tool-window")!.childElementCount).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(native.isFullscreen).not.toHaveBeenCalled();
  expect(native.onResized).not.toHaveBeenCalled();
  view.unmount();
  frame.remove();
});

it("docks back when the opened window shows an unreadable page", async () => {
  useToolWindowLayout.setState({ viewModes: { project: "float" }, detached: ["project"] });
  const child = {
    closed: false,
    close: vi.fn(),
    get document(): Document {
      throw new DOMException("Blocked a frame with origin from accessing a cross-origin frame.", "SecurityError");
    },
  } as unknown as Window;
  vi.spyOn(window, "open").mockReturnValue(child);
  vi.spyOn(NativeWindow, "getByLabel").mockResolvedValue(null as unknown as NativeWindow);

  function Harness() {
    const mode = useToolWindowLayout((s) => s.viewModes.project);
    return (
      <ToolWindowSurface id="project" title="Project" mode={mode === "float" ? "float" : undefined}>
        Project
      </ToolWindowSurface>
    );
  }
  const view = render(<Harness />);
  await waitFor(() => expect(useToolWindowLayout.getState().viewModes.project).toBeUndefined());
  expect(child.close).toHaveBeenCalled();
  view.unmount();
});

it("moves the panel's editors and splits to the window's document, and back when docked (#15278)", async () => {
  const frame = document.body.appendChild(document.createElement("iframe"));
  const child = frame.contentWindow! as Window & typeof globalThis;
  child.ResizeObserver = window.ResizeObserver;
  child.document.body.innerHTML = '<main id="tool-window"></main>';
  vi.spyOn(window, "open").mockReturnValue(child);
  vi.spyOn(child, "close").mockImplementation(() => {});
  vi.spyOn(NativeWindow, "getByLabel").mockResolvedValue(null);
  vi.spyOn(Webview, "getByLabel").mockResolvedValue(null);
  const listen = vi.spyOn(child.document, "addEventListener");
  const unlisten = vi.spyOn(child.document, "removeEventListener");
  const moves = (calls: unknown[][]) => calls.filter(([type]) => type === "pointermove").length;
  const dragListeners = () => moves(listen.mock.calls) - moves(unlisten.mock.calls);

  let editor!: EditorView;
  function Editor() {
    const host = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
      editor = new EditorView({ doc: "message", parent: host.current! });
      return () => editor.destroy();
    }, []);
    return <div ref={host} />;
  }
  const panel = (mode?: "window") => (
    <ToolWindowSurface id="commit" title="Commit" mode={mode}>
      <SplitGroup id="commit-split">
        <SplitPanel id="changes">
          <Editor />
        </SplitPanel>
        <SplitHandle />
        <SplitPanel id="diff" />
      </SplitGroup>
    </ToolWindowSurface>
  );
  const view = render(panel());
  const first = editor;
  expect(editor.root).toBe(document);

  view.rerender(panel("window"));
  await waitFor(() => expect(editor.root).toBe(child.document));
  expect(dragListeners()).toBe(1);

  view.rerender(panel());
  await waitFor(() => expect(editor.root).toBe(document));
  expect(dragListeners()).toBe(0);
  expect(editor).toBe(first);
  view.unmount();
  frame.remove();
});

it("does not destroy a native window again after it closes itself", async () => {
  useToolWindowLayout.setState({ detached: ["project"], viewModes: { project: "window" } });
  const frame = document.body.appendChild(document.createElement("iframe"));
  const child = frame.contentWindow!;
  child.document.body.innerHTML = '<main id="tool-window"></main>';
  vi.spyOn(window, "open").mockReturnValue(child);
  vi.spyOn(child, "close").mockImplementation(() => {});
  let destroyed: (() => void) | undefined;
  const native = {
    destroy: vi.fn(),
    once: vi.fn((_event: string, handler: () => void) => {
      destroyed = handler;
    }),
    isFullscreen: vi.fn(),
    onResized: vi.fn(),
  };
  vi.spyOn(NativeWindow, "getByLabel").mockResolvedValue(native as unknown as NativeWindow);
  vi.spyOn(Webview, "getByLabel").mockResolvedValue({
    setZoom: vi.fn().mockResolvedValue(undefined),
  } as unknown as Webview);

  function Harness() {
    const detached = useToolWindowLayout((s) => s.detached.includes("project"));
    const mode = useToolWindowLayout((s) => s.viewModes.project);
    return detached ? (
      <ToolWindowSurface id="project" title="Project" mode={mode === "window" ? "window" : undefined}>
        Project
      </ToolWindowSurface>
    ) : null;
  }

  const view = render(<Harness />);
  await waitFor(() => expect(child.document.getElementById("tool-window")!.childElementCount).toBe(1));
  await waitFor(() => expect(destroyed).toBeDefined());
  act(() => destroyed!());
  await waitFor(() => expect(useToolWindowLayout.getState().detached).toEqual([]));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(native.destroy).not.toHaveBeenCalled();
  expect(child.close).toHaveBeenCalledOnce();
  view.unmount();
  frame.remove();
});
