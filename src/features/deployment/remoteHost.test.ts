import { beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_DEPLOYMENT_SERVER, DEFAULT_SSH_CONFIG } from "@/platform/remoteSettings";
import { p2pTargetId, sshTargetId, type RemoteHostTarget } from "./model";
import {
  chooseUploadFiles,
  chooseUploadFolder,
  compareWithLocal,
  downloadTo,
  downloadToProject,
  ensureRoot,
  navigateRoot,
  readRemoteFile,
  syncWithLocal,
  uploadLocalInto,
} from "./remoteHost";
import { promptSecret, useDeployment } from "./store";

const ipc = vi.hoisted(() => ({
  root: vi.fn(),
  resolveRoot: vi.fn(),
  list: vi.fn(),
  download: vi.fn(),
  downloadInto: vi.fn(),
  notify: vi.fn(),
  openDialog: vi.fn(),
  fsEntryKind: vi.fn(),
  selection: vi.fn(() => ["/project/src"] as string[]),
  upload: vi.fn(),
  remoteOpen: vi.fn(),
  remoteReadBytes: vi.fn(),
  report: vi.fn(),
  confirm: vi.fn(),
  compare: vi.fn(),
  compareRemote: vi.fn(),
  workflowSettings: vi.fn(() => ({
    deployment: { servers: [] as unknown[], groups: [], defaultServer: null, autoUpload: "never" },
    ssh: { configs: [] as unknown[] },
  })),
}));
vi.mock("./actions", () => ({
  downloadPaths: ipc.download,
  openComparison: ipc.compare,
  compareRemoteFile: ipc.compareRemote,
  downloadRemoteInto: ipc.downloadInto,
  showReport: ipc.report,
}));
vi.mock("./ssh", () => ({ withSsh: (_: string, run: () => unknown) => run() }));
vi.mock("@/ui", () => ({ copyText: vi.fn() }));
vi.mock("@/workbench/inputDialogs", () => ({ promptInput: vi.fn() }));
vi.mock("@/workbench/messages", () => ({ confirm: ipc.confirm }));
vi.mock("@/platform/dialog", () => ({ open: (...args: unknown[]) => ipc.openDialog(...args) }));
vi.mock("@/platform/project", () => ({
  useProject: { getState: () => ({ project: { root: "/project" } }), subscribe: vi.fn() },
}));
vi.mock("@/platform/workflowSettings", () => ({ workflowSettings: () => ipc.workflowSettings() }));
vi.mock("@/workbench/contributions", () => ({
  notifications: () => ({ notify: ipc.notify }),
  projectViewSelection: () => ipc.selection(),
  editorService: () => ({ openFile: vi.fn() }),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: {
    deployServerRoot: ipc.root,
    remoteResolveRoot: ipc.resolveRoot,
    remoteList: ipc.list,
    fsEntryKind: ipc.fsEntryKind,
    remoteUploadInto: ipc.upload,
    remoteOpen: ipc.remoteOpen,
    remoteReadBytes: ipc.remoteReadBytes,
  },
}));

beforeEach(() => {
  useDeployment.setState({ trees: {}, customRoots: {}, irohHosts: [] });
  vi.clearAllMocks();
  ipc.root.mockResolvedValue({ status: "ok", data: { root: "/srv", mappings: [] } });
  ipc.resolveRoot.mockResolvedValue({ status: "ok", data: "/home/dev" });
  ipc.list.mockResolvedValue({ status: "ok", data: [] });
  ipc.openDialog.mockResolvedValue("/project/src");
  ipc.fsEntryKind.mockResolvedValue({ status: "ok", data: "dir" });
  ipc.selection.mockReturnValue(["/project/src"]);
  ipc.upload.mockResolvedValue({ status: "ok", data: { files: 1, skipped: 0, errors: [] } });
  ipc.remoteOpen.mockResolvedValue({ status: "ok", data: "/cache/srv/a.txt" });
  ipc.remoteReadBytes.mockResolvedValue({ status: "ok", data: "T0s=" });
  ipc.confirm.mockResolvedValue(false);
});

