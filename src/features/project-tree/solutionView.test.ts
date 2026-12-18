import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerProjectViewRoot } from "@/workbench/contributions";
import { MemoryFs, setProjectFsForTests } from "./fs";
import {
  currentModel,
  initProjectTree,
  loadDir,
  modeShows,
  revealPath,
  setViewMode,
  solutionViewAvailable,
  useProjectTree,
} from "./store";

const SOLUTION_ROOT = {
  id: "dotnetSolution:/p/App.sln",
  label: "Solution 'App'",
  icon: "project-dotnet",
  menuPath: "/p/App.sln",
  view: "solution" as const,
  generated: true,
  order: -200,
  children: [
    {
      id: "dotnetProject:/p/src/App/App.csproj",
      label: "App",
      icon: "project-dotnet",
      menuPath: "/p/src/App/App.csproj",
      children: [
        {
          id: "dependencies",
          label: "Dependencies",
          icon: "library",
          children: [
            {
              id: "packages",
              label: "Packages",
              icon: "package",
              children: [{ label: "Serilog", detail: "4.0.0", icon: "package", leaf: true }],
            },
            {
              id: "projects",
              label: "Projects",
              icon: "project-dotnet",
              children: [
                {
                  id: encodeURIComponent("/p/src/Core/Core.csproj"),
                  label: "Core",
                  icon: "project-dotnet",
                  leaf: true,
                },
              ],
            },
          ],
        },
      ],
    },
    { label: "README.md", icon: "file", path: "/p/README.md", file: true },
  ],
};

describe("Solution view", () => {
  let disposeRoot = () => {};

  beforeEach(async () => {
    localStorage.clear();
    setProjectFsForTests(
      new MemoryFs(
        {
          "/p/App.sln": "x",
          "/p/README.md": "readme",
          "/p/src/App/App.csproj": "<Project />",
          "/p/src/App/Program.cs": "class Program {}",
          "/p/src/App/obj/project.assets.json": "{}",
        },
        "/p",
      ),
      "/p",
    );
    initProjectTree("/p", "acme");
    disposeRoot = registerProjectViewRoot(SOLUTION_ROOT);
  });

  afterEach(() => {
    disposeRoot();
    setViewMode("project");
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  it("moves the logical solutions, projects and dependencies out of the file views into Solution", async () => {
    expect(solutionViewAvailable()).toBe(true);
    await loadDir("/p");
    expect(currentModel().roots.map((r) => r.label)).toEqual(["acme"]);
    expect(
      currentModel()
        .children.get("/p")
        ?.map((n) => n.label),
    ).toEqual(["src", "App.sln", "README.md"]);

    setViewMode("solution");
    expect(useProjectTree.getState().mode).toBe("solution");
    const model = currentModel();
    expect(model.roots.map((r) => [r.label, r.group, r.menuPath])).toEqual([["Solution 'App'", true, "/p/App.sln"]]);
    const solution = model.roots[0]!;
    const children = model.children.get(solution.key)!;
    expect(children.map((n) => [n.label, n.dir, n.path])).toEqual([
      ["App", true, `\0group:dotnetSolution:/p/App.sln/dotnetProject:/p/src/App/App.csproj`],
      ["README.md", false, "/p/README.md"],
    ]);
    const app = children[0]!;
    expect(app.menuPath).toBe("/p/src/App/App.csproj");
    const deps = model.children.get(app.key)!;
    expect(deps.map((n) => n.label)).toEqual(["Dependencies"]);
    const groups = model.children.get(deps[0]!.key)!;
    expect(groups.map((n) => n.label)).toEqual(["Packages", "Projects"]);
    const packages = model.children.get(groups[0]!.key)!;
    expect(packages.map((n) => [n.label, n.detail])).toEqual([["Serilog", "4.0.0"]]);
    const projects = model.children.get(groups[1]!.key)!;
    expect(projects.map((n) => n.label)).toEqual(["Core"]);
    // The physical project folder and its files are not embedded under the Solution project.
    const labels = [...model.byKey.values()].map((n) => n.label);
    expect(labels).not.toContain("Program.cs");
    expect(labels).not.toContain("obj");
    expect(model.keyOfPath.has("/p/src/App/Program.cs")).toBe(false);

    setViewMode("projectFiles");
    expect(currentModel().roots.map((r) => r.label)).toEqual(["acme"]);
    expect(currentModel().byKey.has(app.key)).toBe(false);
  });

  it("reveals solution item files and C# decompiled symbols through the logical hierarchy", () => {
    setViewMode("solution");
    expect(modeShows("/p/README.md")).toBe(true);
    expect(modeShows("/p/src/App/Program.cs")).toBe(false);
    expect(revealPath("/p/README.md")).toBe(true);
    expect(useProjectTree.getState().revealRequest?.path).toBe("/p/README.md");
    expect(useProjectTree.getState().expanded.size).toBeGreaterThan(0);

    expect(revealPath("csharp:/p/src/App/App.csproj/decompiled/Serilog.Log.cs", false)).toBe(true);
    const key = useProjectTree.getState().revealRequest?.path;
    expect(key).toBeDefined();
    expect(currentModel().byKey.get(key!)?.label).toBe("Serilog");
  });

  it("keeps non-C# projects without solutions on their existing view", () => {
    disposeRoot();
    expect(solutionViewAvailable()).toBe(false);
    setViewMode("solution");
    expect(useProjectTree.getState().mode).toBe("project");
    initProjectTree("/plain", "Plain");
    expect(currentModel().roots.map((r) => r.label)).toEqual(["Plain"]);
    expect(solutionViewAvailable()).toBe(false);
  });
});
