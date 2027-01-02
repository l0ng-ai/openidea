import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeploymentServerValid } from "@/platform/remoteSettings";
import type { SyncEntry } from "@/platform/ipc";
import { hasIcon } from "@/ui/icons";

const mocks = vi.hoisted(() => ({
  actions: [] as { id: string; icon?: string; hidden?: boolean; run: (context: { arg: unknown }) => unknown }[],
  servers: [] as DeploymentServerValid[],
  groups: [] as { id: string; name: string; servers: string[] }[],
  defaultServer: "one",
  coverage: [] as { server: string; paths: string[]; skipped: { path: string; message: string }[] }[],
  choose: vi.fn(),
  notify: vi.fn(),
  upload: vi.fn(),
  overwrite: vi.fn(),
  vcsFileAt: vi.fn(),
  uploadRevisions: vi.fn(),
  commitFiles: vi.fn(),
  compare: vi.fn(),
  probe: vi.fn(),
  entryKind: vi.fn(),
  remoteOpen: vi.fn(),
  readText: vi.fn(),
  execute: vi.fn(),
  sync: vi.fn(),
  save: vi.fn(),
  release: vi.fn(),
  attachedPaths: [] as string[],
  desktop: false,
  openWindow: vi.fn(),
  info: vi.fn(),
  settingsSet: vi.fn(),
  autoUpload: "never",
}));
vi.mock("./windowBridge", () => ({ showDeploymentComparison: mocks.openWindow }));
vi.mock("@/editor/api", () => ({
  editorsFor: (path: string) => (mocks.attachedPaths.includes(path) ? [{}] : []),
  attachDocument: async () => ({ save: mocks.save, release: mocks.release }),
}));
vi.mock("@/platform/actions", () => ({
  executeAction: mocks.execute,
  registerActions: (actions: typeof mocks.actions) => {
    mocks.actions = actions;
    return () => {};
  },
}));
vi.mock("@/workbench/messages", () => ({ confirm: vi.fn() }));
vi.mock("@/platform/openUrl", () => ({ openExternalUrl: vi.fn() }));
vi.mock("@/platform/context", () => ({ getContext: () => ({}) }));
vi.mock("@/platform/project", () => ({
  relativePath: (root: string, path: string) => path.replace(`${root}/`, ""),
  useProject: { getState: () => ({ project: { root: "/project" } }), setState: vi.fn() },
}));
vi.mock("@/platform/workflowSettings", () => ({
  workflowSettings: () => ({
    deployment: {
      servers: mocks.servers,
      groups: mocks.groups,
      defaultServer: mocks.defaultServer,
      autoUpload: mocks.autoUpload,
    },
  }),
}));
vi.mock("@/workbench/contributions", () => ({
  notifications: () => ({ notify: mocks.notify }),
  projectViewSelection: () => [],
  changesViewSelection: () => [],
  toolWindowService: vi.fn(),
}));
vi.mock("@/workbench/inputDialogs", () => ({ chooseItem: mocks.choose }));
vi.mock("./ssh", () => ({ withSsh: (_: unknown, run: () => unknown) => run() }));
vi.mock("@/platform/ipc", () => ({
  call: (value: unknown) => value,
  nextRequestId: () => 1,
  isCancelled: () => false,
  isTauri: () => mocks.desktop,
  commands: {
    deployCoverage: async () => mocks.coverage,
    deployUpload: mocks.upload,
    deployOverwrite: mocks.overwrite,
    vcsFileAt: mocks.vcsFileAt,
    vcsCommitFiles: mocks.commitFiles,
    deployUploadRevisions: mocks.uploadRevisions,
    deployCompare: mocks.compare,
    fsProbe: mocks.probe,
    fsEntryKind: mocks.entryKind,
    remoteOpen: mocks.remoteOpen,
    fsReadText: mocks.readText,
    deploySync: mocks.sync,
    deployInfo: mocks.info,
    settingsSet: mocks.settingsSet,
  },
}));
import { compareRemoteFile, registerDeploymentActions, runSync, showConflicts } from "./actions";
import { useDeployment } from "./store";

