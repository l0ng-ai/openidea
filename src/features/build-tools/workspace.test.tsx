import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { BuildModel, ProjectInfo, RunConfig } from "@/platform/ipc";
import { executeAction, registerAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  notifications,
  provideNotificationService,
  registerBuildNodeMenuProvider,
  registerMenuSlotItem,
  type BuildNodeContext,
} from "@/workbench/contributions";
import { MavenView, GradleView } from "./BuildToolView";
import { activate } from "./index";
import {
  buildNodeContext,
  type BuildNode,
  expandableKeys,
  gradleChildren,
  gradleRoots,
  mavenChildren,
  mavenRoots,
  profileKey,
} from "./model";
import { executeBuildLine } from "./runAnything";
import {
  loadModel,
  noteExternalBuildChange,
  PROFILE_RELOAD_DELAY_MS,
  resetBuild,
  setProfile,
  syncTool,
  useBuild,
} from "./store";

const mocks = vi.hoisted(() => ({ model: vi.fn(), sync: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    call: (value: unknown) => value,
    commands: {
      ...real.commands,
      buildModel: mocks.model,
      runConfigs: () => Promise.resolve([]),
      buildSync: mocks.sync,
      cancelRequest: () => Promise.resolve(),
    },
  };
});
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: unknown = null;
  },
}));

const members = ["/projects/first", "/projects/second"];
const model: BuildModel = {
  maven: {
    syncedAt: 1,
    stale: false,
    syncError: null,
    profiles: members.map((projectRoot) => ({ id: "local", activeByDefault: false, projectRoot })),
    projects: members.map((projectRoot) => ({
      projectRoot,
      pom: `${projectRoot}/pom.xml`,
      dir: projectRoot,
      groupId: "example",
      artifactId: "app",
      version: "1",
      packaging: "jar",
      displayName: projectRoot.split("/").pop()!,
      parent: null,
      modules: [],
      aggregated: false,
      plugins: [],
      dependencies: [],
      profiles: ["local"],
      javaVersion: null,
      sourceEncoding: null,
      command: `${projectRoot}/mvnw`,
      options: [],
      env: {},
    })),
  },
  gradle: members.map((dir) => ({
    dir,
    command: `${dir}/gradlew`,
    env: {},
    javaVersion: null,
    syncedAt: 1,
    stale: false,
    syncError: null,
    projects: [
      {
        path: ":",
        name: dir.split("/").pop()!,
        dir,
        buildFile: `${dir}/build.gradle`,
        tasks: [{ name: "test", group: "verification", description: null }],
      },
    ],
  })),
};
let dispose: () => void;
beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  resetBuild();
  useProject.setState({
    project: {
      root: "/workspace",
      trusted: true,
      workspace: { version: 1, name: "Workspace", projects: members },
    } as ProjectInfo,
  });
  setContext("projectOpen", true);
  setContext("workspaceOpen", true);
  mocks.model.mockResolvedValue(model);
  mocks.sync.mockResolvedValue(model);
  await act(async () => {
    dispose = activate();
  });
});
afterEach(() => {
  dispose();
  resetBuild();
  useProject.setState({ project: null });
  setContext("projectOpen", false);
  setContext("workspaceOpen", false);
  vi.useRealTimers();
});

it("keeps a module distinct from the same POM linked as its own workspace project", () => {
  const maven = model.maven!;
  const [first, second] = maven.projects;
  const parent = { ...first!, modules: [second!.pom] };
  const module = { ...second!, projectRoot: parent.projectRoot, aggregated: true };
  const linked = { ...maven, projects: [parent, second!, module] };
  const roots = mavenRoots(linked);
  const children = (node: BuildNode) => mavenChildren(node, linked, []) ?? [];
  const projects = roots.filter((node) => node.kind === "mavenProject");
  const nested = children(projects[0]!).find((node) => node.kind === "mavenProject");
  expect(nested?.project).toBe(module);
  const keys: string[] = [];
  const visit = (node: BuildNode) => {
    keys.push(node.key);
    children(node).forEach(visit);
  };
  roots.forEach(visit);
  expect(new Set(keys).size).toBe(keys.length);
});

