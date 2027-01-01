import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scrollbar } from "./Scrollbar";

function Harness({ onScroll }: { onScroll: (top: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div style={{ position: "relative" }}>
      <Scrollbar target={ref} contentHeight={1000} />
      <div ref={ref} data-testid="scroller" onScroll={(e) => onScroll(e.currentTarget.scrollTop)} />
    </div>
  );
}

function HorizontalHarness() {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div style={{ position: "relative" }}>
      <Scrollbar target={ref} contentWidth={800} horizontal />
      <div ref={ref} data-testid="scroller" />
    </div>
  );
}

const flushFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

/** A scroller wide enough for the horizontal overlay to have a thumb. */
function overflowX(scroller: HTMLElement, left = 0) {
  let scrollLeft = left;
  Object.defineProperties(scroller, {
    clientWidth: { configurable: true, value: 200 },
    scrollWidth: { configurable: true, value: 800 },
    offsetLeft: { configurable: true, value: 0 },
    scrollLeft: {
      configurable: true,
      get: () => scrollLeft,
      set: (value: number) => void (scrollLeft = value),
    },
  });
  return {
    get left() {
      return scrollLeft;
    },
    set left(value: number) {
      scrollLeft = value;
    },
  };
}

/** A ResizeObserver the test fires by hand, for the elements it was told to observe. */
function fakeResizeObserver() {
  const observers = new Set<{ callback: () => void; targets: Set<Element> }>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      entry: { callback: () => void; targets: Set<Element> };
      constructor(callback: () => void) {
        this.entry = { callback, targets: new Set() };
        observers.add(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.add(target);
      }
      unobserve(target: Element) {
        this.entry.targets.delete(target);
      }
      disconnect() {
        this.entry.targets.clear();
      }
    },
  );
  return (target: Element) => {
    act(() => {
      for (const o of observers) if (o.targets.has(target)) o.callback();
    });
  };
}

