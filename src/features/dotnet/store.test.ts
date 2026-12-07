import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildDotnet,
  cancelDotnet,
  discoveredTests,
  discoverTests,
  packageList,
  reloadDotnet,
  resetDotnet,
  selectDotnet,
  useDotnet,
} from "./store";
import { registerActions } from "@/platform/actions";
import * as platform from "@/platform/dotnet";
import { useProject } from "@/platform/project";
import { EditorService, provideEditorService, provideProjectViewSelection } from "@/workbench/contributions";

/** What the .NET tool window asked the Build window to run; each one succeeds unless `buildFails`. */
interface DotnetCommandArg {
  file: string;
  command: string;
  options: string[];
  onDone: (success: boolean) => unknown;
}
const dotnetCommands: DotnetCommandArg[] = [];
let buildFails = false;
registerActions([
  {
    id: "build.dotnetCommand",
    title: "Run dotnet build, clean or restore",
    run: async ({ arg }) => {
      const a = arg as DotnetCommandArg;
      dotnetCommands.push(a);
      await a.onDone(!buildFails);
    },
  },
]);
const ran = () => dotnetCommands.map(({ file, command, options }) => ({ file, command, options }));

afterEach(() => {
  resetDotnet();
  vi.restoreAllMocks();
  dotnetCommands.length = 0;
  buildFails = false;
});

it("recovers a project that failed the initial workspace scan", async () => {
  const project: platform.DotnetProject = {
    path: "/repo/Test.csproj",
    name: "Test",
    frameworks: ["net9.0"],
    configurations: ["Debug"],
    references: [],
    packages: [],
    test: true,
    runner: "vstest",
    adapter: "mstest",
    trx: false,
  };
  vi.spyOn(platform, "evaluateProject").mockResolvedValue(project);
  useDotnet.setState({ model: { projects: [], solutions: [], errors: [`${project.path}: failed`] } });
  await selectDotnet(project.path);
  expect(useDotnet.getState().model).toEqual({ projects: [project], solutions: [], errors: [] });
});

it("ignores an evaluation completed after switching workspaces", async () => {
  let complete!: (p: platform.DotnetProject) => void;
  vi.spyOn(platform, "evaluateProject").mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const pending = selectDotnet("/repo/Test.csproj");
  resetDotnet();
  complete({ path: "/repo/Test.csproj", frameworks: ["net9.0"] } as platform.DotnetProject);
  await pending;
  expect(useDotnet.getState().selected).toBe("");
  expect(useDotnet.getState().busy).toBe(false);
});

it("ignores an evaluation completed after cancellation", async () => {
  let complete!: (p: platform.DotnetProject) => void;
  vi.spyOn(platform, "evaluateProject").mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const pending = selectDotnet("/repo/Test.csproj");
  cancelDotnet();
  complete({ path: "/repo/Test.csproj", frameworks: ["net9.0"] } as platform.DotnetProject);
  await pending;
  expect(useDotnet.getState().selected).toBe("");
  expect(useDotnet.getState().busy).toBe(false);
  expect(useDotnet.getState().error).toBe("");
});

