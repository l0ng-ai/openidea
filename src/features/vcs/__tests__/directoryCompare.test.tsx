import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DirectoryCompareEntry } from "@/bindings";

const mocks = vi.hoisted(() => ({
  compare: vi.fn(),
  cancel: vi.fn(async () => {}),
  sync: vi.fn(),
  kind: vi.fn(),
  choose: vi.fn(),
  confirm: vi.fn(),
  open: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      fsCompareDirectories: mocks.compare,
      fsSynchronizeDirectories: mocks.sync,
      fsEntryKind: mocks.kind,
      cancelRequest: mocks.cancel,
    },
  };
});
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = () => {};
  },
}));
vi.mock("@/platform/choosePath", () => ({ choosePath: mocks.choose }));
vi.mock("../DiffEditor", () => ({
  DiffEditor: ({ input }: { input: unknown }) => <div data-testid="diff">{JSON.stringify(input)}</div>,
}));
vi.mock("../dialogs", () => ({ confirmDialog: mocks.confirm, openDialog: vi.fn(), promptText: vi.fn() }));
vi.mock("../diffInput", async (original) => ({
  ...(await original<typeof import("../diffInput")>()),
  openDiff: mocks.open,
  openVcsDiff: mocks.open,
}));
import {
  DirectoryCompare,
  applySynchronized,
  compileFilter,
  directoryDiff,
  directoryRows,
  expandSelection,
  newFilePair,
  operationFor,
  statusCounts,
  syncChoices,
  syncOperations,
  type SyncAction,
} from "../DirectoryCompare";
import {
  comparisonRoot,
  directoryCompareInput,
  directoryCompareTitle,
  focusedDirectoryCompare,
  handOverOperations,
  isArchiveComparisonPath,
  setWarnWhenDelete,
} from "../directoryCompareKind";

const row = (
  path: string,
  status: DirectoryCompareEntry["status"],
  leftKind: DirectoryCompareEntry["leftKind"] = "file",
  rightKind: DirectoryCompareEntry["rightKind"] = "file",
): DirectoryCompareEntry => ({ path, status, leftKind, rightKind });
const rows = [
  row("nested", "different", "dir", "dir"),
  row("nested/中文.txt", "different"),
  row("only-left.txt", "leftOnly", "file", null),
  row("only-right.txt", "rightOnly", null, "file"),
  row("same.txt", "equal"),
  row("empty", "leftOnly", "dir", null),
];
const ok = (data: unknown = null) => ({ status: "ok", data });
const setup = () => render(<DirectoryCompare left="/p/left" right="/p/right" />);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.compare.mockResolvedValue(ok(rows));
  mocks.sync.mockResolvedValue(ok([]));
  mocks.kind.mockResolvedValue(ok("dir"));
  mocks.confirm.mockResolvedValue(true);
});
afterEach(cleanup);

