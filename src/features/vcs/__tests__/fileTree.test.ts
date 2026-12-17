import { describe, expect, it } from "vitest";
import { buildFileTree, dirKeys } from "../fileTree";

describe("buildFileTree", () => {
  it("groups by directory, merges single-child chains and counts files", () => {
    const tree = buildFileTree(["src/app/a.ts", "src/app/b.ts", "README.md", "docs/x/y/z.md"], (p) => p);
    expect(tree.map((n) => n.name)).toEqual(["docs/x/y", "src/app", "README.md"]);
    expect(tree[1]!.count).toBe(2);
    expect(tree[1]!.children.map((c) => c.name)).toEqual(["a.ts", "b.ts"]);
    expect(dirKeys(tree)).toEqual(["d:docs/x/y", "d:src/app"]);
  });

  it("retains the absolute package at the end of every compressed directory chain", () => {
    const base = "/work/module/src/test/java/com/example";
    const tree = buildFileTree(
      ["service/base/orders/impl/Fixture.java", "service/orders/Contract.java", "application/Worker.java"],
      (f) => "display-name/src/test/java/com/example/" + f,
      undefined,
      (f) => base + "/" + f,
    );
    expect(tree[0]!.directoryPath).toBe(base);
    const [app, service] = tree[0]!.children;
    expect(app!.directoryPath).toBe(base + "/application");
    expect(service!.directoryPath).toBe(base + "/service");
    expect(service!.children[0]).toMatchObject({
      name: "base/orders/impl",
      directoryPath: base + "/service/base/orders/impl",
    });
    expect(service!.children[1]!.directoryPath).toBe(base + "/service/orders");
  });

  it("retains explicit empty directories and their entries for subtree operations", () => {
    const entries = [
      { path: "empty", dir: true },
      { path: "src", dir: true },
      { path: "src/nested", dir: true },
      { path: "src/nested/a", dir: false },
    ];
    const tree = buildFileTree(
      entries,
      (e) => e.path,
      (e) => e.dir,
    );
    expect(tree[0]).toMatchObject({ name: "empty", directory: entries[0], children: [], count: 0 });
    expect(tree[1]).toMatchObject({ name: "src", directory: entries[1] });
    expect(tree[1]!.children[0]).toMatchObject({ name: "nested", directory: entries[2] });
  });
});
