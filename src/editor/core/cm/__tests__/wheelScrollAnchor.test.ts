import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The patched @codemirror/view tells the platform once, when it loads.
vi.hoisted(() => {
  Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
});

interface WheelInput {
  lastWheelEvent: number;
  wheelScrolling(): boolean;
  scrollDuringWheel(scroll: HTMLElement, diff: number): void;
}

let view: EditorView;
let input: WheelInput;
beforeEach(() => {
  vi.useFakeTimers();
  view = new EditorView({ parent: document.body, doc: "one\ntwo" });
  input = (view as unknown as { inputState: WheelInput }).inputState;
});
afterEach(() => {
  view.destroy();
  vi.useRealTimers();
});

it("keeps a line in place relative to where the wheel is, and realigns once the gesture is over", () => {
  const scroller = view.scrollDOM;
  const writes: number[] = [];
  const by = vi.fn();
  Object.defineProperty(scroller, "scrollTop", { get: () => 300, set: (top: number) => writes.push(top) });
  scroller.scrollBy = by;

  expect(input.wheelScrolling()).toBe(false);
  input.lastWheelEvent = Date.now();
  expect(input.wheelScrolling()).toBe(true);
  input.scrollDuringWheel(scroller, 40);
  expect(by).toHaveBeenCalledWith(0, 40);

  vi.advanceTimersByTime(150);
  input.lastWheelEvent = Date.now();
  vi.advanceTimersByTime(150);
  expect(writes).toEqual([]);
  vi.advanceTimersByTime(50);
  expect(writes).toEqual([299, 300]);
});

it("leaves the scroller alone once the editor is gone", () => {
  const scroller = view.scrollDOM;
  scroller.scrollBy = vi.fn();
  const write = vi.fn();
  Object.defineProperty(scroller, "scrollTop", { get: () => 300, set: write });
  input.lastWheelEvent = Date.now();
  input.scrollDuringWheel(scroller, 40);
  view.destroy();
  vi.advanceTimersByTime(1000);
  expect(write).not.toHaveBeenCalled();
});