async function run(id: string, paths = ["/project/a", "/project/b"]) {
  mocks.actions.find((action) => action.id === id)!.run({ arg: paths });
  await vi.waitFor(() =>
    expect(
      mocks.choose.mock.calls.length + mocks.notify.mock.calls.length + (useDeployment.getState().sync ? 1 : 0),
    ).toBeGreaterThan(0),
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.servers = ["one", "two"].map((id) => ({ id, name: id, kind: "local" }) as DeploymentServerValid);
  mocks.groups = [];
  mocks.defaultServer = "one";
  mocks.autoUpload = "never";
  mocks.coverage = [
    {
      server: "one",
      paths: ["/project/a"],
      skipped: [{ path: "/project/b", message: "Not covered by this server's mappings" }],
    },
    { server: "two", paths: [], skipped: [] },
  ];
  mocks.choose.mockResolvedValue(null);
  mocks.upload.mockResolvedValue({ files: 1, skipped: 1, errors: [] });
  mocks.commitFiles.mockResolvedValue([
    { path: "src/a.txt", kind: "modified", oldPath: null },
    { path: "src/gone.txt", kind: "deleted", oldPath: null },
  ]);
  mocks.uploadRevisions.mockResolvedValue({ files: 1, skipped: 1, errors: [] });
  mocks.compare.mockResolvedValue([]);
  mocks.probe.mockResolvedValue({ size: 8, binary: false, tooLarge: false });
  mocks.remoteOpen.mockResolvedValue("/cache/a");
  mocks.readText.mockResolvedValue("deployed");
  mocks.sync.mockResolvedValue({ files: 1, skipped: 0, errors: [] });
  mocks.save.mockResolvedValue(undefined);
  mocks.attachedPaths = [];
  mocks.desktop = false;
  mocks.openWindow.mockResolvedValue(undefined);
  useDeployment.setState({ sync: null });
  registerDeploymentActions();
});
describe("changed remote files", () => {
  const conflict = { server: "one", path: "/project/a", remotePath: "/app/a", version: "v1" };
  it("compares a save conflict with the affected server and leaves it untouched on Skip", async () => {
    mocks.defaultServer = "two";
    mocks.compare.mockResolvedValue([{ path: "a", remotePath: "/app/a", local: { size: 1 }, remote: { size: 1 } }]);
    showConflicts([conflict]);
    const warning = mocks.notify.mock.calls[0]![0];
    await warning.actions[0].run();
    expect(mocks.compare).toHaveBeenCalledWith(conflict.path, "one", 1);
    expect(mocks.execute).toHaveBeenCalledWith("vcs.openDiff", expect.objectContaining({ path: conflict.path }));
    const afterCompare = mocks.notify.mock.calls[1]![0];
    afterCompare.actions[1].run();
    await afterCompare.actions[2].run();
    expect(mocks.overwrite).not.toHaveBeenCalled();
  });
  it("keeps the selected commit when a second remote edit requires another decision", async () => {
    const latest = { ...conflict, version: "v2" };
    mocks.compare.mockResolvedValue([{ path: "a", remotePath: "/app/a", local: null, remote: { size: 1 } }]);
    mocks.vcsFileAt.mockResolvedValue("committed");
    mocks.overwrite.mockResolvedValueOnce({ files: 0, skipped: 1, errors: [], conflicts: [latest] });
    mocks.overwrite.mockResolvedValueOnce({ files: 1, skipped: 0, errors: [] });
    showConflicts([conflict], [{ path: conflict.path, revision: "commit" }]);
    await mocks.notify.mock.calls[0]![0].actions[0].run();
    expect(mocks.execute).toHaveBeenCalledWith(
      "vcs.openDiff",
      expect.objectContaining({ left: { type: "text", text: "committed", label: "commit" } }),
    );
    await mocks.notify.mock.calls[1]![0].actions[2].run();
    expect(mocks.overwrite).toHaveBeenCalledExactlyOnceWith(conflict, "commit", 1);
    await mocks.notify.mock.calls[2]![0].actions[2].run();
    expect(mocks.overwrite).toHaveBeenLastCalledWith(latest, "commit", 1);
  });
  it("only retries the conflicting file after explicit approval", async () => {
    mocks.upload.mockResolvedValue({ files: 0, skipped: 1, errors: [], conflicts: [conflict] });
    mocks.overwrite.mockResolvedValue({ files: 1, skipped: 0, errors: [] });
    await run("deployment.uploadToDefault", [conflict.path]);
    const warning = mocks.notify.mock.calls.find(([notice]) => notice.level === "warning")?.[0];
    expect(warning?.actions.map((a: { label: string }) => a.label)).toEqual(["Compare", "Skip", "Overwrite Remote"]);
    expect(mocks.overwrite).not.toHaveBeenCalled();
    await warning.actions[2].run();
    expect(mocks.overwrite).toHaveBeenCalledExactlyOnceWith(conflict, null, 1);
  });
});
describe("upload report", () => {
  it("tells sent files from unchanged ones and how to send those too", async () => {
    const unchanged = Array.from({ length: 1200 }, (_, i) => `src/${String(i).padStart(4, "0")}.js`);
    mocks.upload.mockResolvedValue({ files: 1, skipped: 3, errors: [], uploaded: ["src/edited.js"], unchanged });
    await run("deployment.uploadToDefault", ["/project"]);
    const report = mocks.notify.mock.calls.at(-1)![0];
    expect(report.title).toBe("Uploaded 1 files to one");
    render(report.body);
    const list = (title: string) => screen.getByText(title).closest("details")!;
    expect(list("Uploaded: 1").textContent).toContain("src/edited.js");
    expect(list("Uploaded: 1").open).toBe(true);
    expect(list("Skipped (unchanged): 1200").textContent).toMatch(/0000\.js.*0999\.jsand 200 more$/);
    expect(list("Skipped (unchanged): 1200").open).toBe(false);
    expect(screen.getByText(/turn on “Overwrite up-to-date files”/)).toBeTruthy();
    expect(screen.getByText("Skipped for other reasons: 3")).toBeTruthy();
  });
  it("reports an upload that sent nothing", async () => {
    mocks.upload.mockResolvedValue({ files: 0, skipped: 0, errors: [], unchanged: ["a"] });
    await run("deployment.uploadToDefault", ["/project/a"]);
    const report = mocks.notify.mock.calls.at(-1)![0];
    expect(report.title).toBe("Uploaded 0 files to one");
    render(report.body);
    expect(screen.queryByText(/^Uploaded:/)).toBeNull();
    expect(screen.getByText("Skipped (unchanged): 1")).toBeTruthy();
  });
});
describe("server groups", () => {
  it("offers a group with a covering server and uploads to each of its servers, past a failure", async () => {
    mocks.groups = [
      { id: "g", name: "Production", servers: ["one", "two"] },
      { id: "none", name: "Elsewhere", servers: ["two"] },
    ];
    mocks.coverage[1]!.paths = [];
    mocks.choose.mockResolvedValue("Production (group)");
    mocks.upload.mockRejectedValueOnce(new Error("connection refused"));
    await run("deployment.uploadTo");
    expect(mocks.choose).toHaveBeenCalledWith({ title: "Upload to", items: ["one", "Production (group)"] });
    await vi.waitFor(() =>
      expect(mocks.notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: "No selected paths can be deployed to two" }),
      ),
    );
    expect(mocks.upload).toHaveBeenCalledTimes(1);
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Cannot upload to one" }));
  });
  it("uploads to each server of the default group without asking", async () => {
    mocks.groups = [{ id: "g", name: "Production", servers: ["two", "one"] }];
    mocks.defaultServer = "g";
    mocks.coverage[1]!.paths = ["/project/a"];
    mocks.actions.find((action) => action.id === "deployment.uploadToDefault")!.run({ arg: ["/project/a"] });
    await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(2));
    expect(mocks.upload.mock.calls.map((c) => c[1])).toEqual(["two", "one"]);
    expect(mocks.choose).not.toHaveBeenCalled();
  });
  it("uploads to every covered server of the group in order", async () => {
    mocks.groups = [{ id: "g", name: "Production", servers: ["two", "one"] }];
    mocks.coverage[1]!.paths = ["/project/b"];
    mocks.choose.mockResolvedValue("Production (group)");
    await run("deployment.uploadTo");
    await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(2));
    expect(mocks.upload.mock.calls.map((c) => c[1])).toEqual(["two", "one"]);
  });
});
describe("files of a commit", () => {
  const arg = {
    paths: ["/project/a"],
    revisions: [
      { path: "/project/a", revision: "c1" },
      { path: "/project/gone", revision: null },
    ],
  };
  it.each(["deployment.uploadToDefault", "deployment.uploadTo"])(
    "%s uploads their content in the commit",
    async (id) => {
      mocks.uploadRevisions.mockResolvedValue({ files: 1, skipped: 1, errors: [] });
      mocks.choose.mockResolvedValue("one");
      mocks.actions.find((action) => action.id === id)!.run({ arg });
      await vi.waitFor(() => expect(mocks.uploadRevisions).toHaveBeenCalledExactlyOnceWith(arg.revisions, "one", 1));
      expect(mocks.upload).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "info" })));
    },
  );
});
describe("deploy commit", () => {
  const arg = { id: "abc123", repo: "/project" };

  it("uploads the files changed in the commit with their commit revisions, skipping deleted ones", async () => {
    mocks.coverage = [
      { server: "one", paths: ["/project/src/a.txt", "/project/src/gone.txt"], skipped: [] },
      { server: "two", paths: [], skipped: [] },
    ];
    mocks.choose.mockResolvedValue("one");
    await mocks.actions.find((action) => action.id === "deployment.deployCommit")!.run({ arg });
    expect(mocks.commitFiles).toHaveBeenCalledWith("/project", "abc123");
    expect(mocks.choose).toHaveBeenCalledWith({ title: "Deploy Commit to", items: ["one"] });
    expect(mocks.uploadRevisions).toHaveBeenCalledExactlyOnceWith(
      [
        { path: "/project/src/a.txt", revision: "abc123" },
        { path: "/project/src/gone.txt", revision: null },
      ],
      "one",
      1,
    );
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Uploaded 1 files to one" }));
  });

  it("deploys to each server of a chosen group and reports independently, past a failure", async () => {
    mocks.groups = [{ id: "g", name: "Production", servers: ["one", "two"] }];
    mocks.coverage = [
      { server: "one", paths: ["/project/src/a.txt"], skipped: [] },
      { server: "two", paths: ["/project/src/a.txt"], skipped: [] },
    ];
    mocks.choose.mockResolvedValue("Production (group)");
    mocks.uploadRevisions.mockRejectedValueOnce(new Error("connection refused"));
    await mocks.actions.find((action) => action.id === "deployment.deployCommit")!.run({ arg });
    expect(mocks.choose).toHaveBeenCalledWith({
      title: "Deploy Commit to",
      items: ["one", "two", "Production (group)"],
    });
    expect(mocks.uploadRevisions).toHaveBeenCalledTimes(2);
    expect(mocks.uploadRevisions.mock.calls.map((call) => call[1])).toEqual(["one", "two"]);
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Cannot upload to one" }));
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Uploaded 1 files to two" }));
  });

  it("warns when no server is configured", async () => {
    mocks.servers = [];
    await mocks.actions.find((action) => action.id === "deployment.deployCommit")!.run({ arg });
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "No deployment server configured" }));
    expect(mocks.commitFiles).not.toHaveBeenCalled();
  });

  it("reports when the commit has no files", async () => {
    mocks.commitFiles.mockResolvedValue([]);
    await mocks.actions.find((action) => action.id === "deployment.deployCommit")!.run({ arg });
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "No files in the commit to deploy" }));
    expect(mocks.choose).not.toHaveBeenCalled();
  });

  it("reports a commit that cannot be read", async () => {
    mocks.commitFiles.mockRejectedValueOnce(new Error("not a commit"));
    await mocks.actions.find((action) => action.id === "deployment.deployCommit")!.run({ arg });
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Cannot read the files of the commit" }),
    );
  });
});
describe("no default server", () => {
  const start = (id: string) => mocks.actions.find((action) => action.id === id)!.run({ arg: ["/project/a"] });

  it.each(
    [
      "deployment.uploadToDefault",
      "deployment.downloadFromDefault",
      "deployment.syncWithDefault",
      "deployment.compareWithDefault",
      "deployment.deleteFromServer",
      "deployment.openInBrowser",
    ].flatMap((id) => ["", "gone"].map((none) => [id, none] as const)),
  )("asks for a server, even when there is only one (%s, default %j)", async (id, none) => {
    mocks.servers = [mocks.servers[0]!];
    mocks.defaultServer = none;
    start(id);
    await vi.waitFor(() => expect(mocks.choose).toHaveBeenCalledWith(expect.objectContaining({ items: ["one"] })));
    // The chooser was cancelled: nothing ran.
    for (const command of [mocks.upload, mocks.compare, mocks.info]) expect(command).not.toHaveBeenCalled();
  });
  it("uploads to the server chosen", async () => {
    mocks.defaultServer = "";
    mocks.choose.mockResolvedValue("one");
    start("deployment.uploadToDefault");
    await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledWith(["/project/a"], "one", 1));
  });
  it("does not turn automatic upload on, but still turns it off", async () => {
    mocks.defaultServer = "";
    start("deployment.toggleAutoUpload");
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Automatic upload needs a default server" }),
    );
    expect(mocks.settingsSet).not.toHaveBeenCalled();
    mocks.autoUpload = "always";
    start("deployment.toggleAutoUpload");
    expect(mocks.settingsSet).toHaveBeenCalledWith("project", "deployment.autoUpload", '"never"');
  });
  it("turns automatic upload on with a default server", () => {
    start("deployment.toggleAutoUpload");
    expect(mocks.settingsSet).toHaveBeenCalledWith("project", "deployment.autoUpload", '"always"');
  });
});
describe("deployment eligibility", () => {
  it("keeps upstream's server-specific explanation when only one server is configured", async () => {
    mocks.servers = [mocks.servers[0]!];
    mocks.coverage[0]!.paths = [];
    await run("deployment.uploadTo");
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "No selected paths can be deployed to one" }),
    );
    expect(mocks.notify.mock.calls[0]![0].body.props.report.errors).toEqual(mocks.coverage[0]!.skipped);
  });
  it("opens the selected server and paths in a native window on desktop without an in-page comparison", async () => {
    mocks.desktop = true;
    mocks.choose.mockResolvedValue("one");
    await run("deployment.syncWith");
    await vi.waitFor(() => expect(mocks.openWindow).toHaveBeenCalledWith("one", ["/project/a", "/project/b"]));
    expect(useDeployment.getState().sync).toBeNull();
    expect(mocks.compare).not.toHaveBeenCalled();
  });
  it("opens default-server synchronization in a native window on desktop too", async () => {
    mocks.desktop = true;
    // The default server needs no choice, and on desktop nothing opens in the page.
    mocks.actions
      .find((action) => action.id === "deployment.syncWithDefault")!
      .run({ arg: ["/project/a", "/project/b"] });
    await vi.waitFor(() => expect(mocks.openWindow).toHaveBeenCalledWith("one", ["/project/a", "/project/b"]));
    expect(mocks.choose).not.toHaveBeenCalled();
    expect(useDeployment.getState().sync).toBeNull();
    expect(mocks.compare).not.toHaveBeenCalled();
  });
  it.each(["deployment.syncWith", "deployment.syncWithDefault"])(
    "reports a comparison window that cannot open (%s)",
    async (action) => {
      mocks.desktop = true;
      mocks.choose.mockResolvedValue("one");
      mocks.openWindow.mockRejectedValueOnce(new Error("window failed"));
      await run(action);
      await vi.waitFor(() =>
        expect(mocks.notify).toHaveBeenCalledWith(
          expect.objectContaining({ title: expect.stringContaining("Cannot open comparison") }),
        ),
      );
      expect(useDeployment.getState().sync).toBeNull();
    },
  );
  it("saves edits made in the local diff before synchronization and stops if saving fails", async () => {
    await run("deployment.syncWith");
    mocks.choose.mockResolvedValue("one");
    await run("deployment.syncWith");
    await vi.waitFor(() => expect(useDeployment.getState().sync?.entries).toEqual([]));
    const sync = useDeployment.getState().sync!;
    mocks.attachedPaths = ["/project/a"];
    await runSync([
      { path: "a", action: "upload" },
      { path: "b", action: "download" },
    ]);
    expect(mocks.save).toHaveBeenCalledOnce();
    expect(mocks.release).toHaveBeenCalledOnce();
    expect(mocks.save.mock.invocationCallOrder[0]).toBeLessThan(mocks.sync.mock.invocationCallOrder[0]!);
    useDeployment.setState({ sync });
    mocks.sync.mockClear();
    mocks.save.mockRejectedValueOnce(new Error("Cannot save local file"));
    await runSync([{ path: "a", action: "upload" }]);
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(useDeployment.getState().sync?.error).toBe("Cannot save local file");
  });
  it.each(["deployment.uploadTo", "deployment.downloadFrom", "deployment.syncWith"])(
    "filters %s and keeps a single option visible",
    async (id) => {
      await run(id);
      expect(mocks.choose).toHaveBeenCalledWith(expect.objectContaining({ items: ["one"] }));
    },
  );
  it.each(["deployment.uploadTo", "deployment.downloadFrom", "deployment.syncWith"])(
    "explains the rejected paths for %s and links settings",
    async (id) => {
      mocks.coverage[0]!.paths = [];
      await run(id);
      expect(mocks.choose).not.toHaveBeenCalled();
      expect(mocks.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "No deployment server covers the selected paths",
          actions: [expect.objectContaining({ label: "Configure…" })],
        }),
      );
      expect(mocks.notify.mock.calls[0]![0].body.props.report.errors).toEqual([
        { path: "/project/b", message: "one: Not covered by this server's mappings" },
      ]);
      expect(mocks.compare).not.toHaveBeenCalled();
    },
  );
  it("explains why the default cannot deploy the named file", async () => {
    mocks.coverage[0]!.paths = [];
    await run("deployment.uploadToDefault");
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.notify.mock.calls[0]![0].body.props.report.errors[0].path).toBe("/project/b");
  });
  it("compares every covered selection and retains skipped paths", async () => {
    mocks.coverage[0]!.paths.push("/project/c");
    mocks.choose.mockResolvedValue("one");
    await run("deployment.syncWith");
    await vi.waitFor(() => expect(mocks.compare).toHaveBeenCalledTimes(2));
    expect(useDeployment.getState().sync?.skipped?.[0]?.path).toBe("/project/b");
  });
  it("keeps the comparison and other choices after synchronizing a single file, then supports the next file", async () => {
    mocks.choose.mockResolvedValue("one");
    await run("deployment.syncWith");
    await vi.waitFor(() => expect(useDeployment.getState().sync?.entries).toEqual([]));
    const entries: SyncEntry[] = ["a", "b"].map((path) => ({
      path,
      remotePath: `/remote/${path}`,
      local: { size: 10, mtime: 2 },
      remote: { size: 5, mtime: 1 },
      status: "localNewer",
    }));
    useDeployment.setState((state) => ({
      sync: { ...state.sync!, entries, choices: { a: "upload", b: "deleteRemote" } },
    }));
    const refreshed = { ...entries[0]!, remote: entries[0]!.local, status: "same" as const };
    mocks.compare.mockResolvedValueOnce([refreshed]);
    await runSync([{ path: "a", action: "upload" }], "selected");
    expect(mocks.sync).toHaveBeenLastCalledWith([{ path: "a", action: "upload" }], "one", 1);
    expect(mocks.compare).toHaveBeenLastCalledWith("/project/a", "one", 1);
    expect(useDeployment.getState().sync).toMatchObject({
      running: false,
      request: null,
      choices: { a: "skip", b: "deleteRemote" },
      entries: [refreshed, entries[1]],
    });
    mocks.compare.mockResolvedValueOnce([{ ...entries[1]!, remote: null, status: "localOnly" }]);
    await runSync([{ path: "b", action: "deleteRemote" }], "selected");
    expect(useDeployment.getState().sync?.choices).toEqual({ a: "skip", b: "skip" });
    expect(useDeployment.getState().sync?.entries).toHaveLength(2);
  });
  it("retains failed selected operations for retry and does not change pending files when refresh fails", async () => {
    mocks.choose.mockResolvedValue("one");
    await run("deployment.syncWith");
    await vi.waitFor(() => expect(useDeployment.getState().sync?.entries).toEqual([]));
    const entries: SyncEntry[] = ["a", "b"].map((path) => ({
      path,
      remotePath: `/remote/${path}`,
      local: { size: 10, mtime: 2 },
      remote: null,
      status: "localOnly",
    }));
    useDeployment.setState((state) => ({ sync: { ...state.sync!, entries, choices: { a: "upload", b: "upload" } } }));
    mocks.sync.mockResolvedValueOnce({ files: 0, skipped: 0, errors: [{ path: "a", message: "Permission denied" }] });
    mocks.compare.mockResolvedValueOnce([entries[0]]);
    await runSync([{ path: "a", action: "upload" }], "selected");
    expect(useDeployment.getState().sync).toMatchObject({
      running: false,
      choices: { a: "upload", b: "upload" },
      error: "a: Permission denied",
    });
    mocks.compare.mockRejectedValueOnce(new Error("Connection lost"));
    await runSync([{ path: "a", action: "upload" }], "selected");
    expect(useDeployment.getState().sync).toMatchObject({
      running: false,
      request: null,
      choices: { a: "skip", b: "upload" },
      entries,
    });
    expect(useDeployment.getState().sync?.error).toContain("Could not refresh comparison: a: Connection lost");
  });
});

