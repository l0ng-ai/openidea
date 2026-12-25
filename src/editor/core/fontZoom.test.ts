import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useEditorRegistry, type TextEditorHandle } from "@/editor/api";
import { useProject } from "@/platform/project";
import { registerAction } from "@/platform/actions";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { fontZoom, resetAllEditorsFontZoom, setFontZoom, stepAllEditorsFontZoom, wheelZoom } from "./cm/prefs";
import { createMemoryBackend } from "./backend";
import { EditorController } from "./controller";
import { resetWheelZoomGesture } from "@/platform/wheelZoom";

const zoomOf = (view: EditorView) => view.state.field(fontZoom, false);

describe("editor font zoom (active editor by default, all editors when configured)", () => {
  const handles: TextEditorHandle[] = [];
  const makeView = (extensions = [fontZoom, wheelZoom]) => {
    const parent = document.createElement("div");
    document.body.append(parent);
    const view = new EditorView({ parent, state: EditorState.create({ extensions }) });
    const handle = { view } as TextEditorHandle;
    useEditorRegistry.getState().editors.add(handle);
    handles.push(handle);
    return view;
  };
  beforeEach(() => {
    resetWheelZoomGesture();
    resetAllEditorsFontZoom();
    useProject.setState({ settings: null });
  });
  afterEach(() => {
    for (const handle of handles) {
      useEditorRegistry.getState().editors.delete(handle);
      handle.view.destroy();
      handle.view.dom.parentElement?.remove();
    }
    handles.length = 0;
    resetAllEditorsFontZoom();
    useProject.setState({ settings: null });
  });

  it("zooms only the active editor from ⌘/Ctrl+wheel by default (IDEA parity)", () => {
    const first = makeView();
    const second = makeView();
    first.contentDOM.dispatchEvent(new WheelEvent("wheel", { bubbles: true, ctrlKey: true, deltaY: -10 }));
    expect(zoomOf(first)).toBe(1);
    expect(zoomOf(second)).toBe(0);
    expect(zoomOf(makeView())).toBe(0);
    second.contentDOM.dispatchEvent(new WheelEvent("wheel", { bubbles: true, ctrlKey: true, deltaY: 10 }));
    expect(zoomOf(first)).toBe(1);
    expect(zoomOf(second)).toBe(-1);
  });

  it("doesn't zoom from the inertia of a scroll when ⌘/Ctrl is pressed during it", () => {
    const view = makeView();
    const plain = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -40 });
    view.contentDOM.dispatchEvent(plain);
    const coasting = new WheelEvent("wheel", { bubbles: true, cancelable: true, metaKey: true, deltaY: -20 });
    view.contentDOM.dispatchEvent(coasting);
    expect(coasting.defaultPrevented).toBe(false);
    expect(zoomOf(view)).toBe(0);
  });

  it("zooms when no enabled keymap action claims the gesture", () => {
    const original = useKeymap.getState();
    const view = makeView();
    const run = vi.fn();
    let enabled = true;
    const unregister = registerAction({ id: "test.wheel", title: "Test", enabled: () => enabled, run });
    const uninstall = installKeyboardDispatcher(window);
    useKeymap.setState({ overrides: { "test.wheel": ["Ctrl+WheelUp"] } });
    const scroll = (deltaY: number) => {
      const event = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY,
        deltaMode: WheelEvent.DOM_DELTA_LINE,
      });
      view.contentDOM.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    };
    try {
      scroll(-1);
      expect(run).toHaveBeenCalledOnce();
      expect(zoomOf(view)).toBe(0);
      scroll(1);
      expect(zoomOf(view)).toBe(-1);
      enabled = false;
      scroll(-1);
      expect(run).toHaveBeenCalledOnce();
      expect(zoomOf(view)).toBe(0);
    } finally {
      uninstall();
      unregister();
      useKeymap.setState(original);
    }
  });

  it("zooms every open editor from ⌘/Ctrl+wheel when wheelZoomScope is 'all' (#2480)", () => {
    useProject.setState({ settings: { editor: { general: { wheelZoomScope: "all" } } } } as never);
    const first = makeView();
    const second = makeView();
    first.contentDOM.dispatchEvent(new WheelEvent("wheel", { bubbles: true, ctrlKey: true, deltaY: -10 }));
    expect(zoomOf(first)).toBe(1);
    expect(zoomOf(second)).toBe(1);
    second.contentDOM.dispatchEvent(new WheelEvent("wheel", { bubbles: true, ctrlKey: true, deltaY: 10 }));
    expect(zoomOf(first)).toBe(0);
    expect(zoomOf(second)).toBe(0);
  });

  it("ignores the wheel without ⌘/Ctrl", () => {
    const first = makeView();
    makeView();
    first.contentDOM.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -10 }));
    expect(zoomOf(first)).toBe(0);
  });

  it("sets whole-pixel letter spacing for zoomed text when enabled", () => {
    useProject.setState({ settings: { editor: { fontSize: 13, wholePixelWidth: true } } } as never);
    const view = makeView();
    view.dispatch({ effects: setFontZoom.of(2) });
    expect(view.dom.style.getPropertyValue("--openidea-editor-letter-spacing")).toBe("0px");
    useProject.setState({ settings: { editor: { fontSize: 13 } } } as never);
    const off = makeView();
    off.dispatch({ effects: setFontZoom.of(2) });
    expect(off.dom.style.getPropertyValue("--openidea-editor-letter-spacing")).toBe("");
  });

  it("steps the zoomed line height by the configured multiplier", () => {
    useProject.setState({ settings: { editor: { fontSize: 13, lineHeight: 22, lineSpacing: 1.5 } } } as never);
    const view = makeView();
    view.dispatch({ effects: setFontZoom.of(2) });
    expect(view.dom.style.getPropertyValue("--openidea-editor-line-height")).toContain("+ 3.38px");
  });

  it("keeps the shared zoom within -6..36", () => {
    const first = makeView();
    const second = makeView();
    first.dispatch({ effects: setFontZoom.of(36) });
    stepAllEditorsFontZoom(first, 1);
    expect(zoomOf(first)).toBe(36);
    expect(zoomOf(second)).toBe(0);
    stepAllEditorsFontZoom(first, -1);
    expect(zoomOf(first)).toBe(35);
    expect(zoomOf(second)).toBe(35);
  });

  it("leaves views without the zoom field alone", () => {
    const first = makeView();
    const plain = makeView([]);
    stepAllEditorsFontZoom(first, 1);
    expect(zoomOf(first)).toBe(1);
    expect(zoomOf(plain)).toBeUndefined();
  });

  it("seeds newly opened editors and resets them all", () => {
    const first = makeView();
    stepAllEditorsFontZoom(first, 2);
    expect(zoomOf(makeView())).toBe(2);
    resetAllEditorsFontZoom();
    expect(zoomOf(first)).toBe(0);
    expect(zoomOf(makeView())).toBe(0);
  });

  it("gives a hidden tab the zoom set meanwhile, and leaves its own zoom alone otherwise", async () => {
    const controller = new EditorController(createMemoryBackend({ "/p/a.ts": "a", "/p/b.ts": "b" }));
    controller.start();
    await controller.openFile("/p/a.ts");
    const a = controller.activeSlot!;
    await controller.openFile("/p/b.ts");
    const b = controller.activeSlot!;
    const parent = document.createElement("div");
    stepAllEditorsFontZoom(b.mount(parent), 3);
    b.unmount();
    // Its state is from before the zoom.
    expect(zoomOf(a.mount(parent))).toBe(3);
    a.view!.dispatch({ effects: setFontZoom.of(5) });
    a.unmount();
    expect(zoomOf(a.mount(parent))).toBe(5);
    a.unmount();
    resetAllEditorsFontZoom();
    expect(zoomOf(a.mount(parent))).toBe(0);
    a.unmount();
  });

  it("keeps the zoom of all editors after a restart", async () => {
    stepAllEditorsFontZoom(makeView(), 4);
    vi.resetModules();
    const restarted = await import("./cm/prefs");
    expect(restarted.getSharedFontZoom()).toBe(4);
    resetAllEditorsFontZoom();
    vi.resetModules();
    expect((await import("./cm/prefs")).getSharedFontZoom()).toBe(0);
  });
});
