import { describe, expect, it } from "vitest";
import { swipePositionAfterKey, swipePositionAt } from "../imageSwipe";

describe("swipePositionAt", () => {
  it("maps the pointer to a percentage of the image width", () => {
    expect(swipePositionAt(150, 100, 200)).toBe(25);
    expect(swipePositionAt(300, 100, 200)).toBe(100);
  });

  it("clamps a pointer outside the image to its edges", () => {
    expect(swipePositionAt(40, 100, 200)).toBe(0);
    expect(swipePositionAt(900, 100, 200)).toBe(100);
  });

  it("keeps the middle for an image without width", () => {
    expect(swipePositionAt(10, 0, 0)).toBe(50);
  });
});

describe("swipePositionAfterKey", () => {
  it.each([
    ["ArrowLeft", false, 49],
    ["ArrowDown", false, 49],
    ["ArrowRight", false, 51],
    ["ArrowUp", false, 51],
    ["ArrowLeft", true, 40],
    ["ArrowRight", true, 60],
    ["PageDown", false, 40],
    ["PageUp", false, 60],
    ["Home", false, 0],
    ["End", false, 100],
  ])("moves the divider on %s (Shift: %s)", (key, shiftKey, expected) => {
    expect(swipePositionAfterKey(key, shiftKey, 50)).toBe(expected);
  });

  it("stops at the edges", () => {
    expect(swipePositionAfterKey("ArrowLeft", true, 4)).toBe(0);
    expect(swipePositionAfterKey("PageUp", false, 97)).toBe(100);
  });

  it("steps from the rounded position after a drag", () => {
    expect(swipePositionAfterKey("ArrowRight", false, 33.4)).toBe(34);
  });

  it("ignores other keys", () => {
    expect(swipePositionAfterKey("Enter", false, 50)).toBeNull();
    expect(swipePositionAfterKey("a", false, 50)).toBeNull();
  });
});
