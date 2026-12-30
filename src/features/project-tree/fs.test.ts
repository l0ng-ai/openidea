import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Channel } from "@tauri-apps/api/core";
import type { ProjectInfo } from "@/bindings";
import { onFileOperation } from "@/platform/fileOps";
import { useProject } from "@/platform/project";
import { cocos } from "@/test/cocos";
import { commands, onIdeEvent } from "@/platform/ipc";
import { useRemote } from "@/platform/remote";
import { invokeLocal } from "@/platform/tauriCore";
import { useTasks } from "@/workbench/tasks";
import { beginCopy, beginDelete, beginLocalImport, tauriFs } from "./fs";

vi.mock("@/platform/tauriCore", async (original) => ({
  ...(await original<typeof import("@/platform/tauriCore")>()),
  invokeLocal: vi.fn(async () => undefined),
  Channel: class {
    onmessage = () => undefined;
  },
}));

beforeEach(() => {
  useTasks.setState({ tasks: [] });
  useRemote.setState({
    session: {
      target: { kind: "ssh", config: "s" },
      root: "/remote",
      host: "host",
      os: "linux",
      commands: ["fs_copy", "cancel_request"],
    },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  useRemote.setState({ session: null });
  useTasks.setState({ tasks: [] });
});

describe("client file routing", () => {
  it("uploads OS files locally and cancels the client request rather than a remote one", async () => {
    let finish!: (r: { status: "ok"; data: string[] }) => void;
    const upload = vi.spyOn(commands, "remoteImportLocal").mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const copy = vi.spyOn(commands, "fsCopy");
    const work = tauriFs.importLocal("/client/a", "/remote/a");
    const task = useTasks.getState().tasks[0]!;
    const request = upload.mock.calls[0]![2];
    task.cancel!();
    expect(invokeLocal).toHaveBeenCalledWith("cancel_request", { id: request });
    finish({ status: "ok", data: [] });
    await work;
    expect(upload).toHaveBeenCalledWith("/client/a", "/remote/a", request);
    expect(copy).not.toHaveBeenCalled();
    expect(useTasks.getState().tasks[0]?.done).toBe(true);
  });

  it("surfaces a disconnected upload and finishes its task", async () => {
    vi.spyOn(commands, "remoteImportLocal").mockResolvedValue({
      status: "error",
      error: { kind: "unavailable", message: "Remote project is disconnected" },
    });
    await expect(tauriFs.importLocal("/client/a", "/remote/a")).rejects.toThrow("Remote project is disconnected");
    expect(useTasks.getState().tasks[0]?.done).toBe(true);
  });

  it("shares one task across paths and prevents starting another after Cancel", async () => {
    const upload = vi.spyOn(commands, "remoteImportLocal").mockResolvedValue({ status: "ok", data: [] });
    const batch = beginLocalImport();
    await tauriFs.importLocal("/client/a", "/remote/a", batch);
    await tauriFs.importLocal("/client/b", "/remote/b", batch);
    expect(useTasks.getState().tasks).toHaveLength(1);
    expect(useTasks.getState().tasks[0]?.done).toBe(false);
    useTasks.getState().tasks[0]!.cancel!();
    await expect(tauriFs.importLocal("/client/c", "/remote/c", batch)).rejects.toMatchObject({ kind: "cancelled" });
    expect(upload).toHaveBeenCalledTimes(2);
    batch.finish();
    expect(useTasks.getState().tasks[0]?.done).toBe(true);
  });

  it("uses project copy for a local destination", async () => {
    useRemote.setState({ session: null });
    const copy = vi.spyOn(commands, "refactorCopyFiles").mockResolvedValue({ status: "ok", data: [null] });
    const upload = vi.spyOn(commands, "remoteImportLocal");
    await tauriFs.importLocal("/client/a", "/project/a");
    expect(copy.mock.calls[0]![0]).toEqual([{ from: "/client/a", to: "/project/a" }]);
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("copies within the project", () => {
  const copies = [
    { from: "/p/a", to: "/p/b/a" },
    { from: "/p/c.txt", to: "/p/b/c.txt" },
  ];
  const denied = { kind: "permissionDenied" as const, message: "denied" };

  it("copies together and reports the created ones", async () => {
    useRemote.setState({ session: null });
    const copyFiles = vi.spyOn(commands, "refactorCopyFiles").mockResolvedValue({ status: "ok", data: [null, denied] });
    const operation = vi.fn();
    const off = onFileOperation(operation);
    expect(await tauriFs.copyAll(copies)).toEqual([null, denied]);
    off();
    expect(copyFiles).toHaveBeenCalledExactlyOnceWith(copies, expect.any(Number), expect.any(Channel));
    expect(operation.mock.calls).toEqual([[{ kind: "created", paths: ["/p/b/a"] }]]);
  });

  it("copies one by one on a host without the command", async () => {
    const copyFiles = vi.spyOn(commands, "refactorCopyFiles");
    vi.spyOn(commands, "fsCopy")
      .mockResolvedValueOnce({ status: "error", error: denied })
      .mockResolvedValueOnce({ status: "ok", data: null });
    expect(await tauriFs.copyAll(copies)).toEqual([expect.objectContaining(denied), null]);
    expect(copyFiles).not.toHaveBeenCalled();
  });
});

describe("copies on a remote host older than the desktop", () => {
  const copies = [{ from: "/p/a", to: "/p/b/a" }];
  const session = () => {
    const session = useRemote.getState().session!;
    useRemote.setState({ session: { ...session, commands: [...session.commands, "refactor_copy_files"] } });
  };

  it.each(["unavailable", "protocol"] as const)("copies one by one when the command is missing (%s)", async (kind) => {
    session();
    const message = "-32601: command refactor_copy_files is not available remotely";
    vi.spyOn(commands, "refactorCopyFiles").mockResolvedValue({ status: "error", error: { kind, message } });
    const copy = vi.spyOn(commands, "fsCopy").mockResolvedValue({ status: "ok", data: null });
    expect(await tauriFs.copyAll(copies)).toEqual([null]);
    expect(copy).toHaveBeenCalledExactlyOnceWith("/p/a", "/p/b/a");
  });

  it.each([
    { kind: "timedOut" as const, message: "refactor_copy_files timed out" },
    { kind: "unavailable" as const, message: "the connection was lost" },
  ])("doesn't copy again when the copy may have run ($message)", async (error) => {
    session();
    vi.spyOn(commands, "refactorCopyFiles").mockResolvedValue({ status: "error", error });
    const copy = vi.spyOn(commands, "fsCopy");
    await expect(tauriFs.copyAll(copies)).rejects.toThrow(error.message);
    expect(copy).not.toHaveBeenCalled();
  });
});

describe("Undo of a delete", () => {
  it.each(["captured", "skipped", "missing"])(
    "reports only the Creator sidecar deleted with this asset: %s",
    async (mode) => {
      const path = "/p/assets/Player.ts";
      const sidecar = path + ".meta";
      const { project } = useProject.getState();
      const operation = vi.fn();
      const off = onFileOperation(operation);
      try {
        useProject.setState({ project: { root: "/p", cocos } as ProjectInfo });
        vi.spyOn(commands, "fsDeleteWithUndo").mockResolvedValue({
          status: "ok",
          data: {
            directories: [],
            files: [
              { path, id: "1" },
              { path: mode === "captured" ? sidecar : "/p/assets/Other.meta", id: "2" },
            ],
            skipped: mode === "skipped" ? [sidecar] : [],
          },
        });
        await tauriFs.delete(path);
        expect(operation).toHaveBeenCalledExactlyOnceWith({
          kind: "deleted",
          paths: [path],
          deletedSidecars: mode === "missing" ? [] : [sidecar],
        });
      } finally {
        off();
        useProject.setState({ project });
      }
    },
  );

  it.each([
    [[], [["/p/a.txt"]]],
    [["/p/a.txt"], []],
  ])("reports the restored path as a disk change (skipped: %j)", async (skipped, created) => {
    vi.spyOn(commands, "fsDeleteWithUndo").mockResolvedValue({ status: "ok", data: "undo" } as never);
    vi.spyOn(commands, "fsUndoDelete").mockResolvedValue({ status: "ok", data: skipped });
    const restore = await tauriFs.delete("/p/a.txt");
    const seen: string[][] = [];
    const operation = vi.fn();
    const off = [onIdeEvent("fsChanged", (e) => seen.push(e.created)), onFileOperation(operation)];
    expect(await restore()).toEqual(skipped);
    off.forEach((dispose) => dispose());
    expect(seen).toEqual(created);
    // A "created" operation would offer the file to version control again.
    expect(operation).not.toHaveBeenCalled();
  });
});

describe("copy and delete tasks", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useRemote.setState({ session: null });
  });
  afterEach(() => vi.useRealTimers());

  it("shows a slow import's progress over all paths and cancels the running request", async () => {
    const done = { status: "ok" as const, data: [null] };
    let finish!: () => void;
    const copy = vi
      .spyOn(commands, "refactorCopyFiles")
      .mockImplementation(() => new Promise((resolve) => (finish = () => resolve(done))));
    const cancelRequest = vi.spyOn(commands, "cancelRequest").mockResolvedValue(null as never);
    const task = beginCopy(2);
    const first = tauriFs.importLocal("/client/a", "/p/a", task);
    copy.mock.calls[0]![2].onmessage!({ done: 1, total: 2, path: "a/x.txt" });
    expect(useTasks.getState().tasks).toEqual([]);
    vi.advanceTimersByTime(500);
    expect(useTasks.getState().tasks[0]).toMatchObject({ message: "a/x.txt", fraction: 0.25, done: false });
    finish();
    await first;
    const second = tauriFs.importLocal("/client/b", "/p/b", task);
    expect(useTasks.getState().tasks[0]).toMatchObject({ message: "b", fraction: 0.5 });
    useTasks.getState().tasks[0]!.cancel!();
    expect(cancelRequest).toHaveBeenCalledWith(copy.mock.calls[1]![1]);
    finish();
    await second;
    expect(task.cancelled).toBe(true);
    await expect(tauriFs.importLocal("/client/c", "/p/c", task)).rejects.toMatchObject({ kind: "cancelled" });
    expect(copy).toHaveBeenCalledTimes(2);
    task.finish();
    expect(useTasks.getState().tasks[0]?.done).toBe(true);
  });

  it("counts the paths of one request together", async () => {
    const copy = vi
      .spyOn(commands, "refactorCopyFiles")
      .mockResolvedValue({ status: "ok", data: [null, { kind: "cancelled", message: "Cancelled" }] });
    const task = beginCopy(2);
    const copies = [
      { from: "/p/a", to: "/p/x/a" },
      { from: "/p/b", to: "/p/x/b" },
    ];
    const failed = await tauriFs.copyAll(copies, task);
    vi.advanceTimersByTime(500);
    copy.mock.calls[0]![2].onmessage!({ done: 3, total: 4, path: "b/y.txt" });
    expect(useTasks.getState().tasks[0]).toMatchObject({ message: "b/y.txt", fraction: 0.75 });
    expect(failed[1]?.kind).toBe("cancelled");
    task.finish();
  });

  it("never shows a quick copy, and copies without progress on an older host", async () => {
    useRemote.setState({
      session: { target: { kind: "ssh", config: "s" }, root: "/p", host: "host", os: "linux", commands: ["fs_copy"] },
    });
    const copy = vi.spyOn(commands, "fsCopy").mockResolvedValue({ status: "ok", data: null });
    const task = beginCopy(1);
    expect(await tauriFs.copyAll([{ from: "/p/a", to: "/p/b" }], task)).toEqual([null]);
    task.finish();
    vi.advanceTimersByTime(1000);
    expect(copy).toHaveBeenCalledWith("/p/a", "/p/b");
    expect(useTasks.getState().tasks).toEqual([]);
  });

  it("offers Cancel for a delete only while other items wait", () => {
    for (const total of [1, 3]) {
      const task = beginDelete(total);
      task.start("/p/a");
      vi.advanceTimersByTime(500);
      const shown = useTasks.getState().tasks.at(-1)!;
      expect([!!shown.cancel, !!shown.uncancellable]).toEqual([total > 1, total === 1]);
      task.finish();
    }
  });
});