it("lists linked Maven projects and keeps duplicate profile choices and goal directories independent", async () => {
  const maven = model.maven!;
  const roots = mavenRoots(maven);
  act(() =>
    useBuild.setState((s) => ({
      expanded: { ...s.expanded, maven: expandableKeys(roots, (n) => mavenChildren(n, maven, [])) },
    })),
  );
  render(<MavenView />);
  expect(screen.getAllByText("first")).toHaveLength(2);
  expect(screen.getAllByText("second")).toHaveLength(2);
  const profiles = screen.getAllByRole("checkbox", { name: "local" });
  expect(profiles).toHaveLength(2);
  vi.useFakeTimers();
  await act(async () => {
    fireEvent.click(profiles[1]!);
  });
  expect(profiles[0]).not.toBeChecked();
  expect(profiles[1]).toBeChecked();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(PROFILE_RELOAD_DELAY_MS);
  });
  expect(mocks.sync).toHaveBeenCalledWith(
    "maven",
    expect.any(Number),
    false,
    ["local"],
    members[1],
    expect.anything(),
    false,
    false,
  );
  const runs: { config: RunConfig; select?: boolean }[] = [];
  const off = registerAction({
    id: "run.runConfig",
    title: "Run",
    hidden: true,
    run: ({ arg }) => {
      runs.push(arg as { config: RunConfig; select?: boolean });
    },
  });
  await act(async () => {
    fireEvent.doubleClick(screen.getAllByText("validate")[1]!);
  });
  expect(executeBuildLine("maven", "validate", maven.projects[0]!.pom)).toBe(true);
  off();
  expect(runs[0]!.config).toMatchObject({
    cwd: members[1],
    command: `${members[1]}/mvnw`,
    args: ["validate", "-Plocal"],
  });
  expect(runs[1]!.config).toMatchObject({ cwd: members[0], command: `${members[0]}/mvnw`, args: ["validate"] });
  // IDEA parity: running a goal from the tool window leaves the selected configuration alone.
  expect(runs.every((r) => r.select === false)).toBe(true);
});

it("reloads all Maven members with their own profile choices", async () => {
  vi.useFakeTimers();
  setProfile(model.maven!.profiles[0]!, true);
  setProfile(model.maven!.profiles[1]!, true);
  await vi.advanceTimersByTimeAsync(PROFILE_RELOAD_DELAY_MS);
  expect(mocks.sync.mock.calls.map((c) => [c[3], c[4]])).toEqual([
    [["local"], members[0]],
    [["local"], members[1]],
  ]);
  mocks.sync.mockClear();
  useBuild.setState((s) => ({
    settings: {
      ...s.settings,
      maven: { ...s.settings.maven, profiles: { [profileKey(model.maven!.profiles[1]!)]: true } },
    },
  }));
  await syncTool("maven");
  expect(mocks.sync.mock.calls.map((c) => [c[3], c[4]])).toEqual([
    [[], members[0]],
    [["local"], members[1]],
  ]);
});

