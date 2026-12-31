import { describe, expect, it } from "vitest";
import type { ClassInheritance, OutlineItem } from "@/platform/ipc";
import { superMethods } from "./structureNav";
import { inheritanceIndex, subclassMap } from "./inheritanceGraph";
import {
  classAt,
  classItem,
  isPythonPath,
  librarySubtypes,
  pythonAncestors,
  pythonAncestorsWithLibraries,
  pythonDescendants,
  pythonHierarchy,
  pythonImplementationTargets,
  pythonOverriddenMethods,
  pythonSuperDeps,
  pythonSupertypes,
  type LibraryDeps,
} from "./pythonHierarchy";

const cls = (path: string, line: number, name: string, bases: string[] = []): ClassInheritance => ({
  path,
  line,
  col: 6,
  name,
  bases,
});

// `from .animal import Base` in dog.py: two modules declare a `Base`, the import picks one.
const GRAPH = [
  cls("/p/animal.py", 0, "Base"),
  cls("/p/other.py", 0, "Base"),
  cls("/p/living.py", 0, "Living"),
  cls("/p/dog.py", 2, "Dog", ["Base"]),
  cls("/p/puppy.py", 4, "Puppy", ["Dog"]),
];
const FILES: Record<string, string[]> = {
  "/p/dog.py": ["from .animal import Base", "", "class Dog(Base):", "    def bark(self):\n", "        pass\n"],
};

const hierarchy = pythonHierarchy(GRAPH, {
  readFiles: async (paths) => new Map(paths.map((p) => [p, FILES[p] ?? null])),
  // `.animal` names the animal module, as the backend's module resolver would.
  moduleFile: async (module) => (module === ".animal" ? "/p/animal.py" : null),
});

const item = (name: string, kind: OutlineItem["kind"], start: number, end: number, children: OutlineItem[] = []) => ({
  name,
  detail: null,
  kind,
  range: { start: { line: start, col: 0 }, end: { line: end, col: 1 } },
  selection_range: { start: { line: start, col: 6 }, end: { line: start, col: 6 + name.length } },
  children,
});

const OUTLINES: Record<string, OutlineItem[]> = {
  "/p/dog.py": [item("Dog", "class", 2, 6, [item("bark", "method", 3, 4)])],
  "/p/animal.py": [item("Base", "class", 0, 5, [item("bark", "method", 1, 2), item("eat", "method", 3, 4)])],
  "/p/living.py": [item("Living", "class", 0, 5, [item("age", "field", 1, 2)])],
  "/p/puppy.py": [item("Puppy", "class", 4, 9, [item("bark", "method", 5, 6), item("wag", "method", 7, 8)])],
};
const outlineOf = async (path: string) => OUTLINES[path] ?? [];

