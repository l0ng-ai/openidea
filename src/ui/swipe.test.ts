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
    return {
      page,
      complete,
      off: () => {
        off();
        page.remove();
      },
    };
  };

  it("drags the element along and completes a long swipe from the edge", () => {
    const { page, complete, off } = setUp();
    touch("touchstart", 5, 300);
    const move = touch("touchmove", 205, 305);
    expect(move.defaultPrevented).toBe(true);
    expect(page.style.translate).toBe("200px 0");
    expect(page.style.getPropertyValue("--swipe-progress")).toBe("0.500");
    touch("touchend", 205, 305);
    vi.advanceTimersByTime(400);
    expect(complete).toHaveBeenCalledOnce();
    off();
  });

  it("supports a completing swipe in the negative direction", () => {
    const { off } = setUp();
    off();
    const target = document.createElement("div");
    Object.defineProperty(target, "offsetWidth", { value: 400 });
    document.body.append(target);
    const complete = vi.fn();
    const remove = installSwipe(window, {
      axis: "x",
      direction: "negative",
      accept: (t) => t.clientX >= 380,
      target: () => target,
      complete,
    });
    touch("touchstart", 395, 300);
    const move = touch("touchmove", 195, 305);
    expect(move.defaultPrevented).toBe(true);
    expect(target.style.translate).toBe("-200px 0");
    touch("touchend", 195, 305);
    vi.advanceTimersByTime(400);
    expect(complete).toHaveBeenCalledOnce();
    remove();
    target.remove();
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

  it("does not turn a short drag held still into a flick", () => {
    const { page, complete, off } = setUp();
    touch("touchstart", 5, 300);
    touch("touchmove", 25, 300);
    vi.advanceTimersByTime(30);
    touch("touchmove", 80, 300);
    vi.advanceTimersByTime(300);
    touch("touchend", 80, 300);
    vi.advanceTimersByTime(400);
    expect(complete).not.toHaveBeenCalled();
    expect(page.style.translate).toBe("");
    off();
  });

  it("lets a quick reversal cancel even after crossing the distance threshold", () => {
    const { complete, off } = setUp();
    touch("touchstart", 5, 300);
    touch("touchmove", 245, 300);
    vi.advanceTimersByTime(35);
    touch("touchmove", 175, 300);
    touch("touchend", 175, 300);
    vi.advanceTimersByTime(400);
    expect(complete).not.toHaveBeenCalled();
    off();
  });

  it("cancels a swipe when a second finger joins", () => {
    const { complete, off } = setUp();
    touch("touchstart", 5, 300);
    touch("touchmove", 205, 300);
    const second = new Event("touchstart", { bubbles: true });
    Object.defineProperty(second, "touches", { value: [{}, {}] });
    document.body.dispatchEvent(second);
    touch("touchend", 205, 300);
    vi.advanceTimersByTime(400);
    expect(complete).not.toHaveBeenCalled();
    off();
  });

  it("ignores child transitions and cancels pending navigation when unmounted", () => {
    const { page, complete, off } = setUp();
    const child = page.appendChild(document.createElement("div"));
    touch("touchstart", 5, 300);
    touch("touchmove", 205, 300);
    touch("touchend", 205, 300);
    child.dispatchEvent(new Event("transitionend", { bubbles: true }));
    expect(complete).not.toHaveBeenCalled();
    off();
    vi.advanceTimersByTime(400);
    expect(complete).not.toHaveBeenCalled();
    expect(page.style.translate).toBe("");
  });

  it("completes only once when the next touch ends during the slide", () => {
    const { complete, off } = setUp();
    touch("touchstart", 5, 300);
    touch("touchmove", 205, 300);
    touch("touchend", 205, 300);
    touch("touchstart", 30, 300);
    touch("touchend", 30, 300);
    vi.advanceTimersByTime(400);
    expect(complete).toHaveBeenCalledOnce();
    off();
  });

  it("does not wait for a disabled animation", () => {
    const { complete, off } = setUp();
    document.documentElement.dataset.reduceMotion = "";
    try {
      touch("touchstart", 5, 300);
      touch("touchmove", 205, 300);
      touch("touchend", 205, 300);
      expect(complete).toHaveBeenCalledOnce();
    } finally {
      delete document.documentElement.dataset.reduceMotion;
      off();
    }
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
    list.scrollTop = 0;
    sheet.scrollTop = 40;
    expect(scrolledFromTop(row, sheet)).toBe(true);
  });
});
