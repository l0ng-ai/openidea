import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as platform from "@/platform/dotnet";
import { setLocale } from "@/platform/i18n";
import type { FileMatch } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { useProjectViewRoots } from "@/workbench/contributions";
import { cancelDotnet, reloadDotnet, resetDotnet, useDotnet } from "./store";
import { activateTree } from "./tree";

const mocks = vi.hoisted(() => ({
  /** The file index's answers, by query. */
  findFiles: vi.fn<(query: string, limit: number) => Promise<{ status: "ok"; data: FileMatch[] }>>(),
  indexStatus: vi.fn<() => Promise<{ status: "ok"; data: { indexing: boolean; files: number; symbols: number } }>>(),
  readText: vi.fn<(path: string) => Promise<{ status: "ok"; data: string }>>(),
  /** `onIdeEvent` subscriptions, to fire backend events from the tests. */
  events: new Map<string, (event: unknown) => void>(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      findFiles: mocks.findFiles,
      indexStatus: mocks.indexStatus,
      fsReadText: mocks.readText,
    },
    onIdeEvent: (type: string, callback: (event: unknown) => void) => {
      mocks.events.set(type, callback);
      return () => mocks.events.delete(type);
    },
  };
});

const project = (path: string, name: string): platform.DotnetProject => ({
  path,
  name,
  frameworks: ["net9.0"],
  configurations: ["Debug"],
  references: [],
  packages: [],
  test: false,
  runner: "vstest",
  adapter: "mstest",
  trx: false,
});

const match = (path: string): FileMatch => ({ path, relPath: path, score: 1, indices: [] });
/** What the file index answers for every query (the gate unions and filters the hits by extension). */
const indexed = (paths: string[]) => mocks.findFiles.mockResolvedValue({ status: "ok", data: paths.map(match) });
const indexing = (state: boolean) =>
  mocks.indexStatus.mockResolvedValue({ status: "ok", data: { indexing: state, files: 3, symbols: 30 } });
/** The gate's check has completed: one `findFiles` per query, one `indexStatus`. */
const gateChecked = () =>
  vi.waitFor(() => {
    expect(mocks.findFiles).toHaveBeenCalledTimes(5);
    expect(mocks.indexStatus).toHaveBeenCalledTimes(1);
  });
const indexSettled = () =>
  mocks.events.get("indexState")?.({ type: "indexState", indexing: false, files: 4, symbols: 40 });

