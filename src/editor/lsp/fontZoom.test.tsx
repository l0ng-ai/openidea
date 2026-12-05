import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { resetWheelZoomGesture } from "@/platform/wheelZoom";
import { stepFocusedSurfaceFontZoom } from "@/workbench/contributions";
import { DocView } from "./DocView";
import { DOCUMENTATION_FONT_ZOOM_KEY, stepDocumentationFontZoom, useDocumentationFontZoom } from "./fontZoom";

const history = {
  entries: [{ markup: { kind: "plaintext" as const, value: "Shared documentation" }, language: null }],
  index: 0,
};

function Views({ popupOpen = true }: { popupOpen?: boolean }) {
  return (
    <>
      {popupOpen && <DocView key="popup" host="popup" history={history} themeClasses="" />}
      <DocView key="window" host="window" history={history} themeClasses="" />
    </>
  );
}

let now = 1000;

function wheel(
  el: Element,
  deltaY: number,
  modifiers: { ctrlKey?: boolean; metaKey?: boolean } = {},
  gap = 16,
): WheelEvent {
  now += gap;
  const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY, ...modifiers });
  Object.defineProperty(event, "timeStamp", { value: now });
  act(() => {
    el.dispatchEvent(event);
  });
  return event;
}

function enableWheelZoom() {
  act(() => {
    useProject.setState({
      settings: { editor: { general: { wheelZoom: true } } } as never,
    });
  });
}

describe("Quick Documentation font zoom", () => {
  beforeEach(() => {
    act(() => stepDocumentationFontZoom(0));
    localStorage.clear();
    useProject.setState({ settings: null });
    resetWheelZoomGesture();
    now = 1000;
  });

  afterEach(() => {
    cleanup();
    act(() => stepDocumentationFontZoom(0));
    localStorage.clear();
    useProject.setState({ settings: null });
    resetWheelZoomGesture();
  });

  it("shares persisted zoom across open views and restores it when a popup reopens", () => {
    const { container, rerender } = render(<Views />);
    const frames = () => [...container.querySelectorAll<HTMLElement>("[data-lsp-doc]")];

    act(() => stepDocumentationFontZoom(2));

    expect(frames().map((frame) => frame.style.getPropertyValue("--documentation-font-zoom"))).toEqual(["2px", "2px"]);
    expect(localStorage.getItem(DOCUMENTATION_FONT_ZOOM_KEY)).toBe("2");

    rerender(<Views popupOpen={false} />);
    expect(frames()).toHaveLength(1);
    rerender(<Views />);
    expect(frames().map((frame) => frame.style.getPropertyValue("--documentation-font-zoom"))).toEqual(["2px", "2px"]);
  });

  it("clamps to the editor zoom bounds and clears persisted zoom on reset", () => {
    act(() => stepDocumentationFontZoom(100));
    expect(useDocumentationFontZoom.getState().zoom).toBe(36);
    expect(localStorage.getItem(DOCUMENTATION_FONT_ZOOM_KEY)).toBe("36");

    act(() => stepDocumentationFontZoom(1));
    expect(useDocumentationFontZoom.getState().zoom).toBe(36);

    act(() => stepDocumentationFontZoom(-100));
    expect(useDocumentationFontZoom.getState().zoom).toBe(-6);
    expect(localStorage.getItem(DOCUMENTATION_FONT_ZOOM_KEY)).toBe("-6");

    act(() => stepDocumentationFontZoom(-1));
    expect(useDocumentationFontZoom.getState().zoom).toBe(-6);

    act(() => stepDocumentationFontZoom(0));
    expect(useDocumentationFontZoom.getState().zoom).toBe(0);
    expect(localStorage.getItem(DOCUMENTATION_FONT_ZOOM_KEY)).toBeNull();
  });

  it("routes focused Increase, Decrease and Reset Font Size steps to documentation", () => {
    const { container } = render(<Views />);
    const frame = container.querySelector<HTMLElement>('[data-lsp-doc="popup"]')!;
    frame.focus();

    expect(stepFocusedSurfaceFontZoom(1)).toBe(true);
    expect(useDocumentationFontZoom.getState().zoom).toBe(1);
    expect(stepFocusedSurfaceFontZoom(-1)).toBe(true);
    expect(useDocumentationFontZoom.getState().zoom).toBe(0);
    act(() => stepDocumentationFontZoom(3));
    expect(stepFocusedSurfaceFontZoom(0)).toBe(true);
    expect(useDocumentationFontZoom.getState().zoom).toBe(0);
    expect(localStorage.getItem(DOCUMENTATION_FONT_ZOOM_KEY)).toBeNull();
  });

  it("honors the wheel zoom setting and Ctrl/Cmd modifiers without swallowing plain scrolling", () => {
    const { container } = render(<Views />);
    const frame = container.querySelector<HTMLElement>('[data-lsp-doc="popup"]')!;

    const disabled = wheel(frame, -100, { metaKey: true });
    expect(disabled.defaultPrevented).toBe(false);
    expect(useDocumentationFontZoom.getState().zoom).toBe(0);
    expect(localStorage.getItem(DOCUMENTATION_FONT_ZOOM_KEY)).toBeNull();

    enableWheelZoom();
    resetWheelZoomGesture();
    const zoomIn = wheel(frame, -100, { ctrlKey: true });
    expect(zoomIn.defaultPrevented).toBe(true);
    expect(useDocumentationFontZoom.getState().zoom).toBe(1);
    expect(localStorage.getItem(DOCUMENTATION_FONT_ZOOM_KEY)).toBe("1");

    resetWheelZoomGesture();
    const zoomOut = wheel(frame, 100, { metaKey: true });
    expect(zoomOut.defaultPrevented).toBe(true);
    expect(useDocumentationFontZoom.getState().zoom).toBe(0);

    resetWheelZoomGesture();
    const plain = wheel(frame, -100);
    expect(plain.defaultPrevented).toBe(false);
    expect(useDocumentationFontZoom.getState().zoom).toBe(0);
  });

  it("prevents scrolling while ignoring shrinking wheel inertia and steps at the bounds", () => {
    enableWheelZoom();
    const { container } = render(<Views />);
    const frame = container.querySelector<HTMLElement>('[data-lsp-doc="popup"]')!;

    for (const [index, delta] of [-8, -12, -15, -14, -12, -9].entries()) {
      const event = wheel(frame, delta, { ctrlKey: true });
      expect(event.defaultPrevented).toBe(true);
      expect(useDocumentationFontZoom.getState().zoom).toBe(index + 1);
    }
    for (const delta of [-6, -4, -5]) {
      const event = wheel(frame, delta, { ctrlKey: true });
      expect(event.defaultPrevented).toBe(true);
      expect(useDocumentationFontZoom.getState().zoom).toBe(6);
    }

    act(() => stepDocumentationFontZoom(100));
    resetWheelZoomGesture();
    const bounded = wheel(frame, -100, { ctrlKey: true });
    expect(bounded.defaultPrevented).toBe(true);
    expect(useDocumentationFontZoom.getState().zoom).toBe(36);
  });

  it("loads a newly created model from localStorage", async () => {
    localStorage.setItem(DOCUMENTATION_FONT_ZOOM_KEY, "7");
    vi.resetModules();
    const fresh = await import("./fontZoom");

    expect(fresh.useDocumentationFontZoom.getState().zoom).toBe(7);
    act(() => fresh.stepDocumentationFontZoom(1));
    expect(fresh.useDocumentationFontZoom.getState().zoom).toBe(8);
    expect(localStorage.getItem(DOCUMENTATION_FONT_ZOOM_KEY)).toBe("8");
  });
});
