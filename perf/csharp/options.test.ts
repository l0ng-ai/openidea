// @vitest-environment node
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseBenchmarkOptions } from "./options.ts";

const root = resolve(import.meta.dirname, "../..");

describe("C# benchmark options", () => {
  it("defaults to five measured runs on both targets with a warmup", () => {
    const options = parseBenchmarkOptions([], root);
    expect(options).toMatchObject({
      runs: 5,
      warmup: 1,
      settleMs: 2000,
      targets: ["unity", "large"],
      largeProjects: 20,
      largeFiles: 20,
      noBuild: false,
      keepWork: false,
    });
    expect(options.outDir).toBe(resolve(root, "target/perf-csharp"));
  });

  it("accepts an explicit target and large-solution size", () => {
    const options = parseBenchmarkOptions(
      ["--", "--target", "large", "--large-projects", "30", "--large-files", "40", "--runs", "8", "--warmup", "0"],
      root,
    );
    expect(options).toMatchObject({
      targets: ["large"],
      largeProjects: 30,
      largeFiles: 40,
      runs: 8,
      warmup: 0,
    });
  });

  it.each([
    ["--runs", "4"],
    ["--runs", "NaN"],
    ["--runs", "1.5"],
    ["--warmup", "-1"],
    ["--settle-ms", "-1"],
    ["--large-projects", "0"],
    ["--large-files", "0"],
    ["--target", "unity,unknown"],
    ["--target", "unity,"],
  ])("rejects invalid %s %s", (flag, value) => {
    expect(() => parseBenchmarkOptions([`${flag}=${value}`], root)).toThrow();
  });
});