describe("reloading a .NET workspace", () => {
  const path = "/repo/Test.csproj";
  const project: platform.DotnetProject = {
    path,
    name: "Test",
    frameworks: ["net8.0", "net9.0"],
    configurations: ["Debug", "Release"],
    references: [],
    packages: [],
    test: true,
    runner: "vstest",
    adapter: "mstest",
    trx: false,
  };
  const previousProject = useProject.getState().project;

  beforeEach(() => {
    useProject.setState({ project: { root: "/repo" } as NonNullable<typeof previousProject> });
    useDotnet.setState({ selected: path, configuration: "Release", framework: "net9.0" });
  });

  afterEach(() => useProject.setState({ project: previousProject }));

  it("preserves the project, configuration and framework and evaluates that selection", async () => {
    const first = { ...project, path: "/repo/A.csproj" };
    const release = { ...project, frameworks: ["net10.0", "net9.0"] };
    const selected = { ...release, packages: [{ id: "ReleaseOnly", version: "1.0" }] };
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({ projects: [first, project], solutions: [] });
    const evaluate = vi
      .spyOn(platform, "evaluateProject")
      .mockImplementation(async (_path, _config, framework) => (framework === "net9.0" ? selected : release));
    await reloadDotnet();

    expect(useDotnet.getState()).toMatchObject({
      selected: path,
      configuration: "Release",
      framework: "net9.0",
      model: { projects: [first, selected] },
    });
    expect(evaluate).toHaveBeenLastCalledWith(path, "Release", "net9.0", expect.any(AbortSignal));
    await buildDotnet("build");
    expect(ran()).toEqual([
      { file: path, command: "build", options: ["--configuration", "Release", "--framework", "net9.0"] },
    ]);
    // The built project is evaluated again with the same selection.
    expect(evaluate).toHaveBeenLastCalledWith(path, "Release", "net9.0", expect.any(AbortSignal));
  });

  it("uses a supported configuration and framework when the saved choices were removed", async () => {
    const updated = { ...project, configurations: ["Profile"], frameworks: ["net10.0"] };
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({ projects: [updated], solutions: [] });
    const evaluate = vi.spyOn(platform, "evaluateProject").mockResolvedValue(updated);

    await reloadDotnet();

    expect(useDotnet.getState()).toMatchObject({ selected: path, configuration: "Profile", framework: "net10.0" });
    expect(evaluate).toHaveBeenCalledWith(path, "Profile", "", expect.any(AbortSignal));
  });

  it("keeps a supported configuration when its previously selected framework is removed", async () => {
    const release = { ...project, frameworks: ["net10.0"] };
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({ projects: [project], solutions: [] });
    vi.spyOn(platform, "evaluateProject").mockResolvedValue(release);

    await reloadDotnet();

    expect(useDotnet.getState()).toMatchObject({ selected: path, configuration: "Release", framework: "net10.0" });
  });

  it("uses the remaining project's defaults when the selected project is removed", async () => {
    const remaining = { ...project, path: "/repo/Remaining.csproj" };
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({ projects: [remaining], solutions: [] });
    const evaluate = vi.spyOn(platform, "evaluateProject");

    await reloadDotnet();

    expect(useDotnet.getState()).toMatchObject({
      selected: remaining.path,
      configuration: "Debug",
      framework: "net8.0",
    });
    expect(evaluate).not.toHaveBeenCalled();
  });
});

describe("real dotnet discovery output", () => {
  it.each([
    "The following Tests are available:\n    Passes\n    Parameterized (1)\n\nProcess finished with exit code 0",
    "The following Tests are available:\nPasses\nParameterized (1)\nTests succeeded: 'Tests.dll' [net9.0|x64]",
    "Discovering tests from Tests.dll (net10.0|x64)\nDiscovered 2 tests in assembly - Tests.dll (net10.0|x64)\n  Passes\n  Parameterized (1)\n\nDiscovered 2 tests.",
  ])("extracts names without host and runner summaries", (output) => {
    expect(discoveredTests(output)).toEqual(["Passes", "Parameterized (1)"]);
  });
  it("merges target frameworks and assemblies without duplicating names", () => {
    expect(
      discoveredTests(
        "The following Tests are available:\n    A.Tests.One\n\nThe following Tests are available:\n    A.Tests.One\n    B.Tests.Two\n",
      ),
    ).toEqual(["A.Tests.One", "B.Tests.Two"]);
  });
  it("keeps direct and transitive dependencies across frameworks", () => {
    expect(
      packageList({
        projects: [
          {
            frameworks: [
              {
                topLevelPackages: [{ id: "Direct", resolvedVersion: "1.0" }],
                transitivePackages: [{ id: "Child", resolvedVersion: "2.0" }],
              },
              { transitivePackages: [{ id: "Direct", resolvedVersion: "1.0" }] },
            ],
          },
        ],
      }),
    ).toEqual([
      { id: "Direct", version: "1.0", transitive: false, latest: undefined },
      { id: "Child", version: "2.0", transitive: true, latest: undefined },
    ]);
  });
});

