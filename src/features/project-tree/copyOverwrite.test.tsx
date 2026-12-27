import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IpcError } from "@/platform/ipc";
import { useRemote } from "@/platform/remote";
import { provideEditorService, provideNotificationService, type EditorService } from "@/workbench/contributions";
import { setOsClipboardForTests } from "./clipboard";
import { FileRefactorDialogHost } from "./FileRefactorDialogs";
import { closeFileRefactorDialog } from "./fileRefactorState";
import { MemoryFs, setProjectFsForTests } from "./fs";
import { importExternal, openCopyDialog, paste, transfer } from "./operations";
import type { ProjectNode } from "./model";
import { initProjectTree, loadDir, setClipboard, useProjectTree } from "./store";

const askMock = vi.hoisted(() => vi.fn());
const confirmMock = vi.hoisted(() => vi.fn());
vi.mock("@/workbench/messages", async (original) => ({
  ...(await original<typeof import("@/workbench/messages")>()),
  ask: askMock,
  confirm: confirmMock,
}));
const clipboardText = vi.hoisted(() => vi.fn(async () => ""));
vi.mock("@/platform/clipboard", async (original) => ({
  ...(await original<typeof import("@/platform/clipboard")>()),
  readClipboardPlainText: clipboardText,
}));

const node = (path: string) => ({ key: path, path, dir: false, root: false, chain: [path] }) as unknown as ProjectNode;
const notify = vi.fn();
let fs: MemoryFs;
const size = (path: string) => {
  const n = fs.nodes.get(path);
  return n?.kind === "file" ? n.size : null;
};

beforeEach(async () => {
  notify.mockReset();
  askMock.mockReset();
  confirmMock.mockReset();
  clipboardText.mockReset().mockResolvedValue("");
  provideNotificationService({ notify });
  fs = new MemoryFs(
    { "/p/src/a.txt": "content", "/p/other/a.txt": "PRECIOUS!", "/elsewhere/a.txt": "new content" },
    "/p",
    { "/p/linked": "/p/other" },
  );
  setProjectFsForTests(fs, "/p");
  initProjectTree("/p", "p");
  setClipboard(null);
  await loadDir("/p");
  await loadDir("/p/src");
});

afterEach(() => {
  closeFileRefactorDialog();
  cleanup();
  vi.restoreAllMocks();
  provideEditorService(undefined as unknown as EditorService);
  setOsClipboardForTests(null);
  useRemote.setState({ session: null });
  setProjectFsForTests(null);
  initProjectTree(null);
});

