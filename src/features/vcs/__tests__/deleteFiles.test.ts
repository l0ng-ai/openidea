import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetPairedProject, usePairedHost } from "@/platform/hostCommands";
import { setInvokeRoute, setMachineRoute } from "@/platform/tauriCore";
import type { FileStatus, RemoteSession } from "@/bindings";
import type { MenuItem } from "@/ui";
import type { ChangeNode } from "../changes";

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  fsDelete: vi.fn(),
  fsDeleteMany: vi.fn(),
  notify: vi.fn(),
  schedule: vi.fn(),
  refresh: vi.fn(),
  call: vi.fn(),
  ask: vi.fn(),
  trash: vi.fn(async (): Promise<"trash" | "none" | "unknown"> => "trash"),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: mocks.call,
    commands: { ...real.commands, fsDelete: mocks.fsDelete, fsDeleteMany: mocks.fsDeleteMany },
  };
});
vi.mock("../store", async (original) => ({
  ...(await original<typeof import("../store")>()),
  scheduleRefresh: mocks.schedule,
  refreshNow: mocks.refresh,
}));
vi.mock("@/workbench/messages", async (original) => ({
  ...(await original<typeof import("@/workbench/messages")>()),
  ask: mocks.ask,
}));
vi.mock("@/platform/trash", async (original) => ({
  ...(await original<typeof import("@/platform/trash")>()),
  hostTrash: mocks.trash,
}));
vi.mock("../dialogs", async (original) => ({
  ...(await original<typeof import("../dialogs")>()),
  confirmDialog: mocks.confirm,
}));

const { onFileOperation } = await import("@/platform/fileOps");
const { routeToDesktop } = await import("@/phone/route");
const { useRemote } = await import("@/platform/remote");
const { provideNotificationService } = await import("@/workbench/contributions");
const { IpcError } = await import("@/platform/ipc");
const { deletableFiles, nodeMenu } = await import("../CommitView");
const { deleteFiles } = await import("../changeOps");

const file = (rel: string, unstaged: FileStatus["unstaged"], staged: FileStatus["staged"] = null): ChangeNode => {
  const f: FileStatus = { path: `/p/${rel}`, relPath: rel, staged, unstaged, renamedFrom: null };
  return { key: f.path, type: "file", label: rel, group: "unversioned", files: [f], path: f.path };
};
const deleteItem = (menu: MenuItem[]) =>
  menu.find((i) => i.kind !== "separator" && "label" in i && i.label === "Delete…");

const operation = vi.fn();
let dispose: () => void;
afterEach(() => {
  dispose();
  usePairedHost.setState(null, true);
  setMachineRoute(null);
  setInvokeRoute(null);
  useRemote.setState({ session: null });
});
beforeEach(() => {
  dispose = onFileOperation(operation);
  provideNotificationService({ notify: mocks.notify });
  vi.clearAllMocks();
  mocks.trash.mockResolvedValue("trash");
  mocks.fsDelete.mockImplementation((path: string, permanently: boolean | null) => ({ path, permanently }));
  mocks.fsDeleteMany.mockImplementation((paths: string[], permanently: boolean) => ({ paths, permanently }));
  mocks.call.mockImplementation(async (req) => req?.paths?.map(() => null) ?? null);
});

const refused = { kind: "unavailable", message: "no Trash here.", data: { type: "trashUnavailable" } };
const deleteCalls = () => mocks.fsDelete.mock.calls.map(([path, permanently]) => [path, permanently]);