describe("acting on the context before the model was ever loaded (#5635)", () => {
  const path = "/repo/src/App/App.csproj";
  const project: platform.DotnetProject = {
    path,
    name: "App",
    frameworks: ["net9.0"],
    configurations: ["Debug"],
    references: [],
    packages: [],
    test: true,
    runner: "vstest",
    adapter: "mstest",
    trx: false,
  };
  let offSelection = () => {};
  const selectInProjectView = (...paths: string[]) => {
    offSelection();
    offSelection = provideProjectViewSelection(() => paths);
  };
  const previousProject = useProject.getState().project;

  beforeEach(() => {
    useProject.setState({ project: { root: "/repo" } as NonNullable<typeof previousProject> });
    // A fresh session: the Project view shows a source file, that file is open in the editor.
    selectInProjectView("/repo/src/App/Program.cs");
    provideEditorService({ activePath: () => "/repo/src/App/Program.cs" } as unknown as EditorService);
  });

  afterEach(() => {
    offSelection();
    provideEditorService(undefined as unknown as EditorService);
    useProject.setState({ project: previousProject });
  });

  it("loads the workspace once, then builds the project of the active editor's file", async () => {
    const scan = vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({ projects: [project], solutions: [] });
    vi.spyOn(platform, "evaluateProject").mockResolvedValue(project);

    await buildDotnet("build");

    expect(scan).toHaveBeenCalledTimes(1);
    expect(ran()).toEqual([
      { file: path, command: "build", options: ["--configuration", "Debug", "--framework", "net9.0"] },
    ]);
  });

  it("shares one workspace load between concurrent context actions", async () => {
    const scan = vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({ projects: [project], solutions: [] });
    vi.spyOn(platform, "evaluateProject").mockResolvedValue(project);

    await Promise.all([buildDotnet("build"), buildDotnet("build")]);

    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("discovers the tests of the context without a loaded model", async () => {
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({ projects: [project], solutions: [] });
    const command = vi.spyOn(platform, "dotnet").mockResolvedValue("");

    await discoverTests();

    expect(command).toHaveBeenCalledWith(
      expect.arrayContaining(["--list-tests"]),
      "/repo/src/App",
      expect.any(AbortSignal),
    );
  });

  it("builds a project selected in the Project view without loading the model", async () => {
    selectInProjectView(path);
    const scan = vi.spyOn(platform, "dotnetWorkspace");

    await buildDotnet("build");

    expect(scan).not.toHaveBeenCalled();
    expect(ran()).toEqual([{ file: path, command: "build", options: ["--configuration", "Debug"] }]);
  });

  it("scans once and stays a no-op in a workspace without .NET projects", async () => {
    const scan = vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({ projects: [], solutions: [] });

    await buildDotnet("build");
    await buildDotnet("build");

    expect(scan).toHaveBeenCalledTimes(1);
    expect(ran()).toEqual([]);
  });

  it("retries the workspace load on the next action after a failed scan", async () => {
    const scan = vi
      .spyOn(platform, "dotnetWorkspace")
      .mockRejectedValueOnce(new Error("scan failed"))
      .mockResolvedValue({ projects: [project], solutions: [] });
    vi.spyOn(platform, "evaluateProject").mockResolvedValue(project);

    await buildDotnet("build");
    expect(useDotnet.getState().error).toContain("scan failed");
    expect(scan).toHaveBeenCalledTimes(1);

    await buildDotnet("build");

    expect(scan).toHaveBeenCalledTimes(2);
    expect(useDotnet.getState().error).toBe("");
    expect(ran()).toEqual([
      { file: path, command: "build", options: ["--configuration", "Debug", "--framework", "net9.0"] },
    ]);
  });
});

describe("Build, Clean and Restore run in the Build window (#7853)", () => {
  const path = "/repo/App/App.csproj";
  const project: platform.DotnetProject = {
    path,
    name: "App",
    frameworks: ["net9.0"],
    configurations: ["Debug", "Release"],
    references: [],
    packages: [],
    test: false,
    runner: "vstest",
    adapter: "mstest",
    trx: false,
  };
  beforeEach(() => {
    useDotnet.setState({
      model: { projects: [project], solutions: [], errors: [] },
      selected: path,
      configuration: "Release",
      framework: "net9.0",
    });
  });

  it("builds a whole solution with the chosen configuration and evaluates no project after it", async () => {
    const evaluate = vi.spyOn(platform, "evaluateProject");
    const command = vi.spyOn(platform, "dotnet");

    await buildDotnet("build", "/repo/Big.sln");
    await buildDotnet("clean", "/repo/Big.slnx");

    expect(ran()).toEqual([
      { file: "/repo/Big.sln", command: "build", options: ["--configuration", "Release"] },
      { file: "/repo/Big.slnx", command: "clean", options: ["--configuration", "Release"] },
    ]);
    expect(evaluate).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    expect(useDotnet.getState().output).toBe("");
  });

  it("audits after a restore that succeeded, and neither evaluates nor audits after a failure", async () => {
    const evaluate = vi.spyOn(platform, "evaluateProject").mockResolvedValue(project);
    const audit = vi.fn(async () => {});

    buildFails = true;
    await buildDotnet("restore", path, audit);
    expect(ran()).toEqual([{ file: path, command: "restore", options: ["-p:Configuration=Release"] }]);
    expect(evaluate).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();

    buildFails = false;
    await buildDotnet("restore", path, audit);
    expect(evaluate).toHaveBeenCalledWith(path, "Release", "net9.0", expect.any(AbortSignal));
    expect(audit).toHaveBeenCalledWith(path);
  });
});
