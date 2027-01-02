import { expect, it, vi } from "vitest";
import type { CaretSnapshot } from "../views/caretGeometry";
import { createCaretStream } from "../views/caretStream";

function caret(x: number, origin?: { fromX: number; fromY: number }): CaretSnapshot {
  return {
    width: 400,
    height: 200,
    scrollLeft: 0,
    scrollTop: 0,
    focused: true,
    composing: false,
    dragging: false,
    carets: [{ x, y: 12, width: 2, height: 18, primary: true, ...origin }],
  };
}

function setup() {
  const send = vi.fn();
  const painted = vi.fn();
  return { send, painted, ...createCaretStream(send, painted) };
}

it("keeps only the newest position while awaiting a paint and ignores superseded replies", () => {
  const stream = setup();
  stream.publish(caret(0));
  for (let x = 1; x <= 20; x++) {
    stream.publish(caret(x));
  }
  expect(stream.send).toHaveBeenCalledOnce();
  stream.acknowledge(1, true);
  expect(stream.send).toHaveBeenCalledTimes(2);
  expect(stream.send).toHaveBeenLastCalledWith(2, caret(20));
  stream.acknowledge(1, false);
  expect(stream.painted).not.toHaveBeenCalled();
  stream.acknowledge(2, true);
  expect(stream.painted).toHaveBeenCalledWith(caret(20), true);
  stream.acknowledge(2, false);
  expect(stream.painted).toHaveBeenLastCalledWith(caret(20), false);
  expect(stream.publish(caret(20))).toBe(false);
});

it.each(["blur", "composition", "selection"])("sends a queued %s boundary before the next visible position", (kind) => {
  const stream = setup();
  stream.publish(caret(0));
  stream.publish(caret(1));
  stream.suspend();
  const clear = { ...caret(0), carets: [], focused: kind !== "blur", composing: kind === "composition" };
  stream.publish(clear);
  stream.publish(caret(3));
  stream.publish(caret(4));
  stream.acknowledge(1, true);
  expect(stream.send).toHaveBeenLastCalledWith(2, clear);
  stream.acknowledge(2, false);
  expect(stream.send).toHaveBeenLastCalledWith(3, caret(4));
  expect(stream.painted).not.toHaveBeenCalled();
  stream.acknowledge(3, true);
  expect(stream.painted).toHaveBeenCalledWith(caret(4), true);
});

const origin = { fromX: 0, fromY: 20 };

it("preserves the first unsent split or gutter origin exactly once across remeasurement", () => {
  const stream = setup();
  stream.publish(caret(0));
  stream.publish(caret(8, origin));
  stream.publish(caret(8));
  stream.acknowledge(1, false);
  expect(stream.send).toHaveBeenLastCalledWith(2, caret(8, origin));
  stream.publish(caret(10));
  stream.acknowledge(2, true);
  expect(stream.send).toHaveBeenLastCalledWith(3, caret(10));
});

it("keeps an unsent gutter origin through release and prefers a newer explicit origin", () => {
  const stream = setup();
  stream.publish(caret(1));
  stream.publish({ ...caret(8, origin), dragging: true });
  stream.publish(caret(20));
  stream.acknowledge(1, false);
  expect(stream.send).toHaveBeenLastCalledWith(2, caret(20, origin));
  stream.publish(caret(8, origin));
  const next = { fromX: 60, fromY: 40 };
  stream.publish(caret(2, next));
  stream.acknowledge(2, false);
  expect(stream.send).toHaveBeenLastCalledWith(3, caret(2, next));
});

it("forgets queued origins on scroll and suspension", () => {
  const stream = setup();
  stream.publish(caret(1));
  stream.publish(caret(8, origin));
  stream.publish({ ...caret(8), scrollTop: 100 });
  stream.acknowledge(1, true);
  expect(stream.send).toHaveBeenLastCalledWith(2, { ...caret(8), scrollTop: 100 });
  stream.publish(caret(8, origin));
  stream.suspend();
  stream.acknowledge(2, true);
  expect(stream.send).toHaveBeenCalledTimes(2);
  expect(stream.painted).not.toHaveBeenCalled();
  stream.publish(caret(8));
  expect(stream.send).toHaveBeenLastCalledWith(3, caret(8));
});
