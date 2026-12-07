import { expect, it } from "vitest";
import { comparisonRevisionFiles, type ComparisonFile } from "../operations";

const file = (kind: ComparisonFile["kind"], more: Partial<ComparisonFile> = {}): ComparisonFile =>
  ({ path: "src/a.ts", kind, root: "/repo", revision: "main", ...more }) as ComparisonFile;

it("takes the compared revision's content, deletes what it lacks and restores a renamed file's old name", () => {
  expect(comparisonRevisionFiles(file("modified"))).toEqual([
    { path: "/repo/src/a.ts", from: { path: "/repo/src/a.ts", rev: "main" } },
  ]);
  expect(comparisonRevisionFiles(file("deleted"))).toEqual([
    { path: "/repo/src/a.ts", from: { path: "/repo/src/a.ts", rev: "main" } },
  ]);
  expect(comparisonRevisionFiles(file("added"))).toEqual([{ path: "/repo/src/a.ts" }]);
  expect(comparisonRevisionFiles(file("untracked"))).toEqual([{ path: "/repo/src/a.ts" }]);
  expect(comparisonRevisionFiles(file("renamed", { oldPath: "src/old.ts" }))).toEqual([
    { path: "/repo/src/a.ts" },
    { path: "/repo/src/old.ts", from: { path: "/repo/src/old.ts", rev: "main" } },
  ]);
});
