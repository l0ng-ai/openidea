import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { useState } from "react";
import { measureLabelWidth, useToolbarLabelWidth } from "./toolbarLabelWidth";

function Bar({ clipped = false }: { clipped?: boolean }) {
  const [bar, setBar] = useState<HTMLElement | null>(null);
  useToolbarLabelWidth(bar);
  return (
    <header ref={setBar} data-testid="bar">
      <div data-item="squeezed" style={{ overflowX: clipped ? "hidden" : "visible" }} />
      <div data-item="label">
        <span data-toolbar-label="">freeDebug</span>
      </div>
    </header>
  );
}

const box = (width: number) => ({
  width,
  height: 20,
  x: 0,
  y: 0,
  top: 0,
  left: 0,
  right: width,
  bottom: 20,
  toJSON() {},
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each([
  ["leaves a squeezed item the width of its content", false, "170px"],
  ["counts only the visible width of an item clipping its content", true, "198px"],
])("%s when dividing the space between labels", async (_, clipped, expected) => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.tagName === "HEADER" ? 200 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
    // The squeezed item's button is 30px wide, but flex-shrink left the item 2px.
    if (this.dataset.item === "squeezed") return 30;
    return this.hasAttribute("data-toolbar-label") ? 300 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.item === "squeezed") return box(2) as DOMRect;
    return box(this.dataset.item === "label" || this.hasAttribute("data-toolbar-label") ? 100 : 0) as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(() => [box(1)] as unknown as DOMRectList);
  const { getByTestId } = render(<Bar clipped={clipped} />);
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  // 200 wide, 30 (clipped: 2) for the squeezed item, the label item's other content 0: the rest for the label.
  expect(getByTestId("bar").style.getPropertyValue("--toolbar-label-width")).toBe(expected);
});

// Issue #11665: the run widget's label alternated between two caps every frame when capping it
// moved another item's measured width by a few pixels.
it("settles on the narrower cap when capping the label asks for the previous one back", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.tagName === "HEADER" ? 200 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-toolbar-label") ? 300 : 0;
  });
  const cap = () => document.querySelector<HTMLElement>("header")?.style.getPropertyValue("--toolbar-label-width");
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    // With the label at 170px the other item measures 3px wider, which leaves the label 167px.
    if (this.dataset.item === "squeezed") return box(cap() === "170px" ? 33 : 30) as DOMRect;
    return box(this.dataset.item === "label" || this.hasAttribute("data-toolbar-label") ? 100 : 0) as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(() => [box(1)] as unknown as DOMRectList);
  const { getByTestId } = render(<Bar clipped />);
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  const bar = getByTestId("bar");
  const caps = [cap()];
  for (let i = 0; i < 4; i++) {
    measureLabelWidth(bar);
    caps.push(cap());
  }
  expect(caps).toEqual(["170px", "167px", "167px", "167px", "167px"]);
});
