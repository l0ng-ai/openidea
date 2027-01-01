import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeSet, Text } from "@codemirror/state";
import type { ClassInheritance } from "@/platform/ipc";

// The live editor registry and the IPC layer are mocked: tests count graph fetches.
const openPaths: string[] = [];
const cls = (path: string, name: string, bases: string[] = [], line = 0): ClassInheritance =>
  ({ path, line, col: 0, name, bases }) as ClassInheritance;
let disk: ClassInheritance[] = [];
let live: ClassInheritance[] = [];
const readFiles = vi.fn(async (_paths: readonly string[]) => new Map<string, string[]>());
const calls = { whole: 0, of: [] as string[][] };
const moduleCalls: Array<[string, string]> = [];
vi.mock("@/workbench/tasks", () => ({ useTasks: { subscribe: vi.fn() } }));
let tell: (e: { type: string; path: string }) => void = () => {};
vi.mock("@/editor/api", () => ({
  openEditorPaths: () => openPaths,
  onEditorEvent: (listener: typeof tell) => (tell = listener),
}));
vi.mock("@/platform/ipc", () => ({
  commands: {
    navInheritance: () => {
      calls.whole++;
      return Promise.resolve(disk);
    },
    navInheritanceOf: (paths: string[]) => {
      calls.of.push(paths);
      return Promise.resolve(live.filter((c) => paths.includes(c.path)));
    },
    navResolveModule: (name: string, from: string) => {
      moduleCalls.push([name, from]);
      return Promise.resolve(`/p/${name}.py`);
    },
  },
}));
vi.mock("@/editor/lsp/lsp", () => ({
  lspRequest: (run: () => unknown) => Promise.resolve(run()),
}));
vi.mock("@/editor/lsp/files", () => ({ readManyFileLines: readFiles }));
vi.mock("@/platform/project", () => ({ useProject: { getState: () => ({ project: { root: "/p" } }) } }));

const {
  declarationKey,
  forgetInheritanceGraph,
  inheritanceGraphPaths,
  inheritanceIndex,
  invalidatePythonImports,
  projectPythonIndex,
  pythonInheritanceGraph,
  subclassMap,
  updateInheritanceGraphForChanged,
  updateInheritanceGraphForEdits,
} = await import("./inheritanceGraph");
const { moveResults } = await import("@/editor/resultPositions");
const { classAt, projectPythonHierarchy } = await import("./pythonHierarchy");

beforeEach(() => {
  readFiles.mockReset();
  readFiles.mockResolvedValue(new Map());
  openPaths.length = 0;
  calls.whole = 0;
  calls.of = [];
  moduleCalls.length = 0;
  disk = [cls("/p/base.py", "Base"), cls("/p/a.py", "Old", ["Base"])];
  live = [];
  forgetInheritanceGraph();
});