const uploadServer = { ...DEFAULT_DEPLOYMENT_SERVER, id: "upload", sshConfig: "ssh", rootPath: "/srv", mappings: [] };
const existingFile = {
  name: "a.txt",
  path: "/srv/a.txt",
  isDir: false,
  isSymlink: false,
  size: 3,
  mtime: null,
  permissions: "",
};

it("uploads project-external paths without mappings and refreshes the destination", async () => {
  await ensureRoot(uploadServer);
  ipc.list.mockClear();
  await uploadLocalInto(uploadServer, ["C:/Downloads/a.txt"], "/srv");
  expect(ipc.upload).toHaveBeenCalledWith(
    { kind: "sftp", ssh: "ssh" },
    ["C:/Downloads/a.txt"],
    "/srv",
    false,
    expect.any(Number),
  );
  expect(ipc.confirm).not.toHaveBeenCalled();
  expect(ipc.list).toHaveBeenCalledTimes(2);
  expect(ipc.report).toHaveBeenCalledWith({ files: 1, skipped: 0, errors: [] }, "upload", uploadServer);
});

it("does not write on collision cancellation and enables replacement only after approval", async () => {
  await ensureRoot(uploadServer);
  ipc.list.mockResolvedValue({ status: "ok", data: [existingFile] });
  await uploadLocalInto(uploadServer, ["C:\\Downloads\\a.txt"], "/srv");
  expect(ipc.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Replace Existing Files?" }));
  expect(ipc.upload).not.toHaveBeenCalled();
  ipc.confirm.mockResolvedValueOnce(true);
  await uploadLocalInto(uploadServer, ["C:\\Downloads\\a.txt"], "/srv");
  expect(ipc.upload).toHaveBeenCalledWith(
    expect.anything(),
    ["C:\\Downloads\\a.txt"],
    "/srv",
    true,
    expect.any(Number),
  );
});

it("refreshes expanded descendants after partial failure or cancellation", async () => {
  await ensureRoot(uploadServer);
  const tree = useDeployment.getState().trees.upload!;
  useDeployment.setState({ trees: { upload: { ...tree, expanded: new Set(["/srv/assets", "/other"]) } } });
  for (const kind of ["cancelled", "io"]) {
    ipc.list.mockClear();
    ipc.upload.mockResolvedValueOnce({ status: "error", error: { kind, message: "upload interrupted" } });
    // oxlint-disable-next-line no-await-in-loop -- each iteration resets the mocks and asserts its own failure path before the next kind runs.
    await uploadLocalInto(uploadServer, ["/outside/a.txt"], "/srv");
    expect(ipc.list.mock.calls.map((call) => call[1])).toEqual(["/srv", "/srv", "/srv/assets"]);
  }
  expect(ipc.notify).toHaveBeenCalledTimes(1);
});

it("Upload Files… sends all selected paths and leaves picker cancellation untouched", async () => {
  ipc.openDialog.mockResolvedValueOnce(["/outside/a.txt", "/outside/b.txt"]);
  await chooseUploadFiles(uploadServer, "/srv");
  expect(ipc.openDialog).toHaveBeenCalledWith(expect.objectContaining({ multiple: true, directory: false }));
  expect(ipc.upload).toHaveBeenCalledWith(
    expect.anything(),
    ["/outside/a.txt", "/outside/b.txt"],
    "/srv",
    false,
    expect.any(Number),
  );
  ipc.openDialog.mockResolvedValueOnce(null);
  await chooseUploadFiles(uploadServer, "/srv");
  expect(ipc.upload).toHaveBeenCalledTimes(1);
});

it("reloads a server's tree when changing its filesystem type or root", async () => {
  const server = { ...DEFAULT_DEPLOYMENT_SERVER, id: "existing", sshConfig: "ssh", rootPath: "/srv" };
  await ensureRoot(server);
  expect(ipc.list).toHaveBeenLastCalledWith({ kind: "sftp", ssh: "ssh" }, "/srv");
  await ensureRoot(server);
  expect(ipc.root).toHaveBeenCalledTimes(1);
  const local = { ...server, kind: "local" as const };
  await ensureRoot(local);
  expect(ipc.list).toHaveBeenLastCalledWith({ kind: "local" }, "/srv");
  ipc.root.mockResolvedValue({ status: "ok", data: { root: "/mounted", mappings: [] } });
  await ensureRoot({ ...local, rootPath: "/mounted" });
  expect(ipc.list).toHaveBeenLastCalledWith({ kind: "local" }, "/mounted");
  expect(useDeployment.getState().trees.existing?.root).toBe("/mounted");
});

it("Upload Folder… picks a directory and uploads it under its own name, with cancellation leaving it untouched", async () => {
  ipc.openDialog.mockResolvedValueOnce("/outside/photos");
  await chooseUploadFolder(uploadServer, "/srv/assets");
  expect(ipc.openDialog).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Upload Folder", directory: true, multiple: false }),
  );
  expect(ipc.upload).toHaveBeenCalledWith(
    expect.anything(),
    ["/outside/photos"],
    "/srv/assets",
    false,
    expect.any(Number),
  );
  ipc.list.mockClear();
  ipc.openDialog.mockResolvedValueOnce(null);
  await chooseUploadFolder(uploadServer, "/srv/assets");
  expect(ipc.upload).toHaveBeenCalledTimes(1);
  expect(ipc.list).not.toHaveBeenCalled();
});

