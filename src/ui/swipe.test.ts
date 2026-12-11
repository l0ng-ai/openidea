import { afterEach, describe, expect, it, vi } from "vitest";
import { installSwipe, scrolledFromTop, swipeCompletes } from "./swipe";

describe("swipeCompletes", () => {
  it("completes past about a third of the element, or on a quick flick", () => {
    expect(swipeCompletes(150, 0.1, 400)).toBe(true);
    expect(swipeCompletes(100, 0.1, 400)).toBe(false);
    expect(swipeCompletes(40, 0.8, 400)).toBe(true);
    expect(swipeCompletes(10, 2, 400)).toBe(false);
    expect(swipeCompletes(0, 2, 400)).toBe(false);
  });
});

function touch(type: string, x: number, y: number, target: EventTarget = document.body) {
  const point = { clientX: x, clientY: y, target } as unknown as Touch;
  const event = new Event(type, { bubbles: true, cancelable: true });
  const list = type === "touchend" || type === "touchcancel" ? [] : [point];
  Object.defineProperty(event, "touches", { value: list });
  Object.defineProperty(event, "changedTouches", { value: [point] });
  target.dispatchEvent(event);
  return event;
}

describe("installSwipe", () => {
  afterEach(() => vi.useRealTimers());

  const setUp = () => {
    vi.useFakeTimers();
    const page = document.createElement("div");
    Object.defineProperty(page, "offsetWidth", { value: 400 });
    document.body.append(page);
    const complete = vi.fn();
    const off = installSwipe(window, {
      axis: "x",
      accept: (t) => t.clientX <= 20,
      target: () => page,
      complete,
    });
    return { page, complete, off };
  };

  it("drags the element along and completes a long swipe from the edge", () => {
    const { page, complete, off } = setUp();
    touch("touchstart", 5, 300);
    const move = touch("touchmove", 205, 305);
    expect(move.defaultPrevented).toBe(true);
    expect(page.style.translate).toBe("200px 0");
    touch("touchend", 205, 305);
    vi.advanceTimersByTime(400);
    expect(complete).toHaveBeenCalledOnce();
    off();
  });

  it("springs back from a short swipe and ignores a vertical scroll or a touch away from the edge", () => {
    const { page, complete, off } = setUp();
    touch("touchstart", 5, 300);
    touch("touchmove", 60, 300);
    touch("touchend", 60, 300);
    vi.advanceTimersByTime(400);
    expect(complete).not.toHaveBeenCalled();
    expect(page.style.translate).toBe("");

    touch("touchstart", 5, 300);
    expect(touch("touchmove", 15, 400).defaultPrevented).toBe(false);
    touch("touchstart", 100, 300);
    expect(touch("touchmove", 300, 300).defaultPrevented).toBe(false);
    off();
  });
});

describe("scrolledFromTop", () => {
  it("looks at the scroll position of each parent inside the sheet", () => {
    const sheet = document.createElement("div");
    const list = document.createElement("div");
    const row = document.createElement("div");
    sheet.append(list);
    list.append(row);
    expect(scrolledFromTop(row, sheet)).toBe(false);
    list.scrollTop = 40;
    expect(scrolledFromTop(row, sheet)).toBe(true);
  });
});