describe("inheritanceGraphPaths", () => {
  it("is null until a graph is loaded, then lists the files the graph knows", async () => {
    expect(inheritanceGraphPaths()).toBeNull();
    await pythonInheritanceGraph();
    const paths = await inheritanceGraphPaths();
    expect(paths ? [...paths].sort() : []).toEqual(["/p/a.py", "/p/base.py"]);
  });

  it("lists a module without classes a base was resolved through, also after that file was saved", async () => {
    const pkg = "/p/pkg.py";
    openPaths.push(pkg);
    disk = [cls("/p/base.py", "Base"), cls("/p/other.py", "Base"), cls("/p/a.py", "Child", ["Base"])];
    readFiles.mockImplementation(
      async (paths) =>
        new Map(paths.map((path) => [path, [path === pkg ? "from base import Base" : "from pkg import Base"]])),
    );
    const { index } = await projectPythonIndex();
    expect((await index.resolve("Base", "/p/a.py")).map((c) => c.path)).toEqual(["/p/base.py"]);
    updateInheritanceGraphForChanged([pkg]);
    const paths = await inheritanceGraphPaths();
    expect(paths?.has(pkg)).toBe(true);
    // `/p/a.py` is both a class-bearing file and an import source: listed once.
    expect(paths ? [...paths].sort() : []).toEqual(["/p/a.py", "/p/base.py", "/p/other.py", pkg]);
  });

  it("reflects classes replaced in the loaded project index", async () => {
    const project = await projectPythonIndex();
    const paths = await inheritanceGraphPaths();
    expect(paths?.has("/p/new.py")).toBe(false);
    project.index.replaceClasses("/p/new.py", [cls("/p/new.py", "New")]);
    project.index.replaceClasses("/p/base.py", []);
    expect(paths?.has("/p/new.py")).toBe(true);
    expect(paths?.has("/p/base.py")).toBe(false);
    expect(paths ? [...paths].sort() : []).toEqual(["/p/a.py", "/p/new.py"]);
  });

  it("follows a patched graph and becomes null again when forgotten", async () => {
    openPaths.push("/p/a.py");
    await pythonInheritanceGraph();
    live = [cls("/p/a.py", "New", ["Base"])];
    updateInheritanceGraphForChanged(["/p/a.py"]);
    const paths = await inheritanceGraphPaths();
    expect(paths?.has("/p/a.py")).toBe(true);
    expect(paths?.has("/p/base.py")).toBe(true);
    expect(paths ? [...paths].sort() : []).toEqual(["/p/a.py", "/p/base.py"]);
    forgetInheritanceGraph();
    expect(inheritanceGraphPaths()).toBeNull();
  });
});

describe("updateInheritanceGraphForChanged", () => {
  it("patches a saved open file's classes in, without fetching the whole graph again (#9069)", async () => {
    openPaths.push("/p/a.py");
    await pythonInheritanceGraph();
    live = [cls("/p/a.py", "Impl", ["Base"])];
    updateInheritanceGraphForChanged(["/p/a.py", "/notes.md"]);
    // The gutter and the inspections both hear the same change: it is patched once.
    updateInheritanceGraphForChanged(["/p/a.py"]);
    const graph = await pythonInheritanceGraph();
    expect(calls.whole).toBe(1);
    expect(calls.of).toEqual([["/p/a.py"]]);
    expect(graph.map((c) => c.name).sort()).toEqual(["Base", "Impl"]);
    const index = inheritanceIndex(graph, { readFiles: () => Promise.resolve(new Map()) });
    const subclasses = await subclassMap(index);
    expect([...subclasses.values()].flat().map((c) => c.name)).toEqual(["Impl"]);
  });

  it("drops the graph when a changed Python file is not open anywhere", async () => {
    openPaths.push("/p/a.py");
    await pythonInheritanceGraph();
    updateInheritanceGraphForChanged(["/p/a.py", "/p/closed.py"]);
    await pythonInheritanceGraph();
    expect(calls.whole).toBe(2);
    expect(calls.of).toEqual([]);
  });

  it("leaves the graph alone when no changed file is a Python file", async () => {
    await pythonInheritanceGraph();
    updateInheritanceGraphForChanged(["/p/readme.md"]);
    await pythonInheritanceGraph();
    expect(calls.whole).toBe(1);
    expect(calls.of).toEqual([]);
  });

  const edit = (path: string) => {
    const before = Text.of([""]);
    const changes = ChangeSet.of({ from: 0, insert: "\n" }, 0);
    moveResults([path], before, changes, changes.apply(before), { id: 1, version: null });
  };

  it.each([
    ["saved, then closed", ["save", "close", "show"], 1],
    ["shown, saved, then closed", ["show", "save", "close", "show"], 1],
    ["saved, shown, then closed", ["save", "show", "close", "show"], 1],
    ["shown, then closed without a save", ["show", "close", "show"], 2],
  ])("fetches the graph again only for unsaved classes in it: a file edited, %s", async (_name, steps, whole) => {
    openPaths.push("/p/a.py");
    await pythonInheritanceGraph();
    edit("/p/a.py");
    for (const step of steps) {
      if (step === "show") updateInheritanceGraphForEdits();
      else {
        if (step === "close") openPaths.length = 0;
        tell({ type: step === "close" ? "docClosed" : "docSaved", path: "/p/a.py" });
      }
      void pythonInheritanceGraph();
    }
    await pythonInheritanceGraph();
    expect(calls.whole).toBe(whole);
  });

  it("patches the files edited since the graph read them, without a save", async () => {
    openPaths.push("/p/a.py", "/p/base.py");
    edit("/p/base.py");
    await pythonInheritanceGraph();
    updateInheritanceGraphForEdits();
    expect(calls.of).toEqual([]);
    edit("/p/a.py");
    live = [cls("/p/a.py", "Edited", ["Base"])];
    updateInheritanceGraphForEdits();
    updateInheritanceGraphForEdits();
    const graph = await pythonInheritanceGraph();
    expect(graph.map((c) => c.name).sort()).toEqual(["Base", "Edited"]);
    expect(calls).toEqual({ whole: 1, of: [["/p/a.py"]] });
  });

  it("patches a later save of the same file again", async () => {
    openPaths.push("/p/a.py");
    await pythonInheritanceGraph();
    live = [cls("/p/a.py", "One", ["Base"])];
    updateInheritanceGraphForChanged(["/p/a.py"]);
    await pythonInheritanceGraph();
    live = [cls("/p/a.py", "Two", ["Base"])];
    updateInheritanceGraphForChanged(["/p/a.py"]);
    const graph = await pythonInheritanceGraph();
    expect(graph.map((c) => c.name).sort()).toEqual(["Base", "Two"]);
    expect(calls.of.length).toBe(2);
  });
});

