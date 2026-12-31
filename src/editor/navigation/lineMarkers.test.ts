import { inheritanceIndex } from "./inheritanceGraph";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import { inheritorCandidates } from "@/editor/lsp/implementationLens";
import { lspDoc } from "@/editor/lsp/lsp";
import type { DeclarationTarget } from "@/editor/lsp/syntaxFallback";
import {
  IpcError,
  commands,
  type ClassInheritance,
  type HierarchyItem,
  type IdeEvent,
  type Location,
  type OutlineItem,
  type Pos,
  type SymbolKind,
} from "@/platform/ipc";
import { setInvokeRoute } from "@/platform/tauriCore";

const nav = vi.hoisted(() => ({ navigateTo: vi.fn(async () => {}), openPopup: vi.fn() }));
const ideListeners = vi.hoisted(() => new Map<string, Set<(event: IdeEvent) => void>>());
vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  onIdeEvent: (type: string, listener: (event: IdeEvent) => void) => {
    let listeners = ideListeners.get(type);
    if (!listeners) ideListeners.set(type, (listeners = new Set()));
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
}));
vi.mock("@/editor/lsp/navigation", async (orig) => ({
  ...(await orig<typeof import("@/editor/lsp/navigation")>()),
  navigateTo: nav.navigateTo,
  locationItems: async (locs: DeclarationTarget[]) =>
    locs.map((l, i) => ({ id: `${i}`, label: l.name ?? l.path, run: () => {} })),
}));
vi.mock("@/editor/lsp/popupStore", async (orig) => ({
  ...(await orig<typeof import("@/editor/lsp/popupStore")>()),
  openPopup: nav.openPopup,
}));

import {
  candidateKey,
  markerCandidates,
  rustSelfType,
  rustRequired,
  type LineMarker,
  type MarkerCandidate,
} from "./lineMarkers";
import { Text } from "@codemirror/state";
import {
  affectsMarkers,
  cachedMarkers,
  eagerCandidates,
  emptyCache,
  enabledGroups,
  fillMarkers,
  hasInheritableDeclaration,
  implementationGutter,
  jdtLibraryCandidates,
  libraryCandidates,
  markerBatches,
  markerDeps,
  markersOf,
  noteOtherChanges,
  openMarkerTargets,
  watchChanges,
  type MarkerDeps,
} from "./implementationGutter";
import { importBindings } from "./inheritanceGraph";
import {
  _addEditor,
  _removeEditor,
  markLibraryFile,
  registerPendingEdits,
  setLibraryRoots,
  type TextEditorHandle,
} from "@/editor/api";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";

const ALL = enabledGroups({ showGutterIcons: true, gutterIconsDisabled: [] });

function item(
  name: string,
  kind: SymbolKind,
  line: number,
  end: number,
  children: OutlineItem[] = [],
  col = 4,
): OutlineItem {
  return {
    name,
    kind,
    detail: null,
    range: { start: { line, col: 0 }, end: { line: end, col: 1 } },
    selection_range: { start: { line, col }, end: { line, col: col + name.length } },
    children,
  };
}

const loc = (path: string, line: number, col = 4): Location => ({
  path,
  range: { start: { line, col }, end: { line, col: col + 3 } },
});

const hier = (name: string, kind: SymbolKind, path: string, line = 0): HierarchyItem => ({
  name,
  kind,
  detail: null,
  path,
  range: { start: { line, col: 0 }, end: { line: line + 20, col: 1 } },
  selectionRange: { start: { line, col: 4 }, end: { line, col: 4 + name.length } },
  fromRanges: [],
});

// Shape.java, as jdtls outlines it.
const SHAPE = [
  "public interface Shape {",
  "    double area();",
  '    default String label() { return ""; }',
  "    static Shape unit() { return null; }",
  "}",
];
const SHAPE_OUTLINE = [
  item(
    "Shape",
    "interface",
    0,
    4,
    [
      item("area()", "method", 1, 1, [], 11),
      item("label()", "method", 2, 2, [], 19),
      item("unit()", "method", 3, 3, [], 17),
    ],
    17,
  ),
];
const SHAPE_PATH = "/p/Shape.java";

// Circle.java: implements Shape, overrides Base.label().
const CIRCLE = [
  "public class Circle extends Base implements Shape {",
  "    @Override",
  "    public double area() { return 1; }",
  "    private void helper() {}",
  '    public final String label() { return "c"; }',
  "}",
];
const CIRCLE_OUTLINE = [
  item(
    "Circle",
    "class",
    0,
    5,
    [item("area()", "method", 1, 2), item("helper()", "method", 3, 3, [], 17), item("label()", "method", 4, 4, [], 24)],
    13,
  ),
];
// Make `area()`'s identifier sit on line 2 (its range starts at the annotation).
CIRCLE_OUTLINE[0]!.children[0]!.selection_range = { start: { line: 2, col: 18 }, end: { line: 2, col: 22 } };

const BASE = [
  "public abstract class Base {",
  "    public abstract void run();",
  '    public String label() { return ""; }',
  "}",
];
const BASE_OUTLINE = [
  item("Base", "class", 0, 3, [item("run()", "method", 1, 1, [], 25), item("label()", "method", 2, 2, [], 18)], 22),
];

// main.go, as gopls outlines it: methods sit outside their type.
const GO = [
  "package main",
  "",
  "type Shape interface {",
  "\tArea() float64",
  "}",
  "",
  "type Square struct{ side float64 }",
  "",
  "func (s *Square) Area() float64 { return s.side * s.side }",
  "",
  "type Celsius float64",
  "",
  "func main() {}",
];
const GO_PATH = "/p/main.go";
const GO_OUTLINE = [
  item("Shape", "interface", 2, 4, [item("Area", "method", 3, 3, [], 1)], 5),
  item("Square", "struct", 6, 6, [], 5),
  item("(*Square).Area", "method", 8, 8, [], 17),
  item("Celsius", "class", 10, 10, [], 5),
  item("main", "function", 12, 12, [], 5),
];

const FILES: Record<string, string[]> = {
  [GO_PATH]: GO,
  "/go/src/fmt/print.go": ["package fmt", "type Stringer interface {", "\tString() string", "}"],
  [SHAPE_PATH]: SHAPE,
  "/p/Circle.java": CIRCLE,
  "/p/Square.java": ["public class Square implements Shape {", "    public double area() { return 2; }", "}"],
  "/p/Base.java": BASE,
};

const lines = (text: string[]) => (l: number) => text[l] ?? "";

describe("marker candidates", () => {
  it("covers inheritable types and their methods, without private / static / final ones", () => {
    const shape = markerCandidates(SHAPE_OUTLINE, lines(SHAPE));
    expect(shape.map((c) => [c.name, c.abstract, c.inheritable, c.overriding])).toEqual([
      ["Shape", true, true, false],
      ["area", true, true, true],
      // A default method has a body: overriding it is not implementing it.
      ["label", false, true, true],
      ["unit", true, false, false],
    ]);
    const circle = markerCandidates(CIRCLE_OUTLINE, lines(CIRCLE));
    expect(circle.map((c) => [c.name, c.line, c.inheritable, c.overriding])).toEqual([
      ["Circle", 0, true, false],
      ["area", 2, true, true],
      ["helper", 3, false, false],
      ["label", 4, false, true],
    ]);
    expect(markerCandidates(BASE_OUTLINE, lines(BASE)).map((c) => [c.name, c.abstract])).toEqual([
      ["Base", true],
      ["run", true],
      ["label", false],
    ]);
  });

  it("Go: types and receiver methods satisfy interfaces; only interfaces have implementations", () => {
    const found = markerCandidates(GO_OUTLINE, lines(GO), { implicitInterfaces: true });
    expect(found.map((c) => [c.name, c.method, c.inheritable, !!c.implicit])).toEqual([
      ["Shape", false, true, false],
      ["Area", true, true, false],
      ["Square", false, false, true],
      ["Area", true, false, true],
      ["Celsius", false, false, true],
    ]);
  });

  it("skips structs, enums and free functions for implementation requests", () => {
    const outline = [item("Point", "struct", 0, 3, [item("len", "method", 1, 1)]), item("main", "function", 5, 6)];
    const found = markerCandidates(outline, () => "");
    expect(found.map((c) => [c.name, c.inheritable, c.overriding])).toEqual([["len", false, true]]);
  });

  it("takes a method's parameters from java-analyzer's detail", () => {
    const listener = ["public abstract class Listener {", "    public abstract void notify(ServerMetaInfo t);", "}"];
    const outline = [
      item("Listener", "class", 0, 2, [
        { ...item("notify", "method", 1, 1, [], 25), detail: "(ServerMetaInfo t): void" },
      ]),
    ];
    const found = markerCandidates(outline, lines(listener));
    expect(found.map((c) => [c.name, c.symbol])).toEqual([
      ["Listener", "Listener"],
      ["notify", "notify(ServerMetaInfo)"],
    ]);
  });
});

/** A server answering implementation and type hierarchy requests over the files above. */
function server(
  impls: Record<string, Location[]>,
  supers: Record<string, HierarchyItem[]>,
  subtypes: Record<string, HierarchyItem[]> = {},
  inheritance?: ClassInheritance[],
) {
  const calls = { implementations: [] as Pos[][], supertypes: 0, subtypes: 0, inheritance: 0 };
  const outlines: Record<string, OutlineItem[]> = {
    [SHAPE_PATH]: SHAPE_OUTLINE,
    "/p/Circle.java": CIRCLE_OUTLINE,
    "/p/Base.java": BASE_OUTLINE,
  };
  const readFiles: MarkerDeps["readFiles"] = async (paths) => new Map(paths.map((p) => [p, FILES[p] ?? null]));
  const index = inheritance && inheritanceIndex(inheritance, { readFiles });
  const deps = (path: string): MarkerDeps => ({
    implementations: async (positions) => {
      calls.implementations.push(positions);
      return positions.map((p) => impls[`${path}:${p.line}`] ?? []);
    },
    supers: {
      supertypes: async (p) => {
        calls.supertypes++;
        return supers[p] ?? [];
      },
      subtypes: async (p) => {
        calls.subtypes++;
        // A path without an entry: the server has no type hierarchy for it.
        if (!(p in subtypes)) throw new IpcError({ kind: "unavailable", message: "no type hierarchy" });
        return subtypes[p]!;
      },
      outline: async (p) => outlines[p] ?? [],
    },
    readFiles,
    inheritance: index
      ? async () => {
          calls.inheritance++;
          return index;
        }
      : undefined,
  });
  return { calls, deps };
}

/** A Python project: the server answers neither implementations nor a type hierarchy. */
function pythonServer(
  inheritance: ClassInheritance[],
  outlines: Record<string, OutlineItem[]>,
  files: Record<string, string[]> = {},
  modules: Record<string, string> = {},
) {
  const calls = { implementations: 0, inheritance: 0, modules: [] as string[] };
  const readFiles: MarkerDeps["readFiles"] = async (paths) => new Map(paths.map((p) => [p, files[p] ?? null]));
  const index = inheritanceIndex(inheritance, {
    readFiles,
    moduleFile: async (module, from) => {
      calls.modules.push(`${module}@${from}`);
      return modules[`${module}@${from}`] ?? null;
    },
  });
  const deps = (): MarkerDeps => ({
    implementations: async () => {
      calls.implementations++;
      throw new IpcError({ kind: "unavailable", message: "basedpyright doesn't support implementation" });
    },
    supers: {
      supertypes: async () => {
        throw new IpcError({ kind: "unavailable", message: "basedpyright doesn't support type hierarchy" });
      },
      outline: async (p) => outlines[p] ?? [],
    },
    readFiles,
    inheritance: async () => {
      calls.inheritance++;
      return index;
    },
  });
  return { calls, deps };
}

