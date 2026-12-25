// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { horizontalScrollHold } from "@/editor/core/cm/horizontalScrollHold";
import { resetHorizontalScrollIfFits } from "./format";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function mount(): EditorView {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({
    state: EditorState.create({ doc: "x".repeat(200), extensions: horizontalScrollHold }),
    parent,
  });
  views.push(view);
  return view;
}

function setMetrics(scroller: HTMLElement, clientWidth: number, scrollWidth: number) {
  Object.defineProperty(scroller, "clientWidth", { configurable: true, value: clientWidth });
  Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: scrollWidth });
}

// Pasting one long line and formatting it splits it into short lines; the horizontal-scroll hold
// spacer keeps the old scroll range alive, so the view stays scrolled into empty space (#13794).
it("resets the horizontal scroll when the formatted content fits the viewport", async () => {
  const view = mount();
  const scroller = view.scrollDOM;
  setMetrics(scroller, 500, 2000);
  scroller.scrollLeft = 1500;
  scroller.dispatchEvent(new Event("scroll"));

  // After formatting, the real content fits: the spacer no longer has anything to hold.
  setMetrics(scroller, 500, 400);
  resetHorizontalScrollIfFits(view);
  await vi.waitFor(() => expect(scroller.scrollLeft).toBe(0));
});

it("keeps the horizontal scroll when the content still overflows", async () => {
  const view = mount();
  const scroller = view.scrollDOM;
  setMetrics(scroller, 500, 2000);
  scroller.scrollLeft = 1500;
  scroller.dispatchEvent(new Event("scroll"));

  setMetrics(scroller, 500, 2000);
  resetHorizontalScrollIfFits(view);
  await new Promise((r) => setTimeout(r, 30));
  expect(scroller.scrollLeft).toBe(1500);
});