describe("projectPythonIndex across a patched save", () => {
  it("keeps the index and does not re-read or re-resolve unchanged files", async () => {
    const base = cls("/p/base.py", "Base");
    const other = cls("/p/other.py", "Other", ["Base"]);
    disk = [base, other, cls("/p/a.py", "Old")];
    openPaths.push("/p/a.py");
    readFiles.mockImplementation(
      async (paths) => new Map(paths.map((path) => [path, path === other.path ? ["from base import Base"] : []])),
    );
    const project = await projectPythonIndex();
    expect((await project.subclasses()).get(declarationKey(base))).toEqual([other]);
    expect(readFiles.mock.calls.map(([paths]) => paths)).toEqual([[other.path]]);
    expect(moduleCalls).toEqual([["base", other.path]]);

    readFiles.mockClear();
    moduleCalls.length = 0;
    live = [cls("/p/a.py", "New", ["Base"])];
    updateInheritanceGraphForChanged(["/p/a.py"]);
    const patched = await projectPythonIndex();
    expect(patched.index).toBe(project.index);
    expect(patched.index.byPath.get("/p/a.py")?.map((c) => c.name)).toEqual(["New"]);
    expect(patched.index.byName.has("Old")).toBe(false);
    expect(patched.classes.map((c) => c.name).sort()).toEqual(["Base", "New", "Other"]);
    const subclasses = await patched.subclasses();
    expect(subclasses.get(declarationKey(base))?.map((c) => c.name)).toEqual(["Other", "New"]);
    expect(readFiles.mock.calls.map(([paths]) => paths)).toEqual([["/p/a.py"]]);
    expect(moduleCalls).toEqual([]);
  });

  it("drops removed and renamed classes from the maps and recomputes their subclasses", async () => {
    openPaths.push("/p/base.py");
    const base = cls("/p/base.py", "Base");
    const keep = cls("/p/base.py", "Keep", [], 5);
    const child = cls("/p/child.py", "Child", ["Base"]);
    const child2 = cls("/p/child2.py", "Child2", ["Keep"]);
    disk = [base, keep, child, child2];
    const project = await projectPythonIndex();
    expect((await project.subclasses()).get(declarationKey(base))).toEqual([child]);
    expect((await project.index.subclassesIn("/p/base.py")).get(declarationKey(base))).toEqual([child]);

    live = [cls("/p/base.py", "Renamed")];
    updateInheritanceGraphForChanged(["/p/base.py"]);
    const patched = await projectPythonIndex();
    expect(patched.index).toBe(project.index);
    expect(patched.index.byPath.get("/p/base.py")?.map((c) => c.name)).toEqual(["Renamed"]);
    expect(patched.index.byName.has("Base")).toBe(false);
    expect(patched.index.byName.has("Keep")).toBe(false);
    expect(patched.index.byName.get("Renamed")?.map((c) => c.name)).toEqual(["Renamed"]);
    expect(patched.index.byName.size).toBe(3);
    expect((await patched.index.subclassesIn("/p/base.py")).size).toBe(0);
    expect((await patched.subclasses()).size).toBe(0);
  });

  it("publishes the patched index to callers that ask before the patch settles", async () => {
    openPaths.push("/p/a.py");
    disk = [cls("/p/base.py", "Base"), cls("/p/a.py", "Old", ["Base"])];
    await projectPythonIndex();
    live = [cls("/p/a.py", "New", ["Base"])];
    updateInheritanceGraphForChanged(["/p/a.py"]);
    const patched = await projectPythonIndex();
    expect(patched.index.byName.has("Old")).toBe(false);
    expect(patched.index.byName.get("New")?.map((c) => c.name)).toEqual(["New"]);
    expect(await projectPythonIndex()).toBe(patched);
  });

  it("answers classAt from the patched hierarchy, without a separate line index", async () => {
    openPaths.push("/p/a.py");
    await projectPythonHierarchy();
    live = [cls("/p/a.py", "New", ["Base"])];
    updateInheritanceGraphForChanged(["/p/a.py"]);
    const hierarchy = await projectPythonHierarchy();
    expect(classAt(hierarchy, "/p/a.py", { line: 0, col: 0 })?.name).toBe("New");
    expect(classAt(hierarchy, "/p/base.py", { line: 0, col: 0 })?.name).toBe("Base");
    expect(classAt(hierarchy, "/p/missing.py", { line: 0, col: 0 })).toBeNull();
  });
});

