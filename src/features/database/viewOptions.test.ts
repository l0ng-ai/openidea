import { describe, expect, it } from "vitest";
import type { DbNode } from "./nodes";
import { listedNames, onlyNamespace } from "./viewOptions";

describe("listedNames", () => {
  const names = ["audit", "public", "reporting"];

  it("lists the selected names, in the order of the database", () => {
    expect(listedNames(names, ["reporting", "public"], false)).toEqual([
      { name: "public", leftOut: false },
      { name: "reporting", leftOut: false },
    ]);
  });

  it("marks the names the selection leaves out when all are listed", () => {
    expect(listedNames(names, ["public"], true)).toEqual([
      { name: "audit", leftOut: true },
      { name: "public", leftOut: false },
      { name: "reporting", leftOut: true },
    ]);
  });
});

describe("onlyNamespace", () => {
  const schema = (name: string): DbNode => ({ kind: "schema", key: `pg/${name}`, id: "pg", schema: name });

  it("is the one schema of its level", () => {
    expect(onlyNamespace([schema("public")])?.key).toBe("pg/public");
  });

  it("is nothing for several schemas, a message, or a level that is not loaded", () => {
    expect(onlyNamespace([schema("public"), schema("reporting")])).toBeNull();
    expect(onlyNamespace([{ kind: "message", key: "pg/err", text: "Cannot connect", error: true }])).toBeNull();
    expect(onlyNamespace(undefined)).toBeNull();
  });
});