it("asks only the last member of a Reload All for its model and keeps that one", async () => {
  const stale: BuildModel = { ...model, maven: { ...model.maven!, syncError: "an earlier member's model" } };
  // A server before `skipModel` returns every model: only the last one may land.
  for (const first of [null, stale]) {
    const fresh: BuildModel = { ...model };
    mocks.sync.mockClear();
    mocks.sync.mockResolvedValueOnce(first).mockResolvedValueOnce(fresh);
    // oxlint-disable-next-line no-await-in-loop -- each case reloads on its own
    await syncTool("maven");
    expect(mocks.sync.mock.calls.map((c) => [c[4], c[6]])).toEqual([
      [members[0], true],
      [members[1], false],
    ]);
    expect(useBuild.getState().model).toBe(fresh);
  }

  // An attached primary project (no `projectRoot`) reloads every member, as before.
  const attached: BuildModel = {
    ...model,
    maven: {
      ...model.maven!,
      projects: model.maven!.projects.map((p, i) => ({ ...p, projectRoot: i ? p.projectRoot : null })),
    },
  };
  useBuild.setState({ model: attached });
  mocks.sync.mockClear();
  mocks.sync.mockResolvedValue(attached);
  await syncTool("maven");
  expect(mocks.sync.mock.calls.map((c) => [c[4], c[6]])).toEqual([
    [null, false],
    [members[1], false],
  ]);

  // A scoped reload counts only the members it sends; with the attached primary it keeps every reply.
  for (const [base, stale, sent] of [
    [model, [members[0]!], [[members[0], false]]],
    [
      attached,
      ["/workspace", members[1]!],
      [
        ["/workspace", false],
        [members[1], false],
      ],
    ],
  ] as const) {
    const fresh: BuildModel = { ...base };
    useBuild.setState({ model: base });
    mocks.sync.mockClear();
    mocks.sync.mockResolvedValue(fresh);
    // oxlint-disable-next-line no-await-in-loop -- each case reloads on its own
    await syncTool("maven", null, stale);
    expect(mocks.sync.mock.calls.map((c) => [c[4], c[6]])).toEqual(sent);
    expect(useBuild.getState().model).toBe(fresh);
  }

  // A scoped reload that leaves the attached primary out keeps every reply too.
  const third = "/projects/third";
  const three: BuildModel = {
    ...attached,
    maven: {
      ...attached.maven!,
      projects: [
        ...attached.maven!.projects,
        { ...attached.maven!.projects[1]!, projectRoot: third, pom: `${third}/pom.xml`, dir: third },
      ],
    },
  };
  useBuild.setState({ model: three });
  mocks.sync.mockClear();
  mocks.sync.mockResolvedValue(three);
  await syncTool("maven", null, [members[1]!, third]);
  expect(mocks.sync.mock.calls.map((c) => [c[4], c[6]])).toEqual([
    [members[1], false],
    [third, false],
  ]);
});

it("shows and runs duplicate Gradle tasks with each member's wrapper and refresh directory", async () => {
  const roots = gradleRoots(model.gradle ?? []);
  act(() =>
    useBuild.setState((s) => ({
      expanded: {
        ...s.expanded,
        gradle: expandableKeys(roots, (n) => gradleChildren(n, model.gradle ?? [], [], "/workspace")),
      },
    })),
  );
  render(<GradleView />);
  const runs: RunConfig[] = [];
  const off = registerAction({
    id: "run.runConfig",
    title: "Run",
    hidden: true,
    run: ({ arg }) => {
      runs.push((arg as { config: RunConfig }).config);
    },
  });
  await act(async () => {
    fireEvent.doubleClick(screen.getAllByText("test")[1]!);
  });
  off();
  expect(runs[0]).toMatchObject({ cwd: members[1], command: `${members[1]}/gradlew`, args: ["test"] });
  await syncTool("gradle", members[1]);
  expect(mocks.sync).toHaveBeenCalledWith(
    "gradle",
    expect.any(Number),
    false,
    [],
    members[1],
    expect.anything(),
    false,
    false,
  );
});

it("refreshes availability after workspace membership changes and does not load untrusted windows", async () => {
  mocks.model.mockResolvedValue({ maven: null, gradle: [] });
  await loadModel();
  expect(useBuild.getState().model).toEqual({ maven: null, gradle: [] });
  mocks.model.mockClear();
  act(() => useProject.setState({ project: { ...useProject.getState().project!, trusted: false } }));
  await loadModel();
  expect(mocks.model).not.toHaveBeenCalled();
  expect(useBuild.getState().model).toBeNull();
});