describe("disk directory comparison", () => {
  it("lays both sides out in columns, filters by status and name", async () => {
    mocks.compare.mockResolvedValue(
      ok([...rows.slice(0, 2), { ...rows[2]!, leftSize: 2048, leftModified: Date.UTC(2026, 0, 2) }, ...rows.slice(3)]),
    );
    setup();
    expect(await screen.findAllByText("中文.txt")).toHaveLength(2);
    expect(screen.getAllByRole("columnheader", { name: "Size" })).toHaveLength(2);
    expect(screen.getByText("2.0 KB")).toBeInTheDocument();
    expect(screen.getAllByLabelText(/^Only on left:/)).toHaveLength(2);
    expect(screen.getByLabelText("Only on right: Copy to Left")).toBeInTheDocument();
    expect(screen.queryByText("same.txt")).toBeNull();
    const identical = screen.getByRole("button", { name: "Show identical files" });
    expect(identical).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(identical);
    expect(screen.getAllByText("same.txt")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Show files only on left" }));
    expect(screen.queryByText("only-left.txt")).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Filter by name" }), { target: { value: "中文" } });
    expect(screen.queryByText("same.txt")).toBeNull();
    expect(screen.getAllByText("nested")).toHaveLength(2);
  });

  it("groups files under their folder and keeps one-sided folders whole", () => {
    const all = new Set(["leftOnly", "rightOnly", "different", "equal"] as const);
    const entries = [
      row("a.txt", "different"),
      row("dir", "different", "dir", "dir"),
      row("dir/b.txt", "different"),
      row("dir/sub", "different", "dir", "dir"),
      row("dir/sub/c.txt", "rightOnly", null, "file"),
      row("gone", "leftOnly", "dir", null),
      row("gone/inside.txt", "leftOnly", "file", null),
      row("z.txt", "equal"),
    ];
    const label = (r: ReturnType<typeof directoryRows>[number]) =>
      "section" in r ? `[${r.section}]` : r.folder ? `<${r.entry.path}>` : r.entry.path;
    expect(directoryRows(entries, all, "").map(label)).toEqual([
      "a.txt",
      "gone",
      "z.txt",
      "<dir>",
      "dir/b.txt",
      "<dir/sub>",
      "dir/sub/c.txt",
    ]);
    expect(directoryRows(entries, all, "inside").map(label)).toEqual(["gone"]);
    // A match nested deeper inside a one-sided folder still shows that folder's row (#4085).
    const nested = [
      row("only-left", "leftOnly", "dir", null),
      row("only-left/sub", "leftOnly", "dir", null),
      row("only-left/sub/nested.txt", "leftOnly", "file", null),
    ];
    expect(directoryRows(nested, new Set(["leftOnly"]), "nested.txt").map(label)).toEqual(["only-left"]);
    expect(directoryRows(entries, new Set(["rightOnly"]), "").map(label)).toEqual(["<dir/sub>", "dir/sub/c.txt"]);
  });

  it("names the tab after both folders, with their parents when the names are equal", () => {
    expect(directoryCompareTitle({ left: "/p/left", right: "/p/right/" })).toBe("left ↔ right");
    expect(directoryCompareTitle({ left: "/x/project-a/config", right: "/x/project-b/config" })).toBe(
      "project-a/config ↔ project-b/config",
    );
  });

  it("previews the selection below the table and opens the diff on double click, including missing sides", async () => {
    setup();
    fireEvent.click((await screen.findAllByText("中文.txt"))[0]!);
    expect(await screen.findByTestId("diff")).toHaveTextContent("/p/left/nested/中文.txt");
    fireEvent.doubleClick(screen.getAllByText("中文.txt")[0]!);
    expect(mocks.open).toHaveBeenCalledWith(expect.objectContaining({ path: "/p/right/nested/中文.txt" }));
    expect(directoryDiff("/l", "/r", rows[2]!)?.right.type).toBe("text");
    expect(directoryDiff("/l", "/r", rows[3]!)?.left.type).toBe("text");
    expect(directoryDiff("/l", "/r", row("type", "different", "file", "dir"))).toBeNull();
    expect(
      directoryDiff("/l", "/r", {
        ...row("link", "different", "symlink", "symlink"),
        leftLink: "one",
        rightLink: "two",
      }),
    ).toMatchObject({
      left: { type: "text", text: "one" },
      right: { type: "text", text: "two" },
    });
  });

  it("defaults, cycles and batches per-row operations", () => {
    const entries = [rows[0]!, rows[1]!, rows[2]!, rows[3]!, rows[4]!];
    expect(entries.map((e) => syncChoices(e)[0])).toEqual(["none", "none", "copyToRight", "copyToLeft", "none"]);
    expect(syncChoices(rows[2]!)).toEqual(["copyToRight", "deleteLeft", "none"]);
    expect(syncChoices(rows[3]!)).toEqual(["copyToLeft", "deleteRight", "none"]);
    const chosen: Record<string, SyncAction> = { "nested/中文.txt": "copyToLeft", "only-right.txt": "deleteRight" };
    expect(syncOperations(entries, (e) => chosen[e.path] ?? syncChoices(e)[0]!)).toEqual([
      { path: "nested/中文.txt", action: "copyToLeft", overwrite: true },
      { path: "only-left.txt", action: "copyToRight", overwrite: false },
      { path: "only-right.txt", action: "deleteRight", overwrite: false },
    ]);
  });

  it("synchronizes the selected row or all rows after one confirmation, then refreshes", async () => {
    setup();
    const marker = async (name: string) => (await screen.findAllByRole("button", { name }))[0]!;
    // Space on the selected row and a click on its marker change the operation.
    fireEvent.click((await screen.findAllByText("中文.txt"))[0]!);
    expect(screen.getByRole("button", { name: "Synchronize Selected" })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole("grid"), { key: " " });
    expect(await marker("Contents differ: Copy to Right")).toBeInTheDocument();
    fireEvent.click(await marker("Contents differ: Copy to Right"));
    expect(await marker("Contents differ: Copy to Left")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Synchronize Selected" }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.confirm.mock.calls[0]![0].message).toBe("Synchronize 1 entries? 0 will be deleted and 1 overwritten.");
    await waitFor(() => expect(mocks.compare).toHaveBeenCalledTimes(2));
    expect(mocks.sync.mock.calls[0]!.slice(0, 3)).toEqual([
      "/p/left",
      "/p/right",
      [{ path: "nested/中文.txt", action: "copyToLeft", overwrite: true }],
    ]);
    // A refresh resets the operations; only-left copies and the other one-sided row is deleted.
    fireEvent.click(await marker("Only on right: Copy to Left"));
    fireEvent.click(screen.getByRole("button", { name: "Synchronize All" }));
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(2));
    expect(mocks.confirm.mock.calls[1]![0].message).toBe("Synchronize 3 entries? 1 will be deleted and 0 overwritten.");
    expect(mocks.sync.mock.calls[1]![2]).toEqual([
      { path: "empty", action: "copyToRight", overwrite: false },
      { path: "only-left.txt", action: "copyToRight", overwrite: false },
      { path: "only-right.txt", action: "deleteRight", overwrite: false },
    ]);
  });

  it("asks nothing for plain copies, keeps the batch when confirmation is declined and reports failures", async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    setup();
    fireEvent.click((await screen.findAllByRole("button", { name: "Only on right: Copy to Left" }))[0]!);
    fireEvent.click(screen.getByRole("button", { name: "Synchronize All" }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.sync).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Only on right: Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Only on right: Do nothing" }));
    mocks.sync.mockResolvedValueOnce(
      ok([{ path: "only-left.txt", action: "copyToRight", message: "Permission denied" }]),
    );
    fireEvent.click(screen.getByRole("button", { name: "Synchronize All" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("only-left.txt: Permission denied");
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mocks.compare).toHaveBeenCalledTimes(2));
  });

  it("compares by the chosen mode, recomparing and remembering it", async () => {
    localStorage.removeItem("openidea.directoryCompare.mode");
    const view = setup();
    await waitFor(() => expect(mocks.compare).toHaveBeenCalledTimes(1));
    expect(mocks.compare.mock.calls[0]![2]).toBe("content");
    fireEvent.click(screen.getByRole("button", { name: "Compare by" }));
    fireEvent.click(await screen.findByRole("option", { name: "Size and timestamp" }));
    await waitFor(() => expect(mocks.compare).toHaveBeenCalledTimes(2));
    expect(mocks.compare.mock.calls[1]![2]).toBe("sizeAndTimestamp");
    view.unmount();
    setup();
    await waitFor(() => expect(mocks.compare).toHaveBeenCalledTimes(3));
    expect(mocks.compare.mock.calls[2]![2]).toBe("sizeAndTimestamp");
    localStorage.removeItem("openidea.directoryCompare.mode");
  });

  it("compares other folders typed into the path fields or chosen with the folder chooser", async () => {
    const change = vi.fn();
    render(<DirectoryCompare left="/p/left" right="/p/right" onPathsChange={change} />);
    const leftField = screen.getByRole("textbox", { name: "Left folder" });
    expect(leftField).toHaveValue("/p/left");
    fireEvent.change(leftField, { target: { value: "/p/other" } });
    fireEvent.keyDown(leftField, { key: "Enter" });
    await waitFor(() => expect(change).toHaveBeenCalledWith("/p/other", "/p/right"));
    expect(mocks.kind).toHaveBeenCalledWith("/p/other");
    // A file, or the folder already on the other side, is refused with a message.
    mocks.kind.mockResolvedValueOnce(ok("file"));
    const rightField = screen.getByRole("textbox", { name: "Right folder" });
    fireEvent.change(rightField, { target: { value: "/p/file.txt" } });
    fireEvent.blur(rightField);
    expect(await screen.findByRole("alert")).toHaveTextContent("/p/file.txt is not a folder");
    fireEvent.change(rightField, { target: { value: "/p/left" } });
    fireEvent.keyDown(rightField, { key: "Enter" });
    expect(await screen.findByText("Choose two different folders")).toBeInTheDocument();
    fireEvent.keyDown(rightField, { key: "Escape" });
    expect(rightField).toHaveValue("/p/right");
    mocks.choose.mockResolvedValueOnce("/p/chosen");
    fireEvent.click(screen.getByRole("button", { name: "Choose right folder" }));
    await waitFor(() => expect(change).toHaveBeenCalledWith("/p/left", "/p/chosen"));
    expect(mocks.choose).toHaveBeenCalledWith(expect.objectContaining({ directory: true, defaultPath: "/p/right" }));
    expect(change).toHaveBeenCalledTimes(2);
  });

  it("streams progress, cancels on demand and on close, and ignores stale results after refresh", async () => {
    let resolve!: (value: unknown) => void;
    mocks.compare.mockImplementationOnce((_l, _r, _mode, _request, channel) => {
      channel.onmessage({ scanned: 20, compared: 5, total: 10, bytesRead: 100, path: "big" });
      return new Promise((r) => {
        resolve = r;
      });
    });
    const view = setup();
    expect(await screen.findByText("Compared 5 of 10 entries")).toBeInTheDocument();
    const request = mocks.compare.mock.calls[0]![3];
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.cancel).toHaveBeenCalledWith(request);
    view.unmount();
    expect(mocks.cancel).toHaveBeenCalledTimes(2);
    resolve(ok(rows));
  });

  it("filters by text or by patterns that exclude and combine, like IDEA", () => {
    const paths = ["src/A.java", "src/b.txt", "build/out/A.class", "sub/build/x.txt", "README.md"];
    const pick = (query: string) => paths.filter(compileFilter(query));
    expect(pick("")).toEqual(paths);
    expect(pick("readme")).toEqual(["README.md"]);
    expect(pick("*.java")).toEqual(["src/A.java"]);
    expect(pick("!build/*")).toEqual(["src/A.java", "src/b.txt", "README.md"]);
    expect(pick("*.txt & !build")).toEqual(["src/b.txt"]);
    expect(pick("*.java | *.md")).toEqual(["src/A.java", "README.md"]);
    expect(pick("?.class")).toEqual(["build/out/A.class"]);
    expect(pick("(a)")).toEqual([]);
    const all = new Set(["leftOnly", "rightOnly", "different", "equal"] as const);
    const label = (r: ReturnType<typeof directoryRows>[number]) => ("section" in r ? `[${r.section}]` : r.entry.path);
    expect(directoryRows(rows, all, "*.txt & !only*").map(label)).toEqual(["same.txt", "nested", "nested/中文.txt"]);
  });

  it("sets, mirrors and defaults operations per row, covering a whole folder's differences", () => {
    const [folder, changed, leftOnly, rightOnly, same] = rows as [
      DirectoryCompareEntry,
      DirectoryCompareEntry,
      DirectoryCompareEntry,
      DirectoryCompareEntry,
      DirectoryCompareEntry,
    ];
    expect([changed, leftOnly, rightOnly, same].map((e) => operationFor(e, "mirrorToRight"))).toEqual([
      "copyToRight",
      "copyToRight",
      "deleteRight",
      "none",
    ]);
    expect([changed, leftOnly, rightOnly, same].map((e) => operationFor(e, "mirrorToLeft"))).toEqual([
      "copyToLeft",
      "deleteLeft",
      "copyToLeft",
      "none",
    ]);
    expect([changed, leftOnly, rightOnly].map((e) => operationFor(e, "delete"))).toEqual([
      null,
      "deleteLeft",
      "deleteRight",
    ]);
    expect(operationFor(rightOnly, "copyToRight")).toBeNull();
    expect(operationFor(leftOnly, "default")).toBe("copyToRight");
    const entries = [...rows, row("nested/same.txt", "equal"), row("nested/new.txt", "rightOnly", null, "file")];
    expect(expandSelection([folder], entries).map((e) => e.path)).toEqual([
      "nested",
      "nested/new.txt",
      "nested/中文.txt",
    ]);
    expect(statusCounts(entries)).toEqual({ leftOnly: 2, rightOnly: 2, different: 1, equal: 2 });
  });

  it("pairs new files on either side for Compare New Files with Each Other", () => {
    const entries = [
      row("a/Old.java", "leftOnly", "file", null),
      row("a/New.java", "rightOnly", null, "file"),
      row("a/notes.txt", "rightOnly", null, "file"),
      row("b/x.txt", "leftOnly", "file", null),
      row("b/y.txt", "rightOnly", null, "file"),
    ];
    const [oldJava, newJava, notes, x, y] = entries as [
      DirectoryCompareEntry,
      DirectoryCompareEntry,
      DirectoryCompareEntry,
      DirectoryCompareEntry,
      DirectoryCompareEntry,
    ];
    expect(newFilePair([newJava, x], entries)).toEqual({ left: "b/x.txt", right: "a/New.java" });
    expect(newFilePair([oldJava, x], entries)).toBeNull();
    expect(newFilePair([oldJava], entries)).toEqual({ left: "a/Old.java", right: "a/New.java" });
    expect(newFilePair([y], entries)).toEqual({ left: "b/x.txt", right: "b/y.txt" });
    // The only new file on the other side of the folder pairs whatever its name.
    expect(newFilePair([notes], entries)).toEqual({ left: "a/Old.java", right: "a/notes.txt" });
    expect(newFilePair([notes], [...entries, row("a/Other.kt", "leftOnly", "file", null)])).toBeNull();
    expect(newFilePair([rows[1]!], rows)).toBeNull();
  });

  it("selects several rows, mirrors them, undoes the change and synchronizes the selection", async () => {
    setWarnWhenDelete(true);
    setup();
    fireEvent.click((await screen.findAllByText("only-left.txt"))[0]!);
    fireEvent.click(screen.getAllByText("only-right.txt")[0]!, { shiftKey: true });
    expect(await screen.findByText(/2 selected/)).toBeInTheDocument();
    fireEvent.focus(screen.getByRole("grid"));
    const compare = focusedDirectoryCompare()!;
    expect(compare.canCompareNewFiles()).toBe(true);
    act(() => compare.compareNewFiles());
    expect(mocks.open).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: "/p/right/only-right.txt",
        left: expect.objectContaining({ path: "/p/left/only-left.txt" }),
      }),
    );
    expect(compare.canUndoOperation()).toBe(false);
    act(() => compare.setOperation("mirrorToLeft"));
    expect(screen.getByRole("button", { name: "Only on left: Delete" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Only on right: Copy to Left" })).toBeInTheDocument();
    // ⌘Z / Ctrl+Z in the table takes the change back.
    fireEvent.keyDown(screen.getByRole("grid"), { key: "z", ctrlKey: true, metaKey: true });
    expect(screen.queryByRole("button", { name: "Only on left: Delete" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Only on left: Copy to Right" })).toHaveLength(2);
    act(() => compare.setOperation("mirrorToLeft"));
    act(() => compare.synchronize("selected"));
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(1));
    expect(mocks.confirm.mock.calls[0]![0].message).toBe("Synchronize 2 entries? 1 will be deleted and 0 overwritten.");
    expect(mocks.sync.mock.calls[0]![2]).toEqual([
      { path: "only-left.txt", action: "deleteLeft", overwrite: false },
      { path: "only-right.txt", action: "copyToLeft", overwrite: false },
    ]);
  });

  it("mirrors a folder's differences and skips the confirmation when Warn When Delete is off", async () => {
    setWarnWhenDelete(false);
    try {
      setup();
      fireEvent.click((await screen.findAllByText("nested"))[0]!);
      fireEvent.focus(screen.getByRole("grid"));
      act(() => focusedDirectoryCompare()!.setOperation("mirrorToRight"));
      expect(screen.getByRole("button", { name: "Contents differ: Copy to Right" })).toBeInTheDocument();
      act(() => focusedDirectoryCompare()!.synchronize("selected"));
      await waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(1));
      expect(mocks.confirm).not.toHaveBeenCalled();
      expect(mocks.sync.mock.calls[0]![2]).toEqual([
        { path: "nested/中文.txt", action: "copyToRight", overwrite: true },
      ]);
    } finally {
      setWarnWhenDelete(true);
    }
  });

  it("swaps the sides and counts the entries of each status", async () => {
    const change = vi.fn();
    render(<DirectoryCompare left="/p/left" right="/p/right" onPathsChange={change} />);
    expect(await screen.findByText(/^1 different, 2 only on left, 1 only on right, 1 identical/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Swap Sides" }));
    expect(change).toHaveBeenCalledWith("/p/right", "/p/left");
  });

  it("compares archives read-only, as folders", async () => {
    expect(isArchiveComparisonPath("/p/lib.jar")).toBe(true);
    expect(isArchiveComparisonPath("/p/lib.JAR!/META-INF")).toBe(true);
    expect(isArchiveComparisonPath("/p/pkg.tar.gz!")).toBe(true);
    expect(isArchiveComparisonPath("/p/src")).toBe(false);
    expect(comparisonRoot("/p/lib.jar")).toBe("/p/lib.jar!");
    expect(comparisonRoot("/p/lib.jar!")).toBe("/p/lib.jar!");
    expect(comparisonRoot("/p/src/")).toBe("/p/src/");
    expect(directoryCompareInput("/p/a.jar", "/p/b.zip").data).toEqual({ left: "/p/a.jar!", right: "/p/b.zip!" });
    expect(directoryCompareTitle({ left: "/p/a.jar!", right: "/p/b.jar!" })).toBe("a.jar ↔ b.jar");
    expect(directoryDiff("/p/a.jar!", "/p/b", rows[1]!)?.left).toMatchObject({ path: "/p/a.jar!/nested/中文.txt" });
    render(<DirectoryCompare left="/p/a.jar!" right="/p/right" />);
    expect(await screen.findByText("Archives are compared read-only and cannot be synchronized")).toBeInTheDocument();
    expect((await screen.findAllByRole("button", { name: "Only on left: Copy to Right" }))[0]).toBeDisabled();
    expect(screen.getByRole("button", { name: "Synchronize All" })).toBeDisabled();
  });

  it("selects with ⇧-click in the operation column and steps each selected row to its own next operation", async () => {
    setup();
    // A plain click on a marker selects that row alone and changes its operation.
    fireEvent.click((await screen.findAllByRole("button", { name: "Only on left: Copy to Right" }))[1]!);
    expect(screen.getByRole("button", { name: "Only on left: Delete" })).toBeInTheDocument();
    // ⇧-click extends the selection to the clicked row, then every selected row steps on.
    fireEvent.click(screen.getAllByRole("button", { name: "Contents differ: Do nothing" })[1]!, { shiftKey: true });
    expect(screen.getByText(/4 selected/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Only on left: Do nothing" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Only on right: Delete" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Contents differ: Copy to Right" })).toHaveLength(2);
    // Space does the same for the selection.
    fireEvent.keyDown(screen.getByRole("grid"), { key: " " });
    // The folder "empty" was not selected and keeps its default.
    expect(screen.getAllByRole("button", { name: "Only on left: Copy to Right" })).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Only on right: Do nothing" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Contents differ: Copy to Left" })).toHaveLength(2);
  });

  it("applies a synchronisation to the rows in place, as IDEA does", () => {
    const sized = rows.map((e) => ({ ...e, leftSize: e.leftKind === "file" ? 10 : null, leftModified: 1 }));
    const next = applySynchronized(sized, [
      { path: "nested/中文.txt", action: "copyToRight", overwrite: true },
      { path: "only-right.txt", action: "deleteRight", overwrite: false },
      { path: "empty", action: "copyToRight", overwrite: false },
    ]);
    const byPath = new Map(next.map((e) => [e.path, e]));
    expect(byPath.has("only-right.txt")).toBe(false);
    expect(byPath.get("nested/中文.txt")).toMatchObject({ status: "equal", rightKind: "file", rightSize: 10 });
    // Nothing below "nested" differs any more, so the folder is identical too.
    expect(byPath.get("nested")!.status).toBe("equal");
    expect(byPath.get("empty")).toMatchObject({ status: "equal", rightKind: "dir" });
    expect(byPath.get("only-left.txt")!.status).toBe("leftOnly");
    // A folder still holding a difference stays different; deleting one side of a pair keeps the other.
    const deep = [row("a", "different", "dir", "dir"), row("a/x", "different"), row("a/y", "leftOnly", "file", null)];
    const after = applySynchronized(deep, [{ path: "a/x", action: "copyToLeft", overwrite: true }]);
    expect(after.map((e) => e.status)).toEqual(["different", "equal", "leftOnly"]);
    const copiedFolder = applySynchronized(
      [row("d", "rightOnly", null, "dir"), row("d/f", "rightOnly", null, "file")],
      [{ path: "d", action: "copyToLeft", overwrite: false }],
    );
    expect(copiedFolder.map((e) => [e.path, e.status, e.leftKind])).toEqual([
      ["d", "equal", "dir"],
      ["d/f", "equal", "file"],
    ]);
  });

  it("updates the table after Synchronize without a visible rescan and selects the next row", async () => {
    setup();
    fireEvent.click((await screen.findAllByText("中文.txt"))[0]!);
    expect(await screen.findByTestId("diff")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("grid"), { key: " " });
    // The background scan never answers: what the table shows comes from the synchronisation.
    mocks.compare.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(screen.getByRole("button", { name: "Synchronize Selected" }));
    await waitFor(() => expect(mocks.compare).toHaveBeenCalledTimes(2));
    expect(screen.getByText(/^0 different, 2 only on left, 1 only on right, 2 identical/)).toBeInTheDocument();
    expect(screen.queryByText(/Scanned|Compared \d/)).toBeNull();
    // The identical file left the view; its place, and the preview, go to the next row.
    expect(screen.queryAllByText("中文.txt")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  });

  it("keeps the planned operations, mirrored, when the sides are swapped", async () => {
    handOverOperations("/p/right", "/p/left", [["only-left.txt", "deleteRight"]]);
    const swapped = rows.map((e) => ({
      ...e,
      leftKind: e.rightKind,
      rightKind: e.leftKind,
      status: e.status === "leftOnly" ? "rightOnly" : e.status === "rightOnly" ? "leftOnly" : e.status,
    })) as DirectoryCompareEntry[];
    mocks.compare.mockResolvedValue(ok(swapped));
    render(<DirectoryCompare left="/p/right" right="/p/left" />);
    expect(await screen.findByRole("button", { name: "Only on right: Delete" })).toBeInTheDocument();
    // Handed over once: another comparison of the same folders starts from the defaults.
    cleanup();
    render(<DirectoryCompare left="/p/right" right="/p/left" />);
    await screen.findAllByText("only-left.txt");
    expect(screen.queryByRole("button", { name: "Only on right: Delete" })).toBeNull();
  });

  it("says which rows Synchronize All leaves out when the filters hide some with operations", async () => {
    setup();
    fireEvent.change(await screen.findByRole("textbox", { name: "Filter by name" }), { target: { value: "only" } });
    fireEvent.click(screen.getByRole("button", { name: "Synchronize All" }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.confirm.mock.calls[0]![0].message).toBe(
      "Synchronize 2 shown entries? 1 entries hidden by the filters keep their operations and are not synchronized.",
    );
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(1));
    expect(mocks.sync.mock.calls[0]![2].map((o: { path: string }) => o.path)).toEqual([
      "only-left.txt",
      "only-right.txt",
    ]);
  });
});
