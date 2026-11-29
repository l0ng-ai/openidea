// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { horizontalScrollHold } from "./horizontalScrollHold";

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

// A line-end hint that leaves on an edit shrinks the scroll range; the spacer at the visible right
// edge keeps a horizontally scrolled view where it is instead of letting the browser pull it left.
it("keeps a spacer at the visible right edge as the view scrolls", () => {
  const view = mount();
  const scroller = view.scrollDOM;
  const spacer = scroller.querySelector<HTMLElement>(":scope > .cm-openidea-scrollHold")!;
  expect(spacer.getAttribute("aria-hidden")).toBe("true");
  Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 500 });
  scroller.scrollLeft = 40;
  scroller.dispatchEvent(new Event("scroll"));
  expect(spacer.style.left).toBe("539px");
  scroller.scrollLeft = 0;
  scroller.dispatchEvent(new Event("scroll"));
  expect(spacer.style.left).toBe("499px");
});

it("removes the spacer with the editor", () => {
  const view = mount();
  const scroller = view.scrollDOM;
  view.destroy();
  views.splice(views.indexOf(view), 1);
  expect(scroller.querySelector(".cm-openidea-scrollHold")).toBeNull();
});
