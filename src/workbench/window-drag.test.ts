import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFullscreenDragGuard, installWindowDrag } from "./window-drag";

const invokeMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<unknown>>());

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke: invokeMock,
}));

describe("installWindowDrag", () => {
  let uninstall: () => void;
  let bar: HTMLElement;
  let region: HTMLElement;
  let button: HTMLButtonElement;
  const start = vi.fn();
  const toggleMaximize = vi.fn();

  beforeEach(() => {
    start.mockClear();
    toggleMaximize.mockClear();
    uninstall = installWindowDrag({ enabled: true, start, toggleMaximize });
    bar = document.body.appendChild(document.createElement("header"));
    region = bar.appendChild(document.createElement("div"));
    region.setAttribute("data-window-drag-region", "");
    button = bar.appendChild(document.createElement("button"));
  });
  afterEach(() => {
    uninstall();
    bar.remove();
  });

  const mouse = (el: EventTarget, type: string, init: MouseEventInit = {}) => {
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, button: 0, detail: 1, ...init });
    el.dispatchEvent(e);
    return e;
  };

  it("starts a native drag only while the primary button is held", () => {
    const e = mouse(region, "mousedown", { buttons: 1 });
    expect(start).toHaveBeenCalledOnce();
    expect(e.defaultPrevented).toBe(true);
  });

  it("does not drag for a tap whose mousedown arrives after the release", () => {
    mouse(region, "mousedown", { buttons: 0 });
    expect(start).not.toHaveBeenCalled();
  });

  it("ignores presses on controls, other buttons and the region's children", () => {
    mouse(button, "mousedown", { buttons: 1 });
    mouse(region, "mousedown", { buttons: 2, button: 2 });
    const child = region.appendChild(document.createElement("span"));
    mouse(child, "mousedown", { buttons: 1 });
    expect(start).not.toHaveBeenCalled();
  });

  it("zooms on the mouseup of a double click that did not move, not on a drag away", () => {
    mouse(region, "mousedown", { detail: 2, clientX: 5, clientY: 5, buttons: 1 });
    expect(start).not.toHaveBeenCalled();
    mouse(region, "mouseup", { detail: 2, clientX: 5, clientY: 5 });
    expect(toggleMaximize).toHaveBeenCalledOnce();

    mouse(region, "mousedown", { detail: 2, clientX: 5, clientY: 5, buttons: 1 });
    mouse(region, "mouseup", { detail: 2, clientX: 40, clientY: 5 });
    expect(toggleMaximize).toHaveBeenCalledOnce();
  });

  it("does nothing when disabled or after uninstall", () => {
    uninstall();
    uninstall = installWindowDrag({ enabled: false, start, toggleMaximize });
    mouse(region, "mousedown", { buttons: 1 });
    expect(start).not.toHaveBeenCalled();
  });
});

