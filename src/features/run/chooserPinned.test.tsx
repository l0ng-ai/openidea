import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const ipc = vi.hoisted(() => ({ runConfigs: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: ipc,
}));

import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { useWebConnection } from "@/platform/webBridge";
import { cocos } from "@/test/cocos";
import { cmakeConfigName } from "./cmake";
import { buildRows, ConfigChooserOverlay } from "./ConfigChooser";
import { loadConfigs, resetRuns, selectConfig, toggleAllConfigurations, togglePinned, useRun } from "./store";

const config = (id: string, kind = "npm"): RunConfig => ({
  id,
  name: id,
  kind,
  command: "run",
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
});
const configs = [config("build"), config("serve"), config("App", "application")];

beforeEach(() => {
  resetRuns();
  localStorage.clear();
  useProject.setState({ project: { root: "/pinned" } as never });
  ipc.runConfigs.mockImplementation(async () => ({ status: "ok", data: configs }));
});
afterEach(() => {
  cleanup();
  useProject.setState({ project: null });
});

const names = (rows: ReturnType<typeof buildRows>) =>
  rows.map((r) =>
    r.type === "section"
      ? r.label
        ? `[${r.label}]`
        : "---"
      : r.type === "config"
        ? cmakeConfigName(r.config)
        : r.type === "all"
          ? `all ${r.count}${r.expanded ? " v" : " >"}`
          : r.type,
  );

it("lists pinned configurations first, in pin order, and not again in their group", () => {
  expect(names(buildRows(configs, "", null, [], ["serve", "App", "gone"]))).toEqual([
    "[Pinned]",
    "serve",
    "App",
    "[npm]",
    "build",
    "---",
    "current",
    "---",
    "edit",
  ]);
  // A search keeps the pinned matches on top.
  expect(names(buildRows(configs, "s", null, [], ["serve"]))).toEqual(["[Pinned]", "serve", "---", "edit"]);
});

it("moves a selection the IDE made to an Android app the Gradle sync found, never a chosen one", async () => {
  await loadConfigs();
  expect(useRun.getState().selectedId).toBe("serve");
  // The Gradle sync found an Android app.
  ipc.runConfigs.mockImplementation(async () => ({ status: "ok", data: [...configs, config("app", "android")] }));
  await loadConfigs();
  expect(useRun.getState().selectedId).toBe("app");
  selectConfig("serve");
  await loadConfigs();
  expect(useRun.getState().selectedId).toBe("serve");
});

it("keeps the selection the IDE made when a better configuration of another kind appears", async () => {
  await loadConfigs();
  expect(useRun.getState().selectedId).toBe("serve");
  ipc.runConfigs.mockImplementation(async () => ({ status: "ok", data: [...configs, config("boot", "spring-boot")] }));
  await loadConfigs();
  expect(useRun.getState().selectedId).toBe("serve");
});

it("applies detection preferences to Creator suggestions and retains pinned previews", async () => {
  const project = { root: "/pinned", trusted: true, cocos } as never;
  const settings = (run: unknown) => useProject.setState({ project, settings: { run } as never });
  try {
    settings({ excludedConfigurationTypes: ["cocos-game-view"] });
    await loadConfigs();
    expect(useRun.getState().configs.map((c) => c.id)).toEqual([...configs.map((c) => c.id), "cocos-preview"]);
    togglePinned("cocos-preview");
    settings({ autoDetectConfigurations: false });
    await loadConfigs();
    expect(useRun.getState().configs.map((c) => c.id)).toContain("cocos-preview");
    togglePinned("cocos-preview");
    await loadConfigs();
    expect(useRun.getState().configs).toEqual(configs);
  } finally {
    useProject.setState({ settings: null });
  }
});