describe("markers from server answers", () => {
  const shapeImpls = {
    // The server lists the declaration itself too.
    [`${SHAPE_PATH}:0`]: [loc(SHAPE_PATH, 0), loc("/p/Circle.java", 0, 13), loc("/p/Square.java", 0, 13)],
    [`${SHAPE_PATH}:1`]: [loc("/p/Circle.java", 2, 18), loc("/p/Square.java", 1, 18)],
  };

  it("marks implemented interfaces and methods with every implementation as targets", async () => {
    const { deps, calls } = server(shapeImpls, {});
    const candidates = markerCandidates(SHAPE_OUTLINE, lines(SHAPE));
    const cache = emptyCache();
    await fillMarkers(SHAPE_PATH, candidates, ALL, deps(SHAPE_PATH), cache);
    // One batch for every inheritable declaration.
    expect(calls.implementations).toEqual([
      [
        { line: 0, col: 17 },
        { line: 1, col: 11 },
        { line: 2, col: 19 },
      ],
    ]);
    const markers = cachedMarkers(candidates, ALL, cache);
    expect(markers.map((m) => [m.line, m.kind, m.targets.length, m.tooltip])).toEqual([
      [0, "implemented", 2, "Is implemented by Circle, Square"],
      [1, "implemented", 2, "Is implemented in Circle, Square"],
    ]);
    expect(markers[0]!.chooserTitle).toBe("Choose Implementation of Shape (2 found)");
  });

  it("Go: marks the interfaces a type satisfies and the interface methods a method implements", async () => {
    const { deps } = server(
      {
        [`${GO_PATH}:2`]: [loc(GO_PATH, 6, 5)],
        [`${GO_PATH}:3`]: [loc(GO_PATH, 8, 17)],
        [`${GO_PATH}:6`]: [loc(GO_PATH, 2, 5)],
        [`${GO_PATH}:8`]: [loc(GO_PATH, 3, 1)],
        [`${GO_PATH}:10`]: [loc("/go/src/fmt/print.go", 1, 5)],
      },
      {},
    );
    const candidates = markerCandidates(GO_OUTLINE, lines(GO), { implicitInterfaces: true });
    const cache = emptyCache();
    await fillMarkers(GO_PATH, candidates, ALL, deps(GO_PATH), cache);
    const markers = cachedMarkers(candidates, ALL, cache);
    expect(markers.map((m) => [m.line, m.kind, m.tooltip])).toEqual([
      [2, "implemented", "Is implemented by Square"],
      [3, "implemented", "Is implemented in Square"],
      [6, "implementing", "Implements Shape"],
      [8, "implementing", "Implements method in Shape"],
      [10, "implementing", "Implements Stringer"],
    ]);
    expect(markers[2]!.chooserTitle).toBe("Choose Implemented Interface of Square (1 found)");
  });

  it("marks subclassed classes and overridden methods", async () => {
    const { deps } = server(
      {
        "/p/Base.java:0": [loc("/p/Circle.java", 0, 13)],
        "/p/Base.java:2": [loc("/p/Circle.java", 4, 25)],
      },
      {},
    );
    const candidates = markerCandidates(BASE_OUTLINE, lines(BASE));
    const cache = emptyCache();
    await fillMarkers("/p/Base.java", candidates, ALL, deps("/p/Base.java"), cache);
    const markers = cachedMarkers(candidates, ALL, cache);
    // `abstract class Base` is implemented, `label()` overridden.
    expect(markers.map((m) => [m.line, m.kind, m.tooltip])).toEqual([
      [0, "implemented", "Is implemented by Circle"],
      [2, "overridden", "Is overridden in Circle"],
    ]);
  });

  it("uses the type hierarchy's subtypes when implementation requests are empty", async () => {
    const circle: HierarchyItem = {
      ...hier("Circle", "class", "/p/Circle.java"),
      selectionRange: { start: { line: 0, col: 13 }, end: { line: 0, col: 19 } },
    };
    const { deps, calls } = server({}, {}, { "/p/Base.java": [circle] });
    const candidates = markerCandidates(BASE_OUTLINE, lines(BASE));
    const cache = emptyCache();
    await fillMarkers("/p/Base.java", candidates, ALL, deps("/p/Base.java"), cache);
    const markers = cachedMarkers(candidates, ALL, cache);
    // Pyrefly answers implementation requests with nothing; the hierarchy still knows Circle.
    expect(markers.map((m) => [m.line, m.kind, m.tooltip])).toEqual([[0, "implemented", "Is implemented by Circle"]]);
    expect(calls.subtypes).toBeGreaterThan(0);
  });

  it("marks implementing and overriding methods from the type hierarchy", async () => {
    const supers = {
      "/p/Circle.java": [hier("Base", "class", "/p/Base.java"), hier("Shape", "interface", SHAPE_PATH)],
    };
    const { deps, calls } = server({}, supers);
    const candidates = markerCandidates(CIRCLE_OUTLINE, lines(CIRCLE));
    const cache = emptyCache();
    await fillMarkers("/p/Circle.java", candidates, ALL, deps("/p/Circle.java"), cache);
    const markers = cachedMarkers(candidates, ALL, cache);
    expect(
      markers.map((m) => [m.line, m.kind, m.tooltip, m.targets.map((t) => `${t.path}:${t.range.start.line}`)]),
    ).toEqual([
      [2, "implementing", "Implements method in Shape", [`${SHAPE_PATH}:1`]],
      // Base.label() and the default Shape.label() have bodies.
      [4, "overriding", "Overrides method in Base, Shape", ["/p/Base.java:2", `${SHAPE_PATH}:2`]],
    ]);
    expect(markers[1]!.chooserTitle).toBe("Choose Super Method of label (2 found)");
    expect(calls.supertypes).toBeGreaterThan(0);
  });

  it("does not mark a method as overriding a same-named method of another parameter count", async () => {
    // java-analyzer names both `notify`, the parameters are in `detail`: `Listener.notify(ServerMetaInfo)`
    // must not become `Object.notify()`.
    const listener = ["public abstract class Listener {", "    public abstract void notify(ServerMetaInfo t);", "}"];
    const outline = [
      item("Listener", "class", 0, 2, [
        { ...item("notify", "method", 1, 1, [], 25), detail: "(ServerMetaInfo t): void" },
      ]),
    ];
    const deps: MarkerDeps = {
      implementations: async (positions) => positions.map(() => []),
      supers: {
        supertypes: async () => [hier("Object", "class", "/jdk/Object.java")],
        outline: async (p) =>
          p === "/jdk/Object.java"
            ? [item("Object", "class", 0, 5, [{ ...item("notify", "method", 2, 2), detail: "(): void" }])]
            : [],
      },
      readFiles: async (paths) => new Map(paths.map((p) => [p, null])),
    };
    const candidates = markerCandidates(outline, lines(listener));
    const cache = emptyCache();
    await fillMarkers("/p/Listener.java", candidates, ALL, deps, cache);
    expect(cachedMarkers(candidates, ALL, cache)).toEqual([]);
  });

  it("caches no super method marker from a walk with a cancelled level, and asks it again", async () => {
    // Circle → Left, Right (neither declares the methods); Left's supertypes are cancelled, Right's are Base.
    const supertypes: Record<string, HierarchyItem[]> = {
      "/p/Circle.java": [hier("Left", "class", "/p/Left.java"), hier("Right", "class", "/p/Right.java")],
      "/p/Right.java": [hier("Base", "class", "/p/Base.java")],
    };
    let cancelled = true;
    const deps: MarkerDeps = {
      implementations: async (positions) => positions.map(() => []),
      supers: {
        supertypes: async (p) => {
          if (p === "/p/Left.java" && cancelled) throw new IpcError({ kind: "cancelled", message: "cancelled" });
          return supertypes[p] ?? [];
        },
        outline: async (p) => (p === "/p/Base.java" ? BASE_OUTLINE : []),
      },
      readFiles: async () => new Map(),
    };
    const candidates = markerCandidates(CIRCLE_OUTLINE, lines(CIRCLE));
    const cache = emptyCache();
    // A server-side cancellation (ContentModified) leaves the rest of the batch alone.
    await fillMarkers("/p/Circle.java", candidates, ALL, deps, cache);
    expect([...cache.entries.values()].filter((e) => e.supers)).toEqual([]);
    cancelled = false;
    await fillMarkers("/p/Circle.java", candidates, ALL, deps, cache);
    expect(cachedMarkers(candidates, ALL, cache).map((m) => [m.line, m.kind])).toEqual([[4, "overriding"]]);
  });

  it("asks once per document version and only for enabled groups", async () => {
    const { deps, calls } = server(shapeImpls, {});
    const candidates = markerCandidates(SHAPE_OUTLINE, lines(SHAPE));
    const cache = emptyCache();
    await fillMarkers(SHAPE_PATH, candidates, ALL, deps(SHAPE_PATH), cache);
    await fillMarkers(SHAPE_PATH, candidates, ALL, deps(SHAPE_PATH), cache);
    expect(calls.implementations).toHaveLength(1);
    // A new document version starts from an empty cache.
    await fillMarkers(SHAPE_PATH, candidates, ALL, deps(SHAPE_PATH), emptyCache());
    expect(calls.implementations).toHaveLength(2);

    const supersOnly = enabledGroups({ showGutterIcons: true, gutterIconsDisabled: ["inheritors"] });
    const fresh = emptyCache();
    await fillMarkers(SHAPE_PATH, candidates, supersOnly, deps(SHAPE_PATH), fresh);
    expect(calls.implementations).toHaveLength(2);
    expect(cachedMarkers(candidates, ALL, cache)).toHaveLength(2);
    expect(cachedMarkers(candidates, supersOnly, cache)).toHaveLength(0);
  });

  it("stops asking a server that cannot answer, and caches nothing when cancelled", async () => {
    const candidates = markerCandidates(SHAPE_OUTLINE, lines(SHAPE));
    const failing = (kind: "unavailable" | "cancelled") => {
      const calls = { n: 0 };
      const deps: MarkerDeps = {
        implementations: async () => {
          calls.n++;
          throw new IpcError({ kind, message: kind });
        },
        supers: { supertypes: async () => [], outline: async () => [] },
        readFiles: async () => new Map(),
      };
      return { calls, deps };
    };
    const off = failing("unavailable");
    const cache = emptyCache();
    await fillMarkers(SHAPE_PATH, candidates, ALL, off.deps, cache);
    await fillMarkers(SHAPE_PATH, candidates, ALL, off.deps, cache);
    expect(off.calls.n).toBe(1);
    expect(cache.unsupported.has("inheritors")).toBe(true);

    const cancelled = failing("cancelled");
    const kept = emptyCache();
    await expect(fillMarkers(SHAPE_PATH, candidates, ALL, cancelled.deps, kept)).rejects.toThrow();
    expect(kept.entries.size).toBe(0);
  });
});

describe("marker cache across views", () => {
  it("keeps a document's answers until its text or other files change", () => {
    const doc = Text.of(["interface Shape {", "  double area();", "}"]);
    const first = markersOf("/p/Shape.java", doc);
    first.cache.entries.set("k", { inheritors: null });
    // A remounted editor (tab switch) with the same text reuses the answers.
    expect(markersOf("/p/Shape.java", doc).cache.entries.has("k")).toBe(true);
    // Edited text starts over.
    const edited = Text.of(["interface Shape {", "  double area();", "  double perimeter();", "}"]);
    expect(markersOf("/p/Shape.java", edited).cache.entries.size).toBe(0);
    // Other files changed: the answers are asked again, the outline is kept.
    const again = markersOf("/p/Shape.java", edited);
    again.cache.entries.set("k", { inheritors: null });
    again.outline = { items: [], candidates: [] };
    noteOtherChanges();
    const after = markersOf("/p/Shape.java", edited);
    expect(after.cache.entries.size).toBe(0);
    expect(after.outline).toBe(again.outline);
  });

  it("ignores changes to build output", () => {
    expect(affectsMarkers(["/p/target/classes/a/Shape.class"])).toBe(false);
    expect(affectsMarkers(["/p/build/tmp/x.txt", "/p/.git/index", "C:\\p\\out\\Main.class"])).toBe(false);
    expect(affectsMarkers(["/p/target/classes/a/Shape.class", "/p/src/main/java/a/Circle.java"])).toBe(true);
    expect(affectsMarkers(["/p/src/builder/Shape.java"])).toBe(true);
  });
});

describe("marker batches", () => {
  const at = (line: number) => ({ line }) as MarkerCandidate;

  it("asks the viewport first, then the rest of the file nearest first", () => {
    const candidates = [0, 100, 300, 400, 650, 900].map(at);
    const batches = markerBatches(candidates, 380, 420);
    expect(batches.flat().map((c) => c.line)).toEqual([400, 300, 650, 100, 0, 900]);
  });

  it("covers every declaration in batches", () => {
    const candidates = Array.from({ length: 150 }, (_, i) => at(i * 4));
    const batches = markerBatches(candidates, 0, 40);
    expect(batches.map((b) => b.length)).toEqual([60, 60, 30]);
    expect(new Set(batches.flat()).size).toBe(150);
  });
});

describe("settings", () => {
  it("follows Settings › Gutter Icons", () => {
    expect([...enabledGroups({ showGutterIcons: true, gutterIconsDisabled: [] })]).toEqual(["inheritors", "supers"]);
    expect([...enabledGroups({ showGutterIcons: true, gutterIconsDisabled: ["supers", "run"] })]).toEqual([
      "inheritors",
    ]);
    expect(enabledGroups({ showGutterIcons: false, gutterIconsDisabled: [] }).size).toBe(0);
  });
});

