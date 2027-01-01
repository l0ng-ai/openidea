import { describe, expect, it } from "vitest";
import { myersDiff, type Edit } from "../myersDiff";

/** `a` with the changes applied, taking the new text from `b`. */
function apply(a: string, b: string, edits: readonly Edit[]): string {
  let out = "";
  let at = 0;
  for (const e of edits) {
    out += a.slice(at, e.fromA) + b.slice(e.fromB, e.toB);
    at = e.toA;
  }
  return out + a.slice(at);
}

const cost = (edits: readonly Edit[]) => edits.reduce((n, e) => n + (e.toA - e.fromA) + (e.toB - e.fromB), 0);

/** The length of a longest common subsequence, by dynamic programming. */
function lcs(a: string, b: string): number {
  const row = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j]!;
      row[j] = a[i - 1] === b[j - 1] ? diag + 1 : Math.max(up, row[j - 1]!);
      diag = up;
    }
  }
  return row[b.length]!;
}

describe("myersDiff", () => {
  it("finds a shortest diff, in order and without touching changes", () => {
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const text = () =>
      Array.from({ length: Math.floor(random() * 30) }, () => "abc"[Math.floor(random() * 3)]).join("");
    for (let i = 0; i < 500; i++) {
      const a = text();
      const b = text();
      const edits = myersDiff(a, b)!;
      expect(apply(a, b, edits)).toBe(b);
      expect(cost(edits)).toBe(a.length + b.length - 2 * lcs(a, b));
      // Changes that touch are one change.
      for (let j = 1; j < edits.length; j++)
        expect(edits[j]!.fromA > edits[j - 1]!.toA || edits[j]!.fromB > edits[j - 1]!.toB).toBe(true);
    }
  });

  it("handles equal, empty and one-sided texts", () => {
    expect(myersDiff("abc", "abc")).toEqual([]);
    expect(myersDiff("", "ab")).toEqual([{ fromA: 0, toA: 0, fromB: 0, toB: 2 }]);
    expect(myersDiff("xaby", "xy")).toEqual([{ fromA: 1, toA: 3, fromB: 1, toB: 1 }]);
  });

  it("gives up past its cost limit", () => {
    expect(myersDiff("aaaa", "bbbb", 3)).toBeNull();
    expect(myersDiff("aaaa", "bbbb", 8)).toEqual([{ fromA: 0, toA: 4, fromB: 0, toB: 4 }]);
  });
});
