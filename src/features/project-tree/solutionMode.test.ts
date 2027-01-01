import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo } from "@/bindings";
import { useProject } from "@/platform/project";
import { registerProjectViewRoot } from "@/workbench/contributions";
import { activate } from "./index";

vi.mock("@/workbench/messages", () => ({
  confirm: async () => true,
  confirmChecked: async () => ({ checked: false }),
  ask: async () => ({ button: "cancel", checked: false }),
}));

const { MemoryFs, setProjectFsForTests } = await import("./fs");
const {
  VIEW_MODES,
  currentModel,
  expandSolutionRoots,
  initProjectTree,
  modeShows,
  setViewMode,
  setViewOption,
  showSolutionOnFirstOpen,
  useProjectTree,
} = await import("./store");
const { registerProjectActions, selectInProjectView, selectInTargets } = await import("./actions");
const { getAction, isActionEnabled } = await import("@/platform/actions");

/** What the .NET feature registers for `/p/Shop.sln` with one project in `/p/Api`. */
const SOLUTION = {
  id: "dotnetSolution:/p/Shop.sln",
  label: "Shop",
  detail: "1 project",
  icon: "project-solution",
  menuPath: "/p/Shop.sln",
  beforeProject: true,
  view: "solution" as const,
  children: [
    {
      id: "dotnetProject:/p/Api/Api.csproj",
      label: "Api",
      icon: "project-csharp",
      path: "/p/Api",
      menuPath: "/p/Api/Api.csproj",
      excludeNames: ["bin", "obj"],
    },
  ],
};

