import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getAction } from "@/platform/actions";
import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { commands, type FileEntry } from "@/platform/ipc";
import { bindingsFor } from "@/platform/keymap";
import { notificationServiceImpl } from "@/workbench/notificationStore";
import { provideNotificationService, type NotificationService } from "@/workbench/contributions";
import { activate } from "..";
import { ScratchChooserHost } from "../ScratchChooser";
import { listScratchFiles, scratchFileRows, type ScratchFile } from "../scratchFiles";
import { setScratchBackend, tauriScratchBackend } from "../scratches";
import { openChooser, useScratch } from "../store";

const ROOT = "/data/scratches";

const entry = (path: string, over: Partial<FileEntry> = {}): FileEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
  kind: "file",
  size: 1,
  mtimeMs: 0,
  ignored: false,
  excluded: false,
  hidden: false,
  ...over,
});

/** Folder listings by path; a missing folder fails to list. */
function mockFolders(folders: Record<string, FileEntry[]>) {
  return vi.spyOn(commands, "fsReadDir").mockImplementation(async (path) => {
    const data = folders[path];
    return data
      ? { status: "ok", data }
      : { status: "error", error: { kind: "notFound", message: `${path} not found` } as never };
  });
}

afterEach(() => vi.restoreAllMocks());

describe("listing scratch files", () => {
  it("lists the last changed file first, with the folder of nested ones", async () => {
    mockFolders({
      [ROOT]: [
        entry(`${ROOT}/sql`, { kind: "dir", mtimeMs: 99 }),
        entry(`${ROOT}/old.py`, { mtimeMs: 1 }),
        entry(`${ROOT}/new.py`, { mtimeMs: 5 }),
        entry(`${ROOT}/unknown.py`, { mtimeMs: null }),
      ],
      [`${ROOT}/sql`]: [entry(`${ROOT}/sql/a`, { kind: "dir" }), entry(`${ROOT}/sql/mid.sql`, { mtimeMs: 3 })],
      [`${ROOT}/sql/a`]: [entry(`${ROOT}/sql/a/deep.sql`, { mtimeMs: 2 })],
    });
    expect((await listScratchFiles(ROOT)).map((f) => [f.folder, f.name])).toEqual([
      ["", "new.py"],
      ["sql", "mid.sql"],
      ["sql/a", "deep.sql"],
      ["", "old.py"],
      ["", "unknown.py"],
    ]);
  });

  it("keeps a link to a file and doesn't follow one to a folder", async () => {
    const readDir = mockFolders({
      [ROOT]: [
        entry(`${ROOT}/loop`, { kind: "symlink", targetKind: "dir" }),
        entry(`${ROOT}/link.md`, { kind: "symlink", targetKind: "file" }),
      ],
    });
    expect((await listScratchFiles(ROOT)).map((f) => f.name)).toEqual(["link.md"]);
    expect(readDir).toHaveBeenCalledTimes(1);
  });

  it("leaves out ignored names and broken links", async () => {
    const readDir = mockFolders({
      [ROOT]: [
        entry(`${ROOT}/__pycache__`, { kind: "dir" }),
        entry(`${ROOT}/.DS_Store`, { mtimeMs: 9 }),
        entry(`${ROOT}/broken`, { kind: "symlink", targetKind: null }),
        entry(`${ROOT}/.env`),
      ],
    });
    expect((await listScratchFiles(ROOT)).map((f) => f.name)).toEqual([".env"]);
    expect(readDir).toHaveBeenCalledTimes(1);
  });

  it("keeps the files at the top when a folder holds more than the list takes", async () => {
    mockFolders({
      [ROOT]: [entry(`${ROOT}/deps`, { kind: "dir" }), entry(`${ROOT}/mine.py`, { mtimeMs: 7 })],
      [`${ROOT}/deps`]: Array.from({ length: 2500 }, (_, i) => entry(`${ROOT}/deps/${i}.js`, { mtimeMs: 1 })),
    });
    const files = await listScratchFiles(ROOT);
    expect(files).toHaveLength(2000);
    expect(files[0]!.name).toBe("mine.py");
  });

  it("stops at the fourth folder level", async () => {
    const at = (n: number) => [ROOT, ...Array.from({ length: n }, (_, i) => `d${i + 1}`)].join("/");
    mockFolders(
      Object.fromEntries(
        Array.from({ length: 6 }, (_, n) => [at(n), [entry(at(n + 1), { kind: "dir" }), entry(`${at(n)}/f${n}`)]]),
      ),
    );
    expect((await listScratchFiles(ROOT)).map((f) => f.name)).toEqual(["f0", "f1", "f2", "f3", "f4"]);
  });

  it("skips a subfolder that can't be read, and fails when the scratches folder can't", async () => {
    mockFolders({ [ROOT]: [entry(`${ROOT}/locked`, { kind: "dir" }), entry(`${ROOT}/a.txt`)] });
    expect((await listScratchFiles(ROOT)).map((f) => f.name)).toEqual(["a.txt"]);
    await expect(listScratchFiles("/gone")).rejects.toThrow("/gone not found");
  });
});