describe("Compare with Deployed Version", () => {
  const entry: SyncEntry = {
    path: "a",
    remotePath: "/deployed/a",
    local: { size: 5, mtime: 1 },
    remote: { size: 8, mtime: 2 },
    status: "remoteNewer",
  };
  const compare = (id: string, paths = ["/project/a"]) =>
    mocks.actions.find((action) => action.id === id)!.run({ arg: paths });

  it("opens a local file and a read-only snapshot from the default server in the standard diff viewer", async () => {
    mocks.compare.mockResolvedValue([entry]);
    await compare("deployment.compareWithDefault");
    expect(mocks.choose).not.toHaveBeenCalled();
    expect(mocks.compare).toHaveBeenCalledWith("/project/a", "one", 1);
    expect(mocks.execute).toHaveBeenCalledWith("vcs.openDiff", {
      path: "/project/a",
      title: "a",
      left: { type: "file", path: "/project/a", label: "Local: a" },
      right: { type: "text", text: "deployed", label: "one: /deployed/a" },
    });
    expect(mocks.sync).not.toHaveBeenCalled();
  });

  it("compares against the server chosen for the file", async () => {
    mocks.coverage[1]!.paths = ["/project/a"];
    mocks.choose.mockResolvedValue("two");
    mocks.compare.mockResolvedValue([entry]);
    await compare("deployment.compareWith");
    expect(mocks.choose).toHaveBeenCalledWith({ title: "Compare with Deployed Version on…", items: ["one", "two"] });
    expect(mocks.compare).toHaveBeenCalledWith("/project/a", "two", 1);
    expect(mocks.execute).toHaveBeenCalledWith(
      "vcs.openDiff",
      expect.objectContaining({ right: expect.objectContaining({ label: "two: /deployed/a" }) }),
    );
  });

  it("skips multiple selections, directories and a cancelled server choice", async () => {
    await compare("deployment.compareWithDefault", ["/project/a", "/project/b"]);
    mocks.probe.mockRejectedValueOnce(new Error("is a directory"));
    await compare("deployment.compareWithDefault", ["/project/folder"]);
    await compare("deployment.compareWith");
    expect(mocks.compare).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});

describe("Compare with Local Version (Remote Host)", () => {
  const two = () => mocks.servers[1]!;
  const remote = { path: "/srv/two/a", size: 8 };

  it("diffs the mapped local file with the clicked server file, on that server, without asking", async () => {
    mocks.entryKind.mockResolvedValue("file");
    await compareRemoteFile(two(), "/project/a", remote);
    expect(mocks.choose).not.toHaveBeenCalled();
    // The clicked remote path is used as is, not mapped back from the local path.
    expect(mocks.compare).not.toHaveBeenCalled();
    expect(mocks.remoteOpen).toHaveBeenCalledWith(expect.anything(), "/srv/two/a");
    expect(mocks.execute).toHaveBeenCalledWith("vcs.openDiff", {
      path: "/project/a",
      title: "a",
      left: { type: "file", path: "/project/a", label: "Local: a" },
      right: { type: "text", text: "deployed", label: "two: /srv/two/a" },
    });
  });

  it("shows a server-only file next to an empty local side", async () => {
    mocks.entryKind.mockRejectedValue(new Error("No such file or directory"));
    await compareRemoteFile(two(), "/project/new.php", { path: "/srv/two/new.php", size: 8 });
    expect(mocks.execute).toHaveBeenCalledWith(
      "vcs.openDiff",
      expect.objectContaining({
        left: { type: "text", text: "", label: "Local: (does not exist)" },
        right: { type: "text", text: "deployed", label: "two: /srv/two/new.php" },
      }),
    );
  });

  it("refuses a local folder and a local path outside the project", async () => {
    mocks.entryKind.mockResolvedValue("dir");
    await compareRemoteFile(two(), "/project/assets", remote);
    expect(mocks.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Select a file to compare its contents" }),
    );
    await compareRemoteFile(two(), "/projects-old/a", remote);
    expect(mocks.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ level: "warning", title: "Not mapped to a project path", body: "/projects-old/a" }),
    );
    expect(mocks.entryKind).toHaveBeenCalledTimes(1);
    expect(mocks.remoteOpen).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("refuses a file too large to show, before downloading it", async () => {
    mocks.entryKind.mockResolvedValue("file");
    await compareRemoteFile(two(), "/project/a", { path: "/srv/two/a", size: 9 * 1024 * 1024 });
    expect(mocks.remoteOpen).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "This file is too large to compare." }));
  });
});