describe("the Copy dialog's destination", () => {
  async function copyTo(dest: string, name = "a.txt") {
    const copyAs = vi.fn(async () => true);
    provideEditorService({ copyAs, openFile: vi.fn() } as unknown as EditorService);
    render(<FileRefactorDialogHost />);
    act(() => openCopyDialog([node("/p/src/a.txt")]));
    fireEvent.change(await screen.findByLabelText("Target directory"), { target: { value: dest } });
    fireEvent.change(screen.getByLabelText("New name"), { target: { value: name } });
    return { copyAs, ok: screen.getByRole("button", { name: "OK" }) };
  }

  it.each(["/p/other", "/p/other/", "/p/linked", "other"])(
    "refuses a taken name in a folder the tree has not loaded: %s",
    async (dest) => {
      const { copyAs, ok } = await copyTo(dest);
      expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
      expect(ok).toBeDisabled();
      fireEvent.click(ok);
      expect(copyAs).not.toHaveBeenCalled();
      expect(useProjectTree.getState().listings.has("/p/linked")).toBe(false);
    },
  );

  it.each([
    ["/p/other", "b.txt"],
    ["/p/new/folder", "a.txt"],
  ])("copies to a free name: %s/%s", async (dest, name) => {
    const readDir = vi.spyOn(fs, "readDir");
    const { copyAs, ok } = await copyTo(dest, name);
    await waitFor(() => expect(readDir).toHaveBeenCalledWith(dest));
    await waitFor(() => expect(ok).toBeEnabled());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(ok);
    await waitFor(() => expect(copyAs).toHaveBeenCalledExactlyOnceWith("/p/src/a.txt", `${dest}/${name}`));
  });

  it("checks the folder before copying when OK comes before it was read", async () => {
    const { copyAs, ok } = await copyTo("/p/other");
    expect(ok).toBeEnabled();
    fireEvent.click(ok);
    expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
    expect(copyAs).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Target directory")).toBeEnabled();
  });

  it("checks the folder typed last, whichever is read last", async () => {
    const slow: (() => void)[] = [];
    const real = fs.readDir.bind(fs);
    vi.spyOn(fs, "readDir").mockImplementation(async (path) => {
      if (path === "/p/other") await new Promise<void>((resolve) => slow.push(resolve));
      return real(path);
    });
    await copyTo("/p/other");
    await waitFor(() => expect(slow).toHaveLength(1));
    fireEvent.change(screen.getByLabelText("Target directory"), { target: { value: "/p/free" } });
    await act(async () => slow.forEach((resolve) => resolve()));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("a file pasted or dropped where it already is", () => {
  const pasteFiles = (...paths: string[]) => {
    setOsClipboardForTests({ files: async () => paths });
    return paste("/p/src");
  };

  it("offers the next available name and waits for confirmation before copying", async () => {
    await fs.createFile("/p/src/a copy.txt");
    await loadDir("/p/src", true);
    const imported = vi.spyOn(fs, "importLocal");
    const deleted = vi.spyOn(fs, "delete");
    render(<FileRefactorDialogHost />);
    await act(() => pasteFiles("/p/src/a.txt"));
    expect(imported).not.toHaveBeenCalled();
    expect(screen.getByLabelText("New name")).toHaveValue("a copy 2.txt");
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(size("/p/src/a copy 2.txt")).toBe(7));
    expect(size("/p/src/a.txt")).toBe(7);
    expect(size("/p/src/a copy.txt")).toBe(0);
    expect(askMock).not.toHaveBeenCalled();
    expect(deleted).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("allows cancelling or editing a self-paste through another path", async () => {
    vi.spyOn(fs, "sameFile").mockResolvedValue(true);
    const imported = vi.spyOn(fs, "importLocal").mockResolvedValue([]);
    render(<FileRefactorDialogHost />);
    await act(() => pasteFiles("/alias/a.txt"));
    expect(screen.getByLabelText("New name")).toHaveValue("a copy.txt");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(imported).not.toHaveBeenCalled();
    await act(() => pasteFiles("/alias/a.txt"));
    fireEvent.change(screen.getByLabelText("New name"), { target: { value: "edited.txt" } });
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() =>
      expect(imported).toHaveBeenCalledExactlyOnceWith("/alias/a.txt", "/p/src/edited.txt", expect.anything()),
    );
    expect(askMock).not.toHaveBeenCalled();
  });

  it("still offers overwrite or skip for a different file with the same name", async () => {
    askMock.mockResolvedValue({ button: "skip", checked: false });
    await pasteFiles("/elsewhere/a.txt");
    expect(askMock).toHaveBeenCalledWith(
      expect.objectContaining({
        buttons: expect.arrayContaining([
          expect.objectContaining({ id: "overwrite" }),
          expect.objectContaining({ id: "skip" }),
        ]),
      }),
    );
    expect(size("/p/src/a.txt")).toBe(7);
    expect(size("/p/src/a copy.txt")).toBeNull();
  });

  it("is recognised under another path, for drops too", async () => {
    askMock.mockResolvedValue({ button: "overwrite", checked: false });
    vi.spyOn(fs, "sameFile").mockImplementation(async (a, b) => a === "/alias/a.txt" && b === "/p/src/a.txt");
    const imported = vi.spyOn(fs, "importLocal").mockResolvedValue([]);
    await importExternal(["/alias/a.txt"], "/p/src");
    expect(imported).toHaveBeenCalledExactlyOnceWith("/alias/a.txt", "/p/src/a copy.txt", expect.anything());
    expect(askMock).not.toHaveBeenCalled();
    expect(size("/p/src/a.txt")).toBe(7);
  });

  it("is not one of the conflicts a question is asked about", async () => {
    await fs.createFile("/p/src/b.txt");
    await fs.createFileBytes("/elsewhere/b.txt", new Uint8Array(4));
    await loadDir("/p/src", true);
    askMock.mockResolvedValue({ button: "overwrite", checked: false });
    await pasteFiles("/elsewhere/b.txt", "/p/src/a.txt");
    expect(askMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ checkbox: undefined }));
    expect(size("/p/src/b.txt")).toBe(4);
    expect(size("/p/src/a.txt")).toBe(7);
    expect(size("/p/src/a copy.txt")).toBe(7);
  });

  it("is another file when the project is on a remote host", async () => {
    useRemote.setState({
      session: { target: { kind: "ssh", config: "ssh" }, root: "/p", host: "host", os: "linux", commands: ["fs_copy"] },
    });
    askMock.mockResolvedValue({ button: "overwrite", checked: false });
    const same = vi.spyOn(fs, "sameFile");
    const imported = vi.spyOn(fs, "importLocal").mockImplementation(async (_from, to) => {
      await fs.createFileBytes(to, new Uint8Array(3));
      return [];
    });
    await pasteFiles("/p/src/a.txt");
    expect(same).not.toHaveBeenCalled();
    expect(imported).toHaveBeenCalledExactlyOnceWith("/p/src/a.txt", "/p/src/a.txt", expect.anything());
    expect(size("/p/src/a.txt")).toBe(3);
  });
});

describe("an overwrite that fails", () => {
  beforeEach(() => askMock.mockResolvedValue({ button: "overwrite", checked: false }));
  const run = () => transfer(["/elsewhere/a.txt"], "/p/src", "copy", undefined, "local");

  it("replaces the file when it works", async () => {
    expect(await run()).toBe("/p/src/a.txt");
    expect(size("/p/src/a.txt")).toBe(11);
  });

  it.each([
    ["an error", () => Promise.reject(new Error("disk full")), "a.txt: disk full"],
    ["a skipped file", () => Promise.resolve(["a.txt: skipped special file"]), "a.txt: skipped special file"],
  ])("brings the old file back after %s", async (_, importLocal, body) => {
    vi.spyOn(fs, "importLocal").mockImplementation(importLocal);
    expect(await run()).toBe(false);
    expect(size("/p/src/a.txt")).toBe(7);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Some items could not be copied", body }),
    );
  });

  it("brings the old file back when the upload is cancelled", async () => {
    vi.spyOn(fs, "importLocal").mockRejectedValue(new IpcError({ kind: "cancelled", message: "Cancelled" }));
    expect(await run()).toBe(false);
    expect(size("/p/src/a.txt")).toBe(7);
    expect(notify).not.toHaveBeenCalled();
  });

  it("says where the old file is when it cannot be brought back", async () => {
    vi.spyOn(fs, "importLocal").mockRejectedValue(new Error("disk full"));
    vi.spyOn(fs, "delete").mockResolvedValue(async () => ["/p/src/a.txt"]);
    await run();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Some items could not be restored",
        body: "Check the system Trash for these items. /p/src/a.txt",
      }),
    );
  });

  it("brings the old file back when pasted Java code cannot be written", async () => {
    await fs.createFileBytes("/p/src/Greeter.java", new Uint8Array(5));
    await loadDir("/p/src", true);
    setOsClipboardForTests({});
    clipboardText.mockResolvedValue("public class Greeter {}");
    confirmMock.mockResolvedValue(true);
    vi.spyOn(fs, "createFileBytes").mockRejectedValue(new Error("disk full"));
    await paste("/p/src");
    expect(confirmMock).toHaveBeenCalledOnce();
    expect(size("/p/src/Greeter.java")).toBe(5);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Cannot paste Greeter.java", body: "disk full" }),
    );
  });
});
