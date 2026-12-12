import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IpcError } from "@/platform/ipc";

const mocks = vi.hoisted(() => ({
  ask: vi.fn(),
  confirmChecked: vi.fn(),
  notify: vi.fn(),
  hasTrash: vi.fn(async () => true),
}));
vi.mock("@/workbench/messages", () => ({
  confirm: async () => true,
  confirmChecked: mocks.confirmChecked,
  ask: mocks.ask,
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify }),
}));
vi.mock("@/platform/trash", async (original) => ({
  ...(await original<typeof import("@/platform/trash")>()),
  hostHasTrash: mocks.hasTrash,
}));

const { MemoryFs, setProjectFsForTests } = await import("./fs");
const { currentModel, initProjectTree, loadDir } = await import("./store");
const { deleteSelection, undoLastFileOperation } = await import("./operations");

/** A volume whose Trash refuses `refused`; a permanent delete always works. */
class NoTrashFs extends MemoryFs {
  refused = new Set<string>();
  calls: Array<[string, boolean]> = [];
  override async delete(path: string, permanently?: boolean) {
    this.calls.push([path, !!permanently]);
    if (!permanently && this.refused.has(path))
      throw new IpcError({
        kind: "unavailable",
        message: "the volume has no Trash",
        data: { type: "trashUnavailable" },
      });
    return super.delete(path);
  }
}

describe("Delete in the Project view without a Trash", () => {
  let fs: NoTrashFs;
  const node = (path: string) => currentModel().byKey.get(path)!;
  const message = () => {
    const opts = mocks.confirmChecked.mock.calls.at(-1)![0] as { message: { props: { children: unknown[] } } };
    return opts.message.props.children.at(-1);
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.hasTrash.mockResolvedValue(true);
    mocks.confirmChecked.mockResolvedValue({ checked: false });
    fs = new NoTrashFs({ "/p/a.txt": "a", "/p/b.txt": "b", "/p/c.txt": "c" }, "/p");
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "proj");
    await loadDir("/p");
  });

  afterEach(() => {
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  it("asks once about the refused items, Cancel being the default, and keeps them on Cancel", async () => {
    fs.refused = new Set(["/p/a.txt", "/p/c.txt"]);
    mocks.ask.mockResolvedValue({ button: "cancel", checked: false });
    await deleteSelection([node("/p/a.txt"), node("/p/b.txt"), node("/p/c.txt")]);

    expect(message()).toBe("Items are moved to the Trash.");
    expect(mocks.ask).toHaveBeenCalledOnce();
    expect(mocks.ask.mock.calls[0]![0]).toMatchObject({
      title: "Delete Permanently",
      body: "Can't move 2 items to the Trash: the volume has no Trash. Delete them permanently?",
      buttons: [
        { id: "delete", label: "Delete Permanently" },
        { id: "cancel", label: "Cancel", primary: true },
      ],
    });
    expect([...fs.nodes.keys()].filter((p) => p.endsWith(".txt"))).toEqual(["/p/a.txt", "/p/c.txt"]);
    expect(fs.calls).toEqual([
      ["/p/a.txt", false],
      ["/p/b.txt", false],
      ["/p/c.txt", false],
    ]);
    expect(mocks.notify).not.toHaveBeenCalled();

    // The item that went to the Trash is the one Undo brings back.
    expect(undoLastFileOperation()).toBe(true);
    await vi.waitFor(() => expect(fs.nodes.has("/p/b.txt")).toBe(true));
  });

  it("deletes only the refused items permanently once confirmed", async () => {
    fs.refused = new Set(["/p/b.txt"]);
    mocks.ask.mockResolvedValue({ button: "delete", checked: false });
    await deleteSelection([node("/p/a.txt"), node("/p/b.txt")]);

    expect(mocks.ask.mock.calls[0]![0]).toMatchObject({
      body: "Can't move 'b.txt' to the Trash: the volume has no Trash. Delete it permanently?",
    });
    expect(fs.calls).toEqual([
      ["/p/a.txt", false],
      ["/p/b.txt", false],
      ["/p/b.txt", true],
    ]);
    expect(fs.nodes.has("/p/a.txt") || fs.nodes.has("/p/b.txt")).toBe(false);
    expect(fs.nodes.has("/p/c.txt")).toBe(true);

    // Both come back from Local History, in path order.
    expect(undoLastFileOperation()).toBe(true);
    await vi.waitFor(() => expect(fs.nodes.has("/p/a.txt") && fs.nodes.has("/p/b.txt")).toBe(true));
  });

  it("says up front that a host without a Trash deletes permanently, and asks nothing more", async () => {
    mocks.hasTrash.mockResolvedValue(false);
    fs.refused = new Set(["/p/a.txt"]);
    await deleteSelection([node("/p/a.txt")]);

    expect(message()).toBe("Items are deleted permanently.");
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(fs.calls).toEqual([["/p/a.txt", true]]);
    expect(fs.nodes.has("/p/a.txt")).toBe(false);
  });

  it("reports other failures and does not ask about them", async () => {
    await deleteSelection([node("/p/a.txt")]);
    fs.nodes.delete("/p/b.txt");
    await deleteSelection([node("/p/b.txt")]);
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Some items could not be deleted" }));
  });
});
