import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileStatus, ProjectInfo } from "@/bindings";
import { cocos } from "@/test/cocos";

const mocks = vi.hoisted(() => ({
  stage: vi.fn(),
  readDir: vi.fn(),
  ask: vi.fn(),
  refresh: vi.fn(),
  notify: vi.fn(),
  settings: [] as Array<{
    select: (s: {
      vcs: { confirmation: { onCreate: string; applyToExternalFiles: boolean; onDelete: string } };
    }) => unknown;
    listener: (next: unknown, prev: unknown) => void;
    prev: unknown;
    json: string;
  }>,
  mode: "ask",
  onDelete: "never",
  external: false,
  gitWork: 0,
  gitListeners: new Set<(active: boolean) => void>(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: { ...real.commands, vcsStage: mocks.stage, fsReadDir: mocks.readDir },
  };
});
vi.mock("@/workbench/messages", () => ({ ask: mocks.ask }));
vi.mock("@/platform/workflowSettings", () => ({
  workflowSettings: () => {
    const confirmation = {
      onCreate: mocks.mode,
      applyToExternalFiles: mocks.external,
      onDelete: mocks.onDelete,
    };
    return { vcs: { confirmation } };
  },
  onWorkflowSettingsChange: (
    select: (s: {
      vcs: { confirmation: { onCreate: string; applyToExternalFiles: boolean; onDelete: string } };
    }) => unknown,
    listener: (next: unknown, prev: unknown) => void,
  ) => {
    const settings = () => ({
      vcs: {
        confirmation: {
          onCreate: mocks.mode,
          applyToExternalFiles: mocks.external,
          onDelete: mocks.onDelete,
        },
      },
    });
    const entry = { select, listener, prev: select(settings()), json: "" };
    entry.json = JSON.stringify(entry.prev);
    mocks.settings.push(entry);
    return () => {
      const index = mocks.settings.indexOf(entry);
      if (index >= 0) mocks.settings.splice(index, 1);
    };
  },
}));
vi.mock("../store", async () => {
  const { create } = await import("zustand");
  const useVcs = create(() => ({}));
  return {
    useVcs,
    refreshNow: mocks.refresh,
    beginGitWork: () => {
      if (mocks.gitWork++ === 0) for (const listener of mocks.gitListeners) listener(true);
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        if (--mocks.gitWork === 0) for (const listener of mocks.gitListeners) listener(false);
      };
    },
    localChangesMayBeAside: () => {
      const state = useVcs.getState() as { operations?: Record<string, string> };
      return mocks.gitWork > 0 || Object.keys(state.operations ?? {}).length > 0;
    },
    onGitWorkChange: (listener: (active: boolean) => void) => {
      mocks.gitListeners.add(listener);
      return () => mocks.gitListeners.delete(listener);
    },
  };
});
import { notifyFileOperation } from "@/platform/fileOps";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { provideNotificationService } from "@/workbench/contributions";
import { installFileConfirmations } from "../confirmations";
import { prepareDeletionNotification } from "../cocosMetadata";
import { clearConsole, stageInOrder } from "../ops";
import { beginGitWork, useVcs } from "../store";

const asset = "/p/Assets/New.cs";
const meta = asset + ".meta";
const file = (
  path: string,
  staged: FileStatus["staged"] = null,
  unstaged: FileStatus["unstaged"] = "untracked",
): FileStatus => ({ path, relPath: path.slice(3), staged, unstaged, renamedFrom: null });
const publish = (...status: FileStatus[]) => useVcs.setState({ status });
const createFile = (path = asset) => notifyFileOperation({ kind: "created", paths: [path] });
const created = (...paths: string[]) =>
  emitLocalIdeEvent({ type: "fsChanged", created: paths, modified: [], removed: [], ignoreRules: [] });
