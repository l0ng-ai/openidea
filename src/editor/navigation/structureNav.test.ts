import { describe, expect, it } from "vitest";
import { IpcError, type HierarchyItem, type OutlineItem, type SymbolKind } from "@/platform/ipc";
import {
  memberAt,
  methodSignature,
  methodStop,
  methodStops,
  superMethods,
  topLevelTypeAt,
  withdrawnLevelsEmpty,
} from "./structureNav";

const r = (l1: number, l2: number) => ({ start: { line: l1, col: 0 }, end: { line: l2, col: 1 } });
function item(name: string, kind: SymbolKind, from: number, to: number, children: OutlineItem[] = []): OutlineItem {
  return {
    name,
    kind,
    detail: null,
    range: r(from, to),
    selection_range: { start: { line: from, col: 4 }, end: { line: from, col: 4 + name.length } },
    children,
  };
}

/** A method as java-analyzer outlines it: a bare `name` and the parameters in `detail`. */
const method = (name: string, detail: string | null, from: number, to: number): OutlineItem => ({
  ...item(name, "method", from, to),
  detail,
});

describe("methodSignature", () => {
  it("reads the parameters from the name or from java-analyzer's detail", () => {
    expect(methodSignature("eat(String)")).toBe("eat(String)");
    expect(methodSignature("eat(String) : void")).toBe("eat(String)");
    expect(methodSignature("eat", "(String s): void")).toBe("eat(String)");
    expect(methodSignature("eat", "(String s, int times): void")).toBe("eat(String, int)");
    expect(methodSignature("save", "(Map<String, String> map, int n): void")).toBe("save(Map<String, String>, int)");
    expect(methodSignature("notify")).toBe("notify");
  });
});

const OUTLINE = [
  item("Foo", "class", 0, 20, [
    item("x", "field", 1, 1),
    item("a", "method", 2, 5),
    item("b", "method", 7, 9),
    item("Inner", "class", 11, 18, [item("c", "method", 12, 14)]),
  ]),
  item("main", "function", 22, 25),
];

describe("Next / Previous Method", () => {
  it("stops at methods and types in document order", () => {
    expect(methodStops(OUTLINE).map((p) => p.line)).toEqual([0, 2, 7, 11, 12, 22]);
  });

  it("moves by line", () => {
    expect(methodStop(OUTLINE, { line: 3, col: 0 }, 1)?.line).toBe(7);
    expect(methodStop(OUTLINE, { line: 7, col: 0 }, 1)?.line).toBe(11);
    expect(methodStop(OUTLINE, { line: 7, col: 8 }, -1)?.line).toBe(7);
    expect(methodStop(OUTLINE, { line: 7, col: 2 }, -1)?.line).toBe(2);
    expect(methodStop(OUTLINE, { line: 0, col: 0 }, -1)).toBeNull();
    expect(methodStop(OUTLINE, { line: 23, col: 0 }, 1)).toBeNull();
  });
});