describe("the .NET solution tree", () => {
  const previousProject = useProject.getState().project;
  let dispose = () => {};

  beforeEach(() => {
    vi.clearAllMocks();
    useProject.setState({ project: { root: "/repo" } as NonNullable<typeof previousProject> });
    indexed([]);
    indexing(false);
  });
  afterEach(async () => {
    dispose();
    resetDotnet();
    useProject.setState({ project: previousProject });
    vi.restoreAllMocks();
    await setLocale("en");
  });

  const rootIds = () => [...useProjectViewRoots.getState().roots.keys()];
  const dotnetRoots = () =>
    rootIds().filter((id) => id.startsWith("dotnetSolution:") || id.startsWith("dotnetProject:"));

  it("registers one solution group per solution with a logical project node per project", async () => {
    indexed(["/repo/App.sln"]);
    const scan = vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [
        project("/repo/src/App/App.csproj", "App"),
        project("/repo/tests/App.Tests/App.Tests.csproj", "App.Tests"),
      ],
      solutions: [
        {
          path: "/repo/App.sln",
          projects: ["/repo/src/App/App.csproj", "/repo/tests/App.Tests/App.Tests.csproj"],
        },
      ],
    });
    dispose = activateTree();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetSolution:/repo/App.sln"));
    // The gate starts the one shared scan once, not per root or per subscription.
    expect(scan).toHaveBeenCalledTimes(1);
    const solution = useProjectViewRoots.getState().roots.get("dotnetSolution:/repo/App.sln")!;
    expect([solution.label, solution.icon, solution.detail, solution.view, solution.beforeProject]).toEqual([
      "App",
      "project-solution",
      "2 projects",
      "solution",
      true,
    ]);
    expect(solution.children?.map((c) => [c.label, c.path, c.menuPath, c.file, c.excludeNames, c.icon])).toEqual([
      ["App", "/repo/src/App", "/repo/src/App/App.csproj", undefined, ["bin", "obj"], "project-csharp"],
      [
        "App.Tests",
        "/repo/tests/App.Tests",
        "/repo/tests/App.Tests/App.Tests.csproj",
        undefined,
        ["bin", "obj"],
        "project-csharp",
      ],
    ]);
    // The group node's context menu is its `.sln`'s (#7421).
    expect(solution.menuPath).toBe("/repo/App.sln");
  });

  it("shows the solution as read from its file while MSBuild evaluates the projects", async () => {
    indexed(["/repo/App.sln"]);
    let finish!: (model: platform.DotnetWorkspace) => void;
    const solution = { path: "/repo/App.sln", projects: ["/repo/App/App.csproj"] };
    vi.spyOn(platform, "dotnetWorkspace").mockImplementation(
      (_root, _signal, onSolutions) =>
        new Promise((resolve) => {
          onSolutions?.([solution]);
          finish = resolve;
        }),
    );
    dispose = activateTree();
    await vi.waitFor(() => expect(dotnetRoots()).toEqual(["dotnetSolution:/repo/App.sln"]));
    const early = useProjectViewRoots.getState().roots.get("dotnetSolution:/repo/App.sln")!;
    expect(early.children!.map((p) => [p.label, p.path, p.children])).toEqual([["App", "/repo/App", undefined]]);
    finish({
      projects: [{ ...project("/repo/App/App.csproj", "App"), packages: [{ id: "Serilog", version: "4.0.0" }] }],
      solutions: [solution],
    });
    await vi.waitFor(() =>
      expect(
        useProjectViewRoots.getState().roots.get("dotnetSolution:/repo/App.sln")!.children![0]!.children?.[0]?.label,
      ).toBe("Dependencies"),
    );
  });

  it("drops the solutions of a scan that failed or was cancelled", async () => {
    const solution = { path: "/repo/App.sln", projects: ["/repo/App/App.csproj"] };
    const scan = vi.spyOn(platform, "dotnetWorkspace").mockImplementation(async (_root, _signal, onSolutions) => {
      onSolutions?.([solution]);
      throw new Error("MSBuild failed");
    });
    await reloadDotnet();
    expect(useDotnet.getState()).toMatchObject({ discovered: [], error: "Error: MSBuild failed" });
    scan.mockImplementation(
      (_root, signal, onSolutions) =>
        new Promise((_resolve, reject) => {
          onSolutions?.([solution]);
          signal?.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    const cancelled = reloadDotnet();
    expect(useDotnet.getState().discovered).toEqual([solution]);
    cancelDotnet();
    await cancelled;
    expect(useDotnet.getState().discovered).toEqual([]);
  });

  it("keeps a loaded model's solutions out of `discovered` while it is scanned again", async () => {
    const solution = { path: "/repo/App.sln", projects: ["/repo/App/App.csproj"] };
    const loaded = { projects: [project("/repo/App/App.csproj", "App")], solutions: [solution] };
    const scan = vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue(loaded);
    await reloadDotnet();
    let finish!: (model: platform.DotnetWorkspace) => void;
    scan.mockImplementation(
      (_root, _signal, onSolutions) =>
        new Promise((resolve) => {
          onSolutions?.([solution]);
          finish = resolve;
        }),
    );
    const again = reloadDotnet();
    expect(useDotnet.getState().discovered).toEqual([]);
    finish(loaded);
    await again;
  });

  it("lists a solution's other MSBuild projects (an .esproj frontend) as folder nodes too (#9255)", async () => {
    indexed(["/repo/aspnuxt.slnx"]);
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [project("/repo/server/server.csproj", "server")],
      solutions: [
        { path: "/repo/aspnuxt.slnx", projects: ["/repo/client/client.esproj", "/repo/server/server.csproj"] },
      ],
    });
    dispose = activateTree();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetSolution:/repo/aspnuxt.slnx"));
    const solution = useProjectViewRoots.getState().roots.get("dotnetSolution:/repo/aspnuxt.slnx")!;
    expect(solution.children?.map((c) => [c.label, c.path, c.menuPath, c.icon])).toEqual([
      ["client", "/repo/client", "/repo/client/client.esproj", "project-dotnet"],
      ["server", "/repo/server", "/repo/server/server.csproj", "project-csharp"],
    ]);
  });

  it("lists a project's packages, projects, frameworks and analyzers under Dependencies", async () => {
    indexed(["/repo/App.sln"]);
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [
        {
          ...project("/repo/App/App.csproj", "App"),
          packages: [{ id: "Newtonsoft.Json", version: "13.0.3" }],
          references: ["/repo/Lib/Lib.csproj"],
          frameworkReferences: ["Microsoft.NETCore.App"],
          analyzers: ["Analyzers.dll"],
        },
        project("/repo/Lib/Lib.csproj", "Lib"),
      ],
      solutions: [{ path: "/repo/App.sln", projects: ["/repo/App/App.csproj", "/repo/Lib/Lib.csproj"] }],
    });
    dispose = activateTree();
    await vi.waitFor(() => expect(dotnetRoots()).toHaveLength(1));
    const [app, lib] = useProjectViewRoots.getState().roots.get("dotnetSolution:/repo/App.sln")!.children!;
    expect(lib!.children).toBeUndefined();
    const deps = app!.children!;
    expect(deps.map((d) => d.label)).toEqual(["Dependencies"]);
    expect(deps[0]!.children!.map((g) => [g.label, g.children!.map((c) => [c.label, c.detail ?? ""])])).toEqual([
      ["Packages", [["Newtonsoft.Json", "13.0.3"]]],
      ["Projects", [["Lib", ""]]],
      ["Frameworks", [["Microsoft.NETCore.App", ""]]],
      ["Analyzers", [["Analyzers.dll", ""]]],
    ]);
    // A project reference names its project: opening it selects that project's row, as in Rider.
    expect(deps[0]!.children![1]!.children!.map((c) => c.target)).toEqual(["/repo/Lib/Lib.csproj"]);
    // Rider's Dependencies menu: Manage NuGet Packages for the project that owns the node (#10983).
    expect(deps[0]!.menuItems).toEqual([
      { kind: "action", action: "dotnet.managePackages", arg: "/repo/App/App.csproj" },
    ]);
  });

  it("nests solution folders with their projects and solution items under the solution", async () => {
    indexed(["/repo/App.sln"]);
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [project("/repo/src/libs/Core/Core.csproj", "Core"), project("/repo/App/App.csproj", "App")],
      solutions: [
        {
          path: "/repo/App.sln",
          projects: ["/repo/src/libs/Core/Core.csproj", "/repo/App/App.csproj"],
          folders: [
            { path: ["src"], files: ["/repo/README.md"], projects: [] },
            { path: ["src", "libs"], files: [], projects: ["/repo/src/libs/Core/Core.csproj"] },
            { path: ["empty"], files: [], projects: [] },
          ],
        },
      ],
    });
    dispose = activateTree();
    await vi.waitFor(() => expect(dotnetRoots()).toHaveLength(1));
    type Shape = { label: string; file?: boolean; path?: string; children?: readonly Shape[] };
    const shape = (e: Shape): unknown =>
      e.children ? [e.label, e.children.map(shape)] : [e.label, e.file ? "file" : e.path ? "dir" : "node"];
    const solution = useProjectViewRoots.getState().roots.get("dotnetSolution:/repo/App.sln")!;
    expect(solution.children!.map(shape)).toEqual([
      ["empty", []],
      [
        "src",
        [
          ["libs", [["Core", "dir"]]],
          ["README.md", "file"],
        ],
      ],
      ["App", "dir"],
    ]);
    // As Rider: a badged folder icon, and the projects of the folder and its subfolders after its name.
    const [empty, src] = solution.children!;
    expect([src!.icon, src!.detail, src!.children![0]!.detail, empty!.detail]).toEqual([
      "project-solution-folder",
      "1 project",
      "1 project",
      undefined,
    ]);
    expect(solution.detail).toBe("2 projects");
    // Add New Project… of a nested folder names the folder by its whole path (#11989).
    const arg = { solution: "/repo/App.sln", folder: ["src", "libs"] };
    expect(src!.children![0]!.menuItems).toEqual([
      expect.objectContaining({ action: "dotnet.solution.newProject", arg }),
      expect.objectContaining({ action: "dotnet.solution.newFolder", arg }),
      { kind: "separator" },
      expect.objectContaining({ action: "dotnet.solution.renameFolder", arg }),
      expect.objectContaining({ action: "dotnet.solution.removeFolder", arg }),
    ]);
  });

  it("sorts folders, then projects, then files by name, as Rider, case breaking a tie", async () => {
    indexed(["/repo/App.sln"]);
    const paths = [
      "/repo/web/web.csproj",
      "/repo/Web/Web.csproj",
      "/repo/App10/App10.csproj",
      "/repo/api/api.csproj",
      "/repo/App9/App9.csproj",
    ];
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: paths.map((path) => project(path, path.split("/")[2]!)),
      solutions: [
        {
          path: "/repo/App.sln",
          projects: [...paths, "/repo/Lib/Lib.csproj"],
          folders: [
            { path: ["Zeta"], files: ["/repo/b.txt", "/repo/A.txt"], projects: ["/repo/Lib/Lib.csproj"] },
            { path: ["alpha"], files: [], projects: [] },
          ],
        },
      ],
    });
    dispose = activateTree();
    await vi.waitFor(() => expect(dotnetRoots()).toHaveLength(1));
    const solution = useProjectViewRoots.getState().roots.get("dotnetSolution:/repo/App.sln")!;
    expect(solution.children!.map((e) => e.label)).toEqual(["alpha", "Zeta", "api", "App9", "App10", "Web", "web"]);
    expect(solution.children![1]!.children!.map((e) => e.label)).toEqual(["Lib", "A.txt", "b.txt"]);
  });

  it("lists a solution that only has folders", async () => {
    indexed(["/repo/App.sln"]);
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [],
      solutions: [
        { path: "/repo/App.sln", projects: [], folders: [{ path: ["Items"], files: ["/repo/a.txt"], projects: [] }] },
      ],
    });
    dispose = activateTree();
    await vi.waitFor(() => expect(dotnetRoots()).toHaveLength(1));
  });

  it("follows the solution folders of a file that changes on disk", async () => {
    indexed(["/repo/App.slnx"]);
    const solution = platform.parseSolution("/repo/App.slnx", '<Solution><Folder Name="/a/" /></Solution>');
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({ projects: [], solutions: [solution] });
    dispose = activateTree();
    const folders = () => [...useProjectViewRoots.getState().roots.values()][0]?.children?.map((c) => c.label);
    await vi.waitFor(() => expect(folders()).toEqual(["a"]));

    let text = '<Solution><Folder Name="/b/" /></Solution>';
    mocks.readText.mockImplementation(async () => ({ status: "ok", data: text }));
    const changed = () =>
      mocks.events.get("fsChanged")!({ type: "fsChanged", created: [], modified: ["/repo/App.slnx"], removed: [] });
    changed();
    await vi.waitFor(() => expect(folders()).toEqual(["b"]));

    // Another project needs MSBuild: the model stays whole until the next scan.
    text = '<Solution><Folder Name="/c/" /><Project Path="New.csproj" /></Solution>';
    changed();
    await vi.waitFor(() => expect(mocks.readText).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(folders()).toEqual(["b"]);
  });

  it("names the solution as Rider does, its project count translated", async () => {
    indexed(["/repo/App.sln"]);
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [project("/repo/src/App/App.csproj", "App")],
      solutions: [{ path: "/repo/App.sln", projects: ["/repo/src/App/App.csproj"] }],
    });
    await setLocale("zh");
    dispose = activateTree();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetSolution:/repo/App.sln"));
    const solution = useProjectViewRoots.getState().roots.get("dotnetSolution:/repo/App.sln")!;
    expect([solution.label, solution.detail]).toEqual(["App", "1 个项目"]);
  });

  it("counts the projects in Russian with its plural forms", async () => {
    const counts = [1, 2, 5, 21];
    const paths = (n: number) => Array.from({ length: n }, (_, i) => `/repo/s${n}/P${i}/P${i}.csproj`);
    indexed(counts.map((n) => `/repo/S${n}.sln`));
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: counts.flatMap((n) => paths(n).map((path, i) => project(path, `P${i}`))),
      solutions: counts.map((n) => ({ path: `/repo/S${n}.sln`, projects: paths(n) })),
    });
    await setLocale("ru");
    dispose = activateTree();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetSolution:/repo/S21.sln"));
    const detail = (n: number) => useProjectViewRoots.getState().roots.get(`dotnetSolution:/repo/S${n}.sln`)!.detail;
    expect(counts.map(detail)).toEqual(["1 проект", "2 проекта", "5 проектов", "21 проект"]);
  });

  it("registers standalone projects as Solution view roots of their own", async () => {
    indexed(["/repo/App.csproj"]);
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [project("/repo/App.csproj", "App")],
      solutions: [],
    });
    dispose = activateTree();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetProject:/repo/App.csproj"));
    const alone = useProjectViewRoots.getState().roots.get("dotnetProject:/repo/App.csproj")!;
    expect([
      alone.label,
      alone.path,
      alone.menuPath,
      alone.file,
      alone.beforeProject,
      alone.view,
      alone.icon,
      alone.excludeNames,
    ]).toEqual(["App", "/repo", "/repo/App.csproj", undefined, true, "solution", "project-csharp", ["bin", "obj"]]);
    expect(alone.children).toBeUndefined();
  });

  it("lists only a project's items and its linked files, as Rider does", async () => {
    indexed(["/repo/App.csproj"]);
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [
        {
          ...project("/repo/App.csproj", "App"),
          itemNames: ["Program.cs", "Options"],
          linkedItems: [{ path: "/shared/stylecop.json", link: "stylecop.json" }],
        },
      ],
      solutions: [],
    });
    dispose = activateTree();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetProject:/repo/App.csproj"));
    const alone = useProjectViewRoots.getState().roots.get("dotnetProject:/repo/App.csproj")!;
    expect(alone.includeNames).toEqual(["Program.cs", "Options"]);
    expect(alone.excludeNames).toEqual(["bin", "obj"]);
    expect(alone.children?.map((c) => [c.label, c.path, c.file])).toEqual([
      ["stylecop.json", "/shared/stylecop.json", true],
    ]);
  });

  it("lists solutions in subfolders and a lone project as a root only at a content root", async () => {
    indexed([
      "/repo/App.sln",
      "/repo/services/Billing/Billing.sln",
      "/repo/tools/Gen/Gen.csproj",
      "/repo/Orphan.csproj",
    ]);
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [
        project("/repo/src/App/App.csproj", "App"),
        project("/repo/services/Billing/Api/Api.csproj", "Api"),
        project("/repo/tools/Gen/Gen.csproj", "Gen"),
        project("/repo/Orphan.csproj", "Orphan"),
      ],
      solutions: [
        { path: "/repo/App.sln", projects: ["/repo/src/App/App.csproj"] },
        { path: "/repo/services/Billing/Billing.sln", projects: ["/repo/services/Billing/Api/Api.csproj"] },
      ],
    });
    dispose = activateTree();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetSolution:/repo/App.sln"));
    expect(dotnetRoots()).toEqual([
      "dotnetSolution:/repo/App.sln",
      "dotnetSolution:/repo/services/Billing/Billing.sln",
      "dotnetProject:/repo/Orphan.csproj",
    ]);
    for (const id of dotnetRoots()) expect(useProjectViewRoots.getState().roots.get(id)?.view).toBe("solution");
  });

  it("hides a project outside every solution when it is not at a content root", async () => {
    indexed(["/repo/App.sln", "/repo/tests/App.Tests/App.Tests.csproj"]);
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [
        project("/repo/src/App/App.csproj", "App"),
        project("/repo/tests/App.Tests/App.Tests.csproj", "App.Tests"),
      ],
      solutions: [{ path: "/repo/App.sln", projects: ["/repo/src/App/App.csproj"] }],
    });
    dispose = activateTree();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetSolution:/repo/App.sln"));
    expect(dotnetRoots()).toEqual(["dotnetSolution:/repo/App.sln"]);
  });

  it("discovers a Unity project's generated solutions and projects in the Solution view", async () => {
    useProject.setState({
      project: {
        root: "/game",
        unity: {
          editorVersion: "6000.0.62f1",
          solutions: ["Game.sln"],
          projects: ["Assembly-CSharp.csproj"],
          package: "installed",
        },
      } as unknown as NonNullable<typeof previousProject>,
    });
    // Unity's generated files can be ignored by the file index; the metadata still starts the scan.
    indexed([]);
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [project("/game/Assembly-CSharp.csproj", "Assembly-CSharp")],
      solutions: [{ path: "/game/Game.sln", projects: ["/game/Assembly-CSharp.csproj"] }],
    });
    dispose = activateTree();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetSolution:/game/Game.sln"));
    const solution = useProjectViewRoots.getState().roots.get("dotnetSolution:/game/Game.sln")!;
    expect([solution.label, solution.view]).toEqual(["Game", "solution"]);
    expect(solution.children?.map((c) => [c.label, c.menuPath])).toEqual([
      ["Assembly-CSharp", "/game/Assembly-CSharp.csproj"],
    ]);
  });

  it("treats each workspace member folder as a content root", async () => {
    useProject.setState({
      project: { root: "/ws/.state", workspace: { projects: ["/ws/api", "/ws/web"] } } as unknown as NonNullable<
        typeof previousProject
      >,
    });
    indexed(["/ws/api/Api.sln"]);
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [project("/ws/api/src/Api.csproj", "Api"), project("/ws/web/legacy/Legacy.csproj", "Legacy")],
      solutions: [{ path: "/ws/api/Api.sln", projects: ["/ws/api/src/Api.csproj"] }],
    });
    dispose = activateTree();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetSolution:/ws/api/Api.sln"));
    expect(dotnetRoots()).toEqual(["dotnetSolution:/ws/api/Api.sln"]);
  });

  it("scans nested fixtures without showing a discovery row, even on failure", async () => {
    indexed(["/repo/fixtures/Calc.slnx", "/repo/fixtures/csharp-app/Orders.csproj"]);
    const scan = deferred<platform.DotnetWorkspace>();
    vi.spyOn(platform, "dotnetWorkspace").mockReturnValue(scan.promise);
    dispose = activateTree();

    await vi.waitFor(() => expect(useDotnet.getState().busy).toBe(true));
    expect(rootIds()).not.toContain("dotnetDiscovery");
    scan.reject(new Error("fixture scan failed"));
    await vi.waitFor(() => expect(useDotnet.getState().error).toContain("fixture scan failed"));
    expect(rootIds()).not.toContain("dotnetDiscovery");
  });

  it("shows discovery when indexing reveals a workspace member's top-level solution", async () => {
    useProject.setState({
      project: { root: "/ws/.state", workspace: { projects: ["/ws/api"] } } as unknown as NonNullable<
        typeof previousProject
      >,
    });
    indexed(["/ws/api/fixtures/App.csproj"]);
    indexing(true);
    const scan = deferred<platform.DotnetWorkspace>();
    const discover = vi.spyOn(platform, "dotnetWorkspace").mockReturnValue(scan.promise);
    dispose = activateTree();

    await vi.waitFor(() => expect(useDotnet.getState().busy).toBe(true));
    expect(rootIds()).not.toContain("dotnetDiscovery");
    indexed(["/ws/api/fixtures/App.csproj", "/ws/api/Api.sln"]);
    indexing(false);
    indexSettled();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetDiscovery"));
    expect(discover).toHaveBeenCalledTimes(1);
    scan.resolve({ projects: [], solutions: [] });
    await vi.waitFor(() => expect(rootIds()).not.toContain("dotnetDiscovery"));
  });

  it("registers nothing while the workspace model is empty", async () => {
    indexed(["/repo/App.sln"]);
    vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({ projects: [], solutions: [] });
    dispose = activateTree();
    await vi.waitFor(() => expect(useDotnet.getState().busy).toBe(false));
    expect(dotnetRoots()).toEqual([]);
    // Idle and empty also means no state placeholder: the root hides entirely.
    expect(useProjectViewRoots.getState().roots.get("dotnetDiscovery")).toBeUndefined();
  });

  it("shows a scanning placeholder while the shared scan runs", async () => {
    indexed(["/repo/App.sln"]);
    let resolveScan!: (model: platform.DotnetWorkspace) => void;
    vi.spyOn(platform, "dotnetWorkspace").mockImplementation(
      () => new Promise<platform.DotnetWorkspace>((resolve) => (resolveScan = resolve)),
    );
    dispose = activateTree();
    await gateChecked();
    // The model is still loading: one placeholder root carries the state as grey detail text.
    await vi.waitFor(() => expect(useDotnet.getState().busy).toBe(true));
    const loading = useProjectViewRoots.getState().roots.get("dotnetDiscovery")!;
    expect([loading.label, loading.detail, loading.view]).toEqual([".NET", "Scanning…", "solution"]);
    expect(loading.children).toBeUndefined();
    // Once the scan lands, the placeholder gives way to the discovered roots.
    resolveScan({
      projects: [project("/repo/src/App/App.csproj", "App")],
      solutions: [{ path: "/repo/App.sln", projects: ["/repo/src/App/App.csproj"] }],
    });
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetSolution:/repo/App.sln"));
    expect(useProjectViewRoots.getState().roots.get("dotnetDiscovery")).toBeUndefined();
  });

  it("shows a scan-failed placeholder when discovery fails", async () => {
    indexed(["/repo/App.sln"]);
    const scan = vi.spyOn(platform, "dotnetWorkspace").mockRejectedValue(new Error("dotnet not found"));
    dispose = activateTree();
    // The failure shows where discovery lives; the store's retry-on-next-use behaviour is untouched.
    await vi.waitFor(() => {
      const failed = useProjectViewRoots.getState().roots.get("dotnetDiscovery");
      expect([failed?.label, failed?.detail]).toEqual([".NET", "Scan failed"]);
    });
    expect(useDotnet.getState().busy).toBe(false);
    // A retry (a context action or the NuGet window calling the shared scan) replaces it.
    scan.mockResolvedValue({
      projects: [project("/repo/App.csproj", "App")],
      solutions: [],
    });
    await reloadDotnet();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetProject:/repo/App.csproj"));
    expect(useProjectViewRoots.getState().roots.get("dotnetDiscovery")).toBeUndefined();
  });

  it("shows the state text through the tx template", async () => {
    await setLocale("zh");
    indexed(["/repo/App.sln"]);
    let settleScan!: (model: platform.DotnetWorkspace | Error) => void;
    vi.spyOn(platform, "dotnetWorkspace").mockImplementation(
      () =>
        new Promise<platform.DotnetWorkspace>((resolve, reject) => {
          settleScan = (model) => (model instanceof Error ? reject(model) : resolve(model));
        }),
    );
    dispose = activateTree();
    await vi.waitFor(() => expect(useDotnet.getState().busy).toBe(true));
    expect(useProjectViewRoots.getState().roots.get("dotnetDiscovery")!.detail).toBe("正在扫描…");
    settleScan(new Error("boom"));
    await vi.waitFor(() =>
      expect(useProjectViewRoots.getState().roots.get("dotnetDiscovery")!.detail).toBe("扫描失败"),
    );
  });

  it("does not scan a workspace whose index holds no .NET files", async () => {
    const scan = vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({ projects: [], solutions: [] });
    dispose = activateTree();
    await gateChecked();
    expect(scan).not.toHaveBeenCalled();
    expect(useDotnet.getState().busy).toBe(false);
    expect(dotnetRoots()).toEqual([]);
    // Nothing was armed either: an index settle later must not rescan.
    indexSettled();
    expect(scan).not.toHaveBeenCalled();
  });

  it("retries the gate once when indexing finishes", async () => {
    const scan = vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [project("/repo/App.csproj", "App")],
      solutions: [],
    });
    // Fresh open: the index is still building and has no .NET files yet.
    indexed([]);
    indexing(true);
    dispose = activateTree();
    await gateChecked();
    expect(scan).not.toHaveBeenCalled();
    // Indexing finished, and now the projects are there: the one retry scans.
    indexed(["/repo/App.csproj"]);
    indexing(false);
    indexSettled();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetProject:/repo/App.csproj"));
    expect(scan).toHaveBeenCalledTimes(1);
    // A further settle after the retry must not scan again.
    indexSettled();
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("retries the gate when the project opened before its first index pass started", async () => {
    const scan = vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [project("/repo/App.csproj", "App")],
      solutions: [],
    });
    indexed([]);
    mocks.indexStatus.mockResolvedValue({ status: "ok", data: { indexing: false, files: 0, symbols: 0 } });
    dispose = activateTree();
    await gateChecked();
    expect(scan).not.toHaveBeenCalled();
    indexed(["/repo/App.csproj"]);
    indexing(false);
    indexSettled();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetProject:/repo/App.csproj"));
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("re-registers in place when the model changes", async () => {
    indexed(["/repo/App.sln"]);
    const scan = vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({
      projects: [project("/repo/src/App/App.csproj", "App")],
      solutions: [{ path: "/repo/App.sln", projects: ["/repo/src/App/App.csproj"] }],
    });
    dispose = activateTree();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetSolution:/repo/App.sln"));
    scan.mockResolvedValue({
      projects: [project("/repo/src/App/App.csproj", "App"), project("/repo/lib/Lib/Lib.csproj", "Lib")],
      solutions: [{ path: "/repo/App.sln", projects: ["/repo/src/App/App.csproj", "/repo/lib/Lib/Lib.csproj"] }],
    });
    await reloadDotnet();
    const solution = useProjectViewRoots.getState().roots.get("dotnetSolution:/repo/App.sln")!;
    expect(solution.children?.map((c) => c.label)).toEqual(["App", "Lib"]);
    expect(rootIds().filter((id) => id.startsWith("dotnetSolution:"))).toHaveLength(1);
  });

  it("ignores index results from a project that has already closed", async () => {
    const oldIndex = deferred<{ status: "ok"; data: FileMatch[] }>();
    mocks.findFiles.mockReturnValue(oldIndex.promise);
    const discover = vi.spyOn(platform, "dotnetWorkspace").mockResolvedValue({ projects: [], solutions: [] });
    dispose = activateTree();
    await gateChecked();

    indexed([]);
    useProject.setState({ project: { root: "/other" } as NonNullable<typeof previousProject> });
    await vi.waitFor(() => expect(mocks.findFiles).toHaveBeenCalledTimes(10));
    oldIndex.resolve({ status: "ok", data: [match("/repo/App.sln")] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(discover).not.toHaveBeenCalled();
  });

  it("clears the roots and gates each project open once", async () => {
    const scan = vi.spyOn(platform, "dotnetWorkspace").mockImplementation(async (root: string) => ({
      projects: [project(`${root}/App.csproj`, "App")],
      solutions: [],
    }));
    indexed(["/repo/App.csproj", "/other/App.csproj"]);
    dispose = activateTree();
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetProject:/repo/App.csproj"));
    expect(scan).toHaveBeenCalledTimes(1);
    // As the feature does on a project switch: reset the model, then the tree follows.
    resetDotnet();
    useProject.setState({ project: { root: "/other" } as NonNullable<typeof previousProject> });
    expect(dotnetRoots()).toEqual([]);
    await vi.waitFor(() => expect(rootIds()).toContain("dotnetProject:/other/App.csproj"));
    expect(scan).toHaveBeenCalledTimes(2);
  });
});