describe("Python inheritance graph helpers", () => {
  it("knows Python sources and finds the class declared at a position", () => {
    expect(isPythonPath("/p/dog.py")).toBe(true);
    expect(isPythonPath("/p/dog.pyi")).toBe(true);
    expect(isPythonPath("/p/Dog.java")).toBe(false);
    expect(classAt(hierarchy, "/p/dog.py", { line: 2, col: 6 })?.name).toBe("Dog");
    expect(classAt(hierarchy, "/p/dog.py", { line: 2, col: 0 })?.name).toBe("Dog");
    expect(classAt(hierarchy, "/p/dog.py", { line: 7, col: 6 })).toBeNull();
  });

  it("resolves an ambiguous base name through the file's imports", async () => {
    const dog = classAt(hierarchy, "/p/dog.py", { line: 2, col: 6 })!;
    expect((await pythonSupertypes(hierarchy, dog)).map((c) => c.path)).toEqual(["/p/animal.py"]);
    expect((await pythonAncestors(hierarchy, dog)).map((c) => c.name)).toEqual(["Base"]);
    // A Base in another module is no supertype of Dog.
    const other = classAt(hierarchy, "/p/other.py", { line: 0, col: 6 })!;
    expect(await pythonDescendants(hierarchy, other)).toEqual([]);
  });

  it("lists every descendant level by level", async () => {
    const base = classAt(hierarchy, "/p/animal.py", { line: 0, col: 6 })!;
    expect((await pythonDescendants(hierarchy, base)).map((c) => c.name)).toEqual(["Dog", "Puppy"]);
  });

  it("shapes graph classes as hierarchy items at their name", () => {
    const dog = classAt(hierarchy, "/p/dog.py", { line: 2, col: 6 })!;
    expect(classItem(dog)).toMatchObject({
      name: "Dog",
      kind: "class",
      path: "/p/dog.py",
      selectionRange: { start: { line: 2, col: 6 }, end: { line: 2, col: 9 } },
    });
  });

  it("follows a patched graph and forgets the replaced classes", () => {
    const patched = pythonHierarchy(GRAPH, {
      readFiles: async (paths) => new Map(paths.map((p) => [p, FILES[p] ?? null])),
    });
    const moved = cls("/p/dog.py", 5, "Wolf", ["Base"]);
    patched.index.replaceClasses("/p/dog.py", [moved]);
    expect(classAt(patched, "/p/dog.py", { line: 2, col: 6 })).toBeNull();
    expect(classAt(patched, "/p/dog.py", { line: 5, col: 6 })).toBe(moved);
    const renamed = cls("/p/dog.py", 5, "Hound", ["Base"]);
    patched.index.replaceClasses("/p/dog.py", [renamed]);
    expect(classAt(patched, "/p/dog.py", { line: 5, col: 6 })).toBe(renamed);
    expect(classAt(patched, "/p/dog.py", { line: 5, col: 0 })).toBe(renamed);
  });

  it("picks the class at the column when two share a line", () => {
    const first = { ...cls("/p/two.py", 0, "First"), col: 0 };
    const second = { ...cls("/p/two.py", 0, "Second"), col: 12 };
    const two = pythonHierarchy([first, second], { readFiles: async () => new Map<string, string[] | null>() });
    expect(classAt(two, "/p/two.py", { line: 0, col: 0 })).toBe(first);
    expect(classAt(two, "/p/two.py", { line: 0, col: 12 })).toBe(second);
    // Two classes on the line and none at that column: no single-class fallback.
    expect(classAt(two, "/p/two.py", { line: 0, col: 3 })).toBeNull();
  });
});

describe("Python Super Method", () => {
  it("finds the nearest super method through the graph's supertypes", async () => {
    const deps = pythonSuperDeps(hierarchy, outlineOf);
    const locs = await superMethods("/p/dog.py", { line: 2, col: 6 }, "bark", deps);
    // Dog inherits from Base, which declares bark.
    expect(locs.map((l) => `${l.path}:${l.range.start.line}`)).toEqual(["/p/animal.py:1"]);
  });

  it("answers the super class of a type with no method at the caret", async () => {
    const items = await pythonSuperDeps(hierarchy, outlineOf).supertypes("/p/dog.py", { line: 2, col: 6 });
    expect(items.map((i) => i.name)).toEqual(["Base"]);
  });
});

describe("Python Go to Implementation", () => {
  it("targets every descendant class of the class at the caret", async () => {
    const targets = await pythonImplementationTargets(hierarchy, "/p/dog.py", { line: 2, col: 6 }, outlineOf);
    expect(targets.map((l) => `${l.path}:${l.range.start.line}`)).toEqual(["/p/puppy.py:4"]);
  });

  it("targets the overriding methods of a method at the caret", async () => {
    const targets = await pythonImplementationTargets(hierarchy, "/p/dog.py", { line: 3, col: 8 }, outlineOf);
    expect(targets.map((l) => `${l.path}:${l.range.start.line}`)).toEqual(["/p/puppy.py:5"]);
  });

  it("keeps the server's answer useful when the project graph knows nothing", async () => {
    // The graph's own answer: a class without descendants has no implementation.
    const targets = await pythonImplementationTargets(hierarchy, "/p/puppy.py", { line: 4, col: 6 }, outlineOf);
    expect(targets).toEqual([]);
  });
});

