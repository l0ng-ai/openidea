import { beforeEach, describe, expect, it } from "vitest";
import { addWatch, loadWatches, moveWatch, removeAllWatches, useDebug } from "../state";

const SHARED = "openidea.debugger.watches";
const of = (root: string) => `${SHARED}:${root}`;
const watches = () => useDebug.getState().watches;

beforeEach(() => {
  localStorage.clear();
  loadWatches(null);
});

describe("watch storage", () => {
  it("loads a project's own watches", () => {
    localStorage.setItem(of("/a"), '["x"]');
    loadWatches("/a");
    expect(watches()).toEqual(["x"]);
  });

  it("starts a project from the shared list once", () => {
    localStorage.setItem(SHARED, '["legacy"]');
    loadWatches("/b");
    expect(watches()).toEqual(["legacy"]);
    expect(localStorage.getItem(of("/b"))).toBe('["legacy"]');
    expect(localStorage.getItem(SHARED)).toBe('["legacy"]');
  });

  it("keeps projects apart", () => {
    loadWatches("/a");
    addWatch("y");
    loadWatches("/b");
    expect(watches()).not.toContain("y");
    loadWatches("/a");
    expect(watches()).toContain("y");
  });

  it("an emptied list stays empty", () => {
    localStorage.setItem(SHARED, '["legacy"]');
    localStorage.setItem(of("/a"), "[]");
    loadWatches("/a");
    expect(watches()).toEqual([]);
  });

  it("Remove All Watches empties the project's stored list", () => {
    localStorage.setItem(SHARED, '["legacy"]');
    loadWatches("/a");
    addWatch("x");
    addWatch("y");
    loadWatches("/b");
    addWatch("z");
    loadWatches("/a");
    removeAllWatches();
    expect(watches()).toEqual([]);
    expect(localStorage.getItem(of("/a"))).toBe("[]");
    loadWatches("/a");
    expect(watches()).toEqual([]);
    loadWatches("/b");
    expect(watches()).toEqual(["legacy", "z"]);
  });

  it("without a project nothing is stored", () => {
    loadWatches(null);
    addWatch("z");
    expect(localStorage.length).toBe(0);
  });

  it("Move Watch Up / Down swaps neighbours and stores the order", () => {
    loadWatches("/a");
    addWatch("x");
    addWatch("y");
    addWatch("z");
    moveWatch("z", -1);
    expect(watches()).toEqual(["x", "z", "y"]);
    moveWatch("x", 1);
    expect(watches()).toEqual(["z", "x", "y"]);
    expect(localStorage.getItem(of("/a"))).toBe('["z","x","y"]');
    loadWatches("/a");
    expect(watches()).toEqual(["z", "x", "y"]);
  });

  it("Move Watch Up / Down past either end or of an unknown watch changes nothing", () => {
    loadWatches("/a");
    addWatch("x");
    addWatch("y");
    const before = useDebug.getState().watches;
    moveWatch("x", -1);
    moveWatch("y", 1);
    moveWatch("gone", -1);
    expect(useDebug.getState().watches).toBe(before);
    expect(watches()).toEqual(["x", "y"]);
  });
});
