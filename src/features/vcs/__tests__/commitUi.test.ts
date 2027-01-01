import { describe, expect, it } from "vitest";
import type { FileStatus } from "@/bindings";
import { includeOnly, parsePathArgs } from "../commitUi";

const file = (path: string): FileStatus => ({
  path,
  relPath: path.replace(/^\/repo\//, ""),
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
});

describe("parsePathArgs", () => {
  it("parses a JSON array string of paths for plugins", () => {
    expect(parsePathArgs(JSON.stringify(["/repo/src/a.rs", "/repo/src/b.rs"]))).toEqual([
      "/repo/src/a.rs",
      "/repo/src/b.rs",
    ]);
    expect(parsePathArgs("[]")).toEqual([]);
  });

  it("keeps single paths and invalid JSON strings literal", () => {
    expect(parsePathArgs("/repo/src/a.rs")).toEqual(["/repo/src/a.rs"]);
    expect(parsePathArgs("[not-json]/a.rs")).toEqual(["[not-json]/a.rs"]);
    expect(parsePathArgs(undefined)).toBeNull();
    expect(parsePathArgs("")).toBeNull();
  });

  it("checks only the exact files listed in a JSON array", () => {
    const status = [file("/repo/src/a.rs"), file("/repo/src/b.rs"), file("/repo/src/c.rs")];
    const paths = parsePathArgs(JSON.stringify(["/repo/src/a.rs", "/repo/src/c.rs"]))!;
    const checks = includeOnly(status, paths);
    expect(checks.get("/repo/src/a.rs")).toBe("all");
    expect(checks.get("/repo/src/b.rs")).toBe("none");
    expect(checks.get("/repo/src/c.rs")).toBe("all");
    const cleared = includeOnly(status, parsePathArgs("[]")!);
    expect([...cleared.values()]).toEqual(["none", "none", "none"]);
  });
});
