import { describe, expect, it } from "vitest";
import { hoveredLine } from "./runToCursor";

describe("inlay Run to Cursor", () => {
  const line = { number: 3, text: "    foo()" };
  it("targets a non-blank line when hovering its first characters", () => {
    expect(hoveredLine(100, 8, 100, line)).toBe(2);
    expect(hoveredLine(100, 8, 132, line)).toBe(2);
  });
  it("counts the gutter left of the text, as the button can sit over it", () => {
    expect(hoveredLine(100, 8, 99, line)).toBe(2);
    expect(hoveredLine(100, 8, 40, line)).toBe(2);
  });
  it("ignores the pointer further right and blank lines", () => {
    expect(hoveredLine(100, 8, 133, line)).toBeNull();
    expect(hoveredLine(100, 8, 104, { number: 4, text: "   " })).toBeNull();
  });
  it("keeps the line on the way to a button drawn past the first characters (a deep indent)", () => {
    const deep = { number: 7, text: "                return x" };
    expect(hoveredLine(100, 8, 200, deep, 226)).toBe(6);
    expect(hoveredLine(100, 8, 227, deep, 226)).toBeNull();
  });
});