const settingsChanged = () => {
  const current = {
    vcs: {
      confirmation: {
        onCreate: mocks.mode,
        applyToExternalFiles: mocks.external,
        onDelete: mocks.onDelete,
      },
    },
  };
  for (const entry of [...mocks.settings]) {
    const next = entry.select(current);
    const json = JSON.stringify(next);
    if (json === entry.json) continue;
    const prev = entry.prev;
    entry.prev = next;
    entry.json = json;
    entry.listener(next, prev);
  }
};
const settle = async () => {
  for (let i = 0; i < 30; i++) {
    // oxlint-disable-next-line no-await-in-loop -- each await flushes one microtask turn; the number of turns is the point
    await Promise.resolve();
  }
};
let dispose: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mode = "ask";
  mocks.onDelete = "never";
  mocks.external = false;
  mocks.gitWork = 0;
  mocks.gitListeners.clear();
  mocks.settings.length = 0;
  mocks.ask.mockResolvedValue({ button: "ok", checked: false });
  mocks.refresh.mockResolvedValue(undefined);
  mocks.readDir.mockResolvedValue({ status: "ok", data: [] });
  mocks.stage.mockImplementation(async (paths: string[]) => {
    publish(
      ...useVcs
        .getState()
        .status.map((f) => (paths.includes(f.path) ? { ...f, staged: "added" as const, unstaged: null } : f)),
    );
    return { status: "ok", data: null };
  });
  clearConsole();
  provideNotificationService({ notify: mocks.notify });
  useProject.setState({ project: { root: "/p", unity: {} } as ProjectInfo, opening: false, openingPath: null });
  useVcs.setState({
    available: true,
    root: "/p",
    roots: ["/p"],
    repo: "/p",
    kinds: {},
    statusLoaded: true,
    rootsSettled: true,
    loading: false,
    error: null,
    version: 0,
    status: [file(asset)],
  });
  dispose = installFileConfirmations();
});
afterEach(() => dispose());

describe("SVN new-file confirmation in an attached working copy", () => {
  it.each([
    { mode: "ask", button: "ok", prompts: 1, adds: 1 },
    { mode: "ask", button: "cancel", prompts: 1, adds: 0 },
    { mode: "silently", button: "cancel", prompts: 0, adds: 1 },
    { mode: "never", button: "ok", prompts: 0, adds: 0 },
  ])("$mode with $button", async ({ mode, button, prompts, adds }) => {
    const root = "/attached/projB";
    const path = `${root}/MainB.java`;
    useVcs.setState({ roots: ["/p", root], kinds: { [root]: "subversion" } });
    publish(file(path));
    mocks.mode = mode;
    mocks.ask.mockResolvedValue({ button, checked: false });
    createFile(path);
    await settle();
    expect(mocks.ask).toHaveBeenCalledTimes(prompts);
    if (prompts) expect(mocks.ask).toHaveBeenCalledWith(expect.objectContaining({ title: "Add File to SVN" }));
    expect(mocks.stage).toHaveBeenCalledTimes(adds);
    if (adds) expect(mocks.stage).toHaveBeenCalledWith([path]);
  });
});

describe("SVN deleted-file confirmation", () => {
  it("names SVN, not Git, in the question", async () => {
    const path = "/p/Old.java";
    useVcs.setState({ kinds: { "/p": "subversion" } });
    publish(file(path, null, "deleted"));
    mocks.onDelete = "ask";
    notifyFileOperation({ kind: "deleted", paths: [path] });
    await settle();
    expect(mocks.ask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Remove File from SVN",
        body: "Do you want to remove the following file from SVN?\nOld.java",
      }),
    );
  });

  it("does not stage the removal when cancelled, stages it when accepted", async () => {
    const path = "/p/Old.java";
    useVcs.setState({ kinds: { "/p": "subversion" } });
    mocks.onDelete = "ask";
    publish(file(path, null, "deleted"));
    mocks.ask.mockResolvedValue({ button: "cancel", checked: false });
    notifyFileOperation({ kind: "deleted", paths: [path] });
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();

    publish(file(path, null, "deleted"));
    mocks.ask.mockResolvedValue({ button: "ok", checked: false });
    notifyFileOperation({ kind: "deleted", paths: [path] });
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([path]);
  });
});