describe("library sources", () => {
  const shapeImpls = {
    [`${SHAPE_PATH}:0`]: [loc("/p/Circle.java", 0, 13), loc("/p/Square.java", 0, 13)],
    [`${SHAPE_PATH}:1`]: [loc("/p/Circle.java", 2, 18), loc("/p/Square.java", 1, 18)],
  };

  it("ask for no inheritors: a library type's search walks the whole project and its dependencies", async () => {
    const { deps, calls } = server(shapeImpls, {});
    const candidates = libraryCandidates(markerCandidates(SHAPE_OUTLINE, lines(SHAPE)));
    const cache = emptyCache();
    await fillMarkers(SHAPE_PATH, candidates, ALL, deps(SHAPE_PATH), cache);
    expect(calls.implementations).toEqual([]);
    expect(calls.subtypes).toBe(0);
    expect(cachedMarkers(candidates, ALL, cache)).toEqual([]);
  });

  it("asks an indexing server for types and visible methods, without adding a method lens", async () => {
    const { deps, calls } = server(shapeImpls, {});
    const candidates = libraryCandidates(markerCandidates(SHAPE_OUTLINE, lines(SHAPE)), true);
    const cache = emptyCache();
    await fillMarkers(SHAPE_PATH, candidates, ALL, { ...deps(SHAPE_PATH), visible: (c) => c.line === 1 }, cache);
    expect(calls.implementations).toEqual([
      [
        { line: 0, col: 17 },
        { line: 1, col: 11 },
      ],
    ]);
    expect(inheritorCandidates(candidates).map((c) => c.name)).toEqual(["Shape"]);
    expect(cachedMarkers(candidates, ALL, cache).map((m) => [m.kind, m.line, m.targets.length])).toEqual([
      ["implemented", 0, 2],
      ["implemented", 1, 2],
    ]);
  });

  it("asks jdtls for the visible declarations of a library class alone, and never for its type hierarchy", async () => {
    const { deps, calls } = server({}, {});
    const candidates = jdtLibraryCandidates(markerCandidates(SHAPE_OUTLINE, lines(SHAPE)));
    const cache = emptyCache();
    const visible = (line: number) => ({ ...deps(SHAPE_PATH), visible: (c: { line: number }) => c.line === line });
    await fillMarkers(SHAPE_PATH, candidates, ALL, visible(0), cache);
    await fillMarkers(SHAPE_PATH, candidates, ALL, visible(1), cache);
    expect(calls.implementations).toEqual([[{ line: 0, col: 17 }], [{ line: 1, col: 11 }]]);
    expect(calls.subtypes).toBe(0);
  });

  it("keeps cached library methods suppressed when the indexed provider does not serve this document", async () => {
    const { deps, calls } = server(shapeImpls, {});
    const candidates = libraryCandidates(markerCandidates(SHAPE_OUTLINE, lines(SHAPE)), true, false);
    await fillMarkers(SHAPE_PATH, candidates, ALL, { ...deps(SHAPE_PATH), visible: () => true }, emptyCache());
    expect(calls.implementations).toEqual([[{ line: 0, col: 17 }]]);
  });

  it("also drops Go's implicit interface queries", () => {
    const candidates = libraryCandidates(markerCandidates(GO_OUTLINE, lines(GO), { implicitInterfaces: true }));
    expect(candidates.some((c) => c.inheritable || c.implicit)).toBe(false);
  });

  it("keeps super-method queries available without enabling inheritor searches", async () => {
    const off = setLibraryRoots("test", ["/venv/site-packages"]);
    try {
      const library = {
        doc: 1,
        path: "/venv/site-packages/m/a.py",
        language: "python",
        uiMode: null,
        readOnly: true,
      };
      const deps = markerDeps(library, [], 1, emptyCache());
      // No server in tests: unavailable.
      await expect(deps.implementations([{ line: 0, col: 4 }])).rejects.toMatchObject({ kind: "unavailable" });
      expect(deps.supers.subtypes).toBeDefined();
    } finally {
      off();
    }
  });
});

describe("clicking a marker", () => {
  beforeEach(() => {
    nav.navigateTo.mockClear();
    nav.openPopup.mockClear();
  });
  const candidate = (): MarkerCandidate => markerCandidates(SHAPE_OUTLINE, lines(SHAPE))[0]!;

  it("navigates to a single target", async () => {
    const target = loc("/p/Circle.java", 0, 13);
    await openMarkerTargets(
      [
        {
          kind: "implemented",
          line: 0,
          col: 17,
          method: false,
          name: "Shape",
          targets: [target],
          tooltip: "",
          chooserTitle: "",
        },
      ],
      { x: 1, y: 2 },
    );
    expect(nav.navigateTo).toHaveBeenCalledWith(target);
    expect(nav.openPopup).not.toHaveBeenCalled();
  });

  it("resolves a dependency's implementation at its method", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    const zero = loc("jdt://contents/lib.jar/zoo/Impl.java?=p/lib.jar", 0, 0);
    zero.uri = zero.path;
    const method = { ...zero, range: { start: { line: 5, col: 4 }, end: { line: 7, col: 5 } } };
    const spy = vi.spyOn(commands, "lspImplementationLocations").mockResolvedValue({ status: "ok", data: [method] });
    await openMarkerTargets(
      [
        {
          kind: "implemented",
          line: 1,
          col: 9,
          method: true,
          name: "save",
          targets: [zero],
          tooltip: "",
          chooserTitle: "",
        },
      ],
      { x: 1, y: 2 },
      7,
    );
    expect(spy).toHaveBeenCalledWith(expect.any(Number), 7, { line: 1, col: 9 }, [zero]);
    expect(nav.navigateTo).toHaveBeenCalledWith(method);
    spy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("opens the chooser over several targets", async () => {
    const targets = [loc("/p/Circle.java", 0, 13), loc("/p/Square.java", 0, 13)];
    expect(candidateKey(candidate())).toBe("0:17:Shape");
    await openMarkerTargets(
      [
        {
          kind: "implemented",
          line: 0,
          col: 17,
          method: false,
          name: "Shape",
          targets,
          tooltip: "",
          chooserTitle: "Choose Implementation of Shape (2 found)",
        },
      ],
      { x: 1, y: 2 },
    );
    expect(nav.navigateTo).not.toHaveBeenCalled();
    expect(nav.openPopup).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "list",
        anchor: { x: 1, y: 2 },
        title: "Choose Implementation of Shape (2 found)",
        targetKind: "implementation",
      }),
    );
    expect(nav.openPopup.mock.calls[0]![0].items).toHaveLength(2);
  });

  it("does nothing once a later gesture outdated the click", async () => {
    const marker: LineMarker = {
      kind: "implemented",
      line: 0,
      col: 17,
      method: false,
      name: "Shape",
      targets: [loc("/p/Circle.java", 0, 13)],
      tooltip: "",
      chooserTitle: "",
    };
    await openMarkerTargets([marker], { x: 1, y: 2 }, null, () => false);
    await openMarkerTargets([marker, { ...marker, name: "Other" }], { x: 1, y: 2 }, null, () => false);
    expect(nav.navigateTo).not.toHaveBeenCalled();
    expect(nav.openPopup).not.toHaveBeenCalled();
  });
});