describe("Delete… in the Changes view", () => {
  it("is offered when every selected file is still on disk", () => {
    expect(deleteItem(nodeMenu([file("a.txt", "untracked"), file("b.txt", "untracked")], ["/p"]))).toBeDefined();
    expect(deleteItem(nodeMenu([file("a.txt", "untracked"), file("c.txt", "modified")], ["/p"]))).toBeDefined();
    expect(deleteItem(nodeMenu([file("c.txt", "modified")], ["/p"]))).toBeDefined();
    expect(deleteItem(nodeMenu([file("d.txt", null, "added")], ["/p"]))).toBeDefined();
    expect(deleteItem(nodeMenu([file("c.txt", "modified"), file("e.txt", "deleted")], ["/p"]))).toBeUndefined();
    expect(deleteItem(nodeMenu([file("f.txt", null, "deleted")], ["/p"]))).toBeUndefined();
  });

  it("shows the Delete key and gives the key handler the same paths", () => {
    expect(deleteItem(nodeMenu([file("a.txt", "untracked")], ["/p"]))).toMatchObject({ shortcut: "⌫" });
    expect(deletableFiles([file("a.txt", "untracked"), file("c.txt", "modified")])).toEqual(["/p/a.txt", "/p/c.txt"]);
    expect(deletableFiles([file("a.txt", "untracked"), file("e.txt", "deleted")])).toEqual([]);
    expect(deletableFiles([])).toEqual([]);
  });

  it("deletes 150 files in one request with one notification and refresh after confirmation", async () => {
    const paths = Array.from({ length: 150 }, (_, i) => `/p/build/${i}.txt`);
    mocks.confirm.mockResolvedValueOnce(false);
    await deleteFiles(paths);
    expect(mocks.fsDeleteMany).not.toHaveBeenCalled();
    expect(mocks.fsDelete).not.toHaveBeenCalled();

    mocks.confirm.mockResolvedValueOnce(true);
    await deleteFiles(paths);
    expect(mocks.fsDeleteMany).toHaveBeenCalledExactlyOnceWith(paths, false, expect.any(Number));
    expect(mocks.fsDelete).not.toHaveBeenCalled();
    expect(operation).toHaveBeenCalledExactlyOnceWith({ kind: "deleted", paths });
    expect(mocks.schedule).toHaveBeenCalledExactlyOnceWith(0);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("publishes completed deletions only and skips the permanent retry after cancellation", async () => {
    mocks.confirm.mockResolvedValue(true);
    mocks.call.mockResolvedValueOnce([null, refused]);
    await deleteFiles(["/p/a.txt", "/p/b.txt", "/p/c.txt"]);
    expect(operation).toHaveBeenCalledExactlyOnceWith({ kind: "deleted", paths: ["/p/a.txt"] });
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(mocks.fsDelete).not.toHaveBeenCalled();
  });

  it("keeps individual errors separate from the files successfully deleted", async () => {
    mocks.confirm.mockResolvedValue(true);
    mocks.call.mockResolvedValueOnce([null, { kind: "io", message: "read only" }, null]);
    await deleteFiles(["/p/a.txt", "/p/b.txt", "/p/c.txt"]);
    expect(operation).toHaveBeenCalledExactlyOnceWith({ kind: "deleted", paths: ["/p/a.txt", "/p/c.txt"] });
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ body: "b.txt: read only" }));
    expect(mocks.ask).not.toHaveBeenCalled();
  });

  it("uses the single-file command when the remote route has no batch command", async () => {
    mocks.confirm.mockResolvedValue(true);
    useRemote.setState({ session: { commands: ["fs_delete"] } as RemoteSession });
    await deleteFiles(["/p/a.txt", "/p/b.txt"]);
    expect(mocks.fsDeleteMany).not.toHaveBeenCalled();
    expect(deleteCalls()).toEqual([
      ["/p/a.txt", false],
      ["/p/b.txt", false],
    ]);
  });

  it.each([false, true])("uses the paired command list for phone deletions (direct host: %s)", async (host) => {
    const session = {
      id: "test",
      desktop: "Mac",
      os: "macos",
      home: "/",
      host,
      connection: 1,
      transport: "iroh" as const,
    };
    const paths = ["/p/a.txt", "/p/b.txt"];
    mocks.confirm.mockResolvedValue(true);
    routeToDesktop({ ...session, commands: ["fs_delete"] });
    await deleteFiles(paths);
    expect(mocks.fsDeleteMany).not.toHaveBeenCalled();
    expect(deleteCalls()).toEqual(paths.map((path) => [path, false]));
    expect(operation).toHaveBeenCalledExactlyOnceWith({ kind: "deleted", paths });

    routeToDesktop({ ...session, commands: ["fs_delete", "fs_delete_many"] });
    await deleteFiles(paths);
    expect(mocks.fsDeleteMany).toHaveBeenCalledExactlyOnceWith(paths, false, expect.any(Number));
    mocks.call.mockRejectedValueOnce(new IpcError({ kind: "unavailable", message: "Lost the connection" }));
    await deleteFiles(paths);
    expect(mocks.fsDelete).toHaveBeenCalledTimes(2);
  });

  it.each(["reconnect", "switch"])("stops a single-file fallback on phone %s", async (change) => {
    const session = { host: false, commands: ["fs_delete"] };
    usePairedHost.setState(session, true);
    mocks.confirm.mockResolvedValue(true);
    mocks.call.mockImplementationOnce(async () => {
      if (change === "switch") resetPairedProject(session);
      else usePairedHost.setState({ ...session }, true);
      return null;
    });
    await deleteFiles(["/p/a.txt", "/p/b.txt"]);
    expect(deleteCalls()).toEqual([["/p/a.txt", false]]);
  });

  it("falls back on older servers only when the method is missing, never after a transport error", async () => {
    mocks.confirm.mockResolvedValue(true);
    const paths = ["/p/a.txt", "/p/b.txt"];
    useRemote.setState({ session: { commands: ["fs_delete", "fs_delete_many"] } as RemoteSession });
    mocks.call.mockRejectedValueOnce(
      new IpcError({ kind: "protocol", message: "command fs_delete_many is not available remotely" }),
    );
    await deleteFiles(paths);
    expect(deleteCalls()).toEqual([
      ["/p/a.txt", false],
      ["/p/b.txt", false],
    ]);
    expect(operation).toHaveBeenCalledExactlyOnceWith({ kind: "deleted", paths });

    mocks.fsDelete.mockClear();
    mocks.call.mockRejectedValueOnce(new IpcError({ kind: "unavailable", message: "Lost the connection" }));
    await deleteFiles(paths);
    expect(mocks.fsDelete).not.toHaveBeenCalled();
    expect(operation).toHaveBeenCalledOnce();
  });

  it("still reports the successful Trash moves if the permanent retry loses the connection", async () => {
    mocks.confirm.mockResolvedValue(true);
    mocks.call.mockResolvedValueOnce([refused, null, refused]).mockRejectedValueOnce(new Error("Lost the connection"));
    mocks.ask.mockResolvedValueOnce({ button: "delete", checked: false });
    await deleteFiles(["/p/a.txt", "/p/b.txt", "/p/c.txt"]);
    expect(operation).toHaveBeenCalledExactlyOnceWith({ kind: "deleted", paths: ["/p/b.txt"] });
    expect(mocks.fsDelete).not.toHaveBeenCalled();
  });

  it("asks once whether to delete the files the Trash refused, and keeps them on Cancel", async () => {
    mocks.confirm.mockResolvedValue(true);
    mocks.call.mockResolvedValueOnce([refused, null, refused]);
    mocks.ask.mockResolvedValueOnce({ button: "cancel", checked: false });
    await deleteFiles(["/p/a.txt", "/p/b.txt", "/p/c.txt"]);
    expect(mocks.ask).toHaveBeenCalledOnce();
    expect(mocks.ask.mock.calls[0]![0]).toMatchObject({
      body: "Can't move 2 items to the Trash: no Trash here. Delete them permanently?",
      buttons: [
        { id: "delete", label: "Delete Permanently" },
        { id: "cancel", label: "Cancel", primary: true },
      ],
    });
    expect(mocks.fsDeleteMany).toHaveBeenCalledOnce();
    expect(operation).toHaveBeenCalledExactlyOnceWith({ kind: "deleted", paths: ["/p/b.txt"] });

    mocks.call.mockResolvedValueOnce([refused, null, refused]);
    mocks.ask.mockResolvedValueOnce({ button: "delete", checked: false });
    await deleteFiles(["/p/a.txt", "/p/b.txt", "/p/c.txt"]);
    expect(mocks.fsDeleteMany).toHaveBeenLastCalledWith(["/p/a.txt", "/p/c.txt"], true, expect.any(Number));
    expect(operation).toHaveBeenLastCalledWith({ kind: "deleted", paths: ["/p/a.txt", "/p/b.txt", "/p/c.txt"] });
  });

  it("says up front when the host has no Trash and then deletes permanently", async () => {
    mocks.trash.mockResolvedValue("none");
    mocks.confirm.mockResolvedValue(true);
    await deleteFiles(["/p/a.txt"]);
    expect(JSON.stringify(mocks.confirm.mock.calls[0]![0].message)).toContain("Items are deleted permanently.");
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(deleteCalls()).toEqual([["/p/a.txt", true]]);
  });
});
