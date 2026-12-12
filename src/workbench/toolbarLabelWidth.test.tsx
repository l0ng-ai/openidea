import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { useState } from "react";
import { useToolbarLabelWidth } from "./toolbarLabelWidth";

function Bar() {
  const [bar, setBar] = useState<HTMLElement | null>(null);
  useToolbarLabelWidth(bar);
  return (
    <header ref={setBar} data-testid="bar">
      <div data-item="squeezed" />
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

it("leaves a squeezed item the width of its content when dividing the space between labels", () => {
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
  const { getByTestId } = render(<Bar />);
  // 200 wide, 30 for the squeezed item, the label item's other content 0: 170 for the label.
  expect(getByTestId("bar").style.getPropertyValue("--toolbar-label-width")).toBe("170px");
});