describe("Cocos Creator Git confirmations", () => {
  const path = "/p/assets/Player.ts";
  const metadata = path + ".meta";
  beforeEach(() => useProject.setState({ project: { root: "/p", cocos } as ProjectInfo }));

  it.each(["partial metadata", "partial source", "nested repository", "changed VCS", "project switch", "unchanged"])(
    "rechecks an existing Creator sidecar at the front of the staging queue: %s",
    async (change) => {
      publish(file(path), file(metadata));
      const gate = deferred<void>();
      const blocker = stageInOrder(() => gate.promise);
      try {
        createFile(path);
        await settle();
        expect(mocks.ask.mock.calls[0]![0].body).toContain("assets/Player.ts.meta");
        expect(mocks.stage).not.toHaveBeenCalled();
        if (change === "partial metadata") publish(file(path), file(metadata, "added", "modified"));
        if (change === "partial source") publish(file(path, "added", "modified"), file(metadata));
        if (change === "nested repository") useVcs.setState({ roots: ["/p", "/p/assets"] });
        if (change === "changed VCS") useVcs.setState({ kinds: { "/p": "subversion" } });
        if (change === "project switch") useProject.setState({ project: { root: "/other", cocos } as ProjectInfo });
      } finally {
        gate.resolve();
        await blocker;
      }
      await settle();
      const expected = change === "unchanged" ? [[path, metadata]] : change === "partial metadata" ? [[path]] : [];
      expect(mocks.stage.mock.calls.map(([files]) => files)).toEqual(expected);
    },
  );

  it("asks to remove the deleted resource and only its own deleted sidecar", async () => {
    mocks.onDelete = "ask";
    publish(
      file(path, null, "deleted"),
      file(metadata, null, "deleted"),
      file("/p/assets/Other.ts.meta", null, "deleted"),
    );
    notifyFileOperation({ kind: "deleted", paths: [path] });
    await settle();
    expect(mocks.ask.mock.calls[0]![0]).toMatchObject({
      title: "Remove File from Git",
      body: expect.stringContaining("assets/Player.ts\nassets/Player.ts.meta"),
    });
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([path, metadata]);
  });

  it.each(["snapshot", "already missing", "new deletion"])("uses the deletion evidence: %s", async (mode) => {
    mocks.onDelete = "silently";
    publish(...(mode === "already missing" ? [file(metadata, null, "deleted")] : []));
    const notifyDeleted = prepareDeletionNotification();
    publish(file(path, null, "deleted"), file(metadata, null, "deleted"));
    if (mode === "snapshot") notifyFileOperation({ kind: "deleted", paths: [path], deletedSidecars: [] });
    else notifyDeleted([path]);
    await settle();
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith(mode === "new deletion" ? [path, metadata] : [path]);
  });

  const dir = "/p/assets/ArtCopy";
  const child = dir + "/Test.ts";
  it.each([
    { shape: "children", entries: [child, child + ".meta"], expected: [child, child + ".meta"] },
    { shape: "collapsed", entries: [dir + "/"], expected: [dir] },
    { shape: "empty", entries: [], expected: [] },
  ])("includes the copied directory's own metadata with $shape Git status", async ({ entries, expected }) => {
    publish(...entries.map((p) => file(p)), file(dir + ".meta"), file("/p/assets/Other.meta"));
    createFile(dir);
    await settle();
    expect(mocks.ask.mock.calls[0]![0].body).toContain("assets/ArtCopy.meta");
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([...expected, dir + ".meta"]);
  });

  it.each(["deleted", "created"] as const)("respects cancellation and Never for %s pairs", async (kind) => {
    const asset = kind === "deleted" ? path : dir;
    const status = kind === "deleted" ? "deleted" : "untracked";
    publish(file(kind === "deleted" ? path : child, null, status), file(asset + ".meta", null, status));
    mocks.onDelete = "ask";
    mocks.ask.mockResolvedValueOnce({ button: "cancel", checked: false });
    notifyFileOperation({ kind, paths: [asset] });
    await settle();
    mocks.mode = "never";
    mocks.onDelete = "never";
    notifyFileOperation({ kind, paths: [asset] });
    await settle();
    expect(mocks.ask).toHaveBeenCalledTimes(1);
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it.each(
    (["deleted", "created"] as const).flatMap((kind) =>
      ["partial source", "partial sidecar", "nested repo", "SVN", "Unity"].map((change) => ({ kind, change })),
    ),
  )("rechecks $kind pairs after waiting for Git: $change", async ({ kind, change }) => {
    const target = kind === "deleted" ? path : dir;
    const source = kind === "deleted" ? path : child;
    const sidecar = target + ".meta";
    const status = kind === "deleted" ? "deleted" : "untracked";
    mocks.onDelete = "ask";
    publish(file(source, null, status), file(sidecar, null, status));
    const gate = deferred<void>();
    const blocker = stageInOrder(() => gate.promise);
    try {
      notifyFileOperation({ kind, paths: [target] });
      await settle();
      expect(mocks.ask.mock.calls[0]![0].body).toContain(sidecar.slice(3));
      expect(mocks.stage).not.toHaveBeenCalled();
      if (change === "partial source") publish(file(source, "modified", status), file(sidecar, null, status));
      if (change === "partial sidecar") publish(file(source, null, status), file(sidecar, "modified", status));
      if (change === "nested repo") useVcs.setState({ roots: ["/p", "/p/assets"] });
      if (change === "SVN") useVcs.setState({ kinds: { "/p": "subversion" } });
      if (change === "Unity") useProject.setState({ project: { root: "/p", unity: {}, cocos } as ProjectInfo });
    } finally {
      gate.resolve();
      await blocker;
    }
    await settle();
    expect(mocks.stage.mock.calls.map(([files]) => files)).toEqual(change === "partial sidecar" ? [[source]] : []);
  });

  it("preserves partial metadata even when a deletion explicitly lists both paths", async () => {
    mocks.onDelete = "ask";
    publish(file(path, null, "deleted"), file(metadata, null, "deleted"));
    mocks.ask.mockImplementationOnce(async () => {
      publish(file(path, null, "deleted"), file(metadata, "modified", "deleted"));
      return { button: "ok", checked: false };
    });
    notifyFileOperation({ kind: "deleted", paths: [path, metadata] });
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([path]);
  });

  it("does not add orphaned metadata if an empty copy disappears during confirmation", async () => {
    publish(file(dir + ".meta"));
    mocks.readDir.mockResolvedValueOnce({ status: "ok", data: [] }).mockRejectedValueOnce(new Error("gone"));
    createFile(dir);
    await settle();
    expect(mocks.ask).toHaveBeenCalledTimes(1);
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it("asks for the script and its exact sidecar together", async () => {
    publish(file(path), file(metadata), file("/p/assets/Other.ts.meta"));
    createFile(path);
    await settle();
    expect(mocks.ask.mock.calls[0]![0].body).toContain("assets/Player.ts.meta");
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([path, metadata]);
  });

  it("pairs delayed metadata without staging later script edits", async () => {
    publish(file(path));
    createFile(path);
    await settle();
    publish(file(path, "added", "modified"), file(metadata));
    await settle();
    expect(mocks.stage.mock.calls.map(([paths]) => paths)).toEqual([[path], [metadata]]);
    expect(useVcs.getState().status[0]!.unstaged).toBe("modified");
  });

  it.each(["cancel", "switch", "Unity"])("clears metadata consent after %s", async (reason) => {
    if (reason === "cancel") mocks.ask.mockResolvedValue({ button: "cancel", checked: false });
    publish(file(path));
    createFile(path);
    await settle();
    if (reason === "switch") useProject.setState({ project: { root: "/other", cocos } as ProjectInfo });
    if (reason === "Unity") useProject.setState({ project: { root: "/p", unity: {}, cocos } as ProjectInfo });
    publish(file(path, "added", null), file(metadata));
    await settle();
    expect(mocks.stage).toHaveBeenCalledTimes(reason === "cancel" ? 0 : 1);
  });

  it.each(["/p/extensions/bridge.js", "/p/assets2/Game.ts", "/p/assets/Game.ts.meta"])("skips %s", async (source) => {
    publish(file(source), file(source + ".meta"));
    createFile(source);
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([source]);
  });

  it("keeps the Creator pair together when external additions are enabled", async () => {
    mocks.mode = "silently";
    mocks.external = true;
    settingsChanged();
    await settle();
    mocks.refresh.mockImplementationOnce(async () => publish(file(path), file(metadata)));
    createFile(path);
    created(path, metadata);
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([path, metadata]);
  });

  it("drops a pending sidecar when the script is unstaged and added again", async () => {
    publish(file(path));
    createFile(path);
    await settle();
    publish(file(path));
    publish(file(path, "added", null), file(metadata));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([path]);
  });

  it.each(["unstaged", "restaged", "partial metadata", "nested repository", "changed VCS", "unchanged"])(
    "rechecks a delayed sidecar at the front of the staging queue: %s",
    async (change) => {
      publish(file(path));
      createFile(path);
      await settle();
      const gate = deferred<void>();
      const blocker = stageInOrder(() => gate.promise);
      const source = file(path, "added", null);
      publish(source, file(metadata));
      await settle();
      if (change === "unstaged" || change === "restaged") publish(file(path), file(metadata));
      if (change === "restaged") publish(source, file(metadata));
      if (change === "partial metadata") publish(source, file(metadata, "added", "modified"));
      if (change === "nested repository") useVcs.setState({ roots: ["/p", "/p/assets"] });
      if (change === "changed VCS") useVcs.setState({ kinds: { "/p": "subversion" } });
      gate.resolve();
      await blocker;
      await settle();
      expect(mocks.stage.mock.calls.map(([files]) => files)).toEqual(
        change === "unchanged" ? [[path], [metadata]] : [[path]],
      );
    },
  );

  it("respects Unity precedence even when both project markers are present", async () => {
    useProject.setState({ project: { root: "/p", unity: {}, cocos } as ProjectInfo });
    publish(file(path), file(metadata), file(asset), file(meta));
    createFile(path);
    await settle();
    createFile(asset);
    await settle();
    expect(mocks.stage.mock.calls.map(([paths]) => paths)).toEqual([[path], [asset, meta]]);
  });
});

describe("Unity new-file Git confirmations", () => {
  it("includes existing metadata in the confirmation and stages both files", async () => {
    publish(file(asset), file(meta));
    createFile();
    await settle();
    expect(mocks.ask.mock.calls[0]![0].body).toContain("Assets/New.cs.meta");
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([asset, meta]);
  });

  it("adds delayed metadata only, preserving later unstaged script edits", async () => {
    createFile();
    await settle();
    publish(file(asset, "added", "modified"), file(meta), file("/p/Assets/Other.cs.meta"));
    await settle();
    expect(mocks.stage.mock.calls.map(([paths]) => paths)).toEqual([[asset], [meta]]);
    expect(useVcs.getState().status[0]!.unstaged).toBe("modified");
    expect(mocks.ask).toHaveBeenCalledTimes(1);
  });

  it("finds metadata generated while the confirmation is open", async () => {
    mocks.ask.mockImplementationOnce(async () => {
      publish(file(asset), file(meta));
      return { button: "ok", checked: false };
    });
    createFile();
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([asset, meta]);
  });

  it("also pairs metadata in silent mode", async () => {
    mocks.mode = "silently";
    createFile();
    await settle();
    publish(file(asset, "added", null), file(meta));
    await settle();
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(mocks.stage).toHaveBeenLastCalledWith([meta]);
  });

  it("waits for a completed status refresh before adding delayed metadata", async () => {
    createFile();
    await settle();
    useVcs.setState({ loading: true });
    publish(file(asset, "added", null), file(meta));
    await settle();
    expect(mocks.stage).toHaveBeenCalledTimes(1);
    useVcs.setState({ loading: false });
    await settle();
    expect(mocks.stage).toHaveBeenLastCalledWith([meta]);
  });

  it("finds metadata generated during the initial staging operation", async () => {
    mocks.stage.mockImplementationOnce(async () => {
      publish(file(asset, "added", null), file(meta));
      return { status: "ok", data: null };
    });
    createFile();
    await settle();
    expect(mocks.stage.mock.calls.map(([paths]) => paths)).toEqual([[asset], [meta]]);
  });

  it.each(["declined", "never", "failure"])("does not follow metadata after %s", async (reason) => {
    if (reason === "declined") mocks.ask.mockResolvedValue({ button: "cancel", checked: false });
    if (reason === "never") mocks.mode = "never";
    if (reason === "failure") mocks.stage.mockRejectedValueOnce(new Error("stage failed"));
    createFile();
    await settle();
    const calls = mocks.stage.mock.calls.length;
    publish(file(asset, "added", null), file(meta));
    await settle();
    expect(mocks.stage).toHaveBeenCalledTimes(calls);
  });

  it.each(["unstage", "delete", "switch", "opening", "repository", "dispose"])(
    "cancels pending metadata after %s",
    async (reason) => {
      createFile();
      await settle();
      if (reason === "unstage") publish(file(asset));
      if (reason === "delete") publish(file(asset, "added", "deleted"));
      if (reason === "switch") useProject.setState({ project: { root: "/other", unity: {} } as ProjectInfo });
      if (reason === "opening") {
        useProject.setState({ opening: true, openingPath: "/other" });
        useProject.setState({ opening: false, openingPath: null });
      }
      if (reason === "repository") {
        useVcs.setState({ repo: "/p/other" });
        useVcs.setState({ repo: "/p" });
      }
      if (reason === "dispose") dispose();
      publish(file(asset, "added", null), file(meta));
      await settle();
      expect(mocks.stage).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["normal project", "outside Assets", "metadata itself"])("does not pair files in %s", async (reason) => {
    if (reason === "normal project") useProject.setState({ project: { root: "/p" } as ProjectInfo });
    const path = reason === "outside Assets" ? "/p/New.cs" : reason === "metadata itself" ? meta : asset;
    publish(file(path), file(path + ".meta"));
    createFile(path);
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([path]);
  });

  it.each(["modified", "ignored"] as const)("does not stage %s metadata", async (kind) => {
    createFile();
    await settle();
    publish(file(asset, "added", null), file(meta, null, kind));
    await settle();
    expect(mocks.stage).toHaveBeenCalledTimes(1);
  });

  it("does not repeatedly retry a failed metadata addition", async () => {
    createFile();
    await settle();
    mocks.stage.mockRejectedValueOnce(new Error("index locked"));
    publish(file(asset, "added", null), file(meta));
    await settle();
    publish(file(asset, "added", null), file(meta));
    await settle();
    expect(mocks.stage).toHaveBeenCalledTimes(2);
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "index locked" }));
  });

  it("does not stage files if the project changed while the dialog was open", async () => {
    mocks.ask.mockImplementationOnce(async () => {
      useProject.setState({ project: { root: "/other" } as ProjectInfo });
      return { button: "ok", checked: false };
    });
    createFile();
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it.each(["repository", "opening", "dispose"])("discards an open confirmation after %s", async (reason) => {
    mocks.ask.mockImplementationOnce(async () => {
      if (reason === "repository") useVcs.setState({ repo: "/p/nested" });
      if (reason === "opening") useProject.setState({ opening: true, openingPath: "/other" });
      if (reason === "dispose") dispose();
      return { button: "ok", checked: false };
    });
    createFile();
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it("does not stage a source or metadata staged by the user while the dialog was open", async () => {
    publish(file(asset), file(meta));
    mocks.ask.mockImplementationOnce(async () => {
      publish(file(asset, "added", "modified"), file(meta, "added", "modified"));
      return { button: "ok", checked: false };
    });
    createFile();
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it("preserves manually staged metadata even when it was explicitly included in the creation event", async () => {
    publish(file(asset), file(meta));
    mocks.ask.mockImplementationOnce(async () => {
      publish(file(asset), file(meta, "added", "modified"));
      return { button: "ok", checked: false };
    });
    notifyFileOperation({ kind: "created", paths: [asset, meta] });
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([asset]);
    expect(useVcs.getState().status[1]!.unstaged).toBe("modified");
  });

  it.each(["added", "modified", "ignored", "missing"] as const)(
    "rechecks metadata that becomes %s while the dialog is open",
    async (kind) => {
      publish(file(asset), file(meta));
      mocks.ask.mockImplementationOnce(async () => {
        publish(
          file(asset),
          ...(kind === "missing"
            ? []
            : [file(meta, kind === "added" ? "added" : null, kind === "added" ? "modified" : kind)]),
        );
        return { button: "ok", checked: false };
      });
      createFile();
      await settle();
      expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([asset]);
    },
  );

  it("waits for successful staging before following metadata", async () => {
    let complete!: () => void;
    mocks.stage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = () => resolve({ status: "ok", data: null });
        }),
    );
    createFile();
    await settle();
    publish(file(asset, "added", null), file(meta));
    await settle();
    expect(mocks.stage).toHaveBeenCalledTimes(1);
    complete();
    await settle();
    expect(mocks.stage.mock.calls.map(([paths]) => paths)).toEqual([[asset], [meta]]);
  });

  it("remembers an unstage while the initial staging response is still in flight", async () => {
    let complete!: () => void;
    mocks.stage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = () => resolve({ status: "ok", data: null });
        }),
    );
    createFile();
    await settle();
    publish(file(asset, "added", null));
    publish(file(asset));
    publish(file(asset, "added", null), file(meta));
    complete();
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([asset]);
  });

  it("does not re-add metadata already included in the successful initial operation", async () => {
    publish(file(asset), file(meta));
    let complete!: () => void;
    mocks.stage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = () => resolve({ status: "ok", data: null });
        }),
    );
    createFile();
    await settle();
    publish(file(asset, "added", null), file(meta, "added", null));
    publish(file(asset, "added", null), file(meta));
    complete();
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([asset, meta]);
  });

  it("does not follow metadata after an in-flight addition outlives its project", async () => {
    let complete!: () => void;
    mocks.stage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = () => resolve({ status: "ok", data: null });
        }),
    );
    createFile();
    await settle();
    useProject.setState({ opening: true, openingPath: "/other" });
    complete();
    await settle();
    publish(file(asset, "added", null), file(meta));
    await settle();
    expect(mocks.stage).toHaveBeenCalledTimes(1);
  });

  it("ignores incomplete or failed status snapshots", async () => {
    createFile();
    await settle();
    useVcs.setState({ statusLoaded: false });
    publish(file(asset));
    useVcs.setState({ statusLoaded: true, error: "refresh failed" });
    publish(file(asset, "added", "modified"), file(meta));
    await settle();
    expect(mocks.stage).toHaveBeenCalledTimes(1);
    useVcs.setState({ error: null });
    await settle();
    expect(mocks.stage).toHaveBeenLastCalledWith([meta]);
  });

  it("does not cancel an addition when the first refresh discovers the repository", async () => {
    useVcs.setState({ repo: null, roots: [], statusLoaded: false });
    mocks.refresh.mockImplementationOnce(async () => {
      useVcs.setState({ roots: ["/p"], repo: "/p", statusLoaded: true });
    });
    createFile();
    await settle();
    publish(file(asset, "added", null), file(meta));
    await settle();
    expect(mocks.stage.mock.calls.map(([paths]) => paths)).toEqual([[asset], [meta]]);
  });

  it("does not stage from a failed pre-addition refresh", async () => {
    mocks.ask.mockImplementationOnce(async () => {
      useVcs.setState({ error: "refresh failed" });
      return { button: "ok", checked: false };
    });
    createFile();
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it("rechecks the project after the pre-staging promise resolves", async () => {
    mocks.refresh.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      queueMicrotask(() => queueMicrotask(() => useProject.setState({ opening: true, openingPath: "/other" })));
    });
    createFile();
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it("does not infer metadata consent for children of a copied directory", async () => {
    createFile("/p/Assets");
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([asset]);
    publish(file(asset, "added", null), file(meta));
    await settle();
    expect(mocks.stage).toHaveBeenCalledTimes(1);
  });

  it("keeps a batch limited to the explicitly created files", async () => {
    const other = "/p/Assets/Other.cs";
    publish(file(asset), file(meta), file(other), file(`${other}.meta`));
    notifyFileOperation({ kind: "created", paths: [asset, asset] });
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([asset, meta]);
  });

  it.each([
    ["D:/Unity Project", "D:\\Unity Project\\Assets\\New.cs", "D:/Unity Project/Assets/New.cs"],
    ["//server/share/project", "\\\\server\\share\\project\\Assets\\New.cs", "//server/share/project/Assets/New.cs"],
    ["/p", "/p/Assets/Name\\Part.cs", "/p/Assets/Name\\Part.cs"],
    ["/project space", "/project space/Assets/角色.cs", "/project space/Assets/角色.cs"],
  ])("pairs files with native or literal path characters under %s", async (root, input, path) => {
    useProject.setState({ project: { root, unity: {} } as ProjectInfo });
    useVcs.setState({ root, roots: [root], repo: root });
    publish(file(path), file(`${path}.meta`));
    createFile(input);
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([path, `${path}.meta`]);
  });

  it.each(["/p/AssetsOther/New.cs", "/p/Packages/New.cs"])("does not pair %s outside Assets", async (path) => {
    publish(file(path), file(`${path}.meta`));
    createFile(path);
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([path]);
  });

  it("does not add files from another project's similarly named path", async () => {
    const other = "/project/Assets/New.cs";
    publish(file(other), file(`${other}.meta`));
    createFile(other);
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it("cancels metadata when the asset's repository disappears", async () => {
    useVcs.setState({ roots: ["/p", "/p/Assets"] });
    createFile();
    await settle();
    useVcs.setState({ roots: ["/p"] });
    publish(file(asset, "added", null), file(meta));
    await settle();
    expect(mocks.stage).toHaveBeenCalledTimes(1);
  });

  it("still cancels other pending additions while metadata staging is in flight", async () => {
    const other = "/p/Assets/Other.cs";
    publish(file(asset), file(other));
    notifyFileOperation({ kind: "created", paths: [asset, other] });
    await settle();
    let complete!: () => void;
    mocks.stage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = () => resolve({ status: "ok", data: null });
        }),
    );
    publish(file(asset, "added", null), file(meta), file(other, "added", null));
    await settle();
    publish(file(asset, "added", null), file(meta), file(other));
    publish(file(asset, "added", null), file(meta, "added", null), file(other, "added", null), file(`${other}.meta`));
    complete();
    await settle();
    expect(mocks.stage.mock.calls.map(([paths]) => paths)).toEqual([[asset, other], [meta]]);
  });
});

