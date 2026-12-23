import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "./project";
import { animateWheel, installSmoothWheel, setSmoothWheel, WHEEL_DEVICE_EVENT } from "./smoothWheel";

let now = 0;
let frames: Map<number, FrameRequestCallback>;
let dispose: () => void;

const device = (notched: boolean) => window.dispatchEvent(new CustomEvent(WHEEL_DEVICE_EVENT, { detail: notched }));

/** Runs animation frames 16 ms apart; returns the offset after each. */
function run(el: HTMLElement, count = 30, between = () => {}): number[] {
  const seen: number[] = [];
  for (let i = 0; i < count && frames.size; i++) {
    now += 16;
    const due = [...frames.values()];
    frames.clear();
    for (const frame of due) frame(now);
    seen.push(el.scrollTop);
    between();
  }
  return seen;
}

function scroller(parent: HTMLElement = document.body, content = 1000, style = "overflow-y: auto") {
  const el = document.createElement("div");
  el.style.cssText = style;
  parent.append(el);
  const box = { content, top: 0, left: 0 };
  Object.defineProperties(el, {
    clientHeight: { get: () => 100 },
    clientWidth: { get: () => 100 },
    scrollHeight: { get: () => box.content },
    scrollWidth: { get: () => box.content },
    scrollTop: { get: () => box.top, set: (v: number) => (box.top = Math.max(0, Math.min(box.content - 100, v))) },
    scrollLeft: { get: () => box.left, set: (v: number) => (box.left = Math.max(0, Math.min(box.content - 100, v))) },
  });
  return Object.assign(el, { box });
}

