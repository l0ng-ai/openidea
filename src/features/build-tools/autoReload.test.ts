import { beforeEach, describe, expect, it, vi } from "vitest";
import { IpcError, type BuildModel, type MavenModel, type ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import * as virtualDocs from "@/platform/virtualDocs";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { cancelTask } from "@/workbench/tasks";
import {
  cancelSync,
  changedOutsideIde,
  loadModel,
  noteExternalBuildChange,
  noteIdeSave,
  recheckModel,
  requestSync,
  resetBuild,
  syncTool,
  useBuild,
} from "./store";

const mocks = vi.hoisted(() => ({ model: vi.fn(), sync: vi.fn(), sbt: vi.fn(), synced: vi.fn(), notify: vi.fn() }));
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
      sbtSync: mocks.sbt,
      cancelRequest: () => Promise.resolve(),
    },
  };
});
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifyBuildSynced: mocks.synced,
  notifications: () => ({ notify: mocks.notify, expire: () => {} }),
}));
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
  // Maven may skip the projects nothing changed for.
  expect(mocks.sync.mock.calls[0]![7]).toBe(true);
  expect(useBuild.getState().model?.maven?.stale).toBe(true);
});

it("warns about a missing POM after a reload that worked, and does not reload again for it", async () => {
  const effectivePom = vi.spyOn(virtualDocs, "invalidateEffectivePomDocuments");
  const missingPoms = [{ dependency: "x:lib:9", modules: ["a", "b", "c", "d"] }];
  const reloaded = { ...model(false), maven: { ...maven(false), missingPoms } };
  mocks.model.mockResolvedValue(model(true));
  mocks.sync.mockResolvedValue(reloaded);
  noteExternalBuildChange();
  await loadModel();
  await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
  expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      level: "warning",
      title: "Maven sync finished with warnings",
      body: "Missing POM: x:lib:9 (a, b, c, …)",
      key: "build-missing-poms",
    }),
  );
  // The rest of the IDE takes in the result of the reload.
  expect(mocks.synced).toHaveBeenCalledExactlyOnceWith("maven", true);
  expect(effectivePom).toHaveBeenCalledOnce();

  mocks.model.mockResolvedValue(reloaded);
  noteExternalBuildChange();
  await loadModel();
  noteExternalBuildChange();
  await loadModel();
  expect(mocks.sync).toHaveBeenCalledTimes(1);
});

it("reloads the stale Gradle builds after an external change, never one that was not loaded", async () => {
  const build = (dir: string, stale: boolean, syncedAt: number | null = 1) => ({ dir, projects: [], stale, syncedAt });
  const gradle = (stale: boolean) =>
    ({
      maven: null,
      gradle: [build("", stale), build("lib", stale), build("fresh", false), build("new", true, null)],
    }) as unknown as BuildModel;
  mocks.model.mockResolvedValue(gradle(true));
  await loadModel();
  expect(mocks.sync).not.toHaveBeenCalled();

  mocks.sync.mockResolvedValue(gradle(false));
  noteExternalBuildChange();
  await loadModel();
  await vi.waitFor(() => expect(useBuild.getState().model?.gradle?.[0]?.stale).toBe(false));
  await vi.waitFor(() => expect(useBuild.getState().syncing.gradle).toBeUndefined());
  expect(mocks.sync.mock.calls.map((args) => [args[0], args[4]])).toEqual([
    ["gradle", ""],
    ["gradle", "lib"],
  ]);
});

it("does not save open editors on an automatic external reload", async () => {
  const saveAll = vi.fn(async () => {});
  mocks.sbt.mockResolvedValue(model(false));
  provideEditorService({ saveAll } as unknown as EditorService);
  try {
    mocks.model.mockResolvedValue({
      ...model(true),
      sbt: [{ dir: "", command: "sbt", version: "1.10.7", projects: [], syncedAt: 1, stale: true }],
    });
    noteExternalBuildChange();
    await loadModel();
    await vi.waitFor(() => expect(useBuild.getState().sbtSyncing).toBe(false));
    expect(mocks.sync).toHaveBeenCalledTimes(1);
    expect(mocks.sbt).toHaveBeenCalledTimes(1);
    expect(saveAll).not.toHaveBeenCalled();
  } finally {
    provideEditorService(undefined);
    resetBuild();
  }
});