describe("Solution pane", () => {
  let disposers: Array<() => void> = [];
  beforeEach(() => {
    localStorage.clear();
    setProjectFsForTests(
      new MemoryFs(
        {
          "/p/Shop.sln": "x",
          "/p/README.md": "x",
          "/p/Api/Api.csproj": "x",
          "/p/Api/Program.cs": "x",
          "/p/Api/bin/Debug/Api.dll": "x",
          "/data/scratches/query.sql": "x",
        },
        "/p",
      ),
      "/p",
    );
    initProjectTree("/p", "shop");
  });
  afterEach(() => {
    setViewMode("project");
    disposers.forEach((d) => d());
    disposers = [];
    useProject.setState({ project: null });
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  const labels = () => currentModel().roots.map((r) => r.label);
  /** The panes of Select In › Project View. */
  const solutionLabels = () =>
    selectInTargets("/p/Api/Program.cs").flatMap((i) =>
      ("submenu" in i && i.submenu ? i.submenu : []).map((p) => ("label" in p ? p.label : "")),
    );

  it("exists only in a .NET project", () => {
    setViewMode("solution");
    expect(useProjectTree.getState().mode).toBe("project");
    expect(solutionLabels()).not.toContain("Solution");
    useProjectTree.setState({ dotnet: true });
    setViewMode("solution");
    expect(useProjectTree.getState().mode).toBe("solution");
    expect(solutionLabels()).toContain("Solution");
    expect(VIEW_MODES.map(([id]) => id)).toContain("solution");
  });

  it("lists only the solution, its projects without bin and obj", () => {
    disposers.push(registerProjectViewRoot(SOLUTION));
    // The Solution roots live in the Solution pane, not above the file tree.
    expect(labels()).toEqual(["shop"]);
    useProjectTree.setState({ dotnet: true });
    setViewMode("solution");
    expect(labels()).toEqual(["Shop"]);
    expect(currentModel().roots[0]!.detail).toBe("1 project");
    expect(modeShows("/p/Api/Program.cs")).toBe(true);
    expect(modeShows("/p/Api/bin/Debug/Api.dll")).toBe(false);
    expect(modeShows("/p/README.md")).toBe(false);
    expect(modeShows("/p/README.md", "project")).toBe(true);
  });

  it("lists bin and obj with Show All Files, as Rider", () => {
    disposers.push(registerProjectViewRoot(SOLUTION));
    useProjectTree.setState({ dotnet: true });
    setViewMode("solution");
    expect(modeShows("/p/Api/bin/Debug/Api.dll")).toBe(false);
    setViewOption("showAllFiles", true);
    expect(modeShows("/p/Api/bin/Debug/Api.dll")).toBe(true);
    setViewOption("showAllFiles", false);
    expect(modeShows("/p/Api/bin/Debug/Api.dll")).toBe(false);
  });

  it("opens the solution on a first open, once its roots are registered", () => {
    useProjectTree.setState({ dotnet: true });
    setViewMode("solution");
    expect(useProjectTree.getState().expanded.size).toBe(0);
    disposers.push(registerProjectViewRoot(SOLUTION));
    expandSolutionRoots();
    const root = currentModel().roots[0]!.key;
    expect(useProjectTree.getState().expanded.has(root)).toBe(true);
  });

  it("lists the Scratches and Database Consoles roots after the solution", () => {
    disposers.push(registerProjectViewRoot(SOLUTION));
    disposers.push(
      registerProjectViewRoot({
        id: "scratches",
        label: "Scratches",
        icon: "scratches",
        path: "/data/scratches",
        scope: "scratches",
      }),
    );
    useProjectTree.setState({ dotnet: true });
    setViewMode("solution");
    expandSolutionRoots();
    expect(labels()).toEqual(["Shop", "Scratches"]);
    // Opened on a first open: the solution, not Scratches.
    expect([...useProjectTree.getState().expanded]).not.toContain("/data/scratches");
    expect(modeShows("/data/scratches/query.sql")).toBe(true);
    expect(selectInProjectView("/data/scratches/query.sql", false)).toBe(true);
    expect(useProjectTree.getState().mode).toBe("solution");
    // Show Scratches and Consoles off hides them here too.
    setViewOption("showScratches", false);
    try {
      expect(labels()).toEqual(["Shop"]);
      expect(modeShows("/data/scratches/query.sql")).toBe(false);
    } finally {
      setViewOption("showScratches", true);
    }
  });

  it("keeps the remembered Solution pane while a project's roots are read", () => {
    useProjectTree.setState({ dotnet: true });
    setViewMode("solution");
    initProjectTree("/q", "other");
    expect(useProjectTree.getState()).toMatchObject({ mode: "solution", dotnet: null });
  });

  it("keeps the remembered Solution pane when contributed roots register before the .NET scan answers", () => {
    useProjectTree.setState({ dotnet: true });
    setViewMode("solution");
    // Reopening resets the scan state to unknown (`dotnet: null`) while keeping the remembered pane.
    initProjectTree("/p", "shop");
    expect(useProjectTree.getState()).toMatchObject({ mode: "solution", dotnet: null });
    useProject.setState({
      project: {
        root: "/p",
        name: "shop",
        trusted: true,
        isGit: false,
        settings: {} as ProjectInfo["settings"],
      } as ProjectInfo,
    });
    disposers.push(activate());
    // Scratches/Consoles can register before the .NET solution roots exist.
    disposers.push(registerProjectViewRoot({ id: "test:scratches", label: "Scratches and Consoles", icon: "folder" }));
    expect(useProjectTree.getState().mode).toBe("solution");
    expect(localStorage.getItem("openidea.projectTree.mode")).toBe(JSON.stringify("solution"));
    // When the scan answers that this is a .NET project, the remembered Solution pane stays.
    useProjectTree.setState({ dotnet: true });
    expect(useProjectTree.getState().mode).toBe("solution");
  });

  it("opens on the first open of a .NET project, not again after the user picked Project", () => {
    useProjectTree.setState({ dotnet: true });
    showSolutionOnFirstOpen();
    expect(useProjectTree.getState().mode).toBe("solution");
    setViewMode("project");
    // Reopening the project: the roots are read again and `dotnet` turns true once more.
    initProjectTree("/p", "shop");
    useProjectTree.setState({ dotnet: true });
    showSolutionOnFirstOpen();
    expect(useProjectTree.getState().mode).toBe("project");
  });

  it("does not open in a project whose solution was already shown in another pane", () => {
    useProjectTree.setState({ dotnet: true });
    setViewMode("openFiles");
    showSolutionOnFirstOpen();
    expect(useProjectTree.getState().mode).toBe("openFiles");
    setViewMode("project");
    showSolutionOnFirstOpen();
    expect(useProjectTree.getState().mode).toBe("project");
  });

  it("lists Unreal in Select In only in an Unreal project", () => {
    expect(solutionLabels()).not.toContain("Unreal");
    initProjectTree("/p", "shop", null, null, { engine: null });
    expect(solutionLabels()).toContain("Unreal");
    expect(solutionLabels()).not.toContain("Unity");
  });

  it("enables Show All Files only in the Solution pane", () => {
    disposers.push(registerProjectActions());
    const action = getAction("project.option.showAllFiles")!;
    expect(isActionEnabled(action)).toBe(false);
    useProjectTree.setState({ dotnet: true });
    setViewMode("solution");
    expect(isActionEnabled(action)).toBe(true);
  });

  it("leaves the Solution pane to an engine pane", () => {
    useProjectTree.setState({ dotnet: true });
    setViewMode("solution");
    initProjectTree("/p", "shop", null, {
      editorVersion: "6000.0",
      solutions: ["Shop.sln"],
      projects: [],
      package: "installed",
    });
    expect(useProjectTree.getState().mode).toBe("unity");
  });
});