it("refreshes gutter and project subclass answers when an unsaved edit retargets an import", async () => {
  const first = cls("/p/first.py", "Base");
  const second = cls("/p/second.py", "Base");
  const child = cls("/p/child.py", "Child", ["Base"]);
  disk = [first, second, child];
  readFiles.mockResolvedValue(new Map([[child.path, ["from first import Base"]]]));
  const project = await projectPythonIndex();
  const { index, subclasses } = project;

  expect((await subclasses()).get(declarationKey(first))).toEqual([child]);
  expect((await index.subclassesIn(first.path)).get(declarationKey(first))).toEqual([child]);
  expect(readFiles).toHaveBeenCalledTimes(1);

  readFiles.mockResolvedValue(new Map([[child.path, ["from second import Base"]]]));
  invalidatePythonImports(child.path);
  expect(await projectPythonIndex()).toBe(project);
  expect((await index.subclassesIn(first.path)).size).toBe(0);
  expect((await index.subclassesIn(second.path)).get(declarationKey(second))).toEqual([child]);
  const refreshed = await subclasses();
  expect(refreshed.has(declarationKey(first))).toBe(false);
  expect(refreshed.get(declarationKey(second))).toEqual([child]);
  expect(readFiles).toHaveBeenCalledTimes(2);
  expect(calls.whole).toBe(1);
});