describe("toolbar customization eligibility", () => {
  const byId = (id: string) => mocks.actions.find((action) => action.id === id);

  it.each([
    ["deployment.uploadToDefault", "export"],
    ["deployment.uploadTo", "export"],
    ["deployment.downloadFromDefault", "download"],
    ["deployment.downloadFrom", "download"],
    ["deployment.compareWithDefault", "diff"],
    ["deployment.compareWith", "diff"],
    ["deployment.syncWith", "refresh"],
    ["deployment.syncWithDefault", "refresh"],
  ])("exposes %s with a valid icon (%s) for Customize Main Toolbar", (id, icon) => {
    const action = byId(id);
    expect(action).toBeDefined();
    expect(action?.hidden).toBeFalsy();
    expect(action?.icon).toBe(icon);
    expect(hasIcon(action!.icon!)).toBe(true);
  });

  it("keeps internal actions hidden and Automatic Upload iconless", () => {
    for (const id of [
      "deployment.deployCommit",
      "deployment.uploadLocalInto",
      "deployment.uploadFiles",
      "deployment.uploadFolder",
      "deployment.downloadRemoteInto",
      "deployment.syncWithLocal",
      "deployment.compareWithLocal",
    ]) {
      expect(byId(id)?.hidden).toBe(true);
    }
    expect(byId("deployment.toggleAutoUpload")?.icon).toBeUndefined();
    expect(byId("deployment.deleteFromServer")?.icon).toBe("trash");
    expect(byId("deployment.browseRemoteHost")?.icon).toBe("web");
    expect(byId("deployment.openInBrowser")?.icon).toBe("web");
    expect(byId("deployment.configure")?.icon).toBe("settings");
  });
});
