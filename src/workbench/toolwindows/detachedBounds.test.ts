import type { Window as NativeWindow } from "@tauri-apps/api/window";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { detachedFeatures, trackDetachedBounds } from "./detachedBounds";

/** A window on a 2x display; sizes and places in physical pixels, as the native side reports them. */
function nativeWindow() {
  const bounds = { width: 1800, height: 1400, x: 200, y: 100, fullscreen: false };
  const handlers = new Set<() => void>();
  const on = async (handler: () => void) => {
    handlers.add(handler);
    return () => void handlers.delete(handler);
  };
  const window = {
    onResized: on,
    onMoved: on,
    isFullscreen: async () => bounds.fullscreen,
    isMaximized: async () => false,
    isMinimized: async () => false,
    scaleFactor: async () => 2,
    innerSize: async () => ({ width: bounds.width, height: bounds.height }),
    outerPosition: async () => ({ x: bounds.x, y: bounds.y }),
  } as unknown as NativeWindow;
  const change = async (next: Partial<typeof bounds>) => {
    Object.assign(bounds, next);
    for (const handler of handlers) handler();
    await vi.advanceTimersByTimeAsync(300);
  };
  return { window, change };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.stubGlobal("screen", { availWidth: 1600, availHeight: 900, height: 1000 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("opens a detached tool window as it was left", async () => {
  expect(detachedFeatures("commit")).toBe("popup,width=560,height=420");
  const { window, change } = nativeWindow();
  const stop = trackDetachedBounds("commit", window);
  await vi.advanceTimersByTimeAsync(0);
  await change({});
  expect(detachedFeatures("commit")).toBe("popup,width=900,height=700,left=100,top=50");
  expect(detachedFeatures("project")).toBe("popup,width=560,height=420");
  stop();
  await change({ x: 400 });
  expect(detachedFeatures("commit")).toContain("left=100");
});

it("ignores a full-screen or closing window and a place on another screen", async () => {
  const { window, change } = nativeWindow();
  trackDetachedBounds("commit", window);
  await vi.advanceTimersByTimeAsync(0);
  await change({ x: 4000 });
  expect(detachedFeatures("commit")).toBe("popup,width=900,height=700");
  await change({ width: 3200, height: 2000, fullscreen: true });
  await change({ width: 0, height: 0, fullscreen: false });
  expect(detachedFeatures("commit")).toBe("popup,width=900,height=700");
});

it("survives broken data", () => {
  localStorage.setItem("openidea.toolWindows.detachedBounds", "null");
  expect(detachedFeatures("commit")).toBe("popup,width=560,height=420");
});
