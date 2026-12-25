import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync("src/features/vcs/GitLog.module.css", "utf8");
const block = (selector: string) => css.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? "";

describe("Git Log graph column width", () => {
  it("keeps the graph at its computed width instead of capping it below the column width", () => {
    const graph = block("\\.graph");
    expect(graph).toMatch(/flex:\s*none/);
    expect(graph).not.toMatch(/max-width\s*:/);
  });

  it("still clips graph overflow at the column edge so it cannot paint over the next column", () => {
    expect(block("\\.colSubject")).toMatch(/overflow-x:\s*clip/);
  });
});
