import { beforeEach, describe, expect, it, vi } from "vitest";

// The live editor registry and the IPC layer are mocked: tests count graph fetches.
const openPaths: string[] = [];
let navInheritanceCalls = 0;
vi.mock("@/editor/api", () => ({ openEditorPaths: () => openPaths }));
vi.mock("@/platform/ipc", () => ({
  commands: {
    navInheritance: () => {
      navInheritanceCalls++;
      return Promise.resolve([]);
    },
    navResolveModule: () => Promise.resolve(null),
  },
}));
vi.mock("@/editor/lsp/lsp", () => ({
  lspRequest: (run: () => unknown) => Promise.resolve(run()),
}));
vi.mock("@/editor/lsp/files", () => ({ readManyFileLines: () => Promise.resolve(new Map()) }));
vi.mock("@/platform/project", () => ({ useProject: { getState: () => ({ project: { root: "/p" } }) } }));

const { forgetInheritanceGraphForChanged, pythonInheritanceGraph } = await import("./inheritanceGraph");

beforeEach(() => {
  openPaths.length = 0;
  navInheritanceCalls = 0;
  forgetInheritanceGraphForChanged(["/p/zzz.py"]);
});

describe("forgetInheritanceGraphForChanged", () => {
  it("keeps the graph when every changed Python file is an open document (a save, #9069)", async () => {
    openPaths.push("/p/a.py");
    await pythonInheritanceGraph();
    forgetInheritanceGraphForChanged(["/p/a.py", "/notes.md"]);
    await pythonInheritanceGraph();
    expect(navInheritanceCalls).toBe(1);
  });

  it("drops the graph when a changed Python file is not open anywhere", async () => {
    openPaths.push("/p/a.py");
    await pythonInheritanceGraph();
    forgetInheritanceGraphForChanged(["/p/other.py"]);
    await pythonInheritanceGraph();
    expect(navInheritanceCalls).toBe(2);
  });

  it("drops the graph when changed Python files mix open and closed paths", async () => {
    openPaths.push("/p/a.py");
    await pythonInheritanceGraph();
    forgetInheritanceGraphForChanged(["/p/a.py", "/p/closed.py"]);
    await pythonInheritanceGraph();
    expect(navInheritanceCalls).toBe(2);
  });

  it("keeps the graph when no changed file is a Python file", async () => {
    await pythonInheritanceGraph();
    forgetInheritanceGraphForChanged(["/p/readme.md", "/p/notes.txt"]);
    await pythonInheritanceGraph();
    expect(navInheritanceCalls).toBe(1);
  });
});
