import { expect, it } from "vitest";
import type { LineHunk } from "@/bindings";
import { hunkKeys, hunkReverted, resolveHunkExclusions } from "../hunks";

const hunk = (start: number, lines: number, oldStart: number, oldText: string): LineHunk => ({
  kind: oldText ? (lines ? "modified" : "deleted") : "added",
  start,
  lines,
  oldStart,
  oldLines: oldText ? oldText.split("\n").length - 1 : 0,
  oldText,
});
const resolve = (keys: string[], ...excluded: string[]) => [
  ...resolveHunkExclusions(keys, new Set(excluded), undefined).excluded!,
];

const head = "a\nb\nc\nd\n";

it("follows an edited insertion, also after a commit moved it", () => {
  const [key] = hunkKeys("a\nlog1\nb\nc\nd\n", [hunk(1, 1, 1, "")]);
  const edited = hunkKeys("a\nlog2\nlog3\nb\nc\nd\n", [hunk(1, 2, 1, "")]);
  expect(resolve(edited, key!)).toEqual(edited);
  const moved = hunkKeys("new\nnew\na\nlog2\nb\nc\nd\n", [hunk(3, 1, 3, "")]);
  expect(resolve(moved, key!)).toEqual(moved);
});

it("does not guess between moved blocks that look the same", () => {
  const [key] = hunkKeys("x\nlog\ny\n", [hunk(1, 1, 1, "")]);
  const twice = hunkKeys("0\nx\nlog\ny\nx\nlog\ny\n", [hunk(2, 1, 2, ""), hunk(5, 1, 4, "")]);
  expect(resolve(twice, key!)).toEqual([key]);
});

it("tells a block changed back to HEAD from one that no longer matches", () => {
  const [added] = hunkKeys("a\nlog\nb\nc\nd\n", [hunk(1, 1, 1, "")]);
  const [changed] = hunkKeys("a\nB\nc\nd\n", [hunk(1, 1, 1, "b\n")]);
  const elsewhere = [hunk(3, 1, 3, "d\n")];
  expect(hunkReverted(added!, head, elsewhere)).toBe(true);
  expect(hunkReverted(changed!, head, elsewhere)).toBe(true);
  // The block grew into its neighbour, or HEAD is another text now.
  expect(hunkReverted(changed!, head, [hunk(1, 2, 1, "b\nc\n")])).toBe(false);
  expect(hunkReverted(added!, `new\n${head}`, elsewhere)).toBe(false);
  expect(hunkReverted("gone", head, [])).toBe(false);
});