describe("installWindowDrag startOnMove (Windows)", () => {
  let uninstall: () => void;
  let bar: HTMLElement;
  let region: HTMLElement;
  const start = vi.fn();
  const toggleMaximize = vi.fn();

  beforeEach(() => {
    start.mockClear();
    toggleMaximize.mockClear();
    uninstall = installWindowDrag({ enabled: true, start, toggleMaximize, startOnMove: true });
    bar = document.body.appendChild(document.createElement("header"));
    region = bar.appendChild(document.createElement("div"));
    region.setAttribute("data-window-drag-region", "");
  });
  afterEach(() => {
    uninstall();
    bar.remove();
  });

  const mouse = (el: EventTarget, type: string, init: MouseEventInit = {}) => {
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, button: 0, detail: 1, ...init });
    el.dispatchEvent(e);
    return e;
  };

  it("does not start a drag on a title-bar press alone", () => {
    mouse(region, "mousedown", { buttons: 1, clientX: 10, clientY: 10 });
    expect(start).not.toHaveBeenCalled();
  });

  it("starts a drag once the pointer moves far enough while the button is held", () => {
    mouse(region, "mousedown", { buttons: 1, clientX: 10, clientY: 10 });
    mouse(document, "mousemove", { buttons: 1, clientX: 12, clientY: 10 });
    expect(start).not.toHaveBeenCalled();
    mouse(document, "mousemove", { buttons: 1, clientX: 20, clientY: 10 });
    expect(start).toHaveBeenCalledOnce();
    mouse(document, "mousemove", { buttons: 1, clientX: 30, clientY: 10 });
    expect(start).toHaveBeenCalledOnce();
  });

  it("does not start a drag if the button is released before the pointer moves", () => {
    mouse(region, "mousedown", { buttons: 1, clientX: 10, clientY: 10 });
    mouse(document, "mouseup", { clientX: 10, clientY: 10 });
    mouse(document, "mousemove", { buttons: 0, clientX: 20, clientY: 10 });
    expect(start).not.toHaveBeenCalled();
  });

  it("does not arm a drag when mousedown arrives with the button already released", () => {
    mouse(region, "mousedown", { buttons: 0, clientX: 10, clientY: 10 });
    mouse(document, "mousemove", { buttons: 1, clientX: 20, clientY: 10 });
    expect(start).not.toHaveBeenCalled();
  });

  it("toggles maximize on the second press of a double click, without dragging", () => {
    mouse(region, "mousedown", { detail: 2, buttons: 1, clientX: 10, clientY: 10 });
    expect(toggleMaximize).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    mouse(document, "mousemove", { buttons: 1, clientX: 20, clientY: 10 });
    expect(start).not.toHaveBeenCalled();
  });

  it("does not start a drag or zoom while full screen", () => {
    uninstall();
    uninstall = installWindowDrag({
      enabled: true,
      start,
      toggleMaximize,
      startOnMove: true,
      isFullscreen: () => true,
    });
    mouse(region, "mousedown", { buttons: 1, clientX: 10, clientY: 10 });
    mouse(document, "mousemove", { buttons: 1, clientX: 20, clientY: 10 });
    mouse(region, "mousedown", { detail: 2, buttons: 1, clientX: 10, clientY: 10 });
    expect(start).not.toHaveBeenCalled();
    expect(toggleMaximize).not.toHaveBeenCalled();
  });

  it("disarms a pending drag on window blur after a missed mouseup", () => {
    mouse(region, "mousedown", { buttons: 1, clientX: 10, clientY: 10 });
    window.dispatchEvent(new Event("blur"));
    mouse(document, "mousemove", { buttons: 1, clientX: 30, clientY: 10 });
    expect(start).not.toHaveBeenCalled();
  });

  it("disarms a pending drag when mousemove arrives with the primary button released", () => {
    mouse(region, "mousedown", { buttons: 1, clientX: 10, clientY: 10 });
    mouse(document, "mousemove", { buttons: 0, clientX: 11, clientY: 10 });
    mouse(document, "mousemove", { buttons: 1, clientX: 30, clientY: 10 });
    expect(start).not.toHaveBeenCalled();
  });

  it("disarms a pending drag when a later mousedown happens outside the drag region", () => {
    const content = document.body.appendChild(document.createElement("div"));
    try {
      mouse(region, "mousedown", { buttons: 1, clientX: 10, clientY: 10 });
      mouse(content, "mousedown", { buttons: 1, clientX: 12, clientY: 100 });
      mouse(content, "mousemove", { buttons: 1, clientX: 50, clientY: 100 });
      expect(start).not.toHaveBeenCalled();
    } finally {
      content.remove();
    }
  });

  it("uses native internal_toggle_maximize by default and ignores rejections", async () => {
    invokeMock.mockReset();
    invokeMock.mockRejectedValueOnce(new Error("window is not maximizable"));
    uninstall();
    uninstall = installWindowDrag({ enabled: true, start, startOnMove: true });
    mouse(region, "mousedown", { detail: 2, buttons: 1, clientX: 10, clientY: 10 });
    expect(invokeMock).toHaveBeenCalledWith("plugin:window|internal_toggle_maximize");
    // Flush microtasks so an unhandled rejection would surface in vitest.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

describe("installFullscreenDragGuard", () => {
  it("keeps title bar presses from Tauri's drag script only while in full screen", () => {
    let fullscreen = true;
    const uninstall = installFullscreenDragGuard(() => fullscreen);
    const bar = document.body.appendChild(document.createElement("header"));
    bar.setAttribute("data-tauri-drag-region", "");
    const button = bar.appendChild(document.createElement("button"));
    const seen = vi.fn();
    document.addEventListener("mousedown", seen);
    const press = (el: Element) =>
      el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, composed: true, button: 0, detail: 2 }));
    try {
      press(bar);
      expect(seen).not.toHaveBeenCalled();
      press(button);
      expect(seen).toHaveBeenCalledOnce();
      fullscreen = false;
      press(bar);
      expect(seen).toHaveBeenCalledTimes(2);
    } finally {
      document.removeEventListener("mousedown", seen);
      uninstall();
      bar.remove();
    }
  });
});