it("generates sources in each project, then reloads so generated folders become source folders", async () => {
  const runs: { config: RunConfig; onExit: (code: number | null, stopped: boolean) => void }[] = [];
  const off = registerAction({
    id: "run.runConfig",
    title: "Run",
    hidden: true,
    run: ({ arg }) => void runs.push(arg as (typeof runs)[number]),
  });
  try {
    mocks.sync.mockClear();
    const done = executeAction("maven.generateSources");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    expect(runs[0]!.config).toMatchObject({ args: ["generate-sources"], cwd: members[0] });
    // One project at a time; the reload waits for the last one.
    runs[0]!.onExit(0, false);
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(runs[1]!.config.cwd).toBe(members[1]);
    expect(mocks.sync).not.toHaveBeenCalled();
    runs[1]!.onExit(1, false);
    await done;
    await vi.waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(2));

    // One project from its context menu; stopping it skips the reload.
    runs.length = 0;
    mocks.sync.mockClear();
    const one = executeAction("maven.generateSources", { pom: `${members[1]}/pom.xml` });
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    expect(runs[0]!.config.cwd).toBe(members[1]);
    runs[0]!.onExit(null, true);
    await one;
    expect(runs).toHaveLength(1);
    expect(mocks.sync).not.toHaveBeenCalled();
  } finally {
    off();
  }
});

it("describes the nodes of a project to contributed menus with absolute paths", () => {
  const root = "/projects/first";
  const maven = {
    ...model.maven!.projects[0]!,
    projectRoot: null,
    pom: "core/pom.xml",
    dir: "core",
    artifactId: "core",
  };
  const describe = (node: BuildNode) => buildNodeContext(node, root, [maven]);
  const expected = {
    tool: "maven",
    projectDir: `${root}/core`,
    projectFile: `${root}/core/pom.xml`,
    projectPath: null,
  };
  expect(describe({ kind: "mavenProject", key: "p", project: maven })).toEqual({
    ...expected,
    kind: "project",
    name: "core",
  });
  expect(describe({ kind: "phase", key: "i", project: maven, phase: "install" })).toEqual({
    ...expected,
    kind: "phase",
    name: "install",
  });
  // Another workspace member's paths are absolute already.
  expect(describe({ kind: "lifecycle", key: "l", project: model.maven!.projects[1]! })).toMatchObject({
    name: "lifecycle",
    projectDir: "/projects/second",
    projectFile: "/projects/second/pom.xml",
  });
  expect(describe({ kind: "profiles", key: "x" })).toBeNull();

  const build = model.gradle![0]!;
  const app = { ...build.projects[0]!, path: ":app", name: "app", dir: "app", buildFile: null, tasks: [] };
  expect(describe({ kind: "gradleProject", key: "g", build, project: app })).toEqual({
    tool: "gradle",
    kind: "project",
    name: "app",
    projectDir: `${root}/app`,
    projectFile: null,
    projectPath: ":app",
  });
});

it("offers contributed entries in the Maven context menu and toolbar with the selected node", async () => {
  useProject.setState({ project: { root: members[0] } as ProjectInfo });
  useBuild.setState({ model, loading: false, error: null });
  const seen: BuildNodeContext[][] = [];
  const run = vi.fn();
  const offs = [
    registerBuildNodeMenuProvider((_, nodes) => {
      seen.push([...nodes]);
      return [{ label: "Check Project", run: () => {} }];
    }),
    registerAction({ id: "test.check", title: "Check", run: ({ arg }) => run(arg) }),
    registerMenuSlotItem("maven.toolbar", {
      action: "test.check",
      label: "Check",
      when: "buildNodeKind == 'project' && buildSelectionCount == 1",
    }),
  ];
  try {
    render(<MavenView />);
    expect(screen.queryByRole("button", { name: "Check" })).toBeNull();
    const row = screen.getByRole("treeitem", { name: "second" });
    fireEvent.contextMenu(row);
    expect(seen.at(-1)).toMatchObject([{ tool: "maven", kind: "project", projectDir: "/projects/second" }]);
    act(() => row.focus());
    fireEvent.mouseDown(row);
    fireEvent.click(row);
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    expect(JSON.parse(run.mock.calls[0]![0] as string).nodes).toMatchObject([{ projectDir: "/projects/second" }]);
  } finally {
    act(() => offs.forEach((off) => off()));
  }
});

