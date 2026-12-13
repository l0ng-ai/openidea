import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BuildModel, MavenModel, ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { cancelTask } from "@/workbench/tasks";
import {
  cancelSync,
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

it("reloads only stale workspace members on external changes and keeps Reload All explicit", async () => {
  const roots = Array.from({ length: 10 }, (_, i) => `/ws/member-${i}`);
  useProject.setState({
    project: { root: "/ws", trusted: true, workspace: { version: 1, name: "ws", projects: roots } } as ProjectInfo,
  });
  const build = {
    ...model(true),
    maven: {
      ...maven(true),
      staleRoots: [roots[3], roots[7]],
      projects: roots.flatMap((projectRoot) => [{ projectRoot }, { projectRoot }]),
    },
  };
  mocks.model.mockResolvedValue(build);
  mocks.sync.mockResolvedValue(model(false));
  noteExternalBuildChange();
  await loadModel();
  await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
  expect(mocks.sync.mock.calls.map((args) => args[4])).toEqual([roots[3], roots[7]]);
  mocks.sync.mockClear();
  await loadModel();
  await syncTool("maven");
  expect(mocks.sync.mock.calls.map((args) => args[4])).toEqual(roots);
});

it("targets the attached primary explicitly and accepts older workspace models", async () => {
  const root = "/ws";
  const other = "/other";
  useProject.setState({
    project: { root, trusted: true, workspace: { version: 1, name: "ws", projects: [root, other] } } as ProjectInfo,
  });
  const build = {
    ...model(true),
    maven: { ...maven(true), projects: [{ projectRoot: null }, { projectRoot: other }] },
  };
  mocks.model
    .mockResolvedValueOnce({ ...build, maven: { ...build.maven, staleRoots: [root] } })
    .mockResolvedValue(build);
  mocks.sync.mockResolvedValue(model(false));
  const reload = async () => {
    mocks.sync.mockClear();
    noteExternalBuildChange();
    await loadModel();
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    return mocks.sync.mock.calls.map((args) => args[4]);
  };
  expect(await reload()).toEqual([root]);
  expect(await reload()).toEqual([null, other]);
});

describe("a member changed outside the IDE during an automatic reload", () => {
  const roots = ["/ws/a", "/ws/b", "/ws/c"];
  // `untracked`: members listed for inputs the hash can't see, never in `changedRoots`.
  const stale = (staleRoots: string[], untracked: string[] = []): BuildModel => {
    const all = [...staleRoots, ...untracked];
    return {
      ...model(all.length > 0),
      maven: {
        ...maven(all.length > 0),
        staleRoots: all,
        changedRoots: staleRoots,
        projects: roots.map((projectRoot) => ({ projectRoot })) as MavenModel["projects"],
      },
    };
  };
  let finishA: (m: BuildModel) => void;
  let failA: (e: unknown) => void;
  const synced = () => mocks.sync.mock.calls.map((args) => args[4]);

  beforeEach(async () => {
    useProject.setState({
      project: { root: "/ws", trusted: true, workspace: { version: 1, name: "ws", projects: roots } } as ProjectInfo,
    });
    mocks.sync
      .mockImplementationOnce(
        () =>
          new Promise<BuildModel>((resolve, reject) => {
            finishA = resolve;
            failA = reject;
          }),
      )
      .mockResolvedValue(stale([]));
    mocks.model.mockResolvedValue(stale(["/ws/a"]));
    noteExternalBuildChange();
    await loadModel();
    // b changes while a reloads: a still shows stale until its sync records the new state.
    mocks.model.mockResolvedValue(stale(["/ws/a", "/ws/b"]));
    noteExternalBuildChange();
    await loadModel();
    mocks.model.mockResolvedValue(stale(["/ws/b"]));
  });

  it("reloads it once the reload ends, asking the backend again", async () => {
    finishA(stale(["/ws/b"]));
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    expect(synced()).toEqual(["/ws/a", "/ws/b"]);
  });

  it("leaves it to the user after Stop, like a full reload", async () => {
    cancelSync("maven");
    finishA(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    await loadModel();
    expect(synced()).toEqual(["/ws/a"]);
  });

  it("does not repeat a member listed only for inputs the hash can't see", async () => {
    mocks.model.mockResolvedValue(stale(["/ws/b"], ["/ws/c"]));
    finishA(stale(["/ws/b"], ["/ws/c"]));
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    expect(synced()).toEqual(["/ws/a", "/ws/b"]);
  });

  it("drops the follow-up when the reload fails, like a full reload", async () => {
    mocks.sync.mockReset().mockResolvedValue(stale([]));
    // finishA belongs to the request already running; make it fail.
    failA(new Error("Maven failed"));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    await loadModel();
    expect(synced()).toEqual([]);
  });

  it("keeps the follow-up for the next model load when its own load fails", async () => {
    mocks.model.mockRejectedValueOnce(new Error("load failed"));
    finishA(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().error).toBe("load failed"));
    mocks.model.mockResolvedValue(stale(["/ws/b"], ["/ws/c"]));
    await loadModel();
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    expect(synced()).toEqual(["/ws/a", "/ws/b"]);
  });

  it("treats an external change during the follow-up's load as an ordinary one", async () => {
    let release: (m: BuildModel) => void = () => {};
    mocks.model.mockImplementationOnce(() => new Promise<BuildModel>((r) => (release = r)));
    finishA(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    mocks.model.mockResolvedValue(stale(["/ws/b"], ["/ws/c"]));
    noteExternalBuildChange();
    await loadModel();
    release(stale(["/ws/b"]));
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/b", "/ws/c"]));
  });

  it("does not start sbt from the follow-up", async () => {
    const sbt = vi.fn(() => new Promise(() => {}));
    const ipc = await import("@/platform/ipc");
    (ipc.commands as unknown as { sbtSync: unknown }).sbtSync = sbt;
    mocks.model.mockResolvedValue({
      ...stale(["/ws/b"]),
      sbt: [{ stale: true, syncedAt: 1, dir: "/ws/s" }],
    } as unknown as BuildModel);
    finishA(stale(["/ws/b"]));
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/b"]));
    expect(sbt).not.toHaveBeenCalled();
  });

  it("runs a member queued by hand first", async () => {
    requestSync("maven", "/ws/c");
    finishA(stale(["/ws/b"]));
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/c", "/ws/b"]));
  });

  it("does not hand the follow-up to a member queued by hand when the reload fails", async () => {
    requestSync("maven", "/ws/c");
    failA(new Error("Maven failed"));
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/c"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    await loadModel();
    expect(synced()).toEqual(["/ws/a", "/ws/c"]);
  });

  it("hands the follow-up to a reload started while its model load is out", async () => {
    let release: (m: BuildModel) => void = () => {};
    let finishC: (m: BuildModel) => void = () => {};
    mocks.model.mockImplementationOnce(() => new Promise<BuildModel>((r) => (release = r)));
    mocks.sync.mockImplementationOnce(() => new Promise<BuildModel>((r) => (finishC = r)));
    finishA(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    requestSync("maven", "/ws/c");
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/c"]));
    release(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().loading).toBe(false));
    finishC(stale(["/ws/b"]));
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/c", "/ws/b"]));
  });

  it("drops the follow-up when the user stops a reload before the follow-up's load returns", async () => {
    let release: (m: BuildModel) => void = () => {};
    let finishC: (m: BuildModel) => void = () => {};
    mocks.model.mockImplementationOnce(() => new Promise<BuildModel>((r) => (release = r)));
    mocks.sync.mockImplementationOnce(() => new Promise<BuildModel>((r) => (finishC = r)));
    finishA(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    requestSync("maven", "/ws/c");
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/c"]));
    // Stopped from the status bar after Maven already answered.
    cancelTask("build-sync:maven");
    release(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().loading).toBe(false));
    finishC(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    await loadModel();
    expect(synced()).toEqual(["/ws/a", "/ws/c"]);
  });

  it("drops the follow-up when the user stops a reload that ends before the follow-up's load", async () => {
    let release: (m: BuildModel) => void = () => {};
    let finishC: (m: BuildModel) => void = () => {};
    mocks.model.mockImplementationOnce(() => new Promise<BuildModel>((r) => (release = r)));
    mocks.sync.mockImplementationOnce(() => new Promise<BuildModel>((r) => (finishC = r)));
    finishA(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    requestSync("maven", "/ws/c");
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/c"]));
    cancelTask("build-sync:maven");
    finishC(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    release(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().loading).toBe(false));
    expect(synced()).toEqual(["/ws/a", "/ws/c"]);
  });

  it("drops a follow-up handed to a reload the user then stopped", async () => {
    let release: (m: BuildModel) => void = () => {};
    let finishC: (m: BuildModel) => void = () => {};
    mocks.model.mockImplementationOnce(() => new Promise<BuildModel>((r) => (release = r)));
    mocks.sync.mockImplementationOnce(() => new Promise<BuildModel>((r) => (finishC = r)));
    finishA(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    requestSync("maven", "/ws/c");
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/c"]));
    release(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().loading).toBe(false));
    cancelTask("build-sync:maven");
    finishC(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    await loadModel();
    expect(synced()).toEqual(["/ws/a", "/ws/c"]);
  });

  it("leaves a pom saved in the IDE during the handed-over reload to the user", async () => {
    let release: (m: BuildModel) => void = () => {};
    let finishC: (m: BuildModel) => void = () => {};
    mocks.model.mockImplementationOnce(() => new Promise<BuildModel>((r) => (release = r)));
    mocks.sync.mockImplementationOnce(() => new Promise<BuildModel>((r) => (finishC = r)));
    finishA(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    requestSync("maven", "/ws/c");
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/c"]));
    release(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().loading).toBe(false));
    // a's pom is saved in the IDE: its model load is not an external change.
    mocks.model.mockResolvedValue(stale(["/ws/a", "/ws/b"]));
    await loadModel();
    finishC(stale(["/ws/a", "/ws/b"]));
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/c", "/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    expect(synced()).toEqual(["/ws/a", "/ws/c", "/ws/b"]);
  });

  it("reloads a member changed outside the IDE during the handed-over reload", async () => {
    let release: (m: BuildModel) => void = () => {};
    let finishC: (m: BuildModel) => void = () => {};
    mocks.model.mockImplementationOnce(() => new Promise<BuildModel>((r) => (release = r)));
    mocks.sync.mockImplementationOnce(() => new Promise<BuildModel>((r) => (finishC = r)));
    finishA(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    requestSync("maven", "/ws/c");
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/c"]));
    release(stale(["/ws/b"]));
    await vi.waitFor(() => expect(useBuild.getState().loading).toBe(false));
    mocks.model.mockResolvedValue(stale(["/ws/a", "/ws/b"]));
    noteExternalBuildChange();
    await loadModel();
    finishC(stale(["/ws/a", "/ws/b"]));
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/c", "/ws/a", "/ws/b"]));
  });

  it("still reloads a pom saved in the IDE during the scoped reload itself", async () => {
    mocks.model.mockResolvedValue(stale(["/ws/b", "/ws/c"]));
    finishA(stale(["/ws/b", "/ws/c"]));
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/b", "/ws/c"]));
  });
});