function wheel(el: Element, deltaY: number, init: WheelEventInit = {}) {
  const event = new WheelEvent("wheel", { deltaY, bubbles: true, composed: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  return event.defaultPrevented;
}

beforeEach(() => {
  now = 1000;
  frames = new Map();
  let id = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((f) => (frames.set(++id, f), id));
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((f) => void frames.delete(f));
  dispose = installSmoothWheel(window);
  setSmoothWheel(true);
  device(true);
});

afterEach(() => {
  device(false);
  dispose();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  delete document.documentElement.dataset.reduceMotion;
  useProject.setState({ settings: null });
});

describe("smooth wheel", () => {
  it("moves a notch gradually, by exactly its distance, and then rests", () => {
    const el = scroller();
    expect(wheel(el, 120)).toBe(true);
    const seen = run(el);
    expect(seen.length).toBeGreaterThan(5);
    expect(seen).toEqual(seen.toSorted((a, b) => a - b));
    expect(seen[0]).toBeLessThan(20);
    expect(el.scrollTop).toBe(120);
    expect(frames.size).toBe(0);
  });

  it("extends a running animation from where it is, keeping the total distance", () => {
    const el = scroller();
    wheel(el, 120);
    const [, , before] = run(el, 3);
    wheel(el, 80);
    wheel(el, 40);
    expect(frames.size).toBe(1);
    const seen = run(el);
    expect(seen[0]).toBeGreaterThanOrEqual(before!);
    expect(el.scrollTop).toBe(240);
  });

  it("turns back at once from a wheel past the end", () => {
    const el = scroller(document.body, 200);
    wheel(el, 400);
    run(el, 3);
    wheel(el, -40);
    run(el);
    expect(el.scrollTop).toBe(60);
  });

  it("has no wheel listener, and leaves the event alone, unless a notched wheel is in use", () => {
    const el = scroller();
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    wheel(el, 200);
    run(el, 2);
    device(false);
    expect(remove.mock.calls.some(([type]) => type === "wheel")).toBe(true);
    expect(frames.size).toBe(0);
    // A trackpad gesture, as WebKit reports one: many small deltas, then a coasting tail.
    for (const delta of [1, 3, 8, 21, 34, 40, 38, 31, 22, 14, 8, 4, 2, 1]) expect(wheel(el, delta)).toBe(false);
    expect(add.mock.calls.some(([type]) => type === "wheel")).toBe(false);
    device(true);
    expect(wheel(el, 4)).toBe(true);
  });

  it("applies the setting and Reduce motion at once", () => {
    const el = scroller();
    setSmoothWheel(false);
    expect(wheel(el, 40)).toBe(false);
    setSmoothWheel(true);
    document.documentElement.dataset.reduceMotion = "";
    expect(wheel(el, 40)).toBe(false);
    delete document.documentElement.dataset.reduceMotion;
    expect(wheel(el, 40)).toBe(true);
  });

  it("leaves zooming, consumed, uncancelable and diagonal events to others", () => {
    const el = scroller();
    expect(wheel(el, 40, { metaKey: true })).toBe(false);
    expect(wheel(el, 40, { ctrlKey: true })).toBe(false);
    expect(wheel(el, 40, { cancelable: false })).toBe(false);
    expect(wheel(el, 40, { deltaX: 40 })).toBe(false);
    el.addEventListener("wheel", (e) => e.preventDefault(), { once: true });
    wheel(el, 40);
    expect(frames.size).toBe(0);
  });

  it.each(["<div class='xterm'></div>", "<div data-wheel-scroll></div>", "<textarea></textarea>", "<select></select>"])(
    "leaves %s to itself",
    (html) => {
      const el = scroller();
      el.innerHTML = html;
      expect(wheel(el.firstElementChild!, 40)).toBe(false);
    },
  );

  it("scrolls the nearest scroller with room and chains at its edge", () => {
    const outer = scroller();
    const inner = scroller(outer, 150);
    wheel(inner, 200);
    run(inner, 2);
    // Still moving: the gesture stays with it.
    wheel(inner, 100);
    run(inner);
    expect([inner.scrollTop, outer.scrollTop]).toEqual([50, 0]);
    wheel(inner, 40);
    run(outer);
    expect([inner.scrollTop, outer.scrollTop]).toEqual([50, 40]);
  });

  it("does not chain out of overscroll containment or a fixed popup", () => {
    const outer = scroller();
    const contained = scroller(outer, 100, "overflow-y: auto; overscroll-behavior-y: contain");
    contained.style.setProperty("overscroll-behavior-y", "contain");
    const style = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) =>
      el === contained
        ? ({ overflowY: "auto", overscrollBehaviorY: "contain", position: "static" } as CSSStyleDeclaration)
        : style(el),
    );
    expect(wheel(contained, 40)).toBe(false);
    const popup = document.createElement("div");
    popup.style.position = "fixed";
    outer.append(popup);
    expect(wheel(popup, 40)).toBe(false);
  });

  it("scrolls sideways when the notch is horizontal", () => {
    const el = scroller(document.body, 1000, "overflow-x: auto");
    expect(wheel(el, 0, { deltaX: 80, shiftKey: true })).toBe(true);
    run(el);
    expect([el.scrollLeft, el.scrollTop]).toEqual([80, 0]);
  });

  it("covers the same distance on screen at any IDE zoom", () => {
    useProject.setState({ settings: { appearance: { zoom: 200 } } as never });
    const el = scroller();
    wheel(el, 120);
    run(el);
    expect(el.scrollTop).toBe(60);
  });

  it.each(["pointerdown", "keydown"])("stops at a %s", (type) => {
    const el = scroller();
    wheel(el, 200);
    run(el, 4);
    const at = el.scrollTop;
    el.dispatchEvent(new Event(type, { bubbles: true }));
    expect(frames.size).toBe(0);
    expect(el.scrollTop).toBe(at);
  });

  it("gives way to a programmatic scroll", () => {
    const el = scroller();
    wheel(el, 200);
    run(el, 3);
    el.scrollTop = 700;
    run(el);
    expect(el.scrollTop).toBe(700);
  });

  it("keeps going when rows above the view are measured", () => {
    const el = scroller();
    el.scrollTop = 500;
    wheel(el, -200);
    run(el, 3);
    el.box.content += 30;
    el.scrollTop += 30;
    run(el);
    expect(el.scrollTop).toBe(330);
  });

  it("leaves the end of a log that keeps pulling the view back", () => {
    const el = scroller();
    el.scrollTop = 900;
    wheel(el, -40);
    // The follower pins the end on every frame until the reader is a row (20px) away.
    run(el, 30, () => {
      if (el.box.content - 100 - el.scrollTop >= 20) return;
      el.box.content += 22;
      el.scrollTop = el.box.content;
    });
    expect(el.box.content - 100 - el.scrollTop).toBeGreaterThanOrEqual(38);
  });

  it("finishes one scroller's distance when the wheel moves to another", () => {
    const a = scroller();
    const b = scroller();
    wheel(a, 100);
    run(a, 2);
    wheel(b, 60);
    expect(a.scrollTop).toBe(100);
    run(b);
    expect(b.scrollTop).toBe(60);
  });

  it("scrolls the element a component names, and tells its listeners in the same frame", () => {
    const el = scroller();
    const told: number[] = [];
    el.addEventListener("scroll", () => told.push(el.scrollTop));
    const event = new WheelEvent("wheel", { deltaY: 60, cancelable: true });
    expect(animateWheel(event, el)).toBe(true);
    const seen = run(el);
    expect(el.scrollTop).toBe(60);
    expect(told).toEqual([...new Set(seen)].filter((top) => top > 0));
  });
});
