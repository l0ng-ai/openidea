import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IpcError } from "@/platform/ipc";
import { useRemote } from "@/platform/remote";

const mocks = vi.hoisted(() => ({
  ask: vi.fn(),
  confirmChecked: vi.fn(),
  notify: vi.fn(),
  trash: vi.fn(async (): Promise<"trash" | "none" | "unknown"> => "trash"),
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
  hostTrash: mocks.trash,
}));

const { MemoryFs, setProjectFsForTests } = await import("./fs");
const { currentModel, initProjectTree, loadDir, setSelection, useProjectTree } = await import("./store");
const { deleteSelection, importExternal, undoLastFileOperation } = await import("./operations");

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
  /** The lines of the Delete confirmation after the question. */
  const notice = () => {
    const opts = mocks.confirmChecked.mock.calls.at(-1)![0] as { message: { props: { children: unknown[] } } };
    return opts.message.props.children.slice(1).filter((c) => typeof c === "string");
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.trash.mockResolvedValue("trash");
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

    expect(notice()).toEqual(["Items are moved to the Trash."]);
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
    mocks.trash.mockResolvedValue("none");
    fs.refused = new Set(["/p/a.txt"]);
    await deleteSelection([node("/p/a.txt")]);

    expect(notice()).toEqual(["Items are deleted permanently."]);
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(fs.calls).toEqual([["/p/a.txt", true]]);
    expect(fs.nodes.has("/p/a.txt")).toBe(false);
  });

  it("warns that an older server may delete permanently, without a second question", async () => {
    mocks.trash.mockResolvedValue("unknown");
    await deleteSelection([node("/p/a.txt")]);

    expect(notice()).toEqual([
      "Items are moved to the Trash.",
      "This server's version may delete permanently if the Trash is unavailable. Update the server to be asked first.",
    ]);
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(fs.calls).toEqual([["/p/a.txt", false]]);
  });

  it("keeps the selection when nothing was deleted, and moves past only the deleted items", async () => {
    const revealed = () => useProjectTree.getState().revealRequest?.path;
    fs.refused = new Set(["/p/a.txt", "/p/b.txt"]);
    mocks.ask.mockResolvedValue({ button: "cancel", checked: false });
    setSelection(new Set(["/p/a.txt"]), "/p/a.txt");
    const before = useProjectTree.getState().revealRequest;
    await deleteSelection();
    expect([...useProjectTree.getState().selected]).toEqual(["/p/a.txt"]);
    expect(useProjectTree.getState().revealRequest).toBe(before);

    // b.txt is kept: the selection moves to it, not past it.
    fs.refused = new Set(["/p/b.txt"]);
    setSelection(new Set(["/p/a.txt", "/p/b.txt"]), "/p/b.txt");
    await deleteSelection();
    expect(fs.nodes.has("/p/a.txt")).toBe(false);
    expect(revealed()).toBe("/p/b.txt");
  });

  it("reports other failures and does not ask about them", async () => {
    await deleteSelection([node("/p/a.txt")]);
    fs.nodes.delete("/p/b.txt");
    await deleteSelection([node("/p/b.txt")]);
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Some items could not be deleted" }));
  });
});

describe("Overwriting a file on import", () => {
  let fs: NoTrashFs;
  const sizeOf = (path: string) => (fs.nodes.get(path) as { size: number } | undefined)?.size;

  beforeEach(async () => {
    vi.clearAllMocks();
    fs = new NoTrashFs({ "/p/local.txt": "client", "/p/target/local.txt": "old" }, "/p");
    setProjectFsForTests(fs, "/p");
    initProjectTree("/p", "proj");
    await loadDir("/p");
    await loadDir("/p/target");
    // A client file dropped into a remote project: imported over the existing one.
    useRemote.setState({
      session: { target: { kind: "ssh", config: "ssh" }, root: "/p", host: "host", os: "linux", commands: [] },
    });
  });

  afterEach(() => {
    useRemote.setState({ session: null });
    setProjectFsForTests(null);
    initProjectTree(null);
  });

  it("says the existing file is deleted permanently on a host without a Trash", async () => {
    mocks.trash.mockResolvedValue("none");
    mocks.ask.mockResolvedValueOnce({ button: "overwrite", checked: false });
    await importExternal(["/p/local.txt"], "/p/target");

    const body = (mocks.ask.mock.calls[0]![0] as { body: { props: { children: unknown[] } } }).body;
    expect(body.props.children.filter((c) => typeof c === "string")).toEqual([
      "local.txt already exists in target.",
      "This host has no Trash: the existing file is deleted permanently.",
    ]);
    expect(mocks.ask).toHaveBeenCalledOnce();
    expect(fs.calls).toEqual([["/p/target/local.txt", true]]);
    expect(sizeOf("/p/target/local.txt")).toBe(6);
  });

  it("warns that an older server may delete the existing file permanently", async () => {
    mocks.trash.mockResolvedValue("unknown");
    mocks.ask.mockResolvedValueOnce({ button: "skip", checked: false });
    await importExternal(["/p/local.txt"], "/p/target");

    const body = (mocks.ask.mock.calls[0]![0] as { body: { props: { children: unknown[] } } }).body;
    expect(body.props.children.filter((c) => typeof c === "string")).toEqual([
      "local.txt already exists in target.",
      "This server's version may delete permanently if the Trash is unavailable. Update the server to be asked first.",
    ]);
    expect(sizeOf("/p/target/local.txt")).toBe(3);
  });

  it("keeps the existing file when the user cancels the permanent delete the Trash forced", async () => {
    mocks.trash.mockResolvedValue("trash");
    fs.refused = new Set(["/p/target/local.txt"]);
    const imported = vi.spyOn(fs, "importLocal");
    mocks.ask
      .mockResolvedValueOnce({ button: "overwrite", checked: false })
      .mockResolvedValueOnce({ button: "cancel", checked: false });
    await importExternal(["/p/local.txt"], "/p/target");

    expect(mocks.ask.mock.calls[0]![0]).toMatchObject({ body: "local.txt already exists in target." });
    expect(mocks.ask.mock.calls[1]![0]).toMatchObject({ title: "Delete Permanently" });
    expect(fs.calls).toEqual([["/p/target/local.txt", false]]);
    expect(imported).not.toHaveBeenCalled();
    expect(sizeOf("/p/target/local.txt")).toBe(3);
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});
