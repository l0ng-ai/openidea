import { beforeEach, expect, it, vi } from "vitest";
import { IpcError, type BuildModel, type MavenModel, type ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  cancelSync,
  resetBuild,
  changedOutsideIde,
  loadModel,
  noteExternalBuildChange,
  noteIdeSave,
  requestSync,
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
  "reloads Maven again when a busy sync left an external edit stale (%s)",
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
    mocks.model.mockClear();
    finish(builds(mode !== "covered"));
    await first;
    expect(mocks.model).not.toHaveBeenCalled();
    if (mode === "stale") {
      expect(mocks.sync.mock.calls.map((c) => c[4])).toEqual([roots[0], ...roots]);
    } else {
      expect(mocks.sync).toHaveBeenCalledTimes(1);
    }
  },
);

const members = ["/ws/one", "/ws/two"];
const workspaceModel = (stale: boolean) =>
  ({
    ...model(stale),
    maven: { ...maven(stale), projects: members.map((projectRoot) => ({ projectRoot })) },
  }) as unknown as BuildModel;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
async function openWorkspace() {
  useProject.setState({
    project: { root: "/ws", trusted: true, workspace: { version: 1, name: "WS", projects: members } } as ProjectInfo,
  });
  mocks.model.mockResolvedValue(workspaceModel(false));
  await loadModel();
}

it("keeps an external change noted while a model load is in flight", async () => {
  mocks.model.mockResolvedValue(model(false));
  await loadModel();
  const response = deferred<BuildModel>();
  mocks.model.mockReturnValueOnce(response.promise);
  const inFlight = loadModel();
  noteExternalBuildChange();
  response.resolve(model(false));
  await inFlight;
  expect(mocks.sync).not.toHaveBeenCalled();
  mocks.model.mockResolvedValue(model(true));
  await loadModel();
  expect(mocks.sync).toHaveBeenCalledTimes(1);
});

it("does not restart a stopped Maven reload from a model load still in flight", async () => {
  await openWorkspace();
  const sync = deferred<BuildModel>();
  mocks.sync.mockReturnValueOnce(sync.promise);
  const first = syncTool("maven", members[0]);
  const response = deferred<BuildModel>();
  mocks.model.mockReturnValueOnce(response.promise);
  noteExternalBuildChange();
  const load = loadModel();
  cancelSync("maven");
  response.resolve(workspaceModel(true));
  await load;
  mocks.model.mockClear();
  mocks.model.mockResolvedValue(workspaceModel(true));
  sync.reject(new IpcError({ kind: "cancelled", message: "cancelled" } as ConstructorParameters<typeof IpcError>[0]));
  await first;
  await new Promise((r) => setTimeout(r, 0));
  expect(mocks.model).not.toHaveBeenCalled();
  expect(mocks.sync).toHaveBeenCalledTimes(1);
});

it("waits for the queued Maven member sync before reloading again", async () => {
  await openWorkspace();
  const one = deferred<BuildModel>();
  const two = deferred<BuildModel>();
  mocks.sync.mockReturnValueOnce(one.promise).mockReturnValueOnce(two.promise);
  const first = syncTool("maven", members[0]);
  requestSync("maven", members[1]);
  mocks.model.mockResolvedValue(workspaceModel(true));
  noteExternalBuildChange();
  await loadModel();
  mocks.model.mockClear();
  one.resolve(workspaceModel(true));
  await first;
  await vi.waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(2));
  expect(mocks.sync.mock.calls[1]?.[4]).toBe(members[1]);
  two.resolve(workspaceModel(false));
  await new Promise((r) => setTimeout(r, 0));
  expect(mocks.model).not.toHaveBeenCalled();
  expect(mocks.sync).toHaveBeenCalledTimes(2);
});

it("does not recheck a Maven reload stopped before it finished on its own", async () => {
  await openWorkspace();
  const sync = deferred<BuildModel>();
  mocks.sync.mockReturnValueOnce(sync.promise);
  const first = syncTool("maven", members[0]);
  const response = deferred<BuildModel>();
  mocks.model.mockReturnValueOnce(response.promise);
  noteExternalBuildChange();
  const load = loadModel();
  cancelSync("maven");
  response.resolve(workspaceModel(true));
  await load;
  mocks.model.mockClear();
  mocks.model.mockResolvedValue(workspaceModel(true));
  sync.resolve(workspaceModel(true));
  await first;
  await new Promise((r) => setTimeout(r, 0));
  expect(mocks.model).not.toHaveBeenCalled();
  expect(mocks.sync).toHaveBeenCalledTimes(1);
});

const cancelled = () =>
  new IpcError({ kind: "cancelled", message: "cancelled" } as ConstructorParameters<typeof IpcError>[0]);

it("stops the follow-up Maven reload and the member queued behind it", async () => {
  await openWorkspace();
  const one = deferred<BuildModel>();
  const again = deferred<BuildModel>();
  mocks.sync.mockReturnValueOnce(one.promise).mockReturnValueOnce(again.promise);
  const first = syncTool("maven", members[0]);
  mocks.model.mockResolvedValue(workspaceModel(true));
  noteExternalBuildChange();
  await loadModel();
  one.resolve(workspaceModel(true));
  await first;
  requestSync("maven", members[1]);
  cancelSync("maven");
  again.reject(cancelled());
  await new Promise((r) => setTimeout(r, 0));
  expect(mocks.sync).toHaveBeenCalledTimes(2);
});

it("keeps a Gradle sync result that finishes after a busy Maven sync", async () => {
  await openWorkspace();
  const maven = deferred<BuildModel>();
  const gradle = deferred<BuildModel>();
  mocks.sync.mockReturnValueOnce(maven.promise).mockReturnValueOnce(gradle.promise);
  const mavenSync = syncTool("maven", members[0]);
  mocks.model.mockResolvedValue(workspaceModel(true));
  noteExternalBuildChange();
  await loadModel();
  const gradleSync = syncTool("gradle");
  maven.resolve(workspaceModel(false));
  await mavenSync;
  gradle.resolve({ ...workspaceModel(false), gradle: [{ syncedAt: 2, syncError: null }] } as unknown as BuildModel);
  await gradleSync;
  expect(useBuild.getState().model?.gradle?.[0]?.syncedAt).toBe(2);
  expect(mocks.sync).toHaveBeenCalledTimes(2);
});

it("keeps the model read during a sync when a load overtook it", async () => {
  await openWorkspace();
  const one = deferred<BuildModel>();
  mocks.sync
    .mockReturnValueOnce(one.promise)
    .mockResolvedValueOnce({ ...workspaceModel(false), maven: { ...workspaceModel(false).maven!, syncedAt: 2 } });
  const all = syncTool("maven");
  mocks.model.mockResolvedValue(workspaceModel(true));
  noteExternalBuildChange();
  await loadModel();
  one.resolve(workspaceModel(true));
  await all;
  await new Promise((r) => setTimeout(r, 0));
  expect(mocks.sync).toHaveBeenCalledTimes(2);
  expect(useBuild.getState().model?.maven?.stale).toBe(true);
  expect(useBuild.getState().model?.maven?.syncedAt).toBe(1);
});