it("does not restart Maven after Stop when an external change re-reads the model", async () => {
  let finishMaven!: (m: BuildModel) => void;
  let finishGradle!: (m: BuildModel) => void;
  let finishRecheck!: (m: BuildModel) => void;
  mocks.sync
    .mockImplementationOnce(() => new Promise<BuildModel>((r) => (finishMaven = r)))
    .mockImplementationOnce(() => new Promise<BuildModel>((r) => (finishGradle = r)));
  mocks.model
    .mockResolvedValueOnce(model(false))
    .mockImplementationOnce(() => new Promise<BuildModel>((r) => (finishRecheck = r)))
    .mockResolvedValue(model(true));

  await loadModel();
  const mavenSync = syncTool("maven");
  const gradleSync = syncTool("gradle");
  noteExternalBuildChange();
  const rechecking = recheckModel();
  cancelSync("maven");
  // Concurrent Gradle sync updates the model while recheckModel is awaiting buildModel,
  // forcing recheckModel to retry after Maven was already stopped.
  finishGradle({
    ...model(true),
    gradle: [{ dir: "", projects: [], syncedAt: 2, stale: false, syncError: null }] as never,
  });
  await gradleSync;
  finishMaven(model(false));
  await mavenSync;
  finishRecheck(model(true));
  await rechecking;
  // Only the initial Maven + Gradle syncs ran; Maven was not restarted after Stop.
  expect(mocks.sync).toHaveBeenCalledTimes(2);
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

it("forgets IDE saves from the previous project when reopening the same POM", () => {
  const path = "/p/pom.xml";
  noteIdeSave(path, 1000);
  resetBuild();
  expect(changedOutsideIde([path], 2000)).toBe(true);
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
  expect(mocks.sync.mock.calls.map((args) => [args[4], args[7]])).toEqual([
    [roots[3], true],
    [roots[7], true],
  ]);
  mocks.sync.mockClear();
  await loadModel();
  await syncTool("maven");
  expect(mocks.sync.mock.calls.map((args) => [args[4], args[7]])).toEqual(roots.map((root) => [root, false]));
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
    mocks.model.mockResolvedValue({
      ...stale(["/ws/b"]),
      sbt: [{ stale: true, syncedAt: 1, dir: "/ws/s" }],
    } as unknown as BuildModel);
    finishA(stale(["/ws/b"]));
    await vi.waitFor(() => expect(synced()).toEqual(["/ws/a", "/ws/b"]));
    expect(mocks.sbt).not.toHaveBeenCalled();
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
describe("a member changed outside the IDE during another Maven reload", () => {
  const [A, B, C] = ["/ws/a", "/ws/b", "/ws/c"] as const;
  const roots = [A, B, C];
  // `untracked`: members listed for inputs the hash can't see, never in `changedRoots`.
  const stale = (changed: string[], untracked: string[] = []): BuildModel => {
    const all = [...changed, ...untracked];
    return {
      ...model(changed.length > 0),
      maven: {
        ...maven(changed.length > 0),
        staleRoots: all,
        changedRoots: changed,
        projects: roots.map((projectRoot) => ({ projectRoot })) as MavenModel["projects"],
      },
    };
  };
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }
  const cancelled = () =>
    new IpcError({ kind: "cancelled", message: "cancelled" } as ConstructorParameters<typeof IpcError>[0]);
  const synced = () => mocks.sync.mock.calls.map((args) => args[4]);
  // A few macrotask turns: enough for the chained loads and syncs a step starts.
  const settle = () => new Promise((r) => setTimeout(r, 20));
  /** A change outside the IDE whose model load returns `m`. */
  const external = async (m: BuildModel) => {
    mocks.model.mockResolvedValue(m);
    noteExternalBuildChange();
    await loadModel();
    await settle();
  };
  /** Starts reloading a by hand, or as the automatic reload of a changed member; returns its sync. */
  async function reloadA(how: "by hand" | "automatically") {
    const sync = deferred<BuildModel>();
    mocks.sync.mockReturnValueOnce(sync.promise);
    if (how === "by hand") void syncTool("maven", A);
    else await external(stale([A]));
    await settle();
    return sync;
  }

  beforeEach(async () => {
    useProject.setState({
      project: { root: "/ws", trusted: true, workspace: { version: 1, name: "ws", projects: roots } } as ProjectInfo,
    });
    mocks.sync.mockReset().mockResolvedValue(stale([]));
    mocks.model.mockReset().mockResolvedValue(stale([]));
    await loadModel();
  });

  it("reloads it once a member reload started by hand ends", async () => {
    const a = await reloadA("by hand");
    await external(stale([B]));
    a.resolve(stale([B]));
    await settle();
    expect(synced()).toEqual([A, B]);
  });

  it("asks the backend again after Reload All, which may already have read the change", async () => {
    const reads = [deferred<BuildModel>(), deferred<BuildModel>(), deferred<BuildModel>()];
    for (const read of reads) mocks.sync.mockReturnValueOnce(read.promise);
    void syncTool("maven");
    await settle();
    reads[0]!.resolve(stale([]));
    await settle();
    // b changes after Reload All read it; c is read after the change.
    await external(stale([B, C]));
    reads[1]!.resolve(stale([B, C]));
    await settle();
    mocks.model.mockResolvedValue(stale([B]));
    reads[2]!.resolve(stale([B]));
    await settle();
    expect(synced()).toEqual([...roots, B]);
  });

  it("leaves a project outside a workspace as main does, where no reload is scoped", async () => {
    useProject.setState({ project: { root: "/p", trusted: true } as ProjectInfo });
    mocks.model.mockResolvedValue(model(false));
    await loadModel();
    const sync = deferred<BuildModel>();
    mocks.sync.mockReturnValueOnce(sync.promise);
    void syncTool("maven");
    await external(model(true));
    sync.resolve(model(true));
    await settle();
    expect(mocks.sync).toHaveBeenCalledTimes(1);
  });

  it("leaves it as main does while a member was never synced", async () => {
    const a = await reloadA("by hand");
    const unsynced = (m: BuildModel): BuildModel => ({ ...m, maven: { ...m.maven!, syncedAt: null } });
    await external(unsynced(stale([B])));
    const reads = mocks.model.mock.calls.length;
    a.resolve(unsynced(stale([B])));
    await settle();
    expect(mocks.model.mock.calls.length).toBe(reads);
    expect(synced()).toEqual([A]);
  });

  it("runs a member queued by hand first", async () => {
    const a = await reloadA("by hand");
    requestSync("maven", B);
    await external(stale([C]));
    a.resolve(stale([C]));
    await settle();
    expect(synced()).toEqual([A, B, C]);
  });

  it("does not repeat a member listed only for inputs the hash can't see", async () => {
    const a = await reloadA("by hand");
    await external(stale([B], [C]));
    a.resolve(stale([B], [C]));
    await settle();
    expect(synced()).toEqual([A, B]);
  });

  it("still reloads it when Maven reports a build error", async () => {
    const a = await reloadA("by hand");
    await external(stale([B]));
    const broken = stale([B]);
    a.resolve({ ...broken, maven: { ...broken.maven!, syncError: "Failed to execute goal" } });
    await settle();
    expect(synced()).toEqual([A, B]);
  });

  it.each(["status bar", "tool window"])("leaves it to the user after Stop from the %s", async (from) => {
    const a = await reloadA("by hand");
    await external(stale([B]));
    if (from === "status bar") cancelTask("build-sync:maven");
    else cancelSync("maven");
    // Maven answered before it saw the cancellation.
    a.resolve(stale([B]));
    await settle();
    await loadModel();
    await settle();
    expect(synced()).toEqual([A]);
  });

  it("leaves it to the user when Stop came before the change's model load returned", async () => {
    const a = await reloadA("by hand");
    const load = deferred<BuildModel>();
    mocks.model.mockReturnValueOnce(load.promise).mockResolvedValue(stale([B]));
    noteExternalBuildChange();
    void loadModel();
    cancelTask("build-sync:maven");
    load.resolve(stale([B]));
    await settle();
    a.resolve(stale([B]));
    await settle();
    expect(synced()).toEqual([A]);
  });

  it("does not restart Maven if Stop completed before the external model read", async () => {
    const a = await reloadA("by hand");
    const load = deferred<BuildModel>();
    mocks.model.mockReturnValueOnce(load.promise);
    noteExternalBuildChange();
    const reading = loadModel();
    cancelSync("maven");
    a.reject(cancelled());
    await vi.waitFor(() => expect(useBuild.getState().syncing.maven).toBeUndefined());
    load.resolve(stale([B]));
    await reading;
    expect(synced()).toEqual([A]);
  });

  it("does not hand a change seen by a stopped reload to the next one", async () => {
    const a = await reloadA("by hand");
    const load = deferred<BuildModel>();
    mocks.model.mockReturnValueOnce(load.promise).mockResolvedValue(stale([B]));
    noteExternalBuildChange();
    void loadModel();
    cancelTask("build-sync:maven");
    a.reject(cancelled());
    await settle();
    const c = deferred<BuildModel>();
    mocks.sync.mockReturnValueOnce(c.promise);
    void syncTool("maven", C);
    await settle();
    load.resolve(stale([B]));
    await settle();
    c.resolve(stale([B]));
    await settle();
    expect(synced()).toEqual([A, C]);
  });

  it("drops it when the reload fails, like the automatic reload", async () => {
    const a = await reloadA("by hand");
    await external(stale([B]));
    a.reject(new Error("Maven failed"));
    await settle();
    await loadModel();
    await settle();
    expect(synced()).toEqual([A]);
  });

  // The follow-up is the automatic reload's: a reload started by hand behaves as it does.
  describe.each(["by hand", "automatically"] as const)("when a is reloaded %s", (how) => {
    it("also reloads a pom saved in the IDE meanwhile", async () => {
      const a = await reloadA(how);
      noteIdeSave("/ws/c/pom.xml");
      await external(stale([B, C]));
      a.resolve(stale([B, C]));
      await settle();
      expect(synced()).toEqual([A, B, C]);
    });

    it("does not repeat a member reloaded while the follow-up was reading the model", async () => {
      const a = await reloadA(how);
      await external(stale([B]));
      const load = deferred<BuildModel>();
      mocks.model.mockReturnValueOnce(load.promise).mockResolvedValue(stale([]));
      a.resolve(stale([B]));
      await settle();
      await syncTool("maven", B);
      await settle();
      load.resolve(stale([B]));
      await settle();
      expect(synced()).toEqual([A, B]);
    });

    it("keeps changes made after the follow-up started reading the model", async () => {
      const a = await reloadA(how);
      await external(stale([B]));
      const load = deferred<BuildModel>();
      // c's pom and a build.sbt change after the follow-up's load read the hashes.
      const sbtStale = { sbt: [{ stale: true, syncedAt: 1 }] } as unknown as BuildModel;
      mocks.model.mockReturnValueOnce(load.promise).mockResolvedValue({ ...stale([C]), ...sbtStale });
      mocks.sbt.mockResolvedValue(stale([]));
      a.resolve(stale([B]));
      await settle();
      noteExternalBuildChange();
      load.resolve(stale([B]));
      await settle();
      // The change's own load, after the debounce.
      await loadModel();
      await settle();
      expect(synced()).toEqual([A, B, C]);
      expect(mocks.sbt).toHaveBeenCalledTimes(1);
    });

    it("keeps the result of a concurrent Gradle sync", async () => {
      const a = await reloadA(how);
      await external(stale([B]));
      const gradle = deferred<BuildModel>();
      mocks.sync.mockReturnValueOnce(gradle.promise);
      const gradleSync = syncTool("gradle");
      await settle();
      a.resolve(stale([B]));
      await settle();
      gradle.resolve({ ...stale([]), gradle: [{ syncedAt: 2, syncError: null }] } as unknown as BuildModel);
      await gradleSync;
      await settle();
      expect(useBuild.getState().model?.gradle?.[0]?.syncedAt).toBe(2);
    });

    it("reports a concurrent Gradle sync failure", async () => {
      const a = await reloadA(how);
      await external(stale([B]));
      const gradle = deferred<BuildModel>();
      mocks.sync.mockReturnValueOnce(gradle.promise);
      const gradleSync = syncTool("gradle");
      await settle();
      a.resolve(stale([B]));
      await settle();
      mocks.synced.mockClear();
      mocks.notify.mockClear();
      gradle.resolve({ ...stale([]), gradle: [{ syncedAt: 2, syncError: "boom" }] } as unknown as BuildModel);
      await gradleSync;
      await settle();
      expect(mocks.synced).toHaveBeenCalledWith("gradle", false);
      expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Gradle sync failed" }));
    });
  });
});