it("keeps subclass caches when an unsaved edit does not change imports", async () => {
  const first = cls("/p/first.py", "Base");
  const child = cls("/p/child.py", "Child", ["Base"]);
  disk = [first, child];
  const before = ["from first import (", "    Base,", ")", "class Child(Base):", "    pass"];
  readFiles.mockResolvedValue(new Map([[child.path, before]]));
  const project = await projectPythonIndex();
  const { index, subclasses } = project;

  expect((await subclasses()).get(declarationKey(first))).toEqual([child]);
  expect((await index.subclassesIn(first.path)).get(declarationKey(first))).toEqual([child]);
  expect(readFiles).toHaveBeenCalledTimes(1);

  const after = ["from first import (", "    Base,", ")", "class Child(Base):", "    pass  # note"];
  invalidatePythonImports(child.path, Text.of(before), Text.of(after));
  expect(await projectPythonIndex()).toBe(project);
  expect((await index.subclassesIn(first.path)).get(declarationKey(first))).toEqual([child]);
  expect((await subclasses()).get(declarationKey(first))).toEqual([child]);
  expect(readFiles).toHaveBeenCalledTimes(1);
});

it("clears subclass caches when an unsaved edit changes imports", async () => {
  const first = cls("/p/first.py", "Base");
  const second = cls("/p/second.py", "Base");
  const child = cls("/p/child.py", "Child", ["Base"]);
  disk = [first, second, child];
  const before = ["from first import Base", "class Child(Base):"];
  readFiles.mockResolvedValue(new Map([[child.path, before]]));
  const project = await projectPythonIndex();
  const { index, subclasses } = project;

  expect((await subclasses()).get(declarationKey(first))).toEqual([child]);
  expect((await index.subclassesIn(first.path)).get(declarationKey(first))).toEqual([child]);

  const after = ["from second import Base", "class Child(Base):"];
  readFiles.mockResolvedValue(new Map([[child.path, after]]));
  invalidatePythonImports(child.path, Text.of(before), Text.of(after));
  expect(await projectPythonIndex()).toBe(project);
  expect((await index.subclassesIn(first.path)).size).toBe(0);
  expect((await index.subclassesIn(second.path)).get(declarationKey(second))).toEqual([child]);
  const refreshed = await subclasses();
  expect(refreshed.has(declarationKey(first))).toBe(false);
  expect(refreshed.get(declarationKey(second))).toEqual([child]);
  expect(readFiles).toHaveBeenCalledTimes(2);
});

it("resolves an import from an indexed package outside the module search roots", async () => {
  const source = "/workspace/repo/package/child.py";
  const base = cls("/workspace/repo/package/model.py", "Base");
  const example = cls("/workspace/repo/examples/demo.py", "Base");
  const duplicate = cls("/workspace/copy/package/model.py", "Base");
  const deps = {
    readFiles: async () => new Map([[source, ["from package.model import Base"]]]),
    moduleFile: async () => null,
  };

  expect(await inheritanceIndex([base, example], deps).resolve("Base", source)).toEqual([base]);
  expect(await inheritanceIndex([base, example, duplicate], deps).resolve("Base", source)).toEqual([]);
});

it("respects relative imports and never guesses a missing relative module from another package", async () => {
  const source = "/workspace/repo/package/sub/child.py";
  const base = cls("/workspace/repo/package/model.py", "Base");
  const other = cls("/workspace/examples/model.py", "Base");
  const init = cls("/workspace/repo/package/sub/__init__.py", "Base");
  const index = inheritanceIndex([base, other, init], {
    readFiles: async () =>
      new Map([
        [
          source,
          [
            "from ..model import Base as Parent",
            "from . import Base as Local",
            "from .examples.model import Base as Missing",
          ],
        ],
      ]),
    moduleFile: async (module, from) => {
      expect(from).toBe(source);
      if (module === "..model") return base.path;
      if (module === ".__init__") return init.path;
      return null;
    },
  });
  expect(await index.resolve("Parent", source)).toEqual([base]);
  expect(await index.resolve("Local", source)).toEqual([init]);
  expect(await index.resolve("Missing", source)).toEqual([]);
});

it("matches a nested package initializer by complete segments and honors a resolved module first", async () => {
  const source = "/workspace/repo/child.py";
  const base = cls("/workspace/repo/pkg/model/__init__.pyi", "Base");
  const other = cls("/workspace/examples/notpkg/model.py", "Base");
  const deps = { readFiles: async () => new Map([[source, ["from pkg.model import Base as Parent"]]]) };
  const resolve = (file: string | null) =>
    inheritanceIndex([base, other], { ...deps, moduleFile: async () => file }).resolve("Parent", source);
  expect(await resolve(null)).toEqual([base]);
  expect(await resolve("/workspace/pkg/model.py")).toEqual([]);
});