describe("Python overridden methods (usages through a base)", () => {
  const at = (locs: { path: string; range: { start: { line: number } } }[]) =>
    locs.map((l) => `${l.path}:${l.range.start.line}`);

  it("lists the method of every ancestor declaring it, nearest first", async () => {
    const locs = await pythonOverriddenMethods(hierarchy, "/p/puppy.py", { line: 5, col: 8 }, outlineOf);
    expect(at(locs)).toEqual(["/p/dog.py:3", "/p/animal.py:1"]);
  });

  it("answers only on the method's name, where a references search starts", async () => {
    expect(await pythonOverriddenMethods(hierarchy, "/p/dog.py", { line: 4, col: 8 }, outlineOf)).toEqual([]);
    expect(await pythonOverriddenMethods(hierarchy, "/p/dog.py", { line: 2, col: 6 }, outlineOf)).toEqual([]);
  });

  it("finds nothing for a method no ancestor declares", async () => {
    // Puppy has two ancestors; neither declares wag.
    expect(await pythonOverriddenMethods(hierarchy, "/p/puppy.py", { line: 7, col: 8 }, outlineOf)).toEqual([]);
  });

  it("leaves a function nested in a method alone", async () => {
    const outlines: Record<string, OutlineItem[]> = {
      ...OUTLINES,
      "/p/dog.py": [item("Dog", "class", 2, 6, [item("eat", "method", 3, 6, [item("bark", "function", 4, 5)])])],
    };
    const outline = async (path: string) => outlines[path] ?? [];
    expect(await pythonOverriddenMethods(hierarchy, "/p/dog.py", { line: 4, col: 8 }, outline)).toEqual([]);
  });

  it("answers nothing while an unsaved edit has put another class on a line the graph knows", async () => {
    const outlines: Record<string, OutlineItem[]> = {
      ...OUTLINES,
      "/p/dog.py": [item("Cat", "class", 2, 6, [item("bark", "method", 3, 4)])],
    };
    const outline = async (path: string) => outlines[path] ?? [];
    expect(await pythonOverriddenMethods(hierarchy, "/p/dog.py", { line: 3, col: 8 }, outline)).toEqual([]);
  });

  it("does not list a class's own method when its base has the same name", async () => {
    // `class TestCase(django.test.TestCase)`: the graph keeps the base's last segment.
    const graph = [cls("/p/case.py", 0, "TestCase", ["TestCase"])];
    const own = pythonHierarchy(graph, { readFiles: async (paths) => new Map(paths.map((p) => [p, null])) });
    const outline = async () => [item("TestCase", "class", 0, 3, [item("setUp", "method", 1, 2)])];
    expect(await pythonOverriddenMethods(own, "/p/case.py", { line: 1, col: 8 }, outline)).toEqual([]);
  });

  it("lists the method of each base a class inherits from", async () => {
    const graph = [
      cls("/p/a.py", 0, "Saver"),
      cls("/p/b.py", 0, "Loader"),
      cls("/p/c.py", 0, "Repo", ["Saver", "Loader"]),
    ];
    const both = pythonHierarchy(graph, { readFiles: async (paths) => new Map(paths.map((p) => [p, null])) });
    const outlines: Record<string, OutlineItem[]> = {
      "/p/a.py": [item("Saver", "class", 0, 3, [item("close", "method", 1, 2)])],
      "/p/b.py": [item("Loader", "class", 0, 3, [item("close", "method", 1, 2)])],
      "/p/c.py": [item("Repo", "class", 0, 3, [item("close", "method", 1, 2)])],
    };
    const locs = await pythonOverriddenMethods(both, "/p/c.py", { line: 1, col: 8 }, async (p) => outlines[p] ?? []);
    expect(at(locs)).toEqual(["/p/a.py:1", "/p/b.py:1"]);
  });

  it("leaves constructors out: a base's construction never runs a subclass's", async () => {
    const outlines: Record<string, OutlineItem[]> = {
      "/p/dog.py": [item("Dog", "class", 2, 6, [item("__init__", "method", 3, 4)])],
      "/p/animal.py": [item("Base", "class", 0, 5, [item("__init__", "method", 1, 2)])],
    };
    const outline = async (path: string) => outlines[path] ?? [];
    expect(await pythonOverriddenMethods(hierarchy, "/p/dog.py", { line: 3, col: 8 }, outline)).toEqual([]);
  });
});