describe("inheritance gutter", () => {
  it("debounces visible library methods and cancels pending requests on scroll and close", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    type Request = { request: number; positions: Pos[] };
    const requests: (Request & { resolve: (locations: Location[][]) => void })[] = [];
    const cancel = vi.fn();
    setInvokeRoute(async (command, args) => {
      if (command === "doc_outline") return SHAPE_OUTLINE;
      if (command === "lsp_library_source_origin") {
        return { archive: "/cache/library-sources.jar", entry: "Shape.java", decompiled: false };
      }
      if (command === "lsp_document_servers") return [1];
      if (command === "lsp_servers") return [{ id: 1, name: "java-analyzer" }];
      if (command === "lsp_type_hierarchy") return [];
      if (command === "lsp_implementations") {
        return new Promise<Location[][]>((resolve) => requests.push({ ...(args as Request), resolve }));
      }
      if (command === "cancel_request") cancel((args as { id: number }).id);
      return null;
    });
    const ctx = {
      doc: 32,
      path: "/cache/java-analyzer/sources/src/1234567890abcdef/Shape.java",
      language: "java",
      uiMode: null,
      readOnly: true,
    };
    const off = setLibraryRoots("indexed-java-library", ["/cache/java-analyzer/sources"]);
    const view = new EditorView({
      doc: Text.of(SHAPE),
      extensions: [lspDoc.of(ctx), iconAreaExtension, implementationGutter(ctx)],
      parent: document.body,
    });
    let top = 20;
    Object.defineProperty(view.scrollDOM, "clientHeight", { value: 20 });
    vi.spyOn(view, "documentTop", "get").mockImplementation(() => -top);
    vi.spyOn(view, "lineBlockAtHeight").mockImplementation((height) =>
      view.lineBlockAt(view.state.doc.line(Math.floor(height / 20) + 1).from),
    );
    try {
      await vi.advanceTimersByTimeAsync(400);
      expect(requests).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(requests.map((r) => r.positions)).toEqual([
        [
          { line: 0, col: 17 },
          { line: 1, col: 11 },
        ],
      ]);

      top = 40;
      fireEvent.scroll(view.scrollDOM);
      expect(cancel).toHaveBeenCalledWith(requests[0]!.request);
      requests[0]!.resolve([[loc("/p/Circle.java", 0)], [loc("/p/Circle.java", 2)]]);
      await vi.advanceTimersByTimeAsync(400);
      expect(requests).toHaveLength(1);
      expect(view.dom.querySelector(".cm-openidea-lineMarker-implemented")).toBeNull();
      await vi.advanceTimersByTimeAsync(200);
      expect(requests.map((r) => r.positions)).toEqual([
        [
          { line: 0, col: 17 },
          { line: 1, col: 11 },
        ],
        [
          { line: 0, col: 17 },
          { line: 2, col: 19 },
        ],
      ]);
    } finally {
      view.destroy();
      off();
      setInvokeRoute(null);
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
    expect(cancel).toHaveBeenCalledWith(requests[1]!.request);
    requests[1]!.resolve([[], []]);
  });

  it.each([
    { type: "interface", source: SHAPE, outline: SHAPE_OUTLINE },
    { type: "abstract class", source: BASE, outline: BASE_OUTLINE },
  ])(
    "refreshes implementation and override markers when a Java project update finishes ($type)",
    async ({ source, outline }) => {
      vi.useFakeTimers();
      let indexed = false;
      const target = "/p/service/target/generated-sources/example/ServiceImpl.java";
      const queries = vi.fn<MarkerDeps["implementations"]>(async (positions) =>
        positions.map(({ line }) => (indexed ? [loc(target, line + 2)] : [])),
      );
      setInvokeRoute(async (command, args) => {
        if (command === "doc_outline") return outline;
        if (command === "lsp_type_hierarchy") {
          throw { kind: "unavailable", message: "no type hierarchy", data: null };
        }
        if (command === "lsp_implementations") return queries((args as { positions: Pos[] }).positions);
        return null;
      });
      const ctx = { doc: 12, path: `/p/api/${outline[0]!.name}.java`, language: "java", uiMode: null, readOnly: false };
      const view = new EditorView({
        doc: Text.of(source),
        extensions: [lspDoc.of(ctx), iconAreaExtension, implementationGutter(ctx)],
        parent: document.body,
      });
      const kinds = () =>
        [...view.dom.querySelectorAll<HTMLElement>('[class*="cm-openidea-lineMarker-"]')].map((el) => el.dataset.kind);
      const emit = (event: IdeEvent) => {
        for (const listener of ideListeners.get(event.type) ?? []) listener(event);
      };
      try {
        await vi.advanceTimersByTimeAsync(500);
        expect(queries).toHaveBeenCalledTimes(1);
        expect(kinds()).toEqual([]);

        indexed = true;
        emit({ type: "lspRefresh", server: 1, kind: "semanticTokens" });
        await vi.advanceTimersByTimeAsync(500);
        expect(queries).toHaveBeenCalledTimes(1);

        emit({ type: "lspRefresh", server: 1, kind: "inheritance" });
        await vi.advanceTimersByTimeAsync(500);
        expect(queries).toHaveBeenCalledTimes(2);
        expect(kinds()).toEqual(["implemented", "implemented", "overridden"]);
      } finally {
        view.destroy();
        setInvokeRoute(null);
        vi.useRealTimers();
      }
    },
  );

  it("cancels the type hierarchy requests of a pass that an edit made stale", async () => {
    vi.useFakeTimers();
    const asked: number[] = [];
    const cancelled: number[] = [];
    setInvokeRoute(async (command, args) => {
      if (command === "doc_outline") return SHAPE_OUTLINE;
      // The subtypes search of a large interface: still running when the user types.
      if (command === "lsp_type_hierarchy") {
        asked.push((args as { request: number }).request);
        return new Promise(() => {});
      }
      if (command === "cancel_request") cancelled.push((args as { id: number }).id);
      return null;
    });
    const ctx = { doc: 13, path: SHAPE_PATH, language: "java", uiMode: null, readOnly: false };
    const view = new EditorView({
      doc: Text.of(SHAPE),
      extensions: [lspDoc.of(ctx), iconAreaExtension, implementationGutter(ctx)],
      parent: document.body,
    });
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(asked).toHaveLength(1);
      view.dispatch({ changes: { from: 0, insert: "// edited\n" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(cancelled).toContain(asked[0]);
    } finally {
      view.destroy();
      setInvokeRoute(null);
      vi.useRealTimers();
    }
  });

  describe("Rust passes on an edited document", () => {
    const RUST_SRC = ["trait Shape {}", "impl Shape for Circle {}"];
    const rustImplOutline = (): OutlineItem[] => [
      {
        ...item("impl Shape for Circle", "variable", 1, 1, [], 16),
        implements: { start: { line: 1, col: 5 }, end: { line: 1, col: 10 } },
        self_type: { start: { line: 1, col: 15 }, end: { line: 1, col: 21 } },
      },
    ];
    const ctx = { doc: 21, path: "/p/stale.rs", language: "rust", uiMode: null, readOnly: false };
    const mount = () =>
      new EditorView({
        doc: Text.of(RUST_SRC),
        extensions: [lspDoc.of(ctx), iconAreaExtension, implementationGutter(ctx)],
        parent: document.body,
      });

    it("does not send the first outline request of a pass that an edit made stale", async () => {
      vi.useFakeTimers();
      const calls: string[] = [];
      setInvokeRoute(async (command, args) => {
        calls.push(command);
        if (command === "doc_outline") return [];
        return (args as { positions?: Pos[] }).positions?.map(() => []) ?? null;
      });
      let release!: () => void;
      const synced = new Promise<void>((resolve) => (release = resolve));
      const off = registerPendingEdits(() => synced);
      const view = mount();
      try {
        await vi.advanceTimersByTimeAsync(500);
        view.dispatch({ changes: { from: 0, insert: "// edited\n" } });
        release();
        await vi.advanceTimersByTimeAsync(500);
        expect(calls.filter((x) => x === "doc_outline")).toHaveLength(1);
      } finally {
        off();
        view.destroy();
        setInvokeRoute(null);
        vi.useRealTimers();
      }
    });

    it("clears the ↑ marker of a line that an edit made a non-impl", async () => {
      vi.useFakeTimers();
      let edited = false;
      setInvokeRoute(async (command, args) => {
        if (command === "doc_outline") return edited ? [] : rustImplOutline();
        if (command === "lsp_gotos")
          return (args as { positions: Pos[] }).positions.map(() => [loc("/p/stale.rs", 0, 6)]);
        if (command === "lsp_implementations") return (args as { positions: Pos[] }).positions.map(() => []);
        return null;
      });
      const view = mount();
      const kinds = () =>
        [...view.dom.querySelectorAll<HTMLElement>('[class*="cm-openidea-lineMarker-"]')].map((el) => el.dataset.kind);
      try {
        await vi.advanceTimersByTimeAsync(500);
        expect(kinds()).toEqual(["implementing"]);
        edited = true;
        view.dispatch({ changes: { from: RUST_SRC[0]!.length + 1, to: RUST_SRC[0]!.length + 5, insert: "fn f" } });
        await vi.advanceTimersByTimeAsync(500);
        expect(kinds()).toEqual([]);
      } finally {
        view.destroy();
        setInvokeRoute(null);
        vi.useRealTimers();
      }
    });
  });

  it.each([
    { kind: "overriding", language: "java", declaration: "@SuperBuilder" },
    { kind: "overridden", language: "java", declaration: "@Data" },
    { kind: "implementing", language: "go", declaration: "type Square struct{}" },
    { kind: "implemented", language: "rust", declaration: "trait Shape { fn area(); fn label(); }" },
  ] as const)("merges $language $kind markers by line and kind", async ({ kind, language, declaration }) => {
    vi.useFakeTimers();
    nav.navigateTo.mockClear();
    nav.openPopup.mockClear();
    const ctx = { doc: 1, path: `/p/gutter-${kind}`, language, uiMode: null, readOnly: false };
    const doc = Text.of([declaration, "another declaration"]);
    const markers = markersOf(ctx.path, doc);
    const otherKind = kind === "overridden" ? "overriding" : "overridden";
    const inputs = [
      { kind, name: "build", line: 0 },
      { kind: otherKind, name: "other", line: 0 },
      { kind, name: "self", line: 0 },
      { kind, name: "build", line: 0 },
      { kind, name: "later", line: 1 },
    ] as const;
    const candidates = inputs.map(({ name, line }, i): MarkerCandidate => ({
      name,
      line,
      symbol: `${name}(${i})`,
      col: 0,
      method: true,
      abstract: false,
      inheritable: false,
      overriding: false,
      owner: null,
    }));
    markers.outline = { items: [], candidates };
    inputs.forEach((input, i) => {
      const marker: LineMarker = {
        ...input,
        col: 0,
        method: true,
        targets: [
          loc(
            language === "java" && input.kind === kind && input.line === 0 ? "/p/BaseOrder.java" : `/p/${input.name}`,
            2,
          ),
        ],
        tooltip: `Target for ${input.name}`,
        chooserTitle: input.name,
      };
      const group = marker.kind === "implemented" || marker.kind === "overridden" ? "inheritors" : "supers";
      markers.cache.entries.set(candidateKey(candidates[i]!), { [group]: marker });
    });
    const view = new EditorView({
      doc,
      extensions: [lspDoc.of(ctx), iconAreaExtension, implementationGutter(ctx)],
      parent: document.body,
    });
    try {
      await vi.advanceTimersByTimeAsync(500);
      const icons = [...view.dom.querySelectorAll<HTMLElement>(`.cm-openidea-lineMarker-${kind}`)];
      expect(icons).toHaveLength(2);
      expect(icons[0]!.title).toContain("Target for build");
      expect(icons[0]!.title).toContain("Target for self");
      expect(icons[0]!.title).not.toContain("Target for later");
      expect(icons[0]!.parentElement!.querySelector(`.cm-openidea-lineMarker-${otherKind}`)).not.toBeNull();

      fireEvent.mouseDown(icons[0]!, { button: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(nav.navigateTo).not.toHaveBeenCalled();
      expect(nav.openPopup.mock.calls[0]![0].items.map((item: { label: string }) => item.label)).toEqual([
        "build",
        "self",
      ]);

      // CodeMirror finds the clicked line by the gutter row's screen position.
      const block = view.lineBlockAt(doc.line(2).from);
      vi.spyOn(icons[1]!.parentElement!, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, view.documentTop + block.top, 10, block.height),
      );
      fireEvent.mouseDown(icons[1]!, { button: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(nav.navigateTo).toHaveBeenCalledWith(loc("/p/later", 2));

      view.dispatch({ changes: { from: doc.line(1).to, to: doc.line(2).from, insert: " " } });
      const joined = view.dom.querySelectorAll<HTMLElement>(`.cm-openidea-lineMarker-${kind}`);
      expect(joined).toHaveLength(1);
      expect(joined[0]!.title).toContain("Target for later");
    } finally {
      view.destroy();
      vi.useRealTimers();
    }
  });
});

describe("overriders of a type's methods from its subtypes", () => {
  // Shapes and names as jdtls answers them (outline names carry the signature).
  const REPO = [
    "public interface Repo<T> {",
    "    void save(T item);",
    "    void save(T item, int times);",
    "    T find(String id);",
    "    default int count() { return 0; }",
    "    void flush();",
    "    void onlyAnon();",
    "}",
  ];
  const REPO_OUTLINE = [
    item(
      "Repo<T>",
      "interface",
      0,
      7,
      [
        item("save(T)", "method", 1, 1, [], 9),
        item("save(T, int)", "method", 2, 2, [], 9),
        item("find(String)", "method", 3, 3, [], 6),
        item("count()", "method", 4, 4, [], 16),
        item("flush()", "method", 5, 5, [], 9),
        item("onlyAnon()", "method", 6, 6, [], 9),
      ],
      17,
    ),
  ];
  const ORDER_REPO_OUTLINE = [
    item("OrderRepo", "class", 0, 7, [
      item("save(Order)", "method", 1, 1),
      item("save(Order, int)", "method", 2, 2),
      item("find(String)", "method", 3, 3),
      item("count()", "method", 4, 4),
      // An overload, not an override.
      item("save(String)", "method", 5, 5),
      item("onlyAnon()", "method", 6, 6),
    ]),
  ];
  const SUB_REPO_OUTLINE = [item("SubRepo", "class", 0, 3, [item("find(String)", "method", 1, 1)])];
  // jdtls lists anonymous classes as subtypes, nested under the field they initialize.
  const ANON_OUTLINE = [
    item("Anon", "class", 0, 9, [
      item("repo", "field", 2, 8, [
        item("new Repo() {...}", "class", 2, 8, [
          item("save(String)", "method", 3, 3),
          item("save(String, int)", "method", 4, 4),
          item("find(String)", "method", 5, 5),
          item("flush()", "method", 6, 6),
          item("onlyAnon()", "method", 7, 7),
        ]),
      ]),
    ]),
  ];
  const at = (name: string, path: string, line: number, col = 4): HierarchyItem => ({
    ...hier(name, "class", path),
    selectionRange: { start: { line, col }, end: { line, col: col + name.length } },
  });
  const orderRepo = at("OrderRepo", "/p/OrderRepo.java", 0);
  const subRepo = at("SubRepo", "/p/SubRepo.java", 0);
  const anon = at("new Repo() {...}", "/p/Anon.java", 2, 30);

  function repoServer(subtypes: Record<string, HierarchyItem[]>) {
    const calls = { implementations: [] as Pos[][], subtypes: 0 };
    const outlines: Record<string, OutlineItem[]> = {
      "/p/Repo.java": REPO_OUTLINE,
      "/p/OrderRepo.java": ORDER_REPO_OUTLINE,
      "/p/SubRepo.java": SUB_REPO_OUTLINE,
      "/p/Anon.java": ANON_OUTLINE,
    };
    const deps: MarkerDeps = {
      implementations: async (positions) => {
        calls.implementations.push(positions);
        return positions.map(() => [loc("/p/OrderRepo.java", 1)]);
      },
      supers: {
        supertypes: async () => [],
        subtypes: async (p) => {
          calls.subtypes++;
          return subtypes[p] ?? [];
        },
        outline: async (p) => outlines[p] ?? [],
      },
      readFiles: async (paths) => new Map(paths.map((p) => [p, null])),
    };
    return { calls, deps };
  }
  const targetsOf = (cache: ReturnType<typeof emptyCache>, candidates: MarkerCandidate[]) =>
    cachedMarkers(candidates, ALL, cache).map((m) => [
      m.line,
      m.targets.map((t) => `${t.path.slice(3)}:${t.range.start.line}`).sort(),
    ]);

  it("walks the subtypes once instead of asking for each method", async () => {
    const { deps, calls } = repoServer({
      "/p/Repo.java": [orderRepo, anon],
      "/p/OrderRepo.java": [subRepo],
    });
    const candidates = markerCandidates(REPO_OUTLINE, lines(REPO));
    const cache = emptyCache();
    await fillMarkers("/p/Repo.java", candidates, ALL, deps, cache);
    // Repo, OrderRepo, Anon and SubRepo: fewer requests than the six methods.
    expect(calls.subtypes).toBe(4);
    // Only the generic save(T) overloads need the server: save(Order) / save(String) may or may not override them.
    expect(calls.implementations).toEqual([
      [
        { line: 1, col: 9 },
        { line: 2, col: 9 },
      ],
    ]);
    expect(targetsOf(cache, candidates)).toEqual([
      [0, ["Anon.java:2", "OrderRepo.java:0", "SubRepo.java:0"]],
      [1, ["OrderRepo.java:1"]],
      [2, ["OrderRepo.java:1"]],
      [3, ["Anon.java:5", "OrderRepo.java:3", "SubRepo.java:1"]],
      [4, ["OrderRepo.java:4"]],
      [5, ["Anon.java:6"]],
      [6, ["Anon.java:7", "OrderRepo.java:6"]],
    ]);
  });

  it("needs one request for a type without subtypes", async () => {
    const { deps, calls } = repoServer({});
    const candidates = markerCandidates(REPO_OUTLINE, lines(REPO));
    const cache = emptyCache();
    await fillMarkers("/p/Repo.java", candidates, ALL, deps, cache);
    expect(calls.subtypes).toBe(1);
    expect(calls.implementations).toEqual([]);
    expect(cachedMarkers(candidates, ALL, cache)).toEqual([]);
  });

  it("asks for each method when the walk would cost more than it saves", async () => {
    const { deps, calls } = repoServer({ "/p/Repo.java": [orderRepo], "/p/OrderRepo.java": [subRepo] });
    // Two methods: walking Repo, OrderRepo and SubRepo would take more requests than asking twice.
    const candidates = markerCandidates(REPO_OUTLINE, lines(REPO)).filter((c) => !c.method || c.line >= 5);
    await fillMarkers("/p/Repo.java", candidates, ALL, deps, emptyCache());
    expect(calls.subtypes).toBe(1);
    expect(calls.implementations).toEqual([
      [
        { line: 0, col: 17 },
        { line: 5, col: 9 },
        { line: 6, col: 9 },
      ],
    ]);
  });
});

describe("python inheritance fallback", () => {
  // a.py: `class A` (line 0) with `m` (line 1), then `class B(A)` (line 3) with `m` (line 4).
  const outline = [
    item("A", "class", 0, 2, [item("m", "method", 1, 1)], 6),
    item("B", "class", 3, 5, [item("m", "method", 4, 4)], 6),
  ];
  const graph: ClassInheritance[] = [
    { path: "/p/a.py", line: 0, col: 6, name: "A", bases: [] },
    { path: "/p/a.py", line: 3, col: 6, name: "B", bases: ["A"] },
  ];

  it("marks the subclass and the overridden method with no type hierarchy", async () => {
    const { deps, calls } = pythonServer(graph, { "/p/a.py": outline });
    const candidates = markerCandidates(outline, () => "");
    const cache = emptyCache();
    await fillMarkers("/p/a.py", candidates, ALL, deps(), cache);
    const markers = cachedMarkers(candidates, ALL, cache).map((m) => [m.line, m.kind, m.targets.map((t) => t.path)]);
    expect(markers).toEqual([
      // The class B subclasses A...
      [0, "overridden", ["/p/a.py"]],
      // ...and its `m` overrides A's `m`.
      [1, "overridden", ["/p/a.py"]],
      [4, "overriding", ["/p/a.py"]],
    ]);
    // The pass gets the shared index once for all candidates.
    expect(calls.inheritance).toBe(1);
  });

  it("keeps the graph's overriding marker when the server cancels the supertypes walk", async () => {
    const { deps } = pythonServer(graph, { "/p/a.py": outline });
    const d = deps();
    d.supers.supertypes = async () => {
      throw new IpcError({ kind: "cancelled", message: "content modified" });
    };
    const candidates = markerCandidates(outline, () => "");
    const cache = emptyCache();
    await fillMarkers("/p/a.py", candidates, ALL, d, cache);
    expect(cachedMarkers(candidates, ALL, cache).find((m) => m.line === 4)?.kind).toBe("overriding");
  });

  it("caches nothing for a supertypes walk its stale pass cancelled, and asks it again", async () => {
    const { deps } = pythonServer(graph, { "/p/a.py": outline });
    const stale = deps();
    stale.supers.supertypes = async () => {
      throw new IpcError({ kind: "cancelled", message: "cancelled" });
    };
    stale.wanted = () => false;
    const candidates = markerCandidates(outline, () => "");
    const cache = emptyCache();
    await fillMarkers("/p/a.py", candidates, ALL, stale, cache);
    // A graph-only marker here would keep the server's other targets out for good.
    expect(cachedMarkers(candidates, ALL, cache).find((m) => m.line === 4)).toBeUndefined();
    await fillMarkers("/p/a.py", candidates, ALL, deps(), cache);
    expect(cachedMarkers(candidates, ALL, cache).find((m) => m.line === 4)?.kind).toBe("overriding");
  });

  it("survives an unavailable implementation provider (the fallback keeps its candidates)", async () => {
    const { deps, calls } = pythonServer(graph, { "/p/a.py": outline });
    const candidates = markerCandidates(outline, () => "");
    const cache = emptyCache();
    await fillMarkers("/p/a.py", candidates, ALL, deps(), cache);
    // The server said "unavailable", but the graph still answered ↓ and ↑.
    expect(calls.implementations).toBeGreaterThan(0);
    expect(cache.unsupported.size).toBe(0);
  });

  it("adds the graph's cross-project subclasses to a non-empty server answer", async () => {
    // The server (single root) answers the local subclass only; the attached-project
    // subclass is known to the IDE's graph and must join the list.
    const outline = [item("A", "class", 0, 2, [], 6), item("B", "class", 3, 5, [], 6)];
    const graph: ClassInheritance[] = [
      { path: "/p/a.py", line: 0, col: 6, name: "A", bases: [] },
      { path: "/p/a.py", line: 3, col: 6, name: "B", bases: ["A"] },
      { path: "/p/attached/a.py", line: 0, col: 6, name: "C", bases: ["A"] },
    ];
    const { deps } = server({ "/p/a.py:0": [loc("/p/a.py", 3)] }, {}, {}, graph);
    const candidates = markerCandidates(outline, () => "");
    const cache = emptyCache();
    await fillMarkers("/p/a.py", candidates, ALL, deps("/p/a.py"), cache);
    const targets = cachedMarkers(candidates, ALL, cache)
      .filter((m) => m.line === 0)
      .flatMap((m) => m.targets.map((t) => t.path));
    expect(targets).toEqual(["/p/a.py", "/p/attached/a.py"]);
  });

  it("ignores a bare base name that many classes in the project share", async () => {
    // `Config` is declared in hundreds of modules: no edge, so no marker.
    const outline = [item("Child", "class", 0, 2, [], 6)];
    const graph: ClassInheritance[] = [
      { path: "/p/a.py", line: 0, col: 6, name: "Config", bases: [] },
      { path: "/p/b.py", line: 0, col: 6, name: "Config", bases: [] },
      { path: "/p/c.py", line: 0, col: 6, name: "Child", bases: ["Config"] },
    ];
    const { deps } = pythonServer(graph, { "/p/c.py": outline });
    const candidates = markerCandidates(outline, () => "");
    const cache = emptyCache();
    await fillMarkers("/p/c.py", candidates, ALL, deps(), cache);
    expect(cachedMarkers(candidates, ALL, cache)).toEqual([]);
  });

  it("trusts a shared base name when the subclass's own file declares it", async () => {
    const outline = [item("Config", "class", 0, 1, [], 6), item("Child", "class", 3, 5, [], 6)];
    const graph: ClassInheritance[] = [
      { path: "/p/c.py", line: 0, col: 6, name: "Config", bases: [] },
      { path: "/p/other.py", line: 0, col: 6, name: "Config", bases: [] },
      { path: "/p/c.py", line: 3, col: 6, name: "Child", bases: ["Config"] },
    ];
    const { deps } = pythonServer(graph, { "/p/c.py": outline });
    const candidates = markerCandidates(outline, () => "");
    const cache = emptyCache();
    await fillMarkers("/p/c.py", candidates, ALL, deps(), cache);
    expect(cachedMarkers(candidates, ALL, cache).map((m) => [m.line, m.kind])).toEqual([[0, "overridden"]]);
  });

  it("walks up from the class itself, not every class of its name", async () => {
    // a.py: `class BaseA` with `foo`, `class Child(BaseA)` with `foo`; b.py the same with BaseB.
    const outline = (base: string) => [
      item(base, "class", 0, 2, [item("foo", "method", 1, 1)], 6),
      item("Child", "class", 3, 5, [item("foo", "method", 4, 4)], 6),
    ];
    const graph: ClassInheritance[] = [
      { path: "/p/a.py", line: 0, col: 6, name: "BaseA", bases: [] },
      { path: "/p/a.py", line: 3, col: 6, name: "Child", bases: ["BaseA"] },
      { path: "/p/b.py", line: 0, col: 6, name: "BaseB", bases: [] },
      { path: "/p/b.py", line: 3, col: 6, name: "Child", bases: ["BaseB"] },
    ];
    const { deps } = pythonServer(graph, { "/p/a.py": outline("BaseA"), "/p/b.py": outline("BaseB") });
    const candidates = markerCandidates(outline("BaseA"), () => "");
    const cache = emptyCache();
    await fillMarkers("/p/a.py", candidates, ALL, deps(), cache);
    const up = cachedMarkers(candidates, ALL, cache).find((m) => m.line === 4 && m.kind === "overriding");
    expect(up?.targets.map((t) => [t.path, t.range.start.line])).toEqual([["/p/a.py", 1]]);
  });

  it("resolves an ambiguous base name through the subclass file's imports", async () => {
    // Two modules declare `Config`; `from pkg.b import Config` picks one of them, so
    // only b.py's Config is marked as subclassed.
    const child = [item("Child", "class", 3, 4, [], 6)];
    const parentOutline = [item("Config", "class", 0, 1, [], 6)];
    const graph: ClassInheritance[] = [
      { path: "/p/a.py", line: 0, col: 6, name: "Config", bases: [] },
      { path: "/p/b.py", line: 0, col: 6, name: "Config", bases: [] },
      { path: "/p/c.py", line: 3, col: 6, name: "Child", bases: ["Config"] },
    ];
    const files = { "/p/c.py": ["from pkg.b import Config", "", "", "class Child(Config):"] };
    const modules = { "pkg.b@/p/c.py": "/p/b.py" };
    const { deps, calls } = pythonServer(graph, { "/p/c.py": child, "/p/b.py": parentOutline }, files, modules);
    const candidates = markerCandidates(parentOutline, () => "");
    const cache = emptyCache();
    await fillMarkers("/p/b.py", candidates, ALL, deps(), cache);
    expect(calls.modules).toEqual(["pkg.b@/p/c.py"]);
    expect(cachedMarkers(candidates, ALL, cache).map((m) => [m.line, m.kind, m.targets.map((t) => t.path)])).toEqual([
      [0, "overridden", ["/p/c.py"]],
    ]);
  });

  it("resolves a base through an aliased import", async () => {
    // c.py: `class Child(Cfg)` (line 3) with `m` (line 4); b.py's Config declares `m` too.
    const outline = [item("Child", "class", 3, 5, [item("m", "method", 4, 4)], 6)];
    const graph: ClassInheritance[] = [
      { path: "/p/a.py", line: 0, col: 6, name: "Config", bases: [] },
      { path: "/p/b.py", line: 0, col: 6, name: "Config", bases: [] },
      { path: "/p/c.py", line: 3, col: 6, name: "Child", bases: ["Cfg"] },
    ];
    const files = {
      "/p/c.py": ["from pkg.b import Config as Cfg", "", "", "class Child(Cfg):", "    def m(self): ..."],
    };
    const outlines = {
      "/p/c.py": outline,
      "/p/a.py": [item("Config", "class", 0, 2, [item("m", "method", 1, 1)], 6)],
      "/p/b.py": [item("Config", "class", 0, 2, [item("m", "method", 1, 1)], 6)],
    };
    const { deps } = pythonServer(graph, outlines, files, { "pkg.b@/p/c.py": "/p/b.py" });
    const candidates = markerCandidates(outline, () => "");
    const cache = emptyCache();
    await fillMarkers("/p/c.py", candidates, ALL, deps(), cache);
    expect(cachedMarkers(candidates, ALL, cache).map((m) => [m.line, m.kind, m.targets.map((t) => t.path)])).toEqual([
      [4, "overriding", ["/p/b.py"]],
    ]);
  });

  it("keeps unrelated inheritance out of repeated marker passes for an edited Python file", async () => {
    const path = "/p/focus.py";
    const outline = [item("Focus", "class", 0, 1, [], 6)];
    const unrelatedBases = vi.fn(() => ["Shared"]);
    const graph: ClassInheritance[] = [
      { path, line: 0, col: 6, name: "Focus", bases: [] },
      { path: "/attached/child.py", line: 0, col: 6, name: "Child", bases: ["Focus"] },
      ...Array.from({ length: 512 }, (_, i) => ({
        path: `/p/packages/package_${i}/model.py`,
        line: 0,
        col: 6,
        name: "Model",
        get bases() {
          return unrelatedBases();
        },
      })),
    ];
    const { deps } = pythonServer(graph, { [path]: outline });
    const candidates = markerCandidates(outline, () => "");
    const edit = async () => {
      const cache = emptyCache();
      await fillMarkers(path, candidates, ALL, deps(), cache);
      return cachedMarkers(candidates, ALL, cache).flatMap((m) => m.targets.map((t) => t.path));
    };
    expect(await edit()).toEqual(["/attached/child.py"]);
    unrelatedBases.mockClear();
    expect(await edit()).toEqual(["/attached/child.py"]);
    expect(unrelatedBases).not.toHaveBeenCalled();
  });

  it("reads no other file's imports for a shared base this file does not declare", async () => {
    const outline = [item("Other", "class", 0, 1, [], 6)];
    const graph: ClassInheritance[] = [
      { path: "/p/a.py", line: 0, col: 6, name: "Config", bases: [] },
      { path: "/p/b.py", line: 0, col: 6, name: "Config", bases: [] },
      { path: "/p/c.py", line: 3, col: 6, name: "Child", bases: ["Config", "BaseModel"] },
      { path: "/p/d.py", line: 0, col: 6, name: "Other", bases: [] },
    ];
    const files = { "/p/c.py": ["from pkg.b import Config", "", "", "class Child(Config, BaseModel):"] };
    const { deps, calls } = pythonServer(graph, { "/p/d.py": outline }, files, { "pkg.b@/p/c.py": "/p/b.py" });
    const cache = emptyCache();
    await fillMarkers(
      "/p/d.py",
      markerCandidates(outline, () => ""),
      ALL,
      deps(),
      cache,
    );
    expect(calls.modules).toEqual([]);
  });

  it("keeps ignoring a shared base name when no import names it", async () => {
    const outline = [item("Child", "class", 0, 2, [], 6)];
    const graph: ClassInheritance[] = [
      { path: "/p/a.py", line: 0, col: 6, name: "Config", bases: [] },
      { path: "/p/b.py", line: 0, col: 6, name: "Config", bases: [] },
      { path: "/p/c.py", line: 0, col: 6, name: "Child", bases: ["Config"] },
    ];
    // No import of `Config`: the name stays ambiguous and no edge is invented.
    const files = { "/p/c.py": ["import os", "", "class Child(Config):"] };
    const { deps } = pythonServer(graph, { "/p/c.py": outline }, files);
    const cache = emptyCache();
    await fillMarkers(
      "/p/c.py",
      markerCandidates(outline, () => ""),
      ALL,
      deps(),
      cache,
    );
    expect(
      cachedMarkers(
        markerCandidates(outline, () => ""),
        ALL,
        cache,
      ),
    ).toEqual([]);
  });

  it("reads plain, aliased and parenthesized imports", () => {
    const bindings = importBindings([
      "from pkg.mod import A, B as Bee",
      "from pkg import (",
      "    C,",
      "    D as Dee,",
      ")",
      "import x.y as xy",
      "if TYPE_CHECKING:",
    ]);
    expect(Object.fromEntries(bindings)).toEqual({
      A: { module: "pkg.mod", name: "A" },
      Bee: { module: "pkg.mod", name: "B" },
      C: { module: "pkg", name: "C" },
      Dee: { module: "pkg", name: "D" },
    });
  });

  it("keeps the existing server path when no inheritance graph is injected", async () => {
    const { deps } = server({}, {});
    const candidates = markerCandidates([item("Foo", "class", 0, 2, [item("m", "method", 1, 1)], 6)], () => "");
    const cache = emptyCache();
    await fillMarkers("/p/a.py", candidates, ALL, deps("/p/a.py"), cache);
    expect(cachedMarkers(candidates, ALL, cache)).toEqual([]);
  });
});

// lib.rs of a crate, as rust-analyzer outlines it: impl blocks are object symbols named after
// their header, their methods sit inside them, and functions without `self` are plain functions.
const RS_PATH = "/p/src/lib.rs";
const RS = [
  "pub trait Shape {",
  "    fn area(&self) -> f64;",
  "    fn name(&self) -> String {",
  '        "shape".into()',
  "    }",
  "    fn unit() -> Self where Self: Sized;",
  "}",
  "pub struct Circle(f64);",
  "impl Shape for Circle {",
  "    fn area(&self) -> f64 { 3.0 }",
  '    fn name(&self) -> String { "circle".into() }',
  "    fn unit() -> Self { Circle(1.0) }",
  "}",
  "impl Circle {",
  "    fn radius(&self) -> f64 { self.0 }",
  "}",
  "impl<T: std::fmt::Debug> Shape for Vec<T>",
  "where",
  "    T: Clone,",
  "{",
  "    fn area(&self) -> f64 { 0.0 }",
  "}",
  "impl fmt::Display for Circle {",
  "    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { Ok(()) }",
  "}",
];
const RS_FMT_PATH = "/rustlib/core/src/fmt/mod.rs";
const RS_FMT = ["pub trait Display {", "    fn fmt(&self, f: &mut Formatter<'_>) -> Result;", "}"];

/** A symbol whose range ends at the end of `endLine`, like rust-analyzer's `fn` items. */
function rs(name: string, kind: SymbolKind, line: number, col: number, endLine = line, children: OutlineItem[] = []) {
  const o = item(name, kind, line, endLine, children, col);
  o.range.end = { line: endLine, col: RS[endLine]!.length };
  return o;
}
/** A trait impl as the backend reports it: the language server's item plus the syntax tree's `implements`. */
function rsImpl(o: OutlineItem, traitLine: number, traitCol: number, trait: string, type: string): OutlineItem {
  const typeCol = RS[traitLine]!.indexOf(type, traitCol + trait.length);
  return {
    ...o,
    implements: { start: { line: traitLine, col: traitCol }, end: { line: traitLine, col: traitCol + trait.length } },
    self_type: { start: { line: traitLine, col: typeCol }, end: { line: traitLine, col: typeCol + type.length } },
  };
}
const RS_FMT_OUTLINE = (() => {
  const fmt = item("fmt", "method", 1, 1, [], 7);
  fmt.range.end = { line: 1, col: RS_FMT[1]!.length };
  return [item("Display", "interface", 0, 2, [fmt], 10)];
})();
const RS_OUTLINE = [
  rs("Shape", "interface", 0, 10, 6, [
    rs("area", "method", 1, 7),
    rs("name", "method", 2, 7, 4),
    rs("unit", "function", 5, 7),
  ]),
  rs("Circle", "struct", 7, 11),
  rsImpl(
    rs("impl Shape for Circle", "variable", 8, 16, 12, [
      rs("area", "method", 9, 7),
      rs("name", "method", 10, 7),
      rs("unit", "function", 11, 7),
    ]),
    8,
    5,
    "Shape",
    "Circle",
  ),
  rs("impl Circle", "variable", 13, 5, 15, [rs("radius", "method", 14, 7)]),
  rsImpl(rs("impl Shape for Vec<T>", "variable", 16, 37, 21, [rs("area", "method", 20, 7)]), 16, 25, "Shape", "Vec"),
  rsImpl(
    rs("impl fmt::Display for Circle", "variable", 22, 24, 24, [rs("fmt", "method", 23, 7)]),
    22,
    10,
    "Display",
    "Circle",
  ),
];

describe("Rust: trait and impl markers", () => {
  const candidates = () => markerCandidates(RS_OUTLINE, lines(RS), { rustTraits: true });

  it("marks a trait and its methods; only `impl Trait for Type` blocks and their methods look up", () => {
    expect(
      candidates().map((c) => [c.line, c.name, c.method, c.abstract, c.inheritable, c.overriding, c.superGoto?.kind]),
    ).toEqual([
      [0, "Shape", false, true, true, false, undefined],
      [1, "area", true, true, true, false, undefined],
      [2, "name", true, false, true, false, undefined],
      [5, "unit", true, true, true, false, undefined],
      [8, "Circle", false, false, false, false, "definition"],
      [9, "area", true, false, false, false, "declaration"],
      [10, "name", true, false, false, false, "declaration"],
      [11, "unit", true, false, false, false, "declaration"],
      [16, "Vec", false, false, false, false, "definition"],
      [20, "area", true, false, false, false, "declaration"],
      [22, "Circle", false, false, false, false, "definition"],
      [23, "fmt", true, false, false, false, "declaration"],
    ]);
  });

  it("asks the trait where the header names it, and each method where it is declared", () => {
    const c = candidates();
    expect(c.find((x) => x.line === 8)!.superGoto).toEqual({ kind: "definition", line: 8, col: 5 });
    expect(c.find((x) => x.line === 16)!.superGoto).toEqual({ kind: "definition", line: 16, col: 25 });
    // `fmt::Display`: the last path segment, not the module.
    expect(c.find((x) => x.line === 22)!.superGoto).toEqual({ kind: "definition", line: 22, col: 10 });
    expect(c.find((x) => x.line === 10)!.superGoto).toEqual({ kind: "declaration", line: 10, col: 7 });
  });

  it("changes nothing for other languages", () => {
    expect(markerCandidates(RS_OUTLINE, lines(RS)).some((c) => c.superGoto)).toBe(false);
  });

  it("tells a required trait method from one with a default body by the trait file's outline", () => {
    const at = (line: number, col: number) => loc(RS_PATH, line, col);
    expect(rustRequired(RS_OUTLINE, at(1, 7), RS)).toBe(true);
    expect(rustRequired(RS_OUTLINE, at(2, 7), RS)).toBe(false);
    expect(rustRequired(RS_OUTLINE, at(5, 7), RS)).toBe(true);
    // Unknown counts as required.
    expect(rustRequired(null, at(2, 7), RS)).toBe(true);
    expect(rustRequired(RS_OUTLINE, at(3, 9), RS)).toBe(true);
    expect(rustRequired(RS_OUTLINE, at(2, 7), null)).toBe(true);
  });

  it("names the type an impl method sits in from the file's outline, not its trait", () => {
    expect(rustSelfType(RS_OUTLINE, loc(RS_PATH, 9, 7), RS)).toBe("Circle");
    expect(rustSelfType(RS_OUTLINE, loc(RS_PATH, 20, 7), RS)).toBe("Vec");
    expect(rustSelfType(RS_OUTLINE, loc(RS_PATH, 1, 7), RS)).toBeUndefined();
    expect(rustSelfType(null, loc(RS_PATH, 9, 7), RS)).toBeUndefined();
  });

  /** rust-analyzer: implementations of a trait and its items; definition / declaration for ↑. */
  function analyzer() {
    const calls = { implementations: [] as Pos[][], gotos: [] as string[], supertypes: 0 };
    let inFlight = 0;
    const impls: Record<number, Location[]> = {
      0: [loc(RS_PATH, 8, 16), loc(RS_PATH, 16, 37)],
      1: [loc(RS_PATH, 9, 7), loc(RS_PATH, 20, 7)],
      2: [loc(RS_PATH, 10, 7)],
      5: [loc(RS_PATH, 11, 7)],
    };
    const definition: Record<number, Location> = {
      8: loc(RS_PATH, 0, 10),
      16: loc(RS_PATH, 0, 10),
      22: loc(RS_FMT_PATH, 0, 10),
    };
    const declaration: Record<number, Location> = {
      9: loc(RS_PATH, 1, 7),
      10: loc(RS_PATH, 2, 7),
      11: loc(RS_PATH, 5, 7),
      20: loc(RS_PATH, 1, 7),
      // A method of a trait that is not implemented: the server answers the method itself.
      14: loc(RS_PATH, 14, 7),
      23: loc(RS_FMT_PATH, 1, 7),
    };
    const deps: MarkerDeps = {
      implementations: async (positions) => {
        calls.implementations.push(positions);
        return positions.map((p) => impls[p.line] ?? []);
      },
      gotos: async (kind, positions) => {
        // The pass shares one request id: the backend cancels a request when the same id begins again.
        if (inFlight++) throw new IpcError({ kind: "cancelled", message: "request id reused" });
        await Promise.resolve();
        inFlight--;
        calls.gotos.push(`${kind}:${positions.map((p) => p.line).join(",")}`);
        const answers = kind === "definition" ? definition : declaration;
        return positions.map((p) => (answers[p.line] ? [answers[p.line]!] : []));
      },
      supers: {
        supertypes: async () => {
          calls.supertypes++;
          throw new IpcError({ kind: "unavailable", message: "no type hierarchy" });
        },
        outline: async (path) => (path === RS_FMT_PATH ? RS_FMT_OUTLINE : RS_OUTLINE),
      },
      readFiles: async (paths) =>
        new Map(paths.map((p) => [p, p === RS_PATH ? RS : p === RS_FMT_PATH ? RS_FMT : null])),
    };
    return { calls, deps };
  }

  it("shows ↓ on the trait and ↑ on its impls, without asking a type hierarchy", async () => {
    const { calls, deps } = analyzer();
    const c = candidates();
    const cache = emptyCache();
    await fillMarkers(RS_PATH, c, ALL, deps, cache);
    expect(cachedMarkers(c, ALL, cache).map((m) => [m.line, m.kind, m.tooltip])).toEqual([
      [0, "implemented", "Is implemented by Circle, Vec"],
      [1, "implemented", "Is implemented in Circle, Vec"],
      [2, "overridden", "Is overridden in Circle"],
      [5, "implemented", "Is implemented in Circle"],
      [8, "implementing", "Implements Shape"],
      [9, "implementing", "Implements method in Shape"],
      [10, "overriding", "Overrides method in Shape"],
      [11, "implementing", "Implements method in Shape"],
      [16, "implementing", "Implements Shape"],
      [20, "implementing", "Implements method in Shape"],
      [22, "implementing", "Implements Display"],
      [23, "implementing", "Implements method in Display"],
    ]);
    // One batch per request kind; the inherent impl and its method cost nothing.
    expect(calls.implementations).toEqual([
      [
        { line: 0, col: 10 },
        { line: 1, col: 7 },
        { line: 2, col: 7 },
        { line: 5, col: 7 },
      ],
    ]);
    expect(calls.gotos.sort()).toEqual(["declaration:9,10,11,20,23", "definition:8,16,22"]);
    expect(calls.supertypes).toBe(0);
  });

  it("asks once per document version", async () => {
    const { calls, deps } = analyzer();
    const c = candidates();
    const cache = emptyCache();
    await fillMarkers(RS_PATH, c, ALL, deps, cache);
    await fillMarkers(RS_PATH, c, ALL, deps, cache);
    expect(calls.implementations).toHaveLength(1);
    expect(calls.gotos).toHaveLength(2);
  });

  it("keeps ↓ when the server cannot answer any go-to request, and stops asking", async () => {
    const { deps } = analyzer();
    let asked = 0;
    deps.gotos = async () => {
      asked++;
      throw new IpcError({ kind: "unavailable", message: "no declaration provider" });
    };
    const c = candidates();
    const cache = emptyCache();
    await fillMarkers(RS_PATH, c, ALL, deps, cache);
    await fillMarkers(RS_PATH, c, ALL, deps, cache);
    expect(cachedMarkers(c, ALL, cache).map((m) => m.kind)).toEqual([
      "implemented",
      "implemented",
      "overridden",
      "implemented",
    ]);
    // Each kind is asked once and then remembered as unavailable.
    expect(asked).toBe(2);
    expect(cache.unsupported.has("supers")).toBe(false);
  });

  it("keeps the block ↑ markers when only the declaration provider is unavailable", async () => {
    const { calls, deps } = analyzer();
    const answer = deps.gotos!;
    deps.gotos = async (kind, positions) => {
      if (kind === "declaration") {
        calls.gotos.push("declaration");
        throw new IpcError({ kind: "unavailable", message: "no declaration provider" });
      }
      return answer(kind, positions);
    };
    const c = candidates();
    const cache = emptyCache();
    await fillMarkers(RS_PATH, c, ALL, deps, cache);
    const ups = () => cachedMarkers(c, ALL, cache).filter((m) => m.kind === "implementing" || m.kind === "overriding");
    expect(ups().map((m) => [m.line, m.method])).toEqual([
      [8, false],
      [16, false],
      [22, false],
    ]);
    await fillMarkers(RS_PATH, c, ALL, deps, cache);
    expect(ups()).toHaveLength(3);
    expect(calls.gotos.sort()).toEqual(["declaration", "definition:8,16,22"]);
  });

  it("asks no further request kind once the pass is stale", async () => {
    const calls: string[] = [];
    let stale = false;
    setInvokeRoute(async (command, args) => {
      calls.push(command);
      if (command === "lsp_gotos") stale = true;
      const positions = (args as { positions: Pos[] }).positions;
      return positions.map(() => []);
    });
    try {
      const ctx = { doc: 1, path: RS_PATH, language: "rust", uiMode: null, readOnly: false };
      const cache = emptyCache();
      const deps = markerDeps(ctx, RS_OUTLINE, 1, cache, () => !stale);
      await expect(fillMarkers(RS_PATH, candidates(), ALL, deps, cache)).rejects.toMatchObject({ kind: "cancelled" });
      expect(calls.filter((x) => x === "lsp_gotos")).toHaveLength(1);
    } finally {
      setInvokeRoute(null);
    }
  });

  it("asks about a file no editor has open once across passes, again after a change on disk", async () => {
    // Typing in a PHP model runs a pass per pause; each opened its supertypes' files on the server.
    watchChanges();
    const calls: string[] = [];
    setInvokeRoute(async (command) => {
      calls.push(command);
      if (command === "doc_open") return { id: 40 };
      if (command === "doc_outline" || command === "lsp_type_hierarchy") return [];
      return null;
    });
    const emit = (event: IdeEvent) => {
      for (const listener of ideListeners.get(event.type) ?? []) listener(event);
    };
    const pass = async () => {
      const ctx = { doc: 1, path: "/p/app/Models/Contact.php", language: "php", uiMode: null, readOnly: false };
      const deps = markerDeps(ctx, [], 1, emptyCache());
      await deps.supers.supertypes("/p/app/Dav/VCardResource.php", { line: 4, col: 6 });
      await deps.supers.outline("/p/app/Dav/VCardResource.php");
    };
    try {
      await pass();
      await pass();
      await pass();
      expect(calls.filter((c) => c === "doc_open")).toHaveLength(2);
      expect(calls.filter((c) => c === "lsp_type_hierarchy")).toHaveLength(1);

      emit({ type: "fsChanged", created: [], modified: ["/p/app/Dav/VCardResource.php"], removed: [] });
      await pass();
      expect(calls.filter((c) => c === "doc_open")).toHaveLength(4);
    } finally {
      setInvokeRoute(null);
    }
  });

  it("reads a closed Python supertype's outline by path without opening it", async () => {
    const calls: string[] = [];
    const base = [item("Base", "class", 0, 2, [item("run", "method", 1, 1)], 6)];
    setInvokeRoute(async (command) => {
      calls.push(command);
      if (command === "doc_python_outline_at") return base;
      if (command === "doc_open") return { id: 40 };
      if (command === "doc_outline") return [];
      return null;
    });
    try {
      const ctx = { doc: 1, path: "/p/child.py", language: "python", uiMode: null, readOnly: false };
      const pass = async () => markerDeps(ctx, [], 1, emptyCache()).supers.outline("/p/base.py");
      expect(await pass()).toEqual(base);
      expect(await pass()).toEqual(base);
      expect(calls.filter((c) => c === "doc_python_outline_at")).toHaveLength(1);
      expect(calls).not.toContain("doc_open");
      expect(calls).not.toContain("doc_outline");
    } finally {
      setInvokeRoute(null);
    }
  });

  it("forgets the markers of a library source once its module is linked to the project", () => {
    watchChanges();
    const path = "/linked/src/Service.java";
    const doc = Text.of(["interface Service {}"]);
    useProject.setState({ project: { root: "/p" } as never });
    markLibraryFile(path);
    const before = markersOf(path, doc);
    expect(markersOf(path, doc)).toBe(before);
    useProjectRoots.setState({
      root: "/p",
      librariesListed: true,
      linkedModules: ["/linked"],
      detected: [{ path: "linked", kind: "source", detectedFrom: "/linked/pom.xml" }],
    });
    expect(markersOf(path, doc)).not.toBe(before);
    useProjectRoots.setState({ root: null, librariesListed: false, linkedModules: [], detected: [] });
    useProject.setState({ project: null });
  });

  it("asks the ↑ lookups of candidates near the viewport only", () => {
    const c = candidates();
    const kept = (first: number, last: number) => eagerCandidates(c, first, last).map((x) => x.line);
    expect(kept(0, 10)).toEqual(c.map((x) => x.line));
    // Far from every impl: the trait and its methods (↓ requests) stay, the ↑ lookups wait for scrolling.
    expect(kept(300, 310)).toEqual([0, 1, 2, 5]);
  });

  describe("headers over several lines", () => {
    const SRC = [
      "trait Shape<T> {",
      "    fn area(&self);",
      "}",
      "impl<T> Shape<T> for",
      "    Holder<T>",
      "{",
      "    fn area(&self) {}",
      "}",
      "impl Tr<{ N }> for Arr {",
      "    fn go(&self) {}",
      "}",
    ];
    const at = (line: number, col: number, end = col) => ({ start: { line, col }, end: { line, col: end } });
    const holder = {
      ...item("impl Shape<T> for Holder<T>", "variable", 3, 7, [item("area", "method", 6, 6, [], 7)], 4),
      selection_range: at(4, 4, 13),
      implements: at(3, 8, 13),
      self_type: at(4, 4, 10),
    };
    const arr = {
      ...item("impl Tr<{ N }> for Arr", "variable", 8, 10, [item("go", "method", 9, 9, [], 7)], 19),
      implements: at(8, 5, 7),
      self_type: at(8, 19, 22),
    };
    const required = item("area", "method", 1, 1, [], 7);
    required.range.end = { line: 1, col: SRC[1]!.length };
    const outline = [item("Shape", "interface", 0, 2, [required], 6), holder, arr];

    it("marks a header whose type is on the next line, and one with a const generic", () => {
      const c = markerCandidates(outline, lines(SRC), { rustTraits: true }).filter((x) => x.superGoto);
      expect(c.map((x) => [x.line, x.name, x.superGoto])).toEqual([
        [3, "Holder", { kind: "definition", line: 3, col: 8 }],
        [6, "area", { kind: "declaration", line: 6, col: 7 }],
        [8, "Arr", { kind: "definition", line: 8, col: 5 }],
        [9, "go", { kind: "declaration", line: 9, col: 7 }],
      ]);
    });

    it("names the type of a method of such an impl", () => {
      expect(rustSelfType(outline, loc("/p/a.rs", 6, 7), SRC)).toBe("Holder");
      expect(rustSelfType(outline, loc("/p/a.rs", 9, 7), SRC)).toBe("Arr");
    });

    it("labels a method of an impl with a long `where` clause and one with a `>` in a const argument", async () => {
      const bounds = Array.from({ length: 12 }, (_, i) => `    T: B${i},`);
      const SRC2 = [
        "trait Shape<T> {",
        "    fn area(&self);",
        "}",
        "trait Trait<const B: bool> {",
        "    fn go(&self);",
        "}",
        "impl<T> Shape<T> for Holder<T>",
        "where",
        ...bounds,
        "{",
        "    fn area(&self) {}",
        "}",
        "impl Trait<{ 2 > 1 }> for Holder {",
        "    fn go(&self) {}",
        "}",
      ];
      const span = (line: number, text: string, from = 0) => {
        const col = SRC2[line]!.indexOf(text, from);
        return at(line, col, col + text.length);
      };
      const bodyless = (name: string, line: number) => {
        const o = item(name, "method", line, line, [], 7);
        o.range.end = { line, col: SRC2[line]!.length };
        return o;
      };
      const lastBound = 7 + bounds.length;
      const holder1 = {
        ...item(
          "impl Shape<T> for Holder<T>",
          "variable",
          6,
          lastBound + 3,
          [item("area", "method", lastBound + 2, lastBound + 2, [], 7)],
          21,
        ),
        implements: span(6, "Shape"),
        self_type: span(6, "Holder", 18),
      };
      const holder2 = {
        ...item("impl Trait<{ 2 > 1 }> for Holder", "variable", lastBound + 4, lastBound + 6, [
          item("go", "method", lastBound + 5, lastBound + 5, [], 7),
        ]),
        implements: span(lastBound + 4, "Trait"),
        self_type: span(lastBound + 4, "Holder", 20),
      };
      const out = [
        item("Shape", "interface", 0, 2, [bodyless("area", 1)], 6),
        item("Trait", "interface", 3, 5, [bodyless("go", 4)], 6),
        holder1,
        holder2,
      ];
      const c = markerCandidates(out, lines(SRC2), { rustTraits: true });
      expect(c.filter((x) => x.superGoto && !x.method).map((x) => x.name)).toEqual(["Holder", "Holder"]);
      const deps: MarkerDeps = {
        implementations: async (positions) =>
          positions.map((p) =>
            p.line === 1 ? [loc("/p/a.rs", lastBound + 2, 7)] : p.line === 4 ? [loc("/p/a.rs", lastBound + 5, 7)] : [],
          ),
        gotos: async (_kind, positions) => positions.map(() => []),
        supers: { supertypes: async () => [], outline: async () => out },
        readFiles: async (paths) => new Map(paths.map((p) => [p, SRC2])),
      };
      const cache = emptyCache();
      await fillMarkers("/p/a.rs", c, ALL, deps, cache);
      expect(
        cachedMarkers(c, ALL, cache)
          .filter((m) => m.kind === "implemented")
          .map((m) => [m.line, m.tooltip]),
      ).toEqual([
        [1, "Is implemented in Holder"],
        [4, "Is implemented in Holder"],
      ]);
    });

    it("answers ↑ for both", async () => {
      const deps: MarkerDeps = {
        implementations: async (positions) => positions.map(() => []),
        gotos: async (kind, positions) =>
          positions.map((p) => [
            loc("/p/a.rs", kind === "definition" ? 0 : 1, p.line === 9 ? 7 : kind === "definition" ? 6 : 7),
          ]),
        supers: { supertypes: async () => [], outline: async () => outline },
        readFiles: async (paths) => new Map(paths.map((p) => [p, SRC])),
      };
      const c = markerCandidates(outline, lines(SRC), { rustTraits: true });
      const cache = emptyCache();
      await fillMarkers("/p/a.rs", c, ALL, deps, cache);
      expect(
        cachedMarkers(c, ALL, cache)
          .filter((m) => m.kind === "implementing" || m.kind === "overriding")
          .map((m) => [m.line, m.kind]),
      ).toEqual([
        [3, "implementing"],
        [6, "implementing"],
        [8, "implementing"],
        [9, "implementing"],
      ]);
    });
  });

  it("asks nothing of the ↑ group when it is off", async () => {
    const { calls, deps } = analyzer();
    const c = candidates();
    await fillMarkers(
      RS_PATH,
      c,
      enabledGroups({ showGutterIcons: true, gutterIconsDisabled: ["supers"] }),
      deps,
      emptyCache(),
    );
    expect(calls.gotos).toEqual([]);
  });

  it("drops the lookups in library sources", () => {
    expect(libraryCandidates(candidates()).some((c) => c.inheritable || c.superGoto)).toBe(false);
  });
});

describe("markers of a saved document", () => {
  const A = "/saved/A.java";
  const B = "/saved/B.java";
  /** Positions asked with `lsp_implementations`, by document. */
  let asked: Record<number, number>;
  let handles: TextEditorHandle[];
  /** Documents whose next implementations request fails, and with what. */
  let failing: Map<number, string>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    asked = {};
    handles = [];
    failing = new Map();
    setInvokeRoute(async (command, args) => {
      if (command === "doc_outline") return SHAPE_OUTLINE;
      if (command === "lsp_type_hierarchy") throw { kind: "unavailable", message: "", data: null };
      if (command === "lsp_implementations") {
        const { doc, positions } = args as { doc: number; positions: Pos[] };
        asked[doc] = (asked[doc] ?? 0) + positions.length;
        // Slow enough for a save to arrive while the pass is running.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const kind = failing.get(doc);
        if (failing.delete(doc)) throw { kind, message: "", data: null };
        return positions.map(() => [loc("/saved/Impl.java", 0)]);
      }
      return null;
    });
  });

  afterEach(() => {
    for (const handle of handles) {
      _removeEditor(handle);
      handle.view.destroy();
    }
    setInvokeRoute(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function open(doc: number, path: string, text: Text = Text.of(SHAPE)) {
    const ctx = { doc, path, language: "java", uiMode: null, readOnly: false, virtual: false };
    const view = new EditorView({
      doc: text,
      extensions: [lspDoc.of(ctx), iconAreaExtension, implementationGutter(ctx)],
      parent: document.body,
    });
    const handle = { ctx, view, tabId: path } as unknown as TextEditorHandle;
    _addEditor(handle);
    handles.push(handle);
    return handle;
  }
  const edit = ({ view }: TextEditorHandle) =>
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n" } });
  const wait = (ms = 3000) => vi.advanceTimersByTimeAsync(ms);
  const fsChanged = (paths: { created?: string[]; modified?: string[]; removed?: string[] }) => {
    const event: IdeEvent = { type: "fsChanged", created: [], modified: [], removed: [], ignoreRules: [], ...paths };
    for (const listener of ideListeners.get("fsChanged") ?? []) listener(event);
  };
  /** Positions asked for A (doc 61) and B (doc 62) since the last call. */
  const take = () => {
    const counts = [asked[61] ?? 0, asked[62] ?? 0];
    asked = {};
    return counts;
  };
  /** A and B open, their markers answered. */
  async function openBoth() {
    const editors = [open(61, A), open(62, B)] as const;
    await wait();
    expect(take()).toEqual([3, 3]);
    return editors;
  }

  it.each(["modified", "created"] as const)("keeps its answers when the save is reported as %s", async (kind) => {
    const [a] = await openBoth();
    edit(a);
    await wait();
    take();
    fsChanged({ [kind]: [A] });
    await wait();
    expect(take()).toEqual([0, 3]);
  });

  it("does not restart a running pass when saved", async () => {
    const [a] = await openBoth();
    edit(a);
    await wait(700);
    expect(take()).toEqual([3, 0]);
    fsChanged({ modified: [A] });
    await wait();
    expect(take()).toEqual([0, 3]);
    expect(a.view.dom.querySelector(".cm-openidea-lineMarker-implemented")).not.toBeNull();
  });

  it("keeps its answers when saved after its tab was switched away from", async () => {
    const [a] = await openBoth();
    edit(a);
    await wait();
    take();
    const text = a.view.state.doc;
    _removeEditor(a);
    a.view.destroy();
    fsChanged({ modified: [A] });
    await wait();
    open(61, A, text);
    await wait();
    expect(take()).toEqual([0, 3]);
  });

  it.each(["cancelled", "internal"])("asks again on save after a request failed as %s", async (kind) => {
    const [a] = await openBoth();
    failing.set(61, kind);
    edit(a);
    await wait();
    take();
    fsChanged({ modified: [A] });
    await wait();
    expect(take()).toEqual([3, 3]);
    fsChanged({ modified: [A] });
    await wait();
    expect(take()).toEqual([0, 3]);
  });

  it.each([
    { change: "a new file", event: { created: ["/saved/New.java"] } },
    { change: "a closed file", event: { modified: ["/saved/Closed.java"] } },
    { change: "a removed file", event: { removed: ["/saved/Closed.java"] } },
    { change: "a save along with a closed file", event: { modified: [A, "/saved/Closed.java"] } },
  ])("asks for every document again after $change", async ({ event }) => {
    await openBoth();
    fsChanged(event);
    await wait();
    expect(take()).toEqual([3, 3]);
  });

  it("asks for both documents again when they are saved together", async () => {
    const [a, b] = await openBoth();
    edit(a);
    await wait();
    edit(b);
    await wait();
    take();
    fsChanged({ modified: [A, B] });
    await wait();
    expect(take()).toEqual([3, 3]);
  });

  it("asks again when a change made outside reaches the document after its fsChanged", async () => {
    const [a] = await openBoth();
    fsChanged({ modified: [A] });
    edit(a);
    await wait();
    expect(take()).toEqual([3, 3]);
  });

  it("marks a Python class given a subclass in the same file once it is saved", async () => {
    useProject.setState({ project: { root: "/saved-py" } as never });
    const path = "/saved-py/a.py";
    const classes = () =>
      view.state.doc
        .toString()
        .split("\n")
        .flatMap((text, line) => {
          const match = /^class (\w+)(?:\((\w+)\))?/.exec(text);
          return match ? [{ path, line, col: 6, name: match[1]!, bases: match[2] ? [match[2]] : [] }] : [];
        });
    setInvokeRoute(async (command, args) => {
      if (command === "nav_inheritance" || command === "nav_inheritance_of") return classes();
      if (command === "doc_outline") return classes().map((c) => item(c.name, "class", c.line, c.line + 1, [], 6));
      if (command === "fs_read_texts") return (args as { paths: string[] }).paths.map(() => view.state.doc.toString());
      if (command === "lsp_implementations" || command === "lsp_type_hierarchy") {
        throw { kind: "unavailable", message: "", data: null };
      }
      return null;
    });
    const ctx = { doc: 63, path, language: "python", uiMode: null, readOnly: false };
    const view: EditorView = new EditorView({
      doc: Text.of(["class A:", "    pass", ""]),
      extensions: [lspDoc.of(ctx), iconAreaExtension, implementationGutter(ctx)],
      parent: document.body,
    });
    try {
      await wait();
      view.dispatch({ changes: { from: view.state.doc.length, insert: "class B(A):\n    pass\n" } });
      await wait();
      fsChanged({ modified: [path] });
      await wait();
      expect(view.dom.querySelector(".cm-openidea-lineMarker-overridden")).not.toBeNull();
    } finally {
      view.destroy();
      useProject.setState({ project: null });
    }
  });
});

describe("answers about closed library sources", () => {
  const CACHE = "/home/u/.cache/java-analyzer/sources/src";
  const OBJECT = `${CACHE}/b91a898c806b44eb/java/lang/Object.java`;
  const LIST = `${CACHE}/b91a898c806b44eb/java/util/List.java`;
  const DEPENDENCY = `${CACHE}/0123456789abcdef/org/demo/Adapter.java`;
  const GENERATED = "/p/target/generated-sources/org/demo/Base.java";
  const pos = { line: 0, col: 6 };
  /** Files opened on the server since the last pass. */
  let opened: string[];
  /** The supertypes the last pass got. */
  let found: string[];
  /** The supertypes each file's class has, by path. */
  let supers: Record<string, string>;

  beforeEach(() => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    watchChanges();
    opened = [];
    supers = { [LIST]: OBJECT };
    const docs: string[] = [];
    setInvokeRoute(async (command, args) => {
      if (command === "doc_open") {
        const { path } = args as { path: string };
        opened.push(path);
        return { id: docs.push(path) - 1 };
      }
      if (command === "doc_outline") return [];
      if (command === "lsp_type_hierarchy") {
        const path = supers[docs[(args as { doc: number }).doc]!];
        return path ? [{ name: "Super", kind: "class", detail: null, path, fromRanges: [] }] : [];
      }
      return null;
    });
    emit({ type: "lspRefresh", server: 1, kind: "inheritance" });
  });
  afterEach(() => {
    setInvokeRoute(null);
    vi.unstubAllGlobals();
  });

  const emit = (event: IdeEvent) => {
    for (const listener of ideListeners.get(event.type) ?? []) listener(event);
  };
  const changed = (path: string) => emit({ type: "fsChanged", created: [], modified: [path], removed: [] });
  /** The files a marker pass over a class with the supertype in `path` opens on the server. */
  const pass = async (path: string) => {
    opened = [];
    const ctx = { doc: 1000, path: "/p/src/Owner.java", language: "java", uiMode: null, readOnly: false };
    const deps = markerDeps(ctx, [], 1, emptyCache());
    await deps.supers.outline(path);
    found = (await deps.supers.supertypes(path, pos)).map((s) => s.path);
    return opened;
  };

  it.each([OBJECT, LIST])("keeps those of %s when other files change", async (path) => {
    expect(await pass(path)).toEqual([path, path]);
    changed("/p/readme.md");
    expect(await pass(path)).toEqual([]);
    changed("/p/src/Pet.java");
    expect(await pass(path)).toEqual([]);
  });

  it("finds a dependency's supertype that was missing before the change", async () => {
    expect(await pass(DEPENDENCY)).toEqual([DEPENDENCY, DEPENDENCY]);
    supers[DEPENDENCY] = "/p/src/api/Contract.java";
    changed("/p/src/api/Contract.java");
    expect(await pass(DEPENDENCY)).toEqual([DEPENDENCY, DEPENDENCY]);
    expect(found).toEqual(["/p/src/api/Contract.java"]);
  });

  it("keeps no answer that was on its way when a file changed", async () => {
    const asking = pass("/p/src/Base.java");
    changed("/p/src/Base.java");
    await asking;
    expect(await pass("/p/src/Base.java")).toEqual(["/p/src/Base.java"]);
  });

  // The answer about List holds the position of Object's declaration.
  it.each([
    LIST,
    OBJECT,
    `${CACHE}/b91a898c806b44eb/java/lang`,
    `${CACHE}/b91a898c806b44eb`,
    "/home/u/.cache/java-analyzer",
  ])("asks again when the JDK sources change at %s", async (path) => {
    await pass(LIST);
    changed(path);
    expect(await pass(LIST)).toEqual([LIST, LIST]);
  });

  // java-analyzer rewrites a stub in place once the library's sources are attached.
  it.each([
    OBJECT.replace("/src/", "/stubs/"),
    GENERATED,
    "/p/src/Base.java",
    "/p/node_modules/lib/Base.java",
    "/elsewhere/Base.java",
  ])("asks about %s again after any change", async (path) => {
    await pass(path);
    changed("/p/readme.md");
    expect(await pass(path)).toEqual([path, path]);
  });

  it.each<{ event: string; events: IdeEvent[] }>([
    {
      event: "a server settles",
      events: [
        { type: "languageServer", server: 7, name: "java-analyzer", status: "starting" } as IdeEvent,
        { type: "languageServer", server: 7, name: "java-analyzer", status: "ready" } as IdeEvent,
      ],
    },
    { event: "a server is removed", events: [{ type: "languageServerRemoved", server: 7 } as IdeEvent] },
    {
      event: "a server asks for new inheritance answers",
      events: [{ type: "lspRefresh", server: 7, kind: "inheritance" }],
    },
  ])("asks again once $event", async ({ events }) => {
    await pass(OBJECT);
    events.forEach(emit);
    expect(await pass(OBJECT)).toEqual([OBJECT, OBJECT]);
  });
});

describe("iconArea width reservation (#10012)", () => {
  it("detects inheritable declarations in Vue <script> blocks without false-matching template attributes", () => {
    const plainVue = Text.of([
      "<template>",
      '  <div class="demo-container">',
      "    <p>class NotADeclaration</p>",
      "  </div>",
      "</template>",
      '<script setup lang="ts">',
      "const msg = 'hello'",
      "</script>",
      "<style scoped>",
      ".demo-container { color: #409eff; }",
      "</style>",
    ]);
    expect(hasInheritableDeclaration(plainVue, "vue")).toBe(false);

    const vueWithInterface = Text.of([
      "<template><div class='box'>{{ msg }}</div></template>",
      '<script setup lang="ts">',
      "interface Props {",
      "  msg: string",
      "}",
      "</script>",
    ]);
    expect(hasInheritableDeclaration(vueWithInterface, "vue")).toBe(true);

    const vueWithSecondScriptClass = Text.of([
      "<script setup>",
      "const a = 1",
      "</script>",
      '<script lang="ts">',
      "export default class Widget {}",
      "</script>",
    ]);
    expect(hasInheritableDeclaration(vueWithSecondScriptClass, "vue")).toBe(true);

    expect(hasInheritableDeclaration(Text.of(["export abstract class Base {}"]), "typescript")).toBe(true);
    expect(hasInheritableDeclaration(Text.of(["export const x = 1;"]), "typescript")).toBe(false);
    expect(hasInheritableDeclaration(Text.of(["public interface Service {}"]), "java")).toBe(true);
    expect(hasInheritableDeclaration(Text.of(["class Animal:", "    pass"]), "python")).toBe(true);
    expect(hasInheritableDeclaration(Text.of(["impl Display for Point {}"]), "rust")).toBe(true);
    expect(hasInheritableDeclaration(Text.of(["type Reader interface {}"]), "go")).toBe(true);
    expect(hasInheritableDeclaration(Text.of(['{"class": "foo"}']), "json")).toBe(false);
  });

  it("reserves one icon slot on open for a Vue file with a TypeScript interface so vtsls init does not widen the gutter", async () => {
    vi.useFakeTimers();
    const vueLines = [
      "<template>",
      '  <div class="demo-container">',
      "    <p>{{ msg }}</p>",
      "  </div>",
      "</template>",
      '<script setup lang="ts">',
      "interface Props {",
      "  msg: string",
      "}",
      "</script>",
    ];
    const outline: OutlineItem[] = [item("Props", "interface", 6, 8, [], 10)];
    setInvokeRoute(async (command) => {
      if (command === "doc_outline") return outline;
      if (command === "lsp_type_hierarchy") throw { kind: "unavailable", message: "no type hierarchy", data: null };
      if (command === "lsp_implementations") return [[loc("/p/Child.vue", 6, 10)]];
      return null;
    });
    const ctx = { doc: 88, path: "/p/Demo.vue", language: "vue", uiMode: null, readOnly: false };
    const view = new EditorView({
      doc: Text.of(vueLines),
      extensions: [lspDoc.of(ctx), iconAreaExtension, implementationGutter(ctx)],
      parent: document.body,
    });
    try {
      // Before vtsls responds, one icon slot is already reserved so the gutter starts at its final width.
      expect(view.dom.querySelectorAll(".cm-openidea-iconArea .cm-openidea-iconSpacer")).toHaveLength(1);
      expect(view.dom.querySelector(".cm-openidea-lineMarker-implemented")).toBeNull();

      // Once vtsls finishes initializing and supplies the implementation marker, the spacer width does not change.
      await vi.advanceTimersByTimeAsync(600);
      expect(view.dom.querySelector(".cm-openidea-lineMarker-implemented")).not.toBeNull();
      expect(view.dom.querySelectorAll(".cm-openidea-iconArea .cm-openidea-iconSpacer")).toHaveLength(1);
    } finally {
      view.destroy();
      setInvokeRoute(null);
      vi.useRealTimers();
    }
  });

  it("does not reserve an icon slot for a Vue file without inheritable declarations", () => {
    const ctx = { doc: 89, path: "/p/Plain.vue", language: "vue", uiMode: null, readOnly: false };
    const view = new EditorView({
      doc: Text.of([
        "<template>",
        '  <div class="demo-container">hello</div>',
        "</template>",
        '<script setup lang="ts">',
        "const msg = 'hello'",
        "</script>",
      ]),
      extensions: [lspDoc.of(ctx), iconAreaExtension, implementationGutter(ctx)],
      parent: document.body,
    });
    try {
      expect(view.dom.querySelectorAll(".cm-openidea-iconArea .cm-openidea-iconSpacer")).toHaveLength(0);
    } finally {
      view.destroy();
    }
  });
});
