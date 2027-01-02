import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { PullToRefresh, pullDistance } from "./PullToRefresh";

function touch(target: EventTarget, type: string, x: number, y: number) {
  const point = { identifier: 1, clientX: x, clientY: y, target } as unknown as Touch;
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: type === "touchend" || type === "touchcancel" ? [] : [point] });
  Object.defineProperty(event, "changedTouches", { value: [point] });
  target.dispatchEvent(event);
  return event;
}

describe("PullToRefresh", () => {
  it("applies rubber-band damping capped at max pull distance", () => {
    expect(pullDistance(0)).toBe(0);
    expect(pullDistance(-20)).toBe(0);
    expect(pullDistance(100)).toBeGreaterThan(30);
    expect(pullDistance(100)).toBeLessThan(60);
    expect(pullDistance(5000)).toBe(72);
  });

  it("invokes onRefresh when pulled past threshold from top", async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <PullToRefresh onRefresh={onRefresh}>
        <div>Projects</div>
      </PullToRefresh>,
    );
    const scroller = container.firstElementChild as HTMLElement;
    touch(scroller, "touchstart", 100, 50);
    const move = touch(scroller, "touchmove", 100, 260);
    expect(move.defaultPrevented).toBe(true);
    touch(scroller, "touchend", 100, 260);
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("keeps a pull going when the parent renders again with a new callback", () => {
    const onRefresh = vi.fn();
    const { container, rerender } = render(<PullToRefresh onRefresh={() => {}}>Projects</PullToRefresh>);
    const scroller = container.firstElementChild as HTMLElement;
    touch(scroller, "touchstart", 100, 50);
    touch(scroller, "touchmove", 100, 260);
    rerender(<PullToRefresh onRefresh={onRefresh}>Projects</PullToRefresh>);
    touch(scroller, "touchend", 100, 260);
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("puts the list back when it is disabled during a pull", () => {
    const { container, rerender } = render(<PullToRefresh onRefresh={() => {}}>Projects</PullToRefresh>);
    const scroller = container.firstElementChild as HTMLElement;
    const content = scroller.lastElementChild as HTMLElement;
    touch(scroller, "touchstart", 100, 50);
    touch(scroller, "touchmove", 100, 260);
    expect(content.style.transform).not.toBe("");
    rerender(
      <PullToRefresh disabled onRefresh={() => {}}>
        Projects
      </PullToRefresh>,
    );
    expect(content.style.transform).toBe("");
  });

  it("ignores pull when scrolled down", () => {
    const onRefresh = vi.fn();
    const { container } = render(
      <PullToRefresh onRefresh={onRefresh}>
        <div>Projects</div>
      </PullToRefresh>,
    );
    const scroller = container.firstElementChild as HTMLElement;
    Object.defineProperty(scroller, "scrollTop", { value: 40, configurable: true });
    touch(scroller, "touchstart", 100, 50);
    const move = touch(scroller, "touchmove", 100, 260);
    expect(move.defaultPrevented).toBe(false);
    touch(scroller, "touchend", 100, 260);
    expect(onRefresh).not.toHaveBeenCalled();
  });
});