describe("Super Method", () => {
  it("finds the method and type at the caret", () => {
    expect(memberAt(OUTLINE, { line: 13, col: 2 })).toMatchObject({ method: { name: "c" }, type: { name: "Inner" } });
    expect(memberAt(OUTLINE, { line: 10, col: 0 })).toMatchObject({ method: null, type: { name: "Foo" } });
    expect(memberAt(OUTLINE, { line: 23, col: 0 })).toMatchObject({ method: { name: "main" }, type: null });
  });

  it("looks for the method in supertypes, level by level", async () => {
    const hier = (name: string, path: string, line: number): HierarchyItem => ({
      name,
      kind: "class",
      detail: null,
      path,
      range: r(line, line + 10),
      selectionRange: { start: { line, col: 4 }, end: { line, col: 7 } },
      fromRanges: [],
    });
    const outlines: Record<string, OutlineItem[]> = {
      "/Base.java": [item("Base", "class", 0, 10, [item("other", "method", 2, 3)])],
      "/Root.java": [item("Root", "interface", 0, 10, [item("a", "method", 4, 4)])],
    };
    const supers: Record<string, HierarchyItem[]> = {
      "/Foo.java": [hier("Base", "/Base.java", 0)],
      "/Base.java": [hier("Root", "/Root.java", 0)],
    };
    const deps = {
      supertypes: async (path: string) => supers[path] ?? [],
      outline: async (path: string) => outlines[path] ?? [],
    };
    expect(await superMethods("/Foo.java", { line: 0, col: 4 }, "a", deps)).toEqual([
      { path: "/Root.java", range: { start: { line: 4, col: 4 }, end: { line: 4, col: 5 } } },
    ]);
    expect(await superMethods("/Foo.java", { line: 0, col: 4 }, "missing", deps)).toEqual([]);
    // jdtls names methods with their parameters.
    expect(await superMethods("/Foo.java", { line: 0, col: 4 }, "a() : void", deps)).toHaveLength(1);
  });

  it("still finds a super method when the server withdraws another supertype's level", async () => {
    const at = (name: string, path: string): HierarchyItem => ({
      name,
      kind: "class",
      detail: null,
      path,
      range: r(0, 10),
      selectionRange: { start: { line: 0, col: 4 }, end: { line: 0, col: 4 + name.length } },
      fromRanges: [],
    });
    // Foo → Left, Right (neither declares `a`); Left's level is withdrawn (ContentModified), Right's is Root.
    const supers: Record<string, HierarchyItem[]> = {
      "/Foo.java": [at("Left", "/Left.java"), at("Right", "/Right.java")],
      "/Right.java": [at("Root", "/Root.java")],
    };
    const deps = {
      supertypes: async (path: string) => {
        if (path === "/Left.java") throw new IpcError({ kind: "cancelled", message: "content modified" });
        return supers[path] ?? [];
      },
      outline: async (path: string) =>
        path === "/Root.java" ? [item("Root", "interface", 0, 10, [item("a", "method", 4, 4)])] : [],
    };
    const found = await superMethods("/Foo.java", { line: 0, col: 4 }, "a", withdrawnLevelsEmpty(deps));
    expect(found.map((l) => l.path)).toEqual(["/Root.java"]);
  });

  it("prefers the overload with the same signature", async () => {
    const base: HierarchyItem = {
      name: "Base",
      kind: "class",
      detail: null,
      path: "/Base.java",
      range: r(0, 10),
      selectionRange: { start: { line: 0, col: 4 }, end: { line: 0, col: 8 } },
      fromRanges: [],
    };
    const deps = {
      supertypes: async (path: string) => (path === "/Foo.java" ? [base] : []),
      outline: async () => [
        item("Base", "class", 0, 10, [item("eat(String)", "method", 2, 2), item("eat(int)", "method", 4, 4)]),
      ],
    };
    const lines = async (name: string) =>
      (await superMethods("/Foo.java", { line: 0, col: 4 }, name, deps)).map((l) => l.range.start.line);
    expect(await lines("eat(int)")).toEqual([4]);
    // Without a matching signature (or without signatures at all), every overload.
    expect(await lines("eat(T)")).toEqual([2, 4]);
    expect(await lines("eat")).toEqual([2, 4]);
  });

  it("ignores a supertype's same-named method of another parameter count (java-analyzer outlines)", async () => {
    const at = (name: string, path: string): HierarchyItem => ({
      name,
      kind: "class",
      detail: null,
      path,
      range: r(0, 10),
      selectionRange: { start: { line: 0, col: 4 }, end: { line: 0, col: 4 + name.length } },
      fromRanges: [],
    });
    const listener = at("CoordinatorListener", "/Listener.java");
    const object = at("Object", "/Object.java");
    const outlines: Record<string, OutlineItem[]> = {
      // java-analyzer names methods bare and puts the parameters in `detail`.
      "/Listener.java": [
        item("CoordinatorListener", "class", 0, 3, [
          method("notify", "(ServerMetaInfo t): void", 2, 2),
          method("notify", "(String s): void", 3, 3),
        ]),
      ],
      "/Object.java": [item("Object", "class", 0, 5, [method("notify", "(): void", 2, 2)])],
    };
    const deps = {
      supertypes: async (path: string) =>
        path === "/Child.java" ? [listener] : path === "/Listener.java" ? [object] : [],
      outline: async (path: string) => outlines[path] ?? [],
    };
    // The subclass's override still finds the listener's method, not Object's `notify()`.
    expect(await superMethods("/Child.java", { line: 0, col: 4 }, "notify(ServerMetaInfo)", deps)).toEqual([
      { path: "/Listener.java", range: { start: { line: 2, col: 4 }, end: { line: 2, col: 10 } } },
    ]);
    // The abstract declaration itself does not override `Object.notify()`.
    expect(await superMethods("/Listener.java", { line: 0, col: 4 }, "notify(ServerMetaInfo)", deps)).toEqual([]);
  });
});

describe("topLevelTypeAt", () => {
  it("answers the outermost type, through namespaces, and nothing outside a type", () => {
    expect(topLevelTypeAt(OUTLINE, { line: 13, col: 2 })?.name).toBe("Foo");
    expect(topLevelTypeAt(OUTLINE, { line: 23, col: 0 })).toBeNull();
    const ns = [item("App", "namespace", 0, 30, [item("Widget", "class", 1, 10), item("Helper", "class", 12, 20)])];
    expect(topLevelTypeAt(ns, { line: 15, col: 0 })?.name).toBe("Helper");
  });
});
