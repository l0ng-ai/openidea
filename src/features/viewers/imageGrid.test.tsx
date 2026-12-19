import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { executeAction } from "@/platform/actions";
import { activate as activateViewers } from "./index";
import { GRID_MIN_ZOOM, ImageViewer, useImageViewers } from "./ImageViewer";
import { imageInput } from "./fileKinds";
import styles from "./Viewers.module.css";

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: vi.fn(() => Promise.reject(new Error("no backend"))),
  };
});

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2"/>';
const image = () => document.querySelector("img")!;
const grid = () => document.querySelector<HTMLElement>(`.${styles.grid}`);
const translate = (el: HTMLElement) =>
  /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(el.style.transform)!.slice(1, 3).map(Number) as [number, number];
const gridButton = () => screen.getByRole("button", { name: "Show Grid" });

/** Renders a 4 × 2 image at 100% (jsdom has no layout, so it fits at actual size). */
function show() {
  render(<ImageViewer input={imageInput("/p/a.svg")} source={SVG} />);
  // jsdom loads no image: report the natural size the way the viewer measures it.
  const loaded = image().src;
  vi.spyOn(window, "Image").mockImplementation(function (this: HTMLImageElement) {
    const probe = document.createElement("img");
    Object.defineProperty(probe, "naturalWidth", { value: 4 });
    Object.defineProperty(probe, "naturalHeight", { value: 2 });
    queueMicrotask(() => probe.src === loaded && probe.onload?.(new Event("load")));
    return probe;
  } as unknown as typeof Image);
  fireEvent.load(image());
}

function zoomTo(min: number) {
  const viewer = useImageViewers.getState().active!;
  for (let i = 0; i < 20 && Number.parseFloat(image().style.transform.split("scale(")[1] ?? "1") < min; i++)
    act(() => viewer.zoom(1));
}

describe("image viewer grid", () => {
  let dispose: () => void;
  beforeEach(() => {
    localStorage.clear();
    useImageViewers.setState({ grid: false, chessboard: true });
    dispose = activateViewers();
  });
  afterEach(() => {
    cleanup();
    dispose();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("is off by default and toggles from the toolbar, remembering the choice", async () => {
    show();
    await act(async () => {});
    expect(gridButton().getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(gridButton());
    expect(useImageViewers.getState().grid).toBe(true);
    expect(gridButton().getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("openidea.imageViewer.grid")).toBe("true");
    await act(() => executeAction("image.toggleGrid"));
    expect(useImageViewers.getState().grid).toBe(false);
    expect(localStorage.getItem("openidea.imageViewer.grid")).toBe("false");
  });

  it("draws one cell per image pixel only from IDEA's minimum zoom on", async () => {
    show();
    await act(async () => {});
    act(() => useImageViewers.setState({ grid: true }));
    expect(image().style.transform).toContain("scale(1)");
    expect(grid()).toBeNull();

    zoomTo(GRID_MIN_ZOOM);
    const z = Number.parseFloat(image().style.transform.split("scale(")[1]!);
    expect(z).toBeGreaterThanOrEqual(GRID_MIN_ZOOM);
    const lines = grid()!;
    expect(lines.style.getPropertyValue("--cell")).toBe(`${z}px`);
    // The image is pixelated wherever the grid is shown, so cells match visible pixels.
    expect(image().classList.contains(styles.pixelated!)).toBe(true);
    // Covers only what the canvas shows: panned 1.5 pixels past its top-left corner, the grid
    // starts on the edge of the second pixel column and row.
    const [x0, y0] = translate(image());
    fireEvent.wheel(image().parentElement!, { deltaX: x0 + 1.5 * z, deltaY: y0 + 1.5 * z });
    const [x, y] = translate(image());
    expect(x).toBeCloseTo(-1.5 * z);
    expect(y).toBeCloseTo(-1.5 * z);
    const [left, top] = translate(lines);
    expect(left).toBeCloseTo(x + z);
    expect(top).toBeCloseTo(y + z);
    // Three columns and one row left, plus the closing line.
    const css = lines.getAttribute("style")!;
    expect(css).toContain(`min(${3 * z + 1}px`);
    expect(css).toContain(`min(${1 * z + 1}px`);
    // Panned past the whole image, there is nothing to draw.
    fireEvent.wheel(image().parentElement!, { deltaX: 4 * z, deltaY: 0 });
    expect(grid()).toBeNull();
    fireEvent.wheel(image().parentElement!, { deltaX: -4 * z, deltaY: 0 });
    expect(grid()).not.toBeNull();

    act(() => useImageViewers.getState().active!.zoom(-1));
    expect(grid()).toBeNull();
    zoomTo(GRID_MIN_ZOOM);
    act(() => useImageViewers.setState({ grid: false }));
    expect(grid()).toBeNull();
  });

  it("starts with the grid the user left on, and off when nothing is stored", async () => {
    vi.resetModules();
    localStorage.setItem("openidea.imageViewer.grid", "true");
    expect((await import("./ImageViewer")).useImageViewers.getState().grid).toBe(true);
    vi.resetModules();
    localStorage.removeItem("openidea.imageViewer.grid");
    expect((await import("./ImageViewer")).useImageViewers.getState().grid).toBe(false);
    vi.resetModules();
    localStorage.setItem("openidea.imageViewer.grid", "yes");
    expect((await import("./ImageViewer")).useImageViewers.getState().grid).toBe(false);
  });
});