it("defaults to the browser preview and remembers a Game View selection per project", async () => {
  const project = { root: "/pinned", trusted: true, cocos };
  useProject.setState({ project: project as never });
  await loadConfigs();
  expect(useRun.getState().selectedId).toBe("cocos-preview");
  useRun.setState({ chooserOpen: true });
  const { unmount } = render(<ConfigChooserOverlay />);
  expect(screen.getByRole("option", { name: /^Cocos Creator Browser Preview/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("option", { name: /^Cocos Creator Game View/ }));
  expect(useRun.getState().selectedId).toBe("cocos-game-view");
  unmount();
  resetRuns();
  useProject.setState({ project: { ...project, root: "/second" } as never });
  await loadConfigs();
  expect(useRun.getState().selectedId).toBe("cocos-preview");
  resetRuns();
  useProject.setState({ project: project as never });
  await loadConfigs();
  expect(useRun.getState().selectedId).toBe("cocos-game-view");
});

it("keeps saved Creator configurations, colliding ids and unrelated selections", async () => {
  useProject.setState({ project: { root: "/pinned", trusted: true, cocos } as never });
  const custom = config("my-game", "cocos-game-view");
  ipc.runConfigs.mockResolvedValue({
    status: "ok",
    data: [...configs, config("cocos-preview"), config("cocos-game-view"), custom],
  });
  await loadConfigs();
  expect(useRun.getState().selectedId).toBe("cocos-preview-attach");
  expect(useRun.getState().configs.filter((c) => c.kind === "cocos-preview")).toHaveLength(1);
  expect(useRun.getState().configs.filter((c) => c.kind === "cocos-game-view")).toEqual([custom]);
  selectConfig("serve");
  await loadConfigs();
  expect(useRun.getState().selectedId).toBe("serve");
});

it.each([{ trusted: false }, { unity: {} }, { unreal: {} }, { cocos: null }])(
  "omits both Creator previews for %j",
  async (override) => {
    useProject.setState({ project: { root: "/pinned", trusted: true, cocos, ...override } as never });
    await loadConfigs();
    expect(useRun.getState().configs.some((c) => c.kind === "cocos-preview" || c.kind === "cocos-game-view")).toBe(
      false,
    );
  },
);

it("drops a selected Creator preview in the web app and selects a runnable configuration", async () => {
  const { active } = useWebConnection.getState();
  try {
    useProject.setState({ project: { root: "/pinned", trusted: true, cocos } as never });
    await loadConfigs();
    expect(useRun.getState().selectedId).toBe("cocos-preview");
    useWebConnection.setState({ active: true });
    await loadConfigs();
    expect(useRun.getState().configs).toEqual(configs);
    expect(useRun.getState().selectedId).toBe("serve");
    const saved = { ...config("start", "cocos-game-view"), detected: false };
    ipc.runConfigs.mockResolvedValue({ status: "ok", data: [saved, ...configs] });
    selectConfig(saved.id);
    await loadConfigs();
    expect(useRun.getState().configs).toContainEqual(saved);
    expect(useRun.getState().selectedId).toBe("serve");
  } finally {
    useWebConnection.setState({ active });
  }
});

it("keeps remote run configurations without adding a local Creator preview", async () => {
  const { session } = useRemote.getState();
  try {
    useProject.setState({ project: { root: "/pinned", trusted: true, cocos } as never });
    useRemote.setState({
      session: { target: { kind: "ssh", config: "box" }, root: "/pinned", host: "box", os: "linux", commands: [] },
    });
    await loadConfigs();
    expect(useRun.getState().configs).toEqual(configs);
  } finally {
    useRemote.setState({ session });
  }
});

it("adds and selects a Unity attach configuration without hiding other configurations", async () => {
  useProject.setState({ project: { root: "/pinned", unity: {} } as never });
  await loadConfigs();
  expect(useRun.getState().configs.map((c) => c.id)).toEqual([
    "build",
    "serve",
    "App",
    "unity-editor",
    "unity-console",
    "unity-test:editMode",
    "unity-test:playMode",
  ]);
  expect(useRun.getState().selectedId).toBe("unity-editor");
  await loadConfigs();
  expect(useRun.getState().configs.filter((c) => c.kind === "unity-editor")).toHaveLength(1);
});

it("keeps a configuration whose id collides with the Unity default", async () => {
  useProject.setState({ project: { root: "/pinned", unity: {} } as never });
  ipc.runConfigs.mockResolvedValue({ status: "ok", data: [config("unity-editor")] });
  await loadConfigs();
  expect(useRun.getState().configs.map((c) => c.id)).toEqual([
    "unity-editor",
    "unity-editor-attach",
    "unity-console",
    "unity-test:editMode",
    "unity-test:playMode",
  ]);
  expect(useRun.getState().selectedId).toBe("unity-editor-attach");
});

it("retains a saved Unity configuration and selected configuration", async () => {
  useProject.setState({ project: { root: "/pinned", unity: {} } as never });
  ipc.runConfigs.mockResolvedValue({ status: "ok", data: [...configs, config("my-unity", "unity-editor")] });
  useRun.setState({ selectedId: "serve" });
  await loadConfigs();
  expect(useRun.getState().configs.filter((c) => c.kind === "unity-editor")).toHaveLength(1);
  expect(useRun.getState().selectedId).toBe("serve");
});

it("keeps pins per project across reloads", async () => {
  await loadConfigs();
  togglePinned("serve");
  togglePinned("build");
  resetRuns();
  await loadConfigs();
  expect(useRun.getState().pinned).toEqual(["serve", "build"]);
  togglePinned("serve");
  expect(useRun.getState().pinned).toEqual(["build"]);
  useProject.setState({ project: { root: "/other" } as never });
  resetRuns();
  await loadConfigs();
  expect(useRun.getState().pinned).toEqual([]);
});

it("pins and unpins from the row's actions menu", async () => {
  await loadConfigs();
  useRun.setState({ chooserOpen: true });
  render(<ConfigChooserOverlay />);
  fireEvent.pointerMove(screen.getByRole("option", { name: /^build/ }));
  fireEvent.click(screen.getByRole("button", { name: "More Actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Pin" }));
  expect(useRun.getState().pinned).toEqual(["build"]);
  expect(useRun.getState().chooserOpen).toBe(true);
  expect(screen.getByText("Pinned")).toBeInTheDocument();
  fireEvent.pointerMove(screen.getByRole("option", { name: /^build/ }));
  fireEvent.click(screen.getByRole("button", { name: "More Actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Unpin" }));
  expect(useRun.getState().pinned).toEqual([]);
});

it("offers the configuration's executors, Edit and Delete in its actions menu, also on →", async () => {
  await loadConfigs();
  useRun.setState({ chooserOpen: true });
  render(<ConfigChooserOverlay />);
  fireEvent.pointerMove(screen.getByRole("option", { name: /^serve/ }));
  fireEvent.keyDown(screen.getByLabelText("Search configurations"), { key: "ArrowRight" });
  const items = screen.getAllByRole("menuitem").map((el) => el.textContent);
  expect(items).toEqual(["Run", "Debug", "Edit…", "Pin", "Delete"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "Edit…" }));
  expect(useRun.getState().chooserOpen).toBe(false);
  expect(useRun.getState().selectedId).toBe("serve");
});

const many = ["a", "b", "c", "d", "e", "f"].map((id) => config(id));

it("folds the other configurations under All Configurations once some are pinned or recent", () => {
  // Fewer than five configurations: no folding.
  expect(names(buildRows(configs, "", null, [], [], ["serve"]))).toEqual([
    "[Recent]",
    "serve",
    "[npm]",
    "build",
    "[Application]",
    "App",
    "---",
    "current",
    "---",
    "edit",
  ]);
  // Nothing pinned or recent: everything stays listed.
  expect(names(buildRows(many, ""))[0]).toBe("[npm]");
  expect(names(buildRows(many, "", null, [], ["b"], ["d"]))).toEqual([
    "[Pinned]",
    "b",
    "[Recent]",
    "d",
    "all 6 >",
    "---",
    "current",
    "---",
    "edit",
  ]);
  // Expanded, it lists every configuration by type, the pinned and recent ones included.
  expect(names(buildRows(many, "", null, [], ["b"], ["d"], true))).toEqual([
    "[Pinned]",
    "b",
    "[Recent]",
    "d",
    "all 6 v",
    "[npm]",
    "a",
    "b",
    "c",
    "d",
    "e",
    "f",
    "---",
    "current",
    "---",
    "edit",
  ]);
  // A search finds the folded ones, once each.
  expect(names(buildRows(many, "e", null, [], ["b"], ["d"]))).toEqual(["[npm]", "e", "---", "current", "---", "edit"]);
});

it("folds a collapsed group's configurations under its header, a search still finds them", () => {
  expect(names(buildRows(many, "", null, [], [], [], true, ["kind:npm"]))).toEqual([
    "[npm]",
    "---",
    "current",
    "---",
    "edit",
  ]);
  expect(names(buildRows(many, "e", null, [], [], [], false, ["kind:npm"]))).toEqual([
    "[npm]",
    "e",
    "---",
    "current",
    "---",
    "edit",
  ]);
});

it("collapses a labelled group from its header and remembers it per project", async () => {
  ipc.runConfigs.mockImplementation(async () => ({ status: "ok", data: many }));
  await loadConfigs();
  togglePinned("a");
  useRun.setState({ chooserOpen: true, allExpanded: true });
  render(<ConfigChooserOverlay />);
  expect(screen.getByRole("option", { name: /^b$/ })).toBeInTheDocument();
  // The group header is a real button (keyboard-togglable) with an expanded state.
  const header = screen.getByRole("button", { name: /^npm/ });
  expect(header).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(header);
  expect(useRun.getState().collapsedGroups).toEqual(["kind:npm"]);
  expect(screen.queryByRole("option", { name: /^b$/ })).not.toBeInTheDocument();
  cleanup();
  resetRuns();
  await loadConfigs();
  expect(useRun.getState().collapsedGroups).toEqual(["kind:npm"]);
  // A search ignores the folding and still lists the group's matches.
  useRun.setState({ chooserOpen: true, allExpanded: true });
  render(<ConfigChooserOverlay />);
  fireEvent.change(screen.getByLabelText("Search configurations"), { target: { value: "b" } });
  expect(screen.getByRole("option", { name: /^b$/ })).toBeInTheDocument();
  // Unfolding restores the configurations and forgets the fold.
  fireEvent.change(screen.getByLabelText("Search configurations"), { target: { value: "" } });
  fireEvent.click(screen.getByText("npm"));
  expect(useRun.getState().collapsedGroups).toEqual([]);
  expect(screen.getByRole("option", { name: /^b$/ })).toBeInTheDocument();
});

it("expands All Configurations in place and remembers it per project", async () => {
  ipc.runConfigs.mockImplementation(async () => ({ status: "ok", data: many }));
  await loadConfigs();
  togglePinned("a");
  useRun.setState({ chooserOpen: true });
  render(<ConfigChooserOverlay />);
  expect(screen.queryByRole("option", { name: /^c/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("option", { name: /^All Configurations/ }));
  expect(useRun.getState().chooserOpen).toBe(true);
  expect(screen.getByRole("option", { name: /^c/ })).toBeInTheDocument();
  cleanup();
  resetRuns();
  await loadConfigs();
  expect(useRun.getState().allExpanded).toBe(true);
  useProject.setState({ project: { root: "/other" } as never });
  resetRuns();
  await loadConfigs();
  expect(useRun.getState().allExpanded).toBe(false);
});

it("shows one row per CMake target and restores the runnable counterpart of an old build selection", async () => {
  const prefix = "cmake:profile";
  const app = { ...config(`${prefix}:target:app`, "cmake-application"), name: "app" };
  const appBuild = {
    ...config(`${app.id}:build`, "cmake"),
    name: "Build app",
    args: ["--build", "build", "--target", "app"],
    params: { cmakeTargetKind: "EXECUTABLE" },
  };
  const projectBuild = { ...appBuild, id: `${prefix}:build`, params: {}, name: "CMake Build" };
  const library = {
    ...appBuild,
    id: `${prefix}:target:core:build`,
    name: "Build core",
    args: ["--build", "build", "--target", "core"],
    params: { cmakeTargetKind: "STATIC_LIBRARY" },
  };
  const ctest = { ...config(`${prefix}:test`, "cmake"), name: "CTest", isTest: true, testRunner: "ctest" };
  const tests = { ...app, id: `${prefix}:target:tests`, name: "tests", isTest: true };
  const testBuild = { ...appBuild, id: `${tests.id}:build`, name: "Build tests" };
  const utility = {
    ...appBuild,
    id: `${prefix}:target:format:build`,
    name: "format",
    params: { cmakeTargetKind: "UTILITY" },
  };
  const cmake = [projectBuild, ctest, appBuild, app, library, testBuild, tests, utility];
  ipc.runConfigs.mockResolvedValue({ status: "ok", data: cmake });
  localStorage.setItem("openidea.run.recent:/pinned", JSON.stringify([appBuild.id, app.id]));
  useRun.setState({ selectedId: appBuild.id });
  await loadConfigs();
  const { selectedId, recent, allExpanded } = useRun.getState();
  expect(selectedId).toBe(app.id);
  expect(recent).toEqual([app.id]);
  expect(allExpanded).toBe(true);
  expect(names(buildRows(cmake, "", app, [], [], recent, allExpanded))).toEqual([
    "[Recent Configurations]",
    "app",
    "---",
    "all 5 v",
    "format",
    "app",
    "core",
    "---",
    "All CTest",
    "---",
    "tests",
    "---",
    "edit",
  ]);
  expect(names(buildRows(cmake, "app", app, [], [], recent))).toEqual([
    "[Recent Configurations]",
    "app",
    "---",
    "edit",
  ]);
  expect(names(buildRows(cmake, "CMake Build"))).toEqual(["edit"]);
  toggleAllConfigurations();
  await loadConfigs();
  expect(useRun.getState().allExpanded).toBe(false);
});

it("lists the configurations started last after the pinned ones, newest first", () => {
  expect(names(buildRows(configs, "", null, [], ["serve"], ["App", "serve", "build"]))).toEqual([
    "[Pinned]",
    "serve",
    "[Recent]",
    "App",
    "build",
    "---",
    "current",
    "---",
    "edit",
  ]);
});

it("marks a configuration recent when a run or debug session starts", async () => {
  const { markRecent, trackRecentConfigurations, MAX_RECENT } = await import("./store");
  const { useDebugRunSessions } = await import("@/workbench/contributions");
  await loadConfigs();
  const off = trackRecentConfigurations();
  const session = (id: string, startedAt: number) =>
    ({ id: `s-${id}`, config: config(id), runId: null, status: "running", startedAt }) as never;
  useRun.setState({ sessions: [session("build", 1)] });
  useDebugRunSessions.setState({
    sessions: [
      {
        id: 1,
        configId: "App",
        name: "App",
        startedAt: 2,
        paused: false,
        rerun: null,
        stop: () => {},
        resume: () => {},
        show: () => {},
      },
    ],
  });
  expect(useRun.getState().recent).toEqual(["App", "build"]);
  // A rerun reuses the session with a new start time.
  useRun.setState({ sessions: [session("build", 3)] });
  expect(useRun.getState().recent).toEqual(["build", "App"]);
  // A one-off run without a configuration takes no place in the list.
  useRun.setState({ sessions: [session("not-listed", 4)] });
  expect(useRun.getState().recent).toEqual(["build", "App"]);
  off();
  useDebugRunSessions.setState({ sessions: [] });
  for (let i = 0; i < MAX_RECENT + 2; i++) markRecent(`c${i}`);
  expect(useRun.getState().recent).toHaveLength(MAX_RECENT);
  resetRuns();
  await loadConfigs();
  expect(useRun.getState().recent[0]).toBe(`c${MAX_RECENT + 1}`);
});

it("keeps row keys unique when a configuration's id equals its type", () => {
  const same = [config("phpunit", "phpunit"), config("other", "phpunit"), config("serve")];
  for (const rows of [
    buildRows(same, ""),
    buildRows(same, "", null, [], ["serve"], [], true),
    buildRows([...same, config("a"), config("b"), config("c"), config("d")], "", null, [], ["serve"], [], true),
  ]) {
    const keys = rows.map((r) => r.key);
    expect(new Set(keys).size).toBe(keys.length);
  }
});
