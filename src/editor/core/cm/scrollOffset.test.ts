import { describe, expect, it } from "vitest";
import { MAX_VERTICAL_SCROLL_OFFSET, editorPrefs } from "@/platform/editorSettings";
import { scrollOffsetMargin } from "./scrollOffset";

describe("vertical scroll offset", () => {
  it("adds the lines to the margin CodeMirror keeps", () => {
    expect(scrollOffsetMargin(5, 3 * 20, 20, 400)).toBe(65);
  });

  it("leaves room for the caret line when the lines don't fit on both sides", () => {
    expect(scrollOffsetMargin(5, 100 * 20, 20, 400)).toBe(190);
  });

  it("keeps the margin in an editor too low for any offset", () => {
    expect(scrollOffsetMargin(5, 3 * 20, 20, 24)).toBe(5);
    expect(scrollOffsetMargin(5, 3 * 20, 20, 10)).toBe(5);
  });

  it("is off by default and reads a whole number of lines in range", () => {
    const read = (verticalScrollOffset?: unknown) =>
      editorPrefs({ editor: { general: { verticalScrollOffset } } }).general.verticalScrollOffset;
    expect(read()).toBe(0);
    expect(read("5")).toBe(0);
    expect(read(5)).toBe(5);
    expect(read(2.6)).toBe(3);
    expect(read(-4)).toBe(0);
    expect(read(1e6)).toBe(MAX_VERTICAL_SCROLL_OFFSET);
  });
});
