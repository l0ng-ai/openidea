import { afterEach, expect, it, vi } from "vitest";
import { onEditorEvent } from "@/editor/api";
import { createMemoryBackend } from "./backend";
import { EditorController, useEditorStatus, useTabs } from "./controller";
import { initialTabsState } from "./model/tabs";
import { frameScheduler } from "./sync/DocSync";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function pauseFrames() {
  vi.useFakeTimers();
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    frames.set(next, fn);
    return next++;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  return frames;
}

it("drops each stalled document sync frame when its timeout runs", () => {
  const frames = pauseFrames();
  const flush = vi.fn();
  for (let i = 0; i < 100; i++) {
    frameScheduler(flush);
    vi.advanceTimersByTime(50);
  }
  expect(flush).toHaveBeenCalledTimes(100);
  expect(frames.size).toBe(0);
});

it("clears the timeout if a frame wins and runs the callback only once", () => {
  const frames = pauseFrames();
  const flush = vi.fn();
  frameScheduler(flush);
  const frame = frames.get(0)!;
  frames.delete(0);
  frame(1);
  expect(vi.getTimerCount()).toBe(0);
  frame(2);
  vi.advanceTimersByTime(100);
  expect(flush).toHaveBeenCalledTimes(1);
});

it("cancels both handles, ignores a late frame and leaves a new request alone", () => {
  const frames = pauseFrames();
  const flush = vi.fn();
  const cancel = frameScheduler(flush);
  const late = frames.get(0)!;
  cancel();
  cancel();
  expect(frames.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  frameScheduler(flush);
  late(1);
  expect(flush).not.toHaveBeenCalled();
  vi.advanceTimersByTime(50);
  expect(flush).toHaveBeenCalledOnce();
  expect(frames.size).toBe(0);
});

it("cleans up before a callback schedules more work or throws", () => {
  const frames = pauseFrames();
  const next = vi.fn();
  frameScheduler(() => {
    frameScheduler(next);
    throw new Error("first update");
  });
  expect(() => vi.advanceTimersByTime(50)).toThrow("first update");
  expect([...frames.keys()]).toEqual([1]);
  vi.advanceTimersByTime(50);
  expect(next).toHaveBeenCalledOnce();
  expect(frames.size).toBe(0);
});

it("works without an animation frame API", () => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", undefined);
  vi.stubGlobal("cancelAnimationFrame", undefined);
  const flush = vi.fn();
  frameScheduler(flush);
  expect(flush).not.toHaveBeenCalled();
  vi.advanceTimersByTime(0);
  expect(flush).toHaveBeenCalledTimes(1);
});

it("releases hidden status frames after 100 ms and on stop", async () => {
  const ctrl = new EditorController(createMemoryBackend({ "/p/a.txt": "hello" }));
  ctrl.start();
  let moves = 0;
  const off = onEditorEvent((event) => {
    if (event.type === "caretMoved") moves++;
  });
  try {
    await ctrl.openFile("/p/a.txt", { focus: false });
    await new Promise(requestAnimationFrame);
    const frames = pauseFrames();
    const before = moves;
    const slot = ctrl.activeSlot!;
    ctrl.onSelection(slot);
    ctrl.onSelection(slot);
    expect(frames.size).toBe(1);
    const late = frames.get(0)!;
    vi.advanceTimersByTime(99);
    expect(moves).toBe(before);
    vi.advanceTimersByTime(1);
    expect(moves).toBe(before + 1);
    expect(frames.size).toBe(0);
    ctrl.onSelection(slot);
    late(101);
    expect(frames.size).toBe(1);
    ctrl.stop();
    expect(frames.size).toBe(0);
    vi.advanceTimersByTime(100);
    expect(moves).toBe(before + 1);
  } finally {
    off();
    if (!ctrl.activeSlot?.disposed) ctrl.stop();
    useTabs.setState(initialTabsState(), true);
    useEditorStatus.setState({ status: null });
  }
});
