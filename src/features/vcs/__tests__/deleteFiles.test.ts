import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";
import type { MenuItem } from "@/ui";
import type { ChangeNode } from "../changes";

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  fsDelete: vi.fn(),
  call: vi.fn(),
  ask: vi.fn(),
  trash: vi.fn(async (): Promise<"trash" | "none" | "unknown"> => "trash"),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, call: mocks.call, commands: { ...real.commands, fsDelete: mocks.fsDelete } };
});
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

const { IpcError } = await import("@/platform/ipc");
const { deletableFiles, nodeMenu } = await import("../CommitView");
const { deleteFiles } = await import("../changeOps");

const file = (rel: string, unstaged: FileStatus["unstaged"], staged: FileStatus["staged"] = null): ChangeNode => {
  const f: FileStatus = { path: `/p/${rel}`, relPath: rel, staged, unstaged, renamedFrom: null };
  return { key: f.path, type: "file", label: rel, group: "unversioned", files: [f], path: f.path };
};
const deleteItem = (menu: MenuItem[]) =>
  menu.find((i) => i.kind !== "separator" && "label" in i && i.label === "Delete…");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.trash.mockResolvedValue("trash");
  mocks.fsDelete.mockImplementation((path: string, permanently: boolean | null) => ({ path, permanently }));
  mocks.call.mockResolvedValue(null);
});

/** The Trash refuses `refused`; the rest go to the Trash, and every permanent delete works. */
const trashRefuses = (...refused: string[]) =>
  mocks.call.mockImplementation(async (req: unknown) => {
    const del = req as { path?: string; permanently?: boolean | null } | null;
    if (del?.path && !del.permanently && refused.includes(del.path))
      throw new IpcError({ kind: "unavailable", message: "no Trash here.", data: { type: "trashUnavailable" } });
    return null;
  });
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

  it("asks first, then deletes each file", async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    await deleteFiles(["/p/a.txt"]);
    expect(mocks.fsDelete).not.toHaveBeenCalled();

    mocks.confirm.mockResolvedValueOnce(true);
    await deleteFiles(["/p/a.txt", "/p/b.txt"]);
    expect(mocks.fsDelete.mock.calls.map((c) => c[0])).toEqual(["/p/a.txt", "/p/b.txt"]);
  });

  it("asks once whether to delete the files the Trash refused, and keeps them on Cancel", async () => {
    mocks.confirm.mockResolvedValue(true);
    trashRefuses("/p/a.txt", "/p/c.txt");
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
    expect(deleteCalls()).toEqual([
      ["/p/a.txt", false],
      ["/p/b.txt", false],
      ["/p/c.txt", false],
    ]);

    mocks.fsDelete.mockClear();
    mocks.ask.mockResolvedValueOnce({ button: "delete", checked: false });
    await deleteFiles(["/p/a.txt", "/p/b.txt"]);
    expect(deleteCalls()).toEqual([
      ["/p/a.txt", false],
      ["/p/b.txt", false],
      ["/p/a.txt", true],
    ]);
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
