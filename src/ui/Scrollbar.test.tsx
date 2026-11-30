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

  it("notifies scroll listeners synchronously while the thumb is dragged", () => {
    const onScroll = vi.fn();
    const { getByTestId, container } = render(<Harness onScroll={onScroll} />);
    const scroller = getByTestId("scroller");
    let top = 0;
    Object.defineProperties(scroller, {
      clientHeight: { value: 100 },
      scrollHeight: { value: 1000 },
      scrollTop: { get: () => top, set: (v: number) => (top = v) },
    });
    scroller.scrollTo = ((options: ScrollToOptions) => {
      top = Math.max(0, Math.min(900, options.top ?? top));
    }) as typeof scroller.scrollTo;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    onScroll.mockClear();

    const track = container.querySelector<HTMLElement>("[aria-hidden]")!;
    const thumb = track.firstElementChild as HTMLElement;
    track.setPointerCapture = () => {};
    track.hasPointerCapture = () => false;
    thumb.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, button: 0, clientY: 10 }));
    expect(document.querySelector("[data-scrollbar-drag-surface]")).not.toBeNull();
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2 }));
    expect(document.querySelector("[data-scrollbar-drag-surface]")).not.toBeNull();
    track.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientY: 46 }));

    // A 32px thumb travels 68px of the track for 900px of content: 36px ≈ 476px.
    expect(top).toBeCloseTo((36 / 68) * 900);
    expect(onScroll).toHaveBeenCalledTimes(1);
    expect(onScroll).toHaveBeenLastCalledWith(top);
    track.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 1 }));
    expect(document.querySelector("[data-scrollbar-drag-surface]")).toBeNull();

    thumb.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, button: 0, clientY: 10 }));
    expect(thumb.dataset.dragging).toBe("");
    window.dispatchEvent(new Event("blur"));
    expect(thumb.dataset.dragging).toBeUndefined();
    expect(document.querySelector("[data-scrollbar-drag-surface]")).toBeNull();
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
