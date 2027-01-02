import { describe, expect, it } from "vitest";
import { EditHistory } from "./editHistory";

const at = (path: string, line: number, col = 0) => ({ path, line, col });

/** Last Edit Location from `caret`, landing on the place it returns. */
const goBack = (h: EditHistory, caret: ReturnType<typeof at>) => {
  const to = h.back(caret);
  if (to) h.arrived(to);
  return to;
};

describe("EditHistory (Last Edit Location)", () => {
  it("goes to the newest edit, then walks back through older ones", () => {
    const h = new EditHistory();
    h.record(at("/a.ts", 10));
    h.record(at("/b.ts", 3));
    h.record(at("/a.ts", 40, 2));
    expect(goBack(h, at("/c.ts", 0))).toEqual(at("/a.ts", 40, 2));
    expect(goBack(h, at("/a.ts", 40, 2))).toEqual(at("/b.ts", 3));
    expect(goBack(h, at("/b.ts", 3))).toEqual(at("/a.ts", 10));
    expect(goBack(h, at("/a.ts", 10))).toBeNull();
    expect(h.forward(at("/a.ts", 10))).toEqual(at("/b.ts", 3));
  });

  it("starts again from the newest edit after the caret moved", () => {
    const h = new EditHistory();
    h.record(at("/a.ts", 10));
    h.record(at("/b.ts", 3));
    goBack(h, at("/c.ts", 0));
    expect(goBack(h, at("/b.ts", 3))).toEqual(at("/a.ts", 10));
    expect(goBack(h, at("/a.ts", 50))).toEqual(at("/b.ts", 3));
    expect(goBack(h, at("/b.ts", 3))).toEqual(at("/a.ts", 10));
    expect(h.forward(at("/a.ts", 10, 1))).toBeNull();
  });

  it("walks on from where the caret landed when it could not reach the place", () => {
    const h = new EditHistory();
    h.record(at("/a.ts", 10));
    h.record(at("/b.ts", 500));
    expect(h.back(at("/c.ts", 0))).toEqual(at("/b.ts", 500));
    h.arrived(at("/b.ts", 100));
    expect(h.back(at("/b.ts", 100))).toEqual(at("/a.ts", 10));
  });

  it("goes one step further on a second press before the first place opened", () => {
    const h = new EditHistory();
    h.record(at("/a.ts", 10));
    h.record(at("/b.ts", 3));
    expect(h.back(at("/c.ts", 0))).toEqual(at("/b.ts", 3));
    expect(h.back(at("/c.ts", 0))).toEqual(at("/a.ts", 10));
  });

  it("skips the newest place when the caret is already there", () => {
    const h = new EditHistory();
    h.record(at("/a.ts", 1));
    h.record(at("/a.ts", 20));
    expect(h.back(at("/a.ts", 20))).toEqual(at("/a.ts", 1));
  });

  it("merges nearby edits and resets the walk on a new edit", () => {
    const h = new EditHistory();
    h.record(at("/a.ts", 10));
    h.record(at("/a.ts", 12, 4));
    expect(h.entries).toEqual([at("/a.ts", 12, 4)]);
    h.record(at("/b.ts", 0));
    expect(h.back(null)).toEqual(at("/b.ts", 0));
    h.record(at("/a.ts", 11));
    expect(h.entries.map((e) => e.path)).toEqual(["/b.ts", "/a.ts"]);
    expect(h.back(null)).toEqual(at("/a.ts", 11));
  });

  it("drops places of deleted files", () => {
    const h = new EditHistory();
    h.record(at("/a.ts", 1));
    h.record(at("/b.ts", 1));
    h.removePath("/b.ts");
    expect(h.back(null)).toEqual(at("/a.ts", 1));
  });

  it("keeps the places of a renamed file at its new path", () => {
    const h = new EditHistory();
    h.record(at("/a.ts", 1));
    h.record(at("/b.ts", 7, 2));
    h.movePaths((path) => (path === "/b.ts" ? "/c.ts" : path));
    expect(goBack(h, at("/a.ts", 5))).toEqual(at("/c.ts", 7, 2));
    h.movePaths((path) => (path === "/c.ts" ? "/d.ts" : path));
    expect(goBack(h, at("/d.ts", 7, 2))).toEqual(at("/a.ts", 1));
  });
});