it.each([".model", "pkg.model"])("prefers an explicit %s alias over a unique unrelated class", async (module) => {
  const source = "/workspace/repo/pkg/child.py";
  const base = cls("/workspace/repo/pkg/model.py", "Base");
  const other = cls("/workspace/examples/demo.py", "Base");
  const unrelated = cls("/workspace/examples/unrelated.py", "Parent");
  const child = cls(source, "Child", ["Parent"]);
  const index = inheritanceIndex([base, other, unrelated, child], {
    readFiles: async () => new Map([[source, [`from ${module} import Base as Parent`]]]),
    moduleFile: async (name) => (name === ".model" ? base.path : null),
  });
  expect(await index.resolve("Parent", source)).toEqual([base]);
  expect((await index.subclasses()).get(declarationKey(base))).toEqual([child]);
  expect((await index.subclassesIn(unrelated.path)).size).toBe(0);
});

it("never substitutes a unique global class for a missing relative import and batches the reads", async () => {
  const base = cls("/workspace/examples/demo.py", "Base");
  const missing = cls("/workspace/repo/pkg/child.py", "Child", ["Base"]);
  const implicit = cls("/workspace/other.py", "Other", ["Base"]);
  const read = vi.fn(async () => new Map([[missing.path, ["from .missing import Base"]]]));
  const index = inheritanceIndex([base, missing, implicit], { readFiles: read, moduleFile: async () => null });
  expect((await index.subclasses()).get(declarationKey(base))).toEqual([implicit]);
  expect(await index.resolve("Base", missing.path)).toEqual([]);
  expect(read).toHaveBeenCalledExactlyOnceWith([missing.path, implicit.path]);
});

it("follows package re-exports and invalidates answers when an intermediate module changes", async () => {
  const base = cls("/p/pkg/model.py", "Base");
  const other = cls("/p/other.py", "Base");
  const source = "/p/child.py";
  const init = "/p/pkg/__init__.py";
  const facade = "/p/pkg/api.py";
  const files = new Map([
    [source, ["from pkg import Base, Public as Parent"]],
    [init, ["from .model import Base", "from .api import Alias as Public"]],
    [facade, ["from pkg.model import Base as Alias"]],
  ]);
  const modules = new Map([
    ["pkg", init],
    [".api", facade],
    [".model", base.path],
    ["pkg.model", base.path],
    ["other", other.path],
  ]);
  const index = inheritanceIndex([base, other], {
    readFiles: async (paths) => new Map(paths.map((path) => [path, files.get(path) ?? null])),
    moduleFile: async (name, from) => (name.startsWith(".") && from !== init ? null : (modules.get(name) ?? null)),
  });
  expect(await index.resolve("Base", source)).toEqual([base]);
  expect(await index.resolve("Parent", source)).toEqual([base]);
  files.set(facade, ["from other import Base as Alias"]);
  index.invalidateImports(facade);
  expect(await index.resolve("Parent", source)).toEqual([other]);
});

it("stops at cyclic re-exports and never guesses through star imports", async () => {
  const base = cls("/p/other.py", "Base");
  const source = "/p/child.py";
  const init = "/p/pkg/__init__.py";
  const files = new Map([
    [source, ["from pkg import Base"]],
    [init, ["from pkg import Base"]],
  ]);
  const lookup = vi.fn(async () => init);
  const index = inheritanceIndex([base], { readFiles: async () => files, moduleFile: lookup });
  expect(await index.resolve("Base", source)).toEqual([]);
  expect(lookup.mock.calls.length).toBeLessThanOrEqual(5);
  files.set(init, ["from other import *"]);
  index.invalidateImports(init);
  expect(await index.resolve("Base", source)).toEqual([]);
});