describe("filtering scratch files", () => {
  const file = (folder: string, name: string): ScratchFile => ({
    path: [ROOT, folder, name].filter(Boolean).join("/"),
    name,
    folder,
    mtimeMs: 0,
  });
  const files = [file("notes", "todo.md"), file("", "my_notes.txt"), file("", "Notes.md"), file("", "buffer1.txt")];
  const names = (filter: string) => scratchFileRows(files, filter).map((r) => r.file.name);

  it("puts names that start with the text first, then other names, then folders", () => {
    expect(names("notes")).toEqual(["Notes.md", "my_notes.txt", "todo.md"]);
    expect(names("notes/to")).toEqual(["todo.md"]);
    expect(names("zzz")).toEqual([]);
  });

  it("keeps the given order without a filter", () => {
    expect(names("  ")).toEqual(files.map((f) => f.name));
  });
});

describe("Show Scratch Files", () => {
  let opened: string[];
  let notify: ReturnType<typeof vi.fn<NotificationService["notify"]>>;
  let dispose: () => void;
  beforeEach(() => {
    opened = [];
    notify = vi.fn<NotificationService["notify"]>();
    provideNotificationService({ notify });
    useScratch.setState({ languages: null, files: null });
    setScratchBackend({
      ...tauriScratchBackend,
      scratchesDir: async () => `${ROOT}/`,
      open: async (path) => void opened.push(path),
    });
    dispose = activate();
  });
  afterEach(() => {
    dispose();
    setScratchBackend(tauriScratchBackend);
    provideNotificationService(notificationServiceImpl);
  });

  const show = async () => {
    render(<ScratchChooserHost />);
    await act(async () => {
      await getAction("file.showScratchFiles")!.run({ ctx: {} as never, arg: undefined });
    });
  };

  it("is an action with IDEA's id and no default shortcut", () => {
    expect(getAction("file.showScratchFiles")!.title).toBe("Show Scratch Files");
    expect(IDEA_ACTIONS["Scratch.ShowFilesPopup"]).toBe("file.showScratchFiles");
    expect(bindingsFor("file.showScratchFiles")).toEqual([]);
  });

  it("opens the file picked with the keyboard and closes", async () => {
    mockFolders({
      [ROOT]: [
        entry(`${ROOT}/scratch.py`, { mtimeMs: 2 }),
        entry(`${ROOT}/scratch.sql`, { mtimeMs: 3 }),
        entry(`${ROOT}/buffer1.txt`, { mtimeMs: 1 }),
      ],
    });
    await show();
    const dialog = await screen.findByRole("dialog", { name: "Scratch Files" });
    const input = within(dialog).getByRole("textbox", { name: "Filter files" });
    expect(input).toHaveFocus();
    expect(
      within(dialog)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["scratch.sql", "scratch.py", "buffer1.txt"]);
    const user = userEvent.setup();
    await user.type(input, "scr");
    expect(within(dialog).getAllByRole("option")).toHaveLength(2);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(opened).toEqual([`${ROOT}/scratch.py`]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("tells an empty folder from a filter that matches nothing", async () => {
    mockFolders({ [ROOT]: [] });
    await show();
    expect(await screen.findByText("No scratch files")).toBeInTheDocument();
    await userEvent.setup().keyboard("{Enter}");
    expect(opened).toEqual([]);

    mockFolders({ [ROOT]: [entry(`${ROOT}/a.txt`)] });
    await act(async () => {
      await getAction("file.showScratchFiles")!.run({ ctx: {} as never, arg: undefined });
    });
    await userEvent.setup().type(await screen.findByRole("textbox", { name: "Filter files" }), "zzz");
    expect(screen.getByText("No matching files")).toBeInTheDocument();
  });

  it("gives the focus back to the editor when one popup replaced the other", async () => {
    mockFolders({ [ROOT]: [entry(`${ROOT}/a.txt`)] });
    const run = (id: string) =>
      act(async () => {
        await getAction(id)!.run({ ctx: {} as never, arg: undefined });
      });
    setScratchBackend({
      ...tauriScratchBackend,
      scratchesDir: async () => ROOT,
      languages: () => new Promise((resolve) => setTimeout(() => resolve([]))),
    });
    render(
      <>
        <button type="button">editor</button>
        <ScratchChooserHost />
      </>,
    );
    const editor = screen.getByRole("button", { name: "editor" });
    editor.focus();
    await run("file.showScratchFiles");
    expect(await screen.findByRole("textbox", { name: "Filter files" })).toHaveFocus();
    await run("file.newScratchFile");
    expect(await screen.findByRole("textbox", { name: "Filter languages" })).toHaveFocus();
    await userEvent.setup().keyboard("{Escape}");
    await vi.waitFor(() => expect(editor).toHaveFocus());
  });

  it("doesn't replace a popup opened while a slow listing runs", async () => {
    let finish = () => {};
    vi.spyOn(commands, "fsReadDir").mockImplementation(
      () => new Promise((resolve) => (finish = () => resolve({ status: "ok", data: [entry(`${ROOT}/a.txt`)] }))),
    );
    const listing = getAction("file.showScratchFiles")!.run({ ctx: {} as never, arg: undefined });
    await vi.waitFor(() => expect(commands.fsReadDir).toHaveBeenCalled());
    openChooser([]);
    finish();
    await listing;
    expect(useScratch.getState()).toMatchObject({ languages: [], files: null });
  });

  it("takes the place of an open New Scratch File popup, and the other way round", async () => {
    mockFolders({ [ROOT]: [entry(`${ROOT}/a.txt`)] });
    openChooser([]);
    await show();
    expect(await screen.findByRole("dialog", { name: "Scratch Files" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "New Scratch File" })).not.toBeInTheDocument();
    act(() => openChooser([]));
    expect(screen.getByRole("dialog", { name: "New Scratch File" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Scratch Files" })).not.toBeInTheDocument();
  });

  it("reports a folder that can't be listed and a file that can't be opened", async () => {
    mockFolders({});
    await show();
    expect(useScratch.getState().files).toBeNull();
    expect(notify).toHaveBeenLastCalledWith({
      level: "error",
      title: "Cannot list scratch files",
      body: `${ROOT} not found`,
    });

    setScratchBackend({
      ...tauriScratchBackend,
      scratchesDir: async () => ROOT,
      open: async () => {
        throw new Error("deleted meanwhile");
      },
    });
    mockFolders({ [ROOT]: [entry(`${ROOT}/a.txt`)] });
    await act(async () => {
      await getAction("file.showScratchFiles")!.run({ ctx: {} as never, arg: undefined });
    });
    await userEvent.setup().click(await screen.findByRole("option", { name: "a.txt" }));
    await vi.waitFor(() =>
      expect(notify).toHaveBeenLastCalledWith({
        level: "error",
        title: "Cannot open scratch file",
        body: "deleted meanwhile",
      }),
    );
  });
});