describe("the project's subclass map", () => {
  it("reads the deciding imports in one batch and checks for re-exported names", async () => {
    const graph = [
      cls("/p/a.py", 0, "Base"),
      cls("/p/b.py", 0, "Base"),
      cls("/p/c.py", 0, "Child", ["Base"]),
      cls("/p/d.py", 0, "Model", ["BaseModel"]),
      cls("/p/e.py", 0, "Other", ["Base"]),
    ];
    const files: Record<string, string[]> = {
      "/p/c.py": ["from .a import Base"],
      "/p/d.py": ["from pydantic import BaseModel"],
      "/p/e.py": ["from .b import Base"],
    };
    const reads: string[][] = [];
    const lookups: string[] = [];
    const index = inheritanceIndex(graph, {
      readFiles: async (paths) => {
        reads.push([...paths]);
        return new Map(paths.map((p) => [p, files[p] ?? null]));
      },
      moduleFile: async (module) => {
        lookups.push(module);
        return module === ".a" ? "/p/a.py" : module === ".b" ? "/p/b.py" : null;
      },
    });
    const map = await subclassMap(index);
    expect(reads).toEqual([["/p/c.py", "/p/d.py", "/p/e.py"]]);
    // Even a name absent from the graph could be a re-export alias.
    expect(lookups.sort()).toEqual([".a", ".b", "pydantic"]);
    expect(map.get("/p/a.py:0:6")?.map((c) => c.name)).toEqual(["Child"]);
    expect(map.get("/p/b.py:0:6")?.map((c) => c.name)).toEqual(["Other"]);
  });
});

describe("classes of installed packages", () => {
  // A package re-exporting its class, a vendor package and a project class that inherit from it,
  // and an unrelated class of the same name.
  const LIB: Record<string, { classes: ClassInheritance[]; lines: string[] }> = {
    "/lib/core/models.py": {
      classes: [cls("/lib/core/models.py", 2, "Chat", ["Runnable", "ABC"])],
      lines: ["from .base import Runnable", "from abc import ABC"],
    },
    "/lib/core/base.py": { classes: [cls("/lib/core/base.py", 0, "Runnable")], lines: [] },
    "/lib/core/__init__.py": { classes: [], lines: ["from core.models import Chat"] },
    "/lib/abc.py": { classes: [cls("/lib/abc.py", 0, "ABC")], lines: [] },
    "/lib/vendor/chat.py": {
      classes: [cls("/lib/vendor/chat.py", 1, "Vendor", ["Chat"])],
      lines: ["from core import Chat"],
    },
    "/lib/other/chat.py": {
      classes: [cls("/lib/other/chat.py", 0, "Chat"), cls("/lib/other/chat.py", 3, "Room", ["Chat"])],
      lines: [],
    },
  };
  const PROJECT_LINES = ["from core import Chat"];
  const MODULES: Record<string, string> = {
    core: "/lib/core/__init__.py",
    "core.models": "/lib/core/models.py",
    ".base": "/lib/core/base.py",
    abc: "/lib/abc.py",
  };
  const own = cls("/p/bot.py", 2, "Bot", ["Chat"]);
  const child = cls("/p/bot.py", 5, "ChildBot", ["Bot"]);
  const deps: LibraryDeps = {
    readFiles: async (paths) =>
      new Map(paths.map((p) => [p, p === "/p/bot.py" ? PROJECT_LINES : (LIB[p]?.lines ?? null)])),
    moduleFile: async (module) => MODULES[module] ?? null,
    fileClasses: async (path) => LIB[path]?.classes ?? [],
    relatedClasses: async (path) => [
      ...(LIB[path]?.classes ?? []),
      ...Object.entries(LIB).flatMap(([p, file]) => (p === path ? [] : file.classes)),
    ],
  };
  const project = pythonHierarchy([own, child], { readFiles: deps.readFiles, moduleFile: async () => null });
  const names = (found: ClassInheritance[] | null) => found?.map((c) => c.name);

  it("finds the subclasses in the project and the packages, through re-exports", async () => {
    const found = await librarySubtypes(project, deps, "/lib/core/models.py", { line: 2, col: 6 });
    expect(names(found)?.toSorted()).toEqual(["Bot", "Vendor"]);
    expect(await librarySubtypes(project, deps, "/lib/core/models.py", { line: 0, col: 0 })).toBeNull();
  });

  it("follows the bases of a class into the packages and the standard library", async () => {
    const above = (path: string, line: number) => pythonAncestorsWithLibraries(project, deps, path, { line, col: 6 });
    expect(names(await above("/p/bot.py", 5))).toEqual(["Bot", "Chat", "Runnable", "ABC"]);
    expect((await above("/p/bot.py", 2))?.[0]?.path).toBe("/lib/core/models.py");
    expect(names(await above("/lib/vendor/chat.py", 1))).toEqual(["Chat", "Runnable", "ABC"]);
    expect(await above("/lib/vendor/chat.py", 9)).toBeNull();
  });
});
