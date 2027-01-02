import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IpcError } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { useRemote } from "@/platform/remote";
import { provideEditorService, provideNotificationService, type EditorService } from "@/workbench/contributions";
import { setOsClipboardForTests } from "./clipboard";
import { closeFileRefactorDialog, FileRefactorDialogHost } from "./FileRefactorDialogs";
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

const platform = usePlatform.getState();

afterEach(() => {
  closeFileRefactorDialog();
  cleanup();
  vi.restoreAllMocks();
  provideEditorService(undefined as unknown as EditorService);
  setOsClipboardForTests(null);
  usePlatform.setState(platform);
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

  it("becomes a copy without a question", async () => {
    askMock.mockResolvedValue({ button: "overwrite", checked: false });
    const deleted = vi.spyOn(fs, "delete");
    await pasteFiles("/p/src/a.txt");
    expect(size("/p/src/a.txt")).toBe(7);
    expect(size("/p/src/a copy.txt")).toBe(7);
    expect(askMock).not.toHaveBeenCalled();
    expect(deleted).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("is recognised under another path, for drops too", async () => {
    askMock.mockResolvedValue({ button: "overwrite", checked: false });
    vi.spyOn(fs, "sameFile").mockImplementation(async (a, b) => a === "/alias/a.txt" && b === "/p/src/a.txt");
    const imported = vi.spyOn(fs, "importLocal").mockResolvedValue([]);
    await importExternal(["/alias/a.txt"], "/p/src");
    expect(imported).toHaveBeenCalledExactlyOnceWith("/alias/a.txt", "/p/src/a copy.txt", undefined);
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

describe("the Copy dialog's overwrite option", () => {
  async function copyTakenTo(dest: string, copyAs: ReturnType<typeof vi.fn>) {
    provideEditorService({ copyAs, openFile: vi.fn() } as unknown as EditorService);
    render(<FileRefactorDialogHost />);
    act(() => openCopyDialog([node("/p/src/a.txt")]));
    fireEvent.change(await screen.findByLabelText("Target directory"), { target: { value: dest } });
    fireEvent.change(screen.getByLabelText("New name"), { target: { value: "a.txt" } });
    await screen.findByRole("alert");
    return screen.getByRole("button", { name: "OK" });
  }

  it("replaces the existing file only once the option is chosen", async () => {
    const copyAs = vi.fn(async () => true);
    const deleted = vi.spyOn(fs, "delete");
    const ok = await copyTakenTo("/p/other", copyAs);
    expect(ok).toBeDisabled();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Overwrite existing file" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(ok).toBeEnabled();
    fireEvent.click(ok);
    await waitFor(() => expect(copyAs).toHaveBeenCalledExactlyOnceWith("/p/src/a.txt", "/p/other/a.txt"));
    expect(deleted).not.toHaveBeenCalled();
  });

  it("deletes the existing file before the buffer copy retries after refusing it", async () => {
    const copyAs = vi
      .fn()
      .mockRejectedValueOnce(new IpcError({ kind: "alreadyExists", message: "/p/other/a.txt already exists" }))
      .mockImplementationOnce(async (_from: string, to: string) => {
        await fs.createFileBytes(to, new TextEncoder().encode("content"));
        return true;
      });
    const ok = await copyTakenTo("/p/other", copyAs);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Overwrite existing file" }));
    fireEvent.click(ok);
    await waitFor(() => expect(copyAs).toHaveBeenCalledTimes(2));
    expect(size("/p/other/a.txt")).toBe(7);
    expect(notify).not.toHaveBeenCalled();
  });

  it("is not offered when the copy would replace its own source", async () => {
    const copyAs = vi.fn(async () => true);
    provideEditorService({ copyAs, openFile: vi.fn() } as unknown as EditorService);
    render(<FileRefactorDialogHost />);
    act(() => openCopyDialog([node("/p/src/a.txt")]));
    fireEvent.change(await screen.findByLabelText("New name"), { target: { value: "a.txt" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
    expect(screen.queryByRole("checkbox", { name: "Overwrite existing file" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
  });

  it("resets the option when the name changes to another file", async () => {
    await fs.createFileBytes("/p/other/b.txt", new Uint8Array(1));
    await fs.createFileBytes("/p/other/c.txt", new Uint8Array(1));
    await loadDir("/p/other", true);
    const copyAs = vi.fn(async () => true);
    provideEditorService({ copyAs, openFile: vi.fn() } as unknown as EditorService);
    render(<FileRefactorDialogHost />);
    act(() => openCopyDialog([node("/p/src/a.txt")]));
    fireEvent.change(await screen.findByLabelText("Target directory"), { target: { value: "/p/other" } });
    const name = screen.getByLabelText("New name");
    fireEvent.change(name, { target: { value: "b.txt" } });
    fireEvent.click(await screen.findByRole("checkbox", { name: "Overwrite existing file" }));
    fireEvent.change(name, { target: { value: "free.txt" } });
    expect(screen.queryByRole("checkbox", { name: "Overwrite existing file" })).not.toBeInTheDocument();
    fireEvent.change(name, { target: { value: "c.txt" } });
    const box = await screen.findByRole("checkbox", { name: "Overwrite existing file" });
    expect(box).not.toBeChecked();
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
    expect(copyAs).not.toHaveBeenCalled();
    fireEvent.click(box);
    expect(screen.getByRole("button", { name: "OK" })).toBeEnabled();
  });

  it("keeps the option for a closed file, whose copy falls back to the file system", async () => {
    await fs.createFileBytes("/p/other/b.txt", new Uint8Array(2));
    await loadDir("/p/other", true);
    const copyAs = vi.fn(async () => null);
    provideEditorService({ copyAs, openFile: vi.fn() } as unknown as EditorService);
    render(<FileRefactorDialogHost />);
    act(() => openCopyDialog([node("/p/src/a.txt")]));
    fireEvent.change(await screen.findByLabelText("Target directory"), { target: { value: "/p/other" } });
    fireEvent.change(screen.getByLabelText("New name"), { target: { value: "b.txt" } });
    await screen.findByRole("alert");
    fireEvent.click(await screen.findByRole("checkbox", { name: "Overwrite existing file" }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(size("/p/other/b.txt")).toBe(7));
    expect(copyAs).toHaveBeenCalledExactlyOnceWith("/p/src/a.txt", "/p/other/b.txt");
    expect(fs.nodes.has("/p/other/b copy.txt")).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("a copy that overwrites", () => {
  it("replaces a taken name instead of renaming when asked to", async () => {
    const deleted = vi.spyOn(fs, "delete");
    expect(await transfer(["/elsewhere/a.txt"], "/p/src", "copy", "a.txt", "project", true)).toBe("/p/src/a.txt");
    expect(size("/p/src/a.txt")).toBe(11);
    expect(fs.nodes.has("/p/src/a copy.txt")).toBe(false);
    expect(deleted).toHaveBeenCalledExactlyOnceWith("/p/src/a.txt");
  });

  it("keeps the renamed copy without the option", async () => {
    const deleted = vi.spyOn(fs, "delete");
    expect(await transfer(["/elsewhere/a.txt"], "/p/src", "copy")).toBe("/p/src/a copy.txt");
    expect(size("/p/src/a.txt")).toBe(7);
    expect(size("/p/src/a copy.txt")).toBe(11);
    expect(deleted).not.toHaveBeenCalled();
  });
});

describe("a folder copied onto a folder of the same name", () => {
  beforeEach(async () => {
    await fs.createFileBytes("/p/other/lib/old.txt", new Uint8Array(3));
    await fs.createFileBytes("/p/other/lib/nested/deep.txt", new Uint8Array(2));
    await fs.createFileBytes("/elsewhere/lib/new.txt", new Uint8Array(4));
    await fs.createFileBytes("/elsewhere/lib/nested/fresh.txt", new Uint8Array(6));
    await loadDir("/p/other");
  });

  it("merges without questions: what only the target has stays, the new files come in", async () => {
    const deleted = vi.spyOn(fs, "delete");
    expect(await transfer(["/elsewhere/lib"], "/p/other", "copy", "lib", "project", true)).toBe("/p/other/lib");
    expect(askMock).not.toHaveBeenCalled();
    expect(deleted).not.toHaveBeenCalled();
    expect(fs.nodes.has("/p/other/lib/old.txt")).toBe(true);
    expect(size("/p/other/lib/old.txt")).toBe(3);
    expect(fs.nodes.has("/p/other/lib/new.txt")).toBe(true);
    expect(fs.nodes.has("/p/other/lib/nested/deep.txt")).toBe(true);
    expect(fs.nodes.has("/p/other/lib/nested/fresh.txt")).toBe(true);
  });

  it("asks Overwrite or Skip about a file both have, and one answer covers the rest", async () => {
    await fs.createFileBytes("/p/other/lib/shared1.txt", new Uint8Array(1));
    await fs.createFileBytes("/p/other/lib/shared2.txt", new Uint8Array(2));
    await fs.createFileBytes("/elsewhere/lib/shared1.txt", new Uint8Array(5));
    await fs.createFileBytes("/elsewhere/lib/shared2.txt", new Uint8Array(6));
    await loadDir("/p/other", true);
    askMock.mockResolvedValue({ button: "overwrite", checked: true });
    expect(await transfer(["/elsewhere/lib"], "/p/other", "copy", "lib", "project", true)).toBe("/p/other/lib");
    expect(askMock).toHaveBeenCalledTimes(1);
    expect(askMock.mock.calls[0]![0].buttons.map((b: { id: string }) => b.id)).toEqual(["overwrite", "skip"]);
    expect(askMock.mock.calls[0]![0].checkbox).toBe("Do this for the other conflicts");
    expect(size("/p/other/lib/shared1.txt")).toBe(5);
    expect(size("/p/other/lib/shared2.txt")).toBe(6);
    expect(fs.nodes.has("/p/other/lib/old.txt")).toBe(true);
  });

  it("keeps the target's copies when the answer is Skip", async () => {
    await fs.createFileBytes("/p/other/lib/shared1.txt", new Uint8Array(1));
    await fs.createFileBytes("/p/other/lib/shared2.txt", new Uint8Array(2));
    await fs.createFileBytes("/elsewhere/lib/shared1.txt", new Uint8Array(5));
    await fs.createFileBytes("/elsewhere/lib/shared2.txt", new Uint8Array(6));
    await loadDir("/p/other", true);
    askMock.mockResolvedValue({ button: "skip", checked: false });
    expect(await transfer(["/elsewhere/lib"], "/p/other", "copy", "lib", "project", true)).toBe("/p/other/lib");
    expect(askMock).toHaveBeenCalledTimes(2);
    expect(size("/p/other/lib/shared1.txt")).toBe(1);
    expect(size("/p/other/lib/shared2.txt")).toBe(2);
    expect(fs.nodes.has("/p/other/lib/new.txt")).toBe(true);
  });

  it("says which file could not be copied and keeps the rest of the merge", async () => {
    const real = fs.copy.bind(fs);
    vi.spyOn(fs, "copy").mockImplementation(async (from, to) => {
      if (from === "/elsewhere/lib/new.txt") throw new Error("disk full");
      return real(from, to);
    });
    expect(await transfer(["/elsewhere/lib"], "/p/other", "copy", "lib", "project", true)).toBe("/p/other/lib");
    expect(fs.nodes.has("/p/other/lib/old.txt")).toBe(true);
    expect(fs.nodes.has("/p/other/lib/new.txt")).toBe(false);
    expect(fs.nodes.has("/p/other/lib/nested/fresh.txt")).toBe(true);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Some items could not be copied", body: "new.txt: disk full" }),
    );
  });

  it("brings a conflicting file back when its replacement fails", async () => {
    await fs.createFileBytes("/p/other/lib/shared.txt", new Uint8Array(1));
    await fs.createFileBytes("/elsewhere/lib/shared.txt", new Uint8Array(5));
    await loadDir("/p/other", true);
    askMock.mockResolvedValue({ button: "overwrite", checked: false });
    const real = fs.copy.bind(fs);
    vi.spyOn(fs, "copy").mockImplementation(async (from, to) => {
      if (from === "/elsewhere/lib/shared.txt") throw new Error("disk full");
      return real(from, to);
    });
    expect(await transfer(["/elsewhere/lib"], "/p/other", "copy", "lib", "project", true)).toBe("/p/other/lib");
    expect(size("/p/other/lib/shared.txt")).toBe(1);
    expect(fs.nodes.has("/p/other/lib/old.txt")).toBe(true);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Some items could not be copied", body: "shared.txt: disk full" }),
    );
  });
});

describe("a pasted or dropped folder over an existing folder", () => {
  beforeEach(async () => {
    await fs.createFileBytes("/p/src/lib/old.txt", new Uint8Array(3));
    await fs.createFileBytes("/elsewhere/lib/new.txt", new Uint8Array(4));
    await loadDir("/p/src", true);
  });

  it("merges into the folder without a question, keeping what only it has", async () => {
    const imported = vi.spyOn(fs, "importLocal");
    await transfer(["/elsewhere/lib"], "/p/src", "copy", undefined, "local");
    expect(askMock).not.toHaveBeenCalled();
    expect(imported).toHaveBeenCalledExactlyOnceWith("/elsewhere/lib/new.txt", "/p/src/lib/new.txt", undefined);
    expect(fs.nodes.has("/p/src/lib/old.txt")).toBe(true);
    expect(size("/p/src/lib/old.txt")).toBe(3);
    expect(size("/p/src/lib/new.txt")).toBe(4);
  });

  it("asks about a file both have and applies one answer to the rest", async () => {
    await fs.createFileBytes("/p/src/lib/shared1.txt", new Uint8Array(1));
    await fs.createFileBytes("/p/src/lib/shared2.txt", new Uint8Array(2));
    await fs.createFileBytes("/elsewhere/lib/shared1.txt", new Uint8Array(5));
    await fs.createFileBytes("/elsewhere/lib/shared2.txt", new Uint8Array(6));
    await loadDir("/p/src", true);
    const imported = vi.spyOn(fs, "importLocal");
    const deleted = vi.spyOn(fs, "delete");
    askMock.mockResolvedValue({ button: "overwrite", checked: true });
    await transfer(["/elsewhere/lib"], "/p/src", "copy", undefined, "local");
    expect(askMock).toHaveBeenCalledTimes(1);
    expect(imported.mock.calls.map((c) => c[1])).toEqual([
      "/p/src/lib/new.txt",
      "/p/src/lib/shared1.txt",
      "/p/src/lib/shared2.txt",
    ]);
    expect(deleted.mock.calls.map((c) => c[0])).toEqual(["/p/src/lib/shared1.txt", "/p/src/lib/shared2.txt"]);
    expect(fs.nodes.has("/p/src/lib/old.txt")).toBe(true);
    expect(size("/p/src/lib/shared2.txt")).toBe(6);
  });

  it("keeps the merged folder when a conflicting file cannot be imported", async () => {
    await fs.createFileBytes("/p/src/lib/shared.txt", new Uint8Array(1));
    await fs.createFileBytes("/elsewhere/lib/shared.txt", new Uint8Array(5));
    await loadDir("/p/src", true);
    const real = fs.importLocal.bind(fs);
    vi.spyOn(fs, "importLocal").mockImplementation(async (from, to) => {
      if (from === "/elsewhere/lib/shared.txt") throw new Error("disk full");
      return real(from, to);
    });
    askMock.mockResolvedValue({ button: "overwrite", checked: false });
    expect(await transfer(["/elsewhere/lib"], "/p/src", "copy", undefined, "local")).toBe("/p/src/lib");
    expect(size("/p/src/lib/shared.txt")).toBe(1);
    expect(fs.nodes.has("/p/src/lib/old.txt")).toBe(true);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Some items could not be copied", body: "shared.txt: disk full" }),
    );
  });

  it("keeps the existing folder under a renamed copy when the incoming one cannot be read", async () => {
    useRemote.setState({
      session: { target: { kind: "ssh", config: "ssh" }, root: "/p", host: "host", os: "linux", commands: ["fs_copy"] },
    });
    const real = fs.readDir.bind(fs);
    vi.spyOn(fs, "readDir").mockImplementation(async (path) => {
      if (path === "/elsewhere" || path === "/elsewhere/lib")
        throw new IpcError({ kind: "notFound", message: "a client path" });
      return real(path);
    });
    const imported = vi.spyOn(fs, "importLocal");
    const deleted = vi.spyOn(fs, "delete");
    askMock.mockResolvedValueOnce({ button: "copy", checked: false });
    await transfer(["/elsewhere/lib"], "/p/src", "copy", undefined, "local");
    expect(askMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "Folder Already Exists",
        buttons: [
          { id: "skip", label: "Skip" },
          { id: "copy", label: "Create Copy", primary: true },
        ],
      }),
    );
    expect(deleted).not.toHaveBeenCalled();
    expect(imported).toHaveBeenCalledExactlyOnceWith("/elsewhere/lib", "/p/src/lib copy", expect.anything());
    expect(fs.nodes.has("/p/src/lib copy/new.txt")).toBe(true);
    expect(fs.nodes.has("/p/src/lib/old.txt")).toBe(true);
  });

  it.each(["transfer", "importExternal"] as const)(
    "never carries a file overwrite-for-all answer onto an unreadable remote folder (%s)",
    async (entry) => {
      useRemote.setState({
        session: {
          target: { kind: "ssh", config: "ssh" },
          root: "/p",
          host: "host",
          os: "linux",
          commands: ["fs_copy"],
        },
      });
      const real = fs.readDir.bind(fs);
      vi.spyOn(fs, "readDir").mockImplementation(async (path) => {
        if (path === "/elsewhere" || path === "/elsewhere/lib")
          throw new IpcError({ kind: "notFound", message: "a client path" });
        return real(path);
      });
      const imported = vi.spyOn(fs, "importLocal");
      const deleted = vi.spyOn(fs, "delete");
      askMock.mockResolvedValueOnce({ button: "overwrite", checked: true }).mockResolvedValueOnce({
        button: "copy",
        checked: false,
      });
      const paths = ["/elsewhere/a.txt", "/elsewhere/lib"];
      if (entry === "transfer") await transfer(paths, "/p/src", "copy", undefined, "local");
      else await importExternal(paths, "/p/src");
      expect(askMock).toHaveBeenCalledTimes(2);
      expect(askMock.mock.calls[0]![0]).toEqual(
        expect.objectContaining({
          title: "File Already Exists",
          checkbox: "Do this for the other conflicts",
        }),
      );
      expect(askMock.mock.calls[1]![0]).toEqual(
        expect.objectContaining({
          title: "Folder Already Exists",
          buttons: [
            { id: "skip", label: "Skip" },
            { id: "copy", label: "Create Copy", primary: true },
          ],
        }),
      );
      expect(deleted.mock.calls.map((c) => c[0])).toEqual(["/p/src/a.txt"]);
      expect(imported.mock.calls.map((c) => c[1])).toEqual(["/p/src/a.txt", "/p/src/lib copy"]);
      expect(size("/p/src/a.txt")).toBe(11);
      expect(fs.nodes.has("/p/src/lib/old.txt")).toBe(true);
      expect(size("/p/src/lib/old.txt")).toBe(3);
      expect(fs.nodes.has("/p/src/lib copy/new.txt")).toBe(true);
    },
  );

  it("still keeps the target folder as a renamed copy if a remote folder answer says overwrite", async () => {
    useRemote.setState({
      session: { target: { kind: "ssh", config: "ssh" }, root: "/p", host: "host", os: "linux", commands: ["fs_copy"] },
    });
    const real = fs.readDir.bind(fs);
    vi.spyOn(fs, "readDir").mockImplementation(async (path) => {
      if (path === "/elsewhere" || path === "/elsewhere/lib")
        throw new IpcError({ kind: "notFound", message: "a client path" });
      return real(path);
    });
    const deleted = vi.spyOn(fs, "delete");
    askMock.mockResolvedValueOnce({ button: "overwrite", checked: true }).mockResolvedValueOnce({
      button: "overwrite",
      checked: false,
    });
    await importExternal(["/elsewhere/a.txt", "/elsewhere/lib"], "/p/src");
    expect(deleted.mock.calls.map((c) => c[0])).toEqual(["/p/src/a.txt"]);
    expect(fs.nodes.has("/p/src/lib/old.txt")).toBe(true);
    expect(fs.nodes.has("/p/src/lib copy/new.txt")).toBe(true);
  });

  it("scopes a folder conflict answer to remaining remote folders, not following files", async () => {
    useRemote.setState({
      session: { target: { kind: "ssh", config: "ssh" }, root: "/p", host: "host", os: "linux", commands: ["fs_copy"] },
    });
    await fs.createFileBytes("/p/src/pkg/old2.txt", new Uint8Array(3));
    await fs.createFileBytes("/elsewhere/pkg/new2.txt", new Uint8Array(4));
    await loadDir("/p/src", true);
    const real = fs.readDir.bind(fs);
    vi.spyOn(fs, "readDir").mockImplementation(async (path) => {
      if (path === "/elsewhere" || path.startsWith("/elsewhere/"))
        throw new IpcError({ kind: "notFound", message: "a client path" });
      return real(path);
    });
    const imported = vi.spyOn(fs, "importLocal");
    askMock
      .mockResolvedValueOnce({ button: "copy", checked: true })
      .mockResolvedValueOnce({ button: "overwrite", checked: false });
    await importExternal(["/elsewhere/lib", "/elsewhere/pkg", "/elsewhere/a.txt"], "/p/src");
    expect(askMock).toHaveBeenCalledTimes(2);
    expect(askMock.mock.calls[0]![0].title).toBe("Folder Already Exists");
    expect(askMock.mock.calls[1]![0].title).toBe("File Already Exists");
    expect(imported.mock.calls.map((c) => c[1])).toEqual(["/p/src/lib copy", "/p/src/pkg copy", "/p/src/a.txt"]);
    expect(fs.nodes.has("/p/src/lib/old.txt")).toBe(true);
    expect(fs.nodes.has("/p/src/pkg/old2.txt")).toBe(true);
    expect(size("/p/src/a.txt")).toBe(11);
  });
});

describe("copying and dropping folders on case-insensitive hosts", () => {
  beforeEach(async () => {
    await fs.createFileBytes("/p/other/Lib/old.txt", new Uint8Array(3));
    await fs.createFileBytes("/p/other/Lib/Nested/Deep.txt", new Uint8Array(2));
    await fs.createFileBytes("/p/other/Lib/Shared1.txt", new Uint8Array(1));
    await fs.createFileBytes("/p/other/Lib/Shared2.txt", new Uint8Array(2));
    await fs.createFileBytes("/elsewhere/lib/new.txt", new Uint8Array(4));
    await fs.createFileBytes("/elsewhere/lib/nested/fresh.txt", new Uint8Array(6));
    await fs.createFileBytes("/elsewhere/lib/shared1.txt", new Uint8Array(5));
    await fs.createFileBytes("/elsewhere/lib/shared2.txt", new Uint8Array(7));
    await loadDir("/p/other");
  });

  it.each(["macos", "windows"] as const)(
    "merges lib into existing Lib on %s when overwriting via transfer",
    async (os) => {
      usePlatform.setState({ os });
      const deleted = vi.spyOn(fs, "delete");
      askMock.mockResolvedValue({ button: "overwrite", checked: true });
      expect(await transfer(["/elsewhere/lib"], "/p/other", "copy", "lib", "project", true)).toBe("/p/other/Lib");
      expect(askMock).toHaveBeenCalledTimes(1);
      expect(askMock.mock.calls[0]![0].checkbox).toBe("Do this for the other conflicts");
      expect(deleted.mock.calls.map((c) => c[0])).toEqual(["/p/other/Lib/Shared1.txt", "/p/other/Lib/Shared2.txt"]);
      expect(size("/p/other/Lib/old.txt")).toBe(3);
      expect(size("/p/other/Lib/new.txt")).toBe(4);
      expect(size("/p/other/Lib/Nested/Deep.txt")).toBe(2);
      expect(size("/p/other/Lib/Nested/fresh.txt")).toBe(6);
      expect(size("/p/other/Lib/shared1.txt")).toBe(5);
      expect(size("/p/other/Lib/shared2.txt")).toBe(7);
    },
  );

  it.each(["macos", "windows"] as const)(
    "merges lib into existing Lib on %s when dropped from outside via importExternal",
    async (os) => {
      usePlatform.setState({ os });
      const deleted = vi.spyOn(fs, "delete");
      const imported = vi.spyOn(fs, "importLocal");
      askMock.mockResolvedValue({ button: "overwrite", checked: true });
      await importExternal(["/elsewhere/lib"], "/p/other");
      expect(askMock).toHaveBeenCalledTimes(1);
      expect(askMock.mock.calls[0]![0].title).toBe("File Already Exists");
      expect(askMock.mock.calls[0]![0].checkbox).toBe("Do this for the other conflicts");
      expect(deleted.mock.calls.map((c) => c[0])).toEqual(["/p/other/Lib/Shared1.txt", "/p/other/Lib/Shared2.txt"]);
      expect(imported.mock.calls.map((c) => c[1])).toEqual([
        "/p/other/Lib/Nested/fresh.txt",
        "/p/other/Lib/new.txt",
        "/p/other/Lib/shared1.txt",
        "/p/other/Lib/shared2.txt",
      ]);
      expect(size("/p/other/Lib/old.txt")).toBe(3);
      expect(size("/p/other/Lib/Nested/Deep.txt")).toBe(2);
    },
  );

  it("keeps target case-variant files when skipping inside a case-insensitive merge", async () => {
    usePlatform.setState({ os: "macos" });
    const deleted = vi.spyOn(fs, "delete");
    askMock.mockResolvedValue({ button: "skip", checked: false });
    expect(await transfer(["/elsewhere/lib"], "/p/other", "copy", "lib", "project", true)).toBe("/p/other/Lib");
    expect(askMock).toHaveBeenCalledTimes(2);
    expect(deleted).not.toHaveBeenCalled();
    expect(size("/p/other/Lib/Shared1.txt")).toBe(1);
    expect(size("/p/other/Lib/Shared2.txt")).toBe(2);
    expect(size("/p/other/Lib/new.txt")).toBe(4);
    expect(size("/p/other/Lib/Nested/fresh.txt")).toBe(6);
  });

  it("replaces a single file whose existing name differs only in case on macOS", async () => {
    usePlatform.setState({ os: "macos" });
    await fs.createFileBytes("/p/other/Note.txt", new Uint8Array(9));
    await fs.createFileBytes("/elsewhere/note.txt", new TextEncoder().encode("new content"));
    await loadDir("/p/other", true);
    const deleted = vi.spyOn(fs, "delete");
    expect(await transfer(["/elsewhere/note.txt"], "/p/other", "copy", "note.txt", "project", true)).toBe(
      "/p/other/note.txt",
    );
    expect(deleted).toHaveBeenCalledExactlyOnceWith("/p/other/Note.txt");
    expect(size("/p/other/note.txt")).toBe(11);
    expect(fs.nodes.has("/p/other/Note.txt")).toBe(false);
  });

  it.each(["transfer", "importExternal"] as const)("keeps exact-case matching on linux (%s)", async (entry) => {
    usePlatform.setState({ os: "linux" });
    const deleted = vi.spyOn(fs, "delete");
    if (entry === "transfer") {
      expect(await transfer(["/elsewhere/lib"], "/p/other", "copy", "lib", "project", true)).toBe("/p/other/lib");
    } else {
      await importExternal(["/elsewhere/lib"], "/p/other");
    }
    expect(askMock).not.toHaveBeenCalled();
    expect(deleted).not.toHaveBeenCalled();
    expect(size("/p/other/Lib/old.txt")).toBe(3);
    expect(size("/p/other/Lib/Shared1.txt")).toBe(1);
    expect(size("/p/other/lib/new.txt")).toBe(4);
    expect(size("/p/other/lib/shared1.txt")).toBe(5);
  });
});
