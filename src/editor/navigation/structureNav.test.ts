import { describe, expect, it } from "vitest";
import { IpcError, type HierarchyItem, type OutlineItem, type SymbolKind } from "@/platform/ipc";
import {
  baseName,
  memberAt,
  methodSignature,
  methodStop,
  methodsInType,
  methodStops,
  overridersInType,
  placeItem,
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

describe("an item jdtls gives no place in a class it decompiles", () => {
  const at = (line: number, col: number, length: number) => ({
    start: { line, col },
    end: { line, col: col + length },
  });
  const decl = (name: string, kind: SymbolKind, from: number, to: number, children: OutlineItem[] = []) => ({
    ...item(name, kind, from, to, children),
    selection_range: at(from, 13, baseName(name).length),
  });
  // What jdtls lists for a decompiled Shape: its nested types beside it, each with its own members.
  const SHAPE = [
    { ...item("p", "package", 1, 1) },
    decl("Shape", "class", 3, 57, [
      decl("Shape(int)", "constructor", 6, 8),
      decl("title()", "method", 14, 16),
      decl("map(T, R)", "method", 18, 20),
      decl("map(T, int)", "method", 22, 24),
      decl("put(Map.Entry<String,Integer>)", "method", 25, 26),
      decl("put(String)", "method", 27, 28),
      decl("on(Date)", "method", 28, 28),
      decl("on(java.sql.Date)", "method", 29, 29),
    ]),
    decl("Inner", "class", 30, 39, [decl("Inner()", "constructor", 31, 33)]),
    decl("Deep", "class", 35, 38),
    decl("Other", "class", 41, 50),
    decl("Inner", "class", 45, 49, [decl("Inner(String)", "constructor", 46, 48)]),
    decl("Mark", "property", 52, 53),
    decl("Größe", "class", 55, 56),
  ];
  const unplaced = (type: string, method?: string, kind: SymbolKind = "class"): HierarchyItem => ({
    name: method ?? type,
    kind,
    detail: method ? `p.${type}` : "p",
    path: `jdt://contents/lib.jar/p/Shape.java?=demo/lib%5C/lib.jar%3Cp%28${type}.class`,
    range: at(0, 0, 0),
    selectionRange: at(0, 0, 0),
    fromRanges: [],
  });
  const lineOf = async (i: HierarchyItem, outline: OutlineItem[] = SHAPE) =>
    (await placeItem(i, async () => outline)).selectionRange.start.line;

  it.each([
    ["Shape", 3],
    ["Shape$Inner", 30],
    ["Shape$Inner$Deep", 35],
    ["Shape$Other$Inner", 45],
    ["Shape$Mark", 52],
    ["Shape$Größe", 55],
  ])("finds %s by its name", async (type, line) => {
    expect(await lineOf(unplaced(type))).toBe(line);
  });

  it("finds one whose URI is that of another class of the source, open in a tab", async () => {
    const { path } = unplaced("Shape");
    expect(await lineOf({ ...unplaced("Shape$Other$Inner"), path })).toBe(45);
    expect(await lineOf({ ...unplaced("Shape$Other$Inner", "Inner(String)", "constructor"), path })).toBe(46);
    expect(await lineOf({ ...unplaced("Shape$1Loc"), path })).toBe(0);
  });

  it("finds a method by its signature, and the type for a constructor the source lacks", async () => {
    expect(await lineOf(unplaced("Shape", "title() : String", "method"))).toBe(14);
    expect(await lineOf(unplaced("Shape", "map(T, int) <R> : R", "method"))).toBe(22);
    expect(await lineOf(unplaced("Shape$Other$Inner", "Inner(String)", "constructor"))).toBe(46);
    expect(await lineOf(unplaced("Shape$Inner$Deep", "Deep()", "constructor"))).toBe(35);
  });

  it("tells overloads apart whatever the spacing and qualifiers of their types", async () => {
    expect(await lineOf(unplaced("Shape", "on(Date) : void", "method"))).toBe(28);
    expect(await lineOf(unplaced("Shape", "put(Entry<String, Integer>) : void", "method"))).toBe(25);
    const entry = "put(Entry<String, Integer>)";
    expect(methodsInType(SHAPE, unplaced("Shape"), entry).map((m) => m.range.start.line)).toEqual([25]);
    const one = [decl("Shape", "class", 3, 57, [decl("put(Map.Entry<String,Integer>)", "method", 25, 26)])];
    expect(overridersInType(one, unplaced("Shape"), entry)).toHaveLength(1);
    // In a source, as before: another qualifier can be another type, which only the server can tell.
    const source = { ...unplaced("Shape"), path: "/p/Shape.java", selectionRange: at(3, 13, 5) };
    expect(overridersInType(one, source, entry)).toBeNull();
  });

  it("leaves one the outline lacks, or without an outline, as it was", async () => {
    const local = unplaced("Shape$1Loc");
    expect(await placeItem(local, async () => SHAPE)).toBe(local);
    expect(await placeItem(unplaced("Shape"), () => Promise.reject(new Error("no server")))).toEqual(unplaced("Shape"));
  });

  it.each([
    ["a class named at the start of the file", { selectionRange: at(0, 0, 5) }],
    ["a file on disk", { path: "/p/Shape.java" }],
  ])("asks for no outline of %s", async (_, placed) => {
    const given = { ...unplaced("Shape"), ...placed };
    expect(await placeItem(given, () => expect.unreachable("asked for an outline"))).toBe(given);
  });

  it("is a supertype whose methods Super Method and Method Hierarchy find", async () => {
    const targets = await superMethods("/p/Mine.java", { line: 0, col: 6 }, "title()", {
      supertypes: async () => [unplaced("Shape")],
      outline: async () => SHAPE,
    });
    expect(targets).toEqual([{ path: unplaced("Shape").path, range: at(14, 13, 5) }]);
    expect(overridersInType(SHAPE, unplaced("Shape"), "title()")).toHaveLength(1);
    expect(overridersInType(SHAPE, unplaced("Shape$Inner"), "title()")).toEqual([]);
  });
});