it("refreshes resolved mappings when the local mapping changes", async () => {
  const server = { ...DEFAULT_DEPLOYMENT_SERVER, id: "local", kind: "local" as const };
  await ensureRoot(server);
  const mappings = [{ local: "/project/src", deployment: "/srv" }];
  ipc.root.mockResolvedValue({ status: "ok", data: { root: "/srv", mappings } });
  await ensureRoot({ ...server, mappings: [{ local: "/alias", deployment: "/", web: "" }] });
  expect(ipc.root).toHaveBeenCalledTimes(2);
  expect(useDeployment.getState().trees.local?.mappings).toEqual(mappings);
});

it("downloads using backend-resolved folders instead of the configured alias", async () => {
  const server = {
    ...DEFAULT_DEPLOYMENT_SERVER,
    id: "local",
    kind: "local" as const,
    mappings: [{ local: "/alias", deployment: ".", web: "" }],
  };
  const mappings = [{ local: "/project/src", deployment: "/srv" }];
  ipc.root.mockResolvedValue({ status: "ok", data: { root: "/srv", mappings } });
  const entry = {
    path: "/srv/a.txt",
    name: "a.txt",
    isDir: false,
    isSymlink: false,
    size: 5,
    mtime: null,
    permissions: "rw-r--r--",
  };
  await downloadToProject(server, [entry]);
  expect(ipc.download).toHaveBeenCalledWith(server, ["/project/src/a.txt"]);
  ipc.download.mockClear();
  ipc.root.mockResolvedValue({ status: "ok", data: { root: "/srv", mappings: [] } });
  await downloadToProject(server, [entry]);
  expect(ipc.download).not.toHaveBeenCalled();
  expect(ipc.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Not mapped to a project path" }));
});

it("Download to… preselects the Project view folder and downloads by remote basename", async () => {
  const server = { ...DEFAULT_DEPLOYMENT_SERVER, id: "sftp", sshConfig: "ssh", rootPath: "/home" };
  const entry = {
    path: "/home/user/www/example.ch/current/drush",
    name: "drush",
    isDir: true,
    isSymlink: false,
    size: 0,
    mtime: null,
    permissions: "rwxr-xr-x",
  };
  await downloadTo(server, [entry]);
  expect(ipc.fsEntryKind).toHaveBeenCalledWith("/project/src");
  expect(ipc.openDialog).toHaveBeenCalledWith(
    expect.objectContaining({ directory: true, defaultPath: "/project/src" }),
  );
  expect(ipc.downloadInto).toHaveBeenCalledWith(server, ["/home/user/www/example.ch/current/drush"], "/project/src");

  ipc.openDialog.mockResolvedValueOnce(null);
  await downloadTo(server, [entry]);
  expect(ipc.downloadInto).toHaveBeenCalledTimes(1);

  ipc.selection.mockReturnValueOnce(["/project/src/a.txt"]);
  ipc.fsEntryKind.mockResolvedValueOnce({ status: "ok", data: "file" });
  ipc.openDialog.mockResolvedValueOnce("/chosen");
  await downloadTo(server, [entry]);
  expect(ipc.openDialog).toHaveBeenLastCalledWith(expect.objectContaining({ defaultPath: "/project/src" }));
  expect(ipc.downloadInto).toHaveBeenLastCalledWith(server, [entry.path], "/chosen");
});

it("Sync with Local… compares the selected remote path with the local path its mapping gives", async () => {
  const server = { ...uploadServer, id: "sync-local" };
  ipc.root.mockResolvedValue({
    status: "ok",
    data: { root: "/srv", mappings: [{ local: "/project/site", deployment: "/srv/www" }] },
  });
  await syncWithLocal(server, "/srv/www/css");
  expect(ipc.compare).toHaveBeenCalledWith(server, ["/project/site/css"]);

  await syncWithLocal(server, "/srv/www");
  expect(ipc.compare).toHaveBeenLastCalledWith(server, ["/project/site"]);
});

it("Sync with Local… on an unmapped path says so and compares nothing", async () => {
  const server = { ...uploadServer, id: "sync-unmapped" };
  ipc.root.mockResolvedValue({
    status: "ok",
    data: { root: "/srv", mappings: [{ local: "/project/site", deployment: "/srv/www" }] },
  });
  await syncWithLocal(server, "/srv/logs");
  expect(ipc.compare).not.toHaveBeenCalled();
  expect(ipc.notify).toHaveBeenCalledWith(
    expect.objectContaining({ level: "warning", title: "Not mapped to a project path", body: "logs" }),
  );
});

it("Compare with Local Version diffs a remote file with the local file its mapping gives", async () => {
  const server = { ...uploadServer, id: "compare-local" };
  ipc.root.mockResolvedValue({
    status: "ok",
    data: {
      root: "/srv",
      mappings: [
        { local: "/project/site", deployment: "/srv/www" },
        { local: "/project/admin", deployment: "/srv/www/admin" },
      ],
    },
  });
  ipc.list.mockImplementation(async (_: unknown, path: string) => ({
    status: "ok",
    data: path === "/srv" ? [{ ...existingFile, name: "index.php", path: "/srv/www/index.php", size: 42 }] : [],
  }));
  await compareWithLocal(server, "/srv/www/index.php");
  expect(ipc.compareRemote).toHaveBeenCalledWith(server, "/project/site/index.php", {
    path: "/srv/www/index.php",
    size: 42,
  });

  // The most specific mapping wins, as for Sync with Local…; the clicked path is compared.
  await compareWithLocal(server, "/srv/www/admin/ünïcode файл.php");
  expect(ipc.compareRemote).toHaveBeenLastCalledWith(server, "/project/admin/ünïcode файл.php", {
    path: "/srv/www/admin/ünïcode файл.php",
    size: 0,
  });
  expect(ipc.compare).not.toHaveBeenCalled();
});

it("Compare with Local Version on an unmapped or escaping path says so and compares nothing", async () => {
  const server = { ...uploadServer, id: "compare-unmapped" };
  ipc.root.mockResolvedValue({
    status: "ok",
    data: { root: "/srv", mappings: [{ local: "/project/site", deployment: "/srv/www" }] },
  });
  await compareWithLocal(server, "/srv/logs/error.log");
  await compareWithLocal(server, "/srv/www/../secrets.env");
  // A sibling folder that only shares the mapping's prefix is not under it.
  await compareWithLocal(server, "/srv/www-old/index.php");
  expect(ipc.compareRemote).not.toHaveBeenCalled();
  expect(ipc.notify).toHaveBeenCalledTimes(3);
  expect(ipc.notify).toHaveBeenCalledWith(
    expect.objectContaining({ level: "warning", title: "Not mapped to a project path", body: "error.log" }),
  );
});

it("Compare with Local Version does nothing while the server root cannot be read", async () => {
  const server = { ...uploadServer, id: "compare-offline" };
  ipc.root.mockResolvedValue({ status: "error", error: { kind: "io", message: "Connection refused" } });
  await compareWithLocal(server, "/srv/www/index.php");
  expect(ipc.compareRemote).not.toHaveBeenCalled();
});

it("resolves home root and navigates custom folders for direct SSH targets", async () => {
  const sshTarget: RemoteHostTarget = {
    kind: "ssh",
    id: sshTargetId("prod"),
    label: "SSH: Prod",
    config: { ...DEFAULT_SSH_CONFIG, id: "prod", name: "Prod", host: "prod.example" },
  };
  await ensureRoot(sshTarget);
  expect(ipc.resolveRoot).toHaveBeenCalledWith({ kind: "sftp", ssh: "prod" }, "~");
  expect(ipc.list).toHaveBeenCalledWith({ kind: "sftp", ssh: "prod" }, "/home/dev");
  expect(useDeployment.getState().trees[sshTarget.id]?.root).toBe("/home/dev");

  ipc.resolveRoot.mockResolvedValueOnce({ status: "ok", data: "/var/log" });
  await navigateRoot(sshTarget, "/var/log");
  expect(ipc.resolveRoot).toHaveBeenLastCalledWith({ kind: "sftp", ssh: "prod" }, "/var/log");
  expect(ipc.list).toHaveBeenLastCalledWith({ kind: "sftp", ssh: "prod" }, "/var/log");
  expect(useDeployment.getState().trees[sshTarget.id]?.root).toBe("/var/log");

  await uploadLocalInto(sshTarget, ["/Users/dev/app.tar.gz"], "/var/log");
  expect(ipc.upload).toHaveBeenCalledWith(
    { kind: "sftp", ssh: "prod" },
    ["/Users/dev/app.tar.gz"],
    "/var/log",
    false,
    expect.any(Number),
  );
});

it("resolves root, navigates folders, uploads, and reads bytes for paired P2P targets", async () => {
  const host = { id: "iroh-devbox-1", name: "devbox", pairedAt: 100, sshConfig: null };
  useDeployment.setState({ irohHosts: [host] });
  const p2pTarget: RemoteHostTarget = {
    kind: "p2p",
    id: p2pTargetId(host.id),
    label: "P2P: devbox",
    host,
  };
  await ensureRoot(p2pTarget);
  expect(ipc.resolveRoot).toHaveBeenCalledWith({ kind: "iroh", host: "iroh-devbox-1" }, "~");
  expect(ipc.list).toHaveBeenCalledWith({ kind: "iroh", host: "iroh-devbox-1" }, "/home/dev");

  ipc.resolveRoot.mockResolvedValueOnce({ status: "ok", data: "/home/dev/work" });
  await navigateRoot(p2pTarget, "/home/dev/work");
  expect(ipc.resolveRoot).toHaveBeenLastCalledWith({ kind: "iroh", host: "iroh-devbox-1" }, "/home/dev/work");
  expect(ipc.list).toHaveBeenLastCalledWith({ kind: "iroh", host: "iroh-devbox-1" }, "/home/dev/work");

  await uploadLocalInto(p2pTarget, ["/Users/dev/notes.md"], "/home/dev/work");
  expect(ipc.upload).toHaveBeenCalledWith(
    { kind: "iroh", host: "iroh-devbox-1" },
    ["/Users/dev/notes.md"],
    "/home/dev/work",
    false,
    expect.any(Number),
  );

  ipc.remoteReadBytes.mockResolvedValueOnce({ status: "ok", data: "T0s=" });
  expect(await readRemoteFile(p2pTarget.id, "/home/dev/work/notes.md", 1024)).toEqual(Uint8Array.of(79, 75));
  expect(ipc.remoteReadBytes).toHaveBeenCalledWith(
    { kind: "iroh", host: "iroh-devbox-1" },
    "/home/dev/work/notes.md",
    1024,
  );
});

it("readRemoteFile reads remote bytes via remoteReadBytes without touching remoteOpen or cached listings", async () => {
  ipc.workflowSettings.mockReturnValue({
    deployment: { servers: [uploadServer], groups: [], defaultServer: null, autoUpload: "never" },
    ssh: { configs: [] },
  });

  expect(await readRemoteFile("missing", "/srv/a.txt", 1024)).toBeNull();
  expect(ipc.remoteReadBytes).not.toHaveBeenCalled();

  ipc.remoteReadBytes.mockResolvedValueOnce({ status: "ok", data: "T0s=" });
  expect(await readRemoteFile("upload", "/srv/shrank.bin", 1024)).toEqual(Uint8Array.of(79, 75));
  expect(ipc.remoteReadBytes).toHaveBeenCalledWith({ kind: "sftp", ssh: "ssh" }, "/srv/shrank.bin", 1024);
  expect(ipc.remoteOpen).not.toHaveBeenCalled();

  // Oversized / folder rejections from remoteReadBytes return null instead of throwing.
  ipc.remoteReadBytes.mockResolvedValueOnce({
    status: "error",
    error: { kind: "invalidInput", message: "File exceeds maximum size of 1024 bytes" },
  });
  expect(await readRemoteFile("upload", "/srv/unlisted-big.bin", 1024)).toBeNull();

  // User cancellation still propagates so multi-file drops stop prompting.
  ipc.remoteReadBytes.mockResolvedValueOnce({
    status: "error",
    error: { kind: "cancelled", message: "Cancelled" },
  });
  await expect(readRemoteFile("upload", "/srv/a.txt", 1024)).rejects.toThrow();
});

it("promptSecret queues concurrent prompts FIFO instead of falsely cancelling the first caller", async () => {
  const first = promptSecret("ssh-a", "Password A");
  const second = promptSecret("ssh-b", "Password B");

  expect(useDeployment.getState().secret?.ssh).toBe("ssh-a");
  useDeployment.getState().secret!.resolve({ secret: "pw-a", save: false });
  expect(await first).toEqual({ secret: "pw-a", save: false });

  expect(useDeployment.getState().secret?.ssh).toBe("ssh-b");
  useDeployment.getState().secret!.resolve({ secret: "pw-b", save: true });
  expect(await second).toEqual({ secret: "pw-b", save: true });
  expect(useDeployment.getState().secret).toBeNull();
});

it("promptSecret asks once for concurrent requests to the same SSH configuration", async () => {
  const first = promptSecret("ssh-a", "Password A");
  const other = promptSecret("ssh-b", "Password B");
  const again = promptSecret("ssh-a", "Password A");
  expect(again).toBe(first);

  useDeployment.getState().secret!.resolve({ secret: "pw-a", save: false });
  expect(await again).toEqual({ secret: "pw-a", save: false });

  // The next prompt is the other configuration, not a second one for ssh-a.
  expect(useDeployment.getState().secret?.ssh).toBe("ssh-b");
  useDeployment.getState().secret!.resolve(null);
  expect(await other).toBeNull();
  expect(useDeployment.getState().secret).toBeNull();

  // Once answered, a later request asks again.
  const later = promptSecret("ssh-a", "Password A");
  expect(later).not.toBe(first);
  expect(useDeployment.getState().secret?.ssh).toBe("ssh-a");
  useDeployment.getState().secret!.resolve(null);
  expect(await later).toBeNull();
});
