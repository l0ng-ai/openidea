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

function setMetrics(scroller: HTMLElement, clientWidth: number, scrollWidth: number) {
  Object.defineProperty(scroller, "clientWidth", { configurable: true, value: clientWidth });
  Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: scrollWidth });
}

// A line-end hint that leaves on an edit shrinks the scroll range; the spacer at the visible right
// edge keeps a horizontally scrolled view where it is instead of letting the browser pull it left.
it("keeps a spacer at the visible right edge as the view scrolls and resets at scrollLeft 0", () => {
  const view = mount();
  const scroller = view.scrollDOM;
  const spacer = scroller.querySelector<HTMLElement>(":scope > .cm-openidea-scrollHold")!;
  expect(spacer.getAttribute("aria-hidden")).toBe("true");
  setMetrics(scroller, 500, 800);
  scroller.scrollLeft = 40;
  scroller.dispatchEvent(new Event("scroll"));
  expect(spacer.style.left).toBe("539px");
  scroller.scrollLeft = 0;
  scroller.dispatchEvent(new Event("scroll"));
  expect(spacer.style.left).toBe("0px");
});

it("caps the spacer at scrollWidth - 1 during right-edge overscroll (#7270)", () => {
  const view = mount();
  const scroller = view.scrollDOM;
  const spacer = scroller.querySelector<HTMLElement>(":scope > .cm-openidea-scrollHold")!;
  setMetrics(scroller, 500, 800);
  // Elastic overscroll pushes scrollLeft past scrollWidth - clientWidth (300).
  scroller.scrollLeft = 340;
  scroller.dispatchEvent(new Event("scroll"));
  expect(spacer.style.left).toBe("799px");
});

it("never places the spacer past scrollWidth on fractional scrollLeft (#7270)", () => {
  const view = mount();
  const scroller = view.scrollDOM;
  const spacer = scroller.querySelector<HTMLElement>(":scope > .cm-openidea-scrollHold")!;
  setMetrics(scroller, 500, 800);
  // Mid-range fractional scroll keeps the full visible edge inside scrollWidth.
  scroller.scrollLeft = 40.5;
  scroller.dispatchEvent(new Event("scroll"));
  expect(spacer.style.left).toBe("540px");
  // Right-edge fractional scroll stays capped so spacer right edge <= scrollWidth.
  scroller.scrollLeft = 300.5;
  scroller.dispatchEvent(new Event("scroll"));
  expect(spacer.style.left).toBe("799px");
});

it("leaves the spacer at 0 when content fits or on negative overscroll", () => {
  const view = mount();
  const scroller = view.scrollDOM;
  const spacer = scroller.querySelector<HTMLElement>(":scope > .cm-openidea-scrollHold")!;
  setMetrics(scroller, 500, 500);
  scroller.scrollLeft = 10;
  scroller.dispatchEvent(new Event("scroll"));
  expect(spacer.style.left).toBe("0px");

  setMetrics(scroller, 500, 800);
  scroller.scrollLeft = -20;
  scroller.dispatchEvent(new Event("scroll"));
  expect(spacer.style.left).toBe("0px");
});

it("tracks a growing scrollWidth when lines become longer and recedes when scrolling left", () => {
  const view = mount();
  const scroller = view.scrollDOM;
  const spacer = scroller.querySelector<HTMLElement>(":scope > .cm-openidea-scrollHold")!;
  setMetrics(scroller, 500, 800);
  scroller.scrollLeft = 300;
  scroller.dispatchEvent(new Event("scroll"));
  expect(spacer.style.left).toBe("799px");

  // Content grows wider: scrolling further right can reach the new end.
  setMetrics(scroller, 500, 1100);
  scroller.scrollLeft = 600;
  scroller.dispatchEvent(new Event("scroll"));
  expect(spacer.style.left).toBe("1099px");

  // Scrolling back left moves the spacer left so the range can shrink.
  scroller.scrollLeft = 100;
  scroller.dispatchEvent(new Event("scroll"));
  expect(spacer.style.left).toBe("599px");
});

it("removes the spacer with the editor", () => {
  const view = mount();
  const scroller = view.scrollDOM;
  view.destroy();
  views.splice(views.indexOf(view), 1);
  expect(scroller.querySelector(".cm-openidea-scrollHold")).toBeNull();
});

it("lets go when a rewrite leaves no text in view, but not while typing (#13794)", async () => {
  const view = mount();
  const scroller = view.scrollDOM;
  const spacer = scroller.querySelector<HTMLElement>(":scope > .cm-openidea-scrollHold")!;
  setMetrics(scroller, 500, 2000);
  scroller.scrollLeft = 1500;
  scroller.dispatchEvent(new Event("scroll"));
  expect(spacer.style.left).toBe("1999px");
  const measured = () =>
    new Promise<void>((resolve) => view.requestMeasure({ read: () => {}, write: () => resolve() }));

  Object.defineProperty(scroller, "scrollWidth", {
    configurable: true,
    get: () => (spacer.style.display === "none" ? 600 : 2000),
  });
  view.dispatch({ changes: { from: 0, insert: "y" }, userEvent: "input.type" });
  await measured();
  expect(spacer.style.left).toBe("1999px");

  view.dispatch({ changes: { from: 0, to: 100, insert: "short\n" }, userEvent: "format.reformat" });
  await measured();
  expect(spacer.style.left).toBe("0px");
});
