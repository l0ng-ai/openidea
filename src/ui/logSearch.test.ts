import { describe, expect, it } from "vitest";
import { createLogMatcher } from "./logSearch";

const options = { caseSensitive: false, wholeWord: false, regexp: false };

describe("createLogMatcher", () => {
  it("matches literal text case-insensitively and reports positions", () => {
    const matcher = createLogMatcher({ ...options, query: "error" });
    expect(matcher.matches("first ERROR")).toEqual([{ start: 6, end: 11 }]);
    expect(matcher.matches("second error")).toEqual([{ start: 7, end: 12 }]);
    expect(matcher.matches("first error and error")).toEqual([
      { start: 6, end: 11 },
      { start: 16, end: 21 },
    ]);
  });

  it("honours Match Case and Whole Words", () => {
    expect(createLogMatcher({ ...options, query: "ERROR", caseSensitive: true }).matches("error ERROR")).toEqual([
      { start: 6, end: 11 },
    ]);
    expect(createLogMatcher({ ...options, query: "err", wholeWord: true }).matches("error err")).toEqual([
      { start: 6, end: 9 },
    ]);
  });

  it("skips empty matches on a supplementary character and finds the text after it", () => {
    const matcher = createLogMatcher({ ...options, query: "x*", regexp: true });
    expect(matcher.matches("\u{1f680}xx")).toEqual([{ start: 2, end: 4 }]);
  });

  it("supports regular expressions and flags invalid ones", () => {
    expect(createLogMatcher({ ...options, query: "err(or)?", regexp: true }).matches("error err")).toEqual([
      { start: 0, end: 5 },
      { start: 6, end: 9 },
    ]);
    const invalid = createLogMatcher({ ...options, query: "(", regexp: true });
    expect(invalid.invalid).toBe(true);
    expect(invalid.matches("anything")).toEqual([]);
  });
});