describe("Scrollbar", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("measures again when the scroller's content grows without the scroller resizing", async () => {
    const resize = fakeResizeObserver();
    const { getByTestId, container } = render(<Harness onScroll={() => {}} />);
    const scroller = getByTestId("scroller");
    const content = document.createElement("div");
    scroller.append(content);
    await Promise.resolve();
    const size = { content: 100 };
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, get: () => size.content },
      scrollTop: { configurable: true, value: 0 },
    });
    const track = container.querySelector<HTMLElement>("[aria-hidden]")!;
    const thumb = track.firstElementChild as HTMLElement;
    resize(scroller);

    // `contentHeight` stays the same, as in a Markdown preview reflowing at a late block width.
    size.content = 200;
    resize(content);
    expect(thumb.style.height).toBe("50px");

    const replaced = document.createElement("div");
    act(() => {
      scroller.replaceChildren(replaced);
    });
    await Promise.resolve();
    size.content = 400;
    resize(replaced);
    expect(thumb.style.height).toBe("32px");
  });

  it("uses the last pointer move per frame and flushes it on release", async () => {
    const onScroll = vi.fn();
    const { getByTestId, container } = render(<Harness onScroll={onScroll} />);
    const scroller = getByTestId("scroller");
    const scrollHeight = vi.fn(() => 1000);
    let top = 0;
    Object.defineProperties(scroller, {
      clientHeight: { value: 100 },
      scrollHeight: { get: scrollHeight },
      scrollTop: { get: () => top, set: (v: number) => (top = v) },
    });
    scroller.scrollTo = ((options: ScrollToOptions) => {
      top = Math.max(0, Math.min(900, options.top ?? top));
    }) as typeof scroller.scrollTo;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    onScroll.mockClear();
    scrollHeight.mockClear();

    const track = container.querySelector<HTMLElement>("[aria-hidden]")!;
    const thumb = track.firstElementChild as HTMLElement;
    track.setPointerCapture = () => {};
    track.hasPointerCapture = () => false;
    thumb.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, button: 0, clientY: 10 }));
    expect(document.querySelector("[data-scrollbar-drag-surface]")).not.toBeNull();
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2 }));
    expect(document.querySelector("[data-scrollbar-drag-surface]")).not.toBeNull();
    track.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientY: 32 }));
    track.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientY: 46 }));
    expect(onScroll).not.toHaveBeenCalled();
    await flushFrame();

    // A 32px thumb travels 68px of the track for 900px of content: 36px ≈ 476px.
    expect(top).toBeCloseTo((36 / 68) * 900);
    expect(onScroll).toHaveBeenCalledTimes(1);
    expect(onScroll).toHaveBeenLastCalledWith(top);
    expect(thumb.style.transform).toBe("translateY(36px)");
    expect(scrollHeight).not.toHaveBeenCalled();
    track.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientY: 61 }));
    track.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
    expect(top).toBeCloseTo((51 / 68) * 900);
    expect(onScroll).toHaveBeenCalledTimes(2);
    expect(document.querySelector("[data-scrollbar-drag-surface]")).toBeNull();

    thumb.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, button: 0, clientY: 10 }));
    expect(thumb.dataset.dragging).toBe("");
    window.dispatchEvent(new Event("blur"));
    expect(thumb.dataset.dragging).toBeUndefined();
    expect(document.querySelector("[data-scrollbar-drag-surface]")).toBeNull();
  });

  it("does not move or reveal the horizontal overlay when scrollLeft is reverted in the same frame", async () => {
    const { getByTestId, container } = render(<HorizontalHarness />);
    const scroller = getByTestId("scroller");
    overflowX(scroller, 0);
    act(() => scroller.dispatchEvent(new Event("scroll")));
    await flushFrame();
    const track = container.querySelector<HTMLElement>("[data-horizontal-scrollbar]")!;
    const thumb = track.firstElementChild as HTMLElement;
    expect(track.getAttribute("data-active")).toBeNull();
    expect(thumb.style.transform).toBe("translateX(0px)");

    // WebKit autoscrolls toward the pointer, then the tree's drag guard snaps back.
    Object.getOwnPropertyDescriptor(scroller, "scrollLeft")!.set!.call(scroller, 600);
    act(() => scroller.dispatchEvent(new Event("scroll")));
    Object.getOwnPropertyDescriptor(scroller, "scrollLeft")!.set!.call(scroller, 0);
    act(() => scroller.dispatchEvent(new Event("scroll")));
    await flushFrame();
    expect({
      active: track.getAttribute("data-active"),
      transform: thumb.style.transform,
      left: scroller.scrollLeft,
    }).toEqual({
      active: null,
      transform: "translateX(0px)",
      left: 0,
    });
  });

  it("reveals and moves the horizontal overlay after a settled sideways scroll", async () => {
    const { getByTestId, container } = render(<HorizontalHarness />);
    const scroller = getByTestId("scroller");
    const scroll = overflowX(scroller, 0);
    act(() => scroller.dispatchEvent(new Event("scroll")));
    await flushFrame();
    const track = container.querySelector<HTMLElement>("[data-horizontal-scrollbar]")!;
    const thumb = track.firstElementChild as HTMLElement;
    scroll.left = 600;
    act(() => scroller.dispatchEvent(new Event("scroll")));
    await flushFrame();
    // clientWidth 200, scrollWidth 800: thumb is 50px, range 150, offset 600 → translateX(150px).
    expect(track.getAttribute("data-active")).toBe("");
    expect(thumb.style.transform).toBe("translateX(150px)");
  });

  it("moves the thumb on a plain scroll without styling the track, and follows content that grew", () => {
    const { getByTestId, container } = render(<Harness onScroll={() => {}} />);
    const scroller = getByTestId("scroller");
    let top = 0;
    let height = 1000;
    const offsetTop = vi.fn(() => 0);
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, get: () => height },
      offsetTop: { configurable: true, get: offsetTop },
      scrollTop: { configurable: true, get: () => top, set: (v: number) => void (top = v) },
    });
    act(() => scroller.dispatchEvent(new Event("scroll")));
    const thumb = container.querySelector<HTMLElement>("[aria-hidden]")!.firstElementChild as HTMLElement;
    expect(thumb.style.transform).toBe("translateY(0px)");
    offsetTop.mockClear();

    top = 450;
    act(() => scroller.dispatchEvent(new Event("scroll")));
    expect(offsetTop).not.toHaveBeenCalled();
    // clientHeight 100, scrollHeight 1000: thumb 32px, range 68, offset 450/900 → 34px.
    expect(thumb.style.transform).toBe("translateY(34px)");

    // Grown without a resize observer call: 450/1800 of the same range.
    height = 1900;
    act(() => scroller.dispatchEvent(new Event("scroll")));
    expect(thumb.style.transform).toBe("translateY(17px)");
  });

  it.each([
    [318, 318, false],
    // WebKit after a splitter drag: one commit row, scrollHeight a pixel over the viewport.
    [318, 319, false],
    [318, 320, true],
    [100, 1000, true],
  ])("shows the track for clientHeight %i and scrollHeight %i: %s", (clientHeight, scrollHeight, shown) => {
    const { getByTestId, container } = render(<Harness onScroll={() => {}} />);
    const scroller = getByTestId("scroller");
    Object.defineProperties(scroller, {
      clientHeight: { value: clientHeight },
      scrollHeight: { value: scrollHeight },
      scrollTop: { value: 0 },
    });
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    const track = container.querySelector<HTMLElement>("[aria-hidden]")!;
    expect(track.style.display !== "none").toBe(shown);
  });
});
