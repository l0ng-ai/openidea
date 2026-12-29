import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePlatform } from "@/platform/platformInfo";
import { smoothWheel } from "./smoothWheel";

const before = usePlatform.getState();
beforeEach(() => {
  vi.useFakeTimers();
  usePlatform.setState({ os: "windows" });
});
afterEach(() => {
  vi.useRealTimers();
  usePlatform.setState(before);
});

it.each([
  ["goes on after the content corrected its position", 40, 640],
  ["gives way to any other scroll", 0, 540],
])("%s", (_, corrected, end) => {
  const el = document.createElement("div");
  Object.defineProperty(el, "scrollHeight", { value: 4000 });
  el.scrollTo = ((to: ScrollToOptions) => (el.scrollTop = to.top!)) as typeof el.scrollTo;
  el.scrollTop = 500;
  let above = 0;
  const smooth = smoothWheel(el, () => {
    const at = above;
    return () => above - at;
  });
  expect(smooth.scroll(new WheelEvent("wheel", { deltaY: 1, deltaMode: WheelEvent.DOM_DELTA_LINE }), 100)).toBe(true);
  // Before its first step, something moves the element by 40; the lines above it grew by `corrected`.
  el.scrollTop += 40;
  above += corrected;
  vi.advanceTimersByTime(1000);
  expect(el.scrollTop).toBe(end);
  expect(smooth.running()).toBe(false);
});
