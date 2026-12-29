import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { detachedFeatures, rememberDetachedBounds } from "./detachedBounds";

const child = (width: number, height: number, screenX = 100, screenY = 50) =>
  ({ innerWidth: width, innerHeight: height, screenX, screenY }) as Window;

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("screen", { availWidth: 1600, availHeight: 900, height: 1000 });
});
afterEach(() => vi.unstubAllGlobals());

it("opens a detached tool window as it was left", () => {
  expect(detachedFeatures("commit")).toBe("popup,width=560,height=420");
  rememberDetachedBounds("commit", child(900, 700), 100);
  expect(detachedFeatures("commit")).toBe("popup,width=900,height=700,left=100,top=50");
  expect(detachedFeatures("project")).toBe("popup,width=560,height=420");
});

it("remembers the window's size, not the zoomed page's", () => {
  rememberDetachedBounds("commit", child(600, 400), 150);
  expect(detachedFeatures("commit")).toContain("width=900,height=600");
});

it("ignores a closing or full-screen window and a place on another screen", () => {
  rememberDetachedBounds("commit", child(700, 500, 2000, 50), 100);
  expect(detachedFeatures("commit")).toBe("popup,width=700,height=500");
  rememberDetachedBounds("commit", child(0, 0), 100);
  rememberDetachedBounds("commit", child(1600, 1000), 100);
  expect(detachedFeatures("commit")).toBe("popup,width=700,height=500");
});

it("survives broken data", () => {
  localStorage.setItem("openidea.toolWindows.detachedBounds", "null");
  expect(detachedFeatures("commit")).toBe("popup,width=560,height=420");
});
