import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ClassInheritance } from "@/platform/ipc";

// The live editor registry and the IPC layer are mocked: tests count graph fetches.
const openPaths: string[] = [];
const cls = (path: string, name: string, bases: string[] = []): ClassInheritance =>
  ({ path, line: 0, col: 0, name, bases }) as ClassInheritance;
let disk: ClassInheritance[] = [];
let live: ClassInheritance[] = [];
const readFiles = vi.fn(async () => new Map<string, string[]>());
const calls = { whole: 0, of: [] as string[][] };
vi.mock("@/editor/api", () => ({ openEditorPaths: () => openPaths }));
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
    navResolveModule: (name: string) => Promise.resolve(`/p/${name}.py`),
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
  inheritanceIndex,
  invalidatePythonImports,
  projectPythonIndex,
  pythonInheritanceGraph,
  subclassMap,
  updateInheritanceGraphForChanged,
} = await import("./inheritanceGraph");

beforeEach(() => {
  readFiles.mockReset();
  readFiles.mockResolvedValue(new Map());
  openPaths.length = 0;
  calls.whole = 0;
  calls.of = [];
  disk = [cls("/p/base.py", "Base"), cls("/p/a.py", "Old", ["Base"])];
  live = [];
  forgetInheritanceGraph();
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
