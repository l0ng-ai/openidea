import { beforeEach, expect, it, vi } from "vitest";
import type { BuildModel, MavenModel, ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  cancelSync,
  resetBuild,
  changedOutsideIde,
  loadModel,
  noteExternalBuildChange,
  noteIdeSave,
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

const maven = (stale: boolean) =>
  ({ syncedAt: 1, stale, syncError: null, profiles: [], projects: [] }) as unknown as MavenModel;
const model = (stale: boolean): BuildModel => ({ maven: maven(stale), gradle: [] });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sync.mockImplementation(() => new Promise(() => {}));
  useBuild.setState({ syncing: {} });
  useProject.setState({ project: { root: "/p", trusted: true } as ProjectInfo });
});

it("reloads a build made stale by a change outside the editor, not by an edit in it", async () => {
  mocks.model.mockResolvedValue(model(true));
  await loadModel();
  expect(mocks.sync).not.toHaveBeenCalled();

  noteExternalBuildChange();
  await loadModel();
  expect(mocks.sync).toHaveBeenCalledTimes(1);
  expect(mocks.sync.mock.calls[0]![0]).toBe("maven");
  expect(useBuild.getState().model?.maven?.stale).toBe(true);
});

it("leaves an up-to-date build alone after an external change", async () => {
  mocks.model.mockResolvedValue(model(false));
  noteExternalBuildChange();
  await loadModel();
  expect(mocks.sync).not.toHaveBeenCalled();
});

it("tells the IDE's own saves of a build file apart from changes made outside it", () => {
  noteIdeSave("/p/pom.xml", 1000);
  expect(changedOutsideIde(["/p/pom.xml"], 2000)).toBe(false);
  // A tool rewrites the same file later, while it is still open in a tab.
  expect(changedOutsideIde(["/p/pom.xml"], 10_000)).toBe(true);
  // Never saved by the IDE: a VCS update.
  expect(changedOutsideIde(["/p/core/pom.xml"], 2000)).toBe(true);
  noteIdeSave("/p/pom.xml", 20_000);
  expect(changedOutsideIde(["/p/pom.xml", "/p/core/pom.xml"], 20_500)).toBe(true);
});

it.each(["stale", "covered", "cancel", "reset"])(
  "rechecks external edits after a busy Maven sync (%s)",
  async (mode) => {
    const roots = ["/ws/one", "/ws/two"];
    useProject.setState({
      project: { root: "/ws", trusted: true, workspace: { version: 1, name: "WS", projects: roots } } as ProjectInfo,
    });
    const builds = (stale: boolean) => ({
      ...model(stale),
      maven: { ...maven(stale), projects: roots.map((projectRoot) => ({ projectRoot })) },
    });
    mocks.model.mockResolvedValue(builds(false));
    await loadModel();
    let finish!: (model: ReturnType<typeof builds>) => void;
    const pending = new Promise<ReturnType<typeof builds>>((resolve) => {
      finish = resolve;
    });
    mocks.sync.mockResolvedValue(builds(false)).mockReturnValueOnce(pending);
    const first = syncTool("maven", roots[0]);
    mocks.model.mockResolvedValue(builds(true));
    noteExternalBuildChange();
    await loadModel();
    expect(mocks.sync).toHaveBeenCalledTimes(1);
    noteExternalBuildChange();
    await loadModel();
    if (mode === "cancel") cancelSync("maven");
    if (mode === "reset") resetBuild();
    if (mode === "covered") mocks.model.mockResolvedValue(builds(false));
    mocks.model.mockClear();
    finish(builds(true));
    await first;
    await vi.waitFor(() => expect(useBuild.getState().loading).toBe(false));
    expect(mocks.model).toHaveBeenCalledTimes(mode === "cancel" || mode === "reset" ? 0 : 1);
    if (mode === "stale") {
      expect(mocks.sync.mock.calls.map((c) => c[4])).toEqual([roots[0], ...roots]);
    } else {
      expect(mocks.sync).toHaveBeenCalledTimes(1);
    }
  },
);