it("takes back a missing POM, without Maven, when the Java classpath changes", async () => {
  const classpathChanged = () => emitLocalIdeEvent({ type: "lspRefresh", server: 1, kind: "javaClasspath" });
  const settle = () => act(() => vi.advanceTimersByTimeAsync(1000));
  const missingPoms = [{ dependency: "x:lib:9", modules: ["first"] }];
  const missing = { ...model, maven: { ...model.maven!, missingPoms } };
  const found = { ...model, maven: { ...model.maven!, missingPoms: [] } };
  const reported = () => useBuild.getState().model?.maven?.missingPoms;
  const previousNotifications = notifications();
  const expire = vi.fn();
  provideNotificationService({ notify: vi.fn(), expire });
  vi.useFakeTimers();
  await settle();
  mocks.model.mockClear();
  mocks.sync.mockClear();
  classpathChanged();
  await settle();
  expect(mocks.model).not.toHaveBeenCalled();

  act(() => useBuild.setState({ model: missing }));
  // A wrong version is still missing after the first read; the second finds the artifact.
  mocks.model.mockResolvedValueOnce(missing).mockResolvedValueOnce(found);
  for (let i = 0; i < 5; i++) classpathChanged();
  await settle();
  expect(mocks.model).toHaveBeenCalledTimes(1);
  expect(reported()).toEqual(missingPoms);
  expect(expire).not.toHaveBeenCalled();
  classpathChanged();
  await settle();
  expect(reported()).toEqual([]);
  expect(expire).toHaveBeenCalledExactlyOnceWith("build-sync-maven");
  classpathChanged();
  await settle();
  expect(mocks.model).toHaveBeenCalledTimes(2);
  expect(mocks.sync).not.toHaveBeenCalled();

  // The artifact arrives while Maven runs, after Maven looked for it.
  let finish!: (result: BuildModel) => void;
  mocks.sync.mockReturnValueOnce(new Promise((resolve) => (finish = resolve))).mockResolvedValue(missing);
  mocks.model.mockResolvedValue(found);
  void syncTool("maven");
  await settle();
  classpathChanged();
  await settle();
  expect(mocks.model).toHaveBeenCalledTimes(2);
  finish(missing);
  await settle();
  expect(mocks.model).toHaveBeenCalledTimes(3);
  expect(reported()).toEqual([]);
  provideNotificationService(previousNotifications);
});

it("leaves an outside change to its own reload when a missing POM is taken back", async () => {
  vi.useFakeTimers();
  const missingPoms = [{ dependency: "x:lib:9", modules: ["first"] }];
  const missing = { ...model, maven: { ...model.maven!, missingPoms } };
  await act(() => vi.advanceTimersByTimeAsync(1000));
  act(() => useBuild.setState({ model: missing }));
  mocks.sync.mockClear();
  mocks.model.mockResolvedValue({ ...missing, maven: { ...missing.maven, missingPoms: [], stale: true } });
  noteExternalBuildChange();
  emitLocalIdeEvent({ type: "lspRefresh", server: 1, kind: "javaClasspath" });
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(mocks.sync).not.toHaveBeenCalled();
  expect(useBuild.getState().model?.maven).toMatchObject({ missingPoms: [], stale: false });
  await act(() => loadModel());
  expect(mocks.sync).toHaveBeenCalled();
});