describe("files created outside OpenIDEA", () => {
  const existing = "/p/Existing.cs";
  const added = "/p/External.cs";
  const configure = async (mode = "silently", external = true) => {
    mocks.mode = mode;
    mocks.external = external;
    settingsChanged();
    await settle();
  };
  const enable = () => configure("silently", true);

  it.each([
    { mode: "ask", external: true, adds: 0 },
    { mode: "never", external: true, adds: 0 },
    { mode: "silently", external: false, adds: 0 },
    { mode: "silently", external: true, adds: 1 },
  ])("is active only with Add silently and the option on ($mode, $external)", async ({ mode, external, adds }) => {
    await configure(mode, external);
    if (adds) created(added);
    publish(file(asset), file(added));
    await settle();
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(mocks.stage).toHaveBeenCalledTimes(adds);
    if (adds) expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([added]);
  });

  it("does not add files in the initial snapshot when enabled at project open", async () => {
    mocks.mode = "silently";
    mocks.external = true;
    dispose();
    useVcs.setState({ statusLoaded: false, rootsSettled: false, loading: false, error: null, version: 0, status: [] });
    dispose = installFileConfirmations();
    publish(file(existing));
    useVcs.setState({ statusLoaded: true, rootsSettled: true });
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
    created(added);
    publish(file(existing), file(added));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([added]);
  });

  it("leaves files that were already unversioned before the option was enabled", async () => {
    publish(file(asset), file(existing));
    await settle();
    await enable();
    created(added);
    publish(file(asset), file(existing), file(added));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([added]);
  });

  it("does not add a pre-existing file when an ignore rule stops hiding it", async () => {
    const hidden = "/p/build/Existing.bin";
    await enable();
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [],
      modified: [],
      removed: [],
      ignoreRules: ["/p/.gitignore"],
    });
    publish(file(asset), file(hidden));
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
    created(added);
    publish(file(asset), file(hidden), file(added));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([added]);
  });

  it("never adds files still ignored by Git", async () => {
    await enable();
    const ignored = "/p/build/External.bin";
    created(ignored);
    publish(file(asset), file(ignored, null, "ignored"));
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it("pauses additions until the baseline refresh completes", async () => {
    const late = "/p/Late.cs";
    const refresh = deferred<void>();
    mocks.refresh.mockReturnValueOnce(refresh.promise);
    created(late);
    mocks.mode = "silently";
    mocks.external = true;
    settingsChanged();
    expect(mocks.refresh).toHaveBeenCalledOnce();
    publish(file(asset), file(late));
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
    refresh.resolve();
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
    created(added);
    publish(file(asset), file(late), file(added));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([added]);
  });

  it("stages a baseline path again after a stable refresh confirms it disappeared", async () => {
    publish(file(asset), file(existing));
    await settle();
    await enable();
    useVcs.setState({ loading: true });
    publish(file(asset));
    useVcs.setState({ loading: false, version: 1 });
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
    created(existing);
    publish(file(asset), file(existing));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([existing]);
  });

  it("does not re-add a file after it was automatically staged and manually unstaged", async () => {
    await enable();
    created(added);
    publish(file(asset), file(added));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([added]);
    publish(file(asset), file(added));
    await settle();
    created(added);
    publish(file(asset), file(added));
    await settle();
    expect(mocks.stage).toHaveBeenCalledTimes(1);
  });

  it("adds the files of a folder that was moved in", async () => {
    await enable();
    const inside = "/p/Moved/deep/File.cs";
    created("/p/Moved");
    publish(file(asset), file(inside), file("/p/MovedNot/File.cs"));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([inside]);
  });

  it("adds a file whose status arrives before the watcher reports it", async () => {
    await enable();
    publish(file(asset), file(added));
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
    created(added);
    publish(file(asset), file(added));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([added]);
  });

  it("stages a batch of new files with one call", async () => {
    await enable();
    const more = "/p/More.cs";
    created(added, more);
    publish(file(asset), file(added), file(more));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([added, more]);
  });

  it("does not add files seen while an IDE Git operation is running or on its follow-up refresh", async () => {
    await enable();
    const generated = "/p/Restored.cs";
    const end = beginGitWork();
    created(generated);
    publish(file(asset), file(generated));
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
    end();
    publish(file(asset), file(generated));
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
    created(added);
    publish(file(asset), file(generated), file(added));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([added]);
  });

  it("does not add files while a merge or rebase operation is paused", async () => {
    await enable();
    const conflict = "/p/Conflict.cs";
    useVcs.setState({ operations: { "/p": "merge" } });
    created(conflict);
    publish(file(asset), file(conflict));
    await settle();
    expect(mocks.stage).not.toHaveBeenCalled();
    useVcs.setState({ operations: {} });
    publish(file(asset), file(conflict));
    publish(file(asset), file(conflict));
    await settle();
    created(added);
    publish(file(asset), file(conflict), file(added));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([added]);
  });

  it("reports a failure once and does not retry on every refresh", async () => {
    await enable();
    mocks.stage.mockRejectedValueOnce(new Error("index locked"));
    created(added);
    publish(file(asset), file(added));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([added]);
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "index locked" }));
    publish(file(asset), file(added));
    await settle();
    expect(mocks.stage).toHaveBeenCalledTimes(1);
  });

  it("keeps IDE-created Unity files in the existing paired staging flow", async () => {
    await enable();
    mocks.refresh.mockImplementationOnce(async () => publish(file(asset), file(meta)));
    createFile();
    await settle();
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([asset, meta]);
  });

  it("serializes an IDE-created file addition behind external auto-add", async () => {
    await enable();
    const ide = "/p/Ide.cs";
    const first = deferred<{ status: "ok"; data: null }>();
    mocks.stage.mockImplementationOnce(() => first.promise);
    created(added);
    publish(file(asset), file(added));
    await settle();
    expect(mocks.stage).toHaveBeenCalledExactlyOnceWith([added]);
    publish(file(asset), file(added), file(ide));
    createFile(ide);
    await settle();
    expect(mocks.stage).toHaveBeenCalledTimes(1);
    first.resolve({ status: "ok", data: null });
    await settle();
    expect(mocks.stage.mock.calls.map(([paths]) => paths)).toEqual([[added], [ide]]);
  });
});
