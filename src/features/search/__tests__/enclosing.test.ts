import { describe, expect, it } from "vitest";
import type { FunctionExtent } from "@/platform/ipc";
import { enclosingFunction } from "../find/enclosing";

const fn = (name: string, from: [number, number], to: [number, number]): FunctionExtent => ({
  name,
  range: { start: { line: from[0], col: from[1] }, end: { line: to[0], col: to[1] } },
});

describe("enclosingFunction", () => {
  const functions = [
    fn("outer", [2, 2], [10, 3]),
    fn("inner", [4, 4], [6, 5]),
    fn("next", [12, 0], [12, 20]),
    fn("sameLine", [12, 21], [12, 40]),
  ];
  const at = (line: number, col: number) => enclosingFunction(functions, { line, col });

  it("names the innermost function, declaration line included", () => {
    expect(at(2, 2)).toBe("outer");
    expect(at(5, 0)).toBe("inner");
    expect(at(6, 5)).toBe("outer");
    expect(at(8, 80)).toBe("outer");
  });

  it("is empty between functions and outside them", () => {
    expect(at(0, 0)).toBeNull();
    expect(at(10, 3)).toBeNull();
    expect(at(11, 0)).toBeNull();
    expect(enclosingFunction([], { line: 0, col: 0 })).toBeNull();
  });

  it("counts the words before a declaration on its line", () => {
    // `export function outer`, and a modifier before `inner` inside `outer`.
    expect(at(2, 0)).toBe("outer");
    expect(at(4, 0)).toBe("inner");
    // After a function's end the next line's declaration doesn't matter.
    expect(at(6, 9)).toBe("outer");
  });

  it("tells functions on one line apart by column", () => {
    expect(at(12, 5)).toBe("next");
    expect(at(12, 40)).toBeNull();
    expect(at(12, 25)).toBe("sameLine");
  });
});
